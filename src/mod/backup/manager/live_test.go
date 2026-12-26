package manager

import (
	"context"
	"errors"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeWatcher stands in for the system's change notifications.
type fakeWatcher struct {
	mu      sync.Mutex
	watches map[string]*fakeWatch // by folder
	fail    error
}

type fakeWatch struct {
	w       *fakeWatcher
	dir     string
	changed func(string)
	lost    func()
	closed  bool
}

func (f *fakeWatcher) watch(dir string, changed func(string), lost func()) (io.Closer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return nil, f.fail
	}
	fw := &fakeWatch{w: f, dir: dir, changed: changed, lost: lost}
	f.watches[dir] = fw
	return fw, nil
}

func (fw *fakeWatch) Close() error {
	fw.w.mu.Lock()
	fw.closed = true
	if fw.w.watches[fw.dir] == fw {
		delete(fw.w.watches, fw.dir)
	}
	fw.w.mu.Unlock()
	return nil
}

func (f *fakeWatcher) active(dir string) *fakeWatch {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.watches[realFolder(dir)]
}

func liveEnv(t *testing.T) (*env, *fakeWatcher) {
	e := newEnv(t)
	fw := &fakeWatcher{watches: map[string]*fakeWatch{}}
	e.m.opts.Watch = fw.watch
	return e, fw
}

// change writes files and tells the watch about them.
func (e *env) change(fw *fakeWatcher, vdir string, files map[string]string) {
	e.t.Helper()
	e.host.writeFiles(e.t, vdir, files)
	drive, rest, _ := strings.Cut(vdir, ":/")
	w := fw.active(e.host.path(drive, rest))
	if w == nil {
		e.t.Fatalf("%s is not watched", vdir)
	}
	for name := range files {
		w.changed(filepath.Join(e.host.path(drive, rest), filepath.FromSlash(name)))
	}
}

func (e *env) settle(id string) RunRecord {
	e.t.Helper()
	e.clk.add(2 * time.Minute)
	e.m.CheckSchedules()
	e.waitIdle(id)
	return e.lastRun(id)
}

func TestLiveJob(t *testing.T) {
	e, fw := liveEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a/one.txt": "1", "b/two.txt": "2", "c/deep/three.txt": "3"})
	j := e.job("Docs", "user:/Docs", "usb:/Backup")
	j.Schedule = Schedule{Type: ScheduleLive, At: "03:00"}
	v := e.add(j)
	dir := e.host.path("user", "Docs")
	if fw.active(dir) == nil {
		t.Fatal("adding a live job did not start watching its folder")
	}
	if v.Live == nil || !v.Live.Watching {
		t.Errorf("live view %+v", v.Live)
	}
	if rec := e.runNow(v.ID); rec.Partial || rec.Status != "ok" {
		t.Fatalf("first run: %+v", rec)
	}

	// Changes run once they settle, and only look at what changed.
	e.change(fw, "user:/Docs", map[string]string{"a/new.txt": "new"})
	if jv, _ := e.m.Job(v.ID); jv.Live.Pending != 1 {
		t.Errorf("pending changes %+v", jv.Live)
	}
	e.clk.add(10 * time.Second)
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if rec := e.lastRun(v.ID); rec.Trigger == TriggerLive {
		t.Fatal("a live run started before the changes settled")
	}
	rec := e.settle(v.ID)
	if rec.Trigger != TriggerLive || !rec.Partial || rec.Counts.Copied != 1 || rec.Status != "ok" {
		t.Fatalf("live run: %+v %s", rec, rec.Error)
	}
	if got, _ := e.host.read(t, "usb:/Backup/a/new.txt"); got != "new" {
		t.Errorf("live run copied %q", got)
	}
	first := rec.Key

	// A second quiet run the same day joins the first record.
	e.change(fw, "user:/Docs", map[string]string{"b/two.txt": "two", "b/more.txt": "more"})
	rec = e.settle(v.ID)
	if rec.Key != first || rec.Merged != 2 || rec.Counts.Copied != 2 || rec.Counts.Replaced != 1 {
		t.Errorf("merged live record: %+v", rec)
	}
	if runs, _ := e.m.Runs(v.ID, nil, 0); len(runs) != 2 {
		t.Errorf("%d run records, want 2", len(runs))
	}

	// Lost events make the next live run compare everything.
	e.host.writeFiles(t, "user:/Docs", map[string]string{"c/deep/three.txt": "three"})
	fw.active(dir).lost()
	rec = e.settle(v.ID)
	if rec.Trigger != TriggerLive || rec.Partial || rec.Counts.Replaced != 1 {
		t.Errorf("live run after lost events: %+v", rec)
	}

	// The daily full run still comes.
	if next := e.m.jobView(v.ID).Next; next.Hour() != 3 {
		t.Errorf("next full run at %v", next)
	}

	// Pausing stops the watch, resuming starts it again.
	if err := e.m.SetPaused(v.ID, true); err != nil {
		t.Fatal(err)
	}
	if fw.active(dir) != nil {
		t.Error("a paused job is still watched")
	}
	if err := e.m.SetPaused(v.ID, false); err != nil {
		t.Fatal(err)
	}
	if fw.active(dir) == nil {
		t.Error("resuming did not watch again")
	}
	if err := e.m.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	if fw.active(dir) != nil {
		t.Error("a removed job is still watched")
	}
}

func (m *Manager) jobView(id string) JobView {
	v, _ := m.Job(id)
	return v
}

func TestLiveJobRules(t *testing.T) {
	e, fw := liveEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	live := Schedule{Type: ScheduleLive, At: "03:00"}

	vj := e.versionedJob("Versions", "user:/Docs", "usb:/Versions", false)
	vj.Schedule = live
	if _, err := e.m.Add(context.Background(), vj); err == nil {
		t.Error("a versioned job took the live schedule")
	}
	bad := e.job("Bad", "user:/Docs", "usb:/Bad")
	bad.Schedule = Schedule{Type: ScheduleLive}
	if _, err := e.m.Add(context.Background(), bad); err == nil {
		t.Error("a live job without the time of its full run was taken")
	}

	// Without notifications there is no live schedule.
	e.m.opts.Watch = nil
	j := e.job("Docs", "user:/Docs", "usb:/Backup")
	j.Schedule = live
	if _, err := e.m.Add(context.Background(), j); !errors.Is(err, ErrLiveUnsupported) {
		t.Errorf("live job without notifications: %v", err)
	}

	// A watch that cannot start shows on the job and is tried again.
	e.m.opts.Watch = fw.watch
	fw.fail = errors.New("the system's limit of watched folders is reached")
	v := e.add(j)
	if v.Live == nil || v.Live.Error == "" || v.Health.Code != "liveOff" {
		t.Fatalf("failed watch: %+v %+v", v.Live, v.Health)
	}
	fw.mu.Lock()
	fw.fail = nil
	fw.mu.Unlock()
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if jv := e.m.jobView(v.ID); jv.Live.Error != "" || !jv.Live.Watching {
		t.Errorf("watch not tried again: %+v", jv.Live)
	}

	// Moving the job to a daily schedule stops the watch.
	j = e.m.jobView(v.ID).Job
	j.Schedule = Schedule{Type: ScheduleDaily, At: "03:00"}
	if _, err := e.m.Update(context.Background(), j); err != nil {
		t.Fatal(err)
	}
	if fw.active(e.host.path("user", "Docs")) != nil {
		t.Error("a daily job is still watched")
	}
}

// Copies that follow each backup follow the full runs of a live job, not
// every change.
func TestLiveJobCopies(t *testing.T) {
	e, fw := liveEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	j := e.job("Docs", "user:/Docs", "usb:/Backup")
	j.Schedule = Schedule{Type: ScheduleLive, At: "03:00"}
	v := e.add(j)
	e.runNow(v.ID)
	e.addCopy(v.ID, Copy{Target: "nas:/Copy", Schedule: Schedule{Type: ScheduleAfter}})
	e.change(fw, "user:/Docs", map[string]string{"b.txt": "b"})
	if rec := e.settle(v.ID); !rec.Partial {
		t.Fatalf("live run %+v", rec)
	}
	if cv := e.copyView(v.ID); cv.State.Due || cv.State.LastRun != "" {
		t.Errorf("a live run started the copy: %+v", cv.State)
	}
	if rec := e.runNow(v.ID); rec.Task != TaskCopy {
		t.Errorf("the copy did not follow a full run: %+v", rec)
	}
}
