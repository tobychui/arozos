// Package interim lets go-smb2 talk to slow SMB servers that insist on
// signed messages.
//
// A server that needs a while for a request, such as when its disk has to
// spin up, first sends an interim response with STATUS_PENDING and the real
// one later. Interim responses are never signed, and a client must not check
// their signature (MS-SMB2 3.2.5.1.3). go-smb2 v1.1.0 does check it when the
// server requires signing, and fails the request with "signing required"
// although the server goes on to do it.
//
// Conn hands the client such a response in a form it accepts. Nothing is
// given up by that: an interim response only says "wait", the client learns
// the credits and the async id from it, and every real response still has to
// be signed.
package interim

import (
	"encoding/binary"
	"io"
	"net"
)

const (
	headerSize = 64
	// An interim response is a header and an empty error body. Longer
	// messages are passed on without looking at them.
	maxInterim = 256

	statusPending = 0x00000103
	flagAsync     = 0x00000002
	flagSigned    = 0x00000008

	// Commands up to this one (negotiate, session setup) come before the
	// session exists, when the client checks no signatures.
	lastSetupCommand = 0x0001

	// noMessage is the message id of messages that answer no request.
	noMessage = 1<<64 - 1
)

// Conn wraps the TCP connection given to smb2.Dialer.
func Conn(c net.Conn) net.Conn { return &conn{Conn: c} }

// conn splits what it reads into SMB messages (a four byte length in front
// of each). The client reads from one goroutine.
type conn struct {
	net.Conn
	ready []byte // to hand out next
	pass  int    // bytes of the current message to pass on as they come
	err   error
}

func (c *conn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(c.ready) == 0 && c.pass == 0 {
		if c.err == nil {
			c.err = c.next()
		}
		if c.err != nil {
			return 0, c.err
		}
	}
	if len(c.ready) > 0 {
		n := copy(p, c.ready)
		c.ready = c.ready[n:]
		return n, nil
	}
	if len(p) > c.pass {
		p = p[:c.pass]
	}
	n, err := c.Conn.Read(p)
	c.pass -= n
	return n, err
}

// next reads the length of a message, and all of it when it is short enough
// to be an interim response.
func (c *conn) next() error {
	size := make([]byte, 4)
	if _, err := io.ReadFull(c.Conn, size); err != nil {
		return err
	}
	n := int(size[1])<<16 | int(size[2])<<8 | int(size[3])
	if size[0] != 0 || n < headerSize || n > maxInterim {
		c.ready, c.pass = size, n
		return nil
	}
	msg := make([]byte, n)
	if _, err := io.ReadFull(c.Conn, msg); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF // a length came without its message
		}
		return err
	}
	if isUnsignedInterim(msg) {
		msg = wrap(msg)
	}
	c.ready = append(binary.BigEndian.AppendUint32(nil, uint32(len(msg))), msg...)
	return nil
}

func isUnsignedInterim(msg []byte) bool {
	le := binary.LittleEndian
	flags := le.Uint32(msg[16:])
	return string(msg[:4]) == "\xfeSMB" &&
		le.Uint32(msg[8:]) == statusPending &&
		le.Uint16(msg[12:]) > lastSetupCommand &&
		flags&flagAsync != 0 && flags&flagSigned == 0 &&
		le.Uint32(msg[20:]) == 0 // the only message of the frame
}

// wrap makes the interim response the second message of a frame and takes
// the session id out of it. The client checks the session of a frame by its
// first message, which here answers no request and is skipped, and looks
// for a signature only in messages that name its session.
func wrap(msg []byte) []byte {
	le := binary.LittleEndian
	first := make([]byte, headerSize, headerSize+len(msg))
	copy(first, "\xfeSMB")
	le.PutUint16(first[4:], headerSize)
	le.PutUint32(first[16:], 0x00000001) // a response
	le.PutUint32(first[20:], headerSize) // where the next message starts
	le.PutUint64(first[24:], noMessage)
	copy(first[40:48], msg[40:48]) // the session
	out := append(first, msg...)
	clear(out[headerSize+40 : headerSize+48])
	return out
}
