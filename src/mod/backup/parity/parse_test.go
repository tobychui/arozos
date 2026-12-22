package parity

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand"
	"regexp"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/memory"
)

// contentLines returns the lines of a content file without the trailer.
func contentLines(t *testing.T, raw []byte) []string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.SplitAfter(string(b), "\n")
	return lines[:len(lines)-2] // the trailer and the empty rest
}

// sealContent puts lines back together with a trailer that matches them,
// so that only the parser's own checks can refuse them.
func sealContent(lines []string) []byte {
	body := strings.Join(lines, "")
	h := sha256.Sum256([]byte(body))
	n := 0
	for _, l := range lines[1:] {
		if !strings.HasPrefix(l, `{"end"`) {
			n++
		}
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	fmt.Fprintf(zw, "%s{\"end\":true,\"files\":%d,\"sum\":%q}\n", body, n, hex.EncodeToString(h[:]))
	zw.Close()
	return buf.Bytes()
}

var numberRE = regexp.MustCompile(`-?[0-9]+`)

var extremes = []string{"0", "-1", "1", "3", "255", "256", "4096", "65535", "65536", "1099511627775", "1099511627776",
	"2147483647", "2147483648", "4294967296", "9223372036854775807", "-9223372036854775808", "99999999999999999999"}

var badStrings = []string{`""`, `"../x"`, `"/abs"`, `".arozbackup/parity/content.gz"`, `"a//b"`, `"a\u0000b"`, `"` + strings.Repeat("x", 5000) + `"`, `"zz"`, `null`, `[]`, `{}`}

// mutateLine changes one number, string or bracket of a JSON line.
func mutateLine(rnd *rand.Rand, l string) string {
	switch rnd.Intn(4) {
	case 0, 1:
		locs := numberRE.FindAllStringIndex(l, -1)
		if len(locs) == 0 {
			return l
		}
		loc := locs[rnd.Intn(len(locs))]
		return l[:loc[0]] + extremes[rnd.Intn(len(extremes))] + l[loc[1]:]
	case 2:
		i := strings.Index(l[rnd.Intn(len(l)):], `"`)
		if i < 0 {
			return l
		}
		start := strings.LastIndex(l[:len(l)-1], `":"`)
		if start < 0 {
			return l
		}
		end := strings.Index(l[start+3:], `"`)
		if end < 0 {
			return l
		}
		return l[:start+2] + badStrings[rnd.Intn(len(badStrings))] + l[start+3+end+1:]
	default:
		i := rnd.Intn(len(l))
		return l[:i] + l[i+1:]
	}
}

// checkContent fails when an accepted content file breaks what the rest
// of the package relies on.
func checkContent(t *testing.T, c *Content) {
	t.Helper()
	if !validBlockSize(c.BlockSize) || c.SegmentBlocks < 1 || c.SegmentBlocks > MaxSegmentBlocks ||
		c.Positions < 0 || c.Positions > maxPositions || c.lanes() < 1 || c.lanes() > MaxDataDrives {
		t.Fatalf("accepted header %+v", c.header)
	}
	for d, ps := range c.pieces {
		if d < 0 || d >= c.lanes() {
			t.Fatalf("accepted a file on drive %d of %d", d, c.lanes())
		}
		for i, p := range ps {
			if !p.valid() || p.End() > c.Positions || i > 0 && p.Start < ps[i-1].End() {
				t.Fatalf("accepted extents %v", ps)
			}
		}
	}
	for _, f := range c.files {
		if f.Blocks(c.BlockSize) != extentTotal(f.Extents) || inMeta(f.Path) {
			t.Fatalf("accepted file %+v", f)
		}
		if len(f.Extents) > 0 {
			c.at(f.Drive, f.Extents[0].Start)
		}
	}
	for _, e := range c.dirty {
		if !e.valid() {
			t.Fatalf("accepted dirty %v", c.dirty)
		}
	}
}

func sameGzipText(a, b []byte) bool {
	read := func(x []byte) []byte {
		zr, err := gzip.NewReader(bytes.NewReader(x))
		if err != nil {
			return nil
		}
		out, _ := io.ReadAll(zr)
		return out
	}
	ta := read(a)
	return ta != nil && bytes.Equal(ta, read(b))
}

func extentTotal(es []Extent) int64 {
	var n int64
	for _, e := range es {
		n += e.Count
	}
	return n
}

func TestContentMutations(t *testing.T) {
	ts, s, _ := filled(t, 3, 2)
	ts.put(0, "empty", 0)
	ts.sync(s)
	rc, err := ts.data[0].Get(ts.ctx, ContentName, 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(rc)
	rc.Close()
	lines := contentLines(t, raw)
	if c, err := readContent(bytes.NewReader(sealContent(lines))); err != nil {
		t.Fatalf("resealed content refused: %v", err)
	} else {
		checkContent(t, c)
	}
	rnd := rand.New(rand.NewSource(7))
	accepted := 0
	for i := range 4000 {
		m := append([]string(nil), lines...)
		for range 1 + rnd.Intn(3) {
			j := rnd.Intn(len(m))
			switch rnd.Intn(8) {
			case 0:
				m = append(m, m[1+rnd.Intn(len(m)-1)]) // a line twice
			case 1:
				if len(m) > 2 {
					m = append(m[:j], m[j+1:]...)
				}
			default:
				m[j] = mutateLine(rnd, m[j])
				if !strings.HasSuffix(m[j], "\n") {
					m[j] += "\n"
				}
			}
		}
		c, err := func() (c *Content, err error) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("mutation %d panicked: %v\n%s", i, r, strings.Join(m, ""))
				}
			}()
			return readContent(bytes.NewReader(sealContent(m)))
		}()
		if err == nil {
			accepted++
			checkContent(t, c)
		}
	}
	// Raw damage: flipped and cut bytes must be refused, never panic.
	for i := range 2000 {
		b := append([]byte(nil), raw...)
		if rnd.Intn(3) == 0 {
			b = b[:rnd.Intn(len(b))]
		} else {
			for range 1 + rnd.Intn(4) {
				b[rnd.Intn(len(b))] ^= byte(1 << rnd.Intn(8))
			}
		}
		// A flip in the gzip header's date or system byte changes nothing
		// that is read; anything else must be refused.
		if _, err := readContent(bytes.NewReader(b)); err == nil && !sameGzipText(b, raw) {
			t.Errorf("damage %d accepted", i)
		}
	}
	t.Logf("%d of 4000 structured mutations accepted", accepted)
}

func TestSegmentMutations(t *testing.T) {
	ts, s, _ := filled(t, 3, 2)
	c := s.content
	name := segmentName(1)
	rc, err := ts.parity[1].Get(ts.ctx, name, 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(rc)
	rc.Close()
	rnd := rand.New(rand.NewSource(9))
	try := func(i int, b []byte) {
		tr := memory.New(memory.Options{})
		tr.Put(ts.ctx, name, bytes.NewReader(b), int64(len(b)))
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("mutation %d panicked: %v", i, r)
			}
		}()
		m, err := readSegMeta(ts.ctx, tr, c, 1, 1)
		if err != nil {
			return
		}
		if m.size() != int64(len(b)) || m.blocks > c.SegmentBlocks || m.lanes > c.lanes() || m.blockSize != c.BlockSize {
			t.Fatalf("mutation %d accepted: %+v", i, m)
		}
		buf := make([]byte, c.BlockSize)
		for x := range m.blocks {
			for l := range c.lanes() {
				m.hash(x, l)
			}
			readParityBlock(ts.ctx, tr, m, 1, x, buf)
		}
	}
	// Trailer fields with a matching checksum.
	tsz := len(raw) - trailerSize
	for i := range 3000 {
		b := append([]byte(nil), raw...)
		tb := b[tsz:]
		switch rnd.Intn(4) {
		case 0:
			binary.LittleEndian.PutUint16(tb[6:], uint16(rnd.Intn(70)))
		case 1:
			binary.LittleEndian.PutUint32(tb[8:], uint32(1)<<rnd.Intn(32))
		case 2:
			binary.LittleEndian.PutUint32(tb[20:], uint32(rnd.Intn(5000)))
		default:
			tb[5+rnd.Intn(trailerSum-5)] ^= byte(1 << rnd.Intn(8))
		}
		if rnd.Intn(2) == 0 {
			b = b[rnd.Intn(tsz):]
			tb = b[len(b)-trailerSize:]
		}
		// Seal the trailer as the parser will read it.
		if m, err := parseTrailer(tb); err == nil && m.tables() <= int64(len(b)-trailerSize) {
			h := sha256.New()
			h.Write(b[m.tables() : len(b)-trailerSize])
			h.Write(tb[:trailerSum])
			copy(tb[trailerSum:], h.Sum(nil))
		}
		try(i, b)
	}
	// Raw damage.
	for i := range 2000 {
		b := append([]byte(nil), raw...)
		if rnd.Intn(3) == 0 {
			b = b[:rnd.Intn(len(b))]
		} else {
			b[tsz+rnd.Intn(len(b)-tsz)] ^= byte(1 << rnd.Intn(8))
		}
		try(i, b)
	}
}
