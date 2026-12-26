package interim

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"testing"
	"testing/iotest"
)

type stream struct {
	net.Conn
	r io.Reader
}

func (s stream) Read(p []byte) (int, error) { return s.r.Read(p) }

// message makes a response with a header and body bytes after it.
func message(command uint16, status, flags uint32, session uint64, body int) []byte {
	m := make([]byte, headerSize+body)
	copy(m, "\xfeSMB")
	le := binary.LittleEndian
	le.PutUint16(m[4:], headerSize)
	le.PutUint32(m[8:], status)
	le.PutUint16(m[12:], command)
	le.PutUint16(m[14:], 3) // credits
	le.PutUint32(m[16:], flags)
	le.PutUint64(m[24:], 77)
	le.PutUint64(m[32:], 5) // async id
	le.PutUint64(m[40:], session)
	for i := headerSize; i < len(m); i++ {
		m[i] = byte(i)
	}
	return m
}

func frame(m []byte) []byte {
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(m))), m...)
}

func TestOnlyUnsignedInterimsChange(t *testing.T) {
	compound := message(6, statusPending, flagAsync|1, 9, 9)
	binary.LittleEndian.PutUint32(compound[20:], 72)
	other := message(6, statusPending, flagAsync|1, 9, 9)
	other[0] = 0xfd // encrypted
	for _, tc := range []struct {
		name    string
		msg     []byte
		changed bool
	}{
		{"interim", message(6, statusPending, flagAsync|1, 9, 9), true},
		{"answer", message(6, 0, 1|flagSigned, 9, 9), false},
		{"unsigned answer", message(6, 0, 1, 9, 9), false},
		{"unsigned async answer", message(6, 0, 1|flagAsync, 9, 9), false},
		{"signed interim", message(6, statusPending, flagAsync|flagSigned|1, 9, 9), false},
		{"interim of a login", message(1, statusPending, flagAsync|1, 9, 9), false},
		{"part of a chain", compound, false},
		{"encrypted", other, false},
		{"long", message(8, 0, 1|flagSigned, 9, 70000), false},
		{"too short", []byte("\xfeSMB"), false},
		{"empty", nil, false},
	} {
		// Read in pieces of every kind, with messages around it.
		around := frame(message(8, 0, 1|flagSigned, 9, 1000))
		in := bytes.Join([][]byte{around, frame(tc.msg), around}, nil)
		for _, wrapReader := range []func(io.Reader) io.Reader{
			func(r io.Reader) io.Reader { return r },
			iotest.OneByteReader, iotest.HalfReader, iotest.DataErrReader,
		} {
			out, err := io.ReadAll(Conn(stream{r: wrapReader(bytes.NewReader(in))}))
			if err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
			if !tc.changed {
				if !bytes.Equal(out, in) {
					t.Errorf("%s: changed", tc.name)
				}
				continue
			}
			want := bytes.Join([][]byte{around, frame(wrap(tc.msg)), around}, nil)
			if !bytes.Equal(out, want) {
				t.Errorf("%s: not wrapped", tc.name)
			}
		}
	}
}

func TestWrap(t *testing.T) {
	msg := message(6, statusPending, flagAsync|1, 9, 9)
	out := wrap(msg)
	le := binary.LittleEndian
	if len(out) != headerSize+len(msg) || le.Uint32(out[20:]) != headerSize || headerSize%8 != 0 {
		t.Fatalf("the second message does not start where the first says")
	}
	if le.Uint64(out[24:]) != noMessage || le.Uint64(out[40:]) != 9 {
		t.Errorf("the first message answers %d in session %d", le.Uint64(out[24:]), le.Uint64(out[40:]))
	}
	second := out[headerSize:]
	if le.Uint64(second[40:]) != 0 {
		t.Error("the interim response still names its session")
	}
	copy(second[40:48], msg[40:48])
	if !bytes.Equal(second, msg) {
		t.Error("more than the session id changed")
	}
}

func TestCutConnection(t *testing.T) {
	in := frame(message(6, statusPending, flagAsync|1, 9, 9))
	for cut := 1; cut < len(in); cut++ {
		c := Conn(stream{r: bytes.NewReader(in[:cut])})
		if out, err := io.ReadAll(c); !errors.Is(err, io.ErrUnexpectedEOF) || len(out) != 0 {
			t.Fatalf("cut after %d bytes: %d bytes, %v", cut, len(out), err)
		}
		if _, err := c.Read(make([]byte, 1)); err == nil {
			t.Fatalf("cut after %d bytes: a second read works", cut)
		}
	}
}
