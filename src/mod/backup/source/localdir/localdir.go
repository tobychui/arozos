// Package localdir is a source.Source over a local folder.
//
// Access goes through an os.Root, so nothing outside the folder is read:
// symbolic links are reported as links and never followed.
package localdir

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"

	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/times"
	"imuslab.com/arozos/mod/backup/source"
)

// Dir is a local folder as a backup source.
type Dir struct {
	root  *os.Root
	dir   string
	modes bool // the disk keeps permission bits
}

var _ source.Source = (*Dir)(nil)

// Open opens an existing folder.
func Open(dir string) (*Dir, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	return &Dir{root: root, dir: dir, modes: perms.Kept(dir)}, nil
}

// Path returns the folder this source was opened on.
func (d *Dir) Path() string {
	return d.dir
}

// Close releases the folder.
func (d *Dir) Close() error {
	return d.root.Close()
}

// osPath checks a path and returns its form on disk.
func osPath(p string) (string, error) {
	if err := source.ValidPath(p); err != nil {
		return "", err
	}
	name, ok := source.ToOS(p)
	if !ok {
		// No file here has this path: listing it would give another one.
		return "", &fs.PathError{Op: "open", Path: p, Err: source.ErrNotExist}
	}
	return filepath.FromSlash(name), nil
}

// entry describes the file at osName, which goes by the path p.
func (d *Dir) entry(p, osName string, fi fs.FileInfo) source.Entry {
	e := source.Entry{
		Path:    p,
		Kind:    source.KindOf(fi.Mode()),
		ModTime: times.Clamp(fi.ModTime()),
		Mode:    fi.Mode(),
	}
	if !d.modes {
		e.Mode = e.Mode.Type()
	}
	switch e.Kind {
	case source.KindFile:
		e.Size = fi.Size()
	case source.KindSymlink:
		if target, err := d.root.Readlink(osName); err == nil {
			e.LinkTarget = source.FromOS(target)
		}
	}
	return e
}

// Stat describes an entry without following a symbolic link.
func (d *Dir) Stat(ctx context.Context, p string) (source.Entry, error) {
	osName, err := osPath(p)
	if err != nil {
		return source.Entry{}, err
	}
	if err := ctx.Err(); err != nil {
		return source.Entry{}, err
	}
	fi, err := d.root.Lstat(osName)
	if err != nil {
		return source.Entry{}, err
	}
	return d.entry(p, osName, fi), nil
}

// Open reads a regular file.
func (d *Dir) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	osName, err := osPath(p)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fi, err := d.root.Lstat(osName)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("open %s: %w", p, source.ErrNotRegular)
	}
	f, err := d.root.Open(osName)
	if err != nil {
		return nil, err
	}
	// The file may have been swapped for something else since the Lstat.
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		f.Close()
		if err == nil {
			err = fmt.Errorf("open %s: %w", p, source.ErrNotRegular)
		}
		return nil, err
	}
	return f, nil
}

// ReadDir lists the entries directly in dir.
func (d *Dir) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	if err := source.ValidDir(dir); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	osDir := "."
	if dir != "" {
		var err error
		if osDir, err = osPath(dir); err != nil {
			return nil, err
		}
		fi, err := d.root.Lstat(osDir)
		if err != nil {
			return nil, err
		}
		if !fi.IsDir() {
			return nil, fmt.Errorf("read directory %s: %w", dir, source.ErrNotDir)
		}
	}
	// Not through fs.FS, which refuses names that are not UTF-8.
	f, err := d.root.Open(osDir)
	if err != nil {
		return nil, err
	}
	entries, err := f.ReadDir(-1)
	f.Close()
	if err != nil {
		return nil, err
	}
	out := make([]source.Entry, 0, len(entries))
	for _, de := range entries {
		fi, err := de.Info()
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue // removed while listing
			}
			return nil, err
		}
		out = append(out, d.entry(path.Join(dir, source.FromOS(de.Name())), filepath.Join(osDir, de.Name()), fi))
	}
	return out, nil
}
