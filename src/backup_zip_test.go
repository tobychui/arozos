package main

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/source/localdir"
	fs "imuslab.com/arozos/mod/filesystem"
)

// zipRepo backs files up and returns the repository, its store and the
// snapshot. Each batch is a run of its own, so its files are in packs of
// their own.
func zipRepo(t *testing.T, batches ...map[string][]byte) (*memory.Tree, *repo.Snapshot) {
	t.Helper()
	ctx := context.Background()
	store := memory.New(memory.Options{})
	res, err := repo.Create(ctx, store, repo.CreateOptions{Label: "test"})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	var snap *repo.Snapshot
	for _, files := range batches {
		for name, data := range files {
			p := filepath.Join(dir, filepath.FromSlash(name))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, data, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		src, err := localdir.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		br, err := res.Repo.Backup(ctx, src, &backup.Options{CacheDir: t.TempDir()}, repo.BackupOptions{Job: "j"})
		src.Close()
		if err != nil {
			t.Fatal(err)
		}
		snap = br.Snapshot
	}
	return store, snap
}

func unzip(t *testing.T, b []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		out[f.Name] = string(data)
	}
	return out
}

func TestSnapshotZip(t *testing.T) {
	ctx := context.Background()
	noise := func(seed int64, n int) []byte {
		b := make([]byte, n)
		rand.New(rand.NewSource(seed)).Read(b)
		return b
	}
	big := bytes.Repeat([]byte("a big file that is read twice. "), zipInMemory/31+1000)
	good := map[string][]byte{"top/a.txt": []byte("a"), "top/big.log": big, "top/sub/b.jpg": noise(1, 5000), "top/Missing files.txt": []byte("mine"), "top/empty": nil}
	hurt := map[string][]byte{"top/bad.bin": noise(2, 200000), "top/sub/bad too.bin": noise(3, 200000)}
	store, snap := zipRepo(t, good, hurt)
	open := func() *repo.Repository {
		r, err := repo.Open(ctx, store)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}

	var whole bytes.Buffer
	if n, err := writeSnapshotZip(ctx, &whole, open(), snap, "top"); err != nil || n != 0 {
		t.Fatalf("a good backup: %d missing, %v", n, err)
	}
	files := unzip(t, whole.Bytes())
	if len(files) != len(good)+len(hurt)+1 { // and the folder
		t.Errorf("%d entries", len(files))
	}

	r := open()
	for _, data := range hurt {
		damageData(t, store, data)
	}
	var part bytes.Buffer
	n, err := writeSnapshotZip(ctx, &part, open(), snap, "top")
	if err != nil || n != 2 {
		t.Fatalf("a damaged backup: %d missing, %v", n, err)
	}
	files = unzip(t, part.Bytes())
	for name, data := range good {
		if files[strings.TrimPrefix(name, "top/")] != string(data) {
			t.Errorf("%s is missing or wrong", name)
		}
	}
	note := files["Missing files (2).txt"]
	for name := range hurt {
		name = strings.TrimPrefix(name, "top/")
		if _, there := files[name]; there {
			t.Errorf("the damaged %s is in the zip file", name)
		}
		if !strings.Contains(note, name+": ") {
			t.Errorf("the note does not name %s: %q", name, note)
		}
	}

	// A folder whose list is damaged is left out, too.
	top, err := r.Lookup(ctx, snap, "top/sub")
	if err != nil {
		t.Fatal(err)
	}
	f := faulty.NewStore(store)
	lost := false
	f.Add(faulty.Rule{Op: faulty.OpGet, Match: func(string) bool { return lost }})
	r2, err := repo.Open(ctx, f)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r2.Lookup(ctx, snap, "top"); err != nil {
		t.Fatal(err)
	}
	lost = true
	z := &snapshotZip{ctx: ctx, rp: r2, zw: zip.NewWriter(io.Discard)}
	if err := z.folder("sub", *top.Subtree, nil); err != nil || z.count != 1 || !strings.HasPrefix(z.missing[0], "sub/: ") {
		t.Errorf("an unreadable folder: %v, %v", z.missing, err)
	}

	// A download nobody waits for ends.
	gone, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := writeSnapshotZip(gone, io.Discard, open(), snap, "top"); !errors.Is(err, context.Canceled) {
		t.Errorf("a canceled download = %v", err)
	}
}

// damageData flips a byte of a file's data in the pack that holds it. Random
// data is stored as it is.
func damageData(t *testing.T, store *memory.Tree, data []byte) {
	t.Helper()
	mid := len(data) / 2
	for name, content := range store.Files() {
		at := strings.Index(content, string(data[mid:mid+64]))
		if at < 0 {
			continue
		}
		c := []byte(content)
		c[at] ^= 0xff
		if err := store.Put(context.Background(), name, bytes.NewReader(c), int64(len(c))); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatal("the data is in no pack")
}

func TestPerUserDrives(t *testing.T) {
	withDrives(t,
		&fs.FileSystemHandler{UUID: "home", Hierarchy: "user"},
		&fs.FileSystemHandler{UUID: "bk", Hierarchy: "backup"},
		&fs.FileSystemHandler{UUID: "media", Hierarchy: "public"},
	)
	for p, want := range map[string]bool{"home:/a": true, "bk:/": true, "media:/a": false, "nothere:/a": false} {
		if got := (backupHost{}).PerUser(p); got != want {
			t.Errorf("PerUser(%s) = %v", p, got)
		}
	}
}
