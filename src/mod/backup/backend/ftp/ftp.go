// Package ftp is the backend for a folder on an FTP or FTPS server.
//
// FTP runs one transfer per connection, so the backend keeps a small pool
// of signed-in connections (remote.Options.MaxConns). Data connections go
// through the same dialer as the control connection, so a dialer that keeps
// users off the local network covers passive mode addresses too.
//
// Modification times need MFMT (most servers have it); without it the
// server can hold versioned backups but not mirrors. Times are read with
// MLST/MLSD where the server has them, else from LIST to the minute.
package ftp

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/textproto"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/jlaffaye/ftp"

	"imuslab.com/arozos/mod/backup/backend/remote"
)

// Open connects to the server and serves the folder cfg.Path, which must
// exist (see remote.Tree.EnsureRoot).
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (*remote.Tree, error) {
	if cfg.Kind() != remote.FTP {
		return nil, fmt.Errorf("ftp: not an FTP location: %s", cfg.Scheme)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	f := &fsys{cfg: cfg, sec: sec, opts: opts, sem: make(chan struct{}, opts.Conns())}
	c, err := f.get(ctx)
	if err != nil {
		return nil, err
	}
	f.mlsd = c.c.IsTimePreciseInList()
	f.mfmt = c.c.IsSetTimeSupported()
	f.put(c, nil)
	feat := remote.Features{RangeRead: true, ModTimePrecision: time.Second}
	if !f.mfmt || !f.mlsd {
		// Without MFMT times cannot be set, and without MLSD a listing
		// shows older files with the day only.
		feat.ModTimePrecision = 0
	}
	return remote.NewTree(f, cfg.Path, feat), nil
}

type fsys struct {
	cfg  remote.Config
	sec  remote.Secret
	opts remote.Options
	sem  chan struct{} // one slot per connection in use

	mlsd, mfmt bool

	mu     sync.Mutex
	idle   []*pooled
	closed bool
}

var _ remote.FS = (*fsys)(nil)

type pooled struct {
	c    *ftp.ServerConn
	used time.Time
}

// idleCheck is how long a pooled connection may sit before it is tested
// with NOOP, since servers drop idle connections after a few minutes.
const idleCheck = 20 * time.Second

func (f *fsys) connect(ctx context.Context) (*ftp.ServerConn, error) {
	tlsCfg := f.cfg.TLSConfig()
	implicit := f.cfg.ImplicitTLS()
	var mu sync.Mutex
	first := true
	// The library dials data connections with this function too, and does
	// not wrap them in TLS when a function is given: do it here.
	dial := func(network, addr string) (net.Conn, error) {
		mu.Lock()
		control := first
		first = false
		mu.Unlock()
		// Data connections (passive mode) go through the same dialer,
		// so its address checks cover them too.
		dctx := context.Background()
		if control {
			dctx = ctx
		}
		conn, err := f.opts.DialContext(dctx, network, addr)
		if err != nil || !f.cfg.TLS() || (control && !implicit) {
			return conn, err
		}
		tc := tls.Client(conn, tlsCfg)
		if control {
			return tc, nil
		}
		return &dataConn{tc}, nil
	}
	options := []ftp.DialOption{
		ftp.DialWithContext(ctx),
		ftp.DialWithTimeout(f.opts.ConnectTimeout()),
		ftp.DialWithShutTimeout(f.opts.ConnectTimeout()),
		ftp.DialWithDialFunc(dial),
	}
	switch {
	case implicit:
		options = append(options, ftp.DialWithTLS(tlsCfg))
	case f.cfg.TLS():
		options = append(options, ftp.DialWithExplicitTLS(tlsCfg))
	}
	c, err := ftp.Dial(f.cfg.Address(), options...)
	if err != nil {
		return nil, tlsError(fmt.Errorf("ftp: %w", err))
	}
	user, pass := f.cfg.User, f.sec.Password
	if user == "" {
		user, pass = "anonymous", "anonymous"
	}
	if err := c.Login(user, pass); err != nil {
		c.Quit()
		var te *textproto.Error
		if errors.As(err, &te) && te.Code == ftp.StatusNotLoggedIn {
			return nil, remote.ErrAuth
		}
		return nil, tlsError(fmt.Errorf("ftp: %w", err))
	}
	return c, nil
}

// dataConn closes an encrypted data connection gracefully. Closing a
// socket with unread data resets it, and with TLS 1.3 there always is some
// (the server's session tickets), so the server would lose the end of an
// upload.
type dataConn struct{ *tls.Conn }

func (c *dataConn) Close() error {
	_ = c.Conn.CloseWrite()
	_ = c.Conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.Copy(io.Discard, c.Conn)
	return c.Conn.Close()
}

// tlsError brings a refused certificate to the top, so callers can offer
// to trust it.
func tlsError(err error) error {
	var ce *remote.CertificateError
	if errors.As(err, &ce) {
		return ce
	}
	return err
}

func (f *fsys) get(ctx context.Context) (*pooled, error) {
	select {
	case f.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	for {
		f.mu.Lock()
		if f.closed {
			f.mu.Unlock()
			<-f.sem
			return nil, remote.ErrClosed
		}
		var p *pooled
		if n := len(f.idle); n > 0 {
			p = f.idle[n-1]
			f.idle = f.idle[:n-1]
		}
		f.mu.Unlock()
		if p == nil {
			break
		}
		if time.Since(p.used) < idleCheck || p.c.NoOp() == nil {
			return p, nil
		}
		p.c.Quit()
	}
	c, err := f.connect(ctx)
	if err != nil {
		<-f.sem
		return nil, err
	}
	return &pooled{c: c, used: time.Now()}, nil
}

// put returns a connection to the pool, or closes it when err shows it may
// be out of step with the server.
func (f *fsys) put(p *pooled, err error) {
	defer func() { <-f.sem }()
	if err != nil && !isReply(err) {
		p.c.Quit()
		return
	}
	p.used = time.Now()
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		p.c.Quit()
		return
	}
	f.idle = append(f.idle, p)
}

// isReply reports an error the server answered with, after which the
// connection is still in a known state.
func isReply(err error) bool {
	var te *textproto.Error
	return errors.As(err, &te)
}

func (f *fsys) do(ctx context.Context, retry bool, fn func(c *ftp.ServerConn) error) error {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		p, err := f.get(ctx)
		if err != nil {
			return err
		}
		err = fn(p.c)
		f.put(p, err)
		if err == nil || isReply(err) || !retry || attempt > 0 || errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
}

// mapErr turns "550 no such file" style replies into fs.ErrNotExist. FTP
// uses 550 for refusals too; the tree only reads it as "missing" where that
// is the likely meaning and checks again where it matters.
func mapErr(op, p string, err error) error {
	var te *textproto.Error
	if errors.As(err, &te) && (te.Code == ftp.StatusFileUnavailable || te.Code == ftp.StatusFileActionIgnored) {
		return &fs.PathError{Op: op, Path: p, Err: fmt.Errorf("%w (%s)", fs.ErrNotExist, strings.TrimSpace(te.Msg))}
	}
	return err
}

func infoOf(e *ftp.Entry) remote.FileInfo {
	fi := remote.FileInfo{Name: e.Name, Size: int64(e.Size), ModTime: e.Time}
	switch e.Type {
	case ftp.EntryTypeFolder:
		fi.IsDir, fi.Size = true, 0
	case ftp.EntryTypeFile:
	default:
		fi.Other = true
	}
	return fi
}

func (f *fsys) Stat(ctx context.Context, p string) (remote.FileInfo, error) {
	var out remote.FileInfo
	err := f.do(ctx, true, func(c *ftp.ServerConn) error {
		e, err := c.GetEntry(p)
		if err == nil {
			out = infoOf(e)
			out.Name = path.Base(p)
			return nil
		}
		var te *textproto.Error
		if !errors.As(err, &te) || (te.Code != ftp.StatusNotImplemented && te.Code != ftp.StatusCommandNotImplemented) {
			return mapErr("stat", p, err)
		}
		// No MLST: find the name in its folder's listing.
		dir, base := path.Dir(p), path.Base(p)
		if p == "/" || p == "." || base == "" {
			out = remote.FileInfo{Name: p, IsDir: true}
			return nil
		}
		list, err := c.List(dir)
		if err != nil {
			return mapErr("stat", p, err)
		}
		for _, e := range list {
			if e.Name == base {
				out = infoOf(e)
				return nil
			}
		}
		return &fs.PathError{Op: "stat", Path: p, Err: fs.ErrNotExist}
	})
	return out, err
}

func (f *fsys) ReadDir(ctx context.Context, p string) ([]remote.FileInfo, error) {
	if !f.mlsd {
		// LIST of a file lists the file itself.
		fi, err := f.Stat(ctx, p)
		if err != nil {
			return nil, err
		}
		if !fi.IsDir {
			return nil, fmt.Errorf("%s is not a folder", p)
		}
	}
	var out []remote.FileInfo
	err := f.do(ctx, true, func(c *ftp.ServerConn) error {
		list, err := c.List(p)
		if err != nil {
			return mapErr("readdir", p, err)
		}
		out = out[:0]
		for _, e := range list {
			if e.Name == "." || e.Name == ".." || e.Name == "" {
				continue
			}
			out = append(out, infoOf(e))
		}
		return nil
	})
	return out, err
}

// retr is a download; its connection goes back to the pool when it is
// closed, or is dropped when the transfer did not end cleanly.
type retr struct {
	f    *fsys
	p    *pooled
	resp *ftp.Response
	left int64
	once sync.Once
}

func (r *retr) Read(b []byte) (int, error) {
	if r.left <= 0 {
		return 0, io.EOF
	}
	if int64(len(b)) > r.left {
		b = b[:r.left]
	}
	n, err := r.resp.Read(b)
	r.left -= int64(n)
	return n, err
}

func (r *retr) Close() error {
	var err error
	r.once.Do(func() {
		err = r.resp.Close()
		if err != nil {
			// Closed early (426) or broken: the connection is out of step.
			r.f.put(r.p, io.ErrUnexpectedEOF)
			if r.left <= 0 {
				err = nil
			}
			return
		}
		r.f.put(r.p, nil)
	})
	return err
}

func (f *fsys) Open(ctx context.Context, p string, off, n int64) (io.ReadCloser, error) {
	pc, err := f.get(ctx)
	if err != nil {
		return nil, err
	}
	resp, err := pc.c.RetrFrom(p, uint64(off))
	if err != nil {
		f.put(pc, err)
		return nil, mapErr("open", p, err)
	}
	return &retr{f: f, p: pc, resp: resp, left: n}, nil
}

func (f *fsys) Create(ctx context.Context, p string, r io.Reader, _ int64) error {
	return f.do(ctx, false, func(c *ftp.ServerConn) error {
		return mapErr("create", p, c.Stor(p, r))
	})
}

func (f *fsys) Mkdir(ctx context.Context, p string) error {
	return f.do(ctx, true, func(c *ftp.ServerConn) error {
		return c.MakeDir(p)
	})
}

func (f *fsys) Remove(ctx context.Context, p string) error {
	return f.do(ctx, true, func(c *ftp.ServerConn) error {
		return mapErr("remove", p, c.Delete(p))
	})
}

func (f *fsys) RemoveDir(ctx context.Context, p string) error {
	return f.do(ctx, true, func(c *ftp.ServerConn) error {
		return mapErr("rmdir", p, c.RemoveDir(p))
	})
}

func (f *fsys) Rename(ctx context.Context, from, to string, replace bool) error {
	return f.do(ctx, false, func(c *ftp.ServerConn) error {
		err := c.Rename(from, to)
		if err != nil && replace && isReply(err) {
			// Many servers replace on RNTO; the others refuse.
			return fmt.Errorf("%w: %v", remote.ErrCannotReplace, err)
		}
		return mapErr("rename", from, err)
	})
}

func (f *fsys) SetModTime(ctx context.Context, p string, t time.Time) error {
	if !f.mfmt {
		return remote.ErrNoModTime
	}
	return f.do(ctx, true, func(c *ftp.ServerConn) error {
		return mapErr("mfmt", p, c.SetTime(p, t))
	})
}

func (f *fsys) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	for _, p := range f.idle {
		p.c.Quit()
	}
	f.idle = nil
	return nil
}
