// Package index keeps the merged index of a repository in memory: which
// pack holds each blob, and at which offset (FORMAT.md 6.2.6).
package index

import (
	"sort"
	"sync"

	"imuslab.com/arozos/mod/backup/repo/pack"
)

// Blob is where a blob is stored.
type Blob struct {
	Pack   pack.ID
	Type   byte
	Offset uint32
	Stored uint32
	Length uint32
}

type packInfo struct {
	rec     pack.Record
	offsets []uint32
}

type loc struct {
	pack  uint32
	entry uint32
}

// Index maps blob ids to their packs. It is safe for concurrent use.
type Index struct {
	mu     sync.RWMutex
	packs  []packInfo
	byPack map[pack.ID]uint32
	blobs  map[pack.ID]loc
}

// New returns an empty index.
func New() *Index {
	return &Index{byPack: map[pack.ID]uint32{}, blobs: map[pack.ID]loc{}}
}

// Add adds the blobs of one pack. A pack already known is ignored, and a
// blob already known keeps its first location.
func (x *Index) Add(r pack.Record) {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.addLocked(r)
}

func (x *Index) addLocked(r pack.Record) {
	if _, ok := x.byPack[r.ID]; ok {
		return
	}
	n := uint32(len(x.packs))
	x.packs = append(x.packs, packInfo{rec: r, offsets: pack.Offsets(r.Entries)})
	x.byPack[r.ID] = n
	for i, e := range r.Entries {
		if _, ok := x.blobs[e.ID]; !ok {
			x.blobs[e.ID] = loc{pack: n, entry: uint32(i)}
		}
	}
}

// Lookup finds a blob.
func (x *Index) Lookup(id pack.ID) (Blob, bool) {
	x.mu.RLock()
	defer x.mu.RUnlock()
	l, ok := x.blobs[id]
	if !ok {
		return Blob{}, false
	}
	p := &x.packs[l.pack]
	e := p.rec.Entries[l.entry]
	return Blob{Pack: p.rec.ID, Type: e.Type, Offset: p.offsets[l.entry], Stored: e.Stored, Length: e.Length}, true
}

// Has reports whether a blob is known.
func (x *Index) Has(id pack.ID) bool {
	x.mu.RLock()
	defer x.mu.RUnlock()
	_, ok := x.blobs[id]
	return ok
}

// HasPack reports whether a pack is known.
func (x *Index) HasPack(id pack.ID) bool {
	x.mu.RLock()
	defer x.mu.RUnlock()
	_, ok := x.byPack[id]
	return ok
}

// Pack returns the record of one pack.
func (x *Index) Pack(id pack.ID) (pack.Record, bool) {
	x.mu.RLock()
	defer x.mu.RUnlock()
	n, ok := x.byPack[id]
	if !ok {
		return pack.Record{}, false
	}
	return x.packs[n].rec, true
}

// Records returns every pack, sorted by id.
func (x *Index) Records() []pack.Record {
	x.mu.RLock()
	out := make([]pack.Record, len(x.packs))
	for i, p := range x.packs {
		out[i] = p.rec
	}
	x.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return lessID(out[i].ID, out[j].ID) })
	return out
}

func lessID(a, b pack.ID) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// Len returns the number of distinct blobs.
func (x *Index) Len() int {
	x.mu.RLock()
	defer x.mu.RUnlock()
	return len(x.blobs)
}

// Packs returns the number of packs.
func (x *Index) Packs() int {
	x.mu.RLock()
	defer x.mu.RUnlock()
	return len(x.packs)
}

// Remove forgets packs. Blobs that are also in a remaining pack move there.
func (x *Index) Remove(gone map[pack.ID]bool) {
	x.mu.Lock()
	defer x.mu.Unlock()
	old := x.packs
	x.packs = nil
	x.byPack = map[pack.ID]uint32{}
	x.blobs = map[pack.ID]loc{}
	for _, p := range old {
		if !gone[p.rec.ID] {
			x.addLocked(p.rec)
		}
	}
}
