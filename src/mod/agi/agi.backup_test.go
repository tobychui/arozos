package agi

import (
	"errors"
	"strings"
	"testing"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
)

// fakeBackups is a Backup Center with two backups of the test user.
type fakeBackups struct {
	started []string
	limit   int
	all     bool
}

var errFakeNoJob = errors.New("no such backup")

func (f *fakeBackups) Jobs(username string, all bool) (interface{}, error) {
	f.all = all
	return []map[string]interface{}{{"id": "a1", "name": "Photos", "owner": username}, {"id": "b2", "name": "Docs", "owner": username}}, nil
}

func (f *fakeBackups) Job(username, id string) (interface{}, error) {
	if id != "a1" {
		return nil, errFakeNoJob
	}
	return map[string]interface{}{"id": "a1", "name": "Photos", "health": map[string]string{"level": "ok"}}, nil
}

func (f *fakeBackups) Start(username, id, task string) error {
	if id != "a1" {
		return errFakeNoJob
	}
	f.started = append(f.started, task+":"+id)
	return nil
}

func (f *fakeBackups) Runs(username, id string, limit int) (interface{}, error) {
	f.limit = limit
	return []map[string]interface{}{{"status": "ok"}}, nil
}

func (f *fakeBackups) Snapshots(username, id string) (interface{}, error) {
	if id == "b2" {
		return nil, errors.New("only versioned backups keep snapshots")
	}
	return []map[string]interface{}{{"id": "s1"}, {"id": "s2"}}, nil
}

func (f *fakeBackups) Status(username string) (interface{}, error) {
	return map[string]int{"jobs": 2, "ok": 1, "failing": 1}, nil
}

func newBackupTestVM(t *testing.T, withUser bool) (*otto.Otto, *fakeBackups) {
	t.Helper()
	f := &fakeBackups{}
	g := minimalGateway()
	g.Option.BackupProvider = f
	vm := otto.New()
	payload := &static.AgiLibInjectionPayload{VM: vm}
	if withUser {
		payload.User, _ = newFsTestUser(t)
	}
	g.injectBackupLibFunctions(payload)
	return vm, f
}

func TestBackupLibFunctions(t *testing.T) {
	vm, _ := newBackupTestVM(t, true)
	for _, fn := range []string{"jobs", "job", "run", "verify", "pause", "resume", "runs", "snapshots", "status"} {
		if got := runString(t, vm, `typeof backup.`+fn); got != "function" {
			t.Errorf("backup.%s is %q, want a function", fn, got)
		}
	}
}

func TestBackupLibCalls(t *testing.T) {
	vm, f := newBackupTestVM(t, true)
	cases := []struct{ script, want string }{
		{`backup.jobs().length`, "2"},
		{`backup.jobs()[1].name`, "Docs"},
		{`backup.job("a1").health.level`, "ok"},
		{`backup.run("a1")`, "true"},
		{`backup.verify("a1")`, "true"},
		{`backup.pause("a1") && backup.resume("a1")`, "true"},
		{`backup.runs("a1")[0].status`, "ok"},
		{`backup.snapshots("a1").length`, "2"},
		{`backup.status().failing`, "1"},
	}
	for _, c := range cases {
		if got := runString(t, vm, c.script); got != c.want {
			t.Errorf("%s = %q, want %q", c.script, got, c.want)
		}
	}
	if strings.Join(f.started, ",") != "backup:a1,verify:a1,pause:a1,resume:a1" {
		t.Errorf("started %v", f.started)
	}
	if f.limit != 20 {
		t.Errorf("default limit %d, want 20", f.limit)
	}
	runString(t, vm, `backup.runs("a1", 5000)`)
	if f.limit != backupMaxRuns {
		t.Errorf("limit %d, want it capped at %d", f.limit, backupMaxRuns)
	}
	runString(t, vm, `backup.jobs(true)`)
	if !f.all {
		t.Error("backup.jobs(true) did not ask for all backups")
	}
}

func TestBackupLibErrors(t *testing.T) {
	vm, _ := newBackupTestVM(t, true)
	cases := []struct{ script, want string }{
		{`backup.job("zz")`, "no such backup"},
		{`backup.run("")`, "give the id"},
		{`backup.snapshots("b2")`, "only versioned"},
	}
	for _, c := range cases {
		got := runString(t, vm, `try { `+c.script+`; "no error" } catch (e) { e.name + ": " + e.message }`)
		if !strings.HasPrefix(got, errNameBackup+": ") || !strings.Contains(got, c.want) {
			t.Errorf("%s threw %q, want a %s about %q", c.script, got, errNameBackup, c.want)
		}
	}
	// A script without a user (init.agi) gets nothing.
	anon, _ := newBackupTestVM(t, false)
	got := runString(t, anon, `try { backup.jobs(); "no error" } catch (e) { e.name }`)
	if got != errNameBackup {
		t.Errorf("backup.jobs() without a user: %q", got)
	}
}
