package local

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
)

var fixedTime = time.Date(2021, time.June, 1, 12, 0, 0, 0, time.UTC)

func newTree(t *testing.T) backend.Tree {
	tree, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { tree.Close() })
	return tree
}

func TestConformance(t *testing.T) {
	backendtest.RunTree(t, newTree)
}

func TestConformanceStoreOnly(t *testing.T) {
	// The Store half again through the read-write path a repository uses.
	backendtest.RunStore(t, func(t *testing.T) backend.Store { return newTree(t) })
}

func TestOpenMissingFolder(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "not-there")
	if _, err := Open(missing); err == nil {
		t.Fatalf("Open of a missing folder succeeded")
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatalf("Open created the missing folder")
	}
}

func TestPath(t *testing.T) {
	dir := t.TempDir()
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	if tree.Path() != dir {
		t.Fatalf("Path() = %q, want %q", tree.Path(), dir)
	}
}

func TestFilesLandOnDisk(t *testing.T) {
	dir := t.TempDir()
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	if err := tree.Put(context.Background(), "a/b.txt", strings.NewReader("hi"), 2); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "a", "b.txt"))
	if err != nil || string(got) != "hi" {
		t.Fatalf("file on disk = %q, %v", got, err)
	}
	entries, err := os.ReadDir(filepath.Join(dir, "a"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("folder holds %d entries (%v), want just the file, no temporary leftovers", len(entries), err)
	}
}

func TestDefaultPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not use Unix permission bits")
	}
	dir := t.TempDir()
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	if err := tree.Put(context.Background(), "p/f", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, "p", "f"))
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		t.Errorf("file permission = %v, want no access for others", perm)
	}
	di, err := os.Stat(filepath.Join(dir, "p"))
	if err != nil {
		t.Fatal(err)
	}
	if perm := di.Mode().Perm(); perm&0o077 != 0 {
		t.Errorf("directory permission = %v, want no access for others", perm)
	}
}

func TestLeftoverTempFilesAreHidden(t *testing.T) {
	dir := t.TempDir()
	// What an interrupted Put leaves behind.
	leftover := filepath.Join(dir, "obj"+backend.TempMarker+"deadbeef")
	if err := os.WriteFile(leftover, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	ctx := context.Background()
	if err := tree.List(ctx, "", func(info backend.Info) error {
		t.Errorf("List reported %q", info.Name)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := backend.Walk(ctx, tree, "", func(info backend.Info) error {
		t.Errorf("Walk reported %q", info.Name)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCleanTemp(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "sub", "obj"+backend.TempMarker+"0000000000000001")
	fresh := filepath.Join(dir, "obj"+backend.TempMarker+"0000000000000002")
	keep := filepath.Join(dir, "sub", "real")
	for _, p := range []string{old, fresh, keep} {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(old, past, past); err != nil {
		t.Fatal(err)
	}
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	n, err := tree.CleanTemp(context.Background(), 24*time.Hour)
	if err != nil || n != 1 {
		t.Fatalf("CleanTemp = %d, %v, want 1 removed", n, err)
	}
	for p, want := range map[string]bool{old: false, fresh: true, keep: true} {
		if _, err := os.Stat(p); (err == nil) != want {
			t.Errorf("%s exists = %v, want %v", p, err == nil, want)
		}
	}
}

func TestSymlinksAreNotData(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(dir, "link")); err != nil {
		t.Skipf("cannot create symbolic links here: %v", err)
	}
	tree, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	ctx := context.Background()
	if _, err := tree.Stat(ctx, "link"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("Stat(link) = %v, want ErrNotExist", err)
	}
	if _, err := tree.Get(ctx, "link", 0, -1); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("Get(link) = %v, want ErrNotExist", err)
	}
	if err := tree.List(ctx, "", func(info backend.Info) error {
		t.Errorf("List reported %q", info.Name)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestReadOnlyWrapper(t *testing.T) {
	tree := newTree(t)
	ctx := context.Background()
	if err := tree.Put(ctx, "f", strings.NewReader("data"), 4); err != nil {
		t.Fatal(err)
	}
	ro := backend.ReadOnlyTree(tree)
	if _, err := ro.Stat(ctx, "f"); err != nil {
		t.Fatalf("read-only Stat: %v", err)
	}
	writes := map[string]error{
		"Put":        ro.Put(ctx, "g", bytes.NewReader(nil), 0),
		"Delete":     ro.Delete(ctx, "f"),
		"MkdirAll":   ro.MkdirAll(ctx, "d"),
		"Rename":     ro.Rename(ctx, "f", "h"),
		"SetModTime": ro.SetModTime(ctx, "f", fixedTime),
		"RemoveDir":  ro.RemoveDir(ctx, "d"),
	}
	for op, err := range writes {
		if !errors.Is(err, backend.ErrReadOnly) {
			t.Errorf("read-only %s = %v, want ErrReadOnly", op, err)
		}
	}
	rs := backend.ReadOnlyStore(tree)
	if err := rs.Put(ctx, "g", bytes.NewReader(nil), 0); !errors.Is(err, backend.ErrReadOnly) {
		t.Errorf("read-only store Put = %v, want ErrReadOnly", err)
	}
	if err := rs.Delete(ctx, "f"); !errors.Is(err, backend.ErrReadOnly) {
		t.Errorf("read-only store Delete = %v, want ErrReadOnly", err)
	}
	if _, err := tree.Stat(ctx, "f"); err != nil {
		t.Fatalf("file gone after read-only writes: %v", err)
	}
}

func TestWindowsElemOK(t *testing.T) {
	tests := []struct {
		elem string
		ok   bool
	}{
		{"report.txt", true},
		{"CONSOLE", true},
		{"COM10", true},
		{"LPT0", true},
		{"..hidden", true},
		{"con", false},
		{"CON.txt", false},
		{"nul", false},
		{"Aux.tar.gz", false},
		{"COM1", false},
		{"lpt9.log", false},
		{"COM" + string(rune(0xB9)), false},
		{"CONIN$", false},
		{"trailing.", false},
		{"trailing ", false},
		{"a:b", false},
		{"what?", false},
		{"star*", false},
		{"pipe|", false},
		{"quote\"", false},
		{"less<", false},
		{"tab\tname", false},
	}
	for _, tt := range tests {
		if got := windowsElemOK(tt.elem); got != tt.ok {
			t.Errorf("windowsElemOK(%q) = %v, want %v", tt.elem, got, tt.ok)
		}
	}
}

func TestWindowsNamesRejected(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the device name check only applies on Windows")
	}
	tree := newTree(t)
	for _, name := range []string{"CON", "dir/nul.txt", "a:b", "x."} {
		err := tree.Put(context.Background(), name, strings.NewReader(""), 0)
		if !errors.Is(err, backend.ErrInvalidName) {
			t.Errorf("Put(%q) = %v, want ErrInvalidName", name, err)
		}
	}
}

// oddNames are names Unix disks may hold and JSON cannot.
var oddNames = []string{`back\slash.txt`, "caf\xe9.jpg", "caf\xe8.jpg", "\xa7\xda/\xa6n.txt", "box\uf05c.txt", "\ufffd.txt"}

func TestOddNamesOnUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a backslash is a separator on Windows")
	}
	ctx := context.Background()
	from, to := t.TempDir(), t.TempDir()
	want := map[string]string{}
	for i, n := range oddNames {
		p := filepath.Join(from, n)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Skipf("this disk refuses names that are not UTF-8: %v", err)
		}
		body := strings.Repeat("x", i+1)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Skipf("this disk refuses names that are not UTF-8: %v", err)
		}
		want[n] = body
	}
	a, err := Open(from)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := Open(to)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	// Copied from one folder to the other through their names, the files
	// keep their exact names.
	copyOne := func(i backend.Info) error {
		if backend.ValidName(i.Name) != nil {
			t.Errorf("%q is not a valid name", i.Name)
		}
		if s, err := a.Stat(ctx, i.Name); err != nil || s.Name != i.Name || s.Size != i.Size {
			t.Errorf("Stat(%q) = %+v, %v", i.Name, s, err)
		}
		rc, err := a.Get(ctx, i.Name, 0, -1)
		if err != nil {
			return err
		}
		defer rc.Close()
		return b.Put(ctx, i.Name, rc, i.Size)
	}
	if err := a.List(ctx, "", copyOne); err != nil {
		t.Fatal(err)
	}
	for n, body := range want {
		if got, err := os.ReadFile(filepath.Join(to, n)); err != nil || string(got) != body {
			t.Errorf("%q holds %q (%v), want %q", n, got, err, body)
		}
	}
	seen := 0
	if err := backend.Walk(ctx, b, "", func(i backend.Info) error {
		if !i.IsDir {
			seen++
			return b.Delete(ctx, i.Name)
		}
		return nil
	}); err != nil || seen != len(want) {
		t.Errorf("Walk saw %d files, want %d (%v)", seen, len(want), err)
	}
}
