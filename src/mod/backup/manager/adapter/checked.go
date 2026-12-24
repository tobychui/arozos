package adapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/source"
)

// checkedTree asks the owner's access before every call and charges writes
// to the owner's quota. Names inside .arozbackup are the backup's own
// bookkeeping and are charged like any other file.
type checkedTree struct {
	inner  backend.Tree
	folder Folder
	access Access
	quota  Quota
}

func (t *checkedTree) read(name string) error {
	if !t.access.CanRead(t.folder.vpath(name)) {
		return fmt.Errorf("%w: %s", ErrAccess, t.folder.vpath(name))
	}
	return nil
}

func (t *checkedTree) write(name string) error {
	if t.folder.ReadOnly || !t.access.CanWrite(t.folder.vpath(name)) {
		return fmt.Errorf("%w: %s", ErrAccess, t.folder.vpath(name))
	}
	return nil
}

// sizeOf is the size of an existing file, 0 when there is none.
func (t *checkedTree) sizeOf(ctx context.Context, name string) int64 {
	info, err := t.inner.Stat(ctx, name)
	if err != nil || info.IsDir {
		return 0
	}
	return info.Size
}

func (t *checkedTree) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := t.read(name); err != nil {
		return backend.Info{}, err
	}
	return t.inner.Stat(ctx, name)
}

func (t *checkedTree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := t.read(name); err != nil {
		return nil, err
	}
	return t.inner.Get(ctx, name, off, length)
}

// ErrQuota is returned when a write would take the owner over their
// storage quota.
var ErrQuota = errors.New("the owner of this backup job has no storage space left")

func (t *checkedTree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if err := t.write(name); err != nil {
		return err
	}
	var old int64
	if t.quota != nil {
		old = t.sizeOf(ctx, name)
		if size > old && !t.quota.HaveSpace(size-old) {
			return ErrQuota
		}
	}
	if err := t.inner.Put(ctx, name, r, size); err != nil {
		return err
	}
	if t.quota != nil {
		t.quota.Reclaim(old)
		t.quota.Allocate(t.sizeOf(ctx, name))
	}
	return nil
}

func (t *checkedTree) Delete(ctx context.Context, name string) error {
	if err := t.write(name); err != nil {
		return err
	}
	var old int64
	if t.quota != nil {
		old = t.sizeOf(ctx, name)
	}
	if err := t.inner.Delete(ctx, name); err != nil {
		return err
	}
	if t.quota != nil {
		t.quota.Reclaim(old)
	}
	return nil
}

func (t *checkedTree) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	if err := t.read(prefix); err != nil {
		return err
	}
	return t.inner.List(ctx, prefix, fn)
}

func (t *checkedTree) Capabilities() backend.Capabilities { return t.inner.Capabilities() }
func (t *checkedTree) Close() error                       { return t.inner.Close() }

func (t *checkedTree) MkdirAll(ctx context.Context, dir string) error {
	if err := t.write(dir); err != nil {
		return err
	}
	return t.inner.MkdirAll(ctx, dir)
}

func (t *checkedTree) Rename(ctx context.Context, from, to string) error {
	if err := t.write(from); err != nil {
		return err
	}
	if err := t.write(to); err != nil {
		return err
	}
	var replaced int64
	if t.quota != nil {
		replaced = t.sizeOf(ctx, to)
	}
	if err := t.inner.Rename(ctx, from, to); err != nil {
		return err
	}
	if t.quota != nil {
		t.quota.Reclaim(replaced)
	}
	return nil
}

func (t *checkedTree) SetModTime(ctx context.Context, name string, mt time.Time) error {
	if err := t.write(name); err != nil {
		return err
	}
	return t.inner.SetModTime(ctx, name, mt)
}

// SetMode passes through when the inner tree keeps permission bits.
func (t *checkedTree) SetMode(ctx context.Context, name string, mode fs.FileMode) error {
	if err := t.write(name); err != nil {
		return err
	}
	m := backend.Modes(t.inner)
	if m == nil {
		return errors.ErrUnsupported
	}
	return m.SetMode(ctx, name, mode)
}

func (t *checkedTree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := t.read(dir); err != nil {
		return nil, err
	}
	return t.inner.ReadDir(ctx, dir)
}

func (t *checkedTree) RemoveDir(ctx context.Context, dir string) error {
	if err := t.write(dir); err != nil {
		return err
	}
	return t.inner.RemoveDir(ctx, dir)
}

// CleanTemp passes through when the inner tree can find leftovers.
func (t *checkedTree) CleanTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	c, ok := t.inner.(backend.TempCleaner)
	if !ok {
		return 0, nil
	}
	if err := t.write(""); err != nil {
		return 0, err
	}
	return c.CleanTemp(ctx, olderThan)
}

var (
	_ backend.TempCleaner = (*checkedTree)(nil)
	_ backend.ModeSetter  = (*checkedTree)(nil)
)

// checkedSource asks the owner's read access before every call.
type checkedSource struct {
	inner  source.Source
	folder Folder
	access Access
}

func (s *checkedSource) check(p string) error {
	if !s.access.CanRead(s.folder.vpath(p)) {
		return fmt.Errorf("%w: %s", ErrAccess, s.folder.vpath(p))
	}
	return nil
}

func (s *checkedSource) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	if err := s.check(dir); err != nil {
		return nil, err
	}
	return s.inner.ReadDir(ctx, dir)
}

func (s *checkedSource) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	if err := s.check(p); err != nil {
		return nil, err
	}
	return s.inner.Open(ctx, p)
}

func (s *checkedSource) Stat(ctx context.Context, p string) (source.Entry, error) {
	if err := s.check(p); err != nil {
		return source.Entry{}, err
	}
	return s.inner.Stat(ctx, p)
}

func (s *checkedSource) Close() error { return s.inner.Close() }
