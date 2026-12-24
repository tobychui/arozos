// Package memory is a backend that keeps everything in memory. It is meant
// for tests, here and in programs that use this module: it is fast, starts
// empty, and can behave like a file system that ignores case or keeps
// coarse modification times (FAT, some network shares), which a test cannot
// otherwise get on every machine.
package memory

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/scan"
)

// Options choose how the backend behaves. The zero value is a case-sensitive
// store that keeps exact times.
type Options struct {
	// CaseInsensitive makes names that differ only in case the same file,
	// as on Windows, macOS and FAT or exFAT disks. Names keep the spelling
	// they were last written with.
	CaseInsensitive bool
	// ModTimePrecision truncates stored times, such as 2 s for FAT.
	ModTimePrecision time.Duration
	// Permissions keeps permission bits, as a Unix disk does.
	Permissions bool
}

// Tree is an in-memory backend.Tree. It is safe for concurrent use.
type Tree struct {
	opts Options

	mu    sync.RWMutex
	nodes map[string]*node // by key; the root "" is implicit
}

type node struct {
	name  string // full name as stored
	dir   bool
	data  []byte
	mtime time.Time
	mode  fs.FileMode // with Options.Permissions
}

var (
	_ backend.Tree       = (*Tree)(nil)
	_ backend.ModeSetter = (*Tree)(nil)
)

// The permission bits of new files and folders.
const (
	newFile fs.FileMode = 0o600
	newDir  fs.FileMode = 0o700
)

// New returns an empty tree.
func New(opts Options) *Tree {
	return &Tree{opts: opts, nodes: map[string]*node{}}
}

func (t *Tree) key(name string) string {
	if t.opts.CaseInsensitive {
		return scan.Fold(name)
	}
	return name
}

func (t *Tree) stamp(when time.Time) time.Time {
	if p := t.opts.ModTimePrecision; p > 0 {
		return when.Truncate(p)
	}
	return when
}

func parent(name string) string {
	if i := strings.LastIndexByte(name, '/'); i >= 0 {
		return name[:i]
	}
	return ""
}

func notExist(name string) error {
	return fmt.Errorf("%s: %w", name, backend.ErrNotExist)
}

// storedName returns the name a new entry gets: the stored spelling of its
// parent folder plus its own last element.
func (t *Tree) storedName(name string) string {
	dir := parent(name)
	if dir == "" {
		return name
	}
	if p := t.nodes[t.key(dir)]; p != nil {
		return p.name + "/" + path.Base(name)
	}
	return name
}

// mkdirAll creates dir and its parents. The caller holds the lock.
func (t *Tree) mkdirAll(dir string) error {
	if dir == "" {
		return nil
	}
	if err := t.mkdirAll(parent(dir)); err != nil {
		return err
	}
	if n := t.nodes[t.key(dir)]; n != nil {
		if !n.dir {
			return fmt.Errorf("create directory %s: %w", dir, backend.ErrNotDir)
		}
		return nil
	}
	t.nodes[t.key(dir)] = &node{name: t.storedName(dir), dir: true, mtime: t.stamp(time.Now()), mode: newDir}
	return nil
}

// Capabilities of the tree.
func (t *Tree) Capabilities() backend.Capabilities {
	return backend.Capabilities{
		RangeRead:        true,
		Directories:      true,
		CaseInsensitive:  t.opts.CaseInsensitive,
		ModTimePrecision: t.opts.ModTimePrecision,
		Permissions:      t.opts.Permissions,
	}
}

// Close does nothing; the content stays readable.
func (t *Tree) Close() error {
	return nil
}

// Stat describes a file or directory.
func (t *Tree) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := backend.ValidName(name); err != nil {
		return backend.Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return backend.Info{}, err
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	n := t.nodes[t.key(name)]
	if n == nil {
		return backend.Info{}, notExist(name)
	}
	return t.infoOf(name, n), nil
}

func (t *Tree) infoOf(name string, n *node) backend.Info {
	info := backend.Info{Name: name, ModTime: n.mtime, IsDir: n.dir}
	if !n.dir {
		info.Size = int64(len(n.data))
	}
	if t.opts.Permissions {
		info.Mode = n.mode
	}
	return info
}

// Get reads a range of a file.
func (t *Tree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := backend.ValidName(name); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	t.mu.RLock()
	n := t.nodes[t.key(name)]
	var data []byte
	if n != nil {
		data = n.data // never modified in place, so safe to read unlocked
	}
	t.mu.RUnlock()
	if n == nil {
		return nil, notExist(name)
	}
	if n.dir {
		return nil, fmt.Errorf("get %s: %w", name, backend.ErrIsDir)
	}
	size, err := backend.CheckRange(int64(len(data)), off, length)
	if err != nil {
		return nil, fmt.Errorf("get %s: %w", name, err)
	}
	return io.NopCloser(bytes.NewReader(data[off : off+size])), nil
}

// Put stores a file, replacing an older one.
func (t *Tree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	var buf bytes.Buffer
	if _, err := backend.CopyExact(&buf, backend.ContextReader(ctx, r), size); err != nil {
		return fmt.Errorf("put %s: %w", name, err)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	mode := newFile
	if n := t.nodes[t.key(name)]; n != nil {
		if n.dir {
			return fmt.Errorf("put %s: %w", name, backend.ErrIsDir)
		}
		mode = n.mode
	}
	if err := t.mkdirAll(parent(name)); err != nil {
		return fmt.Errorf("put %s: %w", name, err)
	}
	t.nodes[t.key(name)] = &node{name: t.storedName(name), data: buf.Bytes(), mtime: t.stamp(time.Now()), mode: mode}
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
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.nodes[t.key(name)]
	if n == nil {
		return nil
	}
	if n.dir {
		return fmt.Errorf("delete %s: %w", name, backend.ErrIsDir)
	}
	delete(t.nodes, t.key(name))
	return nil
}

// List reports the files whose names start with prefix.
func (t *Tree) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	if _, err := backend.ListDir(prefix); err != nil {
		return err
	}
	match := t.key(prefix)
	t.mu.RLock()
	var found []backend.Info
	for k, n := range t.nodes {
		if !n.dir && strings.HasPrefix(k, match) {
			found = append(found, t.infoOf(n.name, n))
		}
	}
	t.mu.RUnlock()
	for _, info := range found {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := fn(info); err != nil {
			return err
		}
	}
	return nil
}

// MkdirAll creates a directory and its parents.
func (t *Tree) MkdirAll(ctx context.Context, dir string) error {
	if err := backend.ValidName(dir); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.mkdirAll(dir)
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
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.nodes[t.key(from)]
	if n == nil {
		return notExist(from)
	}
	if n.dir {
		return fmt.Errorf("rename %s: %w", from, backend.ErrIsDir)
	}
	if d := t.nodes[t.key(to)]; d != nil && d.dir {
		return fmt.Errorf("rename to %s: %w", to, backend.ErrIsDir)
	}
	if err := t.mkdirAll(parent(to)); err != nil {
		return fmt.Errorf("rename to %s: %w", to, err)
	}
	delete(t.nodes, t.key(from))
	moved := *n
	moved.name = t.storedName(to)
	t.nodes[t.key(to)] = &moved
	return nil
}

// SetModTime sets the modification time of a file or directory.
func (t *Tree) SetModTime(ctx context.Context, name string, when time.Time) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.nodes[t.key(name)]
	if n == nil {
		return notExist(name)
	}
	n.mtime = t.stamp(when)
	return nil
}

// SetMode sets the permission bits of a file or directory.
func (t *Tree) SetMode(ctx context.Context, name string, mode fs.FileMode) error {
	if err := backend.ValidName(name); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !t.opts.Permissions {
		return fmt.Errorf("set the permissions of %s: %w", name, errors.ErrUnsupported)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.nodes[t.key(name)]
	if n == nil {
		return notExist(name)
	}
	n.mode = mode.Perm()
	return nil
}

// ReadDir lists the entries directly in dir.
func (t *Tree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := backend.ValidDir(dir); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	if dir != "" {
		n := t.nodes[t.key(dir)]
		if n == nil {
			return nil, notExist(dir)
		}
		if !n.dir {
			return nil, fmt.Errorf("read directory %s: %w", dir, backend.ErrNotDir)
		}
	}
	want := t.key(dir)
	var out []backend.Info
	for k, n := range t.nodes {
		if parent(k) != want || k == "" {
			continue
		}
		name := path.Base(n.name)
		if dir != "" {
			name = dir + "/" + name
		}
		out = append(out, t.infoOf(name, n))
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
	t.mu.Lock()
	defer t.mu.Unlock()
	k := t.key(dir)
	n := t.nodes[k]
	if n == nil {
		return nil
	}
	if !n.dir {
		return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotDir)
	}
	for other := range t.nodes {
		if parent(other) == k {
			return fmt.Errorf("remove directory %s: %w", dir, backend.ErrNotEmpty)
		}
	}
	delete(t.nodes, k)
	return nil
}

// Files returns a copy of every file's content by stored name, for tests.
func (t *Tree) Files() map[string]string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := map[string]string{}
	for _, n := range t.nodes {
		if !n.dir {
			out[n.name] = string(n.data)
		}
	}
	return out
}

// Dirs returns the stored name of every directory, sorted, for tests.
func (t *Tree) Dirs() []string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	var out []string
	for _, n := range t.nodes {
		if n.dir {
			out = append(out, n.name)
		}
	}
	sort.Strings(out)
	return out
}
