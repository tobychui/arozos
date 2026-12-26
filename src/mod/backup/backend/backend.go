// Package backend defines where backups are kept.
//
// A Store is the minimum a versioned repository needs: immutable objects
// that can be written whole, read in ranges, listed by prefix and deleted.
// A Tree adds real directories, renames and modification times, which a
// mirror or sync target needs so people can browse it as ordinary files.
//
// Implementations live in their own packages (backend/local, and later
// backend/sftp, backend/s3, ...), so a program imports only the ones it uses.
// The package backendtest holds the conformance suite every implementation,
// including host adapters outside this module, is expected to pass.
//
// Names are relative, slash-separated paths such as "data/ab/abcd.pack":
// always valid UTF-8, never absolute, never with empty, "." or ".." elements,
// NUL bytes or backslashes. Every method rejects other names with
// ErrInvalidName. Files on a Unix disk may have such names all the same; the
// local backend shows them with placeholder characters (names.Escape).
package backend

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"sort"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/internal/names"
)

// Errors returned by backends. Implementations wrap them, so compare with
// errors.Is.
var (
	// ErrNotExist is fs.ErrNotExist, so errors.Is works with either.
	ErrNotExist = fs.ErrNotExist
	// ErrInvalidName: the name breaks the rules in the package comment.
	ErrInvalidName = names.ErrInvalid
	// ErrRange: a Get range does not lie inside the object.
	ErrRange = errors.New("range outside the object")
	// ErrSizeMismatch: Put read more or fewer bytes than its size argument.
	ErrSizeMismatch = errors.New("data size does not match the declared size")
	// ErrReadOnly: a write on a backend opened read-only.
	ErrReadOnly = errors.New("backend is read-only")
	// ErrNotEmpty: RemoveDir on a directory that still has entries.
	ErrNotEmpty = errors.New("directory not empty")
	// ErrIsDir: a file operation named a directory.
	ErrIsDir = errors.New("is a directory")
	// ErrNotDir: a directory operation named a file.
	ErrNotDir = errors.New("not a directory")
)

// SkipDir, returned by a Walk callback for a directory, skips its contents.
var SkipDir = fs.SkipDir

// TempMarker is part of the name of every object that is still being
// written. List and Walk never report such names and no method accepts them,
// so a half-written object is never visible. A writer may remove leftovers
// older than a day, which an interrupted process can leave behind.
const TempMarker = ".arozbackup-tmp-"

// TempName returns a new name to write an object under before it is renamed
// into place, in the same folder. It does not hold the object's own name: a
// file whose name is as long as the system allows needs one, too.
func TempName() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return TempMarker + hex.EncodeToString(b[:])
}

// Info describes an object or, on a Tree, a directory.
type Info struct {
	Name    string    // relative, slash-separated
	Size    int64     // bytes; 0 for a directory
	ModTime time.Time // as stored by the backend, see Capabilities.ModTimePrecision
	IsDir   bool
	// Mode holds the Unix permission bits, and nothing else, on backends with
	// Capabilities.Permissions; elsewhere it is 0.
	Mode fs.FileMode
}

// Capabilities tell callers what a backend can do cheaply or exactly.
type Capabilities struct {
	// RangeRead: Get with an offset reads only the requested bytes, instead
	// of fetching and discarding the start of the object.
	RangeRead bool
	// Directories: the backend has real directories (a Tree). Object stores
	// only have names, and Stat never reports a directory there.
	Directories bool
	// CaseInsensitive: names that differ only in letter case are the same
	// object, as on Windows, macOS and most SMB shares.
	CaseInsensitive bool
	// ModTimePrecision is the coarsest granularity modification times may be
	// stored with; compare times with this tolerance. 0 means times are not
	// kept at all.
	ModTimePrecision time.Duration
	// Permissions: the backend keeps the Unix permission bits of files and
	// directories. Such a Tree is a ModeSetter.
	Permissions bool
}

// Store holds immutable objects. All methods are safe for concurrent use.
type Store interface {
	// Stat describes one object. A missing object gives ErrNotExist.
	Stat(ctx context.Context, name string) (Info, error)

	// Get reads length bytes starting at off; length -1 reads to the end.
	// A range that does not lie inside the object gives ErrRange, either from
	// Get or from reading the returned stream. The caller closes the stream.
	Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error)

	// Put writes an object from r, creating missing parent directories and
	// replacing an existing object. The object becomes visible only once it
	// is complete: if Put fails, readers see the previous object or none.
	// With Capabilities.Permissions, a replaced object keeps its bits.
	// size is the number of bytes r yields, or -1 when unknown; a different
	// count gives ErrSizeMismatch.
	Put(ctx context.Context, name string, r io.Reader, size int64) error

	// Delete removes an object. Deleting a missing object is not an error;
	// on a Tree, naming a directory gives ErrIsDir (use RemoveDir).
	Delete(ctx context.Context, name string) error

	// List calls fn for every object whose name starts with prefix, a plain
	// string prefix ("data/a" matches "data/ab/x" and "data/a.txt"). Order is
	// unspecified and directories are not reported. An error from fn stops
	// the listing and is returned.
	List(ctx context.Context, prefix string, fn func(Info) error) error

	// Capabilities describes this backend.
	Capabilities() Capabilities

	// Close releases connections and handles. The Store is unusable after.
	Close() error
}

// Tree is a Store with real directories, as a mirror target needs.
type Tree interface {
	Store

	// MkdirAll creates a directory and any missing parents.
	MkdirAll(ctx context.Context, dir string) error

	// Rename moves a file, replacing an existing file at to and creating the
	// missing parents of to. A missing source gives ErrNotExist; renaming a
	// directory is not supported and gives ErrIsDir.
	Rename(ctx context.Context, from, to string) error

	// SetModTime sets the modification time of a file or directory.
	SetModTime(ctx context.Context, name string, t time.Time) error

	// ReadDir lists the files and directories directly in dir ("" for the
	// root) in no particular order. Like List it skips objects still being
	// written and anything that is neither a file nor a directory. A missing
	// dir gives ErrNotExist, a file ErrNotDir.
	ReadDir(ctx context.Context, dir string) ([]Info, error)

	// RemoveDir removes an empty directory. A directory that still has
	// entries gives ErrNotEmpty, a file ErrNotDir; a missing one is not an
	// error. The root ("") cannot be removed.
	RemoveDir(ctx context.Context, dir string) error
}

// ModeSetter is implemented by trees that can keep Unix permission bits. Use
// Modes to find out whether one does.
type ModeSetter interface {
	// SetMode sets the permission bits of a file or directory; other bits of
	// mode are ignored. A missing name gives ErrNotExist.
	SetMode(ctx context.Context, name string, mode fs.FileMode) error
}

// Modes returns t as a ModeSetter, or nil when it keeps no permission bits.
func Modes(t Tree) ModeSetter {
	if m, ok := t.(ModeSetter); ok && t.Capabilities().Permissions {
		return m
	}
	return nil
}

// TempCleaner is implemented by backends that can find the objects an
// interrupted process left behind (see TempMarker). Callers holding the
// location's lock use it after a crash.
type TempCleaner interface {
	// CleanTemp removes leftovers older than olderThan and returns how many.
	CleanTemp(ctx context.Context, olderThan time.Duration) (int, error)
}

// Walk calls fn for every file and directory below dir ("" for the root),
// not for dir itself, in sorted depth-first order: the entries of a directory
// sorted by name, each directory followed at once by its contents. Returning
// SkipDir for a directory skips its contents; any other error from fn stops
// the walk and is returned. A missing dir gives ErrNotExist, a file ErrNotDir.
func Walk(ctx context.Context, t Tree, dir string, fn func(Info) error) error {
	if err := ValidDir(dir); err != nil {
		return err
	}
	return walkDir(ctx, t, dir, fn)
}

func walkDir(ctx context.Context, t Tree, dir string, fn func(Info) error) error {
	entries, err := t.ReadDir(ctx, dir)
	if err != nil {
		return err
	}
	SortInfos(entries)
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := fn(e); err != nil {
			if err == SkipDir && e.IsDir {
				continue
			}
			return err
		}
		if e.IsDir {
			if err := walkDir(ctx, t, e.Name, fn); err != nil {
				return err
			}
		}
	}
	return nil
}

// SortInfos sorts entries of one directory by name, byte by byte.
func SortInfos(entries []Info) {
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
}

// ValidName checks name against the rules in the package comment, and
// rejects names of objects still being written.
func ValidName(name string) error {
	if err := names.Valid(name); err != nil {
		return err
	}
	if strings.Contains(name, TempMarker) {
		return ErrInvalidName
	}
	return nil
}

// ValidDir is like ValidName but also accepts "", the root.
func ValidDir(dir string) error {
	if dir == "" {
		return nil
	}
	return ValidName(dir)
}

// ListDir returns the deepest directory every name starting with prefix lies
// in ("" for the root), for implementations of List that walk directories.
func ListDir(prefix string) (string, error) {
	return names.ListDir(prefix)
}

// IsTemp reports whether a name (or any of its elements) belongs to an object
// that is still being written.
func IsTemp(name string) bool {
	return strings.Contains(name, TempMarker)
}

// ContextReader returns a reader that fails with the context's error once ctx
// is done, so a long copy stops promptly when cancelled.
func ContextReader(ctx context.Context, r io.Reader) io.Reader {
	return &ctxReader{ctx: ctx, r: r}
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// CopyExact copies exactly size bytes from r to w when size >= 0, giving
// ErrSizeMismatch when r ends early or has more data; with size -1 it copies
// until r ends. It returns the number of bytes written. Backends use it to
// implement Put.
func CopyExact(w io.Writer, r io.Reader, size int64) (int64, error) {
	if size < 0 {
		return io.Copy(w, r)
	}
	n, err := io.CopyN(w, r, size)
	if err == io.EOF {
		return n, ErrSizeMismatch
	}
	if err != nil {
		return n, err
	}
	var extra [1]byte
	k, err := io.ReadFull(r, extra[:])
	if k > 0 {
		return n, ErrSizeMismatch
	}
	if err != io.EOF {
		return n, err
	}
	return n, nil
}

// CheckRange validates a Get range against an object size and returns the
// number of bytes to read.
func CheckRange(size, off, length int64) (int64, error) {
	if off < 0 || length < -1 || off > size {
		return 0, ErrRange
	}
	if length == -1 {
		return size - off, nil
	}
	if length > size-off {
		return 0, ErrRange
	}
	return length, nil
}
