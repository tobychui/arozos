package manager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/manager/adapter"
)

// testHost maps "drive:/path" to folders under a temporary root: every
// drive is a folder named after its id.
type testHost struct {
	root string

	mu        sync.Mutex
	notices   []Notice
	noRead    map[string]bool // drive ids the owner may not read
	noWrite   map[string]bool
	unplugged map[string]bool
	disks     map[string]DiskHealth // by drive id; others are unknown
	space     map[string][2]int64   // free and total, by drive id
	admins    map[string]bool
	sameDisk  map[string]string // the physical disk, by drive id
	layouts   map[string]string
}

func newTestHost(t *testing.T) *testHost {
	return &testHost{root: t.TempDir(), noRead: map[string]bool{}, noWrite: map[string]bool{}, unplugged: map[string]bool{},
		disks: map[string]DiskHealth{}, space: map[string][2]int64{}, admins: map[string]bool{},
		sameDisk: map[string]string{}, layouts: map[string]string{}}
}

type hostAccess struct {
	h *testHost
}

func driveOf(vpath string) string {
	d, _, _ := strings.Cut(vpath, ":/")
	return d
}

func (a hostAccess) CanRead(vpath string) bool {
	a.h.mu.Lock()
	defer a.h.mu.Unlock()
	return !a.h.noRead[driveOf(vpath)]
}

func (a hostAccess) CanWrite(vpath string) bool {
	a.h.mu.Lock()
	defer a.h.mu.Unlock()
	return !a.h.noRead[driveOf(vpath)] && !a.h.noWrite[driveOf(vpath)]
}

func (h *testHost) Resolve(owner, vpath string) (Location, error) {
	drive, rest, ok := strings.Cut(cleanVPath(vpath), ":/")
	if !ok {
		return Location{}, errors.New("not a path on a drive")
	}
	h.mu.Lock()
	gone := h.unplugged[drive]
	h.mu.Unlock()
	if gone {
		return Location{}, ErrUnavailable
	}
	return Location{
		Folder: adapter.Folder{VPath: vpath, Local: h.path(drive, rest)},
		Access: hostAccess{h},
		Drive:  drive,
	}, nil
}

func (h *testHost) Notify(owner string, n Notice) {
	h.mu.Lock()
	h.notices = append(h.notices, n)
	h.mu.Unlock()
}

func (h *testHost) noticeTitles() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []string
	for _, n := range h.notices {
		out = append(out, n.Title)
	}
	return out
}

func (h *testHost) path(drive, rest string) string {
	return filepath.Join(h.root, drive, filepath.FromSlash(rest))
}

func (h *testHost) set(field map[string]bool, drive string, v bool) {
	h.mu.Lock()
	field[drive] = v
	h.mu.Unlock()
}

// writeFiles puts files into a folder of a drive.
func (h *testHost) writeFiles(t *testing.T, vdir string, files map[string]string) {
	t.Helper()
	drive, rest, _ := strings.Cut(vdir, ":/")
	for name, body := range files {
		p := filepath.Join(h.path(drive, rest), filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func (h *testHost) read(t *testing.T, vpath string) (string, bool) {
	t.Helper()
	drive, rest, _ := strings.Cut(vpath, ":/")
	b, err := os.ReadFile(h.path(drive, rest))
	if err != nil {
		return "", false
	}
	return string(b), true
}

// clock is a settable clock.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type env struct {
	t    *testing.T
	host *testHost
	clk  *clock
	m    *Manager
}

func newEnv(t *testing.T) *env {
	h := newTestHost(t)
	clk := &clock{t: time.Date(2026, 12, 14, 10, 0, 0, 0, time.Local)}
	m, err := New(Options{
		DataDir:         filepath.Join(t.TempDir(), "system", "backup"),
		Host:            h,
		HostName:        "test",
		CacheDir:        filepath.Join(t.TempDir(), "cache", "backup"), // made by New
		Clock:           clk.now,
		Tick:            time.Hour, // tests call CheckSchedules themselves
		LockWait:        time.Millisecond,
		DecisionTimeout: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close() })
	return &env{t: t, host: h, clk: clk, m: m}
}

func (e *env) job(name, src, dst string) Job {
	return Job{Owner: "alice", Name: name, Kind: KindMirror, Source: src, Target: dst, Schedule: Schedule{Type: ScheduleManual}}
}

func (e *env) add(j Job) JobView {
	e.t.Helper()
	v, err := e.m.Add(context.Background(), j)
	if err != nil {
		e.t.Fatalf("Add: %v", err)
	}
	return v
}

// waitIdle waits until the job has no queued or running task.
func (e *env) waitIdle(id string) {
	e.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		v, ok := e.m.Job(id)
		if !ok || v.Task == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	e.t.Fatalf("job %s did not finish", id)
}

// waitPending waits until the job's run waits for a decision.
func (e *env) waitPending(id string) Pending {
	e.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		for _, p := range e.m.Pending(nil) {
			if p.JobID == id {
				return p
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	e.t.Fatalf("job %s did not ask for a decision", id)
	return Pending{}
}

func (e *env) lastRun(id string) RunRecord {
	e.t.Helper()
	runs, err := e.m.Runs(id, nil, 1)
	if err != nil || len(runs) == 0 {
		e.t.Fatalf("no run record for %s (%v)", id, err)
	}
	return runs[0]
}

func (e *env) runNow(id string) RunRecord {
	e.t.Helper()
	if err := e.m.RunNow(id); err != nil {
		e.t.Fatalf("RunNow: %v", err)
	}
	e.waitIdle(id)
	return e.lastRun(id)
}

func TestAddChecksFolders(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Photos", map[string]string{"a.jpg": "a"})
	e.host.writeFiles(t, "usb:/Full", map[string]string{"old.txt": "old"})
	e.add(e.job("Photos", "data:/Photos", "usb:/Backups/Photos"))

	cases := []struct {
		name string
		job  Job
		want string
	}{
		{"no name", e.job("", "data:/Photos", "usb:/B"), "name"},
		{"inside the source", e.job("x", "data:/Photos", "data:/Photos/Backup"), "inside"},
		{"source inside the target", e.job("x", "data:/Photos/2026", "data:/Photos"), "inside"},
		{"target in use", e.job("x", "data:/Photos", "usb:/Backups/Photos/"), "already used"},
		{"target in another target", e.job("x", "data:/Photos", "usb:/Backups/Photos/sub"), "already used"},
		{"missing source", e.job("x", "data:/Nope", "usb:/B2"), "cannot be read"},
		{"target has files", e.job("x", "data:/Photos", "usb:/Full"), "already has files"},
		{"bad schedule", func() Job {
			j := e.job("x", "data:/Photos", "usb:/B3")
			j.Schedule = Schedule{Type: ScheduleDaily, At: "25:00"}
			return j
		}(), "time of day"},
	}
	for _, c := range cases {
		_, err := e.m.Add(context.Background(), c.job)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: Add = %v, want an error about %q", c.name, err, c.want)
		}
	}

	e.host.set(e.host.noWrite, "usb", true)
	if _, err := e.m.Add(context.Background(), e.job("x", "data:/Photos", "usb:/B4")); err == nil || !strings.Contains(err.Error(), "cannot be written") {
		t.Errorf("Add without write access = %v", err)
	}
	e.host.set(e.host.noWrite, "usb", false)

	j := e.job("Into a full folder", "data:/Photos", "usb:/Full")
	j.UseNonEmpty = true
	if _, err := e.m.Add(context.Background(), j); err != nil {
		t.Errorf("Add with UseNonEmpty: %v", err)
	}
	if got := len(e.m.Jobs(nil)); got != 2 {
		t.Errorf("%d jobs, want 2", got)
	}
}

func TestRunCopiesAndRecords(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha", "sub/b.txt": "bravo"})
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	if v.Health.Code != "never" {
		t.Errorf("health before the first run = %q, want never", v.Health.Code)
	}

	r := e.runNow(v.ID)
	if r.Status != "ok" || r.Counts.Copied != 2 || r.Trigger != TriggerManual || r.Task != TaskBackup {
		t.Fatalf("first run: %+v", r)
	}
	if body, ok := e.host.read(t, "usb:/Docs/sub/b.txt"); !ok || body != "bravo" {
		t.Errorf("target file = %q, %v", body, ok)
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Code != "ok" || got.State.LastSuccess.IsZero() || got.State.LastRun != r.Key {
		t.Errorf("after the run: health %+v state %+v", got.Health, got.State)
	}
	if titles := e.host.noticeTitles(); len(titles) != 0 {
		t.Errorf("a good run notified %v with the default level", titles)
	}
	if _, ok := e.m.Run(v.ID, r.Key); !ok {
		t.Error("Run(key) did not find the record")
	}

	// A second run with nothing changed copies nothing
	e.clk.add(time.Minute)
	r = e.runNow(v.ID)
	if r.Status != "ok" || r.Counts.Copied != 0 || r.Counts.Unchanged != 2 {
		t.Errorf("second run: %+v", r.Counts)
	}
	if err := e.m.RunNow("nope"); !errors.Is(err, ErrNoJob) {
		t.Errorf("RunNow of an unknown job = %v", err)
	}
}

func TestRunFailures(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))

	cases := []struct {
		name  string
		setup func()
		undo  func()
		want  string
	}{
		{"drive unplugged", func() { e.host.set(e.host.unplugged, "usb", true) }, func() { e.host.set(e.host.unplugged, "usb", false) }, "not connected"},
		{"source access lost", func() { e.host.set(e.host.noRead, "data", true) }, func() { e.host.set(e.host.noRead, "data", false) }, "cannot be read"},
		{"target access lost", func() { e.host.set(e.host.noWrite, "usb", true) }, func() { e.host.set(e.host.noWrite, "usb", false) }, "cannot be written"},
	}
	for _, c := range cases {
		c.setup()
		e.clk.add(time.Minute)
		r := e.runNow(v.ID)
		c.undo()
		if r.Status != "failed" || !strings.Contains(r.Error, c.want) {
			t.Errorf("%s: status %q error %q, want failed with %q", c.name, r.Status, r.Error, c.want)
		}
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Level != "error" {
		t.Errorf("health after failures = %+v", got.Health)
	}
	if n := len(e.host.noticeTitles()); n != len(cases) {
		t.Errorf("%d notifications for %d failures", n, len(cases))
	}
}

func TestSchedules(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	j := e.job("Hourly", "data:/Docs", "usb:/Docs")
	j.Schedule = Schedule{Type: ScheduleInterval, Every: 60, Window: &Window{From: "09:00", To: "18:00"}}
	v := e.add(j)
	if want := e.clk.now().Add(time.Hour); !v.Next.Equal(want) {
		t.Errorf("next run %v, want %v", v.Next, want)
	}

	runs := func() int {
		rs, _ := e.m.Runs(v.ID, nil, 0)
		return len(rs)
	}
	step := func(d time.Duration, want int) {
		t.Helper()
		e.clk.add(d)
		e.m.CheckSchedules()
		e.waitIdle(v.ID)
		if got := runs(); got != want {
			t.Fatalf("at %s: %d runs, want %d", e.clk.now().Format("15:04"), got, want)
		}
	}
	step(59*time.Minute, 0) // 10:59
	step(2*time.Minute, 1)  // 11:01
	step(30*time.Minute, 1) // 11:31
	step(30*time.Minute, 2) // 12:01
	if r := e.lastRun(v.ID); r.Trigger != TriggerSchedule {
		t.Errorf("trigger %q, want schedule", r.Trigger)
	}

	// Outside the window the run waits; at 09:00 one catch-up run starts
	step(8*time.Hour, 2)  // 20:01
	step(12*time.Hour, 2) // 08:01
	step(time.Hour, 3)    // 09:01

	// Paused jobs do not run; resuming does not run what fell due meanwhile
	if err := e.m.SetPaused(v.ID, true); err != nil {
		t.Fatal(err)
	}
	step(3*time.Hour, 3)
	if err := e.m.SetPaused(v.ID, false); err != nil {
		t.Fatal(err)
	}
	step(time.Minute, 3)
	step(time.Hour, 4)
}

func TestGuardDecisions(t *testing.T) {
	e := newEnv(t)
	files := map[string]string{}
	for i := 0; i < 20; i++ {
		files[fmt.Sprintf("f%02d.txt", i)] = fmt.Sprintf("file %d", i)
	}
	e.host.writeFiles(t, "data:/Docs", files)
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	if r := e.runNow(v.ID); r.Status != "ok" {
		t.Fatalf("first run: %+v", r)
	}
	if err := os.RemoveAll(e.host.path("data", "Docs")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(e.host.path("data", "Docs"), 0o755); err != nil {
		t.Fatal(err)
	}

	answers := []struct {
		decision guard.Decision
		status   string
		kept     bool
	}{
		{guard.Cancel, "stopped", true},
		{guard.Skip, "ok", true},
		{guard.Apply, "ok", false},
	}
	for _, a := range answers {
		e.clk.add(time.Minute)
		if err := e.m.RunNow(v.ID); err != nil {
			t.Fatal(err)
		}
		p := e.waitPending(v.ID)
		if !p.Report.Has(guard.RuleMassDelete) || p.Unattended != "cancel" {
			t.Errorf("pending report %+v", p)
		}
		if tasks := e.m.Tasks(nil); len(tasks) != 1 || tasks[0].State != StateWaiting {
			t.Errorf("tasks while waiting: %+v", tasks)
		}
		if err := e.m.Decide(v.ID, a.decision); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		r := e.lastRun(v.ID)
		_, kept := e.host.read(t, "usb:/Docs/f00.txt")
		if r.Status != a.status || kept != a.kept || r.Decision != a.decision.String() {
			t.Errorf("answer %v: status %q decision %q, file kept %v; want %q, kept %v", a.decision, r.Status, r.Decision, kept, a.status, a.kept)
		}
	}
	if err := e.m.Decide(v.ID, guard.Apply); !errors.Is(err, ErrPending) {
		t.Errorf("Decide with nothing waiting = %v", err)
	}
	if titles := e.host.noticeTitles(); len(titles) < 3 || titles[0] != "A backup is waiting for you" {
		t.Errorf("notifications %v", titles)
	}
}

func TestRunKeysSort(t *testing.T) {
	at := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	tests := []struct {
		name         string
		older, newer string
	}{
		{"same instant, queued later", runKey(at, 1), runKey(at, 2)},
		{"same instant, past 9", runKey(at, 9), runKey(at, 10)},
		{"a nanosecond later", runKey(at, 7), runKey(at.Add(time.Nanosecond), 1)},
		{"a second later", runKey(at, 99), runKey(at.Add(time.Second), 1)},
		{"other time zones", runKey(at.In(time.FixedZone("x", 8*3600)), 1), runKey(at.Add(time.Minute), 1)},
	}
	for _, tc := range tests {
		if !(tc.older < tc.newer) {
			t.Errorf("%s: %q does not sort before %q", tc.name, tc.older, tc.newer)
		}
	}
}

func TestQueueAndCancel(t *testing.T) {
	e := newEnv(t)
	if err := e.m.SetSettings(Settings{Workers: 1}); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for i := 0; i < 20; i++ {
		files[fmt.Sprintf("f%02d.txt", i)] = "x"
	}
	e.host.writeFiles(t, "data:/A", files)
	e.host.writeFiles(t, "data:/B", map[string]string{"b.txt": "b"})
	a := e.add(e.job("A", "data:/A", "usb:/A"))
	b := e.add(e.job("B", "data:/B", "usb:/B"))
	e.runNow(a.ID)
	os.RemoveAll(e.host.path("data", "A"))
	os.MkdirAll(e.host.path("data", "A"), 0o755)

	// A waits for a decision and holds the only worker, so B queues
	if err := e.m.RunNow(a.ID); err != nil {
		t.Fatal(err)
	}
	e.waitPending(a.ID)
	if err := e.m.RunNow(b.ID); err != nil {
		t.Fatal(err)
	}
	if err := e.m.RunNow(b.ID); !errors.Is(err, ErrBusy) {
		t.Errorf("second RunNow = %v, want ErrBusy", err)
	}
	tasks := e.m.Tasks(nil)
	if len(tasks) != 2 || tasks[0].JobID != a.ID || tasks[1].State != StateQueued {
		t.Fatalf("tasks %+v", tasks)
	}
	if _, err := e.m.Update(context.Background(), b.Job); !errors.Is(err, ErrBusy) {
		t.Errorf("Update of a queued job = %v, want ErrBusy", err)
	}
	if err := e.m.Cancel(b.ID); err != nil {
		t.Fatal(err)
	}
	if tasks := e.m.Tasks(nil); len(tasks) != 1 {
		t.Errorf("after canceling the queued task: %+v", tasks)
	}
	if runs, _ := e.m.Runs(b.ID, nil, 0); len(runs) != 0 {
		t.Errorf("a canceled queued task left a record: %+v", runs)
	}
	// Canceling the waiting run answers Cancel
	if err := e.m.Cancel(a.ID); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(a.ID)
	if r := e.lastRun(a.ID); r.Status != "stopped" && r.Status != "canceled" {
		t.Errorf("canceled waiting run: %q", r.Status)
	}
	if err := e.m.Cancel(a.ID); !errors.Is(err, ErrIdle) {
		t.Errorf("Cancel of an idle job = %v", err)
	}
	if err := e.m.SetSettings(Settings{Workers: 0}); err == nil {
		t.Error("SetSettings accepted 0 workers")
	}
}

func TestVerify(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha", "b.txt": "bravo"})
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))

	if err := e.m.VerifyNow(v.ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if r := e.lastRun(v.ID); r.Status != StatusVerified || len(r.Warnings) == 0 {
		t.Errorf("verify before any run: %+v", r)
	}

	e.clk.add(time.Minute)
	e.runNow(v.ID)
	e.clk.add(time.Minute)
	if err := e.m.VerifyNow(v.ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if r := e.lastRun(v.ID); r.Status != StatusVerified || r.Verify == nil || r.Verify.OK != 2 {
		t.Errorf("verify of a good backup: %+v", r)
	}

	// Damage a copy without changing its size or time
	p := e.host.path("usb", "Docs/a.txt")
	fi, _ := os.Stat(p)
	os.WriteFile(p, []byte("ALPHA"), 0o644)
	os.Chtimes(p, fi.ModTime(), fi.ModTime())
	e.clk.add(time.Minute)
	if err := e.m.VerifyNow(v.ID, true); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	r := e.lastRun(v.ID)
	if r.Status != StatusDamaged || r.Verify.Damaged != 1 || r.Verify.Marked != 1 {
		t.Fatalf("verify of a damaged backup: %+v", r.Verify)
	}
	got, _ := e.m.Job(v.ID)
	if got.Health.Code != "damaged" {
		t.Errorf("health after damage = %+v", got.Health)
	}
	e.clk.add(time.Minute)
	if r := e.runNow(v.ID); r.Counts.Repaired != 1 {
		t.Errorf("the next run repaired %d files, want 1", r.Counts.Repaired)
	}
	if body, _ := e.host.read(t, "usb:/Docs/a.txt"); body != "alpha" {
		t.Errorf("repaired copy holds %q", body)
	}
	// The damage stays on record until a check finds the backup in order
	if got, _ := e.m.Job(v.ID); got.Health.Code != "damaged" {
		t.Errorf("health after the run = %+v", got.Health)
	}
	e.clk.add(time.Minute)
	if err := e.m.VerifyNow(v.ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if got, _ := e.m.Job(v.ID); got.Health.Code != "ok" || got.State.Damage != nil {
		t.Errorf("health after a clean check = %+v", got.Health)
	}
}

func TestUpdateAndRemove(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	e.runNow(v.ID)
	if err := e.m.SetPaused(v.ID, true); err != nil {
		t.Fatal(err)
	}

	j := v.Job
	j.Name = "Documents"
	j.Owner = "mallory" // ignored: the owner stays
	j.Paused = false    // ignored: SetPaused changes it
	j.Kind = KindSync
	j.Target = "usb:/Docs2"
	j.Settings.Exclude = []string{"*.tmp", "  "}
	got, err := e.m.Update(context.Background(), j)
	if err != nil {
		t.Fatal(err)
	}
	if got.Owner != "alice" || got.Name != "Documents" || got.Settings.Mode != "sync" || len(got.Settings.Exclude) != 1 || !got.Paused {
		t.Errorf("updated job %+v", got.Job)
	}
	// Moving back onto the mirror folder of another kind is refused
	j.Target = "usb:/Docs"
	if _, err := e.m.Update(context.Background(), j); err == nil || !strings.Contains(err.Error(), "mirror backup") {
		t.Errorf("Update onto a mirror folder as a sync = %v", err)
	}

	if err := e.m.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := e.m.Job(v.ID); ok {
		t.Error("the job is still there")
	}
	if runs, _ := e.m.Runs(v.ID, nil, 0); len(runs) != 0 {
		t.Errorf("history left: %d", len(runs))
	}
	if _, ok := e.host.read(t, "usb:/Docs/a.txt"); !ok {
		t.Error("removing the job removed the backup")
	}
	// A new job adopts the backup that is still there
	if _, err := e.m.Add(context.Background(), e.job("Again", "data:/Docs", "usb:/Docs")); err != nil {
		t.Errorf("adopting an existing backup: %v", err)
	}
}

func TestReopenKeepsJobs(t *testing.T) {
	h := newTestHost(t)
	dir := filepath.Join(t.TempDir(), "backup")
	h.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	open := func() *Manager {
		m, err := New(Options{DataDir: dir, Host: h, LockWait: time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := open()
	j := Job{Owner: "alice", Name: "Docs", Kind: KindMirror, Source: "data:/Docs", Target: "usb:/Docs", Schedule: Schedule{Type: ScheduleDaily, At: "02:00"}}
	v, err := m.Add(context.Background(), j)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.SetSettings(Settings{Workers: 3, Limit: 1 << 20}); err != nil {
		t.Fatal(err)
	}
	m.Close()
	m.Close() // twice is fine

	m = open()
	defer m.Close()
	got, ok := m.Job(v.ID)
	if !ok || got.Schedule.At != "02:00" || got.State.LastScheduled.IsZero() {
		t.Errorf("after reopening: %+v %v", got, ok)
	}
	if s := m.Settings(); s.Workers != 3 || s.Limit != 1<<20 {
		t.Errorf("settings after reopening: %+v", s)
	}
}

func TestCloseCancelsWaitingRun(t *testing.T) {
	e := newEnv(t)
	files := map[string]string{}
	for i := 0; i < 20; i++ {
		files[fmt.Sprintf("f%02d.txt", i)] = "x"
	}
	e.host.writeFiles(t, "data:/A", files)
	v := e.add(e.job("A", "data:/A", "usb:/A"))
	e.runNow(v.ID)
	os.RemoveAll(e.host.path("data", "A"))
	os.MkdirAll(e.host.path("data", "A"), 0o755)
	if err := e.m.RunNow(v.ID); err != nil {
		t.Fatal(err)
	}
	e.waitPending(v.ID)
	done := make(chan struct{})
	go func() { e.m.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("Close hung on a waiting run")
	}
	if err := e.m.RunNow(v.ID); !errors.Is(err, ErrClosed) {
		t.Errorf("RunNow after Close = %v", err)
	}
}

func TestHealth(t *testing.T) {
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	daily := Job{Schedule: Schedule{Type: ScheduleDaily, At: "02:00"}}
	manual := Job{Schedule: Schedule{Type: ScheduleManual}}
	ok := func(age time.Duration) JobState {
		return JobState{LastStatus: "ok", LastSuccess: now.Add(-age)}
	}
	cases := []struct {
		name string
		job  Job
		st   JobState
		code string
	}{
		{"never", daily, JobState{}, "never"},
		{"paused", Job{Paused: true}, ok(time.Hour), "paused"},
		{"fresh", daily, ok(5 * time.Hour), "ok"},
		{"late", daily, ok(50 * time.Hour), "late"},
		{"overdue", daily, ok(100 * time.Hour), "overdue"},
		{"manual is never late", manual, ok(1000 * time.Hour), "ok"},
		{"failed", daily, JobState{LastStatus: "failed", LastSuccess: now}, "failed"},
		{"stopped", daily, JobState{LastStatus: "stopped"}, "stopped"},
		{"file errors", daily, JobState{LastStatus: "errors", LastSuccess: now}, "fileErrors"},
		{"canceled first run", daily, JobState{LastStatus: "canceled"}, "noSuccess"},
		{"damaged", daily, JobState{LastStatus: StatusDamaged, LastSuccess: now}, "damaged"},
	}
	for _, c := range cases {
		if got := health(c.job, c.st, now); got.Code != c.code {
			t.Errorf("%s: health %+v, want %q", c.name, got, c.code)
		}
	}
}

func TestRunHistoryIsCapped(t *testing.T) {
	st, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < keptRuns+5; i++ {
		started := base.Add(time.Duration(i) * time.Minute)
		r := RunRecord{Key: started.Format("20060102T150405Z"), JobID: "j1", Started: started, Status: "ok"}
		if err := st.addRun(r); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.addRun(RunRecord{Key: "x", JobID: "j2", Started: base}); err != nil {
		t.Fatal(err)
	}
	runs, _ := st.runs("j1")
	if len(runs) != keptRuns {
		t.Fatalf("%d records kept, want %d", len(runs), keptRuns)
	}
	if want := base.Add(time.Duration(keptRuns+4) * time.Minute); !runs[0].Started.Equal(want) {
		t.Errorf("newest record %v, want %v", runs[0].Started, want)
	}
	all, _ := st.runs("")
	if len(all) != keptRuns+1 {
		t.Errorf("%d records in all, want %d", len(all), keptRuns+1)
	}
	if _, ok := st.run("j1", "../j2/x"); ok {
		t.Error("run() followed a key with a slash")
	}
}

func TestClearRuns(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	a := e.add(e.job("A", "data:/Docs", "usb:/A"))
	jb := e.job("B", "data:/Docs", "usb:/B")
	jb.Owner = "bob"
	b := e.add(jb)
	e.runNow(a.ID)
	e.runNow(a.ID)
	e.runNow(b.ID)

	tests := []struct {
		name     string
		drop     func(RunRecord) bool
		want     int // records cleared
		wantLeft int
	}{
		{"nothing matches", func(r RunRecord) bool { return r.Owner == "carol" }, 0, 3},
		{"one owner", func(r RunRecord) bool { return r.Owner == "alice" }, 2, 1},
		{"everything", nil, 1, 0},
	}
	for _, tt := range tests {
		n, err := e.m.ClearRuns(tt.drop)
		if err != nil {
			t.Fatalf("%s: %v", tt.name, err)
		}
		if n != tt.want {
			t.Errorf("%s: cleared %d, want %d", tt.name, n, tt.want)
		}
		left, _ := e.m.Runs("", nil, 0)
		if len(left) != tt.wantLeft {
			t.Errorf("%s: %d records left, want %d", tt.name, len(left), tt.wantLeft)
		}
	}
	// The job's health survives its history.
	if v, _ := e.m.Job(a.ID); v.Health.Code != "ok" {
		t.Errorf("health after clearing = %q, want ok", v.Health.Code)
	}
}

func TestVPathHelpers(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"user:/A", "user:/A", true},
		{"user:/A", "user:/a/B", true},
		{"user:/A/", "user:/AB", false},
		{"user:/", "user:/x", true},
		{"user:/x", "disk:/x", false},
		{"user://A//b", "user:/A/b/c", true},
	}
	for _, c := range cases {
		if got := overlaps(c.a, c.b); got != c.want {
			t.Errorf("overlaps(%q, %q) = %v", c.a, c.b, got)
		}
	}
	base := t.TempDir()
	a := filepath.Join(base, "A")
	inside := strings.ToLower(filepath.ToSlash(filepath.Join(base, "a", "b")))
	if !realOverlap(a, inside) || realOverlap(a, filepath.Join(base, "AB")) || realOverlap("", a) {
		t.Error("realOverlap")
	}
}

func TestRestoreTool(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	v := e.add(e.job("Docs", "data:/Docs", "usb:/Docs"))
	ctx := context.Background()

	if list, err := e.m.Tools(ctx, v.ID); err != nil || len(list) != 0 {
		t.Fatalf("Tools before copying = %v, %v", list, err)
	}
	if err := e.m.PutTool(ctx, v.ID, "arozbackup.exe", strings.NewReader("MZ"), 2); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "..", "a/b", `a\b`} {
		if err := e.m.PutTool(ctx, v.ID, bad, strings.NewReader("x"), 1); err == nil {
			t.Errorf("PutTool accepted the name %q", bad)
		}
	}
	list, err := e.m.Tools(ctx, v.ID)
	if err != nil || len(list) != 1 || list[0].Name != ToolsDir+"/arozbackup.exe" {
		t.Fatalf("Tools = %+v, %v", list, err)
	}
	// Runs leave the tool alone, even in mirror mode
	if r := e.runNow(v.ID); r.Status != "ok" || r.Counts.Removed != 0 {
		t.Errorf("run after copying the tool: %+v", r)
	}
	if _, ok := e.host.read(t, "usb:/Docs/"+ToolsDir+"/arozbackup.exe"); !ok {
		t.Error("the run removed the restore tool")
	}
	if err := e.m.PutTool(ctx, "nope", "x", strings.NewReader("x"), 1); !errors.Is(err, ErrNoJob) {
		t.Errorf("PutTool of an unknown job = %v", err)
	}
}
