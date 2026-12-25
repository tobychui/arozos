package repo

import (
	"container/list"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/index"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// indexBatch is how many packs one index file of compactIndex lists.
const indexBatch = 10000

// LoadIndex reads every index file again. Readers call it to see what runs
// added since the repository was opened; the first read of a blob loads the
// index when it has not been loaded yet.
func (r *Repository) LoadIndex(ctx context.Context) error {
	c, err := r.getCodec()
	if err != nil {
		return err
	}
	var ids []pack.ID
	if err := r.listIDs(ctx, indexDir, ".idx", func(id pack.ID, _ backend.Info) error {
		ids = append(ids, id)
		return nil
	}); err != nil {
		return err
	}
	x := index.New()
	files := map[pack.ID]bool{}
	var bad []string
	for _, id := range ids {
		recs, err := r.readIndexFile(ctx, c, id)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// Readers go on without it: only the blobs it listed are
			// missing. Prune refuses to run until it is rebuilt.
			bad = append(bad, fmt.Sprintf("index file %s: %v", id.Short(), err))
			continue
		}
		for _, rec := range recs {
			x.Add(rec)
		}
		files[id] = true
	}
	r.mu.Lock()
	r.idx, r.idxFiles, r.idxBad = x, files, bad
	r.mu.Unlock()
	return nil
}

// IndexProblems lists the index files the last LoadIndex could not read.
// Blobs only they listed cannot be found until Repair runs.
func (r *Repository) IndexProblems() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.idxBad...)
}

func (r *Repository) readIndexFile(ctx context.Context, c *crypto.Codec, id pack.ID) ([]pack.Record, error) {
	box, err := r.getObject(ctx, indexDir, ".idx", id, pack.MaxIndex+crypto.Overhead)
	if err != nil {
		return nil, err
	}
	data, err := c.Open(box, pack.MaxIndex)
	if err != nil {
		return nil, err
	}
	return pack.DecodeIndex(data)
}

// index returns the loaded index, loading it first if needed.
func (r *Repository) index(ctx context.Context) (*index.Index, error) {
	r.mu.Lock()
	x := r.idx
	r.mu.Unlock()
	if x != nil {
		return x, nil
	}
	if err := r.LoadIndex(ctx); err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.idx, nil
}

// writeIndex stores an index file listing recs and remembers it.
func (r *Repository) writeIndex(ctx context.Context, recs []pack.Record) (pack.ID, error) {
	id, err := r.putBox(ctx, indexDir, ".idx", pack.EncodeIndex(recs))
	if err != nil {
		return id, err
	}
	r.mu.Lock()
	if r.idxFiles == nil {
		r.idxFiles = map[pack.ID]bool{}
	}
	r.idxFiles[id] = true
	r.mu.Unlock()
	return id, nil
}

// compactIndex replaces every index file with one that lists what idx
// holds, and returns how many it replaced.
func (r *Repository) compactIndex(ctx context.Context, idx *index.Index) (replaced int, err error) {
	var old []pack.ID
	if err := r.listIDs(ctx, indexDir, ".idx", func(id pack.ID, _ backend.Info) error {
		old = append(old, id)
		return nil
	}); err != nil {
		return 0, err
	}
	now := map[pack.ID]bool{}
	recs := idx.Records()
	for len(recs) > 0 {
		n := min(len(recs), indexBatch)
		id, err := r.writeIndex(ctx, recs[:n])
		if err != nil {
			return 0, err
		}
		now[id] = true
		recs = recs[n:]
	}
	for _, id := range old {
		if now[id] {
			continue
		}
		if err := r.store.Delete(ctx, objectName(indexDir, ".idx", id)); err != nil {
			return replaced, err
		}
		replaced++
	}
	r.mu.Lock()
	r.idxFiles, r.idxBad = now, nil
	r.mu.Unlock()
	return replaced, nil
}

// packHeader reads and checks the header of a pack.
func (r *Repository) packHeader(ctx context.Context, codec *crypto.Codec, id pack.ID, size int64) ([]pack.Entry, error) {
	if size > pack.MaxPack || size < 4 {
		return nil, fmt.Errorf("%w: its size is not that of a pack", backup.ErrCorrupt)
	}
	name := objectName(dataDir, ".pack", id)
	tb, err := r.getRange(ctx, name, size-4, 4)
	if err != nil {
		return nil, err
	}
	hl, err := pack.HeaderLength(tb, size)
	if err != nil {
		return nil, err
	}
	hb, err := r.getRange(ctx, name, size-4-hl, hl)
	if err != nil {
		return nil, err
	}
	hdata, err := codec.Open(hb, pack.MaxHeader)
	if err != nil {
		return nil, fmt.Errorf("header: %w", err)
	}
	entries, err := pack.DecodeHeader(hdata)
	if err != nil {
		return nil, err
	}
	if err := pack.Check(entries, hl, size); err != nil {
		return nil, err
	}
	return entries, nil
}

// maxBlob is the largest data a blob of the type may hold.
func (r *Repository) maxBlob(t byte) int {
	if t == pack.Tree {
		return maxTree
	}
	return r.settings.Chunker.Max
}

// readBlob reads one blob and checks its id.
func (r *Repository) readBlob(ctx context.Context, t byte, id pack.ID) ([]byte, error) {
	c, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	x, err := r.index(ctx)
	if err != nil {
		return nil, err
	}
	b, ok := x.Lookup(id)
	if !ok {
		return nil, fmt.Errorf("%w: blob %s is not in the index", backup.ErrCorrupt, id.Short())
	}
	if b.Type != t || int(b.Length) > r.maxBlob(t) {
		return nil, fmt.Errorf("%w: blob %s has the wrong type or size", backup.ErrCorrupt, id.Short())
	}
	rc, err := r.store.Get(ctx, objectName(dataDir, ".pack", b.Pack), int64(b.Offset), int64(b.Stored))
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", b.Pack.Short(), err)
	}
	box := make([]byte, b.Stored)
	_, err = io.ReadFull(rc, box)
	rc.Close()
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", b.Pack.Short(), err)
	}
	data, err := c.Open(box, int(b.Length))
	if err != nil {
		return nil, fmt.Errorf("blob %s in pack %s: %w", id.Short(), b.Pack.Short(), err)
	}
	if len(data) != int(b.Length) || pack.ID(c.ID(data)) != id {
		return nil, fmt.Errorf("%w: blob %s in pack %s does not match its id", backup.ErrCorrupt, id.Short(), b.Pack.Short())
	}
	return data, nil
}

// --- trees -----------------------------------------------------------------------

// Node types.
const (
	TypeFile    = "file"
	TypeDir     = "dir"
	TypeSymlink = "symlink"
)

// Node is one entry of a folder in a snapshot (FORMAT.md 6.2.7).
type Node struct {
	Name    string    `json:"name"`
	Type    string    `json:"type"`
	Size    int64     `json:"size,omitempty"`
	ModTime time.Time `json:"mtime"`
	Mode    uint32    `json:"mode,omitempty"`
	Content []pack.ID `json:"content,omitempty"`
	Subtree *pack.ID  `json:"subtree,omitempty"`
	Target  string    `json:"target,omitempty"`
	Entropy *float64  `json:"entropy,omitempty"`
	Checked time.Time `json:"checked,omitzero"`
}

// Tree is the listing of one folder.
type Tree struct {
	Nodes []Node `json:"nodes"`
}

// Find returns the node with a name, or nil.
func (t *Tree) Find(name string) *Node {
	i := sort.Search(len(t.Nodes), func(i int) bool { return t.Nodes[i].Name >= name })
	if i < len(t.Nodes) && t.Nodes[i].Name == name {
		return &t.Nodes[i]
	}
	return nil
}

// validName applies the name rules of FORMAT.md 6.2.7.
func validName(n string) bool {
	return n != "" && n != "." && n != ".." && len(n) <= 1024 && utf8.ValidString(n) &&
		!strings.ContainsAny(n, "/\\\x00")
}

// check applies the rules a reader enforces on a tree.
func (t *Tree) check() error {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("%w: tree: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
	}
	for i := range t.Nodes {
		n := &t.Nodes[i]
		if !validName(n.Name) {
			return bad("name %q is not allowed", n.Name)
		}
		if i > 0 && t.Nodes[i-1].Name >= n.Name {
			return bad("names are not sorted and unique at %q", n.Name)
		}
		if n.Mode > 0o7777 {
			return bad("%q has mode %o", n.Name, n.Mode)
		}
		switch n.Type {
		case TypeFile:
			if n.Size < 0 || n.Subtree != nil || n.Target != "" {
				return bad("file %q has fields of another type", n.Name)
			}
			if n.Size > 0 && len(n.Content) == 0 {
				return bad("file %q has %d bytes and no content", n.Name, n.Size)
			}
		case TypeDir:
			if n.Subtree == nil || len(n.Content) > 0 || n.Size != 0 {
				return bad("folder %q has no subtree", n.Name)
			}
		case TypeSymlink:
			if n.Subtree != nil || len(n.Content) > 0 || len(n.Target) > 4096 {
				return bad("link %q has fields of another type", n.Name)
			}
		default:
			return bad("%q has type %q", n.Name, n.Type)
		}
	}
	return nil
}

// encodeTree returns the blob data of a tree. Nodes must be sorted.
func encodeTree(t *Tree) ([]byte, error) {
	for i := range t.Nodes {
		t.Nodes[i].ModTime = t.Nodes[i].ModTime.UTC()
		t.Nodes[i].Checked = t.Nodes[i].Checked.UTC()
	}
	if t.Nodes == nil {
		t.Nodes = []Node{}
	}
	return json.Marshal(t)
}

// LoadTree reads a tree blob. Trees are cached.
func (r *Repository) LoadTree(ctx context.Context, id pack.ID) (*Tree, error) {
	if t := r.trees.get(id); t != nil {
		return t, nil
	}
	data, err := r.readBlob(ctx, pack.Tree, id)
	if err != nil {
		return nil, err
	}
	var t Tree
	if err := json.Unmarshal(data, &t); err != nil {
		return nil, fmt.Errorf("%w: tree %s is not JSON", backup.ErrCorrupt, id.Short())
	}
	if err := t.check(); err != nil {
		return nil, fmt.Errorf("tree %s: %w", id.Short(), err)
	}
	r.trees.put(id, &t, len(data))
	return &t, nil
}

// treeCache keeps recently read trees, up to a total size of their data.
type treeCache struct {
	mu    sync.Mutex
	max   int
	size  int
	order *list.List
	items map[pack.ID]*list.Element
}

type cached struct {
	id   pack.ID
	tree *Tree
	size int
}

func newTreeCache() *treeCache {
	return &treeCache{max: 32 << 20, order: list.New(), items: map[pack.ID]*list.Element{}}
}

func (c *treeCache) get(id pack.ID) *Tree {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[id]; ok {
		c.order.MoveToFront(e)
		return e.Value.(*cached).tree
	}
	return nil
}

func (c *treeCache) put(id pack.ID, t *Tree, size int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.items[id]; ok || size > c.max {
		return
	}
	c.items[id] = c.order.PushFront(&cached{id: id, tree: t, size: size})
	c.size += size
	for c.size > c.max {
		last := c.order.Back()
		v := last.Value.(*cached)
		c.order.Remove(last)
		delete(c.items, v.id)
		c.size -= v.size
	}
}
