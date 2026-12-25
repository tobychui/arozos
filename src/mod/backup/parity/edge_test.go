package parity

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

// setOn makes a set whose first data drive is d0, next to other data and
// parity drives in memory.
func setOn(t *testing.T, d0 backend.Tree, others, np int) (*testSet, *Set) {
	t.Helper()
	ts := &testSet{t: t, ctx: context.Background(), clock: time.Date(2026, 12, 19, 3, 0, 0, 0, time.UTC)}
	ts.opts = &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir(), Clock: func() time.Time { return ts.clock }}
	data := []NewDrive{{Tree: d0}}
	for range others {
		tr := memory.New(memory.Options{})
		ts.data = append(ts.data, tr)
		data = append(data, NewDrive{Tree: tr})
	}
	var par []NewDrive
	for range np {
		tr := memory.New(memory.Options{})
		ts.parity = append(ts.parity, tr)
		par = append(par, NewDrive{Tree: tr})
	}
	s, err := Create(ts.ctx, ts.opts, data, par, CreateOptions{BlockSize: testBlock, SegmentBlocks: 4})
	if err != nil {
		t.Fatal(err)
	}
	return ts, s
}

// store writes a file with a fixed date to any drive.
func store(t *testing.T, tr backend.Tree, name string, b []byte, when time.Time) {
	t.Helper()
	if err := tr.Put(context.Background(), name, bytes.NewReader(b), int64(len(b))); err != nil {
		t.Fatal(err)
	}
	if err := tr.SetModTime(context.Background(), name, when); err != nil {
		t.Fatal(err)
	}
}

func content(t *testing.T, tr backend.Tree, name string) string {
	t.Helper()
	rc, err := tr.Get(context.Background(), name, 0, -1)
	if err != nil {
		return "missing"
	}
	defer rc.Close()
	b, err := io.ReadAll(rc)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

var day = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

// Names as long as a disk allows come back, too.
func TestLongNamesComeBack(t *testing.T) {
	dir := t.TempDir()
	d, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	ts, s := setOn(t, d, 1, 1)
	long := "m/" + strings.Repeat("n", 251) + ".mp4"
	store(t, d, long, bytes.Repeat([]byte("a"), 9000), day)
	store(t, d, "z.jpg", []byte("z"), day)
	ts.sync(s)
	for _, n := range []string{long, "z.jpg"} {
		if err := d.Delete(ts.ctx, n); err != nil {
			t.Fatal(err)
		}
	}
	r, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil || len(r.Repaired) != 2 || len(r.Unrecoverable) != 0 {
		t.Fatalf("Fix = %+v, %v", r, err)
	}
	repl := t.TempDir()
	rt, err := local.Open(repl)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close()
	s = ts.open(ts.data[0], ts.parity[0])
	if r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 0, To: rt}); err != nil || len(r.Repaired) != 2 {
		t.Fatalf("Rebuild = %+v, %v", r, err)
	}
	if _, err := os.Stat(filepath.Join(repl, "z.jpg")); err != nil {
		t.Error(err)
	}
}

// A file the drive refuses, or whose place is taken, costs only that file.
func TestFixGoesOnPastARefusedFile(t *testing.T) {
	m := memory.New(memory.Options{})
	refusing := faulty.NewTree(m)
	ts, s := setOn(t, refusing, 1, 1)
	for _, n := range []string{"a", "b/c.txt", "refused.txt", "z.jpg"} {
		store(t, m, n, []byte("content of "+n), day)
	}
	ts.sync(s)
	for _, n := range []string{"a", "b/c.txt", "refused.txt", "z.jpg"} {
		if err := m.Delete(ts.ctx, n); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.RemoveDir(ts.ctx, "b"); err != nil {
		t.Fatal(err)
	}
	store(t, m, "a/new.txt", []byte("a folder now"), day)
	store(t, m, "b", []byte("a file now"), day)
	refusing.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return n == "refused.txt" }})
	r, err := s.Fix(ts.ctx, FixOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Repaired) != 1 || len(r.Unrecoverable) != 3 {
		t.Errorf("Fix = %+v", r)
	}
	for _, l := range r.Unrecoverable {
		if l.Reason == "" || l.Blocks != 0 {
			t.Errorf("loss without a reason: %+v", l)
		}
	}
	if got := content(t, m, "z.jpg"); got != "content of z.jpg" {
		t.Errorf("z.jpg holds %q", got)
	}

	// A drive that takes nothing any more ends the fix.
	if err := m.Delete(ts.ctx, "z.jpg"); err != nil {
		t.Fatal(err)
	}
	refusing.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return n == "z.jpg" || n == writeTestName }})
	if _, err := s.Fix(ts.ctx, FixOptions{}); err == nil {
		t.Error("Fix went on with a drive that takes no writes")
	}
}

// Bringing back deleted files must not replace what is there now.
func TestFixLeavesNewerFiles(t *testing.T) {
	t.Run("other letter case", func(t *testing.T) {
		m := memory.New(memory.Options{CaseInsensitive: true})
		ts, s := setOn(t, m, 1, 1)
		store(t, m, "Report.txt", []byte("one"), day)
		ts.sync(s)
		if err := m.Delete(ts.ctx, "Report.txt"); err != nil {
			t.Fatal(err)
		}
		store(t, m, "report.txt", []byte("two, a day of work"), day.Add(time.Hour))
		r, err := s.Fix(ts.ctx, FixOptions{})
		if err != nil || len(r.Repaired) != 0 {
			t.Errorf("Fix = %+v, %v", r, err)
		}
		r, err = s.Fix(ts.ctx, FixOptions{Files: []FileRef{{0, "Report.txt"}}})
		if err != nil || len(r.Repaired) != 0 || len(r.Changed) != 1 {
			t.Errorf("Fix by name = %+v, %v", r, err)
		}
		if got := content(t, m, "report.txt"); got != "two, a day of work" {
			t.Errorf("the file holds %q", got)
		}
	})
	// The file appears or changes while the fix computes it.
	for _, what := range []string{"recreated", "edited"} {
		t.Run(what, func(t *testing.T) {
			m := memory.New(memory.Options{})
			ts, s := setOn(t, m, 1, 1)
			old := bytes.Repeat([]byte("old "), 3000)
			store(t, m, "a.txt", old, day)
			ts.sync(s)
			if what == "recreated" {
				if err := m.Delete(ts.ctx, "a.txt"); err != nil {
					t.Fatal(err)
				}
			} else {
				bad := bytes.Clone(old)
				bad[5000] ^= 1
				store(t, m, "a.txt", bad, day)
			}
			done := false
			ts.parity[0] = nil
			late := &hookTree{Tree: s.parity[0].Tree, get: func(name string) {
				if !done && strings.HasSuffix(name, ".seg") {
					done = true
					store(t, m, "a.txt", []byte("written meanwhile"), day.Add(time.Hour))
				}
			}}
			s.parity[0].Tree = late
			r, err := s.Fix(ts.ctx, FixOptions{Files: []FileRef{{0, "a.txt"}}})
			if err != nil || !done || len(r.Repaired) != 0 {
				t.Errorf("Fix = %+v, %v (written: %v)", r, err, done)
			}
			if got := content(t, m, "a.txt"); got != "written meanwhile" {
				t.Errorf("the file holds %.20q", got)
			}
		})
	}
}

// hookTree calls get before every Get.
type hookTree struct {
	backend.Tree
	get func(name string)
}

func (h *hookTree) Get(ctx context.Context, name string, off, n int64) (io.ReadCloser, error) {
	h.get(name)
	return h.Tree.Get(ctx, name, off, n)
}

// Files of a set from Linux whose names differ only in case cannot both be
// on a replacement that ignores it: neither replaces the other silently.
func TestRebuildOntoCaseInsensitiveDrive(t *testing.T) {
	ts, s := newTestSet(t, 2, 1)
	ts.write(0, "Notes.txt", []byte("upper"))
	ts.write(0, "notes.txt", []byte("lower"))
	ts.sync(s)
	s = ts.open(ts.data[1], ts.parity[0])
	to := memory.New(memory.Options{CaseInsensitive: true})
	r, err := s.Rebuild(ts.ctx, RebuildOptions{Role: RoleData, Index: 0, To: to})
	if err != nil || len(r.Repaired) != 1 || len(r.Unrecoverable) != 1 {
		t.Fatalf("Rebuild = %+v, %v", r, err)
	}
	if got := content(t, to, r.Repaired[0].Path); got != "upper" && got != "lower" {
		t.Errorf("the file holds %q", got)
	}
}

// breakSegment damages segment k of a parity drive.
func (ts *testSet) breakSegment(j int, k int64, how string) {
	ts.t.Helper()
	name := segmentName(k)
	b := []byte(content(ts.t, ts.parity[j], name))
	switch how {
	case "tables":
		b[len(b)-trailerSize-10] ^= 1
	case "truncated":
		b = b[:len(b)/2]
	case "missing":
		if err := ts.parity[j].Delete(ts.ctx, name); err != nil {
			ts.t.Fatal(err)
		}
		return
	}
	if err := ts.parity[j].Put(ts.ctx, name, bytes.NewReader(b), int64(len(b))); err != nil {
		ts.t.Fatal(err)
	}
}

func TestDamagedSegmentTables(t *testing.T) {
	for _, np := range []int{1, 2} {
		for _, how := range []string{"tables", "truncated", "missing"} {
			t.Run(strings.Repeat("P", np)+" "+how, func(t *testing.T) {
				// A check reports it, and its repair writes it again.
				ts, s, files := filled(t, 2, np)
				ts.breakSegment(0, 1, how)
				r, err := s.Scrub(ts.ctx, ScrubOptions{})
				if err != nil || len(r.Damage) != 1 || !r.Damage[0].Parity || r.Damage[0].File.Drive != 0 {
					t.Fatalf("Scrub = %+v, %v", r, err)
				}
				r, err = s.Scrub(ts.ctx, ScrubOptions{Repair: true})
				if err != nil || r.Fixed == nil || r.Fixed.ParityRepaired == 0 || r.Fixed.ParityLost != 0 {
					t.Fatalf("Scrub with repair = %+v, %v", r, err)
				}
				ts.checkParity(s)
				if st, _ := s.Status(ts.ctx); st.Bad != 0 {
					t.Errorf("%d blocks still count as damaged", st.Bad)
				}

				// So does a full fix.
				ts.breakSegment(0, 1, how)
				if fr, err := s.Fix(ts.ctx, FixOptions{Full: true}); err != nil || fr.ParityRepaired == 0 {
					t.Fatalf("full Fix = %+v, %v", fr, err)
				}
				ts.checkParity(s)

				// And a sync: at once when the size tells, else after a check.
				ts.breakSegment(0, 1, how)
				if how == "tables" {
					if _, err := s.Scrub(ts.ctx, ScrubOptions{}); err != nil {
						t.Fatal(err)
					}
				}
				s = ts.open()
				if r := ts.sync(s); r.NothingToDo || r.Segments != 1 {
					t.Errorf("Sync = %+v", r)
				}
				ts.checkParity(s)
				ts.checkAll(files)
				if r, err := s.Scrub(ts.ctx, ScrubOptions{}); err != nil || len(r.Damage) != 0 {
					t.Errorf("Scrub at the end = %+v, %v", r, err)
				}
			})
		}
	}
}

// Parity written again without the block hashes must not take over damage.
func TestLostTablesDoNotProtectDamage(t *testing.T) {
	ts, s := newTestSet(t, 2, 1)
	want := ts.put(0, "a.bin", 3*testBlock)
	ts.put(1, "b.bin", 3*testBlock)
	ts.sync(s)
	ts.breakSegment(0, 0, "tables")
	ts.rot(0, "a.bin", testBlock+5)
	r, err := s.Fix(ts.ctx, FixOptions{Full: true})
	if err != nil || r.ParityLost == 0 {
		t.Fatalf("Fix = %+v, %v", r, err)
	}
	// Still reported afterwards, and the parity does not hold the damage.
	sr, err := s.Scrub(ts.ctx, ScrubOptions{})
	if err != nil || len(sr.Damage) == 0 {
		t.Errorf("Scrub = %+v, %v", sr, err)
	}
	// With the right content back, the set heals.
	if err := ts.data[0].Put(ts.ctx, "a.bin", bytes.NewReader(want), int64(len(want))); err != nil {
		t.Fatal(err)
	}
	if err := ts.data[0].SetModTime(ts.ctx, "a.bin", s.content.file(0, "a.bin").ModTime); err != nil {
		t.Fatal(err)
	}
	ts.sync(s)
	ts.checkParity(s)
	if r, err := s.Scrub(ts.ctx, ScrubOptions{}); err != nil || len(r.Damage) != 0 {
		t.Errorf("Scrub of the healed set = %+v, %v", r, err)
	}
}

// A scrub of the set in parts goes on where it was, though syncs run
// between the parts.
func TestScrubRoundOutlivesSyncs(t *testing.T) {
	ts, s := newTestSet(t, 2, 1)
	ts.put(0, "a.bin", 16*testBlock)
	ts.put(1, "b.bin", 16*testBlock)
	ts.sync(s)
	ts.rot(1, "b.bin", 14*testBlock)
	rounds, found := 0, 0
	for i := range 4 {
		r, err := s.Scrub(ts.ctx, ScrubOptions{Share: 0.25})
		if err != nil {
			t.Fatal(err)
		}
		found += len(r.Damage)
		if r.RoundDone {
			rounds++
		}
		if i == 3 {
			break
		}
		ts.put(0, "new"+strings.Repeat("x", i+1), 10)
		ts.sync(s)
	}
	if rounds != 1 || found != 1 {
		t.Errorf("%d rounds ended and %d damaged files found, want 1 and 1", rounds, found)
	}
	// What was found stays known after the next sync.
	ts.put(0, "another", 10)
	ts.sync(s)
	if st, _ := s.Status(ts.ctx); st.Bad != 1 {
		t.Errorf("%d damaged blocks known after a sync, want 1", st.Bad)
	}
	if r, err := s.Fix(ts.ctx, FixOptions{}); err != nil || len(r.Repaired) != 1 {
		t.Errorf("Fix = %+v, %v", r, err)
	}
}

// closedTree refuses to list some folders and to read what is in them.
type closedTree struct {
	*memory.Tree
	closed []string
}

func (d *closedTree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if slices.Contains(d.closed, dir) {
		return nil, os.ErrPermission
	}
	return d.Tree.ReadDir(ctx, dir)
}

func TestUnreadableFolder(t *testing.T) {
	m := memory.New(memory.Options{})
	d := &closedTree{Tree: m}
	ts, s := setOn(t, d, 1, 1)
	store(t, m, "docker/private/x.db", bytes.Repeat([]byte("x"), 6000), day)
	store(t, m, "photos/ok.jpg", bytes.Repeat([]byte("ok"), 5000), day)
	ts.sync(s)
	protected := s.content.file(0, "docker/private/x.db")

	d.closed = []string{"docker/private"}
	store(t, m, "photos/new.jpg", []byte("new"), day)
	r := ts.sync(s)
	if r.Added != 1 || r.Removed != 0 || r.Changed != 0 || len(r.Unreadable) != 1 || r.Unreadable[0].Path != "docker/private" {
		t.Errorf("Sync = %+v", r)
	}
	if f := s.content.file(0, "docker/private/x.db"); f == nil || f.Hash != protected.Hash {
		t.Errorf("the file in the closed folder is recorded as %+v", f)
	}
	st, err := s.Status(ts.ctx)
	if err != nil || st.Removed+st.Changed+st.Added != 0 || st.Drives[0].Unreadable != "" {
		t.Errorf("Status = %+v, %v", st, err)
	}
	// It is not taken for deleted.
	if r, err := s.Fix(ts.ctx, FixOptions{}); err != nil || len(r.Repaired)+len(r.Unrecoverable) != 0 {
		t.Errorf("Fix = %+v, %v", r, err)
	}
	if r, err := s.Fix(ts.ctx, FixOptions{Paths: []string{"docker/private/x.db"}}); err != nil || len(r.Unrecoverable) != 1 {
		t.Errorf("Fix by name = %+v, %v", r, err)
	}
	// Open again, everything is as it was.
	d.closed = nil
	if r := ts.sync(s); r.Added+r.Changed+r.Removed != 0 {
		t.Errorf("Sync with the folder open again = %+v", r)
	}
	ts2 := *ts
	ts2.data = append([]*memory.Tree{m}, ts.data...)
	ts2.checkParity(s)

	// A drive that cannot be listed at all still fails the sync.
	d.closed = []string{""}
	if _, err := s.Sync(ts.ctx); err == nil {
		t.Error("Sync passed with a drive that cannot be listed")
	}
}

// Names the content file cannot hold are passed over instead of making it
// unreadable.
type oddTree struct{ *memory.Tree }

func (d oddTree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	in, err := d.Tree.ReadDir(ctx, dir)
	if dir == "" {
		in = append(in, backend.Info{Name: `a\b`, Size: 3, ModTime: day}, backend.Info{Name: "caf\xe9", Size: 3, ModTime: day},
			backend.Info{Name: `x\y`, IsDir: true})
	}
	return in, err
}

func TestRefusedNamesArePassedOver(t *testing.T) {
	m := memory.New(memory.Options{})
	d := oddTree{m}
	ts, s := setOn(t, d, 1, 1)
	store(t, m, "ok.txt", []byte("ok"), day)
	if r := ts.sync(s); r.Files != 1 {
		t.Errorf("Sync = %+v", r)
	}
	if s := ts.open(d, ts.data[0], ts.parity[0]); len(s.content.files) != 1 {
		t.Errorf("%d files recorded", len(s.content.files))
	}
}

// A sync that meets a bad sector in a file nobody changed stops, so that the
// file can be repaired while the parity still has it.
func TestSyncStopsOnBadSector(t *testing.T) {
	bad := syscall.EIO
	if runtime.GOOS == "windows" {
		bad = syscall.Errno(23)
	}
	m := memory.New(memory.Options{})
	f := faulty.NewTree(m)
	ts, s := setOn(t, f, 1, 1)
	store(t, m, "a.bin", bytes.Repeat([]byte("a"), 2*testBlock), day)
	ts.sync(s)
	f.Add(faulty.Rule{Op: faulty.OpGet, Match: func(n string) bool { return n == "a.bin" }, Err: &os.PathError{Op: "read", Path: "a.bin", Err: bad}})
	store(t, ts.data[0], "new.bin", bytes.Repeat([]byte("n"), testBlock), day)
	_, err := s.Sync(ts.ctx)
	var de *DamageError
	if !errors.As(err, &de) || de.File.Path != "a.bin" {
		t.Fatalf("Sync = %v", err)
	}
	// A file that is only locked is not damage.
	f.Reset()
	f.Add(faulty.Rule{Op: faulty.OpGet, Match: func(n string) bool { return n == "a.bin" }, Err: os.ErrPermission})
	if r, err := s.Sync(ts.ctx); err != nil || len(r.Unstable) != 1 {
		t.Errorf("Sync with a locked file = %+v, %v", r, err)
	}
}
