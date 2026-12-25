package mirror

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/source"
)

// treeSource serves a memory tree as a backup source, with faults and
// symbolic links a test can add. Unlike a folder on this machine it can
// hold names that differ only in case.
type treeSource struct {
	tree     *memory.Tree
	failDirs map[string]error
	failOpen map[string]error
	links    map[string]string
	noModes  bool // keeps no permission bits
}

func (s *treeSource) entry(info backend.Info) source.Entry {
	e := source.Entry{Path: info.Name, Kind: source.KindFile, Size: info.Size, ModTime: info.ModTime, Mode: 0o644}
	if info.IsDir {
		e.Kind, e.Size, e.Mode = source.KindDir, 0, fs.ModeDir|0o755
	}
	if info.Mode != 0 {
		e.Mode = e.Mode.Type() | info.Mode
	}
	if s.noModes {
		e.Mode = e.Mode.Type()
	}
	return e
}

func (s *treeSource) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	if err := s.failDirs[dir]; err != nil {
		return nil, err
	}
	infos, err := s.tree.ReadDir(ctx, dir)
	if err != nil {
		return nil, err
	}
	var out []source.Entry
	for _, info := range infos {
		out = append(out, s.entry(info))
	}
	for p, target := range s.links {
		if parentDir(p) == dir {
			out = append(out, source.Entry{Path: p, Kind: source.KindSymlink, Mode: fs.ModeSymlink, LinkTarget: target})
		}
	}
	return out, nil
}

func (s *treeSource) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	if err := s.failOpen[p]; err != nil {
		return nil, err
	}
	return s.tree.Get(ctx, p, 0, -1)
}

func (s *treeSource) Stat(ctx context.Context, p string) (source.Entry, error) {
	info, err := s.tree.Stat(ctx, p)
	if err != nil {
		return source.Entry{}, err
	}
	return s.entry(info), nil
}

func (s *treeSource) Close() error { return nil }

var base = time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

type env struct {
	t      *testing.T
	ctx    context.Context
	srcMem *memory.Tree
	src    *treeSource
	mem    *memory.Tree
	tree   backend.Tree
	target *Target
	now    time.Time
	tick   int
	opts   *backup.Options

	mu       sync.Mutex
	decision guard.Decision
	reports  []guard.Report
	events   []backup.Event
}

func newEnv(t *testing.T, st Settings, mo memory.Options) *env {
	t.Helper()
	e := &env{t: t, ctx: context.Background(), srcMem: memory.New(memory.Options{}), mem: memory.New(mo), now: base.Add(24 * time.Hour)}
	e.src = &treeSource{tree: e.srcMem}
	e.tree = e.mem
	e.opts = &backup.Options{
		Clock:    func() time.Time { return e.now },
		LockWait: time.Millisecond,
		Host:     "test",
		CacheDir: t.TempDir(),
		Events: func(ev backup.Event) {
			e.mu.Lock()
			e.events = append(e.events, ev)
			e.mu.Unlock()
		},
	}
	e.opts.Decide = func(ctx context.Context, r guard.Report) guard.Decision {
		e.reports = append(e.reports, r)
		return e.decision
	}
	tg, err := Create(e.ctx, e.tree, st, CreateOptions{Label: "test"})
	if err != nil {
		t.Fatal(err)
	}
	e.target = tg
	return e
}

// write puts a file on the source with a modification time one minute later
// than the previous write.
func (e *env) write(p, content string) time.Time {
	e.t.Helper()
	e.tick++
	mtime := base.Add(time.Duration(e.tick) * time.Minute)
	e.writeAt(p, content, mtime)
	return mtime
}

func (e *env) writeAt(p, content string, mtime time.Time) {
	e.t.Helper()
	if err := e.srcMem.Put(e.ctx, p, strings.NewReader(content), int64(len(content))); err != nil {
		e.t.Fatal(err)
	}
	if err := e.srcMem.SetModTime(e.ctx, p, mtime); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) remove(p string) {
	e.t.Helper()
	if err := e.srcMem.Delete(e.ctx, p); err != nil {
		e.t.Fatal(err)
	}
}

// run starts a run one minute after the previous one.
func (e *env) run() (*Result, error) {
	e.now = e.now.Add(time.Minute)
	return e.target.Run(e.ctx, e.src, e.opts, RunOptions{Source: "test source"})
}

func (e *env) mustRun(want Status) *Result {
	e.t.Helper()
	r, err := e.run()
	if err != nil {
		e.t.Fatalf("Run: %v (result %+v)", err, r)
	}
	if r.Status != want {
		e.t.Fatalf("status %s, want %s; errors %+v", r.Status, want, r.Errors)
	}
	return r
}

// files returns the mirrored files: everything outside .arozbackup.
func (e *env) files() map[string]string {
	out := map[string]string{}
	for p, c := range e.mem.Files() {
		if !isMeta(p) {
			out[p] = c
		}
	}
	return out
}

// recycled returns the recycle area as "run-relative path" -> content.
func (e *env) recycled() map[string]string {
	out := map[string]string{}
	for p, c := range e.mem.Files() {
		if rest, ok := strings.CutPrefix(p, RecycleDir+"/"); ok {
			_, rel, _ := strings.Cut(rest, "/")
			out[rel] = c
		}
	}
	return out
}

func (e *env) hashList() map[string]Entry {
	e.t.Helper()
	rc, err := e.mem.Get(e.ctx, HashListName, 0, -1)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rc.Close()
	data, _ := io.ReadAll(rc)
	entries, _, err := readAll(data)
	if err != nil {
		e.t.Fatal(err)
	}
	out := map[string]Entry{}
	for _, en := range entries {
		out[en.Path] = en
	}
	return out
}

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func wantFiles(t *testing.T, what string, got, want map[string]string) {
	t.Helper()
	var g, w []string
	for p, c := range got {
		g = append(g, p+"="+c)
	}
	for p, c := range want {
		w = append(w, p+"="+c)
	}
	sort.Strings(g)
	sort.Strings(w)
	if strings.Join(g, "\n") != strings.Join(w, "\n") {
		t.Fatalf("%s:\n got  %q\n want %q", what, g, w)
	}
}

func TestCreate(t *testing.T) {
	ctx := context.Background()
	tree := memory.New(memory.Options{})
	if err := tree.Put(ctx, "existing.txt", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	if _, err := Create(ctx, tree, DefaultSettings(ModeMirror), CreateOptions{}); !errors.Is(err, ErrNotEmpty) {
		t.Fatalf("Create on a folder with files = %v, want ErrNotEmpty", err)
	}
	tg, err := Create(ctx, tree, DefaultSettings(ModeSync), CreateOptions{AllowNonEmpty: true, Label: "Photos"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Create(ctx, tree, DefaultSettings(ModeSync), CreateOptions{AllowNonEmpty: true}); !errors.Is(err, ErrExists) {
		t.Fatalf("second Create = %v, want ErrExists", err)
	}
	opened, err := Open(ctx, tree)
	if err != nil {
		t.Fatal(err)
	}
	if opened.Manifest().ID != tg.Manifest().ID || opened.Manifest().Label != "Photos" || opened.Settings().Mode != ModeSync {
		t.Fatalf("Open read %+v, %+v", opened.Manifest(), opened.Settings())
	}
	for _, name := range []string{backup.ManifestName, backup.ReadmeName, SettingsName} {
		if _, err := tree.Stat(ctx, name); err != nil {
			t.Errorf("%s missing: %v", name, err)
		}
	}
	if _, err := Create(ctx, memory.New(memory.Options{}), Settings{Mode: "bad"}, CreateOptions{}); err == nil {
		t.Fatalf("Create accepted bad settings")
	}

	other := memory.New(memory.Options{})
	m, _ := backup.NewManifest(backup.KindRepository, "test")
	backup.WriteManifest(ctx, other, m)
	if _, err := Open(ctx, other); !errors.Is(err, ErrNotMirror) {
		t.Fatalf("Open on a repository = %v, want ErrNotMirror", err)
	}
	if _, err := Open(ctx, memory.New(memory.Options{})); !errors.Is(err, backup.ErrNotABackup) {
		t.Fatalf("Open on an empty folder = %v", err)
	}
}

func TestFirstRunAndNoChange(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "alpha")
	e.write("docs/b.txt", "bravo")
	e.write("docs/deep/c.txt", "charlie")
	e.write("empty.bin", "")
	if err := e.srcMem.MkdirAll(e.ctx, "emptydir"); err != nil {
		t.Fatal(err)
	}

	r := e.mustRun(StatusOK)
	if r.Counts.Copied != 4 || r.Counts.BytesCopied != 17 || r.Counts.DirsCreated != 3 {
		t.Fatalf("first run counts %+v", r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{
		"a.txt": "alpha", "docs/b.txt": "bravo", "docs/deep/c.txt": "charlie", "empty.bin": "",
	})
	dirs := strings.Join(e.mem.Dirs(), ",")
	if !strings.Contains(dirs, "emptydir") {
		t.Fatalf("empty folder not created: %s", dirs)
	}
	hl := e.hashList()
	if len(hl) != 4 || hl["docs/b.txt"].Hash != sha("bravo") || hl["empty.bin"].Hash != sha("") {
		t.Fatalf("hash list = %+v", hl)
	}
	info, _ := e.mem.Stat(e.ctx, "docs/deep/c.txt")
	src, _ := e.srcMem.Stat(e.ctx, "docs/deep/c.txt")
	if !info.ModTime.Equal(src.ModTime) {
		t.Fatalf("target time %v, source %v", info.ModTime, src.ModTime)
	}
	if r.Order != "exact" || r.Precision != 0 {
		t.Fatalf("probe found order %s precision %v", r.Order, r.Precision)
	}

	r = e.mustRun(StatusOK)
	if r.Counts.Copied+r.Counts.Replaced+r.Counts.Removed+r.Counts.Adopted != 0 || r.Counts.Unchanged != 4 {
		t.Fatalf("second run counts %+v", r.Counts)
	}
	runs, err := e.target.Runs(e.ctx)
	if err != nil || len(runs) != 2 || runs[0].Run != r.Run || runs[0].Counts.Unchanged != 4 || runs[0].Source != "test source" {
		t.Fatalf("run records = %+v, %v", runs, err)
	}
	if locks, _ := lock.List(e.ctx, e.tree); len(locks) != 0 {
		t.Fatalf("lock left behind: %+v", locks)
	}

	var phases []string
	for _, ev := range e.events {
		if ev.Kind == backup.EventPhaseStart {
			phases = append(phases, string(ev.Phase))
		}
	}
	if got := strings.Join(phases[:5], ","); got != "scan,plan,apply,verify,commit" {
		t.Fatalf("phases = %v", phases)
	}
}

func TestMirrorChangesGoToRecycle(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("keep.txt", "same")
	e.write("edit.txt", "old text")
	e.write("gone.txt", "bye")
	e.mustRun(StatusOK)

	e.write("edit.txt", "new text!")
	e.remove("gone.txt")
	e.write("new.txt", "hello")
	if err := e.mem.Put(e.ctx, "stray.txt", strings.NewReader("someone put this here"), 21); err != nil {
		t.Fatal(err)
	}
	r := e.mustRun(StatusOK)
	c := r.Counts
	if c.Copied != 1 || c.Replaced != 1 || c.Removed != 2 || c.Unchanged != 1 {
		t.Fatalf("counts %+v", c)
	}
	wantFiles(t, "target", e.files(), map[string]string{"keep.txt": "same", "edit.txt": "new text!", "new.txt": "hello"})
	wantFiles(t, "recycle", e.recycled(), map[string]string{"edit.txt": "old text", "gone.txt": "bye", "stray.txt": "someone put this here"})
	if _, ok := e.hashList()["gone.txt"]; ok {
		t.Fatalf("removed file still in the hash list")
	}
}

func TestSyncKeepsDeletedAndForeignFiles(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeSync), memory.Options{})
	e.write("a.txt", "a")
	e.write("b.txt", "b")
	e.mustRun(StatusOK)
	e.remove("b.txt")
	e.mem.Put(e.ctx, "mine.txt", strings.NewReader("user file"), 9)

	r := e.mustRun(StatusOK)
	if r.Counts.KeptDeleted != 1 || r.Counts.Foreign != 1 || r.Counts.Removed != 0 {
		t.Fatalf("counts %+v", r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "a", "b.txt": "b", "mine.txt": "user file"})
	hl := e.hashList()
	if hl["b.txt"].Gone.IsZero() || !hl["a.txt"].Gone.IsZero() {
		t.Fatalf("gone times: %+v", hl)
	}
	if _, ok := hl["mine.txt"]; ok {
		t.Fatalf("a foreign file entered the hash list")
	}
	// It comes back: no longer gone.
	e.write("b.txt", "b again")
	e.mustRun(StatusOK)
	if hl := e.hashList(); !hl["b.txt"].Gone.IsZero() {
		t.Fatalf("returned file still marked gone")
	}
}

func TestSyncKeepDays(t *testing.T) {
	st := DefaultSettings(ModeSync)
	st.Deletion, st.KeepDays = DeleteKeepDays, 3
	e := newEnv(t, st, memory.Options{})
	e.write("a.txt", "a")
	e.write("b.txt", "b")
	e.mustRun(StatusOK)
	e.remove("b.txt")

	e.mustRun(StatusOK) // first seen gone
	e.now = e.now.Add(2 * 24 * time.Hour)
	if r := e.mustRun(StatusOK); r.Counts.Removed != 0 || r.Counts.KeptDeleted != 1 {
		t.Fatalf("after 2 days: %+v", r.Counts)
	}
	e.now = e.now.Add(2 * 24 * time.Hour)
	if r := e.mustRun(StatusOK); r.Counts.Removed != 1 {
		t.Fatalf("after 4 days: %+v", r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "a"})
	wantFiles(t, "recycle", e.recycled(), map[string]string{"b.txt": "b"})
}

func TestSyncFollow(t *testing.T) {
	st := DefaultSettings(ModeSync)
	st.Deletion = DeleteFollow
	e := newEnv(t, st, memory.Options{})
	e.write("a.txt", "a")
	e.write("dir/b.txt", "b")
	e.mustRun(StatusOK)
	e.mem.Put(e.ctx, "dir/mine.txt", strings.NewReader("mine"), 4)
	e.remove("dir/b.txt")
	r := e.mustRun(StatusOK)
	if r.Counts.Removed != 1 {
		t.Fatalf("counts %+v", r.Counts)
	}
	// The folder stays: it still holds a file no run put there.
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "a", "dir/mine.txt": "mine"})
}

func TestKeepBoth(t *testing.T) {
	st := DefaultSettings(ModeSync)
	st.Deletion, st.Overwrite = DeleteFollow, OverwriteKeepBoth
	e := newEnv(t, st, memory.Options{})
	e.writeAt("notes/doc.txt", "version one", time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	e.writeAt(".bashrc", "rc one", time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	e.mustRun(StatusOK)
	e.writeAt("notes/doc.txt", "version two", time.Date(2026, 2, 3, 10, 0, 0, 0, time.UTC))
	e.writeAt(".bashrc", "rc two", time.Date(2026, 2, 3, 10, 0, 0, 0, time.UTC))
	r := e.mustRun(StatusOK)
	if r.Counts.Replaced != 2 || r.Counts.KeptVersions != 2 {
		t.Fatalf("counts %+v", r.Counts)
	}
	want := map[string]string{
		"notes/doc.txt":              "version two",
		"notes/doc (2026-01-02).txt": "version one",
		".bashrc":                    "rc two",
		".bashrc (2026-01-02)":       "rc one",
	}
	wantFiles(t, "target", e.files(), want)
	if hl := e.hashList(); !hl["notes/doc (2026-01-02).txt"].Kept || hl["notes/doc (2026-01-02).txt"].Hash != sha("version one") {
		t.Fatalf("kept entry = %+v", hl["notes/doc (2026-01-02).txt"])
	}
	// Kept versions are not on the source, but the follow policy keeps them.
	r = e.mustRun(StatusOK)
	if r.Counts.Removed != 0 {
		t.Fatalf("a kept version was removed: %+v", r.Counts)
	}
	wantFiles(t, "target after another run", e.files(), want)
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle = %v", e.recycled())
	}
}

func TestRenamesBecomeMoves(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	names := []string{"a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"}
	for i, n := range names {
		e.write("album/"+n, strings.Repeat(string(rune('a'+i)), 100+i))
	}
	e.write("album/twin1.jpg", "same bytes")
	e.write("album/twin2.jpg", "same bytes")
	e.mustRun(StatusOK)

	for _, n := range append(names, "twin1.jpg", "twin2.jpg") {
		info, _ := e.srcMem.Stat(e.ctx, "album/"+n)
		if err := e.srcMem.Rename(e.ctx, "album/"+n, "photos/2026/"+n); err != nil {
			t.Fatal(err)
		}
		e.srcMem.SetModTime(e.ctx, "photos/2026/"+n, info.ModTime)
	}
	e.srcMem.RemoveDir(e.ctx, "album")
	r := e.mustRun(StatusOK)
	if r.Counts.Moved != 7 || r.Counts.Copied != 0 || r.Counts.BytesCopied != 0 || r.Counts.Removed != 0 || r.Counts.DirsRemoved != 1 {
		t.Fatalf("counts %+v", r.Counts)
	}
	if r.Guard.Tripped() || r.Guard.Stats.Renamed != 7 {
		t.Fatalf("guard %+v", r.Guard)
	}
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle = %v", e.recycled())
	}
	files := e.files()
	if len(files) != 7 || files["photos/2026/c.jpg"] != strings.Repeat("c", 102) || files["photos/2026/twin2.jpg"] != "same bytes" {
		t.Fatalf("target = %v", files)
	}
	hl := e.hashList()
	if hl["photos/2026/a.jpg"].Hash != sha(strings.Repeat("a", 100)) || len(hl) != 7 {
		t.Fatalf("hash list = %+v", hl)
	}
	if r := e.mustRun(StatusOK); r.Counts.Unchanged != 7 {
		t.Fatalf("run after the moves: %+v", r.Counts)
	}
}

func TestMassDeleteGuard(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	for i := 0; i < 30; i++ {
		e.write(path.Join("docs", string(rune('a'+i%26))+strings.Repeat("x", i/26)+".txt"), "content")
	}
	e.mustRun(StatusOK)
	before := e.files()
	var deleted []string
	for p := range before {
		if len(deleted) < 20 {
			deleted = append(deleted, p)
			e.remove(p)
		}
	}

	// No answer: cancel, and nothing changes.
	r, err := e.run()
	if !errors.Is(err, backup.ErrStoppedByGuard) || r.Status != StatusStopped || r.Decision != "cancel" {
		t.Fatalf("Run = %v, %+v", err, r)
	}
	wantFiles(t, "target after cancel", e.files(), before)
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle after cancel = %v", e.recycled())
	}
	rep := e.reports[0]
	if !rep.Has(guard.RuleMassDelete) || rep.Stats.Deleted != 20 || rep.Stats.Files != 30 || len(rep.Findings[0].Samples) != 20 {
		t.Fatalf("report %+v", rep)
	}
	if runs, _ := e.target.Runs(e.ctx); runs[0].Status != StatusStopped {
		t.Fatalf("run record %+v", runs[0])
	}

	// Skip: the deletions wait, everything else goes ahead.
	e.decision = guard.Skip
	e.write("docs/new.txt", "new")
	r = e.mustRun(StatusOK)
	if r.Counts.Skipped != 20 || r.Counts.Copied != 1 || r.Counts.Removed != 0 {
		t.Fatalf("skip counts %+v", r.Counts)
	}
	if len(e.files()) != 31 {
		t.Fatalf("after skip the target holds %d files", len(e.files()))
	}
	if len(e.hashList()) != 31 {
		t.Fatalf("skipped files left the hash list")
	}

	// Apply.
	e.decision = guard.Apply
	r = e.mustRun(StatusOK)
	if r.Counts.Removed != 20 || len(e.files()) != 11 || len(e.recycled()) != 20 {
		t.Fatalf("apply: %+v, %d files, %d recycled", r.Counts, len(e.files()), len(e.recycled()))
	}
}

func randomText(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return string(b)
}

func TestScrambledGuard(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	plain := strings.Repeat("Plain text that compresses well. ", 600) // about 20 KiB
	for i := 0; i < 8; i++ {
		e.write(path.Join("letters", string(rune('a'+i))+".txt"), plain)
	}
	e.write("photo.jpg", randomText(20000)) // already random
	e.mustRun(StatusOK)
	if en := e.hashList()["letters/a.txt"].Entropy; en < 3 || en > 6 {
		t.Fatalf("text entropy recorded as %v", en)
	}

	for i := 0; i < 6; i++ {
		e.write(path.Join("letters", string(rune('a'+i))+".txt"), randomText(len(plain)))
	}
	e.write("photo.jpg", randomText(20000))
	r, err := e.run()
	if !errors.Is(err, backup.ErrStoppedByGuard) {
		t.Fatalf("Run = %v, %+v", err, r.Guard)
	}
	rep := r.Guard
	if !rep.Has(guard.RuleScrambled) || rep.Stats.Scrambled != 6 || rep.Stats.Modified != 7 {
		t.Fatalf("report %+v", rep)
	}
	for _, f := range rep.Findings {
		if f.Rule == guard.RuleScrambled {
			for _, s := range f.Samples {
				if s == "photo.jpg" {
					t.Fatalf("an already random file counted as scrambled")
				}
			}
		}
	}
	if e.files()["letters/a.txt"] != plain {
		t.Fatalf("the good copy was overwritten")
	}
}

func TestBitRotGuard(t *testing.T) {
	st := DefaultSettings(ModeMirror)
	st.RehashDays = 1
	e := newEnv(t, st, memory.Options{})
	mtime := e.write("vault/report.doc", "the original words")
	e.write("vault/other.doc", "fine")
	e.mustRun(StatusOK)

	// Same size, same time, other content.
	e.writeAt("vault/report.doc", "the oRiginal words", mtime)
	if r := e.mustRun(StatusOK); r.Guard.Tripped() {
		t.Fatalf("rehash ran before it was due: %+v", r.Guard)
	}
	e.now = e.now.Add(2 * 24 * time.Hour)
	r, err := e.run()
	if !errors.Is(err, backup.ErrStoppedByGuard) || !r.Guard.Has(guard.RuleBitRot) || r.Guard.Stats.BitRot != 1 {
		t.Fatalf("Run = %v, guard %+v", err, r.Guard)
	}
	if r.Guard.Findings[0].Samples[0] != "vault/report.doc" {
		t.Fatalf("samples %v", r.Guard.Findings[0].Samples)
	}
	if e.files()["vault/report.doc"] != "the original words" {
		t.Fatalf("the good copy was overwritten")
	}

	e.decision = guard.Skip
	if r := e.mustRun(StatusOK); r.Counts.Skipped != 1 {
		t.Fatalf("skip: %+v", r.Counts)
	}
	if e.files()["vault/report.doc"] != "the original words" {
		t.Fatalf("skip overwrote the good copy")
	}
	// Still due: the next run asks again.
	e.decision = guard.Apply
	r = e.mustRun(StatusOK)
	if r.Counts.Replaced != 1 || e.files()["vault/report.doc"] != "the oRiginal words" {
		t.Fatalf("apply: %+v %v", r.Counts, e.files())
	}
	if e.recycled()["vault/report.doc"] != "the original words" {
		t.Fatalf("the old copy is not in the recycle area")
	}
	// other.doc was checked again by the first run after the two days.
	if hl := e.hashList(); hl["vault/other.doc"].Checked.Before(e.now.Add(-time.Hour)) {
		t.Fatalf("checked time not renewed: %+v", hl["vault/other.doc"])
	}
}

func TestUnreadableSourceFolderKeepsTarget(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("ok/a.txt", "a")
	e.write("locked/b.txt", "b")
	e.write("locked/sub/c.txt", "c")
	e.write("unreadable.txt", "u")
	e.mustRun(StatusOK)

	e.src.failDirs = map[string]error{"locked": fs.ErrPermission}
	e.src.failOpen = map[string]error{"unreadable.txt": fs.ErrPermission}
	e.write("unreadable.txt", "changed")
	r := e.mustRun(StatusErrors)
	if r.Counts.Failed != 2 || r.Counts.Removed != 0 || len(r.Errors) != 2 {
		t.Fatalf("counts %+v errors %+v", r.Counts, r.Errors)
	}
	wantFiles(t, "target", e.files(), map[string]string{"ok/a.txt": "a", "locked/b.txt": "b", "locked/sub/c.txt": "c", "unreadable.txt": "u"})
	hl := e.hashList()
	if _, ok := hl["locked/sub/c.txt"]; !ok || hl["unreadable.txt"].Hash != sha("u") {
		t.Fatalf("entries of untouched files lost: %+v", hl)
	}
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle = %v", e.recycled())
	}
}

func TestSourceUnavailable(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "a")
	e.mustRun(StatusOK)
	e.src.failDirs = map[string]error{"": errors.New("disk not mounted")}
	r, err := e.run()
	if !errors.Is(err, ErrSourceUnavailable) || r.Status != StatusFailed {
		t.Fatalf("Run = %v, %+v", err, r)
	}
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "a"})
}

func TestInterruptedRunResumes(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	f := faulty.NewTree(e.mem)
	e.tree = f
	target, err := Open(e.ctx, f)
	if err != nil {
		t.Fatal(err)
	}
	e.target = target
	for i := 0; i < 20; i++ {
		e.write(path.Join("data", string(rune('a'+i))+".bin"), strings.Repeat("z", 10+i))
	}
	puts := 0
	f.Add(faulty.Rule{Op: faulty.OpPut, Match: func(name string) bool {
		if strings.HasPrefix(name, "data/") {
			puts++
			return puts > 5
		}
		return puts > 5 && strings.HasPrefix(name, ScratchDir+"/")
	}, Err: errors.New("cable pulled")})

	r, err := e.run()
	if !errors.Is(err, ErrTargetFailing) || r.Status != StatusFailed || r.Counts.Copied != 5 {
		t.Fatalf("Run = %v, %+v", err, r.Counts)
	}
	var journal int
	e.mem.List(e.ctx, JournalDir+"/", func(backend.Info) error { journal++; return nil })
	if journal != 1 {
		t.Fatalf("%d journal parts, want 1", journal)
	}
	if _, err := e.mem.Stat(e.ctx, HashListName); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("a failed first run wrote a hash list")
	}

	f.Reset()
	r = e.mustRun(StatusOK)
	if r.Counts.Unchanged != 5 || r.Counts.Copied != 15 || r.Counts.Adopted != 0 {
		t.Fatalf("resumed run %+v", r.Counts)
	}
	journal = 0
	e.mem.List(e.ctx, JournalDir+"/", func(backend.Info) error { journal++; return nil })
	if journal != 0 || len(e.hashList()) != 20 {
		t.Fatalf("journal parts %d, hash list %d", journal, len(e.hashList()))
	}
}

func TestReplaceFailureKeepsOldCopy(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	f := faulty.NewTree(e.mem)
	e.tree = f
	e.target, _ = Open(e.ctx, f)
	e.write("a.txt", "old")
	e.mustRun(StatusOK)
	e.write("a.txt", "new content")
	f.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return n == "a.txt" }, CutAfter: 3})
	r := e.mustRun(StatusErrors)
	if r.Counts.Failed != 1 {
		t.Fatalf("counts %+v", r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "old"})
	if len(e.recycled()) != 0 {
		t.Fatalf("the old copy was left in the recycle area: %v", e.recycled())
	}
	if e.hashList()["a.txt"].Hash != sha("old") {
		t.Fatalf("hash list lost the old copy")
	}
	f.Reset()
	if r := e.mustRun(StatusOK); r.Counts.Replaced != 1 || e.files()["a.txt"] != "new content" {
		t.Fatalf("retry: %+v", r.Counts)
	}
}

func TestCaseInsensitiveTarget(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{CaseInsensitive: true})
	mtime := e.write("Photos/IMG_0001.JPG", "picture")
	e.write("notes.txt", "n")
	r := e.mustRun(StatusOK)
	if r.Order != "folded" {
		t.Fatalf("probe did not find a case-insensitive target: %s", r.Order)
	}

	// Renamed on the source in case only: the target follows, without
	// removing the only copy.
	e.remove("Photos/IMG_0001.JPG")
	e.writeAt("photos/img_0001.jpg", "picture", mtime)
	e.srcMem.RemoveDir(e.ctx, "Photos")
	r = e.mustRun(StatusOK)
	if r.Counts.Removed != 0 || r.Counts.Copied != 0 {
		t.Fatalf("counts %+v", r.Counts)
	}
	files := e.files()
	if len(files) != 2 || files["Photos/img_0001.jpg"] != "picture" {
		t.Fatalf("target = %v", files)
	}
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle = %v", e.recycled())
	}

	// Two source names the target cannot tell apart.
	e.write("notes/Readme.md", "one")
	e.write("notes/README.md", "two")
	r = e.mustRun(StatusErrors)
	if r.Counts.Failed != 1 || r.Counts.Copied != 1 || !strings.Contains(r.Errors[0].Message, "ignores case") {
		t.Fatalf("collision: %+v %+v", r.Counts, r.Errors)
	}
	if r := e.mustRun(StatusErrors); r.Counts.Copied+r.Counts.Replaced+r.Counts.Removed != 0 {
		t.Fatalf("the collision churns: %+v", r.Counts)
	}
}

func TestTypeChanges(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("x", "a file")
	e.write("y/inner.txt", "in a folder")
	e.mustRun(StatusOK)
	e.decision = guard.Apply // both files of this tiny target go away

	e.remove("x")
	e.write("x/now-a-folder.txt", "f")
	e.remove("y/inner.txt")
	e.srcMem.RemoveDir(e.ctx, "y")
	e.write("y", "now a file")
	e.mustRun(StatusOK)
	wantFiles(t, "target", e.files(), map[string]string{"x/now-a-folder.txt": "f", "y": "now a file"})
	wantFiles(t, "recycle", e.recycled(), map[string]string{"x": "a file", "y/inner.txt": "in a folder"})
}

func TestExcludes(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("keep.txt", "k")
	e.write("build/out.o", "o")
	e.write("x.tmp", "t")
	e.mustRun(StatusOK)

	st := e.target.Settings()
	st.Exclude = []string{"*.tmp", "build/"}
	if err := e.target.UpdateSettings(e.ctx, st, e.opts); err != nil {
		t.Fatal(err)
	}
	e.write("y.tmp", "new temp")
	r := e.mustRun(StatusOK)
	if r.Counts.Removed != 2 || r.Counts.Copied != 0 {
		t.Fatalf("counts %+v", r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{"keep.txt": "k"})
	reopened, _ := Open(e.ctx, e.tree)
	if len(reopened.Settings().Exclude) != 2 {
		t.Fatalf("settings not stored: %+v", reopened.Settings())
	}
}

func TestDryRun(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "a")
	e.write("b.txt", "b")
	e.mustRun(StatusOK)
	before := e.mem.Files()

	e.write("a.txt", "changed")
	e.remove("b.txt")
	e.write("c.txt", "c")
	r, err := e.target.Run(e.ctx, e.src, e.opts, RunOptions{DryRun: true})
	if err != nil || r.Status != StatusDryRun {
		t.Fatalf("dry run = %v, %+v", err, r)
	}
	if r.Counts.Copied != 1 || r.Counts.Replaced != 1 || r.Counts.Removed != 1 || r.Order != "exact" {
		t.Fatalf("dry run counts %+v order %s", r.Counts, r.Order)
	}
	wantFiles(t, "everything", e.mem.Files(), before)
}

func TestLocked(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	l, err := lock.Acquire(e.ctx, e.tree, lock.Options{Op: "other", Settle: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release(e.ctx)
	e.write("a.txt", "a")
	r, err := e.run()
	if !errors.Is(err, lock.ErrLocked) || r.Status != StatusFailed {
		t.Fatalf("Run = %v, %+v", err, r)
	}
	if runs, _ := e.target.Runs(e.ctx); len(runs) != 0 {
		t.Fatalf("a run that never got the lock left a record")
	}
	if len(e.files()) != 0 {
		t.Fatalf("a locked-out run copied files")
	}
}

func TestRecycleExpiry(t *testing.T) {
	st := DefaultSettings(ModeMirror)
	st.RecycleDays = 7
	e := newEnv(t, st, memory.Options{})
	e.write("a.txt", "a")
	e.write("b.txt", "b")
	e.mustRun(StatusOK)
	e.remove("b.txt")
	e.mustRun(StatusOK)
	runs, err := e.target.RecycleRuns(e.ctx)
	if err != nil || len(runs) != 1 || runs[0].Files != 1 || runs[0].Bytes != 1 {
		t.Fatalf("recycle runs %+v, %v", runs, err)
	}
	if !runs[0].Expires.Equal(runs[0].Time.Add(7 * 24 * time.Hour)) {
		t.Fatalf("expiry %+v", runs[0])
	}
	e.now = e.now.Add(6 * 24 * time.Hour)
	e.mustRun(StatusOK)
	if len(e.recycled()) != 1 {
		t.Fatalf("emptied too early")
	}
	e.now = e.now.Add(2 * 24 * time.Hour)
	e.mustRun(StatusOK)
	if len(e.recycled()) != 0 {
		t.Fatalf("not emptied after 8 days: %v", e.recycled())
	}
}

func TestRecycleOff(t *testing.T) {
	st := DefaultSettings(ModeMirror)
	st.RecycleDays = 0
	e := newEnv(t, st, memory.Options{})
	e.write("a.txt", "a")
	e.write("b.txt", "b")
	e.mustRun(StatusOK)
	e.remove("b.txt")
	e.write("a.txt", "aa")
	e.mustRun(StatusOK)
	wantFiles(t, "target", e.files(), map[string]string{"a.txt": "aa"})
	if len(e.recycled()) != 0 {
		t.Fatalf("recycle = %v", e.recycled())
	}
}

func TestVerifyAndRepair(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("good.txt", "fine")
	e.write("rotten.txt", "precious data")
	e.write("edited.txt", "e")
	e.write("lost.txt", "l")
	e.mustRun(StatusOK)

	v, err := e.target.Verify(e.ctx, e.opts, VerifyOptions{})
	if err != nil || !v.Clean() || v.OK != 4 || !v.HashList {
		t.Fatalf("fresh verify = %+v, %v", v, err)
	}

	info, _ := e.mem.Stat(e.ctx, "rotten.txt")
	e.mem.Put(e.ctx, "rotten.txt", strings.NewReader("precious dato"), 13)
	e.mem.SetModTime(e.ctx, "rotten.txt", info.ModTime)
	e.mem.Put(e.ctx, "edited.txt", strings.NewReader("ee"), 2)
	e.mem.Delete(e.ctx, "lost.txt")

	v, err = e.target.Verify(e.ctx, e.opts, VerifyOptions{Mark: true})
	if err != nil {
		t.Fatal(err)
	}
	if v.Clean() || v.DamagedCount != 1 || v.Damaged[0] != "rotten.txt" || v.ChangedCount != 1 || v.MissingCount != 1 || v.OK != 1 || v.Marked != 1 {
		t.Fatalf("verify = %+v", v)
	}
	if !e.hashList()["rotten.txt"].Damaged {
		t.Fatalf("damage not recorded")
	}
	r := e.mustRun(StatusOK)
	if r.Counts.Repaired != 1 || r.Counts.Replaced != 1 || r.Counts.Copied != 1 {
		t.Fatalf("repair run %+v", r.Counts)
	}
	if v, _ := e.target.Verify(e.ctx, e.opts, VerifyOptions{}); !v.Clean() || v.OK != 4 {
		t.Fatalf("verify after repair = %+v", v)
	}

	empty, _ := Create(e.ctx, memory.New(memory.Options{}), DefaultSettings(ModeMirror), CreateOptions{})
	if v, err := empty.Verify(e.ctx, nil, VerifyOptions{}); err != nil || v.HashList {
		t.Fatalf("verify without runs = %+v, %v", v, err)
	}
}

func TestReadBack(t *testing.T) {
	st := DefaultSettings(ModeMirror)
	st.ReadBack = true
	e := newEnv(t, st, memory.Options{})
	f := faulty.NewTree(e.mem)
	e.tree = f
	e.target, _ = Open(e.ctx, f)
	e.write("a.txt", "abcdef")
	e.write("b.txt", "ghijkl")
	f.Add(faulty.Rule{Op: faulty.OpGet, Match: func(n string) bool { return n == "b.txt" }, Corrupt: true, CorruptAt: 2})
	r := e.mustRun(StatusErrors)
	if r.Counts.Failed != 1 || !e.hashList()["b.txt"].Damaged || e.hashList()["a.txt"].Damaged {
		t.Fatalf("read back: %+v %+v", r.Counts, e.hashList())
	}
	f.Reset()
	if r := e.mustRun(StatusOK); r.Counts.Repaired != 1 {
		t.Fatalf("repair after read back: %+v", r.Counts)
	}
}

func TestRecycleRestore(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("docs/a.txt", "first a")
	e.write("docs/b.txt", "first b")
	e.write("other.txt", "o")
	e.mustRun(StatusOK)
	e.remove("docs/a.txt")
	e.write("docs/b.txt", "second b")
	e.remove("other.txt")
	e.mustRun(StatusOK)

	runs, err := e.target.RecycleRuns(e.ctx)
	if err != nil || len(runs) != 1 || runs[0].Files != 3 {
		t.Fatalf("recycle runs %+v, %v", runs, err)
	}
	var listed []string
	e.target.RecycleFiles(e.ctx, runs[0].Run, func(info backend.Info) error {
		listed = append(listed, info.Name)
		return nil
	})
	if strings.Join(listed, ",") != "docs/a.txt,docs/b.txt,other.txt" {
		t.Fatalf("listed %v", listed)
	}

	dst := memory.New(memory.Options{})
	dst.Put(e.ctx, "docs/b.txt", strings.NewReader("already here"), 12)
	res, err := e.target.RecycleRestore(e.ctx, runs[0].Run, dst, RestoreOptions{Paths: []string{"docs"}}, e.opts)
	if err != nil || res.Restored != 1 || res.Skipped != 1 {
		t.Fatalf("restore = %+v, %v", res, err)
	}
	wantFiles(t, "restored", dst.Files(), map[string]string{"docs/a.txt": "first a", "docs/b.txt": "already here"})
	res, err = e.target.RecycleRestore(e.ctx, runs[0].Run, dst, RestoreOptions{Overwrite: true}, e.opts)
	if err != nil || res.Restored != 3 {
		t.Fatalf("restore all = %+v, %v", res, err)
	}
	if dst.Files()["docs/b.txt"] != "first b" {
		t.Fatalf("overwrite did not restore")
	}
	if len(e.recycled()) != 3 {
		t.Fatalf("restore changed the recycle area")
	}
	if _, err := e.target.RecycleRestore(e.ctx, "20000101T000000Z-000000", dst, RestoreOptions{}, nil); err == nil {
		t.Fatalf("restore of a missing run succeeded")
	}
	if err := e.target.RecycleFiles(e.ctx, "../x", func(backend.Info) error { return nil }); err == nil {
		t.Fatalf("a bad run id was accepted")
	}
}

func TestCoarseTimes(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{ModTimePrecision: 2 * time.Second})
	e.writeAt("a.txt", "a", base.Add(1500*time.Millisecond+77))
	e.writeAt("b.txt", "b", base.Add(3*time.Second+5))
	r := e.mustRun(StatusOK)
	if r.Precision != 2*time.Second {
		t.Fatalf("probe found precision %v", r.Precision)
	}
	if r := e.mustRun(StatusOK); r.Counts.Unchanged != 2 || r.Counts.Replaced != 0 {
		t.Fatalf("second run on a FAT-like target: %+v", r.Counts)
	}
	if v, _ := e.target.Verify(e.ctx, nil, VerifyOptions{}); !v.Clean() {
		t.Fatalf("verify: %+v", v)
	}
}

func TestLinksAreSkipped(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "a")
	e.src.links = map[string]string{"shortcut": "a.txt", "dir/link": "../a.txt"}
	e.srcMem.MkdirAll(e.ctx, "dir")
	r := e.mustRun(StatusOK)
	if r.Counts.Links != 2 || len(e.files()) != 1 {
		t.Fatalf("counts %+v files %v", r.Counts, e.files())
	}
	warned := false
	for _, ev := range e.events {
		if ev.Kind == backup.EventWarning && strings.Contains(ev.Message, "symbolic links") {
			warned = true
		}
	}
	if !warned {
		t.Fatalf("no warning about links")
	}
}

func TestMetaFolderOnSourceIsSkipped(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write(".arozbackup/manifest.json", "the source is itself a backup")
	e.write("a.txt", "a")
	r := e.mustRun(StatusErrors)
	if r.Counts.Failed != 1 || r.Counts.Copied != 1 {
		t.Fatalf("counts %+v", r.Counts)
	}
	m, err := backup.ReadManifest(e.ctx, e.tree)
	if err != nil || m.ID != e.target.Manifest().ID {
		t.Fatalf("the target's manifest was touched: %v", err)
	}
}

func TestCanceled(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	for i := 0; i < 50; i++ {
		e.write(path.Join("f", string(rune('a'+i%26))+strings.Repeat("y", i/26)), "data")
	}
	ctx, cancel := context.WithCancel(e.ctx)
	e.opts.Events = func(ev backup.Event) {
		if ev.Kind == backup.EventPhaseStart && ev.Phase == backup.PhaseApply {
			cancel()
		}
	}
	r, err := e.target.Run(ctx, e.src, e.opts, RunOptions{})
	if !errors.Is(err, context.Canceled) || r.Status != StatusCanceled {
		t.Fatalf("Run = %v, %+v", err, r)
	}
	if locks, _ := lock.List(e.ctx, e.tree); len(locks) != 0 {
		t.Fatalf("canceled run kept its lock")
	}
	e.opts.Events = nil
	if r := e.mustRun(StatusOK); r.Counts.Copied != 50 {
		t.Fatalf("after cancel: %+v", r.Counts)
	}
}

func TestRateLimit(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("big.bin", string(bytes.Repeat([]byte("x"), 96<<10)))
	e.opts.Limit = 128 << 10 // 32 KiB burst, then 64 KiB more at 128 KiB/s
	start := time.Now()
	e.mustRun(StatusOK)
	if took := time.Since(start); took < 400*time.Millisecond {
		t.Fatalf("a rate-limited copy took only %v", took)
	}
}
