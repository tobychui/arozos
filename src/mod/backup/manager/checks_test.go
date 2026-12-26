package manager

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

func (h *testHost) DiskHealth(owner, vpath string) (DiskHealth, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.disks[driveOf(vpath)]
	if !ok {
		return DiskHealth{}, ErrNoDiskHealth
	}
	return d, nil
}

func (h *testHost) Space(owner, vpath string) (int64, int64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s, ok := h.space[driveOf(vpath)]
	if !ok {
		return 0, 0, errors.New("unknown")
	}
	return s[0], s[1], nil
}

// SystemState serves the folder "_system" of the host's root to admins.
func (h *testHost) SystemState(owner string) (source.Source, error) {
	h.mu.Lock()
	admin := h.admins[owner]
	h.mu.Unlock()
	if !admin {
		return nil, errors.New("only administrators may back up the server")
	}
	dir := filepath.Join(h.root, "_system")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return localdir.Open(dir)
}

// files makes n files of a few kilobytes each.
func files(n int) map[string]string {
	out := map[string]string{}
	for i := range n {
		out[fmt.Sprintf("%d.txt", i)] = strings.Repeat(fmt.Sprintf("file %d ", i), 2000)
	}
	return out
}

// tick moves the clock and runs what fell due.
func (e *env) tick(d time.Duration, id string) {
	e.t.Helper()
	e.clk.add(d)
	e.m.CheckSchedules()
	e.waitIdle(id)
}

func (e *env) runsOf(id, task string) []RunRecord {
	e.t.Helper()
	runs, err := e.m.Runs(id, func(r RunRecord) bool { return r.Task == task }, 0)
	if err != nil {
		e.t.Fatal(err)
	}
	return runs
}

func TestChecksValidate(t *testing.T) {
	for _, c := range []struct {
		checks Checks
		ok     bool
	}{
		{Checks{}, true},
		{DefaultChecks(), true},
		{Checks{ScrubDays: 7, DrillDays: 365}, true},
		{Checks{ScrubDays: 6}, false},
		{Checks{DrillDays: 366}, false},
		{Checks{ScrubDays: -1}, false},
	} {
		if err := c.checks.Validate(); (err == nil) != c.ok {
			t.Errorf("%+v: %v", c.checks, err)
		}
	}
}

func TestHealthOfDamage(t *testing.T) {
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	daily := Job{Schedule: Schedule{Type: ScheduleDaily, At: "02:00"}}
	st := JobState{LastStatus: "ok", LastSuccess: now, Damage: &Damage{Task: TaskScrub}}
	if h := health(daily, st, now); h.Code != "damaged" || h.Level != "error" {
		t.Errorf("scrub damage: %+v", h)
	}
	st.Damage.Task = TaskDrill
	if h := health(daily, st, now); h.Code != "drillFailed" {
		t.Errorf("drill: %+v", h)
	}
	if h := health(Job{Paused: true}, st, now); h.Code != "paused" {
		t.Errorf("paused: %+v", h)
	}
}

func TestScheduledScrubRepairs(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(6))
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Settings.Recovery = 10
	j.Checks = Checks{ScrubDays: 7}
	v := e.add(j)

	// Nothing before the first backup.
	e.tick(25*time.Hour, v.ID)
	if n := len(e.runsOf(v.ID, TaskScrub)); n != 0 {
		t.Fatalf("%d scrubs before any backup", n)
	}
	e.runNow(v.ID)
	// The source changed and its copy rotted: only the records can help.
	e.host.writeFiles(t, "data:/Docs", map[string]string{"2.txt": "edited"})
	rot(t, e.host.path("usb", "Docs/2.txt"), 300)

	for day := 0; day < 7; day++ {
		e.tick(24*time.Hour, v.ID)
		e.tick(time.Hour, v.ID) // nothing more that day
	}
	scrubs := e.runsOf(v.ID, TaskScrub)
	if len(scrubs) != 7 {
		t.Fatalf("%d scrubs in 7 days", len(scrubs))
	}
	var repaired, rounds int64
	for _, r := range scrubs {
		if r.Trigger != TriggerSchedule || r.Fix == nil || r.Fix.Share < 0.14 || r.Fix.Share > 0.15 {
			t.Fatalf("scrub %s: %s %+v", r.Key, r.Trigger, r.Fix)
		}
		repaired += r.Fix.Repaired
		if r.Fix.RoundDone {
			rounds++
		}
	}
	if repaired != 1 || rounds == 0 {
		t.Errorf("%d repaired, %d rounds done", repaired, rounds)
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Code != "ok" || got.State.Damage != nil || got.State.ScrubRound.IsZero() {
		t.Errorf("after the round: %+v, %+v", got.Health, got.State)
	}
	want := strings.Repeat("file 2 ", 2000)
	if body, _ := e.host.read(t, "usb:/Docs/2.txt"); body != want {
		t.Error("the copy is still damaged")
	}
	found := false
	for _, title := range e.host.noticeTitles() {
		found = found || title == "A health check repaired damage"
	}
	if !found {
		t.Errorf("notices: %v", e.host.noticeTitles())
	}
}

func TestScrubHoldsVersionedDamage(t *testing.T) {
	e := versionedEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(4))
	j := e.versionedJob("Docs", "data:/Docs", "usb:/Repo", false)
	j.Versioned.Recovery = 0
	j.Checks = Checks{ScrubDays: 7}
	v := e.add(j)
	e.runNow(v.ID)
	packs, _ := filepath.Glob(filepath.Join(e.host.path("usb", "Repo"), ".arozbackup", "data", "*", "*.pack"))
	if len(packs) == 0 {
		t.Fatal("no packs")
	}
	for _, p := range packs {
		rot(t, p, 2000)
	}
	for day := 0; day < 8; day++ {
		e.tick(24*time.Hour, v.ID)
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Code != "damaged" || got.State.Damage == nil || got.State.Damage.Task != TaskScrub {
		t.Fatalf("after the scrubs: %+v %+v", got.Health, got.State.Damage)
	}
	for _, p := range packs {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("a scrub gave up %s", p)
		}
	}
	rec := e.repairNow(v.ID)
	if rec.Fix == nil || rec.Fix.Damaged == 0 {
		t.Fatalf("repair: %s %+v", rec.Error, rec.Fix)
	}
	// What was lost is stored again by the next backup; the damage stays
	// on record until a repair or a full check finds nothing.
	e.clk.add(time.Minute)
	e.runNow(v.ID)
	rec = e.repairNow(v.ID)
	if rec.Fix == nil || rec.Fix.Damaged != 0 {
		t.Fatalf("second repair: %s %+v", rec.Error, rec.Fix)
	}
	if got, _ := e.m.Job(v.ID); got.State.Damage != nil && got.State.Damage.Task != TaskRepair {
		t.Errorf("damage after the repairs: %+v", got.State.Damage)
	}
}

func TestDrillMirror(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(5))
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	e.runNow(v.ID)

	drill := func() RunRecord {
		t.Helper()
		e.clk.add(time.Minute)
		if err := e.m.DrillNow(v.ID); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		return e.lastRun(v.ID)
	}
	r := drill()
	if r.Task != TaskDrill || r.Status != "ok" || r.Drill == nil || r.Drill.Files != 5 || r.Drill.Matched != 5 {
		t.Fatalf("drill of a good backup: %s %s %+v", r.Status, r.Error, r.Drill)
	}

	later := time.Now().Add(time.Hour)
	p := e.host.path("data", "Docs/1.txt")
	os.WriteFile(p, []byte("changed"), 0o644)
	os.Chtimes(p, later, later)
	rot(t, e.host.path("usb", "Docs/3.txt"), 50)
	r = drill()
	if r.Status != StatusDamaged || r.Drill.Matched != 3 || r.Drill.Intact != 1 || r.Drill.Failed != 1 {
		t.Fatalf("drill of a damaged backup: %s %+v", r.Status, r.Drill)
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Code != "drillFailed" {
		t.Errorf("health: %+v", got.Health)
	}
	if titles := e.host.noticeTitles(); titles[len(titles)-1] != "A restore test failed" {
		t.Errorf("notices: %v", titles)
	}
	e.repairNow(v.ID)
	if got, _ := e.m.Job(v.ID); got.State.Damage != nil {
		t.Errorf("damage after the repair: %+v", got.State.Damage)
	}
}

// pickyTree refuses names with "refused" in them, as a temporary folder on a
// disk with stricter rules does.
type pickyTree struct{ backend.Tree }

func (p pickyTree) Put(ctx context.Context, name string, r io.Reader, size int64) error {
	if strings.Contains(name, "refused") {
		return fmt.Errorf("put %s: %w", name, backend.ErrInvalidName)
	}
	return p.Tree.Put(ctx, name, r, size)
}

// A name only the temporary folder refuses says nothing about the backup.
func TestDrillNamesTheTemporaryFolderRefuses(t *testing.T) {
	open := openDrillFolder
	defer func() { openDrillFolder = open }()
	openDrillFolder = func(dir string) (backend.Tree, error) {
		tree, err := open(dir)
		return pickyTree{tree}, err
	}
	e := versionedEnv(t)
	noise := make([]byte, 60000)
	rand.New(rand.NewSource(5)).Read(noise)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"plain.txt": "one", "refused.bin": string(noise)})
	v := e.add(e.versionedJob("Docs", "data:/Docs", "usb:/Repo", false))
	e.runNow(v.ID)
	drill := func() RunRecord {
		t.Helper()
		e.clk.add(time.Minute)
		if err := e.m.DrillNow(v.ID); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		return e.lastRun(v.ID)
	}
	if r := drill(); r.Status != "ok" || r.Drill == nil || r.Drill.Matched != 2 || r.Drill.Failed != 0 {
		t.Fatalf("drill of a good backup: %s %s %+v", r.Status, r.Error, r.Drill)
	}

	// Damage to such a file is still found.
	hit := false
	filepath.WalkDir(e.host.path("usb", "Repo/.arozbackup/data"), func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, _ := os.ReadFile(p)
		if i := bytes.Index(b, noise[3000:3032]); i >= 0 {
			b[i] ^= 1
			os.Chmod(p, 0o644)
			hit = os.WriteFile(p, b, 0o644) == nil
		}
		return nil
	})
	if !hit {
		t.Fatal("the content was not found in the backup")
	}
	if r := drill(); r.Status != StatusDamaged || r.Drill == nil || r.Drill.Failed != 1 || r.Drill.Matched != 1 {
		t.Fatalf("drill of a damaged backup: %s %s %+v", r.Status, r.Error, r.Drill)
	}
}

func TestDrillVersioned(t *testing.T) {
	for _, encrypted := range []bool{false, true} {
		e := versionedEnv(t)
		e.host.writeFiles(t, "data:/Docs", files(5))
		e.host.writeFiles(t, "data:/Docs/sub", files(2))
		j := e.versionedJob("Docs", "data:/Docs", "usb:/Repo", encrypted)
		j.Checks = Checks{DrillDays: 30}
		v := e.add(j)
		e.tick(25*time.Hour, v.ID)
		if n := len(e.runsOf(v.ID, TaskDrill)); n != 0 {
			t.Fatalf("%d drills before the first backup", n)
		}
		e.runNow(v.ID)
		e.tick(time.Minute, v.ID)
		drills := e.runsOf(v.ID, TaskDrill)
		if len(drills) != 1 {
			t.Fatalf("encrypted %v: %d drills a day after the job was made", encrypted, len(drills))
		}
		r := drills[0]
		if r.Status != "ok" || r.Trigger != TriggerSchedule || r.Drill == nil || r.Drill.Snapshot == "" || r.Drill.Files == 0 || r.Drill.Matched != r.Drill.Files {
			t.Fatalf("encrypted %v: %s %s %+v", encrypted, r.Status, r.Error, r.Drill)
		}
		// The next one waits for DrillDays.
		e.tick(29*24*time.Hour, v.ID)
		if n := len(e.runsOf(v.ID, TaskDrill)); n != 1 {
			t.Errorf("encrypted %v: %d drills within 30 days", encrypted, n)
		}
		e.tick(25*time.Hour, v.ID)
		if n := len(e.runsOf(v.ID, TaskDrill)); n != 2 {
			t.Errorf("encrypted %v: %d drills after 30 days", encrypted, n)
		}
		// One started by hand resets the clock.
		e.tick(29*24*time.Hour, v.ID)
		if err := e.m.DrillNow(v.ID); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		e.tick(25*time.Hour, v.ID)
		if n := len(e.runsOf(v.ID, TaskDrill)); n != 3 {
			t.Errorf("encrypted %v: %d drills a day after one by hand, want 3", encrypted, n)
		}
		left, _ := os.ReadDir(e.m.opts.CacheDir)
		for _, f := range left {
			if strings.HasPrefix(f.Name(), "drill-") {
				t.Errorf("left behind: %s", f.Name())
			}
		}
	}
}

func TestWaitingForDrive(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Schedule = Schedule{Type: ScheduleInterval, Every: 60}
	v := e.add(j)

	e.host.set(e.host.unplugged, "usb", true)
	e.tick(2*time.Hour, v.ID)
	if runs, _ := e.m.Runs(v.ID, nil, 0); len(runs) != 0 {
		t.Fatalf("%d runs without the drive: %s", len(runs), runs[0].Error)
	}
	got, _ := e.m.Job(v.ID)
	if got.Waiting != "target" || got.Health.Code != "waitTarget" || got.Health.Level != "warning" {
		t.Fatalf("waiting: %q %+v", got.Waiting, got.Health)
	}

	e.host.set(e.host.unplugged, "usb", false)
	e.tick(time.Minute, v.ID)
	r := e.lastRun(v.ID)
	if r.Status != "ok" || r.Trigger != TriggerSchedule {
		t.Fatalf("once the drive is back: %s %s", r.Status, r.Error)
	}
	if got, _ := e.m.Job(v.ID); got.Waiting != "" || got.Health.Code != "ok" {
		t.Errorf("after the run: %q %+v", got.Waiting, got.Health)
	}

	e.host.set(e.host.unplugged, "data", true)
	e.tick(2*time.Hour, v.ID)
	if got, _ := e.m.Job(v.ID); got.Waiting != "source" || got.Health.Code != "waitSource" {
		t.Errorf("source missing: %q %+v", got.Waiting, got.Health)
	}
}

func TestDiskAlerts(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	e.runNow(v.ID)

	e.host.mu.Lock()
	e.host.disks["data"] = DiskHealth{Disk: "Disk A", Serial: "A1", Status: DiskWarning, Detail: "8 reallocated sectors"}
	e.host.disks["usb"] = DiskHealth{Disk: "Disk B", Serial: "B1", Status: DiskOK}
	e.host.mu.Unlock()
	e.clk.add(time.Minute)
	e.m.CheckDisks()
	e.waitIdle(v.ID)
	r := e.lastRun(v.ID)
	if r.Trigger != TriggerDisk || r.Status != "ok" {
		t.Fatalf("no backup after the warning: %s %s", r.Trigger, r.Status)
	}
	got, _ := e.m.Job(v.ID)
	if got.Disks == nil || got.Disks.Source == nil || got.Disks.Source.Status != DiskWarning || got.Health.Code != "sourceDisk" {
		t.Fatalf("view: %+v %+v", got.Disks, got.Health)
	}
	n := len(e.host.noticeTitles())
	e.m.CheckDisks()
	e.waitIdle(v.ID)
	if runs, _ := e.m.Runs(v.ID, nil, 0); len(runs) != 2 || len(e.host.noticeTitles()) != n {
		t.Errorf("the same warning was acted on again: %d runs, %v", len(runs), e.host.noticeTitles())
	}

	e.host.mu.Lock()
	e.host.disks["usb"] = DiskHealth{Disk: "Disk B", Serial: "B1", Status: DiskFailing, Detail: "SMART says the disk is failing"}
	e.host.mu.Unlock()
	e.m.CheckDisks()
	got, _ = e.m.Job(v.ID)
	if got.Health.Code != "targetFailing" || got.Health.Level != "error" {
		t.Errorf("failing backup disk: %+v", got.Health)
	}
	if titles := e.host.noticeTitles(); titles[len(titles)-1] != "A backup disk reports a problem" {
		t.Errorf("notices: %v", titles)
	}

	e.host.mu.Lock()
	e.host.disks["data"] = DiskHealth{Disk: "Disk A", Serial: "A1", Status: DiskOK}
	e.host.disks["usb"] = DiskHealth{Disk: "Disk B", Serial: "B1", Status: DiskOK}
	e.host.mu.Unlock()
	e.m.CheckDisks()
	got, _ = e.m.Job(v.ID)
	if got.Health.Code != "ok" || got.State.SourceAlert != "" || got.State.TargetAlert != "" {
		t.Errorf("all well again: %+v %+v", got.Health, got.State)
	}
}

func TestForecast(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	const gb = 1 << 30
	series := func(days int, start, perDay int64) []spaceSample {
		var out []spaceSample
		for d := days; d >= 0; d-- {
			out = append(out, spaceSample{T: now.Add(-time.Duration(d) * 24 * time.Hour), Free: start + perDay*int64(days-d), Total: 100 * gb})
		}
		return out
	}
	f := forecast(series(10, 50*gb, -gb), now)
	if f.Free != 40*gb || f.PerDay > -gb+1000 || f.PerDay < -gb-1000 || f.FullIn < 38.9 || f.FullIn > 39.1 || f.Days != 10 {
		t.Errorf("filling: %+v", f)
	}
	if f := forecast(series(10, 50*gb, gb), now); f.FullIn != 0 || f.PerDay <= 0 {
		t.Errorf("emptying: %+v", f)
	}
	if f := forecast(series(2, 50*gb, -gb), now); f.FullIn != 0 || f.Free != 48*gb {
		t.Errorf("two days: %+v", f)
	}
	// Samples older than the window are left out.
	old := append(series(10, 50*gb, -gb), spaceSample{T: now.Add(-40 * 24 * time.Hour), Free: 99 * gb, Total: 100 * gb})
	if g := forecast(old, now); g.FullIn != f.FullIn && (g.FullIn < 38.9 || g.FullIn > 39.1) {
		t.Errorf("with an old sample: %+v", g)
	}
	if h := spaceHealth(SpaceForecast{Free: 2 * gb, Total: 100 * gb}); h == nil || h.Code != "diskFull" {
		t.Errorf("almost full: %+v", h)
	}
	if h := spaceHealth(SpaceForecast{Free: 50 * gb, Total: 100 * gb, FullIn: 10}); h == nil || h.Code != "fillsSoon" {
		t.Errorf("fills soon: %+v", h)
	}
	if h := spaceHealth(SpaceForecast{Free: 50 * gb, Total: 100 * gb, FullIn: 40}); h != nil {
		t.Errorf("fills later: %+v", h)
	}
}

func TestCheckSpace(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(1))
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	e.runNow(v.ID)
	const gb = 1 << 30
	for day := 0; day <= 6; day++ {
		e.host.mu.Lock()
		e.host.space["usb"] = [2]int64{int64(20-2*day) * gb, 100 * gb}
		e.host.mu.Unlock()
		e.m.CheckSpace()
		e.clk.add(24 * time.Hour)
	}
	got, _ := e.m.Job(v.ID)
	if got.Space == nil || got.Space.Free != 8*gb || got.Space.FullIn < 3 || got.Space.FullIn > 4 || got.Health.Code != "fillsSoon" {
		t.Fatalf("forecast: %+v %+v", got.Space, got.Health)
	}
	if err := e.m.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	if rows, _ := e.m.st.db.ListTable(tableSpace); len(rows) != 0 {
		t.Errorf("%d readings left after the job went", len(rows))
	}
}

func TestSystemSource(t *testing.T) {
	e := versionedEnv(t)
	sys := filepath.Join(e.host.root, "_system")
	os.MkdirAll(sys, 0o755)
	os.WriteFile(filepath.Join(sys, "storage.json"), []byte("{}"), 0o644)
	plain := e.job("Plain", SystemSource, "usb:/Plain")
	plain.Owner = "root"
	plain.normalize()
	if err := plain.Validate(); err == nil {
		t.Error("the server's settings were copied as plain files")
	}
	j := e.versionedJob("Server", SystemSource, "usb:/Server", true)
	j.Owner = "root"
	if _, err := e.m.Add(t.Context(), j); err == nil {
		t.Fatal("a user who is not an administrator backed up the server")
	}
	e.host.admins["root"] = true
	v := e.add(j)
	if r := e.runNow(v.ID); r.Status != "ok" || r.Stats == nil || r.Stats.New != 1 {
		t.Fatalf("run: %s %s %+v", r.Status, r.Error, r.Stats)
	}
	e.host.mu.Lock()
	e.host.admins["root"] = false
	e.host.mu.Unlock()
	e.clk.add(time.Minute)
	if r := e.runNow(v.ID); r.Status != "failed" {
		t.Errorf("after losing the admin role: %s", r.Status)
	}

	bad := e.job("Bad", "system:/storage", "usb:/Bad")
	if err := bad.Validate(); err == nil {
		t.Error("a path below system:/ was taken")
	}
	remote := e.job("Remote", SystemSource, "remote:/abc/Server")
	remote.Kind = KindVersioned
	remote.Versioned = DefaultVersioned()
	remote.normalize()
	if err := remote.Validate(); err == nil {
		t.Error("unencrypted server settings went to a backup server")
	}
	remote.Versioned.Encrypted = true
	if err := remote.Validate(); err != nil {
		t.Errorf("encrypted: %v", err)
	}
}
