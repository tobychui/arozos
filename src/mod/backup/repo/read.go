package repo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// SkipDir, returned by a Walk callback for a folder, skips its contents.
var SkipDir = fs.SkipDir

// RootNode is the node of a snapshot's top folder.
func RootNode(s *Snapshot) Node {
	id := s.Tree
	return Node{Type: TypeDir, ModTime: s.Time, Subtree: &id}
}

// CleanPath turns a path inside a snapshot into its stored form: no
// leading or trailing slash, "" for the top folder. It refuses "." and ".."
// elements.
func CleanPath(p string) (string, error) {
	p = strings.Trim(strings.ReplaceAll(p, "\\", "/"), "/")
	if p == "" {
		return "", nil
	}
	for _, e := range strings.Split(p, "/") {
		if !validName(e) {
			return "", fmt.Errorf("%q is not a path inside a snapshot", p)
		}
	}
	return p, nil
}

// Lookup returns the node at p in a snapshot; "" is the top folder.
func (r *Repository) Lookup(ctx context.Context, s *Snapshot, p string) (*Node, error) {
	p, err := CleanPath(p)
	if err != nil {
		return nil, err
	}
	n := RootNode(s)
	if p == "" {
		return &n, nil
	}
	for _, elem := range strings.Split(p, "/") {
		if n.Type != TypeDir {
			return nil, fmt.Errorf("%w: %s", ErrNotFound, p)
		}
		t, err := r.LoadTree(ctx, *n.Subtree)
		if err != nil {
			return nil, err
		}
		c := t.Find(elem)
		if c == nil {
			return nil, fmt.Errorf("%w: %s", ErrNotFound, p)
		}
		n = *c
	}
	return &n, nil
}

// ReadDir lists a folder of a snapshot.
func (r *Repository) ReadDir(ctx context.Context, s *Snapshot, dir string) ([]Node, error) {
	n, err := r.Lookup(ctx, s, dir)
	if err != nil {
		return nil, err
	}
	if n.Type != TypeDir {
		return nil, fmt.Errorf("%s is not a folder", dir)
	}
	t, err := r.LoadTree(ctx, *n.Subtree)
	if err != nil {
		return nil, err
	}
	return t.Nodes, nil
}

// Walk calls fn for every node below dir ("" for the whole snapshot), in
// sorted depth-first order, with paths relative to the snapshot's top.
// Returning SkipDir for a folder skips its contents.
func (r *Repository) Walk(ctx context.Context, s *Snapshot, dir string, fn func(p string, n *Node) error) error {
	n, err := r.Lookup(ctx, s, dir)
	if err != nil {
		return err
	}
	if n.Type != TypeDir {
		return fmt.Errorf("%s is not a folder", dir)
	}
	dir, _ = CleanPath(dir)
	return r.walkTree(ctx, dir, *n.Subtree, fn)
}

func (r *Repository) walkTree(ctx context.Context, dir string, id pack.ID, fn func(p string, n *Node) error) error {
	t, err := r.LoadTree(ctx, id)
	if err != nil {
		return err
	}
	for i := range t.Nodes {
		if err := ctx.Err(); err != nil {
			return err
		}
		n := &t.Nodes[i]
		p := joinPath(dir, n.Name)
		if err := fn(p, n); err != nil {
			if err == SkipDir && n.Type == TypeDir {
				continue
			}
			return err
		}
		if n.Type == TypeDir {
			if err := r.walkTree(ctx, p, *n.Subtree, fn); err != nil {
				return err
			}
		}
	}
	return nil
}

func joinPath(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

// --- reading files ----------------------------------------------------------------

// FileReader reads one file of a snapshot. It implements io.Reader,
// io.ReaderAt, io.Seeker and io.Closer; ReadAt is safe for concurrent use.
type FileReader struct {
	r    *Repository
	ctx  context.Context
	ids  []pack.ID
	offs []int64 // start of each blob
	size int64

	mu      sync.Mutex
	pos     int64
	cached  int
	cacheOK bool
	data    []byte
}

// OpenFile opens a file node for reading.
func (r *Repository) OpenFile(ctx context.Context, n *Node) (*FileReader, error) {
	if n.Type != TypeFile {
		return nil, fmt.Errorf("%s is not a file", n.Name)
	}
	x, err := r.index(ctx)
	if err != nil {
		return nil, err
	}
	f := &FileReader{r: r, ctx: ctx, ids: n.Content, offs: make([]int64, len(n.Content))}
	for i, id := range n.Content {
		b, ok := x.Lookup(id)
		if !ok {
			return nil, fmt.Errorf("%w: a part of %s is missing from the backup", backup.ErrCorrupt, n.Name)
		}
		f.offs[i] = f.size
		f.size += int64(b.Length)
	}
	if f.size != n.Size {
		return nil, fmt.Errorf("%w: the parts of %s add up to %d bytes, not %d", backup.ErrCorrupt, n.Name, f.size, n.Size)
	}
	return f, nil
}

// Size returns the file's size.
func (f *FileReader) Size() int64 { return f.size }

// ReadAt reads len(p) bytes at off.
func (f *FileReader) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, errors.New("negative offset")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for n < len(p) {
		if off >= f.size {
			return n, io.EOF
		}
		i := sort.Search(len(f.offs), func(i int) bool { return f.offs[i] > off }) - 1
		if !f.cacheOK || f.cached != i {
			data, err := f.r.readBlob(f.ctx, pack.Data, f.ids[i])
			if err != nil {
				return n, err
			}
			f.data, f.cached, f.cacheOK = data, i, true
		}
		c := copy(p[n:], f.data[off-f.offs[i]:])
		n += c
		off += int64(c)
	}
	return n, nil
}

// Read reads from the current position.
func (f *FileReader) Read(p []byte) (int, error) {
	f.mu.Lock()
	pos := f.pos
	f.mu.Unlock()
	n, err := f.ReadAt(p, pos)
	f.mu.Lock()
	f.pos += int64(n)
	f.mu.Unlock()
	if err == io.EOF && n > 0 {
		err = nil
	}
	return n, err
}

// Seek moves the position.
func (f *FileReader) Seek(offset int64, whence int) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		offset += f.pos
	case io.SeekEnd:
		offset += f.size
	default:
		return 0, errors.New("bad whence")
	}
	if offset < 0 {
		return 0, errors.New("negative position")
	}
	f.pos = offset
	return offset, nil
}

// Close releases the cached part.
func (f *FileReader) Close() error {
	f.mu.Lock()
	f.data, f.cacheOK = nil, false
	f.mu.Unlock()
	return nil
}

// WriteFile writes a file node's content to w, checking every part.
func (r *Repository) WriteFile(ctx context.Context, n *Node, w io.Writer) (int64, error) {
	if n.Type != TypeFile {
		return 0, fmt.Errorf("%s is not a file", n.Name)
	}
	var total int64
	for _, id := range n.Content {
		data, err := r.readBlob(ctx, pack.Data, id)
		if err != nil {
			return total, err
		}
		m, err := w.Write(data)
		total += int64(m)
		if err != nil {
			return total, err
		}
	}
	if total != n.Size {
		return total, fmt.Errorf("%w: %s has %d bytes, not %d", backup.ErrCorrupt, n.Name, total, n.Size)
	}
	return total, nil
}

// --- searching and comparing ------------------------------------------------------

// Match is one result of Find.
type Match struct {
	Snapshot *Snapshot
	Path     string
	Node     Node
}

// Find looks for nodes whose name match accepts, in snaps from the last to
// the first (pass them oldest first, as Snapshots returns them). Each
// version of a path is reported once, with the newest snapshot that has
// it; folders already searched in a newer snapshot are not searched again.
// At most limit matches are reported (0: no limit).
func (r *Repository) Find(ctx context.Context, snaps []*Snapshot, match func(name string) bool, limit int, fn func(Match) error) error {
	type key struct {
		path string
		id   string
	}
	seenTree := map[key]bool{}
	seenNode := map[key]bool{}
	count := 0
	errLimit := errors.New("limit")
	for i := len(snaps) - 1; i >= 0; i-- {
		s := snaps[i]
		err := r.walkTree(ctx, "", s.Tree, func(p string, n *Node) error {
			if n.Type == TypeDir {
				k := key{p, n.Subtree.String()}
				if seenTree[k] {
					return SkipDir
				}
				seenTree[k] = true
			}
			if !match(n.Name) {
				return nil
			}
			k := key{p, versionKey(n)}
			if seenNode[k] {
				return nil
			}
			seenNode[k] = true
			if err := fn(Match{Snapshot: s, Path: p, Node: *n}); err != nil {
				return err
			}
			count++
			if limit > 0 && count >= limit {
				return errLimit
			}
			return nil
		})
		if errors.Is(err, errLimit) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// versionKey tells versions of a node apart by content.
func versionKey(n *Node) string {
	switch n.Type {
	case TypeDir:
		return "d" + n.Subtree.String()
	case TypeSymlink:
		return "l" + n.Target
	}
	var b strings.Builder
	b.WriteString("f")
	for _, id := range n.Content {
		b.WriteString(id.Short())
	}
	fmt.Fprintf(&b, ":%d", n.Size)
	return b.String()
}

// Change kinds of Diff.
const (
	Added    = "added"
	Removed  = "removed"
	Modified = "modified"
)

// Change is one difference between two snapshots.
type Change struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
	Old  *Node  `json:"-"`
	New  *Node  `json:"-"`
}

// Diff reports what changed from snapshot a to snapshot b: added, removed
// and modified files, folders and links, in path order. Folders whose tree
// did not change are skipped at once.
func (r *Repository) Diff(ctx context.Context, a, b *Snapshot, fn func(Change) error) error {
	return r.diffTrees(ctx, "", &a.Tree, &b.Tree, fn)
}

func (r *Repository) diffTrees(ctx context.Context, dir string, a, b *pack.ID, fn func(Change) error) error {
	if a != nil && b != nil && *a == *b {
		return nil
	}
	var ta, tb Tree
	if a != nil {
		t, err := r.LoadTree(ctx, *a)
		if err != nil {
			return err
		}
		ta = *t
	}
	if b != nil {
		t, err := r.LoadTree(ctx, *b)
		if err != nil {
			return err
		}
		tb = *t
	}
	i, j := 0, 0
	for i < len(ta.Nodes) || j < len(tb.Nodes) {
		if err := ctx.Err(); err != nil {
			return err
		}
		var na, nb *Node
		switch {
		case j >= len(tb.Nodes) || (i < len(ta.Nodes) && ta.Nodes[i].Name < tb.Nodes[j].Name):
			na = &ta.Nodes[i]
			i++
		case i >= len(ta.Nodes) || tb.Nodes[j].Name < ta.Nodes[i].Name:
			nb = &tb.Nodes[j]
			j++
		default:
			na, nb = &ta.Nodes[i], &tb.Nodes[j]
			i++
			j++
		}
		name := ""
		if na != nil {
			name = na.Name
		} else {
			name = nb.Name
		}
		p := joinPath(dir, name)
		switch {
		case na != nil && nb != nil && na.Type == nb.Type:
			if na.Type == TypeDir {
				if err := r.diffTrees(ctx, p, na.Subtree, nb.Subtree, fn); err != nil {
					return err
				}
				continue
			}
			if versionKey(na) != versionKey(nb) {
				if err := fn(Change{Path: p, Kind: Modified, Old: na, New: nb}); err != nil {
					return err
				}
			}
		default:
			if na != nil {
				if err := fn(Change{Path: p, Kind: Removed, Old: na}); err != nil {
					return err
				}
				if na.Type == TypeDir {
					if err := r.diffTrees(ctx, p, na.Subtree, nil, fn); err != nil {
						return err
					}
				}
			}
			if nb != nil {
				if err := fn(Change{Path: p, Kind: Added, New: nb}); err != nil {
					return err
				}
				if nb.Type == TypeDir {
					if err := r.diffTrees(ctx, p, nil, nb.Subtree, fn); err != nil {
						return err
					}
				}
			}
		}
	}
	return nil
}

// Version is one distinct version of a path.
type Version struct {
	// Snapshot is the newest snapshot that holds this version.
	Snapshot *Snapshot
	Node     Node
	// Count is how many snapshots in a row hold it.
	Count int
	// Oldest is the oldest of those snapshots.
	Oldest *Snapshot
}

// Versions lists the distinct versions of one path in snaps (oldest
// first, as Snapshots returns them), newest version first.
func (r *Repository) Versions(ctx context.Context, snaps []*Snapshot, p string) ([]Version, error) {
	p, err := CleanPath(p)
	if err != nil {
		return nil, err
	}
	var out []Version
	last := ""
	for i := len(snaps) - 1; i >= 0; i-- {
		n, err := r.Lookup(ctx, snaps[i], p)
		if errors.Is(err, ErrNotFound) {
			last = ""
			continue
		}
		if err != nil {
			return nil, err
		}
		k := versionKey(n)
		if k == last && len(out) > 0 {
			v := &out[len(out)-1]
			v.Count++
			v.Oldest = snaps[i]
			continue
		}
		out = append(out, Version{Snapshot: snaps[i], Node: *n, Count: 1, Oldest: snaps[i]})
		last = k
	}
	return out, nil
}

// baseName is the last element of a snapshot path.
func baseName(p string) string { return path.Base(p) }
