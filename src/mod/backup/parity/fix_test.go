package parity

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

// rot changes one byte of a file without changing its size or date, like
// bit rot.
func (ts *testSet) rot(d int, name string, at int) {
	ts.t.Helper()
	info, err := ts.data[d].Stat(ts.ctx, name)
	if err != nil {
		ts.t.Fatal(err)
	}
	b, _ := ts.read(d, name)
	b[at] ^= 0x40
	if err := ts.data[d].Put(ts.ctx, name, bytes.NewReader(b), int64(len(b))); err != nil {
		ts.t.Fatal(err)
	}
	if err := ts.data[d].SetModTime(ts.ctx, name, info.ModTime); err != nil {
		ts.t.Fatal(err)
	}
}

func (ts *testSet) same(d int, name string, want []byte) {
	ts.t.Helper()
	got, err := ts.read(d, name)
	if err != nil {
		ts.t.Fatalf("%s on drive %d: %v", name, d, err)
	}
	if !bytes.Equal(got, want) {
		ts.t.Fatalf("%s on drive %d differs from the original", name, d)
	}
}

// filled makes a set with a few files on every data drive and syncs it.
func filled(t *testing.T, ndata, np int) (*testSet, *Set, map[[2]string][]byte) {
	ts, s := newTestSet(t, ndata, np)
	files := map[[2]string][]byte{}
	for d := range ndata {
		for i, n := range []int{5*testBlock + 7, testBlock, 13*testBlock + 4000, 300} {
			name := []string{"a.bin", "sub/b.bin", "sub/deep/c.bin", "d.txt"}[i]
			files[[2]string{string(rune('0' + d)), name}] = ts.put(d, name, n+d*111)
		}
	}
	ts.sync(s)
	return ts, s, files
}

func (ts *testSet) checkAll(files map[[2]string][]byte) {
	ts.t.Helper()
	for k, b := range files {
		ts.same(int(k[0][0]-'0'), k[1], b)
	}
}

func TestFixBringsBackDeletedFiles(t *testing.T) {
	ts, s, files := filled(t, 3, 1)
	mtime, _ := ts.data[1].Stat(ts.ctx, "sub/deep/c.bin")
	ts.data[1].Delete(ts.ctx, "sub/deep/c.bin")
	ts.data[2].Delete(ts.ctx, "d.txt")
	r, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Repaired) != 2 || len(r.Unrecoverable) != 0 {
		t.Fatalf("fix: %+v", r)
	}
	ts.checkAll(files)
	info, _ := ts.data[1].Stat(ts.ctx, "sub/deep/c.bin")
	if !info.ModTime.Equal(mtime.ModTime) {
		t.Errorf("date not restored: %v, want %v", info.ModTime, mtime.ModTime)
	}
	if st, _ := s.Status(ts.ctx); st.Added+st.Changed+st.Removed != 0 {
		t.Errorf("status after the fix: %+v", st)
	}
}

func TestScrubFindsBitRotAndFixRepairsIt(t *testing.T) {
	for _, np := range []int{1, 2} {
		ts, s, files := filled(t, 3, np)
		ts.rot(0, "a.bin", 2*testBlock+5)
		ts.rot(2, "sub/deep/c.bin", 9*testBlock)
		r, err := s.Scrub(ts.ctx, ScrubOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if len(r.Damage) != 2 || !r.RoundDone || r.Damage[0].File.Path != "a.bin" || r.Damage[0].Blocks != 1 {
			t.Fatalf("parity %d: scrub found %+v", np, r.Damage)
		}
		st, _ := s.Status(ts.ctx)
		if st.Bad != 2 {
			t.Errorf("status counts %d bad blocks, want 2", st.Bad)
		}
		fr, err := s.Fix(ts.ctx, FixOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if len(fr.Repaired) != 2 {
			t.Fatalf("fix: %+v", fr)
		}
		ts.checkAll(files)
		if st, _ := s.Status(ts.ctx); st.Bad != 0 {
			t.Errorf("bad blocks left after the fix: %d", st.Bad)
		}
		r, _ = s.Scrub(ts.ctx, ScrubOptions{})
		if len(r.Damage) != 0 {
			t.Errorf("second scrub found %+v", r.Damage)
		}
	}
}

func TestScrubRepairAndFullFix(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	ts.rot(1, "sub/b.bin", 10)
	r, err := s.Scrub(ts.ctx, ScrubOptions{Repair: true})
	if err != nil {
		t.Fatal(err)
	}
	if r.Fixed == nil || len(r.Fixed.Repaired) != 1 {
		t.Fatalf("scrub with repair: %+v", r)
	}
	ts.checkAll(files)

	// A full fix finds damage without a scrub first.
	ts.rot(0, "sub/deep/c.bin", 3)
	fr, err := s.Fix(ts.ctx, FixOptions{Full: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(fr.Repaired) != 1 || fr.Repaired[0].Path != "sub/deep/c.bin" {
		t.Fatalf("full fix: %+v", fr)
	}
	ts.checkAll(files)
}

func TestScrubInShares(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	segs := s.content.segments()
	var read int
	for i := 0; i < 10 && read < int(segs); i++ {
		r, err := s.Scrub(ts.ctx, ScrubOptions{Share: 0.25})
		if err != nil {
			t.Fatal(err)
		}
		read += r.Segments
		if r.RoundDone != (read >= int(segs)) {
			t.Fatalf("after %d of %d segments RoundDone is %v", read, segs, r.RoundDone)
		}
	}
	if st, _ := s.Status(ts.ctx); st.Scrubbed.IsZero() {
		t.Error("a full round of scrubs is not recorded")
	}
}

func TestRebuildDataDrive(t *testing.T) {
	ts, s, files := filled(t, 3, 1)
	lost := ts.data[1]
	ts.data[1] = memory.New(memory.Options{})
	s = ts.open(ts.data[0], ts.data[2], ts.parity[0])
	st, _ := s.Status(ts.ctx)
	if st.Drives[1].Present {
		t.Fatal("the missing drive shows as present")
	}
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 1, To: ts.data[1]})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Repaired) != 4 || len(r.Unrecoverable) != 0 {
		t.Fatalf("rebuild: %+v", r)
	}
	ts.checkAll(files)
	_ = lost
	// The set opens with the replacement, and nothing changed.
	s = ts.open()
	if r := ts.sync(s); !r.NothingToDo {
		t.Errorf("sync after the rebuild: %+v", r)
	}
	ts.checkParity(s)
}

func TestRebuildTwoDataDrivesWithTwoParity(t *testing.T) {
	ts, s, files := filled(t, 4, 2)
	ts.data[0] = memory.New(memory.Options{})
	ts.data[3] = memory.New(memory.Options{})
	s = ts.open(ts.data[1], ts.data[2], ts.parity[0], ts.parity[1])
	for _, i := range []int{0, 3} {
		r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: i, To: ts.data[i]})
		if err != nil {
			t.Fatal(err)
		}
		if len(r.Repaired) != 4 || len(r.Unrecoverable) != 0 {
			t.Fatalf("rebuild of drive %d: %+v", i, r)
		}
	}
	ts.checkAll(files)
}

func TestOneParityCannotRebuildTwoDrives(t *testing.T) {
	ts, s, _ := filled(t, 3, 1)
	ts.data[0] = memory.New(memory.Options{})
	ts.data[1] = memory.New(memory.Options{})
	s = ts.open(ts.data[2], ts.parity[0])
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 0, To: ts.data[0]})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Unrecoverable) == 0 {
		t.Fatalf("rebuilt two drives from one parity: %+v", r)
	}
	if _, err := ts.data[0].Stat(ts.ctx, "sub/deep/c.bin"); err == nil {
		t.Error("an unrecoverable file was written anyway")
	}
}

func TestRebuildParityDrive(t *testing.T) {
	for _, np := range []int{1, 2} {
		ts, s, _ := filled(t, 3, np)
		ts.parity[np-1] = memory.New(memory.Options{})
		var trees []backend.Tree
		for _, d := range ts.data {
			trees = append(trees, d)
		}
		for _, d := range ts.parity[:np-1] {
			trees = append(trees, d)
		}
		s = ts.open(trees...)
		if _, err := s.Sync(ts.ctx); !errors.Is(err, ErrMissingDrive) {
			t.Fatalf("sync without a parity drive: %v", err)
		}
		r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleParity, Index: np - 1, To: ts.parity[np-1]})
		if err != nil {
			t.Fatal(err)
		}
		if r.ParityLost != 0 || r.ParityRepaired != s.content.Positions {
			t.Fatalf("parity %d rebuild: %+v of %d stripes", np, r, s.content.Positions)
		}
		s = ts.open()
		ts.checkParity(s)
	}
}

func TestDamagedParityIsRepaired(t *testing.T) {
	ts, s, _ := filled(t, 2, 2)
	// Flip a byte inside the first parity block of segment 1 on parity 1.
	name := segmentName(1)
	rc, _ := ts.parity[1].Get(ts.ctx, name, 0, -1)
	var buf bytes.Buffer
	buf.ReadFrom(rc)
	rc.Close()
	b := buf.Bytes()
	b[100] ^= 1
	ts.parity[1].Put(ts.ctx, name, bytes.NewReader(b), int64(len(b)))
	r, err := s.Scrub(ts.ctx, ScrubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Damage) != 1 || !r.Damage[0].Parity || r.Damage[0].File.Drive != 1 {
		t.Fatalf("scrub: %+v", r.Damage)
	}
	fr, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if fr.ParityRepaired != 1 {
		t.Fatalf("fix: %+v", fr)
	}
	ts.checkParity(s)
}

func TestChangedFilesAreLeftAlone(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	edited := ts.put(0, "a.bin", 2*testBlock)
	r, err := s.Fix(ts.ctx, FixOptions{Paths: []string{"a.bin"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Changed) != 1 || len(r.Repaired) != 0 {
		t.Fatalf("fix of an edited file: %+v", r)
	}
	ts.same(0, "a.bin", edited)
	// The edit costs the protection of the other drive's blocks in the same
	// stripes, with one parity drive.
	ts.data[1].Delete(ts.ctx, "a.bin")
	r, _ = s.Fix(ts.ctx, FixOptions{})
	if len(r.Unrecoverable) != 1 || r.Unrecoverable[0].Path != "a.bin" {
		t.Fatalf("fix with a changed neighbour: %+v", r)
	}
}

func TestSyncStopsOnDamage(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ts.rot(1, "a.bin", 1)
	// A change on drive 0 makes the sync read drive 1's stripes again.
	ts.put(0, "a.bin", 5*testBlock+7)
	_, err := s.Sync(ts.ctx)
	var de *DamageError
	if !errors.As(err, &de) || de.File.Path != "a.bin" || de.File.Drive != 1 {
		t.Fatalf("sync over a damaged file: %v", err)
	}
	// Nothing was written yet, so the sync left no journal.
	s = ts.open()
	if n := s.content.dirty.total(); n != 0 {
		t.Errorf("%d stripes are dirty after a sync that wrote none", n)
	}
	// The edit on drive 0 took the block's only other half with it.
	r, err := s.Fix(ts.ctx, FixOptions{Full: true})
	if err != nil || len(r.Unrecoverable) != 1 || r.Unrecoverable[0].Path != "a.bin" {
		t.Fatalf("fix: %+v, %v", r, err)
	}
	// Until someone accepts the damage, no sync may hide it.
	if _, err := s.Sync(ts.ctx); !errors.Is(err, ErrDamaged) {
		t.Fatalf("second sync over a damaged file: %v", err)
	}
	sr, err := s.SyncWith(ts.ctx, SyncOptions{AcceptDamage: true})
	if err != nil || len(sr.Unstable) != 1 {
		t.Fatalf("accepting sync: %+v, %v", sr, err)
	}
	ts.sync(s)
	if s.content.dirty.total() != 0 {
		t.Error("stripes are still dirty after the damage was accepted")
	}
	ts.checkParity(s)
}

func TestDamageInDirtyStripesIsNotHidden(t *testing.T) {
	for _, accept := range []bool{false, true} {
		ts, s, _ := filled(t, 2, 1)
		// A crash in the middle of a sync leaves the whole journal.
		j := journal{Generation: s.content.Generation + 1, Started: ts.clock, Dirty: []Extent{{0, s.content.Positions}}}
		for _, tr := range ts.trees() {
			if err := putSmall(ts.ctx, tr, journalName, j); err != nil {
				t.Fatal(err)
			}
		}
		ts.rot(1, "sub/deep/c.bin", 3*testBlock)
		s = ts.open()
		var de *DamageError
		if _, err := s.Sync(ts.ctx); !errors.As(err, &de) || de.File.Path != "sub/deep/c.bin" {
			t.Fatalf("sync over damage in a dirty stripe: %v", err)
		}
		s = ts.open()
		r, err := s.Fix(ts.ctx, FixOptions{Full: true})
		if err != nil || len(r.Unrecoverable) != 1 {
			t.Fatalf("full fix: %+v, %v", r, err)
		}
		if !accept {
			// Put back from a backup, with another date: a change like any.
			ts.put(1, "sub/deep/c.bin", 13*testBlock)
		} else if _, err := s.SyncWith(ts.ctx, SyncOptions{AcceptDamage: true}); err != nil {
			t.Fatal(err)
		}
		ts.sync(s)
		if s.content.dirty.total() != 0 {
			t.Error("stripes are still dirty")
		}
		ts.checkParity(s)
	}
}

func TestStoppedSyncKeepsTheRestRepairable(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	// The new file goes to the end; drive 1's file there is damaged.
	end := s.content.end(0)
	files[[2]string{"0", "z.bin"}] = ts.put(0, "z.bin", 9*testBlock)
	var victim *File
	var at int64
	for _, f := range s.content.Files() {
		if f.Drive == 1 && len(f.Extents) == 1 && f.Extents[0].End() > end {
			victim, at = f, end-f.Extents[0].Start
		}
	}
	if victim == nil {
		t.Skip("no file of drive 1 past the end of drive 0")
	}
	ts.rot(1, victim.Path, int(max(at, 0))*testBlock+1)
	if _, err := s.Sync(ts.ctx); !errors.Is(err, ErrDamaged) {
		t.Fatalf("sync: %v", err)
	}
	s = ts.open()
	r, err := s.Fix(ts.ctx, FixOptions{Paths: []string{victim.Path}})
	if err != nil || len(r.Repaired) != 1 {
		t.Fatalf("fix after a stopped sync: %+v, %v", r, err)
	}
	ts.sync(s)
	ts.checkAll(files)
	ts.checkParity(s)
}

func TestKeepDeletedRepairsDamageOnly(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	ts.rot(0, "a.bin", 4)
	ts.data[1].Delete(ts.ctx, "d.txt")
	r, err := s.Scrub(ts.ctx, ScrubOptions{Repair: true})
	if err != nil || r.Fixed == nil || len(r.Fixed.Repaired) != 1 || r.Fixed.Repaired[0].Path != "a.bin" {
		t.Fatalf("scrub with repair: %+v, %v", r, err)
	}
	if _, err := ts.data[1].Stat(ts.ctx, "d.txt"); err == nil {
		t.Error("a scrub brought a deleted file back")
	}
	fr, err := s.Fix(ts.ctx, FixOptions{KeepDeleted: true, Paths: []string{"d.txt"}})
	if err != nil || len(fr.Repaired) != 1 {
		t.Fatalf("a file asked for by name: %+v, %v", fr, err)
	}
	ts.checkAll(files)
}

func TestInterruptedSyncRecovers(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	ft := faulty.NewTree(ts.parity[0])
	ft.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return strings.HasSuffix(n, ".seg") }, Nth: 2, CutAfter: 100})
	trees := []backend.Tree{ts.data[0], ts.data[1], ft}
	s = ts.open(trees...)
	files[[2]string{"0", "new.bin"}] = ts.put(0, "new.bin", 20*testBlock)
	ts.put(1, "a.bin", 3*testBlock)
	delete(files, [2]string{"1", "a.bin"})
	if _, err := s.Sync(ts.ctx); err == nil {
		t.Fatal("the sync did not fail")
	}
	s = ts.open()
	if s.content.dirty.total() == 0 {
		t.Fatal("the journal of the interrupted sync was not read")
	}
	ts.sync(s)
	ts.checkParity(s)
	if _, err := ts.parity[0].Stat(ts.ctx, journalName); err == nil {
		t.Error("the journal is still there after a sync")
	}
	// Everything is protected again.
	ts.data[0].Delete(ts.ctx, "new.bin")
	r, _ := s.Fix(ts.ctx, FixOptions{})
	if len(r.Repaired) != 1 {
		t.Fatalf("fix: %+v", r)
	}
	ts.checkAll(files)
}

func TestOpenPicksTheNewestContent(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	gen := s.content.Generation
	// Damage the copy on drive 0 and remove the one on the parity drive.
	ts.data[0].Put(ts.ctx, ContentName, strings.NewReader("garbage"), 7)
	ts.parity[0].Delete(ts.ctx, ContentName)
	s = ts.open()
	if s.content.Generation != gen {
		t.Fatalf("opened generation %d, want %d", s.content.Generation, gen)
	}
	st, _ := s.Status(ts.ctx)
	if !st.Drives[0].OldContent || !st.Drives[2].OldContent || st.Drives[1].OldContent {
		t.Errorf("old content flags: %+v", st.Drives)
	}
	ts.data[1].Delete(ts.ctx, ContentName)
	if _, err := Open(ts.ctx, ts.opts, ts.trees()...); !errors.Is(err, ErrNoContent) {
		t.Errorf("open with no content: %v", err)
	}
}

func TestOpenRefusesMixedSets(t *testing.T) {
	a, _ := newTestSet(t, 1, 1)
	b, _ := newTestSet(t, 1, 1)
	if _, err := Open(a.ctx, a.opts, a.data[0], b.parity[0]); !errors.Is(err, ErrOtherSet) {
		t.Errorf("open of two sets: %v", err)
	}
	if _, err := Open(a.ctx, a.opts, memory.New(memory.Options{})); !errors.Is(err, ErrNotParity) {
		t.Errorf("open of an empty folder: %v", err)
	}
	if _, err := Create(a.ctx, a.opts, []NewDrive{{Tree: a.data[0]}}, []NewDrive{{Tree: memory.New(memory.Options{})}}, CreateOptions{}); !errors.Is(err, ErrExists) {
		t.Errorf("create over a set: %v", err)
	}
}

func TestUnstableFileIsProtectedNextTime(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ft := &touchTree{Tree: ts.data[0], name: "grow.bin", ts: ts}
	ts.put(0, "grow.bin", 6*testBlock)
	s = ts.open(ft, ts.data[1], ts.parity[0])
	r := ts.sync(s)
	if len(r.Unstable) != 1 || r.Unstable[0].Path != "grow.bin" {
		t.Fatalf("unstable: %+v", r.Unstable)
	}
	if f := s.content.file(0, "grow.bin"); f == nil || f.Hash != "" || !s.content.dirty.has(f.Extents[0].Start) {
		t.Fatalf("an unstable file is recorded as protected: %+v", f)
	}
	ft.done = true
	r = ts.sync(s)
	if r.Changed != 1 || len(r.Unstable) != 0 || s.content.dirty.total() != 0 {
		t.Fatalf("second sync: %+v, dirty %v", r, s.content.dirty)
	}
	ts.checkParity(s)
}

// touchTree changes a file's date the first time a block of it is read,
// like a program still writing it.
type touchTree struct {
	backend.Tree
	name string
	ts   *testSet
	done bool
}

func (t *touchTree) Get(ctx context.Context, name string, off, n int64) (io.ReadCloser, error) {
	if name == t.name && !t.done {
		t.done = true
		t.Tree.SetModTime(ctx, name, t.ts.clock.Add(time.Hour))
	}
	return t.Tree.Get(ctx, name, off, n)
}

// staleParity rewrites parity block i of segment k on parity drive j with
// wrong data and a matching sum, as a sync that wrote the wrong stripe
// would.
func (ts *testSet) staleParity(s *Set, j int, k int64, i int) {
	ts.t.Helper()
	m, err := readSegMeta(ts.ctx, ts.parity[j], s.content, j, k)
	if err != nil {
		ts.t.Fatal(err)
	}
	rc, _ := ts.parity[j].Get(ts.ctx, segmentName(k), 0, -1)
	var buf bytes.Buffer
	buf.ReadFrom(rc)
	rc.Close()
	b := buf.Bytes()
	bs := m.blockSize
	blk := b[i*bs : (i+1)*bs]
	blk[7] ^= 0x10
	m.sums[i] = blockSum(blk)
	tab := b[m.tables():]
	copy(tab[i*sumSize:], m.sums[i][:])
	t := m.trailer()
	h := sha256.New()
	h.Write(tab[:len(tab)-trailerSize])
	h.Write(t)
	copy(tab[len(tab)-trailerSize:], h.Sum(t))
	if err := ts.parity[j].Put(ts.ctx, segmentName(k), bytes.NewReader(b), int64(len(b))); err != nil {
		ts.t.Fatal(err)
	}
}

func TestScrubFindsStaleParity(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ts.staleParity(s, 0, 2, 1)
	r, err := s.Scrub(ts.ctx, ScrubOptions{Repair: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Damage) != 1 || !r.Damage[0].Parity || r.Fixed == nil || r.Fixed.ParityRepaired != 1 {
		t.Fatalf("scrub of stale parity: %+v, fixed %+v", r.Damage, r.Fixed)
	}
	ts.checkParity(s)
}

func TestFixChecksTheWholeFile(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ts.data[1].Delete(ts.ctx, "d.txt")
	f := s.content.file(1, "d.txt")
	f.Hash = strings.Repeat("ab", 32)
	r, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Unrecoverable) != 1 || !strings.Contains(r.Unrecoverable[0].Reason, "hash") {
		t.Fatalf("fix with a wrong file hash: %+v", r)
	}
	if _, err := ts.data[1].Stat(ts.ctx, "d.txt"); err == nil {
		t.Error("a file that failed its hash was written")
	}
}

func TestRebuildParityDoesNotProtectDamage(t *testing.T) {
	ts, s, files := filled(t, 3, 1)
	ts.rot(2, "sub/deep/c.bin", 4*testBlock+9)
	ts.parity[0] = memory.New(memory.Options{})
	s = ts.open(ts.data[0], ts.data[1], ts.data[2])
	gen := s.content.Generation
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleParity, Index: 0, To: ts.parity[0]})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Unprotected) != 1 || r.Unprotected[0].Path != "sub/deep/c.bin" || r.Unprotected[0].Drive != 2 {
		t.Fatalf("rebuild over a damaged file: %+v", r)
	}
	s = ts.open()
	f := s.content.file(2, "sub/deep/c.bin")
	if s.content.Generation != gen+1 || f.Hash != "" || !s.content.dirty.has(f.Extents[0].Start) {
		t.Fatalf("the damaged file is still protected: generation %d, %+v", s.content.Generation, f)
	}
	// The next sync protects the file as it is now.
	r2 := ts.sync(s)
	if r2.Changed != 1 || s.content.dirty.total() != 0 {
		t.Fatalf("sync after the rebuild: %+v", r2)
	}
	ts.checkParity(s)
	delete(files, [2]string{"2", "sub/deep/c.bin"})
	ts.checkAll(files)
}

func TestRebuildParityWithTwoKeepsDataDamageForFix(t *testing.T) {
	ts, s, files := filled(t, 3, 2)
	ts.rot(1, "a.bin", 3*testBlock)
	ts.parity[1] = memory.New(memory.Options{})
	s = ts.open(ts.data[0], ts.data[1], ts.data[2], ts.parity[0])
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleParity, Index: 1, To: ts.parity[1]})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Unprotected) != 0 || r.ParityLost != 0 {
		t.Fatalf("rebuild with a second parity drive: %+v", r)
	}
	s = ts.open()
	if st, _ := s.Status(ts.ctx); st.Bad != 1 {
		t.Fatalf("the rebuild did not keep the damage it found: %d bad blocks", st.Bad)
	}
	fr, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(fr.Repaired) != 1 {
		t.Fatalf("fix: %+v", fr)
	}
	ts.checkAll(files)
	ts.checkParity(s)
}

func TestFixOfSomePathsKeepsOtherDamage(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	ts.rot(0, "a.bin", 5)
	ts.rot(1, "d.txt", 5)
	if _, err := s.Scrub(ts.ctx, ScrubOptions{}); err != nil {
		t.Fatal(err)
	}
	fr, err := s.Fix(ts.ctx, FixOptions{Paths: []string{"d.txt"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(fr.Repaired) != 1 || fr.Repaired[0].Path != "d.txt" {
		t.Fatalf("fix of one path: %+v", fr)
	}
	if st, _ := s.Status(ts.ctx); st.Bad != 1 {
		t.Fatalf("damage of the other file left the scrub state: %d bad blocks", st.Bad)
	}
	if _, err := s.Fix(ts.ctx, FixOptions{}); err != nil {
		t.Fatal(err)
	}
	ts.checkAll(files)
}
