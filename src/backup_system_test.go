package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/database"
)

func TestSystemStateSource(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	write := func(p, body string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("storage.json", "{}")
	write("cache/thumb.jpg", "x")
	write("logs/system.log", "x")
	write("backup/tools/arozbackup.exe", "x")
	write("backup/keep.txt", "kept")
	write("closed.db", "a closed database is copied as it is")
	os.MkdirAll(filepath.Join(root, "auth"), 0o755)
	db, err := database.NewDatabase(filepath.Join(root, "auth", "live.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.NewTable("users")
	db.Write("users", "alice", "hash")

	cache := filepath.Join(t.TempDir(), "cache")
	s, err := openSystemState(root, cache)
	if err != nil {
		t.Fatal(err)
	}
	names := func(dir string) []string {
		t.Helper()
		list, err := s.ReadDir(ctx, dir)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range list {
			out = append(out, e.Path)
		}
		sort.Strings(out)
		return out
	}
	if got := names(""); len(got) != 4 || got[0] != "auth" || got[1] != "backup" || got[2] != "closed.db" || got[3] != "storage.json" {
		t.Errorf("top: %v", got)
	}
	if got := names("backup"); len(got) != 1 || got[0] != "backup/keep.txt" {
		t.Errorf("backup: %v", got)
	}
	if _, err := s.Stat(ctx, "logs/system.log"); !errors.Is(err, source.ErrNotExist) {
		t.Errorf("a log was served: %v", err)
	}

	e, err := s.Stat(ctx, "auth/live.db")
	if err != nil {
		t.Fatal(err)
	}
	rc, err := s.Open(ctx, "auth/live.db")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(rc)
	rc.Close()
	if int64(len(b)) != e.Size || len(b) == 0 {
		t.Fatalf("the copy has %d bytes, Stat said %d", len(b), e.Size)
	}
	copyFile := filepath.Join(t.TempDir(), "copy.db")
	os.WriteFile(copyFile, b, 0o600)
	c, err := database.NewDatabase(copyFile, true)
	if err != nil {
		t.Fatal(err)
	}
	var v string
	if err := c.Read("users", "alice", &v); err != nil || v != "hash" {
		t.Errorf("the copy holds %q, %v", v, err)
	}
	c.Close()

	rc, err = s.Open(ctx, "closed.db")
	if err != nil {
		t.Fatal(err)
	}
	b, _ = io.ReadAll(rc)
	rc.Close()
	if string(b) != "a closed database is copied as it is" {
		t.Errorf("closed.db: %q", b)
	}

	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if left, _ := os.ReadDir(cache); len(left) != 0 {
		t.Errorf("copies left behind: %v", left)
	}
}
