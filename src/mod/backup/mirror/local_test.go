package mirror

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

// TestLocalFolders runs the engine on real folders of this machine, where
// the probe meets the real file system (NTFS on Windows, usually APFS on
// macOS, ext4 on Linux CI).
func TestLocalFolders(t *testing.T) {
	ctx := context.Background()
	srcDir, dstDir := t.TempDir(), t.TempDir()
	write := func(rel, content string, mtime time.Time) {
		t.Helper()
		p := filepath.Join(srcDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	t0 := time.Date(2025, 5, 6, 7, 8, 9, 123456789, time.UTC)
	write("Photos/Trip/IMG_0001.JPG", "jpeg bytes", t0)
	write("Photos/Trip/IMG_0002.JPG", "more jpeg", t0.Add(time.Minute))
	write("notes.txt", "remember", t0.Add(2*time.Minute))

	src, err := localdir.Open(srcDir)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	dst, err := local.Open(dstDir)
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	tg, err := Create(ctx, dst, DefaultSettings(ModeMirror), CreateOptions{Label: "local"})
	if err != nil {
		t.Fatal(err)
	}
	opts := &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir()}
	r, err := tg.Run(ctx, src, opts, RunOptions{Source: srcDir})
	if err != nil || r.Status != StatusOK || r.Counts.Copied != 3 {
		t.Fatalf("first run = %v, %+v", err, r)
	}
	t.Logf("probe: order %s, precision %v", r.Order, r.Precision)
	switch runtime.GOOS {
	case "windows":
		if r.Order != "folded" {
			t.Errorf("NTFS probed as %s", r.Order)
		}
	case "linux":
		if r.Order != "exact" {
			t.Errorf("a Linux temp folder probed as %s", r.Order)
		}
	}
	data, err := os.ReadFile(filepath.Join(dstDir, "Photos", "Trip", "IMG_0002.JPG"))
	if err != nil || string(data) != "more jpeg" {
		t.Fatalf("copied file = %q, %v", data, err)
	}
	if r, err := tg.Run(ctx, src, opts, RunOptions{}); err != nil || r.Counts.Unchanged != 3 || r.Counts.Copied+r.Counts.Replaced != 0 {
		t.Fatalf("second run = %v, %+v", err, r.Counts)
	}

	if r.Order == "folded" {
		// A rename that only changes case, on a real case-insensitive disk.
		from := filepath.Join(srcDir, "Photos", "Trip", "IMG_0001.JPG")
		if err := os.Rename(from, filepath.Join(srcDir, "Photos", "Trip", "img_0001.jpg")); err != nil {
			t.Fatal(err)
		}
		r, err := tg.Run(ctx, src, opts, RunOptions{})
		if err != nil || r.Counts.Removed != 0 || r.Counts.Copied != 0 {
			t.Fatalf("case rename run = %v, %+v", err, r)
		}
		entries, err := os.ReadDir(filepath.Join(dstDir, "Photos", "Trip"))
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, e := range entries {
			if e.Name() == "img_0001.jpg" {
				found = true
			}
		}
		if !found {
			t.Fatalf("target names after the case rename: %v", entries)
		}
	}

	if err := os.Remove(filepath.Join(srcDir, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	if r, err := tg.Run(ctx, src, opts, RunOptions{}); err != nil || r.Counts.Removed != 1 {
		t.Fatalf("removal run = %v, %+v", err, r)
	}
	runs, _ := tg.RecycleRuns(ctx)
	if len(runs) != 1 || runs[0].Files != 1 {
		t.Fatalf("recycle runs %+v", runs)
	}
	v, err := tg.Verify(ctx, opts, VerifyOptions{})
	if err != nil || !v.Clean() || v.OK != 2 {
		t.Fatalf("verify = %+v, %v", v, err)
	}
	if _, err := os.Stat(filepath.Join(dstDir, ".arozbackup", "README.txt")); err != nil {
		t.Fatalf("README.txt: %v", err)
	}
	leftovers, _ := filepath.Glob(filepath.Join(dstDir, ".arozbackup", "mirror", "scratch", "*"))
	if len(leftovers) != 0 {
		t.Fatalf("scratch objects left behind: %v", leftovers)
	}
}

// Repairs on real files: a damaged file is read and replaced at once, which
// Windows only allows when nothing holds it open.
func TestRepairLocal(t *testing.T) {
	ctx := context.Background()
	srcDir, dstDir := t.TempDir(), t.TempDir()
	files := map[string]string{}
	for i, size := range []int{100, 70000, 9 << 20} {
		name := string(rune('a'+i)) + ".bin"
		files[name] = noise(uint64(i+1), size)
		if err := os.WriteFile(filepath.Join(srcDir, name), []byte(files[name]), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	src, err := localdir.Open(srcDir)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	dst, err := local.Open(dstDir)
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	tg, err := Create(ctx, dst, withRecovery(ModeMirror, 10), CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	opts := &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir()}
	if r, err := tg.Run(ctx, src, opts, RunOptions{}); err != nil || r.Protect == nil || r.Protect.Files != 3 {
		t.Fatalf("run = %v, %+v", err, r)
	}
	for name, content := range files {
		p := filepath.Join(dstDir, name)
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		b := []byte(content)
		b[len(b)/2] ^= 1
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, info.ModTime(), info.ModTime()); err != nil {
			t.Fatal(err)
		}
	}
	r, err := tg.Repair(ctx, opts, RepairOptions{Share: 1})
	if err != nil || r.Rebuilt != 3 || !r.Clean() {
		t.Fatalf("repair = %v, %+v", err, r)
	}
	for name, content := range files {
		if b, err := os.ReadFile(filepath.Join(dstDir, name)); err != nil || string(b) != content {
			t.Errorf("%s is not what it was (%v)", name, err)
		}
	}
	if left, _ := os.ReadDir(opts.CacheDir); len(left) > 0 {
		t.Errorf("%d temporary files were left", len(left))
	}
	if r, err := tg.Run(ctx, src, opts, RunOptions{}); err != nil || r.Counts.Unchanged != 3 {
		t.Errorf("the next run = %v, %+v", err, r.Counts)
	}
}
