package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

func init() { lockWait = time.Millisecond }

// cliEnv is a source folder and a mirror target, kept up to date through
// the library as ArozOS does; the command only reads and repairs it.
type cliEnv struct {
	t        *testing.T
	src, dst string
}

func newCLIEnv(t *testing.T, label string) *cliEnv {
	t.Helper()
	e := &cliEnv{t: t, src: t.TempDir(), dst: t.TempDir()}
	tree, err := local.Open(e.dst)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	if _, err := mirror.Create(context.Background(), tree, mirror.DefaultSettings(mirror.ModeMirror), mirror.CreateOptions{Label: label}); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *cliEnv) write(rel, content string) {
	e.t.Helper()
	p := filepath.Join(e.src, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		e.t.Fatal(err)
	}
}

func (e *cliEnv) remove(rel string) {
	e.t.Helper()
	if err := os.Remove(filepath.Join(e.src, filepath.FromSlash(rel))); err != nil {
		e.t.Fatal(err)
	}
}

func (e *cliEnv) read(rel string) string {
	data, err := os.ReadFile(filepath.Join(e.dst, filepath.FromSlash(rel)))
	if err != nil {
		return "<" + err.Error() + ">"
	}
	return string(data)
}

// backup runs the mirror job through the library.
func (e *cliEnv) backup() (*mirror.Result, error) {
	e.t.Helper()
	ctx := context.Background()
	tree, err := local.Open(e.dst)
	if err != nil {
		e.t.Fatal(err)
	}
	defer tree.Close()
	src, err := localdir.Open(e.src)
	if err != nil {
		e.t.Fatal(err)
	}
	defer src.Close()
	tg, err := mirror.Open(ctx, tree)
	if err != nil {
		e.t.Fatal(err)
	}
	return tg.Run(ctx, src, &backup.Options{LockWait: time.Millisecond}, mirror.RunOptions{Source: e.src})
}

func (e *cliEnv) mustBackup() *mirror.Result {
	e.t.Helper()
	r, err := e.backup()
	if err != nil || r.Status != mirror.StatusOK {
		e.t.Fatalf("backup = %v, %+v", err, r)
	}
	return r
}

func TestLockedLocation(t *testing.T) {
	e := newCLIEnv(t, "")
	e.write("a.txt", "a")
	e.mustBackup()
	tree, _ := local.Open(e.dst)
	defer tree.Close()
	l, err := lock.Acquire(context.Background(), tree, lock.Options{Op: "test", Settle: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if code, _, errOut := runCLI("mirror", "verify", "-mark", e.dst); code != exitLocked || !strings.Contains(errOut, "test on") {
		t.Fatalf("verify -mark while locked = %d, %s", code, errOut)
	}
	if code, _, _ := runCLI("mirror", "verify", e.dst); code != exitOK {
		t.Fatalf("a read-only verify must not need the lock: %d", code)
	}
	code, out, _ := runCLI("unlock", e.dst)
	if code != exitOK || !strings.Contains(out, "active lock: test") || !strings.Contains(out, "Removed 0 of 1") {
		t.Fatalf("unlock = %d\n%s", code, out)
	}
	code, out, _ = runCLI("unlock", "-all", e.dst)
	if code != exitOK || !strings.Contains(out, "Removed 1 of 1") {
		t.Fatalf("unlock -all = %d\n%s", code, out)
	}
	l.Release(context.Background())
	if code, _, errOut := runCLI("mirror", "verify", "-mark", e.dst); code != exitOK {
		t.Fatalf("verify -mark after unlock = %d, %s", code, errOut)
	}
}

func TestRemovedCommands(t *testing.T) {
	for _, args := range [][]string{{"backup", "a", "b"}, {"mirror", "init", "x"}, {"mirror", "settings", "x"}} {
		if code, _, _ := runCLI(args...); code != exitUsage {
			t.Errorf("arozbackup %q = %d: the command makes no backups", args, code)
		}
	}
}

func TestRecycleCommands(t *testing.T) {
	e := newCLIEnv(t, "")
	e.write("docs/a.txt", "first a")
	e.write("docs/b.txt", "first b")
	e.write("c.txt", "c")
	e.mustBackup()
	e.write("docs/a.txt", "second a")
	e.remove("docs/b.txt")
	e.mustBackup()

	code, out, _ := runCLI("recycle", "list", "-json", e.dst)
	var runs []mirror.RecycleRun
	if err := json.Unmarshal([]byte(out), &runs); err != nil || code != exitOK || len(runs) != 1 || runs[0].Files != 2 {
		t.Fatalf("recycle list = %d %v\n%s", code, err, out)
	}
	run := runs[0].Run
	code, out, _ = runCLI("recycle", "list", e.dst, run)
	if code != exitOK || !strings.Contains(out, "docs/a.txt") || !strings.Contains(out, "docs/b.txt") {
		t.Fatalf("recycle list run = %d\n%s", code, out)
	}
	if code, out, _ := runCLI("recycle", "list", e.dst); code != exitOK || !strings.Contains(out, run) {
		t.Fatalf("recycle list table = %d\n%s", code, out)
	}

	to := filepath.Join(t.TempDir(), "restored")
	code, out, errOut := runCLI("recycle", "restore", "-to", to, e.dst, run, "docs/a.txt")
	if code != exitOK || !strings.Contains(out, "Restored 1 file ") {
		t.Fatalf("restore = %d\n%s%s", code, out, errOut)
	}
	if data, _ := os.ReadFile(filepath.Join(to, "docs", "a.txt")); string(data) != "first a" {
		t.Fatalf("restored %q", data)
	}
	if _, err := os.Stat(filepath.Join(to, "docs", "b.txt")); err == nil {
		t.Fatalf("restored a file that was not asked for")
	}
	code, out, _ = runCLI("recycle", "restore", e.dst, run, "-to", to)
	if code != exitOK || !strings.Contains(out, "Skipped 1 file ") || !strings.Contains(out, "Restored 1 file ") {
		t.Fatalf("restore all = %d\n%s", code, out)
	}

	tests := []struct {
		args []string
		code int
		msg  string
	}{
		{[]string{"restore", e.dst, run}, exitUsage, "Usage: arozbackup recycle restore"},
		{[]string{"restore", "-to", to, e.dst, "20000101T000000Z-000000"}, exitFailed, ""},
		{[]string{"list", e.dst, "../../etc"}, exitFailed, ""},
		{[]string{"empty", e.dst}, exitUsage, "unknown recycle command"},
		{nil, exitUsage, "Usage: arozbackup recycle"},
	}
	for _, tt := range tests {
		code, _, errOut := runCLI(append([]string{"recycle"}, tt.args...)...)
		if code != tt.code || !strings.Contains(errOut, tt.msg) {
			t.Errorf("recycle %q = %d, %s", tt.args, code, errOut)
		}
	}
	empty := newCLIEnv(t, "")
	if code, out, _ := runCLI("recycle", "list", empty.dst); code != exitOK || !strings.Contains(out, "empty") {
		t.Fatalf("empty recycle list = %d %s", code, out)
	}
}

func TestMirrorVerifyCommand(t *testing.T) {
	e := newCLIEnv(t, "")
	e.write("a.txt", "precious")
	e.write("b.txt", "fine")
	e.mustBackup()
	if code, out, _ := runCLI("mirror", "verify", e.dst); code != exitOK || !strings.Contains(out, "Checked 2 files") {
		t.Fatalf("clean verify = %d\n%s", code, out)
	}

	// Same size and time, other bytes: silent damage on the target.
	p := filepath.Join(e.dst, "a.txt")
	fi, _ := os.Stat(p)
	os.WriteFile(p, []byte("prec1ous"), 0o644)
	os.Chtimes(p, fi.ModTime(), fi.ModTime())

	before, _ := os.ReadFile(filepath.Join(e.dst, ".arozbackup", "mirror", "hashlist.jsonl.gz"))
	code, out, _ := runCLI("mirror", "verify", e.dst)
	if code != exitFailed || !strings.Contains(out, "Damaged") || !strings.Contains(out, "a.txt") || !strings.Contains(out, "-mark") {
		t.Fatalf("verify = %d\n%s", code, out)
	}
	after, _ := os.ReadFile(filepath.Join(e.dst, ".arozbackup", "mirror", "hashlist.jsonl.gz"))
	if string(before) != string(after) {
		t.Fatalf("verify without -mark changed the hash list")
	}
	code, out, _ = runCLI("mirror", "verify", "-json", "-mark", e.dst)
	var res mirror.VerifyResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || code != exitFailed || res.DamagedCount != 1 || res.Marked != 1 {
		t.Fatalf("verify -mark = %d %v\n%s", code, err, out)
	}
	if r := e.mustBackup(); r.Counts.Repaired != 1 || e.read("a.txt") != "precious" {
		t.Fatalf("repair run = %+v", r)
	}
	if code, _, _ := runCLI("mirror", "verify", e.dst); code != exitOK {
		t.Fatalf("verify after repair = %d", code)
	}
	if code, out, _ := runCLI("mirror", "verify", newCLIEnv(t, "").dst); code != exitOK || !strings.Contains(out, "nothing to verify") {
		t.Fatalf("verify before any run = %d %s", code, out)
	}
}

func TestInfoShowsMirror(t *testing.T) {
	e := newCLIEnv(t, "Laptop")
	e.write("a.txt", "a")
	code, out, _ := runCLI("info", e.dst)
	if code != exitOK || !strings.Contains(out, "No backup run yet") || !strings.Contains(out, "Mode:          mirror") {
		t.Fatalf("info before a run = %d\n%s", code, out)
	}
	e.mustBackup()
	code, out, _ = runCLI("info", e.dst)
	if code != exitOK || !strings.Contains(out, "Recent runs:") || !strings.Contains(out, "1 copied") {
		t.Fatalf("info = %d\n%s", code, out)
	}
	code, out, _ = runCLI("info", "-json", e.dst)
	var res infoResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || code != exitOK || res.Mirror == nil || len(res.Mirror.Runs) != 1 || res.Mirror.Settings.Mode != mirror.ModeMirror {
		t.Fatalf("info -json = %d %v\n%s", code, err, out)
	}
	os.WriteFile(filepath.Join(e.dst, ".arozbackup", "mirror", "settings.json"), []byte("{broken"), 0o644)
	if code, out, _ := runCLI("info", e.dst); code != exitOK || !strings.Contains(out, "settings cannot be read") {
		t.Fatalf("info with damaged settings = %d\n%s", code, out)
	}
}

func TestHelpers(t *testing.T) {
	sizes := map[int64]string{0: "0 B", 1023: "1023 B", 1024: "1.0 KB", 1536: "1.5 KB", 5 << 20: "5.0 MB", 3 << 40: "3.0 TB"}
	for n, want := range sizes {
		if got := formatBytes(n); got != want {
			t.Errorf("formatBytes(%d) = %q, want %q", n, got, want)
		}
	}
	counts := map[int64]string{0: "0", 999: "999", 1000: "1,000", 1234567: "1,234,567"}
	for n, want := range counts {
		if got := formatCount(n); got != want {
			t.Errorf("formatCount(%d) = %q, want %q", n, got, want)
		}
	}
	if files(1) != "1 file" || files(2000) != "2,000 files" {
		t.Errorf("files() = %q, %q", files(1), files(2000))
	}
}
