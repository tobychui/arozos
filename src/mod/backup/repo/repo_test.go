package repo

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand/v2"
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
	"imuslab.com/arozos/mod/backup/repo/chunker"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
	src "imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

var (
	smallChunks = chunker.Params{Min: 64 << 10, Avg: 128 << 10, Max: 512 << 10}
	fastArgon   = crypto.Argon2Params{Time: 1, Memory: 8 << 10, Threads: 1}
	baseTime    = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
)

// clock is a settable time for runs.
type clock struct{ t time.Time }

func (c *clock) now() time.Time      { return c.t }
func (c *clock) add(d time.Duration) { c.t = c.t.Add(d) }

func testOpts(c *clock) *backup.Options {
	o := &backup.Options{LockWait: time.Microsecond, Host: "test"}
	if c != nil {
		o.Clock = c.now
	}
	return o
}

func newRepo(t *testing.T, store backend.Store, passphrase string) *Created {
	t.Helper()
	cr, err := Create(context.Background(), store, CreateOptions{
		Label: "test", Passphrase: passphrase, Argon2: fastArgon, Chunker: smallChunks, PackSize: 1 << 20,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	return cr
}

// random returns n bytes of seeded random data.
func random(seed uint64, n int) []byte {
	r := rand.New(rand.NewChaCha8([32]byte{byte(seed), byte(seed >> 8), 7}))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

// text returns n bytes of compressible text.
func text(seed, n int) []byte {
	words := []string{"backup ", "snapshot ", "photo ", "drive ", "arozos ", "restore ", "\n"}
	var b bytes.Buffer
	for i := 0; b.Len() < n; i++ {
		b.WriteString(words[(i*7+seed*13+i/5)%len(words)])
	}
	return b.Bytes()[:n]
}

// writeTree writes files (path -> content) under dir with fixed times.
func writeTree(t *testing.T, dir string, files map[string][]byte) {
	t.Helper()
	for p, data := range files {
		full := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(full, baseTime, baseTime); err != nil {
			t.Fatal(err)
		}
	}
}

func readTree(t *testing.T, dir string) map[string][]byte {
	t.Helper()
	out := map[string][]byte{}
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == backup.MetaDir {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		b, err := os.ReadFile(p)
		out[filepath.ToSlash(rel)] = b
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func sameTree(t *testing.T, got, want map[string][]byte) {
	t.Helper()
	if len(got) != len(want) {
		var g, w []string
		for k := range got {
			g = append(g, k)
		}
		for k := range want {
			w = append(w, k)
		}
		sort.Strings(g)
		sort.Strings(w)
		t.Fatalf("restored %d files %v, want %d %v", len(got), g, len(want), w)
	}
	for p, data := range want {
		if !bytes.Equal(got[p], data) {
			t.Fatalf("%s: restored %d bytes that differ from the %d backed up", p, len(got[p]), len(data))
		}
	}
}

func openSource(t *testing.T, dir string) *localdir.Dir {
	t.Helper()
	s, err := localdir.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func runBackup(t *testing.T, r *Repository, dir string, c *clock, bo BackupOptions) *BackupResult {
	t.Helper()
	if bo.Job == "" {
		bo.Job = "job1"
	}
	res, err := r.Backup(context.Background(), openSource(t, dir), testOpts(c), bo)
	if err != nil {
		t.Fatalf("Backup: %v", err)
	}
	return res
}

func restoreTo(t *testing.T, r *Repository, s *Snapshot, ro RestoreOptions) (string, *RestoreResult) {
	t.Helper()
	dst := t.TempDir()
	tree, err := local.Open(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	res, err := r.Restore(context.Background(), s, tree, testOpts(nil), ro)
	if err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if len(res.Errors) > 0 {
		t.Fatalf("Restore errors: %+v", res.Errors)
	}
	return dst, res
}

func sampleFiles() map[string][]byte {
	return map[string][]byte{
		"a.txt":             text(1, 5000),
		"empty.txt":         {},
		"docs/report.md":    text(2, 300000),
		"docs/copy.md":      text(2, 300000), // a duplicate: stored once
		"photos/big.jpg":    random(3, 2<<20),
		"photos/2026/x.bin": random(4, 70000),
		"deep/a/b/c/d.txt":  []byte("deep"),
	}
}

func TestRoundTrip(t *testing.T) {
	for _, pass := range []string{"", "correct horse"} {
		name := "plain"
		if pass != "" {
			name = "encrypted"
		}
		t.Run(name, func(t *testing.T) {
			src := t.TempDir()
			files := sampleFiles()
			writeTree(t, src, files)
			store := memory.New(memory.Options{})
			cr := newRepo(t, store, pass)
			if (cr.RecoveryKit != "") != (pass != "") {
				t.Fatalf("recovery kit %q for passphrase %q", cr.RecoveryKit, pass)
			}
			c := &clock{baseTime}
			res := runBackup(t, cr.Repo, src, c, BackupOptions{Label: "Photos", Source: "user:/Photo"})
			st := res.Snapshot.Stats
			if st.Files != 7 || st.New != 7 || st.Changed != 0 || st.Dirs != 7 {
				t.Errorf("first run stats %+v", st)
			}
			if res.Guard.Tripped() {
				t.Errorf("guard tripped on a first run: %+v", res.Guard)
			}

			// Reopen from the store as a reader would.
			r, err := Open(context.Background(), store)
			if err != nil {
				t.Fatal(err)
			}
			if pass != "" {
				if _, err := r.Snapshots(context.Background()); !errors.Is(err, ErrLocked) {
					t.Fatalf("Snapshots on a locked repository = %v", err)
				}
				if err := r.Unlock(context.Background(), crypto.Secret{Passphrase: pass}, ""); err != nil {
					t.Fatal(err)
				}
			}
			s, err := r.FindSnapshot(context.Background(), "latest")
			if err != nil {
				t.Fatal(err)
			}
			if s.Label != "Photos" || s.Source != "user:/Photo" || s.Job != "job1" || s.Host != "test" {
				t.Errorf("snapshot fields %+v", s)
			}
			dst, rr := restoreTo(t, r, s, RestoreOptions{})
			sameTree(t, readTree(t, dst), files)
			if rr.Files != 7 {
				t.Errorf("restored %d files", rr.Files)
			}
			info, err := os.Stat(filepath.Join(dst, "docs", "report.md"))
			if err != nil || !info.ModTime().Equal(baseTime) {
				t.Errorf("restored time %v, want %v", info.ModTime(), baseTime)
			}
		})
	}
}

func TestIncrementalRuns(t *testing.T) {
	src := t.TempDir()
	files := sampleFiles()
	writeTree(t, src, files)
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	first := runBackup(t, r, src, c, BackupOptions{})
	if first.Snapshot.Stats.AddedBlobs == 0 {
		t.Fatal("first run added nothing")
	}
	// The duplicate document is stored once.
	x, _ := r.index(context.Background())
	dupBlobs := x.Len()

	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{})
	st := second.Snapshot.Stats
	if st.Unchanged != 7 || st.New != 0 || st.AddedBlobs != 0 {
		t.Errorf("unchanged run stats %+v", st)
	}
	if second.Snapshot.Tree != first.Snapshot.Tree {
		t.Error("an unchanged source gave another tree")
	}
	if second.Snapshot.Parent == nil || *second.Snapshot.Parent != first.Snapshot.ID {
		t.Error("the second run did not compare with the first")
	}

	// Edit the middle of the big file, remove one, add one.
	big := append([]byte(nil), files["photos/big.jpg"]...)
	copy(big[1<<20:], []byte("an edit in the middle"))
	files["photos/big.jpg"] = big
	delete(files, "a.txt")
	files["new.txt"] = []byte("new")
	os.Remove(filepath.Join(src, "a.txt"))
	writeTree(t, src, map[string][]byte{"photos/big.jpg": big, "new.txt": []byte("new")})
	os.Chtimes(filepath.Join(src, "photos", "big.jpg"), baseTime.Add(time.Minute), baseTime.Add(time.Minute))
	c.add(time.Hour)
	third := runBackup(t, r, src, c, BackupOptions{})
	st = third.Snapshot.Stats
	if st.Changed != 1 || st.New != 1 || st.Removed != 1 || st.Unchanged != 5 {
		t.Errorf("third run stats %+v", st)
	}
	// Only the chunks around the edit are new: far less than the file.
	if st.AddedBytes > 1<<20 {
		t.Errorf("an edit added %d bytes", st.AddedBytes)
	}
	if x, _ = r.index(context.Background()); x.Len() <= dupBlobs {
		t.Error("no new blobs after an edit")
	}

	snaps, _ := r.Snapshots(context.Background())
	if len(snaps) != 3 {
		t.Fatalf("%d snapshots", len(snaps))
	}
	// Every snapshot restores to what it held.
	dst, _ := restoreTo(t, r, snaps[0], RestoreOptions{})
	if _, ok := readTree(t, dst)["a.txt"]; !ok {
		t.Error("the first snapshot lost a.txt")
	}
	dst, _ = restoreTo(t, r, snaps[2], RestoreOptions{})
	sameTree(t, readTree(t, dst), files)
}

func TestReadAPI(t *testing.T) {
	src := t.TempDir()
	files := sampleFiles()
	writeTree(t, src, files)
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	c := &clock{baseTime}
	first := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	ctx := context.Background()

	nodes, err := r.ReadDir(ctx, first, "")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, n := range nodes {
		names = append(names, n.Name)
	}
	if strings.Join(names, ",") != "a.txt,deep,docs,empty.txt,photos" {
		t.Errorf("top folder %v", names)
	}
	if _, err := r.Lookup(ctx, first, "docs/nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Lookup of a missing file = %v", err)
	}
	if _, err := r.Lookup(ctx, first, "../etc"); err == nil {
		t.Error("Lookup accepted ..")
	}

	n, err := r.Lookup(ctx, first, "/photos/big.jpg")
	if err != nil {
		t.Fatal(err)
	}
	f, err := r.OpenFile(ctx, n)
	if err != nil {
		t.Fatal(err)
	}
	want := files["photos/big.jpg"]
	for _, off := range []int64{0, 1, 65535, 131072, 1 << 20, int64(len(want)) - 10} {
		buf := make([]byte, 4096)
		m, err := f.ReadAt(buf, off)
		if err != nil && err != io.EOF {
			t.Fatalf("ReadAt %d: %v", off, err)
		}
		if !bytes.Equal(buf[:m], want[off:off+int64(m)]) {
			t.Fatalf("ReadAt %d returned other bytes", off)
		}
	}
	f.Seek(0, io.SeekStart)
	all, err := io.ReadAll(f)
	if err != nil || !bytes.Equal(all, want) {
		t.Fatalf("ReadAll: %v, %d bytes", err, len(all))
	}
	var buf bytes.Buffer
	if _, err := r.WriteFile(ctx, n, &buf); err != nil || !bytes.Equal(buf.Bytes(), want) {
		t.Fatalf("WriteFile: %v", err)
	}

	// A second snapshot with one changed file, for Find, Diff and Versions.
	writeTree(t, src, map[string][]byte{"docs/report.md": text(9, 1000)})
	os.Chtimes(filepath.Join(src, "docs", "report.md"), baseTime.Add(time.Hour), baseTime.Add(time.Hour))
	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	c.add(time.Hour)
	third := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	snaps := []*Snapshot{first, second, third}

	var found []string
	err = r.Find(ctx, snaps, func(name string) bool { return strings.HasSuffix(name, ".md") }, 0, func(m Match) error {
		found = append(found, m.Snapshot.ID.Short()+" "+m.Path)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// report.md has two versions; copy.md one.
	if len(found) != 3 {
		t.Errorf("Find: %v", found)
	}

	var changes []string
	if err := r.Diff(ctx, first, second, func(ch Change) error {
		changes = append(changes, ch.Kind+" "+ch.Path)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if strings.Join(changes, ";") != "modified docs/report.md" {
		t.Errorf("Diff: %v", changes)
	}

	vs, err := r.Versions(ctx, snaps, "docs/report.md")
	if err != nil {
		t.Fatal(err)
	}
	if len(vs) != 2 || vs[0].Count != 2 || vs[0].Snapshot.ID != third.ID || vs[0].Oldest.ID != second.ID || vs[1].Snapshot.ID != first.ID {
		t.Errorf("Versions: %+v", vs)
	}
	if vs, _ := r.Versions(ctx, snaps, "nope.txt"); len(vs) != 0 {
		t.Errorf("versions of a missing file: %v", vs)
	}
}

func TestRestoreOptions(t *testing.T) {
	src := t.TempDir()
	files := sampleFiles()
	writeTree(t, src, files)
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := runBackup(t, r, src, &clock{baseTime}, BackupOptions{}).Snapshot

	// One folder into another folder, by its own name.
	dst, _ := restoreTo(t, r, s, RestoreOptions{Paths: []string{"photos/2026"}, Base: "photos", To: "out"})
	got := readTree(t, dst)
	if len(got) != 1 || !bytes.Equal(got["out/2026/x.bin"], files["photos/2026/x.bin"]) {
		t.Errorf("restore of a folder: %v", keys(got))
	}
	// One file, its own path as the base.
	dst, _ = restoreTo(t, r, s, RestoreOptions{Paths: []string{"docs/report.md"}, Base: "docs/report.md"})
	if got := readTree(t, dst); len(got) != 1 || got["report.md"] == nil {
		t.Errorf("restore of a file: %v", keys(got))
	}
	// A path outside the base is refused.
	tree, _ := local.Open(t.TempDir())
	if _, err := r.Restore(context.Background(), s, tree, testOpts(nil), RestoreOptions{Paths: []string{"a.txt"}, Base: "docs"}); err == nil {
		t.Error("a path outside the base was accepted")
	}
	tree.Close()

	// Conflicts.
	tests := []struct {
		policy  Conflict
		content string
		want    map[string]string // file -> content after the restore
		renamed int64
	}{
		{KeepBoth, "local edit", map[string]string{"a.txt": "local edit", "a (2026-12-01).txt": string(files["a.txt"])}, 1},
		{Overwrite, "local edit", map[string]string{"a.txt": string(files["a.txt"])}, 0},
		{Skip, "local edit", map[string]string{"a.txt": "local edit"}, 0},
	}
	for _, tt := range tests {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, "a.txt"), []byte(tt.content), 0o644)
		tree, _ := local.Open(dir)
		res, err := r.Restore(context.Background(), s, tree, testOpts(nil), RestoreOptions{Paths: []string{"a.txt"}, Conflict: tt.policy})
		tree.Close()
		if err != nil {
			t.Fatalf("%s: %v", tt.policy, err)
		}
		got := readTree(t, dir)
		for name, want := range tt.want {
			if string(got[name]) != want {
				t.Errorf("%s: %s holds %q", tt.policy, name, got[name])
			}
		}
		if len(got) != len(tt.want) || res.Renamed != tt.renamed {
			t.Errorf("%s: files %v, renamed %d", tt.policy, keys(got), res.Renamed)
		}
	}
	// A file that is already there unchanged is left alone.
	dir := t.TempDir()
	writeTree(t, dir, map[string][]byte{"a.txt": files["a.txt"]})
	tree, _ = local.Open(dir)
	res, err := r.Restore(context.Background(), s, tree, testOpts(nil), RestoreOptions{Paths: []string{"a.txt"}, Conflict: Overwrite})
	tree.Close()
	if err != nil || res.Unchanged != 1 || res.Files != 0 {
		t.Errorf("unchanged file: %+v %v", res, err)
	}
}

func keys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestEncryption(t *testing.T) {
	store := memory.New(memory.Options{})
	cr := newRepo(t, store, "first pass")
	ctx := context.Background()
	open := func() *Repository {
		r, err := Open(ctx, store)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	id, key, err := crypto.ParseRecoveryKit(cr.RecoveryKit)
	if err != nil || id != cr.Repo.ID() {
		t.Fatalf("kit: %q %v", id, err)
	}
	tests := []struct {
		name    string
		secret  crypto.Secret
		kitRepo string
		want    error
	}{
		{"passphrase", crypto.Secret{Passphrase: "first pass"}, "", nil},
		{"wrong passphrase", crypto.Secret{Passphrase: "nope"}, "", crypto.ErrWrongSecret},
		{"recovery kit", crypto.Secret{Recovery: key}, id, nil},
		{"kit of another backup", crypto.Secret{Recovery: key}, "00000000000000000000000000000000", ErrWrongRepository},
	}
	for _, tt := range tests {
		err := open().Unlock(ctx, tt.secret, tt.kitRepo)
		if !errors.Is(err, tt.want) {
			t.Errorf("%s: %v, want %v", tt.name, err, tt.want)
		}
	}
	// Nothing in the store shows file names or content.
	src := t.TempDir()
	writeTree(t, src, map[string][]byte{"secret-name.txt": []byte(strings.Repeat("secret content ", 100))})
	runBackup(t, cr.Repo, src, &clock{baseTime}, BackupOptions{Label: "x"})
	store.List(ctx, "", func(i backend.Info) error {
		rc, _ := store.Get(ctx, i.Name, 0, -1)
		b, _ := io.ReadAll(rc)
		rc.Close()
		if bytes.Contains(b, []byte("secret")) {
			t.Errorf("%s shows plain text", i.Name)
		}
		return nil
	})

	// A new passphrase replaces the old one; the kit keeps working.
	if err := cr.Repo.ChangePassphrase(ctx, testOpts(nil), "second pass", fastArgon); err != nil {
		t.Fatal(err)
	}
	if err := open().Unlock(ctx, crypto.Secret{Passphrase: "first pass"}, ""); !errors.Is(err, crypto.ErrWrongSecret) {
		t.Errorf("the old passphrase still works: %v", err)
	}
	if err := open().Unlock(ctx, crypto.Secret{Passphrase: "second pass"}, ""); err != nil {
		t.Errorf("the new passphrase: %v", err)
	}
	if err := open().Unlock(ctx, crypto.Secret{Recovery: key}, ""); err != nil {
		t.Errorf("the kit after a passphrase change: %v", err)
	}
	// A new kit replaces the old one.
	newKey, kit, err := cr.Repo.NewRecoveryKit(ctx, testOpts(nil))
	if err != nil || !strings.Contains(kit, crypto.FormatRecoveryKey(newKey)) {
		t.Fatalf("NewRecoveryKit: %v", err)
	}
	if err := open().Unlock(ctx, crypto.Secret{Recovery: key}, ""); !errors.Is(err, crypto.ErrWrongSecret) {
		t.Errorf("the old kit still works: %v", err)
	}
	if err := open().Unlock(ctx, crypto.Secret{Recovery: newKey}, ""); err != nil {
		t.Errorf("the new kit: %v", err)
	}
	ks, _ := cr.Repo.Keys(ctx)
	if len(ks) != 2 {
		t.Errorf("%d key files, want 2", len(ks))
	}
}

func TestCreateRules(t *testing.T) {
	ctx := context.Background()
	store := memory.New(memory.Options{})
	store.Put(ctx, "photo.jpg", strings.NewReader("x"), 1)
	if _, err := Create(ctx, store, CreateOptions{}); !errors.Is(err, ErrNotEmpty) {
		t.Errorf("Create in a folder with files = %v", err)
	}
	if _, err := Create(ctx, store, CreateOptions{AllowNonEmpty: true}); err != nil {
		t.Fatalf("Create allowing other files: %v", err)
	}
	if _, err := Create(ctx, store, CreateOptions{AllowNonEmpty: true}); !errors.Is(err, ErrExists) {
		t.Errorf("a second Create = %v", err)
	}
	if _, err := Open(ctx, memory.New(memory.Options{})); !errors.Is(err, backup.ErrNotABackup) {
		t.Errorf("Open of an empty store = %v", err)
	}
}

func TestPolicy(t *testing.T) {
	var snaps []*Snapshot
	// Two snapshots a day for 60 days, and one of another job.
	for d := 0; d < 60; d++ {
		for h := 0; h < 2; h++ {
			s := &Snapshot{Time: baseTime.AddDate(0, 0, d).Add(time.Duration(h*6) * time.Hour), Job: "j"}
			s.ID = sha256Of([]byte(s.Time.String()))
			snaps = append(snaps, s)
		}
	}
	other := &Snapshot{Time: baseTime, Job: "other"}
	other.ID = sha256Of([]byte("other"))
	snaps = append(snaps, other)
	snaps[0].Pinned = true
	now := baseTime.AddDate(0, 0, 60)
	count := func(p Policy) (kept int, otherKept bool) {
		for _, d := range p.Apply(snaps, now, time.UTC) {
			if d.Keep {
				kept++
				if d.Snapshot == other {
					otherKept = true
				}
			}
		}
		return
	}
	tests := []struct {
		name string
		p    Policy
		kept int
	}{
		{"empty keeps all", Policy{}, 121},
		{"last 5", Policy{Last: 5}, 5 + 1 + 1},             // + pinned + the other job's newest
		{"daily 7", Policy{Daily: 7}, 7 + 1 + 1},           //
		{"weekly 4", Policy{Weekly: 4}, 4 + 1 + 1},         //
		{"within 10 days", Policy{WithinDays: 10}, 19 + 1}, // day 50 at 00:00 is exactly 10 days old; pinned kept
	}
	for _, tt := range tests {
		kept, otherKept := count(tt.p)
		if kept != tt.kept {
			t.Errorf("%s: kept %d, want %d", tt.name, kept, tt.kept)
		}
		if tt.name != "within 10 days" && !otherKept {
			t.Errorf("%s: the other job's only snapshot was dropped", tt.name)
		}
	}
	if err := (Policy{Daily: -1}).Validate(); err == nil {
		t.Error("a negative count was accepted")
	}
}

// countPacks returns the number of packs in the store.
func countPacks(t *testing.T, store backend.Store) int {
	n := 0
	store.List(context.Background(), dataDir, func(backend.Info) error { n++; return nil })
	return n
}

func TestForgetPrune(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	writeTree(t, src, map[string][]byte{"keep.bin": random(10, 600<<10), "old.bin": random(11, 3<<20)})
	first := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	os.Remove(filepath.Join(src, "old.bin"))
	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	before := countPacks(t, store)

	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{first.ID}); err != nil {
		t.Fatal(err)
	}
	snaps, _ := r.Snapshots(ctx)
	removed, _ := r.RemovedSnapshots(ctx)
	if len(snaps) != 1 || len(removed) != 1 || removed[0].ID != first.ID {
		t.Fatalf("after Forget: %d live, %d removed", len(snaps), len(removed))
	}
	// A removed snapshot still restores, and can come back.
	if s, err := r.FindSnapshot(ctx, first.ID.String()[:10]); err != nil || s.Removed == "" {
		t.Fatalf("FindSnapshot of a removed one: %v", err)
	}
	if err := r.Unforget(ctx, testOpts(c), first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{first.ID}); err != nil {
		t.Fatal(err)
	}

	// Within the delay, nothing is deleted.
	c.add(24 * time.Hour)
	res, err := r.Prune(ctx, testOpts(c), PruneOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.PacksDeleted != 0 || countPacks(t, store) != before {
		t.Errorf("a prune inside the delay deleted packs: %+v", res)
	}
	if removed, _ := r.RemovedSnapshots(ctx); len(removed) != 1 {
		t.Error("a prune inside the delay deleted a removed snapshot")
	}

	// After the delay, the space of old.bin is freed, and the remaining
	// snapshot still restores in full.
	c.add(8 * 24 * time.Hour)
	res, err = r.Prune(ctx, testOpts(c), PruneOptions{})
	if err != nil {
		t.Fatal(err)
	}
	c.add(8 * 24 * time.Hour) // packs found unused by the last prune
	res2, err := r.Prune(ctx, testOpts(c), PruneOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.PacksDeleted+res2.PacksDeleted == 0 || res.SnapshotsDeleted != 1 {
		t.Errorf("prunes after the delay: %+v then %+v", res, res2)
	}
	if removed, _ := r.RemovedSnapshots(ctx); len(removed) != 0 {
		t.Error("the removed snapshot is still in the trash")
	}
	r2, _ := Open(ctx, store)
	dst, _ := restoreTo(t, r2, second, RestoreOptions{})
	if got := readTree(t, dst); len(got) != 1 || len(got["keep.bin"]) != 600<<10 {
		t.Errorf("after prune the snapshot holds %v", keys(got))
	}
	chk, err := r2.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
	if err != nil || !chk.Clean() {
		t.Errorf("check after prune: %+v %v", chk, err)
	}
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{second.ID}); err != nil {
		t.Fatal(err)
	}
	if err := r.Pin(ctx, second.ID, "", c.now()); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("pinning a removed snapshot = %v", err)
	}
}

func TestPinnedSnapshotsStay(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	c := &clock{baseTime}
	writeTree(t, src, map[string][]byte{"f": []byte("x")})
	s := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	if err := r.Pin(ctx, s.ID, "keep", c.now()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Forget(ctx, testOpts(c), []pack.ID{s.ID}); !errors.Is(err, ErrPinned) {
		t.Errorf("Forget of a pinned snapshot = %v", err)
	}
	ds, err := r.ApplyPolicy(ctx, testOpts(c), Policy{Last: 1}, time.UTC, nil)
	if err != nil {
		t.Fatal(err)
	}
	c.add(time.Hour)
	runBackup(t, r, src, c, BackupOptions{})
	c.add(time.Hour)
	runBackup(t, r, src, c, BackupOptions{})
	ds, err = r.ApplyPolicy(ctx, testOpts(c), Policy{Last: 1}, time.UTC, nil)
	if err != nil {
		t.Fatal(err)
	}
	snaps, _ := r.Snapshots(ctx)
	if len(snaps) != 2 || len(ds) != 3 {
		t.Fatalf("%d snapshots after keeping the last one plus a pin", len(snaps))
	}
	if p, err := r.PinInfo(ctx, s.ID); err != nil || p.Reason != "keep" {
		t.Errorf("PinInfo: %+v %v", p, err)
	}
	if err := r.Unpin(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	r.ApplyPolicy(ctx, testOpts(c), Policy{Last: 1}, time.UTC, nil)
	if snaps, _ := r.Snapshots(ctx); len(snaps) != 1 {
		t.Errorf("%d snapshots after unpinning", len(snaps))
	}
}

func TestRepack(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	// Small files share one pack; most of it goes away.
	files := map[string][]byte{"keep.txt": random(20, 50000)}
	for i := 0; i < 8; i++ {
		files["gone"+string(rune('a'+i))] = random(uint64(30+i), 90000)
	}
	writeTree(t, src, files)
	first := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	for i := 0; i < 8; i++ {
		os.Remove(filepath.Join(src, "gone"+string(rune('a'+i))))
	}
	c.add(time.Hour)
	second := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	r.Forget(ctx, testOpts(c), []pack.ID{first.ID})
	for i := 0; i < 3; i++ {
		c.add(8 * 24 * time.Hour)
		if _, err := r.Prune(ctx, testOpts(c), PruneOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	var size int64
	store.List(ctx, dataDir, func(i backend.Info) error { size += i.Size; return nil })
	if size > 200000 {
		t.Errorf("%d bytes of packs remain for a 50 KB file", size)
	}
	r2, _ := Open(ctx, store)
	dst, _ := restoreTo(t, r2, second, RestoreOptions{})
	sameTree(t, readTree(t, dst), map[string][]byte{"keep.txt": files["keep.txt"]})
}

func TestPruneStopsOnDamage(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	store := memory.New(memory.Options{})
	r := newRepo(t, store, "").Repo
	c := &clock{baseTime}
	writeTree(t, src, map[string][]byte{"a": random(1, 1000), "dir/b": random(2, 1000)})
	s := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	// Damage every index file: the prune must not decide anything.
	store.List(ctx, indexDir, func(i backend.Info) error {
		store.Put(ctx, i.Name, strings.NewReader("garbage"), 7)
		return nil
	})
	c.add(30 * 24 * time.Hour)
	before := countPacks(t, store)
	if _, err := r.Prune(ctx, testOpts(c), PruneOptions{Delay: -1}); err == nil {
		t.Error("prune ran on a damaged index")
	}
	if countPacks(t, store) != before {
		t.Error("a failed prune deleted packs")
	}
	_ = s
}

func TestCheckFindsDamage(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	writeTree(t, src, sampleFiles())
	for _, pass := range []string{"", "pw"} {
		store := memory.New(memory.Options{})
		r := newRepo(t, store, pass).Repo
		runBackup(t, r, src, &clock{baseTime}, BackupOptions{})
		res, err := r.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
		if err != nil || !res.Clean() || !res.Structural || res.PacksRead != res.Packs || res.Snapshots != 1 {
			t.Fatalf("clean check: %+v %v", res, err)
		}
		var packs []string
		store.List(ctx, dataDir, func(i backend.Info) error { packs = append(packs, i.Name); return nil })
		sort.Strings(packs)
		// Flip a byte in one pack, delete another.
		rc, _ := store.Get(ctx, packs[0], 0, -1)
		b, _ := io.ReadAll(rc)
		rc.Close()
		b[len(b)/2] ^= 1
		store.Put(ctx, packs[0], bytes.NewReader(b), int64(len(b)))
		store.Delete(ctx, packs[1])
		res, err = r.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
		if err != nil {
			t.Fatal(err)
		}
		if res.Clean() || len(res.DamagedPacks) != 1 || len(res.MissingPacks) != 1 {
			t.Errorf("%q: check of a damaged repository: %+v", pass, res)
		}
		// Without the key, an encrypted repository is checked by names.
		if pass != "" {
			locked, _ := Open(ctx, store)
			res, err := locked.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
			if err != nil || res.Structural || len(res.DamagedPacks) != 1 {
				t.Errorf("keyless check: %+v %v", res, err)
			}
		}
	}
}

// A run that trips a safety check still takes its snapshot, flags it and
// pins the last good one.
func TestRansomwareGuard(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	files := map[string][]byte{}
	for i := 0; i < 50; i++ {
		files["doc"+string(rune('A'+i%26))+string(rune('a'+i/26))+".txt"] = text(i, 20000)
	}
	writeTree(t, src, files)
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	c := &clock{baseTime}
	good := runBackup(t, r, src, c, BackupOptions{}).Snapshot
	// Encrypt 30 % of the files in place.
	n := 0
	for name := range files {
		if n++; n > 15 {
			break
		}
		writeTree(t, src, map[string][]byte{name: random(uint64(n), 20000)})
		os.Chtimes(filepath.Join(src, name), baseTime.Add(time.Hour), baseTime.Add(time.Hour))
	}
	c.add(time.Hour)
	res := runBackup(t, r, src, c, BackupOptions{})
	if !res.Guard.Has(guard.RuleScrambled) || !res.Snapshot.Suspect || len(res.Snapshot.Findings) == 0 {
		t.Fatalf("guard: %+v suspect %v", res.Guard, res.Snapshot.Suspect)
	}
	if res.Pinned != good.ID.String() {
		t.Errorf("pinned %q, want the good snapshot %s", res.Pinned, good.ID)
	}
	snaps, _ := r.Snapshots(ctx)
	if !snaps[0].Pinned {
		t.Error("the good snapshot is not pinned")
	}
	// Retention cannot push it out.
	for i := 0; i < 3; i++ {
		c.add(time.Hour)
		runBackup(t, r, src, c, BackupOptions{})
	}
	r.ApplyPolicy(ctx, testOpts(c), Policy{Last: 1}, time.UTC, nil)
	if _, err := r.Lookup(ctx, good, "docAa.txt"); err != nil {
		t.Errorf("the good snapshot is gone: %v", err)
	}
	snaps, _ = r.Snapshots(ctx)
	if len(snaps) != 2 {
		t.Errorf("%d snapshots, want the newest and the pinned one", len(snaps))
	}
}

// A file whose content changes while its size and time stay is reported,
// and the good copy stays in the snapshot before, which is pinned.
func TestBitRotGuard(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	orig := text(3, 50000)
	writeTree(t, src, map[string][]byte{"a.txt": orig, "b.txt": text(4, 100)})
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	c := &clock{baseTime}
	good := runBackup(t, r, src, c, BackupOptions{RehashDays: 7}).Snapshot
	rotted := append([]byte(nil), orig...)
	rotted[100] ^= 0x10
	writeTree(t, src, map[string][]byte{"a.txt": rotted})
	c.add(2 * 24 * time.Hour)
	res := runBackup(t, r, src, c, BackupOptions{RehashDays: 7})
	if res.Guard.Has(guard.RuleBitRot) {
		t.Fatal("a file was read again before its rehash time")
	}
	c.add(6 * 24 * time.Hour)
	res = runBackup(t, r, src, c, BackupOptions{RehashDays: 7})
	if !res.Guard.Has(guard.RuleBitRot) || !res.Snapshot.Suspect || res.Pinned == "" {
		t.Fatalf("bit rot was not reported: %+v %+v", res.Guard, res.Errors)
	}
	n, _ := r.Lookup(ctx, good, "a.txt")
	var buf bytes.Buffer
	r.WriteFile(ctx, n, &buf)
	if !bytes.Equal(buf.Bytes(), orig) {
		t.Error("the good copy is gone")
	}
}

// An interrupted run leaves its packs indexed, and the next run reuses them.
func TestInterruptedRunIsReused(t *testing.T) {
	old := indexEvery
	indexEvery = 1
	defer func() { indexEvery = old }()
	ctx := context.Background()
	src := t.TempDir()
	files := map[string][]byte{}
	for i := 0; i < 6; i++ {
		files["f"+string(rune('a'+i))] = random(uint64(50+i), 900<<10)
	}
	writeTree(t, src, files)
	mem := memory.New(memory.Options{})
	store := faulty.NewStore(mem)
	r := newRepo(t, store, "").Repo
	store.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return strings.HasSuffix(n, ".pack") }, Nth: 4})
	if _, err := r.Backup(ctx, openSource(t, src), testOpts(nil), BackupOptions{Job: "j"}); err == nil {
		t.Fatal("the run did not fail")
	}
	r2, _ := Open(ctx, mem)
	r2.LoadIndex(ctx)
	x, _ := r2.index(ctx)
	if x.Packs() < 3 {
		t.Fatalf("%d packs were indexed after the failure", x.Packs())
	}
	res, err := r2.Backup(ctx, openSource(t, src), testOpts(nil), BackupOptions{Job: "j"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Snapshot.Stats.AddedBytes >= 6*900<<10 {
		t.Errorf("the second run added %d bytes, reusing nothing", res.Snapshot.Stats.AddedBytes)
	}
	dst, _ := restoreTo(t, r2, res.Snapshot, RestoreOptions{})
	sameTree(t, readTree(t, dst), files)
}

// A tree with a name that climbs out of the folder is refused, so a
// restore cannot write outside its destination.
func TestHostileTree(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	codec, _ := r.getCodec()
	x, _ := r.index(ctx)
	for _, name := range []string{"..", "a/b", "", "."} {
		p := newPacker(ctx, r, codec, x, nil, 1)
		data, _ := encodeTree(&Tree{Nodes: []Node{{Name: name, Type: TypeFile}}})
		id := pack.ID(codec.ID(data))
		p.reserve(id)
		p.add(pack.Tree, id, data, true)
		if err := p.finish(true); err != nil {
			t.Fatal(err)
		}
		s := &Snapshot{Time: baseTime, Tree: id}
		if err := r.saveSnapshot(ctx, s); err != nil {
			t.Fatal(err)
		}
		dst := t.TempDir()
		os.MkdirAll(filepath.Join(dst, "inside"), 0o755)
		tree, err := local.Open(filepath.Join(dst, "inside"))
		if err != nil {
			t.Fatal(err)
		}
		if rr, err := r.Restore(ctx, s, tree, testOpts(nil), RestoreOptions{}); err != nil || rr.Files != 0 || len(rr.Errors) != 1 {
			t.Errorf("name %q: Restore = %+v, %v, want one error and no file", name, rr, err)
		}
		if _, err := r.LoadTree(ctx, id); !errors.Is(err, backup.ErrCorrupt) {
			t.Errorf("name %q: LoadTree = %v, want ErrCorrupt", name, err)
		}
		tree.Close()
		if entries, _ := os.ReadDir(filepath.Join(dst, "inside")); len(entries) > 0 {
			t.Errorf("name %q: something was written", name)
		}
		if entries, _ := os.ReadDir(dst); len(entries) > 1 {
			t.Errorf("name %q: something was written next to the destination", name)
		}
	}
}

// unreadable is a source whose listings fail below a prefix.
type unreadable struct {
	*localdir.Dir
	prefix string
}

func (u unreadable) ReadDir(ctx context.Context, dir string) ([]src.Entry, error) {
	if strings.HasPrefix(dir+"/", u.prefix) || u.prefix == "" {
		return nil, errors.New("access denied")
	}
	return u.Dir.ReadDir(ctx, dir)
}

func TestSourceErrors(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t, memory.New(memory.Options{}), "").Repo
	s := unreadable{openSource(t, t.TempDir()), ""}
	if _, err := r.Backup(ctx, s, testOpts(nil), BackupOptions{}); !errors.Is(err, ErrSourceUnavailable) {
		t.Errorf("Backup of a missing folder = %v", err)
	}
	if snaps, _ := r.Snapshots(ctx); len(snaps) != 0 {
		t.Error("a snapshot was taken of a missing folder")
	}

	// A folder that cannot be read keeps its previous version.
	dir := t.TempDir()
	writeTree(t, dir, map[string][]byte{"top.txt": []byte("1"), "locked/inner.txt": []byte("2")})
	first := runBackup(t, r, dir, &clock{baseTime}, BackupOptions{})
	res, err := r.Backup(ctx, unreadable{openSource(t, dir), "locked/"}, testOpts(&clock{baseTime.Add(time.Hour)}), BackupOptions{Job: "job1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 1 || res.Errors[0].Path != "locked" {
		t.Errorf("errors %+v", res.Errors)
	}
	if res.Snapshot.Stats.Removed != 0 {
		t.Errorf("an unreadable folder counted as removed: %+v", res.Snapshot.Stats)
	}
	if _, err := r.Lookup(ctx, res.Snapshot, "locked/inner.txt"); err != nil {
		t.Errorf("the unreadable folder lost its files: %v", err)
	}
	if res.Snapshot.Tree != first.Snapshot.Tree {
		t.Error("the tree changed though nothing could be read differently")
	}
}

func TestRepairIndex(t *testing.T) {
	old := indexEvery
	indexEvery = 1
	defer func() { indexEvery = old }()
	ctx := context.Background()
	src := t.TempDir()
	files := sampleFiles()
	writeTree(t, src, files)
	for _, pass := range []string{"", "pw"} {
		store := memory.New(memory.Options{})
		r := newRepo(t, store, pass).Repo
		s := runBackup(t, r, src, &clock{baseTime}, BackupOptions{}).Snapshot
		var idxNames []string
		store.List(ctx, indexDir, func(i backend.Info) error { idxNames = append(idxNames, i.Name); return nil })
		if len(idxNames) < 2 {
			t.Fatalf("%d index files", len(idxNames))
		}
		// One damaged index file: readers go on, prune refuses, check says so.
		store.Put(ctx, idxNames[0], strings.NewReader("garbage"), 7)
		r2, _ := Open(ctx, store)
		if pass != "" {
			r2.Unlock(ctx, crypto.Secret{Passphrase: pass}, "")
		}
		if err := r2.LoadIndex(ctx); err != nil || len(r2.IndexProblems()) != 1 {
			t.Fatalf("LoadIndex: %v, problems %v", err, r2.IndexProblems())
		}
		if _, err := r2.Prune(ctx, testOpts(nil), PruneOptions{Delay: -1}); !errors.Is(err, backup.ErrCorrupt) {
			t.Errorf("prune with a damaged index = %v", err)
		}
		if chk, _ := r2.Check(ctx, testOpts(nil), CheckOptions{}); chk.Clean() {
			t.Error("check missed the damaged index file")
		}
		// The packs say what is in them, so the index is made again, first
		// from one lost file and then from nothing.
		res, err := r2.Repair(ctx, testOpts(nil), RepairOptions{})
		if err != nil || res.Indexed == 0 || res.Indexed == countPacks(t, store) || !res.Clean() || !res.Found() {
			t.Fatalf("repair of one index file: %+v %v", res, err)
		}
		store.List(ctx, indexDir, func(i backend.Info) error { store.Delete(ctx, i.Name); return nil })
		res, err = r2.Repair(ctx, testOpts(nil), RepairOptions{})
		if err != nil || res.Indexed != countPacks(t, store) || !res.Clean() {
			t.Fatalf("repair of the whole index: %+v %v", res, err)
		}
		chk, err := r2.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
		if err != nil || !chk.Clean() {
			t.Errorf("check after the repair: %+v %v", chk, err)
		}
		dst, _ := restoreTo(t, r2, s, RestoreOptions{})
		sameTree(t, readTree(t, dst), files)
	}
}
