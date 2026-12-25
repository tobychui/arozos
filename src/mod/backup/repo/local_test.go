package repo

import (
	"bytes"
	"context"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/local"
)

// Repairs on real files: a damaged pack is read and replaced at once, which
// Windows only allows when nothing holds it open.
func TestRepairLocal(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	files := manyFiles(4)
	writeTree(t, src, files)
	store, err := local.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	r := newRepo(t, store, "pw").Repo
	c := &clock{baseTime}
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})
	packs := packNames(t, store)
	good := map[string][]byte{}
	for _, p := range packs {
		good[p] = read(t, store, p)
	}
	damage(t, store, packs[0], 10, 1000, 200000)
	if err := store.Delete(ctx, packs[1]); err != nil {
		t.Fatal(err)
	}
	if res := repair(t, r, RepairOptions{Share: 1}); res.Rebuilt != 2 || !res.Clean() {
		t.Fatalf("repair: %+v", res)
	}
	for _, p := range packs {
		if !bytes.Equal(read(t, store, p), good[p]) {
			t.Errorf("%s is not what it was", p)
		}
	}
	checkAll(t, r)
}
