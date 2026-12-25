package remote

import (
	"io"

	"imuslab.com/arozos/mod/backup/backend"
)

// ExactReader passes a body to a protocol and checks it has exactly the
// declared size. Protocols stop reading once they have that many bytes
// (an HTTP request with a Content-Length never asks for more), so the check
// for extra data happens before the last bytes are handed over: a body that
// is too long fails while the upload is still incomplete, and the server
// never sees a finished file.
type ExactReader struct {
	r     io.Reader
	size  int64
	left  int64
	count int64
	err   error // the first failure: the source's, or ErrSizeMismatch
	done  bool
}

// NewExactReader wraps r, which should yield size bytes (-1: unknown).
func NewExactReader(r io.Reader, size int64) *ExactReader {
	return &ExactReader{r: r, size: size, left: size}
}

func (e *ExactReader) Read(p []byte) (int, error) {
	if e.err != nil {
		return 0, e.err
	}
	if e.done {
		return 0, io.EOF
	}
	if e.size < 0 {
		n, err := e.r.Read(p)
		e.count += int64(n)
		if err != nil && err != io.EOF {
			e.err = err
		}
		if err == io.EOF {
			e.done = true
		}
		return n, err
	}
	if e.left == 0 {
		if err := e.peek(); err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > e.left {
		p = p[:e.left]
	}
	n, err := e.r.Read(p)
	e.count += int64(n)
	e.left -= int64(n)
	switch {
	case err == io.EOF && e.left > 0:
		e.err = backend.ErrSizeMismatch
		return n, e.err
	case err != nil && err != io.EOF:
		e.err = err
		return n, err
	case e.left == 0:
		// The last bytes: make sure nothing follows before giving them.
		if perr := e.peek(); perr != nil {
			return 0, perr
		}
		return n, io.EOF
	}
	return n, nil
}

// peek fails when the source has more data than declared.
func (e *ExactReader) peek() error {
	var b [1]byte
	for {
		k, err := e.r.Read(b[:])
		if k > 0 {
			e.err = backend.ErrSizeMismatch
			return e.err
		}
		if err == io.EOF {
			e.done = true
			return nil
		}
		if err != nil {
			e.err = err
			return err
		}
	}
}

// Count returns how many bytes were handed over.
func (e *ExactReader) Count() int64 { return e.count }

// Err returns the first failure of the source, or ErrSizeMismatch.
func (e *ExactReader) Err() error { return e.err }

// Check is called once the protocol reports success: it fails when fewer
// bytes than declared were read, or when the body failed in a way the
// protocol did not pass on.
func (e *ExactReader) Check() error {
	if e.err != nil {
		return e.err
	}
	if e.size >= 0 && e.count != e.size {
		return backend.ErrSizeMismatch
	}
	if e.size >= 0 && !e.done {
		if err := e.peek(); err != nil {
			return err
		}
	}
	return nil
}
