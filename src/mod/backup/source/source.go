// Package source defines what a backup reads from.
//
// A Source is a tree of files the backup engine walks and reads. The library
// ships source/localdir for a local folder; hosts supply their own, such as
// ArozOS, whose source checks the job owner's read permission on every call.
//
// Paths are relative and slash-separated and follow the rules for backend
// names: valid UTF-8 without backslashes. A source whose files have other
// names passes them through FromOS, and ToOS on the way back.
package source

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup/internal/names"
)

// Errors returned by sources. Compare with errors.Is.
var (
	ErrNotExist    = fs.ErrNotExist
	ErrInvalidPath = names.ErrInvalid
	// ErrNotRegular: Open on something that is not a regular file.
	ErrNotRegular = errors.New("not a regular file")
	// ErrNotDir: ReadDir on something that is not a directory.
	ErrNotDir = errors.New("not a directory")
)

// SkipDir, returned by a Walk callback for a directory, skips its contents.
var SkipDir = fs.SkipDir

// Kind is the type of an entry.
type Kind uint8

// Entry kinds. A backup stores files and directories, records symbolic links
// without following them, and skips everything else (devices, sockets, pipes).
const (
	KindFile Kind = iota + 1
	KindDir
	KindSymlink
	KindOther
)

func (k Kind) String() string {
	switch k {
	case KindFile:
		return "file"
	case KindDir:
		return "dir"
	case KindSymlink:
		return "symlink"
	case KindOther:
		return "other"
	}
	return "unknown"
}

// Entry describes one item of a source.
type Entry struct {
	Path       string      // relative, slash-separated
	Kind       Kind        // what it is
	Size       int64       // bytes, files only
	ModTime    time.Time   // modification time
	Mode       fs.FileMode // type bits, and the permission bits where the source keeps them (0 elsewhere)
	LinkTarget string      // symbolic links only, as stored (not resolved)
}

// Source is a tree of files to back up. Methods are safe for concurrent use.
type Source interface {
	// ReadDir lists the entries directly in dir ("" for the root) in no
	// particular order, without following symbolic links. A missing dir gives
	// ErrNotExist, a file ErrNotDir.
	ReadDir(ctx context.Context, dir string) ([]Entry, error)

	// Open reads a regular file. Anything else gives ErrNotRegular.
	Open(ctx context.Context, path string) (io.ReadCloser, error)

	// Stat describes one entry without following a symbolic link.
	Stat(ctx context.Context, path string) (Entry, error)

	// Close releases the source.
	Close() error
}

// FromOS turns a name (or slash-separated path) as a disk of this system
// holds it into a valid path: what does not fit the rules becomes placeholder
// characters.
func FromOS(name string) string {
	return names.FromOS(name)
}

// ToOS turns a path from FromOS back into the exact name on disk. ok is false
// for a path FromOS cannot have made.
func ToOS(p string) (name string, ok bool) {
	return names.ToOS(p)
}

// ValidPath checks a non-empty source path.
func ValidPath(p string) error {
	return names.Valid(p)
}

// ValidDir checks a directory path; "" is the root.
func ValidDir(dir string) error {
	return names.ValidDir(dir)
}

// Walk calls fn for every entry below dir ("" for the whole source), not for
// dir itself, in sorted depth-first order: the entries of a directory sorted
// by name, each directory followed at once by its contents.
//
// When a directory cannot be read, fn is called once more for it with the
// error; returning nil skips that directory and the walk goes on, so one
// unreadable folder does not stop a whole backup. Returning SkipDir for a
// directory skips its contents; any other error stops the walk and is
// returned. A dir that cannot be read itself gives its error.
func Walk(ctx context.Context, src Source, dir string, fn func(Entry, error) error) error {
	if err := ValidDir(dir); err != nil {
		return err
	}
	entries, err := src.ReadDir(ctx, dir)
	if err != nil {
		return err
	}
	return walkEntries(ctx, src, entries, fn)
}

func walkEntries(ctx context.Context, src Source, entries []Entry, fn func(Entry, error) error) error {
	SortEntries(entries)
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := fn(e, nil); err != nil {
			if err == SkipDir && e.Kind == KindDir {
				continue
			}
			return err
		}
		if e.Kind != KindDir {
			continue
		}
		children, err := src.ReadDir(ctx, e.Path)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if ferr := fn(e, err); ferr != nil && ferr != SkipDir {
				return ferr
			}
			continue
		}
		if err := walkEntries(ctx, src, children, fn); err != nil {
			return err
		}
	}
	return nil
}

// SortEntries sorts the entries of one directory by name, byte by byte.
func SortEntries(entries []Entry) {
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
}

// KindOf maps file mode bits to a Kind.
func KindOf(mode fs.FileMode) Kind {
	switch {
	case mode.IsRegular():
		return KindFile
	case mode.IsDir():
		return KindDir
	case mode&fs.ModeSymlink != 0:
		return KindSymlink
	}
	return KindOther
}
