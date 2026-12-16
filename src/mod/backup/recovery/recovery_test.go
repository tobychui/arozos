package recovery

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

var ctx = context.Background()

func random(seed uint64, n int) []byte {
	r := rand.New(rand.NewChaCha8([32]byte{byte(seed), byte(seed >> 8), 3}))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

func put(t *testing.T, s backend.Store, name string, data []byte) {
	t.Helper()
	if err := s.Put(ctx, name, bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
}

func get(t *testing.T, s backend.Store, name string) []byte {
	t.Helper()
	b, err := readAll(ctx, s, name, 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// group makes a record over objects of the given sizes, one lane each.
func group(t *testing.T, s backend.Store, g Geometry, sizes ...int) (*Info, [][]byte) {
	t.Helper()
	b, err := NewBuilder(g)
	if err != nil {
		t.Fatal(err)
	}
	var objects [][]byte
	for i, n := range sizes {
		data := random(uint64(i+1), n)
		objects = append(objects, data)
		put(t, s, object(i), data)
		start, ok := b.Place(int64(n), 64, false)
		if !ok {
			t.Fatalf("object %d of %d bytes has no place", i, n)
		}
		if err := b.Add(ctx, Whole(object(i), int64(n), sha256.Sum256(data)), start, bytes.NewReader(data)); err != nil {
			t.Fatal(err)
		}
	}
	info, err := b.Put(ctx, s, nil)
	if err != nil {
		t.Fatal(err)
	}
	return info, objects
}

func object(i int) string { return fmt.Sprintf("data/object-%02d", i) }

// repair rebuilds object i from a record and writes it.
func repair(s backend.Store, id ID, name string) (lost int, err error) {
	r, err := Read(ctx, s, id)
	if err != nil {
		return 0, err
	}
	for i := range r.Members {
		m := &r.Members[i]
		if m.Name != name {
			continue
		}
		patches, lost, err := r.Rebuild(ctx, s, i)
		if err != nil || lost > 0 {
			return lost, err
		}
		return 0, Rewrite(ctx, s, name, m.Size, m.Hash, func(context.Context, int64) ([]Patch, int64, error) {
			return patches, m.Size, nil
		}, nil)
	}
	return 0, errors.New("not in the record")
}

func flip(t *testing.T, s backend.Store, name string, at ...int) {
	t.Helper()
	b := get(t, s, name)
	for _, i := range at {
		b[i] ^= 0x40
	}
	put(t, s, name, b)
}

var small = Geometry{Block: 4096, Data: 6, Parity: 2, Stripes: 4}

func TestRecordRoundTrip(t *testing.T) {
	s := memory.New(memory.Options{})
	info, objects := group(t, s, small, 1, 4096, 4097, 40000, 12345)
	r, err := Read(ctx, s, info.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Members) != 5 || r.Stripes != 10 || r.size() != info.Size {
		t.Fatalf("%d members, %d stripes, %d bytes (info %d)", len(r.Members), r.Stripes, r.size(), info.Size)
	}
	for i, m := range r.Members {
		if m.Name != object(i) || m.Size != int64(len(objects[i])) || m.Hash != sha256.Sum256(objects[i]) || m.Length != m.Size {
			t.Errorf("member %d: %+v", i, m.Segment)
		}
		if patches, lost, err := r.Rebuild(ctx, s, i); err != nil || lost != 0 || len(patches) != 0 {
			t.Errorf("rebuild of a good object: %d patches, %d lost, %v", len(patches), lost, err)
		}
	}
	if st, _ := s.Stat(ctx, info.ID.Name()); st.Size != info.Size {
		t.Errorf("the record has %d bytes, its info says %d", st.Size, info.Size)
	}
	if err := r.Verify(ctx, s); err != nil {
		t.Errorf("verify: %v", err)
	}
}

// Any two whole objects can be lost, whatever their sizes.
func TestLostObjects(t *testing.T) {
	s := memory.New(memory.Options{})
	info, objects := group(t, s, small, 1, 4096, 4097, 40000, 12345, 39999)
	for a := range objects {
		for b := a + 1; b < len(objects); b++ {
			s.Delete(ctx, object(a))
			s.Delete(ctx, object(b))
			for _, i := range []int{a, b} {
				if lost, err := repair(s, info.ID, object(i)); err != nil || lost != 0 {
					t.Fatalf("objects %d and %d gone: %d lost, %v", a, b, lost, err)
				}
				if !bytes.Equal(get(t, s, object(i)), objects[i]) {
					t.Fatalf("object %d is not what it was", i)
				}
			}
		}
	}
}

// Three objects of full length are one too many for two parity blocks, and
// the blocks that are past saving are counted.
func TestTooMuchLost(t *testing.T) {
	s := memory.New(memory.Options{})
	info, _ := group(t, s, small, 20000, 20000, 20000, 20000)
	for i := 0; i < 3; i++ {
		s.Delete(ctx, object(i))
	}
	if lost, err := repair(s, info.ID, object(0)); err != nil || lost != 5 {
		t.Errorf("three objects gone: %d blocks lost, %v", lost, err)
	}
	if _, err := s.Stat(ctx, object(0)); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("an object that could not be repaired was written: %v", err)
	}
}

// Damage spread over every object is repaired as long as no stripe has more
// damaged blocks than parity.
func TestScatteredDamage(t *testing.T) {
	s := memory.New(memory.Options{})
	info, objects := group(t, s, Geometry{Block: 4096, Data: 6, Parity: 2, Stripes: 12}, 48000, 48000, 48000, 48000, 48000, 48000)
	for i := range objects {
		// Two damaged blocks in each stripe, over all six objects.
		flip(t, s, object(i), i*4096, (i+6)*4096+7, ((i+1)%6)*4096+9, ((i+1)%6+6)*4096)
	}
	for i, want := range objects {
		if lost, err := repair(s, info.ID, object(i)); err != nil || lost != 0 {
			t.Fatalf("object %d: %d lost, %v", i, lost, err)
		}
		if !bytes.Equal(get(t, s, object(i)), want) {
			t.Fatalf("object %d is not what it was", i)
		}
	}
}

func TestDamageShapes(t *testing.T) {
	for _, tt := range []struct {
		name   string
		damage func([]byte) []byte
	}{
		{"flipped bit", func(b []byte) []byte { b[20000] ^= 1; return b }},
		{"cut short", func(b []byte) []byte { return b[:9000] }},
		{"cut to nothing", func(b []byte) []byte { return nil }},
		{"grown", func(b []byte) []byte { return append(b, "tail"...) }},
		{"swapped bytes", func(b []byte) []byte { b[4095], b[4096] = b[4096], b[4095]; return b }},
		{"other content", func(b []byte) []byte { return random(99, len(b)) }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := memory.New(memory.Options{})
			info, objects := group(t, s, small, 30000, 30000, 30000)
			put(t, s, object(1), tt.damage(get(t, s, object(1))))
			if lost, err := repair(s, info.ID, object(1)); err != nil || lost != 0 {
				t.Fatalf("%d lost, %v", lost, err)
			}
			if !bytes.Equal(get(t, s, object(1)), objects[1]) {
				t.Fatal("not repaired")
			}
		})
	}
}

// A block that cannot be read at all is repaired like a damaged one.
func TestBadSectors(t *testing.T) {
	mem := memory.New(memory.Options{})
	info, objects := group(t, mem, small, 30000, 30000, 30000)
	s := &badSectors{Store: mem, name: object(2), from: 5000, to: 5100}
	if lost, err := repair(s, info.ID, object(2)); err != nil || lost != 0 {
		t.Fatalf("%d lost, %v", lost, err)
	}
	if !bytes.Equal(get(t, mem, object(2)), objects[2]) {
		t.Fatal("not repaired")
	}
}

// badSectors fails every read of one object that touches a range.
type badSectors struct {
	backend.Store
	name     string
	from, to int64
}

func (b *badSectors) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if name == b.name && off < b.to && (length < 0 || off+length > b.from) {
		return nil, errors.New("input/output error")
	}
	return b.Store.Get(ctx, name, off, length)
}

func TestDamagedRecord(t *testing.T) {
	setup := func(t *testing.T) (*memory.Tree, *Info, [][]byte) {
		s := memory.New(memory.Options{})
		info, objects := group(t, s, small, 30000, 30000, 30000)
		return s, info, objects
	}
	t.Run("first header", func(t *testing.T) {
		s, info, _ := setup(t)
		flip(t, s, info.ID.Name(), 70)
		if lost, err := repair(s, info.ID, object(0)); err != nil || lost != 0 {
			t.Errorf("the second header was not used: %v", err)
		}
		r, err := Read(ctx, s, info.ID)
		if err != nil || r.Verify(ctx, s) == nil {
			t.Errorf("Verify did not notice (%v)", err)
		}
	})
	t.Run("second header", func(t *testing.T) {
		s, info, _ := setup(t)
		flip(t, s, info.ID.Name(), int(info.Size)-40)
		r, err := Read(ctx, s, info.ID)
		if err != nil || r.Verify(ctx, s) == nil {
			t.Errorf("Verify did not notice (%v)", err)
		}
	})
	t.Run("both headers", func(t *testing.T) {
		s, info, _ := setup(t)
		flip(t, s, info.ID.Name(), 70, int(info.Size)-40)
		if _, err := Read(ctx, s, info.ID); !errors.Is(err, backup.ErrCorrupt) {
			t.Errorf("Read gave %v", err)
		}
		c, err := Load(ctx, s)
		if err != nil || c.Len() != 0 || len(c.Damaged) != 1 {
			t.Errorf("catalog: %d records, %d damaged, %v", c.Len(), len(c.Damaged), err)
		}
	})
	t.Run("one parity block and one object", func(t *testing.T) {
		s, info, objects := setup(t)
		r, _ := Read(ctx, s, info.ID)
		flip(t, s, info.ID.Name(), int(r.headerLen)+100)
		s.Delete(ctx, object(1))
		if lost, err := repair(s, info.ID, object(1)); err != nil || lost != 0 {
			t.Fatalf("%d lost, %v", lost, err)
		}
		if !bytes.Equal(get(t, s, object(1)), objects[1]) {
			t.Error("not repaired")
		}
		if _, err := LoadBuilder(ctx, s, info.ID); !errors.Is(err, backup.ErrCorrupt) {
			t.Errorf("LoadBuilder took a damaged record: %v", err)
		}
	})
	t.Run("cut short", func(t *testing.T) {
		s, info, _ := setup(t)
		b := get(t, s, info.ID.Name())
		put(t, s, info.ID.Name(), b[:len(b)/2])
		r, err := Read(ctx, s, info.ID)
		if err != nil {
			t.Fatal(err)
		}
		if r.Verify(ctx, s) == nil {
			t.Error("Verify did not notice")
		}
	})
}

// Parity made by adding objects one at a time, in several sittings, and by
// taking some out again is the parity of what is left.
func TestBuilderAddRemove(t *testing.T) {
	s := memory.New(memory.Options{})
	info, objects := group(t, s, small, 30000, 9000, 30000)
	b, err := LoadBuilder(ctx, s, info.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Remove(ctx, 1, bytes.NewReader(objects[1])); err != nil {
		t.Fatal(err)
	}
	extra := random(50, 60000)
	put(t, s, object(9), extra)
	start, ok := b.Place(int64(len(extra)), 64, false)
	if !ok {
		t.Fatal("no place")
	}
	if err := b.Add(ctx, Whole(object(9), int64(len(extra)), sha256.Sum256(extra)), start, bytes.NewReader(extra)); err != nil {
		t.Fatal(err)
	}
	second, err := b.Put(ctx, s, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.Delete(ctx, object(1)) // no longer covered, so it must not matter
	s.Delete(ctx, object(0))
	s.Delete(ctx, object(9))
	for _, name := range []string{object(0), object(9)} {
		if lost, err := repair(s, second.ID, name); err != nil || lost != 0 {
			t.Fatalf("%s: %d lost, %v", name, lost, err)
		}
	}
	if !bytes.Equal(get(t, s, object(9)), extra) || !bytes.Equal(get(t, s, object(0)), objects[0]) {
		t.Error("not what it was")
	}

	// Taking out other data than was put in is noticed.
	b, _ = LoadBuilder(ctx, s, second.ID)
	if err := b.Remove(ctx, 0, bytes.NewReader(random(51, 30000))); !errors.Is(err, backup.ErrCorrupt) {
		t.Errorf("Remove with other data gave %v", err)
	}
}

func TestPlace(t *testing.T) {
	const bl = 4096
	b, err := NewBuilder(Geometry{Block: bl, Data: 2, Parity: 1, Stripes: 4})
	if err != nil {
		t.Fatal(err)
	}
	add := func(blocks, max int, stack bool) (int, bool) {
		start, ok := b.Place(int64(blocks*bl), max, stack)
		if ok {
			data := random(uint64(b.Len()), blocks*bl)
			if err := b.Add(ctx, Whole(object(b.Len()), int64(len(data)), sha256.Sum256(data)), start, bytes.NewReader(data)); err != nil {
				t.Fatal(err)
			}
		}
		return start, ok
	}
	for _, tt := range []struct {
		blocks, max int
		stack       bool
		start       int
		ok          bool
		stripes     int
	}{
		{3, 8, false, 0, true, 4},  // lane 0
		{1, 8, false, 3, true, 4},  // the gap left there
		{6, 8, false, 6, true, 6},  // lane 1, which makes the lanes longer
		{3, 8, false, 0, false, 6}, // no lane to itself, no gap
		{3, 8, true, 4, true, 7},   // on top of lane 0
		{9, 8, true, 0, false, 7},  // longer than a lane may be
		{1, 8, true, 13, true, 7},  // the end of lane 1
	} {
		start, ok := add(tt.blocks, tt.max, tt.stack)
		if ok != tt.ok || (ok && start != tt.start) || b.g.Stripes != tt.stripes {
			t.Fatalf("%+v: start %d, %v, %d stripes", tt, start, ok, b.g.Stripes)
		}
	}
	if _, ok := b.Place(0, 8, true); ok {
		t.Error("an empty object got a place")
	}
	s := memory.New(memory.Options{})
	info, err := b.Put(ctx, s, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Read(ctx, s, info.ID); err != nil {
		t.Errorf("the record does not read: %v", err)
	}
}

// A large object lies across the lanes, so a piece missing anywhere in it
// is rebuilt.
func TestAcrossLanes(t *testing.T) {
	s := memory.New(memory.Options{})
	data := random(7, 100*4096+17)
	put(t, s, "big", data)
	b, _ := NewBuilder(Geometry{Block: 4096, Data: 10, Parity: 2, Stripes: 11})
	if err := b.Add(ctx, Whole("big", int64(len(data)), sha256.Sum256(data)), 0, bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	info, err := b.Put(ctx, s, nil)
	if err != nil {
		t.Fatal(err)
	}
	for at := 0; at+22*4096 <= len(data); at += 13 * 4096 {
		bad := append([]byte(nil), data...)
		clear(bad[at : at+22*4096]) // two blocks of every stripe
		put(t, s, "big", bad)
		if lost, err := repair(s, info.ID, "big"); err != nil || lost != 0 {
			t.Fatalf("hole at %d: %d lost, %v", at, lost, err)
		}
		if !bytes.Equal(get(t, s, "big"), data) {
			t.Fatalf("hole at %d: not repaired", at)
		}
	}
	bad := append([]byte(nil), data...)
	clear(bad[:23*4096])
	put(t, s, "big", bad)
	if lost, err := repair(s, info.ID, "big"); err != nil || lost != 3 {
		t.Errorf("a hole one block too large: %d lost, %v", lost, err)
	}
}

// Rewrite and CopyFrom never put a wrong object in place of the old one.
func TestNeverReplacesWithWrongData(t *testing.T) {
	s := memory.New(memory.Options{})
	good, bad := random(1, 20000), random(2, 20000)
	put(t, s, "x", bad)
	whole := func(p []Patch) Window {
		return func(context.Context, int64) ([]Patch, int64, error) { return p, 20000, nil }
	}
	err := Rewrite(ctx, s, "x", 20000, sha256.Sum256(good), whole([]Patch{{Offset: 100, Data: good[100:200]}}), nil)
	if !errors.Is(err, backup.ErrCorrupt) || !bytes.Equal(get(t, s, "x"), bad) {
		t.Errorf("Rewrite: %v", err)
	}
	if err := CopyFrom(ctx, s, "x", 20000, sha256.Sum256(good), bytes.NewReader(random(3, 20000)), nil); !errors.Is(err, backup.ErrCorrupt) || !bytes.Equal(get(t, s, "x"), bad) {
		t.Errorf("CopyFrom: %v", err)
	}
	if err := CopyFrom(ctx, s, "x", 20000, sha256.Sum256(good), bytes.NewReader(good[:100]), nil); err == nil || !bytes.Equal(get(t, s, "x"), bad) {
		t.Errorf("CopyFrom of a short file: %v", err)
	}
	if err := CopyFrom(ctx, s, "x", 20000, sha256.Sum256(good), bytes.NewReader(good), nil); err != nil || !bytes.Equal(get(t, s, "x"), good) {
		t.Errorf("CopyFrom of the right file: %v", err)
	}
	// Patches at the start, in the middle, across the end.
	put(t, s, "x", append(append(append([]byte{}, bad[:50]...), good[50:19990]...), bad[19990:]...))
	if err := Rewrite(ctx, s, "x", 20000, sha256.Sum256(good), whole([]Patch{{0, good[:50]}, {7000, good[7000:7001]}, {19990, good[19990:]}}), nil); err != nil || !bytes.Equal(get(t, s, "x"), good) {
		t.Errorf("Rewrite: %v", err)
	}
	// A store that fails midway keeps the old object too.
	f := faulty.NewStore(s)
	f.Add(faulty.Rule{Op: faulty.OpPut, CutAfter: 5000})
	if err := CopyFrom(ctx, f, "x", 20000, sha256.Sum256(bad), bytes.NewReader(bad), nil); err == nil || !bytes.Equal(get(t, s, "x"), good) {
		t.Errorf("CopyFrom with a failing store: %v", err)
	}
}

func TestCatalog(t *testing.T) {
	s := memory.New(memory.Options{})
	if c, err := Load(ctx, s); err != nil || c.Len() != 0 {
		t.Fatalf("an empty location: %v", err)
	}
	if ok, err := Exists(ctx, s); ok || err != nil {
		t.Fatalf("Exists: %v %v", ok, err)
	}
	one, objects := group(t, s, small, 5000, 6000)
	seg := Whole(object(0), 5000, sha256.Sum256(objects[0]))

	// Without a catalog the records themselves are read.
	c, err := Load(ctx, s)
	if err != nil || c.Len() != 1 || !c.Covers(seg.Key()) || c.Bytes() != one.Size {
		t.Fatalf("load from the record: %d records, %v", c.Len(), err)
	}
	if err := c.Save(ctx, s); err != nil {
		t.Fatal(err)
	}
	f := faulty.NewStore(s)
	c, err = Load(ctx, f)
	if err != nil || c.Len() != 1 || !c.Covers(seg.Key()) || c.Records()[0].Used() != 4 {
		t.Fatalf("load from the catalog: %v", err)
	}
	for _, call := range f.Calls() {
		if call.Op == faulty.OpGet && strings.HasSuffix(call.Name, recordExt) {
			t.Errorf("read %s although the catalog lists it", call.Name)
		}
	}
	other := seg
	other.Hash[0] ^= 1
	if c.Covers(other.Key()) {
		t.Error("another hash counts as covered")
	}

	// A record made after the catalog, and one that is gone.
	b, _ := NewBuilder(small)
	data := random(40, 100)
	put(t, s, "new", data)
	if err := b.Add(ctx, Whole("new", 100, sha256.Sum256(data)), 0, bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	two, err := b.Put(ctx, s, nil)
	if err != nil {
		t.Fatal(err)
	}
	s.Delete(ctx, one.ID.Name())
	c, err = Load(ctx, s)
	if err != nil || c.Len() != 1 || c.Records()[0].ID != two.ID || c.Covers(seg.Key()) {
		t.Fatalf("a catalog behind the records: %+v, %v", c.Records(), err)
	}
	c.Remove(two.ID)
	if c.Len() != 0 || c.Covers(Whole("new", 100, sha256.Sum256(data)).Key()) {
		t.Error("Remove left something")
	}

	// One segment in two records.
	c.Add(one)
	again := &Info{ID: ID{9}, Size: 7, Geometry: small, Refs: one.Refs[:1]}
	c.Add(again)
	all := func(Key) bool { return true }
	if len(c.Find(seg.Key())) != 2 || c.Redundant(one, all) || !c.Redundant(again, all) ||
		!c.Redundant(one, func(k Key) bool { return k == seg.Key() }) {
		t.Error("a segment in two records")
	}
	c.Remove(one.ID)
	if ids := c.Find(seg.Key()); len(ids) != 1 || ids[0] != again.ID || c.Redundant(again, all) {
		t.Errorf("after one record was removed: %v", ids)
	}
	c.Remove(again.ID)
	if c.Covers(seg.Key()) || len(c.first) != 0 || len(c.more) != 0 {
		t.Error("Remove left something")
	}

	// A damaged catalog is not used.
	c.Add(two)
	c.Save(ctx, s)
	flip(t, s, CatalogName, 60)
	if c, err = Load(ctx, s); err != nil || c.Len() != 1 {
		t.Errorf("with a damaged catalog: %d records, %v", c.Len(), err)
	}
	if err := Clear(ctx, s); err != nil {
		t.Fatal(err)
	}
	if ok, _ := Exists(ctx, s); ok {
		t.Error("Clear left records")
	}
}

func TestCopies(t *testing.T) {
	s := memory.New(memory.Options{})
	name := backup.MetaDir + "/keys/abc.key"
	put(t, s, name, []byte("good"))
	isGood := func(b []byte) bool { return string(b) == "good" }
	if err := SaveCopy(ctx, s, name, isGood); err != nil {
		t.Fatal(err)
	}
	put(t, s, name, []byte("damaged"))
	if err := SaveCopy(ctx, s, name, isGood); err == nil {
		t.Error("a damaged object replaced the copy")
	}
	list, err := Copies(ctx, s)
	if err != nil || len(list) != 1 || list[name] != 4 {
		t.Fatalf("Copies: %v %v", list, err)
	}
	if ok, err := RestoreCopy(ctx, s, name, isGood); !ok || err != nil || string(get(t, s, name)) != "good" {
		t.Errorf("RestoreCopy: %v %v", ok, err)
	}
	if ok, err := RestoreCopy(ctx, s, name, func([]byte) bool { return false }); ok || err != nil {
		t.Errorf("a copy that is not valid: %v %v", ok, err)
	}
	if ok, err := RestoreCopy(ctx, s, backup.MetaDir+"/other", isGood); ok || err != nil {
		t.Errorf("no copy: %v %v", ok, err)
	}
}

func TestScrubState(t *testing.T) {
	s := memory.New(memory.Options{})
	if st := LoadScrub(ctx, s); st != (Scrub{}) {
		t.Errorf("no state: %+v", st)
	}
	want := Scrub{Next: "abc", Started: time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)}
	if err := want.Save(ctx, s); err != nil {
		t.Fatal(err)
	}
	if st := LoadScrub(ctx, s); st != want {
		t.Errorf("got %+v", st)
	}
	put(t, s, scrubName, []byte("{"))
	if st := LoadScrub(ctx, s); st != (Scrub{}) {
		t.Errorf("damaged state: %+v", st)
	}
}

// The limits of 32-bit fields, one at a time, in a header that is
// otherwise right.
func TestDecodeHostileHeaders(t *testing.T) {
	s := memory.New(memory.Options{})
	info, _ := group(t, s, small, 5000, 6000)
	r, err := Read(ctx, s, info.ID)
	if err != nil {
		t.Fatal(err)
	}
	head := r.encode()
	if _, err := decode(head); err != nil {
		t.Fatal(err)
	}
	values := []uint32{0, 1, 2, 3, 0x7f, 0xff, 0x100, 0x1000, 0xffff, 0x10000, 0x100000, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff}
	for at := 0; at+4 <= headerFixed+2*memberFixed; at++ {
		for _, v := range values {
			b := append([]byte(nil), head...)
			binary.LittleEndian.PutUint32(b[at:], v)
			if r, err := decode(b); err == nil && !plausible(r) {
				t.Fatalf("field at %d = %#x gave %+v", at, v, r.Geometry)
			}
		}
	}
	for n := 0; n < len(head); n++ {
		if _, err := decode(head[:n]); err == nil {
			t.Fatalf("a header cut to %d bytes was taken", n)
		}
	}
	newer := append([]byte(nil), head...)
	newer[4] = 2
	if _, err := decode(newer); !errors.Is(err, backup.ErrFormatTooNew) {
		t.Errorf("a newer version gave %v", err)
	}
}

// plausible checks what the rest of the package relies on.
func plausible(r *Record) bool {
	if r.validate() != nil || len(r.ParitySums) != r.Parity*r.Stripes {
		return false
	}
	for i := range r.Members {
		m := &r.Members[i]
		if m.Segment.validate() != nil || m.Start < 0 || m.Start+len(m.Sums) > r.cells() || int64(len(m.Sums)) != Blocks(m.Length, r.Block) {
			return false
		}
	}
	return true
}

func FuzzDecode(f *testing.F) {
	s := memory.New(memory.Options{})
	b, _ := NewBuilder(small)
	data := random(1, 9000)
	b.Add(ctx, Whole("a/b", 9000, sha256.Sum256(data)), 0, bytes.NewReader(data))
	info, err := b.Put(ctx, s, nil)
	if err != nil {
		f.Fatal(err)
	}
	r, _ := Read(ctx, s, info.ID)
	f.Add(r.encode())
	f.Add([]byte(headerMagic))
	f.Fuzz(func(t *testing.T, in []byte) {
		r, err := decode(in)
		if err != nil {
			return
		}
		if !plausible(r) {
			t.Fatalf("took %+v", r.Geometry)
		}
		if !bytes.Equal(r.encode(), in) {
			t.Fatal("does not encode to the same bytes")
		}
	})
}

func FuzzDecodeCatalog(f *testing.F) {
	c := newCatalog()
	c.Add(&Info{ID: ID{1}, Size: 100, Geometry: small, Refs: []Ref{{Key: Key{2}, Start: 3, Blocks: 4}}})
	b := c.encode()
	f.Add(b[:len(b)-sha256.Size])
	f.Fuzz(func(t *testing.T, body []byte) {
		h := sha256.Sum256(body)
		infos, err := decodeCatalog(append(append([]byte(nil), body...), h[:]...))
		if err != nil {
			return
		}
		for _, i := range infos {
			if i.validate() != nil {
				t.Fatalf("took %+v", i.Geometry)
			}
			for _, r := range i.Refs {
				if int64(r.Start)+int64(r.Blocks) > int64(i.cells()) {
					t.Fatalf("took %+v", r)
				}
			}
		}
	})
}

// The parity of known data, so a change of the code (another matrix, say)
// that would leave existing records unreadable does not go unnoticed. The
// values follow from FORMAT.md 7.3.
func TestParityIsTheFormat(t *testing.T) {
	const k, m = 5, 3
	g := Geometry{Block: 4096, Data: k, Parity: m, Stripes: 1}
	b, err := NewBuilder(g)
	if err != nil {
		t.Fatal(err)
	}
	var lanes [k][]byte
	for i := range lanes {
		lanes[i] = random(uint64(i+20), 4096)
		if err := b.Add(ctx, Whole(object(i), 4096, sha256.Sum256(lanes[i])), i, bytes.NewReader(lanes[i])); err != nil {
			t.Fatal(err)
		}
	}
	mul := func(a, b byte) (p byte) {
		for ; b != 0; b >>= 1 {
			if b&1 != 0 {
				p ^= a
			}
			hi := a & 0x80
			a <<= 1
			if hi != 0 {
				a ^= 0x1d
			}
		}
		return p
	}
	inv := func(a byte) byte {
		for x := 1; x < 256; x++ {
			if mul(a, byte(x)) == 1 {
				return byte(x)
			}
		}
		return 0
	}
	for j := 0; j < m; j++ {
		want := make([]byte, 4096)
		for c := range lanes {
			f := inv(byte(k+j) ^ byte(c))
			for x := range want {
				want[x] ^= mul(f, lanes[c][x])
			}
		}
		if !bytes.Equal(b.parity[j], want) {
			t.Errorf("parity block %d is not what FORMAT.md says", j)
		}
	}
}
