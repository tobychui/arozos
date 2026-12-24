// Package local is the backend for a folder on a disk the machine can reach
// as a path: an internal disk, a USB disk, or a network share the operating
// system has mounted.
//
// All access goes through an os.Root, so no name, symbolic link or ".." can
// reach outside the folder. Objects are written to a temporary name, synced
// and renamed into place, so a power cut never leaves half a file under the
// real name.
package local

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/names"
	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/times"
)

// Options tune a local backend. The zero value is ready to use.
type Options struct {
	// FileMode is the permission of new files (default 0600: backups hold
	// private data, and other accounts on the machine have no business there).
	FileMode fs.FileMode
	// DirMode is the permission of new directories (default 0700).
	DirMode fs.FileMode
}

// Tree is a backend.Tree over a local folder.
type Tree struct {
	root  *os.Root
	dir   string
	opts  Options
	modes bool // the disk keeps permission bits
}

var (
	_ backend.Tree        = (*Tree)(nil)
	_ backend.TempCleaner = (*Tree)(nil)
	_ backend.ModeSetter  = (*Tree)(nil)
)

// Open opens an existing folder as a backend. It does not create the folder,
// so a mistyped path fails instead of quietly writing to another disk.
func Open(dir string) (*Tree, error) {
	return OpenWith(dir, Options{})
}

// OpenWith is Open with options.
func OpenWith(dir string, opts Options) (*Tree, error) {
	if opts.FileMode == 0 {
		opts.FileMode = 0o600
	}
	if opts.DirMode == 0 {
		opts.DirMode = 0o700
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	return &Tree{root: root, dir: dir, opts: opts, modes: perms.Kept(dir)}, nil
}

// Path returns the folder this backend was opened on.
func (t *Tree) Path() string {
	return t.dir
}

// Close releases the folder.
func (t *Tree) Close() error {
	return t.root.Close()
}

// Capabilities of a local folder. Modification times are compared with a
// 2 s tolerance because the folder may be on FAT, whose times are that coarse.
func (t *Tree) Capabilities() backend.Capabilities {
	return backend.Capabilities{
		RangeRead:        true,
		Directories:      true,
		CaseInsensitive:  runtime.GOOS == "windows" || runtime.GOOS == "darwin",
		ModTimePrecision: 2 * time.Second,
		Permissions:      t.modes,
	}
}

// --- name handling ---------------------------------------------------------

// check validates a name for this platform and returns its OS form.
func check(name string) (string, error) {
	if err := backend.ValidName(name); err != nil {
		return "", err
	}
	osName, ok := names.ToOS(name)
	if !ok {
		return "", fmt.Errorf("%w: %q cannot be stored on this system", backend.ErrInvalidName, name)
	}
	if runtime.GOOS == "windows" {
		for _, elem := range strings.Split(name, "/") {
			if !windowsElemOK(elem) {
				return "", fmt.Errorf("%w: %q cannot be stored on Windows", backend.ErrInvalidName, name)
			}
		}
	}
	return filepath.FromSlash(osName), nil
}

// checkDir is check that also accepts "" (the root), returned as ".".
func checkDir(dir string) (string, error) {
	if dir == "" {
		return ".", nil
	}
	return check(dir)
}

// readDir lists a folder by its OS name. It does not go through fs.FS, which
// refuses names that are not UTF-8.
func (t *Tree) readDir(osDir string) ([]fs.DirEntry, error) {
	f, err := t.root.Open(osDir)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.ReadDir(-1)
}

// missing reports errors that mean "there is nothing at this name", including
// a path that runs through a file ("a/b" where "a" is a file).
func missing(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || throughFile(err)
}

func notExist(name string) error {
	return &fs.PathError{Op: "stat", Path: name, Err: backend.ErrNotExist}
}

func (t *Tree) infoOf(name string, fi fs.FileInfo) backend.Info {
	info := backend.Info{Name: name, ModTime: times.Clamp(fi.ModTime()), IsDir: fi.IsDir()}
	if !fi.IsDir() {
		info.Size = fi.Size()
	}
	if t.modes {
		info.Mode = fi.Mode().Perm()
	}
	return info
}

// syncDir makes a rename durable on systems where that needs the directory
// to be synced. Windows does not allow syncing a directory and does not need it.
func (t *Tree) syncDir(osDir string) {
	if runtime.GOOS == "windows" {
		return
	}
	f, err := t.root.Open(osDir)
	if err != nil {
		return
	}
	_ = f.Sync()
	_ = f.Close()
}

// --- Store -----------------------------------------------------------------

// Stat describes a file or directory. Anything else (a symbolic link, a
// device) is reported as missing, as List and Walk skip it.
func (t *Tree) Stat(ctx context.Context, name string) (backend.Info, error) {
	osName, err := check(name)
	if err != nil {
		return backend.Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return backend.Info{}, err
	}
	fi, err := t.root.Lstat(osName)
	if err != nil {
		if missing(err) {
			return backend.Info{}, notExist(name)
		}
		return backend.Info{}, err
	}
	if !fi.Mode().IsRegular() && !fi.IsDir() {
		return backend.Info{}, notExist(name)
	}
	return t.infoOf(name, fi), nil
}

// Get opens a range of a file.
func (t *Tree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	osName, err := check(name)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fi, err := t.root.Lstat(osName)
	if err != nil {
		if missing(err) {
			return nil, notExist(name)
		}
		return nil, err
	}
	if fi.IsDir() {
		return nil, fmt.Errorf("get %s: %w", name, backend.ErrIsDir)
	}
	if !fi.Mode().IsRegular() {
		return nil, notExist(name)
	}
	f, err := t.root.Open(osName)
	if err != nil {
		if missing(err) {
			return nil, notExist(name)
		}
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	n, err := backend.CheckRange(st.Size(), off, length)
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("get %s [%d, %d) of %d bytes: %w", name, off, off+length, st.Size(), err)
	}
	return &section{SectionReader: io.NewSectionReader(f, off, n), f: f}, nil
}

type section struct {
	*io.SectionReader
	f *os.File
}

func (s *section) Close() error {
	return s.f.Close()
}

// Put writes a file atomically: temporary name, sync, rename.
func (t *Tree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	osName, err := check(name)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var keep fs.FileMode // the bits of the file this one replaces
	if fi, err := t.root.Lstat(osName); err == nil {
		if fi.IsDir() {
			return fmt.Errorf("put %s: %w", name, backend.ErrIsDir)
		}
		if t.modes && fi.Mode().IsRegular() {
			keep = fi.Mode().Perm()
		}
	}
	osDir := filepath.Dir(osName)
	if osDir != "." {
		if err := t.root.MkdirAll(osDir, t.opts.DirMode); err != nil {
			return err
		}
	}
	tmp := filepath.Join(osDir, backend.TempName())
	f, err := t.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, t.opts.FileMode)
	if err != nil {
		return err
	}
	_, err = backend.CopyExact(f, backend.ContextReader(ctx, r), size)
	if err == nil {
		if keep != 0 {
			_ = f.Chmod(keep)
		}
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = t.root.Rename(tmp, osName)
	}
	if err != nil {
		_ = t.root.Remove(tmp)
		return fmt.Errorf("put %s: %w", name, err)
	}
	t.syncDir(osDir)
	return nil
}

// Delete removes a file.
func (t *Tree) Delete(ctx context.Context, name string) error {
	osName, err := check(name)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, err := t.root.Lstat(osName)
	if err != nil {
		if missing(err) {
			return nil
		}
		return err
	}
	if fi.IsDir() {
		return fmt.Errorf("delete %s: %w", name, backend.ErrIsDir)
	}
	if err := t.root.Remove(osName); err != nil && !missing(err) {
		return err
	}
	return nil
}

// List reports the files whose names start with prefix.
func (t *Tree) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	dir, err := backend.ListDir(prefix)
	if err != nil {
		return err
	}
	osDir := "."
	if dir != "" {
		if osDir, err = check(dir); err != nil {
			return err
		}
		// As in Stat, a folder reached through a link is not backup data.
		fi, err := t.root.Lstat(osDir)
		if err != nil {
			if missing(err) {
				return nil // nothing under this prefix
			}
			return err
		}
		if !fi.IsDir() {
			return nil
		}
	}
	return t.list(ctx, osDir, dir, prefix, fn)
}

func (t *Tree) list(ctx context.Context, osDir, dir, prefix string, fn func(backend.Info) error) error {
	entries, err := t.readDir(osDir)
	if err != nil {
		if missing(err) {
			return nil // removed while listing
		}
		return err
	}
	for _, d := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if backend.IsTemp(d.Name()) {
			continue
		}
		p := path.Join(dir, names.FromOS(d.Name()))
		if d.IsDir() {
			if strings.HasPrefix(p+"/", prefix) || strings.HasPrefix(prefix, p+"/") {
				if err := t.list(ctx, filepath.Join(osDir, d.Name()), p, prefix, fn); err != nil {
					return err
				}
			}
			continue
		}
		if !d.Type().IsRegular() || !strings.HasPrefix(p, prefix) {
			continue
		}
		fi, err := d.Info()
		if err != nil {
			if missing(err) {
				continue // removed while listing
			}
			return err
		}
		if err := fn(t.infoOf(p, fi)); err != nil {
			return err
		}
	}
	return nil
}

// --- Tree ------------------------------------------------------------------

// MkdirAll creates a directory and its parents.
func (t *Tree) MkdirAll(ctx context.Context, dir string) error {
	osDir, err := check(dir)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return t.root.MkdirAll(osDir, t.opts.DirMode)
}

// Rename moves a file, replacing the destination.
func (t *Tree) Rename(ctx context.Context, from, to string) error {
	osFrom, err := check(from)
	if err != nil {
		return err
	}
	osTo, err := check(to)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, err := t.root.Lstat(osFrom)
	if err != nil {
		if missing(err) {
			return notExist(from)
		}
		return err
	}
	if fi.IsDir() {
		return fmt.Errorf("rename %s: %w", from, backend.ErrIsDir)
	}
	if fi, err := t.root.Lstat(osTo); err == nil && fi.IsDir() {
		return fmt.Errorf("rename to %s: %w", to, backend.ErrIsDir)
	}
	toDir := filepath.Dir(osTo)
	if toDir != "." {
		if err := t.root.MkdirAll(toDir, t.opts.DirMode); err != nil {
			return err
		}
	}
	if err := t.root.Rename(osFrom, osTo); err != nil {
		return err
	}
	t.syncDir(toDir)
	if fromDir := filepath.Dir(osFrom); fromDir != toDir {
		t.syncDir(fromDir)
	}
	return nil
}

// SetModTime sets the modification (and access) time.
func (t *Tree) SetModTime(ctx context.Context, name string, when time.Time) error {
	osName, err := check(name)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := t.root.Chtimes(osName, when, when); err != nil {
		if missing(err) {
			return notExist(name)
		}
		return err
	}
	return nil
}

// SetMode sets the permission bits. Like Stat it does not follow a link.
func (t *Tree) SetMode(ctx context.Context, name string, mode fs.FileMode) error {
	osName, err := check(name)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !t.modes {
		return fmt.Errorf("set the permissions of %s: %w", name, errors.ErrUnsupported)
	}
	fi, err := t.root.Lstat(osName)
	if err != nil && !missing(err) {
		return err
	}
	if err != nil || !fi.Mode().IsRegular() && !fi.IsDir() {
		return notExist(name)
	}
	return t.root.Chmod(osName, mode.Perm())
}

// ReadDir lists the files and directories directly in dir.
func (t *Tree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := backend.ValidDir(dir); err != nil {
		return nil, err
	}
	osDir, err := checkDir(dir)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fi, err := t.root.Lstat(osDir)
	if err != nil {
		if missing(err) {
			return nil, notExist(dir)
		}
		return nil, err
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("read directory %s: %w", dir, backend.ErrNotDir)
	}
	entries, err := t.readDir(osDir)
	if err != nil {
		return nil, err
	}
	out := make([]backend.Info, 0, len(entries))
	for _, d := range entries {
		if backend.IsTemp(d.Name()) || (!d.IsDir() && !d.Type().IsRegular()) {
			continue // in-progress writes, symbolic links and devices are not backup data
		}
		fi, err := d.Info()
		if err != nil {
			if missing(err) {
				continue // removed while listing
			}
			return nil, err
		}
		out = append(out, t.infoOf(path.Join(dir, names.FromOS(d.Name())), fi))
	}
	return out, nil
}

// CleanTemp removes files that interrupted writes left behind.
func (t *Tree) CleanTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	cutoff := time.Now().Add(-olderThan)
	removed := 0
	var visit func(osDir string) error
	visit = func(osDir string) error {
		entries, err := t.readDir(osDir)
		if err != nil {
			if missing(err) {
				return nil // removed in between
			}
			return err
		}
		for _, d := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			p := filepath.Join(osDir, d.Name())
			if d.IsDir() {
				if err := visit(p); err != nil {
					return err
				}
				continue
			}
			if !backend.IsTemp(d.Name()) {
				continue
			}
			fi, err := d.Info()
			if err != nil || fi.ModTime().After(cutoff) {
				continue
			}
			if t.root.Remove(p) == nil {
				removed++
			}
		}
		return nil
	}
	err := visit(".")
	return removed, err
}

// RemoveDir removes an empty directory.
func (t *Tree) RemoveDir(ctx context.Context, dir string) error {
	osDir, err := check(dir)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fi, err := t.root.Lstat(osDir)
	if err != nil {
		if missing(err) {
			return nil
		}
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotDir)
	}
	entries, err := t.readDir(osDir)
	if err != nil {
		return err
	}
	if len(entries) > 0 {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotEmpty)
	}
	if err := t.root.Remove(osDir); err != nil && !missing(err) {
		return err
	}
	return nil
}
