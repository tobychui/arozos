package repo

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
	src "imuslab.com/arozos/mod/backup/source"
)

// withoutModes is a source that keeps no permission bits, such as a USB
// stick, or a snapshot of an older version.
type withoutModes struct{ src.Source }

func (w withoutModes) ReadDir(ctx context.Context, dir string) ([]src.Entry, error) {
	entries, err := w.Source.ReadDir(ctx, dir)
	for i := range entries {
		entries[i].Mode = entries[i].Mode.Type()
	}
	return entries, err
}

// modesOf returns the permission bits of a tree's files and folders.
func modesOf(t *testing.T, tr backend.Tree) map[string]fs.FileMode {
	t.Helper()
	out := map[string]fs.FileMode{}
	if err := backend.Walk(context.Background(), tr, "", func(i backend.Info) error {
		out[i.Name] = i.Mode
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

func wantModes(t *testing.T, what string, got, want map[string]fs.FileMode) {
	t.Helper()
	for name, m := range want {
		if g, ok := got[name]; !ok || g != m {
			t.Errorf("%s: %s has mode %o (there: %v), want %o", what, name, g, ok, m)
		}
	}
}

// modeSource is a folder with files and folders of many permissions.
func modeSource(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no permission bits")
	}
	dir := t.TempDir()
	writeTree(t, dir, map[string][]byte{
		"plain.txt": []byte("p"), "private.key": []byte("k"), "fixed.txt": []byte("f"), "open.sh": []byte("o"),
		"App.app/Contents/MacOS/app": []byte("#!/bin/sh\n"), "locked/in.txt": []byte("i"), "suid": []byte("s"),
	})
	for name, m := range map[string]fs.FileMode{
		"plain.txt": 0o640, "private.key": 0o600, "fixed.txt": 0o444, "open.sh": 0o777,
		"App.app/Contents/MacOS/app": 0o755, "locked": 0o500, "App.app": 0o750, "suid": 0o755 | fs.ModeSetuid,
	} {
		if err := os.Chmod(filepath.Join(dir, filepath.FromSlash(name)), m); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(dir, "locked"), 0o700) })
	return dir
}

var restoredModes = map[string]fs.FileMode{
	"plain.txt": 0o640, "private.key": 0o600, "fixed.txt": 0o444, "open.sh": 0o775,
	"App.app/Contents/MacOS/app": 0o755, "locked": 0o700, "locked/in.txt": 0o644, "App.app": 0o750, "suid": 0o755,
}

func TestRestoreKeepsPermissions(t *testing.T) {
	dir := modeSource(t)
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := runBackup(t, r, dir, &clock{baseTime}, BackupOptions{}).Snapshot

	// A real disk, with no help from anything in memory.
	out, res := restoreTo(t, r, s, RestoreOptions{})
	for name, want := range restoredModes {
		fi, err := os.Stat(filepath.Join(out, filepath.FromSlash(name)))
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode()&(fs.ModePerm|fs.ModeSetuid|fs.ModeSetgid) != want {
			t.Errorf("%s has mode %v, want %o", name, fi.Mode(), want)
		}
	}
	if res.Files != 7 {
		t.Errorf("restored %+v", res)
	}

	dst := memory.New(memory.Options{ModTimePrecision: 1, Permissions: true})
	restore := func(what string, ro RestoreOptions) *RestoreResult {
		t.Helper()
		res, err := r.Restore(context.Background(), s, dst, testOpts(nil), ro)
		if err != nil || len(res.Errors) > 0 {
			t.Fatalf("%s: %+v, %v", what, res, err)
		}
		return res
	}
	restore("first", RestoreOptions{})
	wantModes(t, "first", modesOf(t, dst), restoredModes)

	// What is there keeps the permissions its owner gave it, unless the
	// restore is to overwrite things.
	const app = "App.app/Contents/MacOS/app"
	for _, name := range []string{app, "App.app"} {
		if err := dst.SetMode(context.Background(), name, 0o711); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []Conflict{KeepBoth, Skip} {
		if res := restore(string(c), RestoreOptions{Conflict: c}); res.Unchanged != 7 || res.Renamed != 0 {
			t.Errorf("%s: %+v", c, res)
		}
		wantModes(t, string(c), modesOf(t, dst), map[string]fs.FileMode{app: 0o711, "App.app": 0o711})
	}
	if res := restore("overwrite", RestoreOptions{Conflict: Overwrite}); res.Unchanged != 7 {
		t.Errorf("overwrite: %+v", res)
	}
	wantModes(t, "overwrite", modesOf(t, dst), restoredModes)

	// The folder restored into is the user's: it stays as it is.
	if err := dst.MkdirAll(context.Background(), "mine"); err != nil {
		t.Fatal(err)
	}
	if err := dst.SetMode(context.Background(), "mine", 0o705); err != nil {
		t.Fatal(err)
	}
	restore("into a folder", RestoreOptions{Paths: []string{"App.app"}, Base: "App.app", To: "mine", Conflict: Overwrite})
	wantModes(t, "into a folder", modesOf(t, dst), map[string]fs.FileMode{"mine": 0o705, "mine/Contents/MacOS/app": 0o755})
}

func TestRestoreWithoutPermissions(t *testing.T) {
	dir := modeSource(t)
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := runBackup(t, r, dir, &clock{baseTime}, BackupOptions{}).Snapshot
	res, err := r.Backup(ctx, withoutModes{openSource(t, dir)}, testOpts(&clock{baseTime.Add(1)}), BackupOptions{Job: "job1"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name           string
		snap           *Snapshot
		keeps, refuses bool
		warnings       int
		app            fs.FileMode
	}{
		{"a snapshot that knows none", res.Snapshot, true, false, 0, 0o600},
		{"a destination that keeps none", s, false, false, 0, 0},
		{"a destination that refuses", s, true, true, 1, 0o600},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dst := faulty.NewTree(memory.New(memory.Options{ModTimePrecision: 1, Permissions: tt.keeps}))
			if tt.refuses {
				dst.Add(faulty.Rule{Op: faulty.OpSetMode})
			}
			warnings := 0
			opts := testOpts(nil)
			opts.Events = func(e backup.Event) {
				if e.Kind == backup.EventWarning {
					warnings++
				}
			}
			got, err := r.Restore(ctx, tt.snap, dst, opts, RestoreOptions{})
			if err != nil || len(got.Errors) != 0 || got.Files != 7 {
				t.Fatalf("restore: %+v, %v", got, err)
			}
			if warnings != tt.warnings {
				t.Errorf("%d warnings, want %d", warnings, tt.warnings)
			}
			wantModes(t, "restored", modesOf(t, dst), map[string]fs.FileMode{"App.app/Contents/MacOS/app": tt.app})
		})
	}
}
