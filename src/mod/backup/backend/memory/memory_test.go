package memory

import (
	"context"
	"errors"
	"sort"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
)

func TestConformance(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree { return New(Options{}) })
}

func TestConformanceCaseInsensitive(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree {
		return New(Options{CaseInsensitive: true, ModTimePrecision: 2 * time.Second})
	})
}

func TestConformancePermissions(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree { return New(Options{Permissions: true}) })
}

func put(t *testing.T, tr *Tree, name, data string) {
	t.Helper()
	if err := tr.Put(context.Background(), name, strings.NewReader(data), int64(len(data))); err != nil {
		t.Fatalf("Put(%s): %v", name, err)
	}
}

func TestCaseInsensitive(t *testing.T) {
	ctx := context.Background()
	tr := New(Options{CaseInsensitive: true})
	put(t, tr, "Photos/IMG.JPG", "one")

	info, err := tr.Stat(ctx, "photos/img.jpg")
	if err != nil || info.Size != 3 {
		t.Fatalf("Stat in other case = %+v, %v", info, err)
	}
	// Writing under another spelling replaces the same file, keeps the
	// folder's spelling and takes the new file name.
	put(t, tr, "PHOTOS/img.jpg", "two!")
	files := tr.Files()
	if len(files) != 1 || files["Photos/img.jpg"] != "two!" {
		t.Fatalf("files = %v", files)
	}
	entries, err := tr.ReadDir(ctx, "photos")
	if err != nil || len(entries) != 1 || entries[0].Name != "photos/img.jpg" {
		t.Fatalf("ReadDir = %+v, %v", entries, err)
	}
	// A rename that only changes case.
	if err := tr.Rename(ctx, "photos/img.jpg", "Photos/Img.jpg"); err != nil {
		t.Fatal(err)
	}
	if files := tr.Files(); files["Photos/Img.jpg"] != "two!" || len(files) != 1 {
		t.Fatalf("after case rename: %v", files)
	}
	if got := tr.Dirs(); len(got) != 1 || got[0] != "Photos" {
		t.Fatalf("dirs = %v", got)
	}
	if !tr.Capabilities().CaseInsensitive {
		t.Fatalf("capabilities do not say case-insensitive")
	}
}

func TestCaseSensitive(t *testing.T) {
	tr := New(Options{})
	put(t, tr, "a", "1")
	put(t, tr, "A", "2")
	files := tr.Files()
	keys := make([]string, 0, len(files))
	for k := range files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if strings.Join(keys, ",") != "A,a" {
		t.Fatalf("files = %v", files)
	}
}

func TestModTimePrecision(t *testing.T) {
	ctx := context.Background()
	tr := New(Options{ModTimePrecision: 2 * time.Second})
	put(t, tr, "f", "x")
	when := time.Date(2026, 1, 2, 3, 4, 5, 999999999, time.UTC)
	if err := tr.SetModTime(ctx, "f", when); err != nil {
		t.Fatal(err)
	}
	info, _ := tr.Stat(ctx, "f")
	if !info.ModTime.Equal(time.Date(2026, 1, 2, 3, 4, 4, 0, time.UTC)) {
		t.Fatalf("stored time %v, want it truncated to 2 s", info.ModTime)
	}
}

func TestPutThroughFile(t *testing.T) {
	ctx := context.Background()
	tr := New(Options{})
	put(t, tr, "file", "x")
	if err := tr.Put(ctx, "file/child", strings.NewReader("y"), 1); !errors.Is(err, backend.ErrNotDir) {
		t.Fatalf("Put under a file = %v, want ErrNotDir", err)
	}
	if err := tr.MkdirAll(ctx, "file/sub"); !errors.Is(err, backend.ErrNotDir) {
		t.Fatalf("MkdirAll under a file = %v, want ErrNotDir", err)
	}
}
