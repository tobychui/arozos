// Package chunker cuts a stream into content-defined chunks with FastCDC
// (FORMAT.md 6.2.4.1). The same bytes are cut at the same places wherever
// they sit in a file, so an edit changes only the chunks around it and a
// repository stores the rest once.
package chunker

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/bits"
)

// Params are the chunk sizes in bytes.
type Params struct {
	Min int `json:"min"`
	Avg int `json:"avg"`
	Max int `json:"max"`
}

// Default sizes: 256 KiB to 4 MiB, about 1 MiB on average. The 4 MiB
// ceiling lets one chunk travel in one request where requests are capped.
var Default = Params{Min: 256 << 10, Avg: 1 << 20, Max: 4 << 20}

// Limits of Params.
const (
	MinMin = 64 << 10 // the smallest Min allowed
	MaxMax = 8 << 20  // the largest Max allowed
)

// Validate checks the sizes against FORMAT.md 6.2.1.
func (p Params) Validate() error {
	switch {
	case p.Min < MinMin:
		return fmt.Errorf("chunker: min %d is below %d", p.Min, MinMin)
	case p.Avg <= 0 || p.Avg&(p.Avg-1) != 0:
		return fmt.Errorf("chunker: avg %d is not a power of two", p.Avg)
	case p.Min > p.Avg || p.Avg > p.Max:
		return fmt.Errorf("chunker: sizes must grow: min %d, avg %d, max %d", p.Min, p.Avg, p.Max)
	case p.Max > MaxMax:
		return fmt.Errorf("chunker: max %d is above %d", p.Max, MaxMax)
	case bits.TrailingZeros(uint(p.Avg)) < 3:
		return errors.New("chunker: avg is too small")
	}
	return nil
}

// Gear is the table of the rolling hash.
type Gear [256]uint64

// NewGear derives the table from a 32-byte seed: entry i is the first 8
// bytes, big-endian, of SHA-256(seed || i).
func NewGear(seed [32]byte) *Gear {
	var g Gear
	var in [33]byte
	copy(in[:], seed[:])
	for i := range g {
		in[32] = byte(i)
		sum := sha256.Sum256(in[:])
		g[i] = binary.BigEndian.Uint64(sum[:8])
	}
	return &g
}

// Cutter finds chunk boundaries for one set of sizes and one gear table.
// It holds no state between calls and is safe for concurrent use.
type Cutter struct {
	p            Params
	gear         *Gear
	maskS, maskL uint64
}

// NewCutter checks p and returns a Cutter.
func NewCutter(p Params, g *Gear) (*Cutter, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	b := bits.TrailingZeros(uint(p.Avg))
	return &Cutter{
		p:     p,
		gear:  g,
		maskS: ^uint64(0) << (64 - (b + 2)),
		maskL: ^uint64(0) << (64 - (b - 2)),
	}, nil
}

// Params returns the sizes.
func (c *Cutter) Params() Params { return c.p }

// Cut returns the length of the chunk at the start of d. d must hold Max
// bytes, or all that is left of the stream.
func (c *Cutter) Cut(d []byte) int {
	n := len(d)
	if n <= c.p.Min {
		return n
	}
	if n > c.p.Max {
		n = c.p.Max
	}
	normal := c.p.Avg
	if normal > n {
		normal = n
	}
	g := c.gear
	var fp uint64
	i := c.p.Min
	for ; i < normal; i++ {
		fp = fp<<1 + g[d[i]]
		if fp&c.maskS == 0 {
			return i + 1
		}
	}
	for ; i < n; i++ {
		fp = fp<<1 + g[d[i]]
		if fp&c.maskL == 0 {
			return i + 1
		}
	}
	return n
}

// Chunker reads a stream and returns its chunks one by one.
type Chunker struct {
	c     *Cutter
	r     io.Reader
	buf   []byte
	start int
	end   int
	eof   bool
	err   error
}

// New returns a Chunker that reads r. The buffer, Max bytes, is kept across
// Reset.
func New(c *Cutter, r io.Reader) *Chunker {
	return &Chunker{c: c, r: r, buf: make([]byte, c.p.Max)}
}

// Reset starts over on another stream.
func (k *Chunker) Reset(r io.Reader) {
	k.r, k.start, k.end, k.eof, k.err = r, 0, 0, false, nil
}

// Next returns the next chunk, which stays valid until the next call, or
// io.EOF after the last one. A read error is returned once and then again
// on every call.
func (k *Chunker) Next() ([]byte, error) {
	if k.err != nil {
		return nil, k.err
	}
	if !k.eof && k.end-k.start < len(k.buf) {
		if k.start > 0 {
			k.end = copy(k.buf, k.buf[k.start:k.end])
			k.start = 0
		}
		for empty := 0; k.end < len(k.buf); {
			n, err := k.r.Read(k.buf[k.end:])
			k.end += n
			if err == io.EOF {
				k.eof = true
				break
			}
			if err != nil {
				k.err = err
				return nil, err
			}
			if n > 0 {
				empty = 0
			} else if empty++; empty >= 100 {
				k.err = io.ErrNoProgress
				return nil, k.err
			}
		}
	}
	if k.start == k.end {
		return nil, io.EOF
	}
	n := k.c.Cut(k.buf[k.start:k.end])
	chunk := k.buf[k.start : k.start+n]
	k.start += n
	return chunk, nil
}
