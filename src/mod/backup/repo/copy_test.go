package repo

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

func copyRepo(t *testing.T, from, to backend.Store, co CopyOptions) *CopyResult {
	t.Helper()
	res, err := Copy(context.Background(), from, to, testOpts(nil), co)
	if err != nil {
		t.Fatalf("Copy: %v", err)
	}
	return res
}

// openCopy opens a copy and checks every object of it.
func openCopy(t *testing.T, s backend.Store, pass string) *Repository {
	t.Helper()
	r, err := Open(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	if pass != "" {
		if err := r.Unlock(context.Background(), crypto.Secret{Passphrase: pass}, ""); err != nil {
			t.Fatalf("the copy does not open with the passphrase: %v", err)
		}
	}
	checkAll(t, r)
	return r
}

func TestCopy(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	writeTree(t, src, manyFiles(4))
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "pw").Repo
	c := &clock{baseTime}
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})

	dst := memory.New(memory.Options{})
	res := copyRepo(t, store, dst, CopyOptions{})
	if !res.Created || res.Copied != res.Objects || res.Snapshots != 1 || len(res.Damaged) != 0 {
		t.Fatalf("first copy: %+v", res)
	}
	cp := openCopy(t, dst, "pw")
	if cp.ID() != r.ID() {
		t.Errorf("the copy has id %s, the original %s", cp.ID(), r.ID())
	}
	if ri := recoveryOf(t, cp); ri.Records == 0 {
		t.Error("the recovery records were not copied")
	}

	// Nothing changed, nothing is written.
	if res := copyRepo(t, store, dst, CopyOptions{}); res.Copied != 0 || res.Removed != 0 || res.Created {
		t.Errorf("second copy: %+v", res)
	}

	// A new snapshot brings only what is new.
	before := len(packNames(t, dst))
	writeTree(t, src, map[string][]byte{"new.bin": random(77, 2<<20)})
	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{Recovery: 10}).Snapshot
	res = copyRepo(t, store, dst, CopyOptions{})
	if res.Copied == 0 || res.Copied >= res.Objects || res.Snapshots != 2 {
		t.Errorf("copy after a backup: %+v", res)
	}
	if len(packNames(t, dst)) <= before {
		t.Error("the new packs were not copied")
	}
	openCopy(t, dst, "pw")

	// What the original forgets and prunes leaves the copy too.
	snaps, _ := r.Snapshots(ctx)
	var first pack.ID
	for _, s := range snaps {
		if s.ID != second.ID {
			first = s.ID
		}
	}
	os.Remove(filepath.Join(src, "new.bin"))
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{second.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Prune(ctx, testOpts(c), PruneOptions{Delay: -1}); err != nil {
		t.Fatal(err)
	}
	res = copyRepo(t, store, dst, CopyOptions{})
	if res.Removed == 0 || res.Snapshots != 1 || res.Held != 0 {
		t.Errorf("copy after a prune: %+v", res)
	}
	if got, want := len(packNames(t, dst)), len(packNames(t, store)); got != want {
		t.Errorf("the copy has %d packs, the original %d", got, want)
	}
	cp = openCopy(t, dst, "pw")
	if s, err := cp.FindSnapshot(ctx, "latest"); err != nil || s.ID != first {
		t.Errorf("latest snapshot of the copy: %v %v", s, err)
	}
}

func TestCopyHoldsMassRemoval(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	writeTree(t, src, map[string][]byte{"a.txt": text(1, 3000)})
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	var ids []pack.ID
	for i := 0; i < 6; i++ {
		writeTree(t, src, map[string][]byte{"a.txt": text(i+2, 3000)})
		c.add(time.Hour)
		ids = append(ids, runBackup(t, r, src, c, BackupOptions{}).Snapshot.ID)
	}
	dst := memory.New(memory.Options{})
	copyRepo(t, store, dst, CopyOptions{})

	if _, err := r.Forget(ctx, testOpts(c), ids[:5]); err != nil {
		t.Fatal(err)
	}
	res := copyRepo(t, store, dst, CopyOptions{})
	if res.Held != 5 || res.Removed != 0 || res.Snapshots != 6 {
		t.Errorf("a copy removed most of its snapshots: %+v", res)
	}
	openCopy(t, dst, "")

	// One at a time, as retention removes them, is fine.
	res = copyRepo(t, store, dst, CopyOptions{DeletePercent: 100})
	if res.Held != 0 || res.Snapshots != 1 {
		t.Errorf("copy with the limit raised: %+v", res)
	}
}

func TestCopyDamage(t *testing.T) {
	ctx := context.Background()
	r, store, _, _ := protectedRepo(t, "pw", manyFiles(4))
	dst := memory.New(memory.Options{})
	copyRepo(t, store, dst, CopyOptions{})
	packs := packNames(t, store)

	// A pack that rots in the original is never copied. One the copy
	// already has is not even read without Check; the other is refused.
	damage(t, store, packs[0], 1000)
	dst.Delete(ctx, packs[1])
	damage(t, store, packs[1], 2000)
	res := copyRepo(t, store, dst, CopyOptions{})
	if len(res.Damaged) != 1 || res.Damaged[0] != packs[1] || res.Copied != 0 {
		t.Fatalf("copy of a damaged original: %+v", res)
	}
	if res := copyRepo(t, store, dst, CopyOptions{Check: true}); len(res.Damaged) != 1 || res.Fixed != 0 {
		t.Fatalf("check against a damaged original: %+v", res)
	}
	if got := read(t, dst, packs[0]); !intact(got, packs[0]) {
		t.Error("check replaced a good pack of the copy with a damaged one")
	}
	if _, err := dst.Stat(ctx, packs[1]); !errors.Is(err, backend.ErrNotExist) {
		t.Error("a damaged pack was stored in the copy")
	}
	// The copy repairs the original.
	from, err := Open(ctx, dst)
	if err != nil {
		t.Fatal(err)
	}
	rep := repair(t, r, RepairOptions{Share: 1, From: from})
	if rep.Damaged != 2 || rep.Rebuilt+rep.Fetched != 2 || !rep.Clean() {
		t.Errorf("repair from the copy: %+v", rep)
	}

	// Check finds rot in the copy and writes the object again.
	copyRepo(t, store, dst, CopyOptions{})
	damage(t, dst, packs[2], 3000)
	if res := copyRepo(t, store, dst, CopyOptions{}); res.Fixed != 0 || res.Copied != 0 {
		t.Errorf("a copy without Check read its objects: %+v", res)
	}
	res = copyRepo(t, store, dst, CopyOptions{Check: true})
	if res.Fixed != 1 || res.Checked != res.Objects {
		t.Errorf("check of the copy: %+v", res)
	}
	openCopy(t, dst, "pw")
}

// intact reports whether data matches the id in its object name.
func intact(data []byte, name string) bool {
	sum, ok := addressed(name)
	h := sha256.Sum256(data)
	return ok && hex.EncodeToString(h[:]) == sum
}

func TestCopyKeysAndPlaces(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	writeTree(t, src, map[string][]byte{"a.txt": text(1, 3000)})
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "old pass").Repo
	runBackup(t, r, src, &clock{baseTime}, BackupOptions{})
	dst := memory.New(memory.Options{})
	copyRepo(t, store, dst, CopyOptions{})

	if err := r.ChangePassphrase(ctx, testOpts(nil), "new pass", fastArgon); err != nil {
		t.Fatal(err)
	}
	copyRepo(t, store, dst, CopyOptions{})
	openCopy(t, dst, "new pass")
	cp, _ := Open(ctx, dst)
	if err := cp.Unlock(ctx, crypto.Secret{Passphrase: "old pass"}, ""); err == nil {
		t.Error("the old passphrase still opens the copy")
	}

	t.Run("a folder with files", func(t *testing.T) {
		other := memory.New(memory.Options{})
		write(t, other, "holiday.jpg", []byte("x"))
		if _, err := Copy(ctx, store, other, testOpts(nil), CopyOptions{}); !errors.Is(err, ErrNotEmpty) {
			t.Errorf("Copy into a folder with files: %v", err)
		}
	})
	t.Run("another backup", func(t *testing.T) {
		other := memory.New(memory.Options{})
		newRepo(t, other, "")
		if _, err := Copy(ctx, store, other, testOpts(nil), CopyOptions{}); !errors.Is(err, ErrOtherBackup) {
			t.Errorf("Copy over another backup: %v", err)
		}
	})
	t.Run("not a repository", func(t *testing.T) {
		empty := memory.New(memory.Options{})
		if _, err := Copy(ctx, empty, memory.New(memory.Options{}), testOpts(nil), CopyOptions{}); !errors.Is(err, backup.ErrNotABackup) {
			t.Errorf("Copy of an empty folder: %v", err)
		}
	})
	t.Run("canceled", func(t *testing.T) {
		cctx, cancel := context.WithCancel(ctx)
		cancel()
		if _, err := Copy(cctx, store, memory.New(memory.Options{}), testOpts(nil), CopyOptions{}); err == nil {
			t.Error("a canceled copy reported success")
		}
	})
}
