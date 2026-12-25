package manager

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
)

func (e *env) addCopy(jobID string, c Copy) JobView {
	e.t.Helper()
	v, err := e.m.AddCopy(context.Background(), jobID, c)
	if err != nil {
		e.t.Fatalf("AddCopy: %v", err)
	}
	return v
}

func (e *env) copyView(jobID string) CopyView {
	e.t.Helper()
	v, _ := e.m.Job(jobID)
	if len(v.Copies) == 0 {
		e.t.Fatal("the job has no copy")
	}
	return v.Copies[0]
}

func TestCopyValidation(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "a"})
	e.host.writeFiles(t, "user:/Docs", map[string]string{"b.txt": "b"})
	v := e.add(e.job("Photos", "user:/Photos", "usb:/Backup"))
	e.add(e.job("Other", "user:/Docs", "nas:/Other"))
	after := Schedule{Type: ScheduleAfter}
	for _, c := range []struct {
		target string
		want   string
	}{
		{"usb:/Backup", "must not be inside"},
		{"usb:/Backup/sub", "must not be inside"},
		{"user:/Photos/copy", "must not be inside"},
		{"nas:/Other", "already used"},
		{"nothing", "not a path"},
	} {
		_, err := e.m.AddCopy(context.Background(), v.ID, Copy{Target: c.target, Schedule: after})
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("copy to %s: %v, want %q", c.target, err, c.want)
		}
	}
	e.host.writeFiles(t, "nas:/Full", map[string]string{"x.txt": "x"})
	if _, err := e.m.AddCopy(context.Background(), v.ID, Copy{Target: "nas:/Full", Schedule: after}); err == nil || !strings.Contains(err.Error(), "already has files") {
		t.Errorf("copy into a folder with files: %v", err)
	}
	j := e.job("After", "user:/Docs", "usb:/After")
	j.Schedule = after
	if _, err := e.m.Add(context.Background(), j); err == nil {
		t.Error("a job took the schedule of copies")
	}
	for i := 0; i < maxCopies; i++ {
		e.addCopy(v.ID, Copy{Target: "nas:/Copy" + string(rune('A'+i)), Schedule: after})
	}
	if _, err := e.m.AddCopy(context.Background(), v.ID, Copy{Target: "nas:/CopyZ", Schedule: after}); err == nil {
		t.Error("a job took more copies than allowed")
	}
	// A job's edit form knows nothing of copies; they stay.
	got, _ := e.m.Job(v.ID)
	got.Job.Copies = nil
	if upd, err := e.m.Update(context.Background(), got.Job); err != nil || len(upd.Copies) != maxCopies {
		t.Errorf("Update dropped the copies: %v %d", err, len(upd.Copies))
	}
}

func TestMirrorCopy(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a", "trip/b.jpg": "photo b"})
	v := e.add(e.job("Photos", "user:/Photos", "usb:/Backup"))
	e.addCopy(v.ID, Copy{Target: "nas:/Copy", Schedule: Schedule{Type: ScheduleAfter}})

	// The copy follows each backup on its own.
	if rec := e.runNow(v.ID); rec.Task != TaskCopy || rec.Status != "ok" || rec.Target != "nas:/Copy" || rec.Counts.Copied != 2 {
		t.Fatalf("copy after the backup: %+v %s", rec, rec.Error)
	}
	if got, ok := e.host.read(t, "nas:/Copy/trip/b.jpg"); !ok || got != "photo b" {
		t.Errorf("the copy holds %q", got)
	}
	cv := e.copyView(v.ID)
	if cv.State.LastStatus != "ok" || cv.State.Due || cv.Health.Level != "ok" {
		t.Errorf("copy state %+v health %+v", cv.State, cv.Health)
	}
	runs, _ := e.m.Runs(v.ID, nil, 0)
	if len(runs) != 2 || runs[1].Task != TaskBackup {
		t.Fatalf("runs %+v", runs)
	}
	if v2, _ := e.m.Job(v.ID); v2.State.LastRun != runs[1].Key {
		t.Error("a copy run became the job's last run")
	}

	// A file lost from the backup, and from the folder too, comes back from
	// the copy.
	os.Remove(e.host.path("usb", "Backup/a.jpg"))
	os.Remove(e.host.path("user", "Photos/a.jpg"))
	if err := e.m.RepairNow(v.ID); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	rec := e.lastRun(v.ID)
	if rec.Fix == nil || rec.Fix.Fetched != 1 || rec.Fix.From != "nas:/Copy" || !rec.Fix.Clean() {
		t.Fatalf("repair from the copy: %+v %s", rec.Fix, rec.Error)
	}
	if got, _ := e.host.read(t, "usb:/Backup/a.jpg"); got != "photo a" {
		t.Errorf("repaired file holds %q", got)
	}

	// A copy whose drive is gone waits for it.
	e.host.set(e.host.unplugged, "nas", true)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"c.jpg": "photo c"})
	e.runNow(v.ID)
	if cv := e.copyView(v.ID); !cv.Waiting || !cv.State.Due || cv.Health.Code != "waitTarget" {
		t.Fatalf("copy with its drive gone: %+v", cv)
	}
	if jv, _ := e.m.Job(v.ID); jv.Health.Code != "copyWaitTarget" {
		t.Errorf("the job's health does not mention its copy: %+v", jv.Health)
	}
	e.host.set(e.host.unplugged, "nas", false)
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if got, _ := e.host.read(t, "nas:/Copy/c.jpg"); got != "photo c" || e.copyView(v.ID).State.Due {
		t.Errorf("the copy did not catch up: %q", got)
	}

	// Removing the copy leaves its files.
	if err := e.m.RemoveCopy(v.ID, cv.ID); err != nil {
		t.Fatal(err)
	}
	if jv, _ := e.m.Job(v.ID); len(jv.Copies) != 0 || len(jv.State.Copies) != 0 {
		t.Errorf("copy still listed: %+v", jv.Copies)
	}
	if _, ok := e.host.read(t, "nas:/Copy/c.jpg"); !ok {
		t.Error("removing a copy deleted its files")
	}
}

func TestVersionedCopy(t *testing.T) {
	ctx := context.Background()
	e := versionedEnv(t)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a", "trip/b.jpg": "photo b"})
	j := e.versionedJob("Photos", "user:/Photos", "usb:/Backup", true)
	j.Versioned.Recovery = 0 // so a repair needs the copy
	v := e.add(j)
	e.runNow(v.ID)
	e.addCopy(v.ID, Copy{Target: "nas:/Copy", Schedule: Schedule{Type: ScheduleManual}})
	if err := e.m.RunCopy(v.ID, e.copyView(v.ID).ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	rec := e.lastRun(v.ID)
	if rec.Task != TaskCopy || rec.Status != "ok" || rec.Replica == nil || !rec.Replica.Created || rec.Replica.Snapshots != 1 {
		t.Fatalf("first copy: %+v %+v %s", rec, rec.Replica, rec.Error)
	}
	// The same passphrase opens the copy.
	s, err := local.Open(e.host.path("nas", "Copy"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	cp, err := repo.Open(ctx, s)
	if err != nil || cp.ID() != jobRepoID(t, e, v.ID) {
		t.Fatalf("copy repository: %v", err)
	}
	if err := cp.Unlock(ctx, crypto.Secret{Passphrase: "correct horse"}, ""); err != nil {
		t.Errorf("the copy does not open with the backup's passphrase: %v", err)
	}

	// A pack lost from the backup comes back from the copy.
	var packs []string
	b, _ := local.Open(e.host.path("usb", "Backup"))
	b.List(ctx, ".arozbackup/data/", func(i backend.Info) error { packs = append(packs, i.Name); return nil })
	b.Close()
	if len(packs) == 0 {
		t.Fatal("no packs in the backup")
	}
	os.Remove(filepath.Join(e.host.path("usb", "Backup"), filepath.FromSlash(packs[0])))
	if err := e.m.RepairNow(v.ID); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	rec = e.lastRun(v.ID)
	if rec.Fix == nil || rec.Fix.Fetched != 1 || rec.Fix.From != "nas:/Copy" || !rec.Fix.Clean() {
		t.Fatalf("repair from the copy: %+v %s", rec.Fix, rec.Error)
	}

	// A check reads all of the copy.
	if err := e.m.RunCopy(v.ID, e.copyView(v.ID).ID, true); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if rec = e.lastRun(v.ID); rec.Replica == nil || rec.Replica.Checked == 0 || rec.Status != "ok" {
		t.Errorf("check of the copy: %+v %s", rec.Replica, rec.Error)
	}
}

// jobRepoID is the id of the repository a job backs up into, for comparing
// with its copies.
func jobRepoID(t *testing.T, e *env, jobID string) string {
	t.Helper()
	rp, release, err := e.m.Repository(context.Background(), jobID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	return rp.ID()
}

func TestCopySchedules(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a"})
	v := e.add(e.job("Photos", "user:/Photos", "usb:/Backup"))
	e.runNow(v.ID)

	// Daily at three: due once the clock passes it.
	e.clk.t = time.Date(2026, 12, 14, 10, 0, 0, 0, time.Local)
	e.addCopy(v.ID, Copy{Target: "nas:/Daily", Schedule: Schedule{Type: ScheduleDaily, At: "03:00"}})
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if _, ok := e.host.read(t, "nas:/Daily/a.jpg"); ok {
		t.Fatal("a daily copy ran before its time")
	}
	e.clk.add(18 * time.Hour)
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if _, ok := e.host.read(t, "nas:/Daily/a.jpg"); !ok {
		t.Fatal("the daily copy did not run")
	}
	if cv := e.copyView(v.ID); cv.Next.IsZero() || !cv.Next.After(e.clk.now()) {
		t.Errorf("next copy %v", cv.Next)
	}

	// When connected: runs as the drive appears.
	e.host.set(e.host.unplugged, "stick", true)
	jv, err := e.m.AddCopy(context.Background(), v.ID, Copy{Target: "stick:/Copy", Schedule: Schedule{Type: ScheduleConnected}})
	if err == nil {
		t.Fatalf("a copy on a missing drive was made: %+v", jv)
	}
	e.host.set(e.host.unplugged, "stick", false)
	e.addCopy(v.ID, Copy{Target: "stick:/Copy", Schedule: Schedule{Type: ScheduleConnected}})
	e.host.set(e.host.unplugged, "stick", true)
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	e.host.set(e.host.unplugged, "stick", false)
	e.m.CheckSchedules()
	e.waitIdle(v.ID)
	if _, ok := e.host.read(t, "stick:/Copy/a.jpg"); !ok {
		t.Fatal("the copy did not run when its drive appeared")
	}
	if rec := e.lastRun(v.ID); rec.Trigger != TriggerConnected || rec.Task != TaskCopy {
		t.Errorf("connected copy run %+v", rec)
	}
}
