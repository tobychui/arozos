package peer

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Pieces of uploads that a restart cut off are removed, those of this start
// stay for a day.
func TestCleanUploads(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, UploadsFolder)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	file := func(name string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("part"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	now := time.Now()
	s := &Server{now: func() time.Time { return now }, uploads: map[string]*upload{}, swept: map[string]bool{}}
	old := file("peer-old")
	s.cleanUploadsLocked(root)
	if exists(old) {
		t.Error("the piece of an earlier start is still there")
	}
	fresh := file("peer-new")
	s.uploads["peer/new"] = &upload{file: fresh, started: now}
	s.cleanUploadsLocked(root)
	if !exists(fresh) {
		t.Error("the piece of a running upload is gone")
	}
	now = now.Add(25 * time.Hour)
	s.cleanUploadsLocked(root)
	if exists(fresh) || len(s.uploads) != 0 {
		t.Error("an upload that stopped a day ago is still there")
	}
}
