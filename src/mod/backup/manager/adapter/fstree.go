package adapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/names"
	"imuslab.com/arozos/mod/backup/internal/times"
	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/filesystem"
)

// fsTree is a backend.Tree over a drive's FileSystemAbstraction, for
// network drives. Names are joined to the folder's real path in the drive.
//
// Put writes to a temporary name and renames it into place. Servers whose
// rename does not replace an existing file (SFTP version 3, some SMB
// servers) get the old file removed first, so a failure at that exact
// moment can leave the name missing until the next run copies it again;
// the mirror journal and hash list never point at a half-written file.
type fsTree struct {
	fs   filesystem.FileSystemAbstraction
	root string
}

// newFSTree opens a folder of a drive, creating it when create is set.
func newFSTree(f Folder, create bool) (*fsTree, error) {
	if f.FS == nil {
		return nil, errors.New("adapter: the drive is not mounted")
	}
	root := strings.TrimSuffix(toSlash(f.Root), "/")
	if root == "" {
		root = "/"
	}
	if create {
		if err := f.FS.MkdirAll(root, 0o775); err != nil && !f.FS.IsDir(root) {
			return nil, fmt.Errorf("create the backup folder: %w", err)
		}
	}
	if !f.FS.IsDir(root) {
		return nil, fmt.Errorf("the backup folder %s is not a folder", f.VPath)
	}
	return &fsTree{fs: f.FS, root: root}, nil
}

func toSlash(p string) string {
	return strings.ReplaceAll(p, "\\", "/")
}

func (t *fsTree) full(name string) string {
	if name == "" {
		return t.root
	}
	return path.Join(t.root, name)
}

func notExist(name string) error {
	return &fs.PathError{Op: "stat", Path: name, Err: backend.ErrNotExist}
}

// isMissing tells whether err from Stat(p) means that nothing is there. A
// lost connection gives an error as well, and taking it for a missing file
// would make a run delete or replace what it cannot see. Drives say
// fs.ErrNotExist; for any other error the listing of the folder decides.
// (FileExists does not help: it is false whenever Stat fails.)
func isMissing(d filesystem.FileSystemAbstraction, p string, err error) bool {
	if errors.Is(err, fs.ErrNotExist) {
		return true
	}
	dir, name := path.Dir(p), path.Base(p)
	if dir == p || name == "." || name == "/" {
		return false
	}
	entries, lerr := d.ReadDir(dir)
	if lerr != nil {
		return errors.Is(lerr, fs.ErrNotExist)
	}
	for _, e := range entries {
		if strings.EqualFold(e.Name(), name) {
			return false
		}
	}
	// Some drives list an unreachable folder as an empty one.
	return len(entries) > 0 || d.IsDir(dir)
}

// stat describes a name; ok is false when nothing is there.
func (t *fsTree) stat(name string) (fs.FileInfo, bool, error) {
	fi, err := t.fs.Stat(t.full(name))
	if err != nil {
		if isMissing(t.fs, t.full(name), err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	if !fi.IsDir() && !fi.Mode().IsRegular() {
		return nil, false, nil // links and devices are not backup data
	}
	return fi, true, nil
}

func infoOf(name string, fi fs.FileInfo) backend.Info {
	info := backend.Info{Name: name, ModTime: times.Clamp(fi.ModTime()), IsDir: fi.IsDir()}
	if !fi.IsDir() {
		info.Size = fi.Size()
	}
	return info
}

func (t *fsTree) Capabilities() backend.Capabilities {
	return backend.Capabilities{Directories: true, ModTimePrecision: 2 * time.Second}
}

func (t *fsTree) Close() error { return nil }

func (t *fsTree) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := backend.ValidName(name); err != nil {
		return backend.Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return backend.Info{}, err
	}
	fi, ok, err := t.stat(name)
	if err != nil {
		return backend.Info{}, err
	}
	if !ok {
		return backend.Info{}, notExist(name)
	}
	return infoOf(name, fi), nil
}

func (t *fsTree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := backend.ValidName(name); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fi, ok, err := t.stat(name)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, notExist(name)
	}
	if fi.IsDir() {
		return nil, fmt.Errorf("get %s: %w", name, backend.ErrIsDir)
	}
	n, err := backend.CheckRange(fi.Size(), off, length)
	if err != nil {
		return nil, fmt.Errorf("get %s [%d, %d) of %d bytes: %w", name, off, off+length, fi.Size(), err)
	}
	rc, err := t.fs.ReadStream(t.full(name))
	if err != nil {
		return nil, err
	}
	if off > 0 {
		if _, err := io.CopyN(io.Discard, rc, off); err != nil {
			rc.Close()
			return nil, fmt.Errorf("get %s: %w", name, backend.ErrRange)
		}
	}
	return &limited{r: io.LimitReader(rc, n), c: rc, want: n}, nil
}

// limited reads a range and reports a file that got shorter as ErrRange.
type limited struct {
	r    io.Reader
	c    io.Closer
	want int64
	got  int64
}

func (l *limited) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	l.got += int64(n)
	if err == io.EOF && l.got < l.want {
		return n, backend.ErrRange
	}
	return n, err
}

func (l *limited) Close() error { return l.c.Close() }

// exact passes through a stream and remembers whether it had the expected
// number of bytes.
type exact struct {
	r        io.Reader
	size     int64
	n        int64
	mismatch bool
}

func (e *exact) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	e.n += int64(n)
	if e.size >= 0 && e.n > e.size {
		e.mismatch = true
		return n, backend.ErrSizeMismatch
	}
	if err == io.EOF && e.size >= 0 && e.n != e.size {
		e.mismatch = true
		return n, backend.ErrSizeMismatch
	}
	return n, err
}

func (t *fsTree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if fi, ok, err := t.stat(name); err != nil {
		return fmt.Errorf("put %s: %w", name, err)
	} else if ok && fi.IsDir() {
		return fmt.Errorf("put %s: %w", name, backend.ErrIsDir)
	}
	if dir := path.Dir(name); dir != "." {
		if err := t.fs.MkdirAll(t.full(dir), 0o775); err != nil {
			return err
		}
	}
	tmp := path.Join(path.Dir(t.full(name)), backend.TempName())
	in := &exact{r: backend.ContextReader(ctx, r), size: size}
	err := t.fs.WriteStream(tmp, in, 0o664)
	if err == nil && in.mismatch {
		err = backend.ErrSizeMismatch
	}
	if err == nil && size >= 0 {
		// A short stream may end without the writer noticing
		if got := t.fs.GetFileSize(tmp); got != size {
			err = backend.ErrSizeMismatch
		}
	}
	if err == nil {
		err = t.replace(tmp, t.full(name))
	}
	if err != nil {
		_ = t.fs.Remove(tmp)
		if in.mismatch || errors.Is(err, backend.ErrSizeMismatch) {
			return fmt.Errorf("put %s: %w", name, backend.ErrSizeMismatch)
		}
		return fmt.Errorf("put %s: %w", name, err)
	}
	return nil
}

// replace renames from over to, removing to first where the server's
// rename refuses to replace a file.
func (t *fsTree) replace(from, to string) error {
	err := t.fs.Rename(from, to)
	if err == nil {
		return nil
	}
	if !t.fs.FileExists(to) || t.fs.IsDir(to) {
		return err
	}
	if rerr := t.fs.Remove(to); rerr != nil {
		return err
	}
	return t.fs.Rename(from, to)
}

func (t *fsTree) Delete(ctx context.Context, name string) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, ok, err := t.stat(name)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	if fi.IsDir() {
		return fmt.Errorf("delete %s: %w", name, backend.ErrIsDir)
	}
	if err := t.fs.Remove(t.full(name)); err != nil {
		if _, ok, serr := t.stat(name); ok || serr != nil {
			return err
		}
	}
	return nil
}

func (t *fsTree) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	dir, err := backend.ListDir(prefix)
	if err != nil {
		return err
	}
	if dir != "" {
		fi, ok, err := t.stat(dir)
		if err != nil {
			return err
		}
		if !ok || !fi.IsDir() {
			return nil // nothing under this prefix
		}
	}
	return t.walk(ctx, dir, func(info backend.Info) (bool, error) {
		if info.IsDir {
			return strings.HasPrefix(info.Name+"/", prefix) || strings.HasPrefix(prefix, info.Name+"/"), nil
		}
		if strings.HasPrefix(info.Name, prefix) {
			return false, fn(info)
		}
		return false, nil
	})
}

// walk visits everything below dir; for a directory, fn says whether to
// descend into it.
func (t *fsTree) walk(ctx context.Context, dir string, fn func(backend.Info) (bool, error)) error {
	entries, err := t.ReadDir(ctx, dir)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil // removed while listing
		}
		return err
	}
	for _, e := range entries {
		descend, err := fn(e)
		if err != nil {
			return err
		}
		if e.IsDir && descend {
			if err := t.walk(ctx, e.Name, fn); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *fsTree) MkdirAll(ctx context.Context, dir string) error {
	if err := backend.ValidName(dir); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if fi, ok, _ := t.stat(dir); ok {
		if !fi.IsDir() {
			return fmt.Errorf("create directory %s: %w", dir, backend.ErrNotDir)
		}
		return nil
	}
	return t.fs.MkdirAll(t.full(dir), 0o775)
}

func (t *fsTree) Rename(ctx context.Context, from, to string) error {
	if err := backend.ValidName(from); err != nil {
		return err
	}
	if err := backend.ValidName(to); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, ok, err := t.stat(from)
	if err != nil {
		return err
	}
	if !ok {
		return notExist(from)
	}
	if fi.IsDir() {
		return fmt.Errorf("rename %s: %w", from, backend.ErrIsDir)
	}
	if fi, ok, _ := t.stat(to); ok && fi.IsDir() {
		return fmt.Errorf("rename to %s: %w", to, backend.ErrIsDir)
	}
	if dir := path.Dir(to); dir != "." {
		if err := t.fs.MkdirAll(t.full(dir), 0o775); err != nil {
			return err
		}
	}
	return t.replace(t.full(from), t.full(to))
}

func (t *fsTree) SetModTime(ctx context.Context, name string, when time.Time) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, ok, err := t.stat(name); err != nil {
		return err
	} else if !ok {
		return notExist(name)
	}
	return t.fs.Chtimes(t.full(name), when, when)
}

func (t *fsTree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := backend.ValidDir(dir); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if dir != "" {
		fi, ok, err := t.stat(dir)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, notExist(dir)
		}
		if !fi.IsDir() {
			return nil, fmt.Errorf("read directory %s: %w", dir, backend.ErrNotDir)
		}
	}
	entries, err := t.fs.ReadDir(t.full(dir))
	if err != nil {
		return nil, err
	}
	out := make([]backend.Info, 0, len(entries))
	for _, d := range entries {
		if backend.IsTemp(d.Name()) || (!d.IsDir() && !d.Type().IsRegular()) {
			continue
		}
		if backend.ValidName(d.Name()) != nil {
			continue // no backup writes such a name, and a drive cannot open it
		}
		fi, err := d.Info()
		if err != nil {
			continue // removed while listing
		}
		out = append(out, infoOf(path.Join(dir, d.Name()), fi))
	}
	return out, nil
}

func (t *fsTree) RemoveDir(ctx context.Context, dir string) error {
	if err := backend.ValidName(dir); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, ok, err := t.stat(dir)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	if !fi.IsDir() {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotDir)
	}
	entries, err := t.fs.ReadDir(t.full(dir))
	if err != nil {
		return err
	}
	if len(entries) > 0 {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotEmpty)
	}
	return t.fs.Remove(t.full(dir))
}

// CleanTemp removes files that interrupted writes left behind.
func (t *fsTree) CleanTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	cutoff := time.Now().Add(-olderThan)
	removed := 0
	var visit func(dir string) error
	visit = func(dir string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := t.fs.ReadDir(t.full(dir))
		if err != nil {
			return nil
		}
		for _, d := range entries {
			p := path.Join(dir, d.Name())
			if d.IsDir() {
				if err := visit(p); err != nil {
					return err
				}
				continue
			}
			if !backend.IsTemp(d.Name()) {
				continue
			}
			if fi, err := d.Info(); err == nil && fi.ModTime().Before(cutoff) {
				if t.fs.Remove(t.full(p)) == nil {
					removed++
				}
			}
		}
		return nil
	}
	err := visit("")
	return removed, err
}

// fsSource is a source.Source over a drive's FileSystemAbstraction, for
// network drives. Network drives have no symbolic links the backup could
// record, so everything is a file or a folder.
type fsSource struct {
	fs    filesystem.FileSystemAbstraction
	root  string
	modes bool // the permission bits are real
}

func newFSSource(f Folder) (*fsSource, error) {
	if f.FS == nil {
		return nil, errors.New("adapter: the drive is not mounted")
	}
	root := strings.TrimSuffix(toSlash(f.Root), "/")
	if root == "" {
		root = "/"
	}
	if !f.FS.IsDir(root) {
		return nil, fmt.Errorf("the folder %s does not exist", f.VPath)
	}
	return &fsSource{fs: f.FS, root: root, modes: f.Permissions}, nil
}

// full is the real path of p in the drive.
func (s *fsSource) full(p string) (string, error) {
	if err := source.ValidDir(p); err != nil {
		return "", err
	}
	if p == "" {
		return s.root, nil
	}
	name, ok := names.Unescape(p)
	if !ok {
		return "", &fs.PathError{Op: "open", Path: p, Err: source.ErrNotExist}
	}
	if strings.ContainsRune(name, '\\') {
		// Drives take it for a separator, so another file would be read.
		return "", fmt.Errorf("%w: a file with a backslash in its name cannot be read over the network; rename it", source.ErrInvalidPath)
	}
	return path.Join(s.root, name), nil
}

func (s *fsSource) entry(p string, fi fs.FileInfo) source.Entry {
	e := source.Entry{Path: p, Kind: source.KindOf(fi.Mode()), ModTime: times.Clamp(fi.ModTime()), Mode: fi.Mode()}
	if e.Kind == source.KindFile {
		e.Size = fi.Size()
	}
	if !s.modes {
		e.Mode = e.Mode.Type()
	}
	return e
}

func (s *fsSource) Stat(ctx context.Context, p string) (source.Entry, error) {
	if err := source.ValidPath(p); err != nil {
		return source.Entry{}, err
	}
	if err := ctx.Err(); err != nil {
		return source.Entry{}, err
	}
	full, err := s.full(p)
	if err != nil {
		return source.Entry{}, err
	}
	fi, err := s.fs.Stat(full)
	if err != nil {
		if isMissing(s.fs, full, err) {
			return source.Entry{}, &fs.PathError{Op: "stat", Path: p, Err: source.ErrNotExist}
		}
		return source.Entry{}, err
	}
	return s.entry(p, fi), nil
}

func (s *fsSource) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	e, err := s.Stat(ctx, p)
	if err != nil {
		return nil, err
	}
	if e.Kind != source.KindFile {
		return nil, fmt.Errorf("open %s: %w", p, source.ErrNotRegular)
	}
	full, err := s.full(p)
	if err != nil {
		return nil, err
	}
	return s.fs.ReadStream(full)
}

func (s *fsSource) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	full, err := s.full(dir)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if dir != "" {
		e, err := s.Stat(ctx, dir)
		if err != nil {
			return nil, err
		}
		if e.Kind != source.KindDir {
			return nil, fmt.Errorf("read directory %s: %w", dir, source.ErrNotDir)
		}
	}
	entries, err := s.fs.ReadDir(full)
	if err != nil {
		return nil, err
	}
	out := make([]source.Entry, 0, len(entries))
	for _, d := range entries {
		fi, err := d.Info()
		if err != nil {
			continue // removed while listing
		}
		out = append(out, s.entry(path.Join(dir, names.Escape(d.Name())), fi))
	}
	return out, nil
}

func (s *fsSource) Close() error { return nil }
