package repo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/repo/pack"
	"imuslab.com/arozos/mod/backup/source"
)

// mapSource is a source with any names and dates, also those the disk of the
// test cannot hold.
type mapSource struct {
	files map[string]string
	mtime map[string]time.Time
}

func (s *mapSource) time(p string) time.Time {
	if t, ok := s.mtime[p]; ok {
		return t
	}
	return baseTime
}

func (s *mapSource) ReadDir(_ context.Context, dir string) ([]source.Entry, error) {
	seen := map[string]bool{}
	var out []source.Entry
	pre := ""
	if dir != "" {
		pre = dir + "/"
	}
	for p := range s.files {
		rest, ok := strings.CutPrefix(p, pre)
		if !ok {
			continue
		}
		if d, _, deeper := strings.Cut(rest, "/"); deeper {
			if !seen[d] {
				seen[d] = true
				out = append(out, source.Entry{Path: pre + d, Kind: source.KindDir, Mode: fs.ModeDir | 0o755, ModTime: s.time(pre + d)})
			}
			continue
		}
		e, _ := s.Stat(context.Background(), p)
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

func (s *mapSource) Open(_ context.Context, p string) (io.ReadCloser, error) {
	c, ok := s.files[p]
	if !ok {
		return nil, source.ErrNotExist
	}
	return io.NopCloser(strings.NewReader(c)), nil
}

func (s *mapSource) Stat(_ context.Context, p string) (source.Entry, error) {
	c, ok := s.files[p]
	if !ok {
		return source.Entry{}, source.ErrNotExist
	}
	return source.Entry{Path: p, Kind: source.KindFile, Size: int64(len(c)), ModTime: s.time(p), Mode: 0o644}, nil
}

func (s *mapSource) Close() error { return nil }

// backupOf takes a snapshot of a map source.
func backupOf(t *testing.T, r *Repository, s source.Source, c *clock, bo BackupOptions) *BackupResult {
	t.Helper()
	bo.Job = "job1"
	res, err := r.Backup(context.Background(), s, testOpts(c), bo)
	if err != nil {
		t.Fatalf("Backup: %v", err)
	}
	return res
}

func reopen(t *testing.T, s backend.Store) *Repository {
	t.Helper()
	r, err := Open(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// A file whose size and date match the backup, but not its content, is
// damaged: that is what somebody restores for.
func TestRestoreOverDamagedFile(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	good := string(random(1, 3<<20))
	s := &mapSource{files: map[string]string{"photo.jpg": good, "same.txt": "same", "empty": ""}}
	snap := backupOf(t, r, s, &clock{baseTime}, BackupOptions{}).Snapshot
	bad := []byte(good)
	bad[2<<20] ^= 1
	for _, c := range []struct {
		conflict Conflict
		want     RestoreResult
		content  string
		files    int
	}{
		{Overwrite, RestoreResult{Files: 1, Unchanged: 2}, good, 3},
		{KeepBoth, RestoreResult{Files: 1, Unchanged: 2, Renamed: 1}, string(bad), 4},
		{Skip, RestoreResult{Skipped: 1, Unchanged: 2}, string(bad), 3},
	} {
		dst := memory.New(memory.Options{ModTimePrecision: time.Second})
		for n, b := range map[string][]byte{"photo.jpg": bad, "same.txt": []byte("same"), "empty": nil} {
			write(t, dst, n, b)
			if err := dst.SetModTime(ctx, n, baseTime); err != nil {
				t.Fatal(err)
			}
		}
		rr, err := r.Restore(ctx, snap, dst, testOpts(nil), RestoreOptions{Conflict: c.conflict})
		if err != nil {
			t.Fatal(err)
		}
		rr.Bytes = 0
		if fmt.Sprint(*rr) != fmt.Sprint(c.want) {
			t.Errorf("%s: %+v, want %+v", c.conflict, *rr, c.want)
		}
		if got := read(t, dst, "photo.jpg"); string(got) != c.content || len(dst.Files()) != c.files {
			t.Errorf("%s: wrong content, or %d files instead of %d", c.conflict, len(dst.Files()), c.files)
		}
	}
}

// A folder that is damaged in the backup costs only what is in it.
func TestRestorePastDamagedFolder(t *testing.T) {
	ctx := context.Background()
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	s := &mapSource{files: map[string]string{"a/one.txt": "one", "b/two.txt": "two", "b/deep/x.txt": "x", "c/three.txt": "three"}}
	backupOf(t, r, s, c, BackupOptions{})
	// The changed folder is in a pack of its own.
	s.files["b/new.txt"] = "new"
	c.add(time.Hour)
	snap := backupOf(t, r, s, c, BackupOptions{}).Snapshot
	n, err := r.Lookup(ctx, snap, "b")
	if err != nil {
		t.Fatal(err)
	}
	loc, ok := r.idx.Lookup(*n.Subtree)
	if !ok {
		t.Fatal("the folder is not in the index")
	}
	damage(t, store, objectName(dataDir, ".pack", loc.Pack), int(loc.Offset+loc.Stored/2))
	r = reopen(t, store)
	for _, paths := range [][]string{nil, {"a", "b", "c"}, {"b/two.txt", "a", "c"}} {
		dst := memory.New(memory.Options{ModTimePrecision: time.Second})
		rr, err := r.Restore(ctx, snap, dst, testOpts(nil), RestoreOptions{Paths: paths})
		if err != nil {
			t.Errorf("%v: %v", paths, err)
			continue
		}
		if len(rr.Errors) != 1 || !strings.HasPrefix(rr.Errors[0].Path, "b") || rr.Files != 2 {
			t.Errorf("%v: %+v", paths, rr)
		}
	}
	// Asked for alone, it is an error.
	if _, err := r.Restore(ctx, snap, memory.New(memory.Options{}), testOpts(nil), RestoreOptions{Paths: []string{"b/two.txt"}}); err == nil {
		t.Error("restoring a file of the damaged folder reported success")
	}
}

// Names that differ only in letter case keep apart on a destination that
// ignores it, whatever the conflict policy.
func TestRestoreTwins(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := &mapSource{files: map[string]string{"A.txt": "first", "a.txt": "other", "Dir/x": "1", "dir/x": "2", "z": "z"}}
	snap := backupOf(t, r, s, &clock{baseTime}, BackupOptions{}).Snapshot
	for _, c := range []Conflict{Overwrite, KeepBoth, Skip} {
		dst := memory.New(memory.Options{CaseInsensitive: true, ModTimePrecision: time.Second})
		rr, err := r.Restore(ctx, snap, dst, testOpts(nil), RestoreOptions{Conflict: c})
		if err != nil || rr.Files != 5 || rr.Renamed != 2 || len(rr.Errors) != 0 {
			t.Errorf("%s: %+v, %v", c, rr, err)
		}
		var got []string
		for _, b := range dst.Files() {
			got = append(got, string(b))
		}
		sort.Strings(got)
		if fmt.Sprint(got) != "[1 2 first other z]" {
			t.Errorf("%s: the destination holds %v", c, got)
		}
	}
	// Where case counts, nothing is renamed.
	dst := memory.New(memory.Options{ModTimePrecision: time.Second})
	for range 2 {
		if rr, err := r.Restore(ctx, snap, dst, testOpts(nil), RestoreOptions{}); err != nil || rr.Renamed != 0 || rr.Files+rr.Unchanged != 5 {
			t.Errorf("with case: %+v, %v", rr, err)
		}
	}
}

// The new name of a file with a long name fits, too.
func TestRestoreLongNameNextToAnother(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	long := strings.Repeat("n", 251) + ".txt"
	snap := backupOf(t, r, &mapSource{files: map[string]string{long: "from the backup"}}, &clock{baseTime}, BackupOptions{}).Snapshot
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, long), []byte("newer"), 0o644); err != nil {
		t.Fatal(err)
	}
	dst, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	rr, err := r.Restore(ctx, snap, dst, testOpts(nil), RestoreOptions{})
	if err != nil || rr.Files != 1 || rr.Renamed != 1 {
		t.Fatalf("Restore = %+v, %v", rr, err)
	}
	if list, _ := os.ReadDir(dir); len(list) != 2 {
		t.Errorf("%d files", len(list))
	}
}

func TestDatesOutsideTheRange(t *testing.T) {
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	far := time.Date(12000, 1, 1, 0, 0, 0, 0, time.UTC)
	s := &mapSource{files: map[string]string{"photos/a.jpg": "a", "photos/b.jpg": "b", "top.txt": "t"},
		mtime: map[string]time.Time{"photos/a.jpg": far, "top.txt": far, "photos": far}}
	c := &clock{baseTime}
	if res := backupOf(t, r, s, c, BackupOptions{}); len(res.Errors) != 0 || res.Snapshot.Stats.New != 3 {
		t.Errorf("first run: %+v %+v", res.Errors, res.Snapshot.Stats)
	}
	c.add(time.Hour)
	if res := backupOf(t, r, s, c, BackupOptions{}); res.Snapshot.Stats.Unchanged != 3 {
		t.Errorf("second run: %+v", res.Snapshot.Stats)
	}
}

// Names with a backslash or bytes that are not text arrive here already
// written with stand-in characters, and are names like any other.
func TestStandInNames(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := &mapSource{files: map[string]string{"a" + string(rune(0xf05c)) + "b.txt": "x", "dir" + string(rune(0xf0e9)) + "/y.txt": "y"}}
	res := backupOf(t, r, s, &clock{baseTime}, BackupOptions{})
	dst := memory.New(memory.Options{})
	if rr, err := r.Restore(ctx, res.Snapshot, dst, testOpts(nil), RestoreOptions{}); err != nil || rr.Files != 2 || len(res.Errors) != 0 {
		t.Errorf("Restore = %+v, %v", rr, err)
	}
	for n, b := range s.files {
		if string(read(t, dst, n)) != b {
			t.Errorf("%q was not restored", n)
		}
	}
}

// A backup made while an index file is damaged must not throw away the
// recovery records of the packs it no longer knows.
func TestRecordsOutliveADamagedIndex(t *testing.T) {
	ctx := context.Background()
	_, store, dir, c := protectedRepo(t, "", manyFiles(6))
	// Only the old snapshot has the photos.
	if err := os.RemoveAll(filepath.Join(dir, "photos")); err != nil {
		t.Fatal(err)
	}
	writeTree(t, dir, map[string][]byte{"later.bin": random(900, 300000)})
	c.add(24 * time.Hour)
	runBackup(t, reopen(t, store), dir, c, BackupOptions{Recovery: 10})
	var big string
	size := int64(0)
	if err := store.List(ctx, indexDir, func(i backend.Info) error {
		if i.Size > size {
			big, size = i.Name, i.Size
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	damage(t, store, big, 50)

	writeTree(t, dir, map[string][]byte{"later2.bin": random(901, 300000)})
	c.add(24 * time.Hour)
	o := testOpts(c)
	var warnings []string
	o.Events = func(e backup.Event) {
		if e.Kind == backup.EventWarning {
			warnings = append(warnings, e.Message)
		}
	}
	if _, err := reopen(t, store).Backup(ctx, openSource(t, dir), o, BackupOptions{Job: "job1", Recovery: 10}); err != nil {
		t.Fatal(err)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], "index files") {
		t.Errorf("warnings: %q", warnings)
	}
	for _, n := range packNames(t, store) {
		if len(read(t, store, n)) > 900000 {
			damage(t, store, n, 1000)
			break
		}
	}
	rr, err := reopen(t, store).Repair(ctx, testOpts(nil), RepairOptions{Share: 1})
	if err != nil || rr.Rebuilt != 1 || rr.LostCount != 0 {
		t.Errorf("Repair = %+v, %v", rr, err)
	}
}

func TestPrunePastDamagedTrashList(t *testing.T) {
	ctx := context.Background()
	_, store, dir, c := protectedRepo(t, "", manyFiles(4))
	if err := os.RemoveAll(filepath.Join(dir, "photos")); err != nil {
		t.Fatal(err)
	}
	c.add(24 * time.Hour)
	r := reopen(t, store)
	runBackup(t, r, dir, c, BackupOptions{Recovery: 10})
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{snaps[0].ID}); err != nil {
		t.Fatal(err)
	}
	c.add(30 * 24 * time.Hour)
	if pr, err := r.Prune(ctx, testOpts(c), PruneOptions{}); err != nil || pr.PacksMarked == 0 {
		t.Fatalf("Prune = %+v, %v", pr, err)
	}
	n := 0
	if err := store.List(ctx, trashDir, func(i backend.Info) error {
		if strings.HasSuffix(i.Name, "/packs") {
			damage(t, store, i.Name, int(i.Size)/2)
			n++
		}
		return nil
	}); err != nil || n != 1 {
		t.Fatalf("%d lists, %v", n, err)
	}
	before := len(packNames(t, store))
	deleted := 0
	for range 3 {
		c.add(8 * 24 * time.Hour)
		pr, err := reopen(t, store).Prune(ctx, testOpts(c), PruneOptions{})
		if err != nil {
			t.Fatal(err)
		}
		deleted += pr.PacksDeleted
	}
	if deleted == 0 || len(packNames(t, store)) != before-deleted {
		t.Errorf("%d packs deleted, %d of %d left", deleted, len(packNames(t, store)), before)
	}
	if cr, err := reopen(t, store).Check(ctx, testOpts(nil), CheckOptions{ReadData: 1}); err != nil || !cr.Clean() {
		t.Errorf("Check = %+v, %v", cr, err)
	}
}

// An object the original cannot read does not keep the rest from the copy.
func TestCopyPastUnreadableObjects(t *testing.T) {
	ctx := context.Background()
	_, store, dir, c := protectedRepo(t, "", manyFiles(2))
	to := memory.New(memory.Options{})
	copyRepo(t, store, to, CopyOptions{})
	old := map[string]bool{}
	for _, n := range packNames(t, store) {
		old[n] = true
	}
	writeTree(t, dir, map[string][]byte{"x.bin": random(700, 2<<20)})
	c.add(time.Hour)
	runBackup(t, reopen(t, store), dir, c, BackupOptions{Recovery: 10})
	hit := ""
	for _, n := range packNames(t, store) {
		if !old[n] {
			hit = n
			break
		}
	}
	from := faulty.NewStore(store)
	from.Add(faulty.Rule{Op: faulty.OpGet, Match: func(n string) bool { return n == hit }})
	res, err := Copy(ctx, from, to, testOpts(nil), CopyOptions{})
	if err != nil || len(res.Damaged) != 1 || res.Damaged[0] != hit || res.Snapshots != 2 {
		t.Fatalf("Copy = %+v, %v", res, err)
	}
	// Readable again, it follows.
	if res := copyRepo(t, store, to, CopyOptions{}); res.Copied != 1 || len(res.Damaged) != 0 {
		t.Errorf("next Copy = %+v", res)
	}
	openCopy(t, to, "")

	// An unreadable object of the copy is written again by a check.
	bad := faulty.NewStore(to)
	bad.Add(faulty.Rule{Op: faulty.OpGet, Match: func(n string) bool { return n == hit }, Nth: 1})
	if res, err := Copy(ctx, store, bad, testOpts(nil), CopyOptions{Check: true}); err != nil || res.Fixed != 1 {
		t.Errorf("Copy with a check = %+v, %v", res, err)
	}

	// An original that is gone is an error, not a pile of damage.
	from.Reset()
	seen := 0
	from.Add(faulty.Rule{Op: faulty.OpGet, Match: func(string) bool { seen++; return seen > 3 }})
	if _, err := Copy(ctx, from, memory.New(memory.Options{}), testOpts(nil), CopyOptions{}); !errors.Is(err, faulty.ErrInjected) {
		t.Errorf("Copy from a lost location = %v", err)
	}
}

// Content that changes under the same size and date is stored, flagged
// once, and the version before it is pinned.
func TestSilentChangeIsStoredOnce(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	a, b := strings.Repeat("a", 5000), strings.Repeat("b", 5000)
	s := &mapSource{files: map[string]string{"vault.hc": a, "z": "z"}}
	c := &clock{baseTime}
	first := backupOf(t, r, s, c, BackupOptions{RehashDays: 1}).Snapshot
	s.files["vault.hc"] = b
	for i := range 3 {
		c.add(48 * time.Hour)
		res := backupOf(t, r, s, c, BackupOptions{RehashDays: 1})
		if flagged := i == 0; res.Snapshot.Suspect != flagged || res.Guard.Has(guard.RuleBitRot) != flagged || (res.Pinned != "") != flagged {
			t.Errorf("run %d: suspect %v, pinned %q", i+1, res.Snapshot.Suspect, res.Pinned)
		}
		for snap, want := range map[*Snapshot]string{first: a, res.Snapshot: b} {
			n, err := r.Lookup(ctx, snap, "vault.hc")
			if err != nil {
				t.Fatal(err)
			}
			var buf bytes.Buffer
			if _, err := r.WriteFile(ctx, n, &buf); err != nil || buf.String() != want {
				t.Errorf("run %d: snapshot %s has the wrong content (%v)", i+1, snap.ID.Short(), err)
			}
		}
	}
}
