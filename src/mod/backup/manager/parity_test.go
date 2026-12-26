package manager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/parity"
)

// The test host also hands out whole drives: the folders of its root.

func (h *testHost) ParityDrives() []ParityDrive {
	entries, _ := os.ReadDir(h.root)
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []ParityDrive
	for _, e := range entries {
		id := e.Name()
		if h.unplugged[id] {
			continue
		}
		d := ParityDrive{ID: id, Name: "Drive " + id, Layout: "public"}
		if s, ok := h.space[id]; ok {
			d.Free, d.Total = s[0], s[1]
		}
		if h.sameDisk[id] != "" {
			d.Disks = []string{h.sameDisk[id]}
		}
		if h.layouts[id] != "" {
			d.Layout = h.layouts[id]
		}
		out = append(out, d)
	}
	return out
}

func (h *testHost) WholeDrive(id string) (Location, error) {
	h.mu.Lock()
	gone := h.unplugged[id]
	h.mu.Unlock()
	if _, err := os.Stat(h.path(id, "")); err != nil || gone {
		return Location{Drive: "Drive " + id}, fmt.Errorf("drive %s: %w", id, ErrUnavailable)
	}
	return Location{
		Folder: adapter.Folder{VPath: id + ":/", Local: h.path(id, "")},
		Access: hostAccess{h},
		Drive:  "Drive " + id,
	}, nil
}

func (h *testHost) DriveHealth(id string) (DiskHealth, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.disks[id]
	if !ok {
		return DiskHealth{}, ErrNoDiskHealth
	}
	return d, nil
}

func (h *testHost) NotifyAdmins(n Notice) { h.Notify("admins", n) }

// mkdrives makes empty drives.
func (h *testHost) mkdrives(t *testing.T, ids ...string) {
	t.Helper()
	for _, id := range ids {
		if err := os.MkdirAll(h.path(id, ""), 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

// newSet makes drives d1, d2 and p1 with files and a set of them.
func (e *env) newSet(schedule Schedule) ParityView {
	e.t.Helper()
	e.host.mkdrives(e.t, "d1", "d2", "p1")
	for i := range 20 {
		e.host.writeFiles(e.t, "d1:/Photos", map[string]string{fmt.Sprintf("%02d.jpg", i): strings.Repeat(fmt.Sprint(i), 3000)})
	}
	e.host.writeFiles(e.t, "d2:/Films", map[string]string{"one.mkv": strings.Repeat("film", 100000), "notes.txt": "seen"})
	v, err := e.m.AddParity(context.Background(), ParitySet{Name: "Media", Schedule: schedule, ScrubDays: 30, Exclude: ParityExclude}, []string{"d1", "d2"}, []string{"p1"}, false)
	if err != nil {
		e.t.Fatalf("AddParity: %v", err)
	}
	return v
}

func (e *env) set(id string) ParityView {
	e.t.Helper()
	v, ok := e.m.ParitySet(context.Background(), id)
	if !ok {
		e.t.Fatalf("set %s is gone", id)
	}
	return v
}

func (e *env) setIdle(id string) {
	e.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		e.m.mu.Lock()
		busy := e.m.tasks[id] != nil || e.m.counting[id] != nil
		e.m.mu.Unlock()
		if !busy {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	e.t.Fatalf("set %s did not finish", id)
}

// run waits for a task of a set that start queued and returns its record.
func (e *env) run(id string, start func() error) RunRecord {
	e.t.Helper()
	if err := start(); err != nil {
		e.t.Fatal(err)
	}
	e.setIdle(id)
	return e.lastRun(id)
}

func (e *env) syncSet(id string) RunRecord {
	e.t.Helper()
	return e.run(id, func() error { return e.m.SyncParity(id, false, false) })
}

// rotFile flips a byte of a file and keeps its size and date.
func (h *testHost) rotFile(t *testing.T, vpath string) {
	t.Helper()
	drive, rest, _ := strings.Cut(vpath, ":/")
	p := h.path(drive, rest)
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	b[len(b)/2] ^= 0x20
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
}

func TestParitySyncCountsAndBringsBack(t *testing.T) {
	e := newEnv(t)
	v := e.newSet(Schedule{Type: ScheduleManual})
	if v.Health.Code != "neverSynced" || len(v.Drives) != 3 || v.Drives[2].Role != parity.RoleParity || v.Drives[0].State != DriveOK {
		t.Fatalf("new set: %+v", v)
	}
	r := e.syncSet(v.ID)
	if r.Status != "ok" || r.Kind != KindParity || r.Owner != "" || r.Parity.Files != 22 || r.Parity.Added != 22 {
		t.Fatalf("first sync: %+v %+v", r, r.Parity)
	}
	v = e.set(v.ID)
	if v.Health.Code != "synced" || v.State.Counts == nil || v.State.Counts.Files != 22 || v.State.Counts.Added != 0 {
		t.Fatalf("after the sync: %+v %+v", v.Health, v.State.Counts)
	}
	// New and deleted files are counted and named.
	e.host.writeFiles(t, "d1:/Photos", map[string]string{"new.jpg": "12345"})
	os.Remove(e.host.path("d2", "Films/notes.txt"))
	if err := e.m.CountParity(v.ID, true); err != nil {
		t.Fatal(err)
	}
	e.setIdle(v.ID)
	c := e.set(v.ID).State.Counts
	if c.Added != 1 || c.Removed != 1 || c.ChangedBytes != 5 || c.Drives["data1"].Removed != 1 {
		t.Fatalf("counts: %+v", c)
	}
	ch, err := e.m.ParityChanges(context.Background(), v.ID)
	if err != nil || ch.AddedTotal != 1 || ch.Removed[0].Path != "Films/notes.txt" || ch.Removed[0].Drive != 1 || ch.Changed == nil {
		t.Fatalf("changes: %+v, %v", ch, err)
	}
	r = e.run(v.ID, func() error { return e.m.FixParity(v.ID, []parity.FileRef{ch.Removed[0].FileRef}) })
	if r.Status != "ok" || r.Parity.RepairedTotal != 1 || r.Parity.Repaired[0] != (ParityFile{"Drive d2", "Films/notes.txt"}) {
		t.Fatalf("bring back: %+v %+v", r, r.Parity)
	}
	if s, _ := e.host.read(t, "d2:/Films/notes.txt"); s != "seen" {
		t.Errorf("the file came back as %q", s)
	}
	if c := e.set(v.ID).State.Counts; c.Removed != 0 || c.Added != 1 {
		t.Errorf("counts after: %+v", c)
	}
}

func TestParitySyncStopsOnMassDeletion(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	for i := range 15 {
		os.Remove(e.host.path("d1", fmt.Sprintf("Photos/%02d.jpg", i)))
	}
	r := e.syncSet(id)
	if r.Status != "stopped" || !r.Guard.Has(guard.RuleMassDelete) {
		t.Fatalf("sync after a mass deletion: %+v", r)
	}
	v := e.set(id)
	if v.Health.Code != "syncStopped" || v.State.Guard == nil || len(v.State.Guard.Findings[0].Samples) != 15 || v.State.Counts.Removed != 15 {
		t.Fatalf("view: %+v %+v", v.Health, v.State)
	}
	if !slices.Contains(e.host.noticeTitles(), "Parity sync stopped by a safety check") {
		t.Errorf("notices: %v", e.host.noticeTitles())
	}
	// They can all still come back; or the sync goes on when told to.
	ch, _ := e.m.ParityChanges(context.Background(), id)
	r = e.run(id, func() error { return e.m.FixParity(id, []parity.FileRef{ch.Removed[0].FileRef, ch.Removed[1].FileRef}) })
	if r.Parity.RepairedTotal != 2 {
		t.Fatalf("bring back: %+v", r.Parity)
	}
	r = e.run(id, func() error { return e.m.SyncParity(id, true, false) })
	if r.Status != "ok" || r.Parity.Removed != 13 {
		t.Fatalf("sync anyway: %+v %+v", r, r.Parity)
	}
	if v := e.set(id); v.Health.Code != "synced" || v.State.Guard != nil {
		t.Errorf("after it: %+v", v.Health)
	}
}

func TestParitySyncRepairsDamageByItself(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	want, _ := e.host.read(t, "d2:/Films/one.mkv")
	e.host.rotFile(t, "d2:/Films/one.mkv")
	// A change in the same stripes makes the sync read the damaged file.
	os.Remove(e.host.path("d1", "Photos/00.jpg"))
	os.Remove(e.host.path("d1", "Photos/01.jpg"))
	r := e.syncSet(id)
	// One parity drive cannot solve a stripe that lost two files.
	if r.Status != StatusDamaged || r.Parity.LostTotal != 1 || r.Parity.Lost[0].Path != "Films/one.mkv" {
		t.Fatalf("sync: %+v %+v", r, r.Parity)
	}
	v := e.set(id)
	if v.Health.Code != "parityDamaged" || len(v.State.DamagedFiles) != 1 {
		t.Fatalf("view: %+v", v.Health)
	}
	// Bringing the deleted files back makes the repair possible.
	ch, _ := e.m.ParityChanges(context.Background(), id)
	if len(ch.Removed) != 2 {
		t.Fatalf("changes: %+v", ch)
	}
	e.host.writeFiles(t, "d1:/Photos", map[string]string{"zz.jpg": "new"})
	r = e.run(id, func() error { return e.m.SyncParity(id, false, true) })
	if r.Status != "ok" {
		t.Fatalf("accepting the damage: %+v %+v", r, r.Parity)
	}
	if v := e.set(id); v.Health.Code != "synced" || v.State.Damage != nil {
		t.Errorf("after accepting: %+v %+v", v.Health, v.State.Damage)
	}

	// With the other blocks in place it repairs itself.
	e.host.writeFiles(t, "d2:/Films", map[string]string{"one.mkv": want})
	old := time.Now().Add(-3 * time.Hour)
	if err := os.Chtimes(e.host.path("d2", "Films/one.mkv"), old, old); err != nil {
		t.Fatal(err)
	}
	if r := e.syncSet(id); r.Status != "ok" || r.Parity.Changed != 1 {
		t.Fatalf("sync with the good copy: %+v %+v", r, r.Parity)
	}
	e.host.writeFiles(t, "d2:/Films", map[string]string{"two.txt": "two"})
	e.host.rotFile(t, "d1:/Photos/05.jpg")
	r = e.run(id, func() error { return e.m.ScrubParity(id) })
	if r.Status != StatusVerified || r.Parity.Found != 1 || r.Parity.RepairedTotal != 1 || !r.Parity.RoundDone {
		t.Fatalf("check: %+v %+v", r, r.Parity)
	}
	if s, _ := e.host.read(t, "d1:/Photos/05.jpg"); s != strings.Repeat("5", 3000) {
		t.Error("the check did not repair the file")
	}
	if !slices.Contains(e.host.noticeTitles(), "A parity check repaired damage") {
		t.Errorf("notices: %v", e.host.noticeTitles())
	}
}

func TestParityCheckLeavesDeletedFilesDeleted(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	os.Remove(e.host.path("d2", "Films/notes.txt"))
	e.host.rotFile(t, "d1:/Photos/19.jpg")
	for _, start := range []func() error{
		func() error { return e.m.ScrubParity(id) },
		func() error { return e.m.FixParity(id, nil) },
	} {
		if r := e.run(id, start); r.Status != StatusVerified {
			t.Fatalf("%+v %+v", r, r.Parity)
		}
		if _, there := e.host.read(t, "d2:/Films/notes.txt"); there {
			t.Fatal("a deleted file came back by itself")
		}
	}
}

func TestParityScheduleWaitsForDrives(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleDaily, At: "03:00"}).ID
	e.m.CheckSchedules()
	if e.set(id).Task != nil {
		t.Fatal("a sync started before it was due")
	}
	e.clk.add(24 * time.Hour)
	e.host.set(e.host.unplugged, "d2", true)
	e.m.CheckSchedules()
	e.m.CheckSchedules()
	v := e.set(id)
	if !v.Waiting || v.Task != nil || v.Health.Code != "driveMissing" || v.Drives[1].State != DriveMissing {
		t.Fatalf("with a drive away: %+v", v)
	}
	if n := e.host.noticeTitles(); len(n) != 1 || n[0] != "A parity set is missing a drive" {
		t.Errorf("notices: %v", n)
	}
	e.host.set(e.host.unplugged, "d2", false)
	e.m.CheckSchedules()
	e.setIdle(id)
	if r := e.lastRun(id); r.Status != "ok" || r.Trigger != TriggerSchedule {
		t.Fatalf("after it is back: %+v", r)
	}
	// A day later the check reads its slice, before the next sync is due.
	e.clk.add(24 * time.Hour)
	if err := e.m.UpdateParity(ParitySet{ID: id, Name: "Media", Schedule: Schedule{Type: ScheduleManual}, ScrubDays: 7, Exclude: ParityExclude}); err != nil {
		t.Fatal(err)
	}
	e.m.CheckSchedules()
	e.setIdle(id)
	if r := e.lastRun(id); r.Task != TaskScrub || r.Status != StatusVerified || r.Parity.Read == 0 {
		t.Fatalf("check: %+v", r)
	}
	// Paused sets do nothing.
	if err := e.m.SetParityPaused(id, true); err != nil {
		t.Fatal(err)
	}
	e.clk.add(48 * time.Hour)
	e.m.CheckSchedules()
	if runs, _ := e.m.Runs(id, nil, 0); len(runs) != 2 {
		t.Errorf("%d runs, want 2", len(runs))
	}
}

func TestParityRebuild(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	film, _ := e.host.read(t, "d2:/Films/one.mkv")

	if err := e.m.RebuildParity(ctx, id, parity.RoleData, 1, "d2", false); err == nil {
		t.Fatal("a working drive was rebuilt onto itself")
	}
	if err := e.m.RebuildParity(ctx, id, parity.RoleData, 1, "p1", false); err == nil {
		t.Fatal("a rebuild onto another drive of the set was accepted")
	}

	// The disk was swapped for an empty one under the same id.
	if err := os.RemoveAll(e.host.path("d2", "")); err != nil {
		t.Fatal(err)
	}
	e.host.mkdrives(t, "d2")
	e.clk.add(time.Minute)
	if v := e.set(id); v.Drives[1].State != DriveNew || v.Health.Code != "driveMissing" {
		t.Fatalf("an emptied drive: %+v", v.Drives[1])
	}
	if r := e.syncSet(id); r.Status != "failed" || !strings.Contains(r.Error, "Drive d2 no longer holds its part") {
		t.Fatalf("sync without it: %+v", r)
	}
	r := e.run(id, func() error { return e.m.RebuildParity(ctx, id, parity.RoleData, 1, "d2", false) })
	if r.Status != "ok" || r.Parity.RepairedTotal != 2 || r.Parity.Onto != "Drive d2" {
		t.Fatalf("rebuild: %+v %+v", r, r.Parity)
	}
	if s, _ := e.host.read(t, "d2:/Films/one.mkv"); s != film {
		t.Error("the film did not come back as it was")
	}

	// Onto another drive, with another layout.
	e.host.mkdrives(t, "d3")
	e.host.mu.Lock()
	e.host.layouts["d3"] = "user"
	e.host.mu.Unlock()
	e.host.set(e.host.unplugged, "d1", true)
	e.clk.add(time.Minute)
	var ce *ConfirmError
	if err := e.m.RebuildParity(ctx, id, parity.RoleData, 0, "d3", false); !errors.As(err, &ce) || ce.Warnings[0].Code != "layout" {
		t.Fatalf("other layout: %v", err)
	}
	r = e.run(id, func() error { return e.m.RebuildParity(ctx, id, parity.RoleData, 0, "d3", true) })
	if r.Status != "ok" || r.Parity.RepairedTotal != 20 {
		t.Fatalf("rebuild on d3: %+v %+v", r, r.Parity)
	}
	v := e.set(id)
	if v.Members[0].Drive != "d3" || v.Drives[0].State != DriveOK || v.Health.Level != "ok" {
		t.Fatalf("after the rebuild: %+v", v)
	}
	if r := e.syncSet(id); r.Status != "ok" {
		t.Errorf("sync after the rebuild: %+v", r)
	}

	// And the parity drive.
	e.host.mkdrives(t, "p2")
	e.host.set(e.host.unplugged, "p1", true)
	e.clk.add(time.Minute)
	r = e.run(id, func() error { return e.m.RebuildParity(ctx, id, parity.RoleParity, 0, "p2", false) })
	if r.Status != "ok" || r.Parity.ParityRepaired == 0 {
		t.Fatalf("parity rebuild: %+v %+v", r, r.Parity)
	}
	if r := e.run(id, func() error { return e.m.ScrubParity(id) }); r.Status != StatusVerified || r.Parity.Found != 0 {
		t.Errorf("check after it: %+v %+v", r, r.Parity)
	}
}

func TestParityRebuildRefusesSmallDrives(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	e.host.mkdrives(t, "d9")
	e.host.mu.Lock()
	e.host.space["d9"] = [2]int64{1000, 2000}
	e.host.mu.Unlock()
	err := e.m.RebuildParity(context.Background(), id, parity.RoleData, 1, "d9", false)
	if err == nil || !strings.Contains(err.Error(), "too small") {
		t.Fatalf("rebuild on a small drive: %v", err)
	}
}

func TestParityDoubts(t *testing.T) {
	known := map[string]ParityDrive{
		// folders of one volume, disks unknown
		"f1": {ID: "f1", Name: "F1", Free: 50, Total: 1000},
		"f2": {ID: "f2", Name: "F2", Free: 50, Total: 1000},
		// drives of their own
		"big":   {ID: "big", Name: "Big", Free: 1800, Total: 2000, Disks: []string{"disk 1"}},
		"small": {ID: "small", Name: "Small", Free: 900, Total: 1000, Disks: []string{"disk 2"}},
		"full":  {ID: "full", Name: "Full", Free: 50, Total: 4000, Disks: []string{"disk 3"}},
		// a second folder on disk 1
		"big2": {ID: "big2", Name: "Big 2", Free: 1800, Total: 2000, Disks: []string{"disk 1"}},
	}
	for _, c := range []struct {
		name      string
		data, par []string
		want      []string
	}{
		{"folders of one volume", []string{"f1"}, []string{"f2"}, nil},
		{"same disk", []string{"big"}, []string{"big2"}, []string{"sameDisk"}},
		{"parity too small", []string{"big"}, []string{"small"}, []string{"paritySmall"}},
		{"parity too full", []string{"small"}, []string{"full"}, []string{"parityFull"}},
		{"fine", []string{"small"}, []string{"big"}, nil},
		{"one data drive shares the disk", []string{"big", "small"}, []string{"big2"}, []string{"sameDisk"}},
	} {
		var got []string
		for _, w := range parityDoubts(known, c.data, c.par) {
			got = append(got, w.Code)
		}
		if strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestAddParityChecksDrives(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	v := e.newSet(Schedule{Type: ScheduleManual})
	e.host.mkdrives(t, "a1", "b1", "c1")
	e.host.writeFiles(t, "b1:/", map[string]string{"x": "1"})
	ps := ParitySet{Name: "Other", Schedule: Schedule{Type: ScheduleManual}}
	for _, c := range []struct {
		name      string
		data, par []string
		want      string
	}{
		{"no parity drive", []string{"a1"}, nil, "1 to 64"},
		{"three parity drives", []string{"a1"}, []string{"b1", "c1", "d1"}, "1 to 64"},
		{"unknown", []string{"zz"}, []string{"a1"}, "only connected drives"},
		{"twice", []string{"a1", "b1"}, []string{"a1"}, "twice"},
		{"in a set", []string{"a1", "d1"}, []string{"b1"}, `already belongs to the parity set "Media"`},
	} {
		if _, err := e.m.AddParity(ctx, ps, c.data, c.par, true); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	e.host.mu.Lock()
	e.host.sameDisk["a1"], e.host.sameDisk["c1"] = "disk0", "disk0"
	e.host.space["a1"], e.host.space["b1"], e.host.space["c1"] = [2]int64{100, 500}, [2]int64{900, 1000}, [2]int64{450, 900}
	e.host.mu.Unlock()
	_, err := e.m.AddParity(ctx, ps, []string{"a1", "b1"}, []string{"c1"}, false)
	var ce *ConfirmError
	if !errors.As(err, &ce) || len(ce.Warnings) != 2 || ce.Warnings[0].Code != "sameDisk" || ce.Warnings[1].Code != "paritySmall" {
		t.Fatalf("doubts: %v", err)
	}
	if _, err := os.Stat(e.host.path("c1", ".arozbackup")); err == nil {
		t.Error("a set waiting for a confirmation already wrote to its drives")
	}
	w, err := e.m.AddParity(ctx, ps, []string{"a1", "b1"}, []string{"c1"}, true)
	if err != nil {
		t.Fatal(err)
	}
	// The space check: b grew past what c can hold.
	e.host.writeFiles(t, "b1:/", map[string]string{"big": strings.Repeat("x", 2<<20)})
	if r := e.syncSet(w.ID); r.Status != "failed" || !strings.Contains(r.Error, "is full") {
		t.Errorf("sync without room: %+v", r)
	}
	// Forgetting a set keeps it on the drives, so it can be imported.
	if err := e.m.RemoveParity(v.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.m.AddParity(ctx, ps, []string{"d1"}, []string{"d2"}, true); err == nil || !strings.Contains(err.Error(), "import that set") {
		t.Errorf("a set over a forgotten one: %v", err)
	}
	found, err := e.m.FindParity(ctx)
	if err != nil || len(found) != 1 || found[0].ID != v.ID || found[0].Label != "Media" || len(found[0].Drives) != 3 {
		t.Fatalf("found: %+v, %v", found, err)
	}
	e.host.set(e.host.unplugged, "d2", true)
	got, err := e.m.ImportParity(ctx, v.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Name != "Media" || len(got.Members) != 3 || got.Drives[1].State != DriveMissing || len(got.Exclude) != len(ParityExclude) {
		t.Errorf("imported: %+v", got)
	}
	e.host.set(e.host.unplugged, "d2", false)
	r := e.run(v.ID, func() error { return e.m.SyncParity(v.ID, false, false) })
	if r.Status != "failed" {
		t.Errorf("the drive that was away at the import has no id yet, so it cannot be found: %+v", r)
	}
}

func TestParityDissolve(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	if err := e.m.DissolveParity(id); err != nil {
		t.Fatal(err)
	}
	e.setIdle(id)
	if _, there := e.m.ParitySet(context.Background(), id); there {
		t.Fatal("the set is still there")
	}
	for _, d := range []string{"d1", "d2", "p1"} {
		if _, err := os.Stat(filepath.Join(e.host.path(d, ""), ".arozbackup")); err == nil {
			t.Errorf("%s still holds its part", d)
		}
	}
	if _, there := e.host.read(t, "d1:/Photos/00.jpg"); !there {
		t.Error("a file went with the set")
	}
	if runs, _ := e.m.Runs("", nil, 0); len(runs) != 0 {
		t.Errorf("%d run records are left", len(runs))
	}
}

func TestParityDiskWarnings(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleManual}).ID
	e.syncSet(id)
	e.host.mu.Lock()
	e.host.disks["d1"] = DiskHealth{Disk: "Disk A", Serial: "1", Status: DiskOK}
	e.host.disks["p1"] = DiskHealth{Disk: "Disk P", Serial: "2", Status: DiskFailing, Detail: "SMART test failed"}
	e.host.mu.Unlock()
	e.m.CheckDisks()
	e.m.CheckDisks()
	if n := e.host.noticeTitles(); len(n) != 1 || n[0] != "A disk of a parity set reports a problem" {
		t.Errorf("notices: %v", n)
	}
	v := e.set(id)
	if v.Health.Code != "diskFailing" || v.Drives[0].Disk == nil || v.Drives[0].Disk.Status != DiskOK || v.Drives[1].Disk != nil {
		t.Errorf("view: %+v", v)
	}
}

func TestParitySetsSurviveARestart(t *testing.T) {
	e := newEnv(t)
	id := e.newSet(Schedule{Type: ScheduleDaily, At: "03:00"}).ID
	e.syncSet(id)
	dir := e.m.opts.DataDir
	if err := e.m.Close(); err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{DataDir: dir, Host: e.host, Clock: e.clk.now, LockWait: time.Millisecond, Tick: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	list := m.ParitySets(context.Background())
	if len(list) != 1 || list[0].ID != id || list[0].Schedule.At != "03:00" || list[0].Health.Code != "synced" || list[0].State.Counts == nil {
		t.Fatalf("after a restart: %+v", list)
	}
}

func TestParitySetValidate(t *testing.T) {
	ok := ParitySet{Name: "x", Schedule: Schedule{Type: ScheduleManual}}
	for name, change := range map[string]func(*ParitySet){
		"no name":      func(s *ParitySet) { s.Name = " " },
		"long name":    func(s *ParitySet) { s.Name = strings.Repeat("x", 81) },
		"control name": func(s *ParitySet) { s.Name = "a\nb" },
		"connected":    func(s *ParitySet) { s.Schedule.Type = ScheduleConnected },
		"schedule":     func(s *ParitySet) { s.Schedule.Type = "sometimes" },
		"scrub":        func(s *ParitySet) { s.ScrubDays = 3 },
		"exclude":      func(s *ParitySet) { s.Exclude = []string{"!x"} },
		"notify":       func(s *ParitySet) { s.Notify = "loudly" },
	} {
		s := ok
		change(&s)
		s.normalize()
		if s.Validate() == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	ok.normalize()
	if err := ok.Validate(); err != nil || ok.Notify != NotifyFailures {
		t.Errorf("a good set: %v, %+v", err, ok)
	}
}

func TestParityNeedsAHost(t *testing.T) {
	h := newTestHost(t)
	m, err := New(Options{DataDir: t.TempDir(), Host: struct{ Host }{h}})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if _, _, err := m.ParityDrives(); !errors.Is(err, ErrNoParity) {
		t.Errorf("drives without a parity host: %v", err)
	}
	m.CheckSchedules()
	m.CheckDisks()
}

func TestSizeText(t *testing.T) {
	for n, want := range map[int64]string{0: "0 bytes", 999: "999 bytes", 1500: "1.5 KB", 4_100_000_000: "4.1 GB"} {
		if got := sizeText(n); got != want {
			t.Errorf("sizeText(%d) = %q, want %q", n, got, want)
		}
	}
}
