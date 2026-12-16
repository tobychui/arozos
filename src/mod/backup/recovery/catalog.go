package recovery

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"path"
	"slices"
	"sort"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
)

// CatalogName is the object that lists what every record covers, so a run
// does not read the header of each one. It only saves work: records it
// does not list are read, and it is written again when it is damaged.
const CatalogName = Dir + "catalog"

const (
	catalogMagic  = "ABRC\x01"
	catalogRecord = sha256.Size + 8 + 4 + 2 + 2 + 4 + 4
	catalogMember = 16 + 4 + 4
	maxCatalog    = 1 << 30
)

// Ref is one segment a record covers.
type Ref struct {
	Key    Key
	Start  uint32 // first cell
	Blocks uint32
}

// Info describes a record in a Catalog.
type Info struct {
	ID ID
	// Size of the record in the store.
	Size int64
	Geometry
	Refs []Ref
}

// Used is how many cells hold data.
func (i *Info) Used() int {
	n := 0
	for _, r := range i.Refs {
		n += int(r.Blocks)
	}
	return n
}

// info describes a record for the catalog.
func (r *Record) info() *Info {
	out := &Info{ID: r.ID, Size: r.size(), Geometry: r.Geometry, Refs: make([]Ref, len(r.Members))}
	for i := range r.Members {
		m := &r.Members[i]
		out.Refs[i] = Ref{Key: m.Key(), Start: uint32(m.Start), Blocks: uint32(len(m.Sums))}
	}
	return out
}

// Catalog lists the records of a location. It is not safe for concurrent
// use.
type Catalog struct {
	infos map[ID]*Info
	// first is a record of each segment, and more are the others of the few
	// that are in several. A mirror may have millions of segments.
	first map[Key]*Info
	more  map[Key][]*Info
	// Damaged are records whose header cannot be read. They protect
	// nothing; Remove them once their objects are covered again.
	Damaged []ID
}

func newCatalog() *Catalog {
	return &Catalog{infos: map[ID]*Info{}, first: map[Key]*Info{}, more: map[Key][]*Info{}}
}

// Add adds a record.
func (c *Catalog) Add(i *Info) {
	if _, ok := c.infos[i.ID]; ok {
		return
	}
	c.infos[i.ID] = i
	for _, r := range i.Refs {
		if f := c.first[r.Key]; f == nil {
			c.first[r.Key] = i
		} else if f != i {
			c.more[r.Key] = append(c.more[r.Key], i)
		}
	}
}

// Remove forgets a record.
func (c *Catalog) Remove(id ID) {
	i, ok := c.infos[id]
	if !ok {
		for n, d := range c.Damaged {
			if d == id {
				c.Damaged = append(c.Damaged[:n:n], c.Damaged[n+1:]...)
				return
			}
		}
		return
	}
	delete(c.infos, id)
	for _, r := range i.Refs {
		var rest []*Info
		for _, o := range c.more[r.Key] {
			if o != i {
				rest = append(rest, o)
			}
		}
		if c.first[r.Key] == i {
			delete(c.first, r.Key)
			if len(rest) > 0 {
				c.first[r.Key], rest = rest[0], rest[1:]
			}
		}
		if len(rest) > 0 {
			c.more[r.Key] = rest
		} else {
			delete(c.more, r.Key)
		}
	}
}

// Redundant reports whether every segment of a record that is still live is
// in another record too, as it is after a crash between writing a record
// and deleting the one it replaces.
func (c *Catalog) Redundant(i *Info, live func(Key) bool) bool {
	for _, r := range i.Refs {
		if live(r.Key) && len(c.more[r.Key]) == 0 {
			return false
		}
	}
	return true
}

// Has reports whether a record is listed.
func (c *Catalog) Has(id ID) bool { return c.infos[id] != nil }

// Len is the number of records.
func (c *Catalog) Len() int { return len(c.infos) }

// Bytes is the space the records take.
func (c *Catalog) Bytes() int64 {
	var n int64
	for _, i := range c.infos {
		n += i.Size
	}
	return n
}

// Records lists the records, sorted by id.
func (c *Catalog) Records() []*Info {
	out := make([]*Info, 0, len(c.infos))
	for _, i := range c.infos {
		out = append(out, i)
	}
	sort.Slice(out, func(a, b int) bool { return bytes.Compare(out[a].ID[:], out[b].ID[:]) < 0 })
	return out
}

// Covers reports whether a record covers the segment with this key.
func (c *Catalog) Covers(k Key) bool { return c.first[k] != nil }

// Find returns the records that cover a segment.
func (c *Catalog) Find(k Key) []ID {
	f := c.first[k]
	if f == nil {
		return nil
	}
	out := []ID{f.ID}
	for _, i := range c.more[k] {
		out = append(out, i.ID)
	}
	return out
}

// VerifyShare reads a share of the records (by size, at least one) in the
// order of their ids, after the one named from, and returns those that are
// damaged. next is where the following call goes on, "" when this one came
// to the end. A share of 1 or more reads all.
func (c *Catalog) VerifyShare(ctx context.Context, s backend.Store, share float64, from string) (damaged []ID, next string, err error) {
	if share >= 1 {
		from = ""
	}
	quota := int64(share * float64(c.Bytes()))
	var read int64
	for _, i := range c.Records() {
		id := i.ID.String()
		if id <= from {
			continue
		}
		if share < 1 && read > 0 && read >= quota {
			return damaged, next, nil
		}
		r, err := Read(ctx, s, i.ID)
		if err == nil {
			err = r.Verify(ctx, s)
		}
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		if err != nil {
			damaged = append(damaged, i.ID)
		}
		read += i.Size
		next = id
	}
	return damaged, "", nil
}

// encode returns the catalog object: the records, then the SHA-256 of
// everything before it.
func (c *Catalog) encode() []byte {
	le := binary.LittleEndian
	b := append([]byte(nil), catalogMagic...)
	recs := c.Records()
	b = le.AppendUint32(b, uint32(len(recs)))
	for _, i := range recs {
		b = append(b, i.ID[:]...)
		b = le.AppendUint64(b, uint64(i.Size))
		b = le.AppendUint32(b, uint32(i.Block))
		b = le.AppendUint16(b, uint16(i.Data))
		b = le.AppendUint16(b, uint16(i.Parity))
		b = le.AppendUint32(b, uint32(i.Stripes))
		b = le.AppendUint32(b, uint32(len(i.Refs)))
		for _, r := range i.Refs {
			b = append(b, r.Key[:]...)
			b = le.AppendUint32(b, r.Start)
			b = le.AppendUint32(b, r.Blocks)
		}
	}
	h := sha256.Sum256(b)
	return append(b, h[:]...)
}

func decodeCatalog(b []byte) ([]*Info, error) {
	bad := func(what string) ([]*Info, error) {
		return nil, fmt.Errorf("%w: recovery catalog: %s", backup.ErrCorrupt, what)
	}
	if len(b) < len(catalogMagic)+4+sha256.Size || string(b[:len(catalogMagic)]) != catalogMagic {
		return bad("no magic")
	}
	body := b[:len(b)-sha256.Size]
	if h := sha256.Sum256(body); string(h[:]) != string(b[len(body):]) {
		return bad("its checksum does not match")
	}
	le := binary.LittleEndian
	p := len(catalogMagic)
	count := int64(le.Uint32(body[p:]))
	p += 4
	if count > int64(len(body)-p)/catalogRecord {
		return bad("cut short")
	}
	out := make([]*Info, 0, count)
	for range count {
		if len(body)-p < catalogRecord {
			return bad("cut short")
		}
		i := &Info{}
		copy(i.ID[:], body[p:])
		p += sha256.Size
		size, block, stripes := le.Uint64(body[p:]), le.Uint32(body[p+8:]), le.Uint32(body[p+16:])
		if size > maxObject || block > MaxBlock || stripes > maxStripes {
			return bad("a record is out of range")
		}
		i.Size = int64(size)
		i.Geometry = Geometry{Block: int(block), Data: int(le.Uint16(body[p+12:])), Parity: int(le.Uint16(body[p+14:])), Stripes: int(stripes)}
		refs := int64(le.Uint32(body[p+20:]))
		p += catalogRecord - sha256.Size
		if i.validate() != nil || refs > int64(len(body)-p)/catalogMember {
			return bad("a record is out of range")
		}
		i.Refs = make([]Ref, refs)
		for n := range i.Refs {
			r := &i.Refs[n]
			copy(r.Key[:], body[p:])
			r.Start, r.Blocks = le.Uint32(body[p+16:]), le.Uint32(body[p+20:])
			p += catalogMember
			if uint64(r.Start)+uint64(r.Blocks) > uint64(i.cells()) {
				return bad("a segment does not fit its record")
			}
		}
		out = append(out, i)
	}
	if p != len(body) {
		return bad("data after the end")
	}
	return out, nil
}

// Exists reports whether a location has recovery records.
func Exists(ctx context.Context, s backend.Store) (bool, error) {
	found := false
	stop := errors.New("found")
	err := s.List(ctx, Dir, func(i backend.Info) error {
		if _, ok := parseName(i.Name); ok {
			found = true
			return stop
		}
		return nil
	})
	if err != nil && !errors.Is(err, stop) {
		return false, err
	}
	return found, nil
}

// Load reads the catalog. Records it does not list, and all of them when it
// is missing or damaged, are read themselves.
func Load(ctx context.Context, s backend.Store) (*Catalog, error) {
	there := map[ID]int64{}
	if err := s.List(ctx, Dir, func(i backend.Info) error {
		if id, ok := parseName(i.Name); ok {
			there[id] = i.Size
		}
		return nil
	}); err != nil {
		return nil, err
	}
	c := newCatalog()
	if len(there) == 0 {
		return c, nil
	}
	if b, err := readAll(ctx, s, CatalogName, maxCatalog); err == nil {
		if infos, err := decodeCatalog(b); err == nil {
			for _, i := range infos {
				// One of another size was cut short, so the list is not
				// to be trusted about it.
				if size, ok := there[i.ID]; ok && size == i.Size {
					c.Add(i)
					delete(there, i.ID)
				}
			}
		}
	} else if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	rest := make([]ID, 0, len(there))
	for id := range there {
		rest = append(rest, id)
	}
	sort.Slice(rest, func(a, b int) bool { return bytes.Compare(rest[a][:], rest[b][:]) < 0 })
	for _, id := range rest {
		r, err := Read(ctx, s, id)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			c.Damaged = append(c.Damaged, id)
			continue
		}
		c.Add(r.info())
	}
	return c, nil
}

// Save writes the catalog.
func (c *Catalog) Save(ctx context.Context, s backend.Store) error {
	if len(c.infos) == 0 {
		return s.Delete(ctx, CatalogName)
	}
	b := c.encode()
	return s.Put(ctx, CatalogName, bytes.NewReader(b), int64(len(b)))
}

// Clear deletes everything in the recovery folder, and the folders too where
// there are any.
func Clear(ctx context.Context, s backend.Store) error {
	var names []string
	if err := s.List(ctx, Dir, func(i backend.Info) error {
		names = append(names, i.Name)
		return nil
	}); err != nil {
		return err
	}
	for _, n := range names {
		if err := s.Delete(ctx, n); err != nil {
			return err
		}
	}
	tree, ok := s.(backend.Tree)
	if !ok {
		return nil
	}
	dirs := map[string]bool{}
	for _, n := range names {
		for d := path.Dir(n); d != backup.MetaDir && d != "."; d = path.Dir(d) {
			dirs[d] = true
		}
	}
	// Folders inside a folder first. An empty one that stays does no harm.
	sorted := slices.Sorted(maps.Keys(dirs))
	for _, d := range slices.Backward(sorted) {
		_ = tree.RemoveDir(ctx, d)
	}
	return ctx.Err()
}

// readAll reads a whole object, refusing more than max bytes.
func readAll(ctx context.Context, s backend.Store, name string, max int64) ([]byte, error) {
	rc, err := s.Get(ctx, name, 0, -1)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b, err := io.ReadAll(io.LimitReader(backend.ContextReader(ctx, rc), max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("%w: %s is larger than %d bytes", backup.ErrCorrupt, name, max)
	}
	return b, nil
}
