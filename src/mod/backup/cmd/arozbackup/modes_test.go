package main

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

func modeOf(t *testing.T, elem ...string) fs.FileMode {
	t.Helper()
	fi, err := os.Stat(filepath.Join(elem...))
	if err != nil {
		t.Fatal(err)
	}
	return fi.Mode().Perm()
}

// A program that was backed up runs again after a restore.
func TestRestoreKeepsPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no permission bits")
	}
	ctx := context.Background()
	src, dir, to := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "new")
	if err := os.MkdirAll(filepath.Join(src, "App.app"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, m := range map[string]fs.FileMode{"App.app/run": 0o755, "id_ed25519": 0o600, "a.txt": 0o644} {
		p := filepath.Join(src, filepath.FromSlash(name))
		if err := os.WriteFile(p, []byte(name), m); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, m); err != nil {
			t.Fatal(err)
		}
	}
	store, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	made, err := repo.Create(ctx, store, repo.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	from, err := localdir.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer from.Close()
	if _, err := made.Repo.Backup(ctx, from, &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir()}, repo.BackupOptions{}); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := runCLI("restore", dir, "latest", "-to", to); code != exitOK {
		t.Fatalf("restore = %d, %s", code, stderr)
	}
	for name, want := range map[string]fs.FileMode{"App.app/run": 0o755, "App.app": 0o755, "id_ed25519": 0o600, "a.txt": 0o644} {
		if got := modeOf(t, to, filepath.FromSlash(name)); got != want {
			t.Errorf("%s was restored with mode %o, want %o", name, got, want)
		}
	}
}
