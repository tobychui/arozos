package localdir

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup/source"
)

func write(t *testing.T, dir, rel, data string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

func openDir(t *testing.T, dir string) *Dir {
	t.Helper()
	d, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}

func walk(t *testing.T, d *Dir, dir string) map[string]source.Entry {
	t.Helper()
	got := map[string]source.Entry{}
	err := source.Walk(context.Background(), d, dir, func(e source.Entry, err error) error {
		if err != nil {
			t.Errorf("Walk error for %q: %v", e.Path, err)
			return nil
		}
		got[e.Path] = e
		return nil
	})
	if err != nil {
		t.Fatalf("Walk(%q): %v", dir, err)
	}
	return got
}

func keys(m map[string]source.Entry) []string {
	var k []string
	for name := range m {
		k = append(k, name)
	}
	sort.Strings(k)
	return k
}

func TestWalkAndStat(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.txt", "hello")
	write(t, dir, "sub/b.bin", "12345678")
	if err := os.MkdirAll(filepath.Join(dir, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	d := openDir(t, dir)

	all := walk(t, d, "")
	if got, want := strings.Join(keys(all), ","), "a.txt,empty,sub,sub/b.bin"; got != want {
		t.Fatalf("Walk(\"\") = %s, want %s", got, want)
	}
	if e := all["sub/b.bin"]; e.Kind != source.KindFile || e.Size != 8 || e.ModTime.IsZero() {
		t.Errorf("sub/b.bin = %+v", e)
	}
	if e := all["sub"]; e.Kind != source.KindDir || e.Size != 0 {
		t.Errorf("sub = %+v", e)
	}

	sub := walk(t, d, "sub")
	if got := strings.Join(keys(sub), ","); got != "sub/b.bin" {
		t.Fatalf("Walk(sub) = %s", got)
	}

	e, err := d.Stat(context.Background(), "a.txt")
	if err != nil || e.Kind != source.KindFile || e.Size != 5 || e.Path != "a.txt" {
		t.Fatalf("Stat(a.txt) = %+v, %v", e, err)
	}
	if _, err := d.Stat(context.Background(), "nope"); !errors.Is(err, source.ErrNotExist) {
		t.Fatalf("Stat(missing) = %v, want ErrNotExist", err)
	}
}

func TestWalkOrderAndSkipDir(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "keep/x", "1")
	write(t, dir, "skip/y", "2")
	d := openDir(t, dir)
	var order []string
	err := source.Walk(context.Background(), d, "", func(e source.Entry, err error) error {
		if err != nil {
			return err
		}
		order = append(order, e.Path)
		if e.Path == "skip" {
			return source.SkipDir
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(order, ","); got != "keep,keep/x,skip" {
		t.Fatalf("walk order = %s, want keep,keep/x,skip", got)
	}
}

func TestWalkMissingAndInvalid(t *testing.T) {
	d := openDir(t, t.TempDir())
	ctx := context.Background()
	noop := func(source.Entry, error) error { return nil }
	if err := source.Walk(ctx, d, "missing", noop); !errors.Is(err, source.ErrNotExist) {
		t.Errorf("Walk(missing) = %v, want ErrNotExist", err)
	}
	for _, p := range []string{"../up", "/abs", "a//b", "a/"} {
		if err := source.Walk(ctx, d, p, noop); !errors.Is(err, source.ErrInvalidPath) {
			t.Errorf("Walk(%q) = %v, want ErrInvalidPath", p, err)
		}
		if _, err := d.Open(ctx, p); !errors.Is(err, source.ErrInvalidPath) {
			t.Errorf("Open(%q) = %v, want ErrInvalidPath", p, err)
		}
		if _, err := d.Stat(ctx, p); !errors.Is(err, source.ErrInvalidPath) {
			t.Errorf("Stat(%q) = %v, want ErrInvalidPath", p, err)
		}
	}
	if _, err := d.Open(ctx, ""); !errors.Is(err, source.ErrInvalidPath) {
		t.Errorf("Open(\"\") = %v, want ErrInvalidPath", err)
	}
}

func TestOpen(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "f/data.txt", "content")
	d := openDir(t, dir)
	ctx := context.Background()
	rc, err := d.Open(ctx, "f/data.txt")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(rc)
	rc.Close()
	if string(b) != "content" {
		t.Fatalf("read %q", b)
	}
	if _, err := d.Open(ctx, "f"); !errors.Is(err, source.ErrNotRegular) {
		t.Fatalf("Open(directory) = %v, want ErrNotRegular", err)
	}
	if _, err := d.Open(ctx, "f/none"); !errors.Is(err, source.ErrNotExist) {
		t.Fatalf("Open(missing) = %v, want ErrNotExist", err)
	}
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := d.Open(cctx, "f/data.txt"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Open with canceled context = %v", err)
	}
}

func TestSymlinksAreRecordedNotFollowed(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	write(t, outside, "secret", "do not read")
	target := filepath.Join(outside, "secret")
	if err := os.Symlink(target, filepath.Join(dir, "link")); err != nil {
		t.Skipf("cannot create symbolic links here: %v", err)
	}
	d := openDir(t, dir)
	ctx := context.Background()

	e, err := d.Stat(ctx, "link")
	if err != nil {
		t.Fatal(err)
	}
	if e.Kind != source.KindSymlink || e.LinkTarget != target {
		t.Fatalf("Stat(link) = %+v, want a symlink to %q", e, target)
	}
	if _, err := d.Open(ctx, "link"); !errors.Is(err, source.ErrNotRegular) {
		t.Fatalf("Open(link) = %v, want ErrNotRegular", err)
	}
	if got := walk(t, d, "")["link"]; got.Kind != source.KindSymlink {
		t.Fatalf("Walk reported link as %v", got.Kind)
	}
}

func TestUnreadableDirectoryDoesNotStopWalk(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("permission bits do not block reading on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root can read every directory")
	}
	dir := t.TempDir()
	write(t, dir, "locked/inner", "x")
	write(t, dir, "open/inner", "y")
	locked := filepath.Join(dir, "locked")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(locked, 0o755) })

	d := openDir(t, dir)
	var errPaths, seen []string
	err := source.Walk(context.Background(), d, "", func(e source.Entry, err error) error {
		if err != nil {
			errPaths = append(errPaths, e.Path)
			return nil
		}
		seen = append(seen, e.Path)
		return nil
	})
	if err != nil {
		t.Fatalf("Walk stopped: %v", err)
	}
	if strings.Join(errPaths, ",") != "locked" {
		t.Fatalf("error reported for %q, want [locked]", errPaths)
	}
	sort.Strings(seen)
	if got := strings.Join(seen, ","); got != "locked,open,open/inner" {
		t.Fatalf("walk saw %s", got)
	}
}

func TestKindString(t *testing.T) {
	for k, want := range map[source.Kind]string{
		source.KindFile: "file", source.KindDir: "dir", source.KindSymlink: "symlink",
		source.KindOther: "other", source.Kind(0): "unknown",
	} {
		if k.String() != want {
			t.Errorf("Kind(%d).String() = %q, want %q", k, k.String(), want)
		}
	}
}

func TestOddNamesOnUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a backslash is a separator on Windows")
	}
	dir := t.TempDir()
	for _, n := range []string{`odd\name.txt`, "caf\xe9/caf\xe8.txt"} {
		p := filepath.Join(dir, n)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Skipf("this disk refuses names that are not UTF-8: %v", err)
		}
		if err := os.WriteFile(p, []byte(n), 0o644); err != nil {
			t.Skipf("this disk refuses names that are not UTF-8: %v", err)
		}
	}
	d := openDir(t, dir)
	all := walk(t, d, "")
	for p, body := range map[string]string{"odd\uf05cname.txt": `odd\name.txt`, "caf\uf0e9/caf\uf0e8.txt": "caf\xe9/caf\xe8.txt"} {
		if _, ok := all[p]; !ok {
			t.Fatalf("Walk did not report %q: %v", p, keys(all))
		}
		rc, err := d.Open(context.Background(), p)
		if err != nil {
			t.Fatalf("Open(%q): %v", p, err)
		}
		got, _ := io.ReadAll(rc)
		rc.Close()
		if string(got) != body {
			t.Errorf("%q holds %q", p, got)
		}
	}
}

func TestReadDir(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "x/a", "1")
	write(t, dir, "x/sub/b", "22")
	d := openDir(t, dir)
	ctx := context.Background()
	entries, err := d.ReadDir(ctx, "x")
	if err != nil {
		t.Fatal(err)
	}
	source.SortEntries(entries)
	if len(entries) != 2 || entries[0].Path != "x/a" || entries[1].Path != "x/sub" || entries[1].Kind != source.KindDir {
		t.Fatalf("ReadDir(x) = %+v", entries)
	}
	if _, err := d.ReadDir(ctx, "x/a"); !errors.Is(err, source.ErrNotDir) {
		t.Fatalf("ReadDir(file) = %v, want ErrNotDir", err)
	}
	if _, err := d.ReadDir(ctx, "none"); !errors.Is(err, source.ErrNotExist) {
		t.Fatalf("ReadDir(missing) = %v, want ErrNotExist", err)
	}
}
