package mirror

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/recovery"
)

// noise is content that repeats for the same seed.
func noise(seed uint64, n int) string {
	r := rand.New(rand.NewChaCha8([32]byte{byte(seed), byte(seed >> 8), 7}))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return string(b)
}

func withRecovery(mode Mode, percent int) Settings {
	st := DefaultSettings(mode)
	st.Recovery = percent
	return st
}

// rot changes bytes of a target file and leaves its size and time alone, as
// a failing disk does.
func (e *env) rot(p string, at ...int) {
	e.t.Helper()
	info, err := e.mem.Stat(e.ctx, p)
	if err != nil {
		e.t.Fatal(err)
	}
	b := []byte(e.mem.Files()[p])
	for _, i := range at {
		b[i] ^= 4
	}
	e.put(p, string(b))
	if err := e.mem.SetModTime(e.ctx, p, info.ModTime); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) put(p, content string) {
	e.t.Helper()
	if err := e.mem.Put(e.ctx, p, strings.NewReader(content), int64(len(content))); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) info() RecoveryInfo {
	e.t.Helper()
	ri, err := e.target.Recovery(e.ctx, e.opts)
	if err != nil || ri == nil {
		e.t.Fatalf("Recovery: %+v %v", ri, err)
	}
	return *ri
}

func (e *env) repair(ro RepairOptions) *RepairResult {
	e.t.Helper()
	r, err := e.target.Repair(e.ctx, e.opts, ro)
	if err != nil {
		e.t.Fatal(err)
	}
	return r
}

func (e *env) verified() {
	e.t.Helper()
	if v, err := e.target.Verify(e.ctx, e.opts, VerifyOptions{}); err != nil || !v.Clean() {
		e.t.Fatalf("verify: %+v %v", v, err)
	}
}

func (e *env) warnings() (out []string) {
	for _, ev := range e.events {
		if ev.Kind == backup.EventWarning {
			out = append(out, ev.Path+": "+ev.Message)
		}
	}
	return out
}

func TestRecordsFollowTheRuns(t *testing.T) {
	e := newEnv(t, withRecovery(ModeMirror, 10), memory.Options{})
	for i := 0; i < 300; i++ {
		e.write(fmt.Sprintf("docs/%03d.txt", i), noise(uint64(i), 3000+i*10))
	}
	e.write("empty.txt", "")
	e.write("photos/a.raw", noise(1000, 9<<20))
	e.write("photos/b.raw", noise(1001, 12<<20))
	r := e.mustRun(StatusOK)
	if r.Protect == nil || r.Protect.Files != 302 || r.Protect.Records != 2 {
		t.Fatalf("first run: %+v", r.Protect)
	}
	ri := e.info()
	if ri.Covered != 302 || ri.Uncovered != 0 {
		t.Errorf("after the first run: %+v", ri)
	}
	// 10 percent, and at least one lane per stripe of parity.
	if ri.Bytes > 4<<20 {
		t.Errorf("%d bytes of records", ri.Bytes)
	}

	r = e.mustRun(StatusOK)
	if r.Protect.Files != 0 || r.Protect.Records != 2 {
		t.Errorf("a run without changes: %+v", r.Protect)
	}
	// One small file replaced: its record stays, the new file gets another.
	e.write("docs/007.txt", "changed")
	if r = e.mustRun(StatusOK); r.Protect.Files != 1 || r.Protect.Records != 3 {
		t.Errorf("one change: %+v", r.Protect)
	}
	e.decision = guard.Apply
	// Half of a record replaced: it goes, and what is left moves together.
	for i := 0; i < 150; i++ {
		e.write(fmt.Sprintf("docs/%03d.txt", i), noise(uint64(i+5000), 4000))
	}
	if r = e.mustRun(StatusOK); r.Protect.Files < 299 || r.Protect.Records > 3 {
		t.Errorf("many changes: %+v", r.Protect)
	}
	// A renamed file is another file to a record.
	e.remove("photos/a.raw")
	e.writeAt("photos/c.raw", noise(1000, 9<<20), base)
	e.mustRun(StatusOK)
	if ri := e.info(); ri.Uncovered != 0 {
		t.Errorf("after a rename: %+v", ri)
	}
	// Small runs do not leave a record each for ever.
	for i := 0; i < 20; i++ {
		e.write(fmt.Sprintf("new/%d.txt", i), noise(uint64(i+9000), 100))
		e.mustRun(StatusOK)
	}
	if ri := e.info(); ri.Uncovered != 0 || ri.Records > 2*looseRecords+3 {
		t.Errorf("after many small runs: %+v", ri)
	}
	if w := e.warnings(); len(w) != 1 { // of the guard
		t.Errorf("warnings: %v", w)
	}

	// Turned off, the records go.
	if err := e.target.UpdateSettings(e.ctx, withRecovery(ModeMirror, 0), e.opts); err != nil {
		t.Fatal(err)
	}
	if r = e.mustRun(StatusOK); r.Protect != nil {
		t.Errorf("turned off: %+v", r.Protect)
	}
	for p := range e.mem.Files() {
		if strings.HasPrefix(p, recovery.Dir) {
			t.Errorf("%s was left", p)
		}
	}
	if err := withRecovery(ModeMirror, 3).Validate(); err == nil {
		t.Error("3 percent was taken")
	}
}

func TestRepairFromRecords(t *testing.T) {
	old := largeGroup
	largeGroup = 10 << 20
	defer func() { largeGroup = old }()
	e := newEnv(t, withRecovery(ModeSync, 10), memory.Options{})
	for i := 0; i < 100; i++ {
		e.write(fmt.Sprintf("docs/%03d.txt", i), noise(uint64(i), 50000))
	}
	e.write("movie.mkv", noise(1002, 25<<20)) // in three slices
	e.write("photos/a.raw", noise(1000, 9<<20))
	e.mustRun(StatusOK)
	e.remove("docs/050.txt") // the target keeps it, the source cannot help
	e.mustRun(StatusOK)
	want := e.files()

	// Nothing is wrong yet.
	r := e.repair(RepairOptions{Share: 1})
	if r.Found() || !r.Clean() || !r.HashList || !r.RoundDone || r.FilesRead != 102 || r.Recovery.Uncovered != 0 {
		t.Fatalf("repair of a good target: %+v", r)
	}

	e.rot("docs/001.txt", 0)
	e.rot("docs/050.txt", 100, 49999)
	e.rot("movie.mkv", 5, 11<<20, 25<<20-1)
	e.rot("photos/a.raw", 1<<20, 1<<20+1, 3<<20)
	if err := e.mem.Delete(e.ctx, "docs/090.txt"); err != nil {
		t.Fatal(err)
	}
	info, _ := e.mem.Stat(e.ctx, "docs/070.txt")
	e.put("docs/070.txt", want["docs/070.txt"][:1234])
	e.mem.SetModTime(e.ctx, "docs/070.txt", info.ModTime)
	e.put("docs/080.txt", "edited by someone") // has another time
	r = e.repair(RepairOptions{Share: 1})
	if r.Damaged != 6 || r.Rebuilt != 6 || !r.Clean() || r.ChangedCount != 1 || r.Changed[0] != "docs/080.txt" {
		t.Fatalf("repair: %+v", r)
	}
	want["docs/080.txt"] = "edited by someone"
	wantFiles(t, "after the repair", e.files(), want)
	for p, en := range e.hashList() {
		if info, err := e.mem.Stat(e.ctx, p); p != "docs/080.txt" && (err != nil || !info.ModTime.Equal(en.ModTime)) {
			t.Errorf("%s has the time %v, want %v", p, info.ModTime, en.ModTime)
		}
	}
	// The next run has nothing to copy again but the edited file.
	if r := e.mustRun(StatusOK); r.Counts.Copied != 0 || r.Counts.Replaced != 1 || r.Counts.Repaired != 0 {
		t.Errorf("the next run: %+v", r.Counts)
	}
	e.verified()
}

// What the records cannot repair comes from another copy, then from the
// source, and what is left is marked.
func TestRepairSources(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeSync), memory.Options{})
	for _, p := range []string{"second.txt", "source.txt", "edited.txt", "lost.txt", "missing.txt"} {
		e.write(p, "the content of "+p)
	}
	e.mustRun(StatusOK)
	want := e.files()
	second := memory.New(memory.Options{})
	for p, c := range want {
		if p == "second.txt" || p == "lost.txt" {
			if p == "lost.txt" {
				c = strings.ToUpper(c) // same size, other content
			}
			second.Put(e.ctx, p, strings.NewReader(c), int64(len(c)))
		}
	}
	e.remove("lost.txt")
	e.write("edited.txt", "THE content of edited.txt")
	e.rot("second.txt", 1)
	e.rot("source.txt", 1)
	e.rot("edited.txt", 1)
	e.rot("lost.txt", 1)
	e.mem.Delete(e.ctx, "missing.txt")
	r := e.repair(RepairOptions{Share: 1, From: second, Source: e.src})
	if r.Damaged != 5 || r.Fetched != 1 || r.Copied != 2 || r.Rebuilt != 0 || r.Clean() || r.LostCount != 2 || r.Recovery != nil {
		t.Fatalf("repair: %+v", r)
	}
	list := e.hashList()
	for p, damaged := range map[string]bool{"second.txt": false, "source.txt": false, "missing.txt": false, "edited.txt": true, "lost.txt": true} {
		if list[p].Damaged != damaged {
			t.Errorf("%s is marked %v", p, !damaged)
		}
		if got := e.files()[p]; !damaged && got != want[p] {
			t.Errorf("%s = %q", p, got)
		}
	}
	// A quick look still knows about the damaged ones.
	if r := e.repair(RepairOptions{}); r.LostCount != 2 || r.FilesRead != 0 {
		t.Errorf("a quick repair: %+v", r)
	}
	// Once another copy turns up, the mark goes.
	second.Put(e.ctx, "lost.txt", strings.NewReader(want["lost.txt"]), int64(len(want["lost.txt"])))
	if r := e.repair(RepairOptions{From: second}); r.Fetched != 1 || r.LostCount != 1 || e.hashList()["lost.txt"].Damaged {
		t.Errorf("with the right copy: %+v", r)
	}
	if r := e.mustRun(StatusOK); r.Counts.Replaced+r.Counts.Repaired != 1 {
		t.Errorf("the next run: %+v", r.Counts)
	}
	e.verified()
}

// Scrubs go through the target slice by slice.
func TestMirrorScrub(t *testing.T) {
	e := newEnv(t, withRecovery(ModeMirror, 10), memory.Options{})
	for i := 0; i < 40; i++ {
		e.write(fmt.Sprintf("%02d.bin", i), noise(uint64(i), 20000))
	}
	e.mustRun(StatusOK)
	e.rot("39.bin", 500)
	var read, rebuilt int64
	runs, done := 0, false
	for ; !done; runs++ {
		if runs > 10 {
			t.Fatal("the round never ends")
		}
		e.target, _ = Open(e.ctx, e.tree)
		r := e.repair(RepairOptions{Share: 0.25})
		if !r.Clean() || r.FilesRead > 11 {
			t.Fatalf("run %d: %+v", runs, r)
		}
		read, rebuilt, done = read+r.FilesRead, rebuilt+r.Rebuilt, r.RoundDone
	}
	if read != 40 || rebuilt != 1 || runs < 4 {
		t.Errorf("%d runs read %d files and rebuilt %d", runs, read, rebuilt)
	}
	if st := recovery.LoadScrub(e.ctx, e.mem); st.Next != "" || st.Completed.IsZero() {
		t.Errorf("state after a round: %+v", st)
	}
	e.verified()
}

// Damage that is there before a record is made must not get into it.
func TestDamageFoundWhileProtecting(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", noise(1, 9000))
	e.write("b.txt", noise(2, 9000))
	e.write("big1.bin", noise(3, 8<<20))
	e.write("big2.bin", noise(4, 9<<20))
	e.write("big3.bin", noise(5, 8<<20))
	e.mustRun(StatusOK)
	e.rot("b.txt", 77)
	e.rot("big2.bin", 5<<20)
	if err := e.target.UpdateSettings(e.ctx, withRecovery(ModeMirror, 20), e.opts); err != nil {
		t.Fatal(err)
	}
	r := e.mustRun(StatusOK)
	if r.Protect.Files != 3 || r.Protect.DamagedCount != 2 || !e.hashList()["b.txt"].Damaged || !e.hashList()["big2.bin"].Damaged {
		t.Fatalf("protect: %+v", r.Protect)
	}
	r = e.mustRun(StatusOK)
	if r.Counts.Repaired != 2 || r.Protect.Files != 2 || r.Protect.DamagedCount != 0 {
		t.Errorf("the next run: %+v %+v", r.Counts, r.Protect)
	}
	// The records hold the right content.
	want := e.files()
	e.rot("big1.bin", 0, 4<<20)
	e.rot("big2.bin", 1)
	e.mem.Delete(e.ctx, "a.txt")
	e.mem.Delete(e.ctx, "b.txt")
	if r := e.repair(RepairOptions{Share: 1}); r.Rebuilt != 4 || !r.Clean() {
		t.Fatalf("repair: %+v", r)
	}
	wantFiles(t, "after the repair", e.files(), want)
}

// The manifest, the settings and the hash list have second copies, and
// damaged records are made again.
func TestRepairOwnFiles(t *testing.T) {
	e := newEnv(t, withRecovery(ModeMirror, 10), memory.Options{})
	for i := 0; i < 10; i++ {
		e.write(fmt.Sprintf("%02d.bin", i), noise(uint64(i), 20000))
	}
	e.mustRun(StatusOK)
	e.put(backup.ManifestName, "{")
	e.put(SettingsName, "{}")
	if _, err := Open(e.ctx, e.mem); err == nil {
		t.Fatal("opened with damaged files")
	}
	if ok, err := recovery.FixManifest(e.ctx, e.mem); !ok || err != nil {
		t.Fatalf("FixManifest: %v %v", ok, err)
	}
	if ok, err := FixSettings(e.ctx, e.mem); !ok || err != nil {
		t.Fatalf("FixSettings: %v %v", ok, err)
	}
	if ok, err := FixSettings(e.ctx, e.mem); ok || err != nil {
		t.Errorf("FixSettings of good settings: %v %v", ok, err)
	}
	tg, err := Open(e.ctx, e.mem)
	if err != nil || tg.Settings().Recovery != 10 {
		t.Fatalf("Open: %v", err)
	}
	for name, damage := range map[string]func(){
		"cut":     func() { e.put(HashListName, e.mem.Files()[HashListName][:100]) },
		"garbage": func() { e.put(HashListName, "garbage") },
		"gone":    func() { e.mem.Delete(e.ctx, HashListName) },
	} {
		damage()
		if r := e.repair(RepairOptions{}); len(r.Objects) != 1 || !r.Clean() || r.Files != 10 {
			t.Errorf("hash list %s: %+v", name, r)
		}
		e.verified()
	}
	for p, c := range e.mem.Files() {
		if strings.HasSuffix(p, ".rec") {
			e.put(p, c[:len(c)/2])
		}
	}
	if r := e.repair(RepairOptions{Share: 1}); r.RecordsRenewed != 1 || !r.Clean() || r.Recovery.Uncovered != 0 {
		t.Errorf("a damaged record: %+v", r)
	}
	if r := e.repair(RepairOptions{Share: 1}); r.Found() {
		t.Errorf("after that: %+v", r)
	}

	// Without a copy of the hash list there is nothing to go by.
	e.put(HashListName, "garbage")
	e.put(recovery.CopyName(HashListName), "garbage too")
	if r := e.repair(RepairOptions{}); r.Clean() || len(r.Problems) != 1 {
		t.Errorf("no good copy: %+v", r)
	}
	e.mustRun(StatusOK)
	e.verified()
}

type deadTree struct {
	backend.Tree
	left int
}

func (d *deadTree) use() error {
	if d.left--; d.left < 0 {
		return errors.New("connection reset")
	}
	return nil
}

func (d *deadTree) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	if err := d.use(); err != nil {
		return nil, err
	}
	return d.Tree.Get(ctx, name, off, length)
}

func (d *deadTree) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := d.use(); err != nil {
		return backend.Info{}, err
	}
	return d.Tree.Stat(ctx, name)
}

// A connection that is lost must not mark files as damaged.
func TestRepairStopsWhenTheTargetGoesAway(t *testing.T) {
	e := newEnv(t, withRecovery(ModeMirror, 10), memory.Options{})
	for i := 0; i < 8; i++ {
		e.write(fmt.Sprintf("%02d.bin", i), noise(uint64(i), 20000))
	}
	e.mustRun(StatusOK)
	want := e.files()
	stopped := 0
	for n := 0; n < 80; n++ {
		e.target.tree = &deadTree{Tree: e.mem, left: n}
		r, err := e.target.Repair(e.ctx, e.opts, RepairOptions{Share: 1})
		if err != nil {
			stopped++
		} else if !r.Clean() {
			t.Fatalf("after %d calls: %+v", n, r)
		}
		for p, en := range e.hashList() {
			if en.Damaged {
				t.Fatalf("after %d calls: %s is marked", n, p)
			}
		}
	}
	if stopped == 0 {
		t.Error("no repair was stopped")
	}
	e.target.tree = e.mem
	wantFiles(t, "after all that", e.files(), want)
	if r := e.repair(RepairOptions{Share: 1}); !r.Clean() || r.Recovery.Uncovered != 0 {
		t.Errorf("repair in the end: %+v", r)
	}
}
