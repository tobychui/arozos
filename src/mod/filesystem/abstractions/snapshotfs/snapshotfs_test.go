package snapshotfs

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/filesystem/arozfs"
)

// The repository fixtures of mod/backup/repo: snapshot 1 (2026-12-01
// 09:00 UTC, pinned) and snapshot 2 a day later, where readme.txt changed,
// "empty" was removed and docs/new.txt added.
const fixtureDir = "../../../backup/repo/testdata/plain"

type testResolver struct {
	jobs  map[string][]Job
	repos map[string]*repo.Repository
	open  int // repositories handed out and not released
	opens int
}

func (r *testResolver) Jobs(username string) []Job { return r.jobs[username] }

func (r *testResolver) Repository(ctx context.Context, id string) (*repo.Repository, func(), error) {
	rp, ok := r.repos[id]
	if !ok {
		return nil, nil, errors.New("the backup disk is not connected")
	}
	r.open++
	r.opens++
	return rp, func() { r.open-- }, nil
}

func copyDir(t *testing.T, from string) string {
	t.Helper()
	to := t.TempDir()
	err := filepath.WalkDir(from, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		if d.IsDir() {
			return os.MkdirAll(filepath.Join(to, rel), 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(to, rel), b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
	return to
}

func newDrive(t *testing.T) (*SnapshotFileSystem, *testResolver) {
	t.Helper()
	store, err := local.Open(copyDir(t, fixtureDir))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	rp, err := repo.Open(context.Background(), store)
	if err != nil {
		t.Fatal(err)
	}
	res := &testResolver{
		jobs: map[string][]Job{
			"alice": {{ID: "j1", Name: "Fixture"}, {ID: "j2", Name: "fixture"}, {ID: "gone", Name: "On a/missing disk"}},
			"bob":   {{ID: "j3", Name: "Bob's"}},
		},
		repos: map[string]*repo.Repository{"j1": rp, "j2": rp, "j3": rp},
	}
	return New("snapshots", res, Options{}), res
}

// snapNames are the folder names of the fixture's snapshots, newest first.
func snapNames() (string, string) {
	t1 := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	return t1.Add(24 * time.Hour).Local().Format(SnapshotTimeFormat), t1.Local().Format(SnapshotTimeFormat)
}

func rp(t *testing.T, d *SnapshotFileSystem, user, vpath string) string {
	t.Helper()
	p, err := d.VirtualPathToRealPath(vpath, user)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func names(entries []fs.DirEntry) []string {
	out := []string{}
	for _, e := range entries {
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

func TestPaths(t *testing.T) {
	d, _ := newDrive(t)
	newest, _ := snapNames()
	for _, vpath := range []string{"snapshots:/", "snapshots:/Fixture", "snapshots:/Fixture/" + newest + "/docs/new.txt"} {
		real := rp(t, d, "alice", vpath)
		if !strings.HasPrefix(real, realPrefix+"/") || filepath.IsAbs(real) {
			t.Errorf("%s -> %s", vpath, real)
		}
		back, err := d.RealPathToVirtualPath(real, "alice")
		if err != nil || back != vpath {
			t.Errorf("%s -> %s -> %s (%v)", vpath, real, back, err)
		}
		if _, err := d.RealPathToVirtualPath(real, "bob"); err == nil {
			t.Errorf("bob turned alice's path %s into his", real)
		}
	}
	// A name may end with a space.
	spaced := "snapshots:/Fixture/" + newest + "/docs/note "
	if back, err := d.RealPathToVirtualPath(rp(t, d, "alice", spaced), "alice"); err != nil || back != spaced {
		t.Errorf("%q came back as %q, %v", spaced, back, err)
	}
	// Request input joined onto a real path cannot reach another user.
	real := rp(t, d, "alice", "snapshots:/")
	for _, bad := range []string{real + "/../" + "bob", realPrefix + "/0000-bob/Bob's", "files/" + real, ""} {
		if d.FileExists(bad) {
			t.Errorf("%q exists", bad)
		}
	}
	if _, err := d.VirtualPathToRealPath("snapshots:/", "../bob"); err == nil {
		t.Error("a username with a slash was accepted")
	}
}

func TestBrowse(t *testing.T) {
	d, res := newDrive(t)
	newest, oldest := snapNames()
	root, err := d.ReadDir(rp(t, d, "alice", "snapshots:/"))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(names(root), "|"); got != "Fixture|On a-missing disk|fixture (2)" {
		t.Errorf("root %s", got)
	}
	snaps, err := d.ReadDir(rp(t, d, "alice", "snapshots:/Fixture"))
	if err != nil {
		t.Fatal(err)
	}
	if len(snaps) != 2 || snaps[0].Name() != newest || snaps[1].Name() != oldest || !snaps[0].IsDir() {
		t.Errorf("snapshots %v", names(snaps))
	}
	top, err := d.ReadDir(rp(t, d, "alice", "snapshots:/Fixture/"+oldest))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(names(top), "|"); got != "docs|empty|photos|readme.txt" {
		t.Errorf("oldest snapshot holds %s", got)
	}
	top, _ = d.ReadDir(rp(t, d, "alice", "snapshots:/Fixture/"+newest))
	if got := strings.Join(names(top), "|"); got != "docs|photos|readme.txt" {
		t.Errorf("newest snapshot holds %s", got)
	}

	readme := rp(t, d, "alice", "snapshots:/fixture (2)/"+newest+"/readme.txt")
	b, err := d.ReadFile(readme)
	if err != nil || string(b) != "ArozOS backup fixture, second version\n" {
		t.Errorf("readme %q %v", b, err)
	}
	info, err := d.Stat(readme)
	if err != nil || info.IsDir() || info.Size() != int64(len(b)) || info.Name() != "readme.txt" {
		t.Errorf("stat %+v %v", info, err)
	}
	if !d.IsDir(rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/docs")) || d.IsDir(readme) {
		t.Error("IsDir")
	}
	if d.GetFileSize(readme) != int64(len(b)) {
		t.Error("GetFileSize")
	}
	if d.FileExists(rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/empty")) {
		t.Error("a removed file exists in the newest snapshot")
	}
	if d.FileExists(rp(t, d, "alice", "snapshots:/Fixture/2001-01-01 00.00.00")) {
		t.Error("an unknown snapshot exists")
	}
	if _, err := d.ReadDir(rp(t, d, "alice", "snapshots:/On a-missing disk")); err == nil {
		t.Error("a backup on a missing disk was listed")
	}
	if res.open != 0 {
		t.Errorf("%d repositories not released", res.open)
	}

	// Bob sees only his backups.
	root, _ = d.ReadDir(rp(t, d, "bob", "snapshots:/"))
	if got := strings.Join(names(root), "|"); got != "Bob's" {
		t.Errorf("bob's root %s", got)
	}
	if d.FileExists(rp(t, d, "bob", "snapshots:/Fixture")) {
		t.Error("bob reached alice's backup")
	}
}

func TestOpenFile(t *testing.T) {
	d, res := newDrive(t)
	newest, _ := snapNames()
	bin := rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/photos/random.bin")
	f, err := d.Open(bin)
	if err != nil {
		t.Fatal(err)
	}
	if res.open != 1 {
		t.Errorf("an open file holds %d repositories", res.open)
	}
	if _, err := f.Write([]byte("x")); err == nil {
		t.Error("a write to a snapshot file worked")
	}
	if n, err := f.Seek(-10, io.SeekEnd); err != nil || n != 90000-10 {
		t.Fatalf("seek %d %v", n, err)
	}
	tail, _ := io.ReadAll(f)
	whole, _ := d.ReadFile(bin)
	if len(whole) != 90000 || string(tail) != string(whole[len(whole)-10:]) {
		t.Errorf("read %d bytes, tail %x", len(whole), tail)
	}
	f.Close()
	f.Close()
	if res.open != 0 {
		t.Errorf("%d repositories still open after Close", res.open)
	}
	if _, err := d.OpenFile(bin, os.O_RDWR, 0); err == nil {
		t.Error("opened for writing")
	}
	dir, err := d.Open(rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/docs"))
	if err != nil {
		t.Fatal(err)
	}
	list, err := dir.Readdirnames(-1)
	sort.Strings(list)
	if err != nil || strings.Join(list, "|") != "new.txt|notes.md" {
		t.Errorf("Readdirnames %v %v", list, err)
	}
	dir.Close()
}

func TestWritesRefused(t *testing.T) {
	d, _ := newDrive(t)
	p := rp(t, d, "alice", "snapshots:/Fixture/x")
	for name, err := range map[string]error{
		"Mkdir":       d.Mkdir(p, 0o755),
		"MkdirAll":    d.MkdirAll(p, 0o755),
		"Remove":      d.Remove(p),
		"RemoveAll":   d.RemoveAll(p),
		"Rename":      d.Rename(p, p+"y"),
		"WriteFile":   d.WriteFile(p, []byte("x"), 0o644),
		"WriteStream": d.WriteStream(p, strings.NewReader("x"), 0o644),
		"Chmod":       d.Chmod(p, 0o644),
	} {
		if err == nil {
			t.Errorf("%s worked", name)
		}
	}
	if _, err := d.Create(p); err == nil {
		t.Error("Create worked")
	}
}

func TestWalkAndGlob(t *testing.T) {
	d, res := newDrive(t)
	newest, _ := snapNames()
	base := rp(t, d, "alice", "snapshots:/Fixture/"+newest)
	var files []string
	err := d.Walk(base, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if !info.IsDir() {
			files = append(files, strings.TrimPrefix(p, base+"/"))
		}
		return nil
	})
	sort.Strings(files)
	if err != nil || strings.Join(files, "|") != "docs/new.txt|docs/notes.md|photos/random.bin|readme.txt" {
		t.Errorf("walk %v %v", files, err)
	}
	m, err := d.Glob(rp(t, d, "alice", "snapshots:/Fix*/*/docs/*.txt"))
	if err != nil || len(m) != 1 || !strings.HasSuffix(m[0], newest+"/docs/new.txt") {
		t.Errorf("glob %v %v", m, err)
	}
	if res.open != 0 {
		t.Errorf("%d repositories not released", res.open)
	}
}

func TestSnapshotListIsKept(t *testing.T) {
	d, _ := newDrive(t)
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	d.options.Now = func() time.Time { return now }
	p := rp(t, d, "alice", "snapshots:/Fixture")
	d.ReadDir(p)
	first := d.lists["j1"]
	d.ReadDir(p)
	if d.lists["j1"] != first {
		t.Error("the list was read again at once")
	}
	now = now.Add(listTTL + time.Second)
	d.ReadDir(p)
	if d.lists["j1"] == first {
		t.Error("an old list was kept")
	}
	d.Forget("j1")
	if d.lists["j1"] != nil {
		t.Error("Forget kept the list")
	}
}

func TestThumbnailsAndInfo(t *testing.T) {
	d, _ := newDrive(t)
	newest, oldest := snapNames()
	var rendered string
	d.options.Thumbnail = func(osPath string) ([]byte, error) {
		b, err := os.ReadFile(osPath)
		rendered = string(b)
		return []byte("thumb"), err
	}
	d.options.BufferDir = t.TempDir()
	readme := rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/readme.txt")
	k1, err := d.ThumbnailKey(readme)
	if err != nil || k1 == "" {
		t.Fatalf("key %q %v", k1, err)
	}
	// The same content in another snapshot has the same key; other content
	// another one.
	notes := func(snap string) string {
		k, _ := d.ThumbnailKey(rp(t, d, "alice", "snapshots:/Fixture/"+snap+"/docs/notes.md"))
		return k
	}
	if notes(newest) != notes(oldest) || notes(newest) == k1 {
		t.Error("keys do not follow content")
	}
	if _, err := d.ThumbnailKey(rp(t, d, "alice", "snapshots:/Fixture/"+newest+"/docs")); err == nil {
		t.Error("a folder has a thumbnail key")
	}
	b, err := d.RenderThumbnail(readme)
	if err != nil || string(b) != "thumb" || !strings.HasPrefix(rendered, "ArozOS backup fixture") {
		t.Errorf("render %q %v (%q)", b, err, rendered)
	}
	if left, _ := os.ReadDir(d.options.BufferDir); len(left) != 0 {
		t.Errorf("staged copies left: %d", len(left))
	}

	info, err := d.StorageInfo(rp(t, d, "alice", "snapshots:/Fixture/"+oldest+"/readme.txt"))
	if err != nil || info.Type != "snapshots" {
		t.Fatalf("StorageInfo %+v %v", info, err)
	}
	fields := map[string]string{}
	for _, f := range info.Fields {
		fields[f.Key] = f.Value
	}
	if fields["Backup"] != "Fixture" || fields["Pinned"] != "Yes" || fields["Backed up from"] != "user:/Fixture" {
		t.Errorf("fields %v", fields)
	}
	if _, err := d.StorageInfo(rp(t, d, "alice", "snapshots:/")); !errors.Is(err, arozfs.ErrOperationNotSupported) {
		t.Errorf("root info: %v", err)
	}
}

func TestPathOf(t *testing.T) {
	d, res := newDrive(t)
	newest, _ := snapNames()
	snaps, _ := res.repos["j2"].Snapshots(context.Background())
	p, err := d.PathOf(context.Background(), "alice", "j2", snaps[1].ID.String(), "docs/new.txt")
	if err != nil || p != "snapshots:/fixture (2)/"+newest+"/docs/new.txt" {
		t.Fatalf("PathOf %q %v", p, err)
	}
	if !d.FileExists(rp(t, d, "alice", p)) {
		t.Error("the path does not exist on the drive")
	}
	if _, err := d.PathOf(context.Background(), "bob", "j2", snaps[1].ID.String(), ""); err == nil {
		t.Error("bob got a path into alice's backup")
	}
	if _, err := d.PathOf(context.Background(), "alice", "j1", "00", ""); err == nil {
		t.Error("an unknown snapshot has a path")
	}
	if res.open != 0 {
		t.Errorf("%d repositories not released", res.open)
	}
}
