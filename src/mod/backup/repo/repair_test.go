package repo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

func packNames(t *testing.T, s backend.Store) []string {
	t.Helper()
	var out []string
	if err := s.List(context.Background(), dataDir, func(i backend.Info) error { out = append(out, i.Name); return nil }); err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

func read(t *testing.T, s backend.Store, name string) []byte {
	t.Helper()
	rc, err := s.Get(context.Background(), name, 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	defer rc.Close()
	b, err := io.ReadAll(rc)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func write(t *testing.T, s backend.Store, name string, b []byte) {
	t.Helper()
	if err := s.Put(context.Background(), name, bytes.NewReader(b), int64(len(b))); err != nil {
		t.Fatal(err)
	}
}

func damage(t *testing.T, s backend.Store, name string, at ...int) {
	t.Helper()
	b := read(t, s, name)
	for _, i := range at {
		b[i%len(b)] ^= 0x10
	}
	write(t, s, name, b)
}

// copyStore copies every object, as a copy of the backup folder would.
func copyStore(t *testing.T, s backend.Store) *memory.Tree {
	t.Helper()
	out := memory.New(memory.Options{})
	var names []string
	s.List(context.Background(), "", func(i backend.Info) error { names = append(names, i.Name); return nil })
	for _, n := range names {
		write(t, out, n, read(t, s, n))
	}
	return out
}

func checkAll(t *testing.T, r *Repository) {
	t.Helper()
	res, err := r.Check(context.Background(), testOpts(nil), CheckOptions{ReadData: 1})
	if err != nil || !res.Clean() || !res.Structural {
		t.Fatalf("check: %+v %v", res, err)
	}
}

func recoveryOf(t *testing.T, r *Repository) RecoveryInfo {
	t.Helper()
	ri, err := r.Recovery(context.Background())
	if err != nil || ri == nil {
		t.Fatalf("Recovery: %v %v", ri, err)
	}
	return *ri
}

// manyFiles gives a repository of about n packs of 1 MiB.
func manyFiles(n int) map[string][]byte {
	files := map[string][]byte{"notes.txt": text(5, 4000)}
	for i := 0; i < n; i++ {
		files[fmt.Sprintf("photos/%02d.bin", i)] = random(uint64(100+i), 1<<20)
	}
	return files
}

// protectedRepo has one snapshot and recovery records.
func protectedRepo(t *testing.T, pass string, files map[string][]byte) (*Repository, *memory.Tree, string, *clock) {
	t.Helper()
	src := t.TempDir()
	writeTree(t, src, files)
	store := memory.New(memory.Options{})
	r := newRepo(t, store, pass).Repo
	c := &clock{baseTime}
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})
	return r, store, src, c
}

func repair(t *testing.T, r *Repository, ro RepairOptions) *RepairResult {
	t.Helper()
	res, err := r.Repair(context.Background(), testOpts(nil), ro)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestRunsKeepRecordsUpToDate(t *testing.T) {
	ctx := context.Background()
	r, store, src, c := protectedRepo(t, "pw", manyFiles(12))
	ri := recoveryOf(t, r)
	if ri.Uncovered != 0 || ri.Covered != countPacks(t, store) || ri.Records != 1 {
		t.Fatalf("after the first run: %+v", ri)
	}
	var data int64
	store.List(ctx, dataDir, func(i backend.Info) error { data += i.Size; return nil })
	// The parity of 20 packs, of which 12 are there.
	if ri.Bytes > data/4 {
		t.Errorf("records of %d bytes for %d bytes of packs", ri.Bytes, data)
	}

	// Small runs go on filling the same record.
	for i := 0; i < 3; i++ {
		c.add(time.Hour)
		writeTree(t, src, map[string][]byte{fmt.Sprintf("new%d.bin", i): random(uint64(500+i), 300<<10)})
		res := runBackup(t, r, src, c, BackupOptions{Recovery: 10})
		if res.Protect == nil || res.Protect.Packs != 1 {
			t.Errorf("run %d: %+v", i, res.Protect)
		}
		if ri := recoveryOf(t, r); ri.Uncovered != 0 || ri.Records != 1 {
			t.Errorf("run %d: %+v", i, ri)
		}
	}
	// A run without changes writes nothing new but its snapshot's copy.
	before := ri.Bytes
	c.add(time.Hour)
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})
	if ri := recoveryOf(t, r); ri.Bytes < before || ri.Uncovered != 0 {
		t.Errorf("after a run without changes: %+v", ri)
	}
	copies, _ := recovery.Copies(ctx, store)
	if len(copies) != 1+2+5 { // manifest, keys, snapshots
		t.Errorf("second copies: %v", copies)
	}

	// Packs of runs without recovery records are covered by the next one
	// with them.
	c.add(time.Hour)
	writeTree(t, src, map[string][]byte{"uncovered.bin": random(900, 2<<20)})
	runBackup(t, r, src, c, BackupOptions{})
	if ri := recoveryOf(t, r); ri.Uncovered == 0 {
		t.Error("a run without recovery records covered its packs")
	}
	if pr, err := r.Protect(ctx, testOpts(nil), 0); err != nil || pr.Packs == 0 {
		t.Fatalf("Protect: %+v %v", pr, err)
	}
	if ri := recoveryOf(t, r); ri.Uncovered != 0 {
		t.Errorf("after Protect: %+v", ri)
	}
	if err := r.Unprotect(ctx, testOpts(nil)); err != nil {
		t.Fatal(err)
	}
	if ri, err := r.Recovery(ctx); ri != nil || err != nil {
		t.Errorf("after Unprotect: %+v %v", ri, err)
	}
	if _, err := r.Backup(ctx, openSource(t, src), testOpts(c), BackupOptions{Recovery: 3}); err == nil {
		t.Error("3 percent was taken")
	}
}

func TestRepairPacks(t *testing.T) {
	ctx := context.Background()
	for _, pass := range []string{"", "pw"} {
		r, store, _, _ := protectedRepo(t, pass, manyFiles(12))
		good := copyStore(t, store)
		packs := packNames(t, store)
		var big []string
		for _, p := range packs {
			if len(read(t, store, p)) > 900<<10 {
				big = append(big, p)
			}
		}
		for _, tt := range []struct {
			name   string
			share  float64
			damage func()
		}{
			{"one flipped bit", 1, func() { damage(t, store, big[3], 700000) }},
			{"two lost packs", 0, func() { store.Delete(ctx, packs[0]); store.Delete(ctx, packs[7]) }},
			{"damage in every pack", 1, func() {
				for i, p := range big {
					damage(t, store, p, (i/2)*65536+100)
				}
			}},
			{"a pack cut short", 0, func() { write(t, store, big[4], read(t, store, big[4])[:100000]) }},
			{"a pack emptied", 0, func() { write(t, store, packs[4], nil) }},
		} {
			// Keys, snapshots and index are fine, so this also works
			// without the key.
			for _, locked := range []bool{false, true} {
				tt.damage()
				use := r
				if locked && pass != "" {
					use, _ = Open(ctx, store)
				}
				res := repair(t, use, RepairOptions{Share: tt.share})
				if !res.Clean() || !res.Found() || res.Damaged == 0 || res.Rebuilt != res.Damaged || res.LostCount != 0 {
					t.Fatalf("%q, %s: %+v", pass, tt.name, res)
				}
				for _, p := range packs {
					if !bytes.Equal(read(t, store, p), read(t, good, p)) {
						t.Fatalf("%q, %s: %s is not what it was", pass, tt.name, p)
					}
				}
				checkAll(t, r)
			}
		}
		res := repair(t, r, RepairOptions{Share: 1})
		if res.Found() || !res.Clean() || res.PacksRead != len(packs) || !res.RoundDone || res.Recovery.Uncovered != 0 {
			t.Errorf("%q: repair of a good backup: %+v", pass, res)
		}
	}
}

// Damaged records are noticed and made again.
func TestRepairRecords(t *testing.T) {
	ctx := context.Background()
	r, store, _, _ := protectedRepo(t, "", manyFiles(4))
	record := func() (name string) {
		store.List(ctx, recovery.Dir, func(i backend.Info) error {
			if strings.HasSuffix(i.Name, ".rec") {
				name = i.Name
			}
			return nil
		})
		return name
	}
	for _, at := range []int{100, 100000, 100001} { // the first header, the parity
		damage(t, store, record(), at)
		if chk, err := r.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1}); err != nil || chk.Clean() || len(chk.Recovery.Damaged) != 1 {
			t.Errorf("damage at %d: check %+v %v", at, chk, err)
		}
		if res := repair(t, r, RepairOptions{Share: 1}); res.RecordsRenewed != 1 || !res.Clean() || res.Recovery.Uncovered != 0 {
			t.Errorf("damage at %d: %+v", at, res)
		}
		if res := repair(t, r, RepairOptions{Share: 1}); res.Found() {
			t.Errorf("damage at %d: the second repair still found something: %+v", at, res)
		}
	}
	size := len(read(t, store, record()))
	damage(t, store, record(), 100, size-40) // both headers
	b := read(t, store, record())
	if res := repair(t, r, RepairOptions{Share: 1}); res.RecordsRenewed != 1 || res.Recovery.Uncovered != 0 {
		t.Errorf("both headers, with a catalog: %+v", res)
	}
	write(t, store, record(), b)
	store.Delete(ctx, recovery.CatalogName)
	if ri := recoveryOf(t, r); len(ri.Damaged) != 1 || ri.Covered != 0 {
		t.Errorf("Recovery of a damaged record: %+v", ri)
	}
	if res := repair(t, r, RepairOptions{}); res.RecordsRenewed != 1 || res.Recovery.Uncovered != 0 || res.Recovery.Records != 1 {
		t.Errorf("both headers: %+v", res)
	}
}

// Keys, snapshots, pins and the manifest come back from their copies.
func TestRepairObjects(t *testing.T) {
	ctx := context.Background()
	r, store, src, c := protectedRepo(t, "pw", sampleFiles())
	first, _ := r.FindSnapshot(ctx, "latest")
	if err := r.Pin(ctx, first.ID, "keep", c.now()); err != nil {
		t.Fatal(err)
	}
	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{Recovery: 10}).Snapshot
	var keys []string
	store.List(ctx, keysDir, func(i backend.Info) error { keys = append(keys, i.Name); return nil })
	damage(t, store, keys[0], 10)
	store.Delete(ctx, keys[1])
	damage(t, store, objectName(snapshotDir, ".snap", first.ID), 20)
	store.Delete(ctx, objectName(snapshotDir, ".snap", second.ID))
	store.Delete(ctx, pinDir+first.ID.String())
	damage(t, store, backup.ManifestName, 3)

	if _, err := Open(ctx, store); err == nil {
		t.Fatal("opened with a damaged manifest")
	}
	if ok, err := recovery.FixManifest(ctx, store); !ok || err != nil {
		t.Fatalf("FixManifest: %v %v", ok, err)
	}
	locked, err := Open(ctx, store)
	if err != nil {
		t.Fatal(err)
	}
	res := repair(t, locked, RepairOptions{})
	if len(res.Objects) != 5 || !res.Clean() {
		t.Errorf("repair: %+v", res)
	}
	if err := locked.Unlock(ctx, crypto.Secret{Passphrase: "pw"}, ""); err != nil {
		t.Fatal(err)
	}
	snaps, err := locked.Snapshots(ctx)
	if err != nil || len(snaps) != 2 || !snaps[0].Pinned {
		t.Errorf("snapshots after the repair: %v %v", snaps, err)
	}
	checkAll(t, locked)
}

// What was removed on purpose must not come back.
func TestRepairDoesNotUndo(t *testing.T) {
	ctx := context.Background()
	r, store, src, c := protectedRepo(t, "old", sampleFiles())
	first, _ := r.FindSnapshot(ctx, "latest")
	if err := r.Pin(ctx, first.ID, "keep", c.now()); err != nil {
		t.Fatal(err)
	}
	c.add(time.Hour)
	writeTree(t, src, map[string][]byte{"b.txt": []byte("b")})
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})
	if err := r.ChangePassphrase(ctx, testOpts(c), "new", fastArgon); err != nil {
		t.Fatal(err)
	}
	if err := r.Unpin(ctx, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{first.ID}); err != nil {
		t.Fatal(err)
	}
	if res := repair(t, r, RepairOptions{Share: 1}); res.Found() || !res.Clean() {
		t.Errorf("repair: %+v", res)
	}
	again, _ := Open(ctx, store)
	if err := again.Unlock(ctx, crypto.Secret{Passphrase: "old"}, ""); !errors.Is(err, crypto.ErrWrongSecret) {
		t.Errorf("the old passphrase = %v", err)
	}
	if err := again.Unlock(ctx, crypto.Secret{Passphrase: "new"}, ""); err != nil {
		t.Fatal(err)
	}
	snaps, _ := again.Snapshots(ctx)
	if len(snaps) != 1 || snaps[0].ID == first.ID {
		t.Errorf("snapshots: %v", snaps)
	}
	// The new passphrase has a second copy at once.
	store.List(ctx, keysDir, func(i backend.Info) error { store.Delete(ctx, i.Name); return nil })
	if res := repair(t, again, RepairOptions{}); len(res.Objects) != 2 {
		t.Errorf("keys brought back: %v", res.Objects)
	}
	again, _ = Open(ctx, store)
	if err := again.Unlock(ctx, crypto.Secret{Passphrase: "new"}, ""); err != nil {
		t.Errorf("after the keys were repaired: %v", err)
	}
}

// Damage past repair costs only the files in it, and the next run heals
// those from the source, in old snapshots too.
func TestRepairThenBackup(t *testing.T) {
	ctx := context.Background()
	for _, pass := range []string{"", "pw"} {
		src := t.TempDir()
		files := manyFiles(5)
		writeTree(t, src, files)
		store := memory.New(memory.Options{})
		r := newRepo(t, store, pass).Repo
		c := &clock{baseTime}
		runBackup(t, r, src, c, BackupOptions{})
		c.add(time.Hour)
		writeTree(t, src, map[string][]byte{"second.txt": []byte("second")})
		files["second.txt"] = []byte("second")
		runBackup(t, r, src, c, BackupOptions{})

		// The pack with the most blobs, one of them damaged.
		recs := r.idx.Records()
		sort.Slice(recs, func(i, j int) bool { return len(recs[i].Entries) > len(recs[j].Entries) })
		offsets := pack.Offsets(recs[0].Entries)
		name := objectName(dataDir, ".pack", recs[0].ID)
		damage(t, store, name, int(offsets[1])+20)
		before := len(recs)

		// Holding keeps the pack and only reports it.
		damaged := read(t, store, name)
		held := repair(t, r, RepairOptions{Share: 1, Hold: true})
		if held.Clean() || held.Damaged != 1 || len(held.Problems) == 0 || len(held.Dropped) != 0 || held.SavedBlobs != 0 ||
			!r.idx.HasPack(recs[0].ID) || countPacks(t, store) != before {
			t.Fatalf("%q: held: %+v", pass, held)
		}
		if !bytes.Equal(read(t, store, name), damaged) {
			t.Fatalf("%q: a held repair changed the pack", pass)
		}

		res := repair(t, r, RepairOptions{Share: 1})
		if res.Clean() || len(res.Dropped) != 1 || res.SavedBlobs != len(recs[0].Entries)-1 || res.LostCount != 1 || res.Recovery != nil {
			t.Fatalf("%q: %+v", pass, res)
		}
		if lf := res.LostFiles[0]; lf.Folder || files[lf.Path] == nil {
			t.Errorf("%q: lost %+v", pass, lf)
		}
		if n := countPacks(t, store); n > before+1 {
			t.Errorf("%q: %d packs, there were %d", pass, n, before)
		}
		if res := repair(t, r, RepairOptions{}); res.Found() || !res.Clean() {
			t.Errorf("%q: a quick second repair: %+v", pass, res)
		}
		if res := repair(t, r, RepairOptions{Share: 1}); res.Found() || res.LostCount != 1 {
			t.Errorf("%q: a full second repair: %+v", pass, res)
		}

		c.add(time.Hour)
		st := runBackup(t, r, src, c, BackupOptions{}).Snapshot.Stats
		if st.AddedBlobs != 3 { // the lost one, and the folders that say when it was read
			t.Errorf("%q: the next run stored %d blobs", pass, st.AddedBlobs)
		}
		checkAll(t, r)
		snaps, _ := r.Snapshots(ctx)
		dst, _ := restoreTo(t, r, snaps[1], RestoreOptions{})
		sameTree(t, readTree(t, dst), files)
	}
}

func TestRepairFromSecondBackup(t *testing.T) {
	ctx := context.Background()
	files := manyFiles(5)
	src := t.TempDir()
	writeTree(t, src, files)
	setup := func(pass string) (*Repository, *memory.Tree) {
		store := memory.New(memory.Options{})
		r := newRepo(t, store, pass).Repo
		runBackup(t, r, src, &clock{baseTime}, BackupOptions{})
		return r, store
	}
	t.Run("copy", func(t *testing.T) {
		r, store := setup("pw")
		second := copyStore(t, store)
		from, err := Open(ctx, second) // locked: packs need no key
		if err != nil {
			t.Fatal(err)
		}
		packs := packNames(t, store)
		for _, p := range packs {
			store.Delete(ctx, p)
		}
		store.List(ctx, keysDir, func(i backend.Info) error { store.Delete(ctx, i.Name); return nil })
		snap, _ := r.FindSnapshot(ctx, "latest")
		damage(t, store, objectName(snapshotDir, ".snap", snap.ID), 9)
		res := repair(t, r, RepairOptions{From: from})
		if res.Fetched != len(packs) || !res.Clean() || len(res.Objects) != 3 {
			t.Errorf("repair: %+v", res)
		}
		checkAll(t, r)
	})
	t.Run("another backup of the same files", func(t *testing.T) {
		r, store := setup("")
		from, _ := setup("")
		packs := packNames(t, store)
		store.Delete(ctx, packs[0])
		damage(t, store, packs[1], 50000)
		// Its packs are the same too here, so make them differ.
		if err := from.repackAll(ctx); err != nil {
			t.Fatal(err)
		}
		res := repair(t, r, RepairOptions{Share: 1, From: from})
		if res.Fetched != 0 || len(res.Dropped)+res.Rebuilt != 2 || !res.Clean() || res.SavedBlobs == 0 {
			t.Errorf("repair: %+v", res)
		}
		checkAll(t, r)
	})
	t.Run("a backup with another key", func(t *testing.T) {
		r, store := setup("pw")
		from, _ := setup("other")
		store.Delete(ctx, packNames(t, store)[0])
		res := repair(t, r, RepairOptions{From: from})
		if res.Fetched != 0 || res.Clean() || len(res.Dropped) != 1 {
			t.Errorf("repair: %+v", res)
		}
	})
}

// repackAll stores every blob in new packs, in another order.
func (r *Repository) repackAll(ctx context.Context) error {
	if err := r.LoadIndex(ctx); err != nil {
		return err
	}
	recs := r.idx.Records()
	p := newPacker(ctx, r, r.codec, r.idx, nil, 1)
	gone := map[pack.ID]bool{}
	for _, rec := range recs {
		gone[rec.ID] = true
		for i := len(rec.Entries) - 1; i >= 0; i-- {
			data, err := r.readBlob(ctx, rec.Entries[i].Type, rec.Entries[i].ID)
			if err != nil {
				return err
			}
			p.reserved[rec.Entries[i].ID] = true
			if err := p.add(rec.Entries[i].Type, rec.Entries[i].ID, data, true); err != nil {
				return err
			}
		}
	}
	if err := p.finish(true); err != nil {
		return err
	}
	r.idx.Remove(gone)
	if _, err := r.compactIndex(ctx, r.idx); err != nil {
		return err
	}
	for id := range gone {
		if err := r.store.Delete(ctx, objectName(dataDir, ".pack", id)); err != nil {
			return err
		}
	}
	return nil
}

// Scrubs read the repository slice by slice, over several runs and
// programs, and repair what they find.
func TestScrub(t *testing.T) {
	ctx := context.Background()
	_, store, _, _ := protectedRepo(t, "", manyFiles(12))
	packs := packNames(t, store)
	damage(t, store, packs[len(packs)-1], 1000)
	read, rounds, rebuilt := 0, 0, 0
	runs := 0
	for rounds == 0 {
		if runs++; runs > 20 {
			t.Fatal("the round never ends")
		}
		r, err := Open(ctx, store)
		if err != nil {
			t.Fatal(err)
		}
		res := repair(t, r, RepairOptions{Share: 0.25})
		if !res.Clean() {
			t.Fatalf("run %d: %+v", runs, res)
		}
		if res.PacksRead > 5 {
			t.Errorf("run %d read %d packs", runs, res.PacksRead)
		}
		read += res.PacksRead
		rebuilt += res.Rebuilt
		if res.RoundDone {
			rounds++
		}
	}
	if read != len(packs) || rebuilt != 1 || runs < 4 {
		t.Errorf("%d runs read %d of %d packs and rebuilt %d", runs, read, len(packs), rebuilt)
	}
	if st := recovery.LoadScrub(ctx, store); st.Next != "" || st.Completed.IsZero() {
		t.Errorf("state after a round: %+v", st)
	}
}

// Packs that a prune deletes leave the records, and new ones enter them.
func TestPruneKeepsRecords(t *testing.T) {
	ctx := context.Background()
	files := manyFiles(10)
	r, store, src, c := protectedRepo(t, "", files)
	first, _ := r.FindSnapshot(ctx, "latest")
	for i := 0; i < 9; i++ {
		name := fmt.Sprintf("photos/%02d.bin", i)
		os.Remove(filepath.Join(src, filepath.FromSlash(name)))
		delete(files, name)
	}
	c.add(time.Hour)
	runBackup(t, r, src, c, BackupOptions{Recovery: 10})
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{first.ID}); err != nil {
		t.Fatal(err)
	}
	before := countPacks(t, store)
	for i := 0; i < 3; i++ {
		c.add(8 * 24 * time.Hour)
		var warnings []string
		o := testOpts(c)
		o.Events = func(e backup.Event) {
			if e.Kind == backup.EventWarning {
				warnings = append(warnings, e.Message)
			}
		}
		if _, err := r.Prune(ctx, o, PruneOptions{}); err != nil || len(warnings) > 0 {
			t.Fatalf("prune %d: %v, warnings %v", i, err, warnings)
		}
		if ri := recoveryOf(t, r); ri.Uncovered != 0 || ri.Records == 0 {
			t.Errorf("after prune %d: %+v", i, ri)
		}
	}
	packs := packNames(t, store)
	if len(packs) > before/2 {
		t.Fatalf("%d packs left of %d", len(packs), before)
	}
	// The parity is still right after packs were taken out of it.
	store.Delete(ctx, packs[0])
	if len(packs) > 1 {
		store.Delete(ctx, packs[1])
	}
	if res := repair(t, r, RepairOptions{}); !res.Clean() || res.Rebuilt == 0 {
		t.Errorf("repair after prunes: %+v", res)
	}
	checkAll(t, r)
	snap, _ := r.FindSnapshot(ctx, "latest")
	dst, _ := restoreTo(t, r, snap, RestoreOptions{})
	sameTree(t, readTree(t, dst), files)
}

// A damaged snapshot keeps a prune from freeing its data until a repair
// brought it back or gave it up.
func TestPruneWaitsForDamagedSnapshot(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	writeTree(t, src, map[string][]byte{"a": random(1, 1000)})
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	first := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	damage(t, store, objectName(snapshotDir, ".snap", first.ID), 5)
	if _, err := r.Prune(ctx, testOpts(c), PruneOptions{}); !errors.Is(err, backup.ErrCorrupt) {
		t.Errorf("prune = %v", err)
	}
	if res := repair(t, r, RepairOptions{}); len(res.LostSnapshots) != 1 || res.Clean() {
		t.Errorf("repair: %+v", res)
	}
	if _, err := r.Prune(ctx, testOpts(c), PruneOptions{}); err != nil {
		t.Errorf("prune after the repair = %v", err)
	}
}

// deadStore stops answering after a number of reads, like a server that
// goes away.
type deadStore struct {
	backend.Store
	left int
}

var errGone = errors.New("connection reset")

func (d *deadStore) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if d.left--; d.left < 0 {
		return nil, errGone
	}
	return d.Store.Get(ctx, name, off, length)
}

// A connection that is lost must never be taken for damage.
func TestRepairStopsWhenTheStoreGoesAway(t *testing.T) {
	ctx := context.Background()
	_, store, _, _ := protectedRepo(t, "", manyFiles(6))
	want := copyStore(t, store)
	stopped := 0
	for n := 0; n < 60; n++ {
		r, err := Open(ctx, store)
		if err != nil {
			t.Fatal(err)
		}
		r.store = &deadStore{Store: store, left: n}
		res, err := r.Repair(ctx, testOpts(nil), RepairOptions{Share: 1})
		if err != nil {
			stopped++
		} else if len(res.Dropped) > 0 || res.LostCount > 0 || len(res.LostSnapshots) > 0 {
			t.Fatalf("after %d reads: %+v", n, res)
		}
		for _, p := range packNames(t, want) {
			if _, err := store.Stat(ctx, p); err != nil {
				t.Fatalf("after %d reads: %s is gone", n, p)
			}
		}
	}
	if stopped == 0 {
		t.Error("no repair was stopped")
	}
	r, _ := Open(ctx, store)
	checkAll(t, r)
}
