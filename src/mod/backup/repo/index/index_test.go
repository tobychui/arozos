package index

import (
	"crypto/sha256"
	"sync"
	"testing"

	"imuslab.com/arozos/mod/backup/repo/pack"
)

func id(s string) pack.ID { return sha256.Sum256([]byte(s)) }

func rec(name string, blobs ...string) pack.Record {
	r := pack.Record{ID: id(name), Size: 1 << 20}
	for i, b := range blobs {
		r.Entries = append(r.Entries, pack.Entry{Type: pack.Data, Stored: uint32(100 * (i + 1)), Length: 1000, ID: id(b)})
	}
	return r
}

func TestLookup(t *testing.T) {
	x := New()
	x.Add(rec("p1", "a", "b", "c"))
	x.Add(rec("p2", "c", "d"))
	x.Add(rec("p1", "zzz")) // a known pack is ignored
	tests := []struct {
		blob   string
		pack   string
		offset uint32
		ok     bool
	}{
		{"a", "p1", 0, true},
		{"b", "p1", 100, true},
		{"c", "p1", 300, true}, // the first location wins
		{"d", "p2", 100, true},
		{"zzz", "", 0, false},
		{"none", "", 0, false},
	}
	for _, tt := range tests {
		b, ok := x.Lookup(id(tt.blob))
		if ok != tt.ok {
			t.Errorf("%s: found %v", tt.blob, ok)
			continue
		}
		if ok && (b.Pack != id(tt.pack) || b.Offset != tt.offset || b.Length != 1000 || b.Type != pack.Data) {
			t.Errorf("%s: %+v", tt.blob, b)
		}
		if x.Has(id(tt.blob)) != tt.ok {
			t.Errorf("%s: Has disagrees with Lookup", tt.blob)
		}
	}
	if x.Len() != 4 || x.Packs() != 2 {
		t.Errorf("Len %d, Packs %d", x.Len(), x.Packs())
	}
	if !x.HasPack(id("p2")) || x.HasPack(id("p3")) {
		t.Error("HasPack")
	}
	if r, ok := x.Pack(id("p2")); !ok || len(r.Entries) != 2 {
		t.Error("Pack")
	}
	if len(x.Records()) != 2 {
		t.Error("Records")
	}
}

func TestRemoveMovesDuplicates(t *testing.T) {
	x := New()
	x.Add(rec("p1", "a", "shared"))
	x.Add(rec("p2", "shared", "b"))
	x.Remove(map[pack.ID]bool{id("p1"): true})
	if x.Has(id("a")) {
		t.Error("a blob of a removed pack is still known")
	}
	b, ok := x.Lookup(id("shared"))
	if !ok || b.Pack != id("p2") || b.Offset != 0 {
		t.Errorf("shared blob: %+v %v", b, ok)
	}
	if x.Packs() != 1 || x.Len() != 2 {
		t.Errorf("Packs %d Len %d", x.Packs(), x.Len())
	}
}

func TestConcurrent(t *testing.T) {
	x := New()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			name := string(rune('a' + i))
			x.Add(rec("pack"+name, name))
			for j := 0; j < 100; j++ {
				x.Lookup(id(name))
				x.Records()
			}
		}(i)
	}
	wg.Wait()
	if x.Len() != 8 {
		t.Errorf("Len %d", x.Len())
	}
}
