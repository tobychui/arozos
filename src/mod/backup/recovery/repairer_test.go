package recovery

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func TestLanes(t *testing.T) {
	for _, tt := range []struct{ parity, percent, lanes int }{
		{2, 10, 20}, {2, 5, 40}, {2, 50, 4}, {4, 10, 40}, {4, 7, 57}, {4, 1, 251}, {1, 100, 1}, {2, 0, 20},
	} {
		if got := Lanes(tt.parity, tt.percent); got != tt.lanes {
			t.Errorf("Lanes(%d, %d) = %d, want %d", tt.parity, tt.percent, got, tt.lanes)
		}
	}
	for p, want := range map[int]bool{-1: false, 0: true, 4: false, 5: true, 10: true, 50: true, 51: false} {
		if ValidPercent(p) != want {
			t.Errorf("ValidPercent(%d) = %v", p, !want)
		}
	}
}

// An object in several slices, each in a record of its own, is repaired in
// one go; one slice that cannot be saved leaves the object as it was.
func TestRepairSlices(t *testing.T) {
	s := memory.New(memory.Options{})
	data := random(9, 250000)
	put(t, s, "big", data)
	segs := Slice("big", int64(len(data)), sha256.Sum256(data), 100000)
	if len(segs) != 3 || segs[2].Offset != 200000 || segs[2].Length != 50000 {
		t.Fatalf("slices %+v", segs)
	}
	cat := newCatalog()
	for _, seg := range segs {
		b, err := NewBuilder(Geometry{Block: 4096, Data: 10, Parity: 2, Stripes: 3})
		if err != nil {
			t.Fatal(err)
		}
		if err := b.Add(ctx, seg, 0, bytes.NewReader(data[seg.Offset:seg.Offset+seg.Length])); err != nil {
			t.Fatal(err)
		}
		info, err := b.Put(ctx, s, nil)
		if err != nil {
			t.Fatal(err)
		}
		cat.Add(info)
	}
	r := NewRepairer(s, cat, nil)
	flip(t, s, "big", 5, 99999, 100000, 170000, 249999)
	if err := r.Repair(ctx, segs); err != nil || !bytes.Equal(get(t, s, "big"), data) {
		t.Fatalf("repair: %v", err)
	}
	if err := r.Repair(ctx, segs); err != nil {
		t.Errorf("repair of a good object: %v", err)
	}
	s.Delete(ctx, "big")
	if err := r.Repair(ctx, segs); !errors.Is(err, ErrBeyondRepair) {
		t.Errorf("repair of a whole large object = %v", err)
	}
	cat.Remove(cat.Find(segs[1].Key())[0])
	if err := r.Repair(ctx, segs); !errors.Is(err, ErrNotCovered) {
		t.Errorf("with a slice not covered: %v", err)
	}
	if _, err := s.Stat(ctx, "big"); err == nil {
		t.Error("a repair that failed wrote the object")
	}
}

func TestRoom(t *testing.T) {
	s := memory.New(memory.Options{})
	info, _ := group(t, s, Geometry{Block: 4096, Data: 2, Parity: 1, Stripes: 4}, 3*4096, 4*4096)
	for _, tt := range []struct {
		blocks, max int
		stack, want bool
	}{{1, 4, false, true}, {2, 4, false, false}, {2, 8, false, false}, {2, 8, true, true}, {6, 8, true, false}} {
		if got := info.Room(int64(tt.blocks*4096), tt.max, tt.stack); got != tt.want {
			t.Errorf("%+v: %v", tt, got)
		}
	}
}

func TestFixManifest(t *testing.T) {
	s := memory.New(memory.Options{})
	if ok, err := FixManifest(ctx, s); ok || err != nil {
		t.Errorf("an empty location: %v %v", ok, err)
	}
	m, err := backup.NewManifest(backup.KindMirror, "test")
	if err != nil {
		t.Fatal(err)
	}
	if err := backup.WriteManifest(ctx, s, m); err != nil {
		t.Fatal(err)
	}
	if err := SaveCopy(ctx, s, backup.ManifestName, ValidManifest); err != nil {
		t.Fatal(err)
	}
	if ok, err := FixManifest(ctx, s); ok || err != nil {
		t.Errorf("a good manifest: %v %v", ok, err)
	}
	put(t, s, backup.ManifestName, []byte("{damaged"))
	if ok, err := FixManifest(ctx, s); !ok || err != nil {
		t.Errorf("a damaged manifest: %v %v", ok, err)
	}
	s.Delete(ctx, backup.ManifestName)
	if ok, err := FixManifest(ctx, s); !ok || err != nil {
		t.Errorf("a missing manifest: %v %v", ok, err)
	}
	if got, err := backup.ReadManifest(ctx, s); err != nil || got.ID != m.ID {
		t.Errorf("after the fix: %v", err)
	}
}
