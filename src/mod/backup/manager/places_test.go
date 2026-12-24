package manager

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// linkDir makes link lead to the folder target, with a junction on Windows,
// where symbolic links need special rights.
func linkDir(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	err := os.Symlink(target, link)
	if err != nil && runtime.GOOS == "windows" {
		err = exec.Command("cmd", "/c", "mklink", "/J", link, target).Run()
	}
	if err != nil {
		t.Skipf("no links here: %v", err)
	}
}

// perUserHost keeps a folder per user on the drives named in perUser.
type perUserHost struct {
	*testHost
	perUser map[string]bool
}

func (h perUserHost) PerUser(vpath string) bool { return h.perUser[driveOf(vpath)] }

func (h perUserHost) Resolve(owner, vpath string) (Location, error) {
	loc, err := h.testHost.Resolve(owner, vpath)
	if err == nil && h.PerUser(vpath) {
		_, rest, _ := strings.Cut(cleanVPath(vpath), ":/")
		loc.Folder.Local = h.path(driveOf(vpath), "users/"+owner+"/"+rest)
	}
	return loc, err
}

func TestRealOverlapThroughLinks(t *testing.T) {
	base := t.TempDir()
	p := func(s string) string { return filepath.Join(base, filepath.FromSlash(s)) }
	linkDir(t, p("data/docs"), p("way/link"))
	for _, c := range []struct {
		a, b string
		want bool
	}{
		{"way/link", "data/docs", true},
		{"way/link/sub/not there yet", "data/docs", true},
		{"way/link", "data", true},
		{"way/link/x", "data/docs/x/y", true},
		{"way/link", "data/other", false},
		{"way", "data", false},
		{"data/docs", "data/docs2", false},
	} {
		if got := realOverlap(p(c.a), p(c.b)); got != c.want {
			t.Errorf("realOverlap(%s, %s) = %v", c.a, c.b, got)
		}
		if got := realOverlap(p(c.b), p(c.a)); got != c.want {
			t.Errorf("realOverlap(%s, %s) = %v", c.b, c.a, got)
		}
	}
}

func TestCheckVPath(t *testing.T) {
	for p, ok := range map[string]bool{
		"data:/": true, "data:/Docs": true, "data:/a..b/..c": true, "data:/Docs/.hidden": true,
		"": false, "Docs": false, ":/Docs": false, "data:/..": false, "data:/Docs/../x": false, `data:/Docs\..\x`: false,
		"data:/Docs ": false, " data:/Docs": false, "data:/a\x00b": false, "data:/" + strings.Repeat("x", maxPathLength): false,
	} {
		if err := checkVPath(p); (err == nil) != ok {
			t.Errorf("checkVPath(%.40q) = %v", p, err)
		}
	}
}

// Paths that hide where they lead are refused wherever one is given.
func TestHiddenPathsAreRefused(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	ctx := context.Background()
	for _, j := range []Job{
		e.job("source", "data:/x/../Docs", "usb:/B"),
		e.job("target", "data:/Docs", "data:/x/../Docs/B"),
	} {
		if _, err := e.m.Add(ctx, j); err == nil {
			t.Errorf("%s: a path with .. was accepted", j.Name)
		}
	}
	v := e.add(e.job("Docs", "data:/Docs", "usb:/B"))
	if _, err := e.m.AddCopy(ctx, v.ID, Copy{Target: "usb:/x/../B/C", Schedule: Schedule{Type: ScheduleManual}}); err == nil {
		t.Error("a copy to a path with .. was accepted")
	}
}

// The same folder reached by a link is the same folder.
func TestTargetThroughLink(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	linkDir(t, e.host.path("data", "Docs/sub"), e.host.path("usb", "Link"))
	ctx := context.Background()
	if _, err := e.m.Add(ctx, e.job("loop", "data:/Docs", "usb:/Link")); err == nil {
		t.Error("a backup into its own source, through a link, was accepted")
	}
	e.add(e.job("first", "data:/Docs", "usb:/Mirror"))
	linkDir(t, e.host.path("usb", "Mirror"), e.host.path("other", "Same"))
	e.host.writeFiles(t, "data:/Pics", files(2))
	if _, err := e.m.Add(ctx, e.job("second", "data:/Pics", "other:/Same")); err == nil || !strings.Contains(err.Error(), `"first"`) {
		t.Errorf("a second backup into the same folder: %v", err)
	}
}

// Users' folders on a drive with a folder per user have the same path, but
// are not the same; on other drives they are, and names stay private.
func TestFoldersOfOtherUsers(t *testing.T) {
	e := newEnv(t)
	e.m.host = perUserHost{e.host, map[string]bool{"user": true}}
	e.host.writeFiles(t, "data:/Docs", files(2))
	ctx := context.Background()
	e.add(e.job("Alice's secret", "data:/Docs", "user:/Backup"))
	bob := func(target string) Job {
		j := e.job("Bob's", "data:/Docs", target)
		j.Owner = "bob"
		return j
	}
	v, err := e.m.Add(ctx, bob("user:/Backup"))
	if err != nil {
		t.Fatalf("bob cannot use a folder of his own: %v", err)
	}
	e.add(e.job("Alice's other", "data:/Docs", "usb:/Shared"))
	check := func(what string, err error) {
		t.Helper()
		if err == nil || strings.Contains(err.Error(), "Alice") || !strings.Contains(err.Error(), "another user") {
			t.Errorf("%s: %v", what, err)
		}
	}
	_, err = e.m.Add(ctx, bob("usb:/Shared"))
	check("a backup", err)
	_, err = e.m.AddCopy(ctx, v.ID, Copy{Target: "usb:/Shared", Schedule: Schedule{Type: ScheduleManual}})
	check("a copy", err)
}

func TestRestoreIntoBackupsIsRefused(t *testing.T) {
	e := versionedEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	v := e.add(e.versionedJob("Docs", "data:/Docs", "usb:/Repo", false))
	e.add(e.job("Mirror", "data:/Docs", "usb:/Mirror"))
	e.runNow(v.ID)
	linkDir(t, e.host.path("usb", "Mirror"), e.host.path("data", "Way"))
	snap := e.snapshots(v.ID)[0].ID.String()
	for to, ok := range map[string]bool{
		"usb:/Repo": false, "usb:/Repo/x": false, "usb:/Mirror/sub": false, "data:/Way/sub": false, "data:/x/../y": false, "data:/Back": true,
	} {
		err := e.m.RestoreNow(v.ID, RestoreRequest{Snapshot: snap, To: to, User: "alice"})
		if (err == nil) != ok {
			t.Errorf("restore to %s: %v", to, err)
		}
		e.waitIdle(v.ID)
	}
}

// A clock that was years ahead must not stop everything until then.
func TestClockWasAhead(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	right := e.clk.now()
	e.clk.add(3 * 365 * 24 * time.Hour)
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Schedule = Schedule{Type: ScheduleDaily, At: "02:00"}
	j.Checks = Checks{DrillDays: 7}
	v := e.add(j)
	v = e.addCopy(v.ID, Copy{Target: "usb:/Copy", Schedule: Schedule{Type: ScheduleDaily, At: "03:00"}})
	e.tick(24*time.Hour, v.ID)
	e.tick(2*time.Hour, v.ID)
	runs := len(e.runsOf(v.ID, TaskBackup))
	if runs == 0 {
		t.Fatal("no scheduled run")
	}
	e.clk.add(right.Sub(e.clk.now())) // the clock is put right
	if got, _ := e.m.Job(v.ID); got.Health.Age != 0 {
		t.Errorf("age of the last backup: %v", got.Health.Age)
	}
	for range clockChecks {
		e.tick(time.Minute, v.ID)
	}
	got, _ := e.m.Job(v.ID)
	if got.Next.Sub(e.clk.now()) > 24*time.Hour || got.Copies[0].Next.Sub(e.clk.now()) > 24*time.Hour {
		t.Errorf("next run %v, next copy %v, now %v", got.Next, got.Copies[0].Next, e.clk.now())
	}
	e.tick(24*time.Hour, v.ID)
	if n := len(e.runsOf(v.ID, TaskBackup)); n != runs+1 {
		t.Errorf("%d runs a day after the clock was put right, want %d", n, runs+1)
	}
	drills := len(e.runsOf(v.ID, TaskDrill))
	e.tick(7*24*time.Hour, v.ID)
	for range 3 {
		e.tick(time.Minute, v.ID)
	}
	if n := len(e.runsOf(v.ID, TaskDrill)); n != drills+1 {
		t.Errorf("%d restore tests a week later, want %d", n, drills+1)
	}
}

// A small computer starts with a clock that is far behind. That must not
// touch the schedules once it has the time.
func TestClockIsBehindAtStart(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "data:/Docs", files(2))
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Schedule = Schedule{Type: ScheduleDaily, At: "02:00"}
	v := e.add(j)
	e.runNow(v.ID)
	before, _ := e.m.Job(v.ID)
	right := e.clk.now()
	e.clk.add(-20 * 365 * 24 * time.Hour)
	for range clockChecks - 1 {
		e.tick(time.Minute, v.ID)
	}
	e.clk.add(right.Sub(e.clk.now()))
	e.tick(time.Minute, v.ID)
	after, _ := e.m.Job(v.ID)
	if !after.Next.Equal(before.Next) || !after.State.LastSuccess.Equal(before.State.LastSuccess) || len(e.runsOf(v.ID, TaskBackup)) != 1 {
		t.Errorf("next %v, was %v; last success %v, was %v", after.Next, before.Next, after.State.LastSuccess, before.State.LastSuccess)
	}
}

// Changes in a folder that is reached through a link are followed.
func TestLiveThroughLink(t *testing.T) {
	e, fw := liveEnv(t)
	e.host.writeFiles(t, "disk:/Real", files(2))
	linkDir(t, e.host.path("disk", "Real"), e.host.path("data", "Docs"))
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Schedule = Schedule{Type: ScheduleLive, At: "02:00"}
	v := e.add(j)
	e.runNow(v.ID)
	w := fw.active(e.host.path("data", "Docs"))
	if w == nil {
		t.Fatal("not watched")
	}
	for i, dir := range []string{realFolder(e.host.path("disk", "Real")), e.host.path("data", "Docs")} {
		w.changed(filepath.Join(dir, "new.txt"))
		if got, _ := e.m.Job(v.ID); got.Live == nil || got.Live.Pending != 1 {
			t.Errorf("%d: a change in %s was not noted: %+v", i, dir, got.Live)
		}
	}
	w.changed(filepath.Join(e.host.path("disk", "Elsewhere"), "x"))
	if got, _ := e.m.Job(v.ID); got.Live.Pending != 1 {
		t.Errorf("a change elsewhere counts: %+v", got.Live)
	}
}
