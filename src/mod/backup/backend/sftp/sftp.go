// Package sftp is the backend for a folder on an SSH server, through SFTP.
//
// The server's host key must be known (remote.Config.HostKey): an unknown
// or changed key stops the connection with a *remote.HostKeyError that
// names it, so the user can confirm it once. Files are written under a
// temporary name and renamed into place with the posix-rename extension
// where the server has it (OpenSSH does), and moved aside first where not.
package sftp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"strings"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"imuslab.com/arozos/mod/backup/backend/remote"
)

// Open connects to the server and serves the folder cfg.Path, which must
// exist (see remote.Tree.EnsureRoot).
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (*remote.Tree, error) {
	if cfg.Kind() != remote.SFTP {
		return nil, fmt.Errorf("sftp: not an SFTP location: %s", cfg.Scheme)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	auth, err := authMethods(sec)
	if err != nil {
		return nil, err
	}
	f := &fsys{cfg: cfg, opts: opts, auth: auth}
	f.sess = remote.NewSession(f.dial, broken)
	var feat remote.Features
	err = f.sess.Do(ctx, false, func(c *sftp.Client) error {
		_, posix := c.HasExtension("posix-rename@openssh.com")
		feat = remote.Features{AtomicReplace: posix, RangeRead: true, ModTimePrecision: time.Second}
		return nil
	})
	if err != nil {
		f.sess.Close()
		return nil, err
	}
	return remote.NewTree(f, cfg.Path, feat), nil
}

// HostKey connects only far enough to read the server's host key, for a
// user to confirm before the key is saved.
func HostKey(ctx context.Context, cfg remote.Config, opts remote.Options) (algorithm, fingerprint string, err error) {
	cfg.HostKey = ""
	conn, err := opts.DialContext(ctx, "tcp", cfg.Address())
	if err != nil {
		return "", "", err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	_ = conn.SetDeadline(time.Now().Add(opts.ConnectTimeout()))
	var hk *remote.HostKeyError
	sshCfg := &ssh.ClientConfig{
		User: cfg.User,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			hk = &remote.HostKeyError{Algorithm: key.Type(), Fingerprint: ssh.FingerprintSHA256(key)}
			return hk
		},
		Timeout: opts.ConnectTimeout(),
	}
	_, _, _, err = ssh.NewClientConn(conn, cfg.Address(), sshCfg)
	if hk != nil {
		return hk.Algorithm, hk.Fingerprint, nil
	}
	if err == nil {
		err = errors.New("the server sent no host key")
	}
	return "", "", err
}

func authMethods(sec remote.Secret) ([]ssh.AuthMethod, error) {
	var auth []ssh.AuthMethod
	if sec.PrivateKey != "" {
		var signer ssh.Signer
		var err error
		if sec.KeyPassphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(sec.PrivateKey), []byte(sec.KeyPassphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(sec.PrivateKey))
		}
		if err != nil {
			var missing *ssh.PassphraseMissingError
			if errors.As(err, &missing) {
				return nil, errors.New("the private key is protected by a passphrase: give it too")
			}
			return nil, fmt.Errorf("the private key cannot be read: %w", err)
		}
		auth = append(auth, ssh.PublicKeys(signer))
	}
	if pw := sec.Password; pw != "" {
		auth = append(auth, ssh.Password(pw), ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
			answers := make([]string, len(questions))
			for i := range answers {
				answers[i] = pw
			}
			return answers, nil
		}))
	}
	if len(auth) == 0 {
		return nil, errors.New("give a password or a private key")
	}
	return auth, nil
}

type fsys struct {
	cfg  remote.Config
	opts remote.Options
	auth []ssh.AuthMethod
	sess *remote.Session[*sftp.Client]
}

var _ remote.FS = (*fsys)(nil)

func (f *fsys) dial(ctx context.Context) (remote.Conn[*sftp.Client], error) {
	var none remote.Conn[*sftp.Client]
	conn, err := f.opts.DialContext(ctx, "tcp", f.cfg.Address())
	if err != nil {
		return none, err
	}
	// The handshake takes no context: a deadline and closing the
	// connection on cancel bound it instead.
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(f.opts.ConnectTimeout()))
	var hk *remote.HostKeyError
	want := f.cfg.HostKey
	sshCfg := &ssh.ClientConfig{
		User: f.cfg.User,
		Auth: f.auth,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			fp := ssh.FingerprintSHA256(key)
			if want != "" && fp == want {
				return nil
			}
			hk = &remote.HostKeyError{Algorithm: key.Type(), Fingerprint: fp, Expected: want}
			return hk
		},
		Timeout: f.opts.ConnectTimeout(),
	}
	c, chans, reqs, err := ssh.NewClientConn(conn, f.cfg.Address(), sshCfg)
	stopped := stop()
	if err != nil || !stopped {
		conn.Close()
		switch {
		case hk != nil:
			return none, hk
		case err == nil || ctx.Err() != nil:
			return none, ctx.Err()
		case strings.Contains(err.Error(), "unable to authenticate"):
			return none, remote.ErrAuth
		}
		return none, fmt.Errorf("sftp: %w", err)
	}
	_ = conn.SetDeadline(time.Time{})
	sc := ssh.NewClient(c, chans, reqs)
	client, err := sftp.NewClient(sc, sftp.UseConcurrentWrites(true))
	if err != nil {
		sc.Close()
		return none, fmt.Errorf("sftp: the server has no SFTP: %w", err)
	}
	done := make(chan struct{})
	go func() {
		_ = sc.Wait()
		close(done)
	}()
	go keepAlive(sc, done)
	return remote.Conn[*sftp.Client]{
		Client: client,
		Close: func() error {
			client.Close()
			return sc.Close()
		},
		Done: done,
	}, nil
}

// keepAlive keeps idle connections open through NAT routers and finds dead
// ones before the next request waits on them.
func keepAlive(sc *ssh.Client, done <-chan struct{}) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-done:
			return
		case <-t.C:
			if _, _, err := sc.SendRequest("keepalive@openssh.com", true, nil); err != nil {
				sc.Close()
				return
			}
		}
	}
}

func broken(err error) bool {
	return errors.Is(err, sftp.ErrSSHFxConnectionLost) || remote.IsNetError(err)
}

func infoOf(fi os.FileInfo) remote.FileInfo {
	m := fi.Mode()
	return remote.FileInfo{
		Name:    fi.Name(),
		Size:    fi.Size(),
		ModTime: fi.ModTime(),
		IsDir:   m.IsDir(),
		Other:   !m.IsDir() && !m.IsRegular(),
	}
}

// mapErr gives missing files the error the tree expects.
func mapErr(op, p string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrNotExist}
	}
	var se *sftp.StatusError
	if errors.As(err, &se) && se.FxCode() == sftp.ErrSSHFxNoSuchFile {
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrNotExist}
	}
	return err
}

func (f *fsys) Stat(ctx context.Context, p string) (remote.FileInfo, error) {
	var out remote.FileInfo
	err := f.sess.Do(ctx, true, func(c *sftp.Client) error {
		fi, err := c.Lstat(p)
		if err != nil {
			return mapErr("stat", p, err)
		}
		out = infoOf(fi)
		return nil
	})
	return out, err
}

func (f *fsys) ReadDir(ctx context.Context, p string) ([]remote.FileInfo, error) {
	var out []remote.FileInfo
	err := f.sess.Do(ctx, true, func(c *sftp.Client) error {
		list, err := c.ReadDir(p)
		if err != nil {
			return mapErr("readdir", p, err)
		}
		out = make([]remote.FileInfo, 0, len(list))
		for _, fi := range list {
			out = append(out, infoOf(fi))
		}
		return nil
	})
	return out, err
}

type section struct {
	*io.SectionReader
	f *sftp.File
}

func (s *section) Close() error { return s.f.Close() }

func (f *fsys) Open(ctx context.Context, p string, off, n int64) (io.ReadCloser, error) {
	var out io.ReadCloser
	err := f.sess.Do(ctx, true, func(c *sftp.Client) error {
		file, err := c.Open(p)
		if err != nil {
			return mapErr("open", p, err)
		}
		out = &section{SectionReader: io.NewSectionReader(file, off, n), f: file}
		return nil
	})
	return out, err
}

func (f *fsys) Create(ctx context.Context, p string, r io.Reader, _ int64) error {
	return f.sess.Do(ctx, false, func(c *sftp.Client) error {
		file, err := c.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return mapErr("create", p, err)
		}
		_, err = file.ReadFrom(r)
		if cerr := file.Close(); err == nil {
			err = cerr
		}
		return err
	})
}

func (f *fsys) Mkdir(ctx context.Context, p string) error {
	return f.sess.Do(ctx, true, func(c *sftp.Client) error {
		return mapErr("mkdir", p, c.Mkdir(p))
	})
}

func (f *fsys) Remove(ctx context.Context, p string) error {
	return f.sess.Do(ctx, true, func(c *sftp.Client) error {
		return mapErr("remove", p, c.Remove(p))
	})
}

func (f *fsys) RemoveDir(ctx context.Context, p string) error {
	return f.sess.Do(ctx, true, func(c *sftp.Client) error {
		return mapErr("rmdir", p, c.RemoveDirectory(p))
	})
}

func (f *fsys) Rename(ctx context.Context, from, to string, replace bool) error {
	return f.sess.Do(ctx, false, func(c *sftp.Client) error {
		if !replace {
			return mapErr("rename", from, c.Rename(from, to))
		}
		if _, ok := c.HasExtension("posix-rename@openssh.com"); !ok {
			return remote.ErrCannotReplace
		}
		err := c.PosixRename(from, to)
		if err != nil && !broken(err) {
			// Some servers list the extension and still refuse it.
			return fmt.Errorf("%w: %v", remote.ErrCannotReplace, err)
		}
		return err
	})
}

func (f *fsys) SetModTime(ctx context.Context, p string, t time.Time) error {
	return f.sess.Do(ctx, true, func(c *sftp.Client) error {
		return mapErr("chtimes", p, c.Chtimes(p, t, t))
	})
}

func (f *fsys) Close() error { return f.sess.Close() }
