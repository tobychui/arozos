//go:build linux || windows || (darwin && cgo)

package manager

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestWatchFolder(t *testing.T) {
	if raceOn && runtime.GOOS == "windows" {
		// notify's ReadDirectoryChangesW loop converts each file name to a
		// pointer to a 64 KiB array before slicing it to its length, which
		// checkptr (on with -race) stops as straddling the buffer. Only the
		// name's own bytes are read, so it is not a fault in normal builds.
		t.Skip("checkptr rejects notify's Windows watcher under -race")
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "sub", "deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	seen := map[string]bool{}
	w, err := watchFolder(dir, func(p string) {
		mu.Lock()
		seen[filepath.ToSlash(p)] = true
		mu.Unlock()
	}, func() {})
	if err != nil {
		t.Fatalf("watchFolder: %v", err)
	}
	defer w.Close()
	want := filepath.Join(dir, "sub", "deep", "new.txt")
	if err := os.WriteFile(want, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		for p := range seen {
			if strings.EqualFold(p, filepath.ToSlash(want)) {
				mu.Unlock()
				return
			}
		}
		mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("no change reported for %s; saw %v", want, seen)
}

func TestWatchMissingFolder(t *testing.T) {
	if _, err := watchFolder(filepath.Join(t.TempDir(), "gone"), func(string) {}, func() {}); err == nil {
		t.Error("watching a missing folder worked")
	}
}
