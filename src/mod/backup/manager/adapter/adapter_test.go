package adapter

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
)

// fakeAccess allows everything except the paths it was told to deny.
type fakeAccess struct {
	mu        sync.Mutex
	denyRead  []string
	denyWrite []string
	asked     []string
}

func denied(list []string, vpath string) bool {
	for _, p := range list {
		if vpath == p || strings.HasPrefix(vpath, strings.TrimSuffix(p, "/")+"/") {
			return true
		}
	}
	return false
}

func (a *fakeAccess) CanRead(vpath string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.asked = append(a.asked, "r "+vpath)
	return !denied(a.denyRead, vpath)
}

func (a *fakeAccess) CanWrite(vpath string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.asked = append(a.asked, "w "+vpath)
	return !denied(a.denyWrite, vpath) && !denied(a.denyRead, vpath)
}

func (a *fakeAccess) deny(read, write string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if read != "" {
		a.denyRead = append(a.denyRead, read)
	}
	if write != "" {
		a.denyWrite = append(a.denyWrite, write)
	}
}

// fakeQuota is a storage quota of limit bytes.
type fakeQuota struct {
	mu    sync.Mutex
	limit int64
	used  int64
}

func (q *fakeQuota) HaveSpace(size int64) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.used+size <= q.limit
}

func (q *fakeQuota) Allocate(size int64) {
	q.mu.Lock()
	q.used += size
	q.mu.Unlock()
}

func (q *fakeQuota) Reclaim(size int64) {
	q.mu.Lock()
	q.used -= size
	q.mu.Unlock()
}

func (q *fakeQuota) Used() int64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.used
}

// networkFolder is a folder reached through a drive abstraction, the way
// network drives are, but kept on a temporary folder.
func networkFolder(t *testing.T) Folder {
	dir := t.TempDir()
	fsa := localfs.NewLocalFileSystemAbstraction("net", dir, "public", false)
	return Folder{VPath: "net:/Backups", FS: fsa, Root: filepath.ToSlash(filepath.Join(dir, "Backups"))}
}

func localFolder(t *testing.T) Folder {
	dir := filepath.Join(t.TempDir(), "Backups")
	return Folder{VPath: "disk:/Backups", Local: dir}
}

func TestConformance(t *testing.T) {
	cases := []struct {
		name   string
		folder func(*testing.T) Folder
	}{
		{"network drive", networkFolder},
		{"local disk", localFolder},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			backendtest.RunTree(t, func(t *testing.T) backend.Tree {
				tree, err := OpenTarget(c.folder(t), &fakeAccess{}, nil)
				if err != nil {
					t.Fatalf("OpenTarget: %v", err)
				}
				t.Cleanup(func() { tree.Close() })
				return tree
			})
		})
	}
}

func TestOpenChecksAccess(t *testing.T) {
	cases := []struct {
		name       string
		read       string
		write      string
		readOnly   bool
		wantTarget bool
		wantSource bool
		wantRO     bool
	}{
		{"full access", "", "", false, true, true, true},
		{"read only access", "", "net:/", false, false, true, true},
		{"no access", "net:/", "", false, false, false, false},
		{"read only drive", "", "", true, false, true, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := networkFolder(t)
			f.ReadOnly = c.readOnly
			if err := os.MkdirAll(f.Root, 0o755); err != nil {
				t.Fatal(err)
			}
			access := &fakeAccess{}
			access.deny(c.read, c.write)

			tree, err := OpenTarget(f, access, nil)
			if (err == nil) != c.wantTarget {
				t.Errorf("OpenTarget error = %v, want success %v", err, c.wantTarget)
			}
			if err != nil && !errors.Is(err, ErrAccess) {
				t.Errorf("OpenTarget error %v is not ErrAccess", err)
			}
			if tree != nil {
				tree.Close()
			}
			src, err := OpenSource(f, access)
			if (err == nil) != c.wantSource {
				t.Errorf("OpenSource error = %v, want success %v", err, c.wantSource)
			}
			if src != nil {
				src.Close()
			}
			ro, err := OpenTargetReadOnly(f, access)
			if (err == nil) != c.wantRO {
				t.Errorf("OpenTargetReadOnly error = %v, want success %v", err, c.wantRO)
			}
			if ro != nil {
				if err := ro.Put(context.Background(), "x", strings.NewReader("x"), 1); !errors.Is(err, backend.ErrReadOnly) {
					t.Errorf("Put on a read only target = %v, want ErrReadOnly", err)
				}
				ro.Close()
			}
		})
	}
}

// Access is asked again on every call, so losing it stops a running job.
func TestAccessLostDuringRun(t *testing.T) {
	ctx := context.Background()
	for _, mk := range []func(*testing.T) Folder{networkFolder, localFolder} {
		f := mk(t)
		access := &fakeAccess{}
		tree, err := OpenTarget(f, access, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := tree.Put(ctx, "a/one.txt", strings.NewReader("one"), 3); err != nil {
			t.Fatalf("Put before: %v", err)
		}
		access.deny("", f.VPath+"/a")
		if err := tree.Put(ctx, "a/two.txt", strings.NewReader("two"), 3); !errors.Is(err, ErrAccess) {
			t.Errorf("Put after write access was taken = %v, want ErrAccess", err)
		}
		if err := tree.Delete(ctx, "a/one.txt"); !errors.Is(err, ErrAccess) {
			t.Errorf("Delete after write access was taken = %v, want ErrAccess", err)
		}
		if err := tree.Put(ctx, "b/two.txt", strings.NewReader("two"), 3); err != nil {
			t.Errorf("Put elsewhere: %v", err)
		}
		if _, err := tree.Stat(ctx, "a/one.txt"); err != nil {
			t.Errorf("Stat with read access left: %v", err)
		}
		access.deny(f.VPath+"/a", "")
		if _, err := tree.Stat(ctx, "a/one.txt"); !errors.Is(err, ErrAccess) {
			t.Errorf("Stat after read access was taken = %v, want ErrAccess", err)
		}
		tree.Close()
	}
}

func TestQuota(t *testing.T) {
	ctx := context.Background()
	f := networkFolder(t)
	q := &fakeQuota{limit: 10}
	tree, err := OpenTarget(f, &fakeAccess{}, q)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()

	steps := []struct {
		name    string
		do      func() error
		wantErr error
		used    int64
	}{
		{"write 4 bytes", func() error { return tree.Put(ctx, "a", strings.NewReader("1234"), 4) }, nil, 4},
		{"replace with 6 bytes", func() error { return tree.Put(ctx, "a", strings.NewReader("123456"), 6) }, nil, 6},
		{"over the limit", func() error { return tree.Put(ctx, "b", strings.NewReader("12345"), 5) }, ErrQuota, 6},
		{"fits", func() error { return tree.Put(ctx, "b", strings.NewReader("1234"), 4) }, nil, 10},
		{"rename over another file", func() error { return tree.Rename(ctx, "b", "a") }, nil, 4},
		{"delete", func() error { return tree.Delete(ctx, "a") }, nil, 0},
		{"delete a missing file", func() error { return tree.Delete(ctx, "a") }, nil, 0},
	}
	for _, s := range steps {
		err := s.do()
		if !errors.Is(err, s.wantErr) {
			t.Fatalf("%s: error %v, want %v", s.name, err, s.wantErr)
		}
		if got := q.Used(); got != s.used {
			t.Fatalf("%s: quota used %d, want %d", s.name, got, s.used)
		}
	}
}

func TestPutSizeMismatchLeavesNothing(t *testing.T) {
	ctx := context.Background()
	f := networkFolder(t)
	tree, err := OpenTarget(f, &fakeAccess{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	cases := []struct {
		name string
		data string
		size int64
	}{
		{"short", "abc", 5},
		{"long", "abcdefg", 5},
	}
	for _, c := range cases {
		err := tree.Put(ctx, "x/"+c.name, strings.NewReader(c.data), c.size)
		if !errors.Is(err, backend.ErrSizeMismatch) {
			t.Errorf("%s: Put = %v, want ErrSizeMismatch", c.name, err)
		}
	}
	entries, err := os.ReadDir(filepath.Join(filepath.FromSlash(f.Root), "x"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("left behind: %v", entries)
	}
}

func TestNetworkSource(t *testing.T) {
	ctx := context.Background()
	f := networkFolder(t)
	files := map[string]string{
		"a.txt":         "alpha",
		"docs/b.txt":    "bravo",
		"docs/sub/c.md": "charlie",
	}
	for name, body := range files {
		p := filepath.Join(filepath.FromSlash(f.Root), filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	access := &fakeAccess{}
	src, err := OpenSource(f, access)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()

	var seen []string
	err = source.Walk(ctx, src, "", func(e source.Entry, err error) error {
		if err != nil {
			return err
		}
		seen = append(seen, e.Path+":"+e.Kind.String())
		if e.Kind == source.KindFile {
			rc, err := src.Open(ctx, e.Path)
			if err != nil {
				return err
			}
			b, _ := io.ReadAll(rc)
			rc.Close()
			if string(b) != files[e.Path] {
				t.Errorf("%s reads %q, want %q", e.Path, b, files[e.Path])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("Walk: %v", err)
	}
	want := []string{"a.txt:file", "docs:dir", "docs/b.txt:file", "docs/sub:dir", "docs/sub/c.md:file"}
	sort.Strings(seen)
	sort.Strings(want)
	if strings.Join(seen, " ") != strings.Join(want, " ") {
		t.Errorf("walked %v, want %v", seen, want)
	}

	if _, err := src.Open(ctx, "docs"); !errors.Is(err, source.ErrNotRegular) {
		t.Errorf("Open on a folder = %v, want ErrNotRegular", err)
	}
	if _, err := src.Stat(ctx, "missing"); !errors.Is(err, source.ErrNotExist) {
		t.Errorf("Stat on a missing file = %v, want ErrNotExist", err)
	}
	if _, err := src.ReadDir(ctx, "a.txt"); !errors.Is(err, source.ErrNotDir) {
		t.Errorf("ReadDir on a file = %v, want ErrNotDir", err)
	}

	access.deny(f.VPath+"/docs/sub", "")
	if _, err := src.ReadDir(ctx, "docs/sub"); !errors.Is(err, ErrAccess) {
		t.Errorf("ReadDir after read access was taken = %v, want ErrAccess", err)
	}
	if _, err := src.Open(ctx, "docs/sub/c.md"); !errors.Is(err, ErrAccess) {
		t.Errorf("Open after read access was taken = %v, want ErrAccess", err)
	}
}

func TestFolderVPath(t *testing.T) {
	cases := []struct {
		folder string
		name   string
		want   string
	}{
		{"user:/Backups", "", "user:/Backups/"},
		{"user:/Backups/", "a/b.txt", "user:/Backups/a/b.txt"},
		{"user:/", "", "user:/"},
		{"user:/", "a", "user:/a"},
	}
	for _, c := range cases {
		if got := (Folder{VPath: c.folder}).vpath(c.name); got != c.want {
			t.Errorf("vpath(%q, %q) = %q, want %q", c.folder, c.name, got, c.want)
		}
	}
}

// unsteady answers with an error while down is set, as a drive whose
// connection was lost does.
type unsteady struct {
	filesystem.FileSystemAbstraction
	down bool
}

var errLost = errors.New("connection reset by peer")

func (u *unsteady) Stat(p string) (os.FileInfo, error) {
	if u.down {
		return nil, errLost
	}
	return u.FileSystemAbstraction.Stat(p)
}

func (u *unsteady) FileExists(p string) bool {
	return !u.down && u.FileSystemAbstraction.FileExists(p)
}

func (u *unsteady) ReadDir(p string) ([]os.DirEntry, error) {
	if u.down {
		return nil, errLost
	}
	return u.FileSystemAbstraction.ReadDir(p)
}

// A lost connection is not the same as a missing file.
func TestLostConnectionIsNotMissing(t *testing.T) {
	ctx := context.Background()
	f := networkFolder(t)
	drive := &unsteady{FileSystemAbstraction: f.FS}
	f.FS = drive
	tree, err := OpenTarget(f, &fakeAccess{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := tree.Put(ctx, "a.txt", strings.NewReader("hello"), 5); err != nil {
		t.Fatal(err)
	}
	src, err := OpenSource(f, &fakeAccess{})
	if err != nil {
		t.Fatal(err)
	}
	drive.down = true
	if _, err := tree.Stat(ctx, "a.txt"); !errors.Is(err, errLost) {
		t.Errorf("Stat = %v", err)
	}
	if _, err := src.Stat(ctx, "a.txt"); !errors.Is(err, errLost) {
		t.Errorf("source Stat = %v", err)
	}
	if err := tree.Delete(ctx, "a.txt"); err == nil {
		t.Error("Delete reported success without a connection")
	}
	if err := tree.Put(ctx, "a.txt", strings.NewReader("new"), 3); err == nil {
		t.Error("Put reported success without a connection")
	}
	drive.down = false
	if i, err := tree.Stat(ctx, "a.txt"); err != nil || i.Size != 5 {
		t.Errorf("afterwards the file is %+v, %v", i, err)
	}
}

// vague drives give an error of their own for a missing file.
type vague struct {
	filesystem.FileSystemAbstraction
}

func (v vague) Stat(p string) (os.FileInfo, error) {
	fi, err := v.FileSystemAbstraction.Stat(p)
	if err != nil {
		return nil, errors.New("SSH_FX_FAILURE")
	}
	return fi, nil
}

func TestMissingOnVagueDrives(t *testing.T) {
	ctx := context.Background()
	f := networkFolder(t)
	f.FS = vague{f.FS}
	tree, err := OpenTarget(f, &fakeAccess{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := tree.Put(ctx, "dir/a.txt", strings.NewReader("hello"), 5); err != nil {
		t.Errorf("Put into an empty folder = %v", err)
	}
	if err := f.FS.WriteFile(f.Root+"/b.txt", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := tree.Stat(ctx, "none.txt"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("Stat = %v", err)
	}
	if err := tree.Delete(ctx, "none.txt"); err != nil {
		t.Errorf("Delete = %v", err)
	}
}

// A backslash or a byte that is not UTF-8 in the name of a file on a server.
func TestOddNamesOnNetworkSource(t *testing.T) {
	s := &fsSource{fs: networkFolder(t).FS, root: "/srv/data"}
	for p, want := range map[string]string{
		"a/b.txt":           "/srv/data/a/b.txt",
		"caf\uf0e9.txt":     "/srv/data/caf\xe9.txt",
		"box\uf001.txt":     "/srv/data/box\uf001.txt",
		"..\uf05c..\uf05cx": "", // would be read as ../../x
		"a\uf05cb.txt":      "",
		"../x":              "",
		`a\b`:               "",
	} {
		got, err := s.full(p)
		if got != want || (err != nil) != (want == "") {
			t.Errorf("full(%q) = %q, %v, want %q", p, got, err, want)
		}
	}
}

func TestReadOnlyTargetIsNotCreated(t *testing.T) {
	for _, f := range []Folder{networkFolder(t), localFolder(t)} {
		f.Root += "/not-there"
		if f.Local != "" {
			f.Local = filepath.Join(f.Local, "not-there")
		}
		if _, err := OpenTargetReadOnly(f, &fakeAccess{}); err == nil {
			t.Errorf("%s: a missing folder opened", f.VPath)
		}
		if f.FS != nil && f.FS.FileExists(f.Root) {
			t.Errorf("%s: opening for reading made the folder", f.VPath)
		}
	}
}

// Only drives that really have permission bits may pass them on: SMB, WebDAV
// and FTP drives make some up.
func TestPermissionsOfNetworkSource(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no permission bits")
	}
	f := networkFolder(t)
	if err := os.MkdirAll(f.Root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.Root, "run.sh"), []byte("#!/bin/sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, real := range []bool{true, false} {
		f.Permissions = real
		s, err := OpenSource(f, &fakeAccess{})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		var want fs.FileMode
		if real {
			want = 0o755
		}
		if e, err := s.Stat(context.Background(), "run.sh"); err != nil || e.Mode != want || e.Kind != source.KindFile {
			t.Errorf("real %v: Stat = %+v, %v; want mode %o", real, e, err, want)
		}
		if list, err := s.ReadDir(context.Background(), ""); err != nil || len(list) != 1 || list[0].Mode != want {
			t.Errorf("real %v: ReadDir = %+v, %v; want mode %o", real, list, err, want)
		}
	}
}

func TestSetModeNeedsWriteAccess(t *testing.T) {
	ctx := context.Background()
	a := &fakeAccess{}
	local, err := OpenTarget(localFolder(t), a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	if err := local.Put(ctx, "docs/run.sh", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	m := backend.Modes(local)
	if runtime.GOOS == "windows" {
		if m != nil {
			t.Error("a Windows disk said it keeps permission bits")
		}
		return
	}
	if m == nil {
		t.Fatal("a local disk said it keeps no permission bits")
	}
	if err := m.SetMode(ctx, "docs/run.sh", 0o750); err != nil {
		t.Fatal(err)
	}
	a.deny("", "disk:/Backups")
	if err := m.SetMode(ctx, "docs/run.sh", 0o777); !errors.Is(err, ErrAccess) {
		t.Errorf("SetMode without write access = %v, want ErrAccess", err)
	}
	if info, err := local.Stat(ctx, "docs/run.sh"); err != nil || info.Mode != 0o750 {
		t.Errorf("Stat = %+v, %v; want mode 750", info, err)
	}

	network, err := OpenTarget(networkFolder(t), &fakeAccess{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer network.Close()
	if backend.Modes(network) != nil {
		t.Error("a network drive said it keeps permission bits")
	}
}
