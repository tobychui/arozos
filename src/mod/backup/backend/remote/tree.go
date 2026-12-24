package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/times"
)

// FS is what a protocol offers to Tree. Paths are the server's own,
// slash-separated, as Tree builds them from the root folder. Missing files
// give errors that match fs.ErrNotExist; an existing one given to Mkdir
// gives fs.ErrExist (or any error: Tree checks again). Implementations are
// safe for concurrent use.
type FS interface {
	Stat(ctx context.Context, p string) (FileInfo, error)
	// ReadDir lists a directory. Given a file it may fail with any error:
	// Tree tells the cases apart with Stat.
	ReadDir(ctx context.Context, p string) ([]FileInfo, error)
	// Open reads n bytes from off. Tree has checked the range.
	Open(ctx context.Context, p string, off, n int64) (io.ReadCloser, error)
	// Create writes a new file from r. p never exists yet (Tree writes
	// under a temporary name) and its parent does. size is -1 when unknown.
	Create(ctx context.Context, p string, r io.Reader, size int64) error
	Mkdir(ctx context.Context, p string) error
	// Remove deletes a file, RemoveDir an empty directory.
	Remove(ctx context.Context, p string) error
	RemoveDir(ctx context.Context, p string) error
	// Rename moves a file. With replace set, an existing file at to is
	// replaced in one step; a server that cannot do that returns an error
	// matching ErrCannotReplace and Tree moves the old file aside first.
	// Without it, to does not exist.
	Rename(ctx context.Context, from, to string, replace bool) error
	// SetModTime sets the modification time; Features.ModTimePrecision 0
	// means it always fails.
	SetModTime(ctx context.Context, p string, t time.Time) error
	Close() error
}

// FileInfo describes one entry. Other marks anything that is neither a file
// nor a directory, such as a symbolic link; backups skip those.
type FileInfo struct {
	Name    string // base name, set by ReadDir
	Size    int64
	ModTime time.Time
	IsDir   bool
	Other   bool
}

// Features describe what a server can do.
type Features struct {
	// AtomicReplace: Rename with replace swaps files in one step, so
	// Tree never moves an old file aside.
	AtomicReplace bool
	// RangeRead, CaseInsensitive and ModTimePrecision become the backend's
	// Capabilities.
	RangeRead        bool
	CaseInsensitive  bool
	ModTimePrecision time.Duration
}

// ErrCannotReplace: see FS.Rename.
var ErrCannotReplace = errors.New("the server cannot replace a file by renaming another onto it")

// ErrNoModTime is returned by SetModTime on servers that keep no times.
var ErrNoModTime = errors.New("this server cannot set modification times, so it can hold versioned backups but not mirrors")

// asideSuffix names the old copy of a file while a server without atomic
// replace swaps in the new one. Only one swap of a name runs at a time (the
// location is locked), so the name is fixed: after a crash in the middle,
// Tree finds the old copy again and puts it back.
const asideSuffix = backend.TempMarker + "old"

// maxAsideName is the longest file name asideSuffix is added to: together
// they must stay below the 255 bytes file systems allow.
const maxAsideName = 200

// asideName is where the old copy of p goes. The old copy of a long name
// gets a hash instead, so it is put back when the file is asked for by name,
// but a listing cannot tell what it was.
func asideName(p string) string {
	dir, base := path.Split(p)
	if len(base) <= maxAsideName {
		return p + asideSuffix
	}
	sum := sha256.Sum256([]byte(base))
	return dir + hex.EncodeToString(sum[:16]) + asideSuffix
}

// Tree is a backend.Tree over an FS.
type Tree struct {
	fs   FS
	root string
	feat Features
	dirs sync.Map // server paths of directories known to exist
}

var (
	_ backend.Tree        = (*Tree)(nil)
	_ backend.TempCleaner = (*Tree)(nil)
)

// NewTree serves the folder root of fs ("" or "." is the folder the
// connection starts in).
func NewTree(f FS, root string, feat Features) *Tree {
	if root != "/" {
		root = strings.TrimSuffix(root, "/")
	}
	if root == "." {
		root = ""
	}
	return &Tree{fs: f, root: root, feat: feat}
}

// FS returns the protocol underneath.
func (t *Tree) FS() FS { return t.fs }

// Root returns the server path of the backup folder.
func (t *Tree) Root() string { return t.root }

func (t *Tree) full(name string) string {
	if name == "" {
		if t.root == "" {
			return "."
		}
		return t.root
	}
	return Join(t.root, name)
}

// EnsureRoot checks that the backup folder exists, creating it (and its
// parents) when create is set.
func (t *Tree) EnsureRoot(ctx context.Context, create bool) error {
	p := t.full("")
	fi, err := t.fs.Stat(ctx, p)
	switch {
	case err == nil && fi.IsDir:
		t.dirs.Store(p, true)
		return nil
	case err == nil:
		return fmt.Errorf("%s is a file, not a folder", p)
	case !errors.Is(err, fs.ErrNotExist):
		return err
	case !create:
		return fmt.Errorf("the folder %s does not exist on the server: %w", p, backend.ErrNotExist)
	}
	return t.mkdirAll(ctx, p)
}

// Capabilities of the server.
func (t *Tree) Capabilities() backend.Capabilities {
	return backend.Capabilities{
		RangeRead:        t.feat.RangeRead,
		Directories:      true,
		CaseInsensitive:  t.feat.CaseInsensitive,
		ModTimePrecision: t.feat.ModTimePrecision,
	}
}

// Close closes the connection.
func (t *Tree) Close() error { return t.fs.Close() }

func notExist(name string) error {
	return &fs.PathError{Op: "stat", Path: name, Err: backend.ErrNotExist}
}

func missing(err error) bool { return errors.Is(err, fs.ErrNotExist) }

func infoOf(name string, fi FileInfo) backend.Info {
	info := backend.Info{Name: name, ModTime: times.Clamp(fi.ModTime), IsDir: fi.IsDir}
	if !fi.IsDir {
		info.Size = fi.Size
	}
	return info
}

// stat looks a file up, putting back an old copy a crash left aside.
func (t *Tree) stat(ctx context.Context, p string) (FileInfo, error) {
	fi, err := t.fs.Stat(ctx, p)
	if err == nil || !missing(err) || t.feat.AtomicReplace {
		return fi, err
	}
	if t.restoreAside(ctx, p) {
		return t.fs.Stat(ctx, p)
	}
	return fi, err
}

// restoreAside puts the old copy of p back when a crash left it aside with
// p missing. It reports whether it did.
func (t *Tree) restoreAside(ctx context.Context, p string) bool {
	aside := asideName(p)
	if fi, err := t.fs.Stat(ctx, aside); err != nil || fi.IsDir || fi.Other {
		return false
	}
	return t.fs.Rename(ctx, aside, p, false) == nil
}

// --- Store -------------------------------------------------------------------

// Stat describes a file or directory.
func (t *Tree) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := backend.ValidName(name); err != nil {
		return backend.Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return backend.Info{}, err
	}
	fi, err := t.stat(ctx, t.full(name))
	if err != nil {
		if missing(err) {
			return backend.Info{}, notExist(name)
		}
		return backend.Info{}, err
	}
	if fi.Other {
		return backend.Info{}, notExist(name)
	}
	return infoOf(name, fi), nil
}

// Get opens a range of a file.
func (t *Tree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := backend.ValidName(name); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p := t.full(name)
	fi, err := t.stat(ctx, p)
	if err != nil {
		if missing(err) {
			return nil, notExist(name)
		}
		return nil, err
	}
	if fi.Other {
		return nil, notExist(name)
	}
	if fi.IsDir {
		return nil, fmt.Errorf("get %s: %w", name, backend.ErrIsDir)
	}
	n, err := backend.CheckRange(fi.Size, off, length)
	if err != nil {
		return nil, fmt.Errorf("get %s [%d, %d) of %d bytes: %w", name, off, off+length, fi.Size, err)
	}
	if n == 0 {
		return io.NopCloser(strings.NewReader("")), nil
	}
	rc, err := t.fs.Open(ctx, p, off, n)
	if err != nil {
		if missing(err) {
			return nil, notExist(name)
		}
		return nil, err
	}
	return &fullReader{rc: rc, left: n, name: name}, nil
}

// fullReader fails instead of ending early when the server sends less than
// the range, as when the file shrank in between.
type fullReader struct {
	rc   io.ReadCloser
	left int64
	name string
}

func (r *fullReader) Read(p []byte) (int, error) {
	if r.left <= 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > r.left {
		p = p[:r.left]
	}
	n, err := r.rc.Read(p)
	r.left -= int64(n)
	if err == io.EOF {
		if r.left > 0 {
			return n, fmt.Errorf("read %s: the server sent %d bytes less than asked: %w", r.name, r.left, io.ErrUnexpectedEOF)
		}
		return n, io.EOF
	}
	return n, err
}

func (r *fullReader) Close() error { return r.rc.Close() }

// Put writes a file under a temporary name and renames it into place.
func (t *Tree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	p := t.full(name)
	fi, err := t.fs.Stat(ctx, p)
	exists := err == nil && !fi.IsDir
	switch {
	case err == nil && fi.IsDir:
		return fmt.Errorf("put %s: %w", name, backend.ErrIsDir)
	case err != nil && !missing(err):
		return err
	}
	if err := t.ensureParent(ctx, p); err != nil {
		return fmt.Errorf("put %s: %w", name, err)
	}
	tmp := Join(path.Dir(p), backend.TempName())
	body := NewExactReader(backend.ContextReader(ctx, r), size)
	err = t.fs.Create(ctx, tmp, body, size)
	if err != nil && missing(err) && body.Count() == 0 {
		// The parent went away since it was seen: make it again.
		t.forgetDir(path.Dir(p))
		if err = t.ensureParent(ctx, p); err == nil {
			err = t.fs.Create(ctx, tmp, body, size)
		}
	}
	if err == nil {
		err = body.Check()
	}
	if err == nil {
		err = t.commit(ctx, tmp, p, exists)
	}
	if err != nil {
		if rerr := body.Err(); rerr != nil {
			err = rerr
		}
		_ = t.fs.Remove(context.WithoutCancel(ctx), tmp)
		return fmt.Errorf("put %s: %w", name, err)
	}
	return nil
}

// commit renames from onto to, replacing what is there when exists.
func (t *Tree) commit(ctx context.Context, from, to string, exists bool) error {
	err := t.fs.Rename(ctx, from, to, exists)
	if err == nil || !exists || !errors.Is(err, ErrCannotReplace) {
		return err
	}
	aside := asideName(to)
	if err := t.fs.Remove(ctx, aside); err != nil && !missing(err) {
		return err
	}
	if err := t.fs.Rename(ctx, to, aside, false); err != nil {
		return err
	}
	if err := t.fs.Rename(ctx, from, to, false); err != nil {
		if rerr := t.fs.Rename(context.WithoutCancel(ctx), aside, to, false); rerr != nil {
			return fmt.Errorf("%w; the old copy is kept as %s: %v", err, aside, rerr)
		}
		return err
	}
	_ = t.fs.Remove(context.WithoutCancel(ctx), aside)
	return nil
}

// Delete removes a file.
func (t *Tree) Delete(ctx context.Context, name string) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	p := t.full(name)
	fi, err := t.fs.Stat(ctx, p)
	if err != nil {
		if missing(err) {
			return nil
		}
		return err
	}
	if fi.IsDir {
		return fmt.Errorf("delete %s: %w", name, backend.ErrIsDir)
	}
	if err := t.fs.Remove(ctx, p); err != nil && !missing(err) {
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
	entries, err := t.ReadDir(ctx, dir)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) || errors.Is(err, backend.ErrNotDir) {
			return nil
		}
		return err
	}
	return t.listInto(ctx, prefix, entries, fn)
}

func (t *Tree) listInto(ctx context.Context, prefix string, entries []backend.Info, fn func(backend.Info) error) error {
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if e.IsDir {
			if !strings.HasPrefix(e.Name+"/", prefix) && !strings.HasPrefix(prefix, e.Name+"/") {
				continue
			}
			sub, err := t.ReadDir(ctx, e.Name)
			if err != nil {
				if errors.Is(err, backend.ErrNotExist) {
					continue // removed while listing
				}
				return err
			}
			if err := t.listInto(ctx, prefix, sub, fn); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(e.Name, prefix) {
			if err := fn(e); err != nil {
				return err
			}
		}
	}
	return nil
}

// --- Tree --------------------------------------------------------------------

// MkdirAll creates a directory and its parents.
func (t *Tree) MkdirAll(ctx context.Context, dir string) error {
	if err := backend.ValidName(dir); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return t.mkdirAll(ctx, t.full(dir))
}

func (t *Tree) forgetDir(p string) {
	t.dirs.Range(func(k, _ any) bool {
		if d := k.(string); d == p || strings.HasPrefix(d, p+"/") {
			t.dirs.Delete(d)
		}
		return true
	})
}

func (t *Tree) ensureParent(ctx context.Context, p string) error {
	parent := path.Dir(p)
	if parent == "." || parent == "/" || parent == "" {
		return nil
	}
	if _, ok := t.dirs.Load(parent); ok {
		return nil
	}
	return t.mkdirAll(ctx, parent)
}

// mkdirAll creates a server directory and its missing parents, asking the
// deepest one first, since it usually exists.
func (t *Tree) mkdirAll(ctx context.Context, p string) error {
	if _, ok := t.dirs.Load(p); ok {
		return nil
	}
	fi, err := t.fs.Stat(ctx, p)
	if err == nil {
		if !fi.IsDir {
			return fmt.Errorf("%s: %w", p, backend.ErrNotDir)
		}
		t.dirs.Store(p, true)
		return nil
	}
	if !missing(err) {
		return err
	}
	if parent := path.Dir(p); parent != p && parent != "." && parent != "/" && parent != "" {
		if err := t.mkdirAll(ctx, parent); err != nil {
			return err
		}
	}
	if err := t.fs.Mkdir(ctx, p); err != nil {
		// Made by someone else in between, or a server that says no
		// instead of "exists".
		if fi, serr := t.fs.Stat(ctx, p); serr == nil && fi.IsDir {
			t.dirs.Store(p, true)
			return nil
		}
		return err
	}
	t.dirs.Store(p, true)
	return nil
}

// Rename moves a file, replacing the destination.
func (t *Tree) Rename(ctx context.Context, from, to string) error {
	if err := backend.ValidName(from); err != nil {
		return err
	}
	if err := backend.ValidName(to); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	pf, pt := t.full(from), t.full(to)
	fi, err := t.stat(ctx, pf)
	if err != nil {
		if missing(err) {
			return notExist(from)
		}
		return err
	}
	if fi.Other {
		return notExist(from)
	}
	if fi.IsDir {
		return fmt.Errorf("rename %s: %w", from, backend.ErrIsDir)
	}
	ti, err := t.fs.Stat(ctx, pt)
	exists := err == nil && !ti.IsDir
	switch {
	case err == nil && ti.IsDir:
		return fmt.Errorf("rename to %s: %w", to, backend.ErrIsDir)
	case err != nil && !missing(err):
		return err
	}
	if err := t.ensureParent(ctx, pt); err != nil {
		return err
	}
	return t.commit(ctx, pf, pt, exists)
}

// SetModTime sets the modification time.
func (t *Tree) SetModTime(ctx context.Context, name string, when time.Time) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if t.feat.ModTimePrecision == 0 {
		return ErrNoModTime
	}
	p := t.full(name)
	if err := t.fs.SetModTime(ctx, p, when); err != nil {
		if missing(err) {
			return notExist(name)
		}
		if _, serr := t.fs.Stat(ctx, p); serr != nil && missing(serr) {
			return notExist(name)
		}
		return err
	}
	return nil
}

// ReadDir lists the files and directories directly in dir.
func (t *Tree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := backend.ValidDir(dir); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p := t.full(dir)
	list, err := t.fs.ReadDir(ctx, p)
	if err != nil {
		fi, serr := t.fs.Stat(ctx, p)
		switch {
		case serr != nil && missing(serr):
			return nil, notExist(dir)
		case serr == nil && !fi.IsDir:
			return nil, fmt.Errorf("read directory %s: %w", dir, backend.ErrNotDir)
		}
		return nil, err
	}
	seen := make(map[string]bool, len(list))
	for _, fi := range list {
		seen[fi.Name] = true
	}
	out := make([]backend.Info, 0, len(list))
	for _, fi := range list {
		name := fi.Name
		if fi.Other || !backend.IsTemp(name) && backend.ValidName(name) != nil {
			continue // "." and "..", links, and names no backup writes
		}
		if backend.IsTemp(name) {
			// The old copy of a file whose swap a crash cut short: put
			// it back and report it under its own name.
			orig, ok := strings.CutSuffix(name, asideSuffix)
			if !ok || t.feat.AtomicReplace || seen[orig] || fi.IsDir || backend.IsTemp(orig) {
				continue
			}
			if t.fs.Rename(ctx, Join(p, name), Join(p, orig), false) != nil {
				continue
			}
			seen[orig] = true
			name = orig
		}
		out = append(out, infoOf(path.Join(dir, name), fi))
	}
	if dir != "" {
		t.dirs.Store(p, true)
	}
	return out, nil
}

// RemoveDir removes an empty directory.
func (t *Tree) RemoveDir(ctx context.Context, dir string) error {
	if err := backend.ValidName(dir); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	p := t.full(dir)
	fi, err := t.fs.Stat(ctx, p)
	if err != nil {
		if missing(err) {
			t.forgetDir(p)
			return nil
		}
		return err
	}
	if !fi.IsDir {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotDir)
	}
	list, err := t.fs.ReadDir(ctx, p)
	if err != nil {
		return err
	}
	for _, e := range list {
		if e.Name != "." && e.Name != ".." && e.Name != "" {
			return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotEmpty)
		}
	}
	t.forgetDir(p)
	if err := t.fs.RemoveDir(ctx, p); err != nil && !missing(err) {
		return err
	}
	return nil
}

// CleanTemp removes what interrupted writes left behind and puts back old
// copies a crash left aside.
func (t *Tree) CleanTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	cutoff := time.Now().Add(-olderThan)
	removed := 0
	var walk func(p string) error
	walk = func(p string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		list, err := t.fs.ReadDir(ctx, p)
		if err != nil {
			if missing(err) {
				return nil
			}
			return err
		}
		names := map[string]bool{}
		for _, fi := range list {
			names[fi.Name] = true
		}
		for _, fi := range list {
			if fi.Name == "" || fi.Name == "." || fi.Name == ".." || fi.Other {
				continue
			}
			full := Join(p, fi.Name)
			if fi.IsDir {
				if err := walk(full); err != nil {
					return err
				}
				continue
			}
			if !backend.IsTemp(fi.Name) || fi.ModTime.After(cutoff) {
				continue
			}
			if orig, ok := strings.CutSuffix(fi.Name, asideSuffix); ok && !names[orig] && !backend.IsTemp(orig) {
				if t.fs.Rename(ctx, full, Join(p, orig), false) == nil {
					removed++
				}
				continue
			}
			if t.fs.Remove(ctx, full) == nil {
				removed++
			}
		}
		return nil
	}
	err := walk(t.full(""))
	return removed, err
}
