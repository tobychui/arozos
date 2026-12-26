package parity

import (
	"errors"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func TestIdentify(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	for i, tr := range ts.trees() {
		m, err := Identify(ts.ctx, tr)
		if err != nil {
			t.Fatal(err)
		}
		role, index := RoleData, i
		if i == 2 {
			role, index = RoleParity, 0
		}
		if m.Set != s.ID() || m.Role != role || m.Index != index || m.Label != "Test set" || m.ID == "" || m.Unfinished {
			t.Errorf("drive %d: %+v", i, m)
		}
	}
	if _, err := Identify(ts.ctx, memory.New(memory.Options{})); !errors.Is(err, backup.ErrNotABackup) {
		t.Errorf("an empty drive: %v", err)
	}
	other := memory.New(memory.Options{})
	m, _ := backup.NewManifest(backup.KindMirror, "test")
	if err := backup.WriteManifest(ts.ctx, other, m); err != nil {
		t.Fatal(err)
	}
	if _, err := Identify(ts.ctx, other); !errors.Is(err, ErrNotParity) {
		t.Errorf("a mirror: %v", err)
	}
}

func TestChangesNamesTheFiles(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ts.put(0, "new/z.bin", 100)
	ts.put(0, "new/a.bin", 200)
	ts.put(1, "a.bin", 77)
	ts.data[1].Delete(ts.ctx, "d.txt")
	ch, err := s.Changes(ts.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(ch.Added) != 2 || ch.Added[0].Path != "new/a.bin" || ch.Added[0].Size != 200 || ch.Added[1].Path != "new/z.bin" {
		t.Errorf("added: %+v", ch.Added)
	}
	if len(ch.Changed) != 1 || ch.Changed[0].Drive != 1 || ch.Changed[0].Size != 77 {
		t.Errorf("changed: %+v", ch.Changed)
	}
	if len(ch.Removed) != 1 || ch.Removed[0].Path != "d.txt" || ch.Removed[0].Size != 411 || ch.Removed[0].Lost {
		t.Errorf("removed: %+v", ch.Removed)
	}
	st, err := s.Status(ts.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.Added != 2 || st.Changed != 1 || st.Removed != 1 || st.ChangedBytes != 377 {
		t.Errorf("status: %+v", st)
	}
	if d := st.Drives[0]; d.Added != 2 || d.Changed != 0 || d.Removed != 0 || d.ChangedBytes != 300 {
		t.Errorf("drive 0: %+v", d)
	}
	if d := st.Drives[1]; d.Added != 0 || d.Changed != 1 || d.Removed != 1 {
		t.Errorf("drive 1: %+v", d)
	}
}

func TestNextParityBytes(t *testing.T) {
	ts, s := newTestSet(t, 2, 1)
	ts.put(0, "a.bin", 10*testBlock)
	ts.put(1, "b.bin", 3*testBlock)
	st, err := s.Status(ts.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.ParityBytes != 0 || st.NextParityBytes < 10*testBlock {
		t.Fatalf("before the first sync: %d now, %d next", st.ParityBytes, st.NextParityBytes)
	}
	want := st.NextParityBytes
	ts.sync(s)
	if st, _ = s.Status(ts.ctx); st.ParityBytes != want || st.NextParityBytes != want {
		t.Errorf("after the sync: %d now, %d next, want %d", st.ParityBytes, st.NextParityBytes, want)
	}
	// A drive that is away keeps its share.
	away := ts.open(ts.data[1], ts.parity[0])
	if st, _ = away.Status(ts.ctx); st.NextParityBytes != want {
		t.Errorf("with drive 0 away: %d next, want %d", st.NextParityBytes, want)
	}
}

func TestDissolve(t *testing.T) {
	ts, s, files := filled(t, 2, 2)
	id := s.ID()
	other, _, _ := filled(t, 1, 1)
	// Something else the user keeps next to the set's data stays.
	ts.write(0, backup.MetaDir+"/tools/arozbackup", []byte("tool"))
	trees := append(ts.trees(), other.trees()...)
	if err := Dissolve(ts.ctx, ts.opts, id, trees...); err != nil {
		t.Fatal(err)
	}
	for i, tr := range ts.trees() {
		var left []string
		tr.List(ts.ctx, "", func(i backend.Info) error {
			if strings.HasPrefix(i.Name, backup.MetaDir) {
				left = append(left, i.Name)
			}
			return nil
		})
		if i == 0 {
			if len(left) != 1 || !strings.HasSuffix(left[0], "tools/arozbackup") {
				t.Errorf("drive 0 keeps %v", left)
			}
		} else if len(left) != 0 {
			t.Errorf("drive %d keeps %v", i, left)
		}
		if _, err := Identify(ts.ctx, tr); !errors.Is(err, backup.ErrNotABackup) {
			t.Errorf("drive %d: %v", i, err)
		}
	}
	ts.checkAll(files)
	if _, err := Open(other.ctx, other.opts, other.trees()...); err != nil {
		t.Errorf("another set was touched: %v", err)
	}
	if err := Dissolve(ts.ctx, ts.opts, id, trees...); err != nil {
		t.Errorf("a second time: %v", err)
	}
	// The drives can be used for a new set.
	if _, err := Create(ts.ctx, ts.opts, []NewDrive{{Tree: ts.data[0]}, {Tree: ts.data[1]}}, []NewDrive{{Tree: ts.parity[0]}}, CreateOptions{}); err != nil {
		t.Errorf("a new set on the same drives: %v", err)
	}
}

func TestDissolveDamagedManifest(t *testing.T) {
	ts, s, _ := filled(t, 1, 1)
	ts.parity[0].Put(ts.ctx, backup.ManifestName, strings.NewReader("{"), 1)
	if err := Dissolve(ts.ctx, ts.opts, s.ID(), ts.trees()...); err != nil {
		t.Fatal(err)
	}
	if _, err := ts.parity[0].Stat(ts.ctx, ContentName); err == nil {
		t.Error("a drive with a damaged manifest keeps its parity")
	}
}

func TestFailedCreateLeavesNothing(t *testing.T) {
	ts, _ := newTestSet(t, 1, 1)
	a, b := memory.New(memory.Options{}), memory.New(memory.Options{})
	fb := faulty.NewTree(b)
	fb.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return strings.Contains(n, ContentName) }})
	if _, err := Create(ts.ctx, ts.opts, []NewDrive{{Tree: a}}, []NewDrive{{Tree: fb}}, CreateOptions{BlockSize: testBlock}); err == nil {
		t.Fatal("the create did not fail")
	}
	for i, tr := range []*memory.Tree{a, b} {
		if _, err := Identify(ts.ctx, tr); !errors.Is(err, backup.ErrNotABackup) {
			t.Errorf("drive %d after a failed create: %v", i, err)
		}
	}
	if _, err := Create(ts.ctx, ts.opts, []NewDrive{{Tree: a}}, []NewDrive{{Tree: b}}, CreateOptions{BlockSize: testBlock}); err != nil {
		t.Errorf("creating again: %v", err)
	}
}

func TestInterruptedRebuildIsNotTakenForDeletedFiles(t *testing.T) {
	ts, _, files := filled(t, 2, 1)
	ts.data[1] = memory.New(memory.Options{})
	ft := faulty.NewTree(ts.data[1])
	// The drive fails for good at the third file.
	ft.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return strings.HasSuffix(n, "c.bin") || n == writeTestName }})
	s := ts.open(ts.data[0], ts.parity[0])
	if _, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 1, To: ft}); err == nil {
		t.Fatal("the rebuild did not fail")
	}
	m, err := Identify(ts.ctx, ts.data[1])
	if err != nil || !m.Unfinished {
		t.Fatalf("the half rebuilt drive: %+v, %v", m, err)
	}
	s = ts.open()
	st, _ := s.Status(ts.ctx)
	if !st.Drives[1].Unfinished || st.Drives[0].Unfinished {
		t.Errorf("status: %+v", st.Drives)
	}
	if _, err := s.Sync(ts.ctx); !errors.Is(err, ErrUnfinished) {
		t.Fatalf("a sync would forget the files still to come: %v", err)
	}
	if _, err := s.Scrub(ts.ctx, ScrubOptions{}); !errors.Is(err, ErrUnfinished) {
		t.Errorf("scrub: %v", err)
	}
	// Running it again finishes it.
	s = ts.open(ts.data[0], ts.parity[0])
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 1, To: ts.data[1]})
	if err != nil || len(r.Unrecoverable) != 0 {
		t.Fatalf("second rebuild: %+v, %v", r, err)
	}
	ts.checkAll(files)
	s = ts.open()
	if r := ts.sync(s); !r.NothingToDo {
		t.Errorf("sync after the rebuild: %+v", r)
	}
}

func TestSyncCheckStopsBeforeAnythingChanges(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	ts.put(0, "new.bin", 30*testBlock)
	ts.data[1].Delete(ts.ctx, "a.bin")
	stop := errors.New("stop")
	var plan *SyncPlan
	_, err := s.SyncWith(ts.ctx, SyncOptions{Check: func(p *SyncPlan) error { plan = p; return stop }})
	if !errors.Is(err, stop) {
		t.Fatalf("sync: %v", err)
	}
	if plan.Files != 8 || len(plan.Changes.Added) != 1 || len(plan.Changes.Removed) != 1 || plan.NextParityBytes <= plan.ParityBytes {
		t.Errorf("plan: %+v, changes %+v", plan, plan.Changes)
	}
	// The deleted file can still be brought back.
	s = ts.open()
	if s.content.dirty.total() != 0 {
		t.Error("the stopped sync left dirty stripes")
	}
	if r, err := s.Fix(ts.ctx, FixOptions{Paths: []string{"a.bin"}}); err != nil || len(r.Repaired) != 1 {
		t.Fatalf("fix: %+v, %v", r, err)
	}
	ts.checkAll(files)
	if _, err := s.SyncWith(ts.ctx, SyncOptions{Check: func(*SyncPlan) error { return nil }}); err != nil {
		t.Fatal(err)
	}
	ts.checkParity(s)
}

func TestSyncWithOtherExcludes(t *testing.T) {
	ts, s, _ := filled(t, 2, 1)
	ex := []string{"sub/"}
	removed := -1
	r, err := s.SyncWith(ts.ctx, SyncOptions{Exclude: &ex, Check: func(p *SyncPlan) error {
		removed = len(p.Changes.Removed)
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r.Removed != 4 || removed != 0 {
		t.Errorf("%d files left the set and %d count as deleted, want 4 and 0", r.Removed, removed)
	}
	s = ts.open()
	if len(s.content.Exclude) != 1 || s.content.Exclude[0] != "sub/" {
		t.Errorf("excludes after the sync: %v", s.content.Exclude)
	}
	ts.checkParity(s)
	if st, _ := s.Status(ts.ctx); st.Added+st.Changed+st.Removed != 0 {
		t.Errorf("status: %+v", st)
	}
	// The same list again is nothing to do; an empty one takes them back.
	if r, _ := s.SyncWith(ts.ctx, SyncOptions{Exclude: &ex}); !r.NothingToDo {
		t.Errorf("unchanged excludes: %+v", r)
	}
	ex = nil
	if r, _ := s.SyncWith(ts.ctx, SyncOptions{Exclude: &ex}); r.Added != 4 {
		t.Errorf("excludes removed: %+v", r)
	}
	bad := []string{"!x"}
	if _, err := s.SyncWith(ts.ctx, SyncOptions{Exclude: &bad}); err == nil {
		t.Error("a bad pattern was accepted")
	}
	if st, _ := s.Status(ts.ctx); st.Added+st.Changed+st.Removed != 0 {
		t.Errorf("status after a bad pattern: %+v", st)
	}
}

func TestRebuildKeepsFilesAlreadyThere(t *testing.T) {
	ts, s, files := filled(t, 2, 1)
	saved := ts.data[1]
	info, _ := saved.Stat(ts.ctx, "a.bin")
	ts.data[1] = memory.New(memory.Options{})
	// One file was saved from the failed drive, one is something else.
	ts.write(1, "a.bin", files[[2]string{"1", "a.bin"}])
	ts.data[1].SetModTime(ts.ctx, "a.bin", info.ModTime)
	ts.write(1, "d.txt", []byte("my own notes"))
	s = ts.open(ts.data[0], ts.parity[0])
	if _, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 1, To: ts.data[1]}); !errors.Is(err, ErrInTheWay) {
		t.Fatalf("rebuild over another file: %v", err)
	}
	ts.same(1, "d.txt", []byte("my own notes"))
	if _, err := Identify(ts.ctx, ts.data[1]); !errors.Is(err, backup.ErrNotABackup) {
		t.Errorf("the refused rebuild left a manifest: %v", err)
	}
	ts.data[1].Delete(ts.ctx, "d.txt")
	s = ts.open(ts.data[0], ts.parity[0])
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 1, To: ts.data[1]})
	if err != nil || len(r.Repaired) != 3 || r.Checked != 1 {
		t.Fatalf("rebuild: %+v, %v", r, err)
	}
	ts.checkAll(files)
}
