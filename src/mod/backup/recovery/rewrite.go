package recovery

import (
	"context"
	"crypto/sha256"
	"fmt"
	"hash"
	"io"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

// Window returns the patches of an object for a range that starts at off,
// and where that range ends. Rewrite asks for one range after another, so a
// large object's patches are never in memory together.
type Window func(ctx context.Context, off int64) (patches []Patch, end int64, err error)

// Rewrite replaces a damaged object with a repaired one: its own bytes with
// the patches on top. The new object takes the old one's place only when it
// has the right SHA-256; otherwise the old one stays and the error is
// backup.ErrCorrupt.
func Rewrite(ctx context.Context, s backend.Store, name string, size int64, want [sha256.Size]byte, next Window, lim *runner.Limiter) error {
	p := &patcher{ctx: ctx, s: s, name: name, size: size, want: want, next: next, sum: sha256.New()}
	defer p.close()
	return s.Put(ctx, name, lim.Reader(ctx, p), size)
}

// patcher reads the repaired object.
type patcher struct {
	ctx  context.Context
	s    backend.Store
	name string
	size int64
	want [sha256.Size]byte
	next Window
	sum  hash.Hash

	off     int64
	end     int64 // of the window
	patches []Patch
	src     io.ReadCloser
	srcLeft int64
	err     error
}

func (p *patcher) close() {
	if p.src != nil {
		p.src.Close()
		p.src = nil
	}
}

func (p *patcher) Read(b []byte) (int, error) {
	if p.err != nil {
		return 0, p.err
	}
	n, err := p.read(b)
	p.sum.Write(b[:n])
	p.off += int64(n)
	if err == nil && p.off == p.size {
		p.close()
		if [sha256.Size]byte(p.sum.Sum(nil)) != p.want {
			// The last bytes are held back, so the store never sees a
			// complete object, however it treats the error.
			n, err = 0, fmt.Errorf("%w: the repaired copy of %s is not right", backup.ErrCorrupt, p.name)
		}
	}
	if err != nil {
		p.close()
		p.err = err
	}
	return n, err
}

func (p *patcher) read(b []byte) (int, error) {
	if p.off >= p.size {
		return 0, io.EOF
	}
	if len(b) == 0 {
		return 0, nil
	}
	if p.off >= p.end {
		patches, end, err := p.next(p.ctx, p.off)
		if err != nil {
			return 0, err
		}
		if end <= p.off || end > p.size {
			return 0, fmt.Errorf("%w: a repair of %s that does not cover it", backup.ErrCorrupt, p.name)
		}
		p.patches, p.end = patches, end
	}
	for len(p.patches) > 0 && p.patches[0].Offset+int64(len(p.patches[0].Data)) <= p.off {
		p.patches = p.patches[1:]
	}
	stop := p.end
	if len(p.patches) > 0 {
		if pt := p.patches[0]; pt.Offset <= p.off {
			p.close()
			return copy(b, pt.Data[p.off-pt.Offset:]), nil
		}
		stop = min(stop, p.patches[0].Offset)
	}
	if p.src == nil {
		rc, err := p.s.Get(p.ctx, p.name, p.off, stop-p.off)
		if err != nil {
			return 0, err
		}
		p.src, p.srcLeft = rc, stop-p.off
	}
	if int64(len(b)) > p.srcLeft {
		b = b[:p.srcLeft]
	}
	n, err := p.src.Read(b)
	p.srcLeft -= int64(n)
	if p.srcLeft == 0 {
		p.close()
		err = nil
	} else if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

// CopyFrom stores an object from another place, such as a second copy of
// the backup, if its content has the right SHA-256. It replaces a damaged
// one only when it is right.
func CopyFrom(ctx context.Context, s backend.Store, name string, size int64, want [sha256.Size]byte, r io.Reader, lim *runner.Limiter) error {
	c := &checkedReader{r: backend.ContextReader(ctx, r), left: size, want: want, sum: sha256.New(), name: name}
	return s.Put(ctx, name, lim.Reader(ctx, c), size)
}

type checkedReader struct {
	r    io.Reader
	left int64
	want [sha256.Size]byte
	sum  hash.Hash
	name string
	err  error
}

func (c *checkedReader) Read(b []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	if c.left == 0 {
		return 0, io.EOF
	}
	if int64(len(b)) > c.left {
		b = b[:c.left]
	}
	n, err := c.r.Read(b)
	c.sum.Write(b[:n])
	c.left -= int64(n)
	switch {
	case c.left == 0 && [sha256.Size]byte(c.sum.Sum(nil)) != c.want:
		n, err = 0, fmt.Errorf("%w: the other copy of %s is not the same file", backup.ErrCorrupt, c.name)
	case c.left == 0:
		err = nil
	case err == io.EOF:
		err = io.ErrUnexpectedEOF
	}
	c.err = err
	return n, err
}
