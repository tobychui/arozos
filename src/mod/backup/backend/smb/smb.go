// Package smb is the backend for a folder on a Windows or Samba share
// (SMB 2 and 3, NTLM sign-in).
//
// SMB cannot rename a file onto another through this client, so a file is
// replaced by moving the old copy aside, renaming the new one in and then
// removing the old copy; remote.Tree puts an old copy back when a crash
// interrupts the swap.
package smb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strings"
	"time"

	"github.com/hirochachacha/go-smb2"

	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/backup/backend/smb/interim"
)

// NTSTATUS codes the backend tells apart.
const (
	statusNoSuchFile         = 0xC000000F
	statusObjectNameNotFound = 0xC0000034
	statusObjectNameExists   = 0xC0000035
	statusObjectPathNotFound = 0xC000003A
	statusDeletePending      = 0xC0000056
	statusLogonFailure       = 0xC000006D
	statusAccountRestriction = 0xC000006E
	statusPasswordExpired    = 0xC0000071
	statusBadNetworkName     = 0xC00000CC
	statusNotFound           = 0xC0000225
)

// Open connects to the server and serves the folder below the share that
// cfg.Path names ("share/folder"). The folder must exist (see
// remote.Tree.EnsureRoot).
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (*remote.Tree, error) {
	if cfg.Kind() != remote.SMB {
		return nil, fmt.Errorf("smb: not an SMB location: %s", cfg.Scheme)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	share, folder := cfg.Split()
	f := &fsys{cfg: cfg, sec: sec, opts: opts, share: share}
	f.sess = remote.NewSession(f.dial, broken)
	if err := f.sess.Do(ctx, false, func(*smb2.Share) error { return nil }); err != nil {
		f.sess.Close()
		return nil, err
	}
	return remote.NewTree(f, folder, remote.Features{
		RangeRead:       true,
		CaseInsensitive: true,
		// SMB keeps 100 ns, but the disk underneath may be FAT; the mirror
		// measures the real precision on its first run.
		ModTimePrecision: 2 * time.Second,
	}), nil
}

type fsys struct {
	cfg   remote.Config
	sec   remote.Secret
	opts  remote.Options
	share string
	sess  *remote.Session[*smb2.Share]
}

var _ remote.FS = (*fsys)(nil)

func (f *fsys) dial(ctx context.Context) (remote.Conn[*smb2.Share], error) {
	var none remote.Conn[*smb2.Share]
	conn, err := f.opts.DialContext(ctx, "tcp", f.cfg.Address())
	if err != nil {
		return none, err
	}
	hctx, cancel := context.WithTimeout(ctx, f.opts.ConnectTimeout())
	defer cancel()
	d := &smb2.Dialer{Initiator: &smb2.NTLMInitiator{User: f.cfg.User, Password: f.sec.Password, Domain: f.cfg.Domain}}
	s, err := d.DialContext(hctx, interim.Conn(conn))
	if err != nil {
		conn.Close()
		if code(err) == statusLogonFailure || code(err) == statusAccountRestriction || code(err) == statusPasswordExpired {
			return none, remote.ErrAuth
		}
		return none, fmt.Errorf("smb: %w", err)
	}
	sh, err := s.Mount(f.share)
	if err != nil {
		s.Logoff()
		conn.Close()
		if code(err) == statusBadNetworkName {
			return none, fmt.Errorf("the server has no share named %q", f.share)
		}
		return none, fmt.Errorf("smb: %w", err)
	}
	return remote.Conn[*smb2.Share]{
		Client: sh,
		Close: func() error {
			sh.Umount()
			s.Logoff()
			return conn.Close()
		},
	}, nil
}

func code(err error) uint32 {
	var re *smb2.ResponseError
	if errors.As(err, &re) {
		return re.Code
	}
	return 0
}

func broken(err error) bool {
	var te *smb2.TransportError
	return errors.As(err, &te) || remote.IsNetError(err)
}

// mapErr turns the NT status codes of missing and existing names into the
// errors the tree expects.
func mapErr(op, p string, err error) error {
	if err == nil {
		return nil
	}
	switch code(err) {
	case statusNoSuchFile, statusObjectNameNotFound, statusObjectPathNotFound, statusNotFound, statusDeletePending:
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrNotExist}
	case statusObjectNameExists:
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrExist}
	}
	return err
}

// smbPath turns a slash path into the share's form ("" is the root).
func smbPath(p string) string {
	p = strings.TrimPrefix(p, "/")
	if p == "." {
		return ""
	}
	return strings.ReplaceAll(p, "/", `\`)
}

func infoOf(fi os.FileInfo) remote.FileInfo {
	m := fi.Mode()
	return remote.FileInfo{
		Name:    fi.Name(),
		Size:    fi.Size(),
		ModTime: fi.ModTime(),
		IsDir:   m.IsDir(),
		Other:   m&os.ModeSymlink != 0,
	}
}

func (f *fsys) Stat(ctx context.Context, p string) (remote.FileInfo, error) {
	var out remote.FileInfo
	err := f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		fi, err := sh.WithContext(ctx).Lstat(smbPath(p))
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
	err := f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		list, err := sh.WithContext(ctx).ReadDir(smbPath(p))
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
	f *smb2.File
}

func (s *section) Close() error { return s.f.Close() }

func (f *fsys) Open(ctx context.Context, p string, off, n int64) (io.ReadCloser, error) {
	var out io.ReadCloser
	err := f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		// The file outlives this call, so it must not carry ctx.
		file, err := sh.Open(smbPath(p))
		if err != nil {
			return mapErr("open", p, err)
		}
		out = &section{SectionReader: io.NewSectionReader(file, off, n), f: file}
		return nil
	})
	return out, err
}

func (f *fsys) Create(ctx context.Context, p string, r io.Reader, _ int64) error {
	return f.sess.Do(ctx, false, func(sh *smb2.Share) error {
		file, err := sh.WithContext(ctx).OpenFile(smbPath(p), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return mapErr("create", p, err)
		}
		_, err = io.Copy(file, r)
		if cerr := file.Close(); err == nil {
			err = cerr
		}
		return err
	})
}

func (f *fsys) Mkdir(ctx context.Context, p string) error {
	return f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		return mapErr("mkdir", p, sh.WithContext(ctx).Mkdir(smbPath(p), 0o755))
	})
}

func (f *fsys) Remove(ctx context.Context, p string) error {
	return f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		return mapErr("remove", p, sh.WithContext(ctx).Remove(smbPath(p)))
	})
}

func (f *fsys) RemoveDir(ctx context.Context, p string) error {
	return f.Remove(ctx, p)
}

func (f *fsys) Rename(ctx context.Context, from, to string, replace bool) error {
	if replace {
		return remote.ErrCannotReplace
	}
	return f.sess.Do(ctx, false, func(sh *smb2.Share) error {
		return mapErr("rename", from, sh.WithContext(ctx).Rename(smbPath(from), smbPath(to)))
	})
}

func (f *fsys) SetModTime(ctx context.Context, p string, t time.Time) error {
	return f.sess.Do(ctx, true, func(sh *smb2.Share) error {
		return mapErr("chtimes", p, sh.WithContext(ctx).Chtimes(smbPath(p), t, t))
	})
}

func (f *fsys) Close() error { return f.sess.Close() }
