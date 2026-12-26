package mirror

import (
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

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

// mapSource is a source with any names, also those the disk of the test
// cannot hold.
type mapSource map[string]string

func (s mapSource) ReadDir(_ context.Context, dir string) ([]source.Entry, error) {
	seen := map[string]bool{}
	var out []source.Entry
	pre := ""
	if dir != "" {
		pre = dir + "/"
	}
	for p := range s {
		rest, ok := strings.CutPrefix(p, pre)
		if !ok {
			continue
		}
		if d, _, deeper := strings.Cut(rest, "/"); deeper {
			if !seen[d] {
				seen[d] = true
				out = append(out, source.Entry{Path: pre + d, Kind: source.KindDir, Mode: fs.ModeDir | 0o755, ModTime: base})
			}
			continue
		}
		e, _ := s.Stat(context.Background(), p)
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

func (s mapSource) Open(_ context.Context, p string) (io.ReadCloser, error) {
	c, ok := s[p]
	if !ok {
		return nil, source.ErrNotExist
	}
	return io.NopCloser(strings.NewReader(c)), nil
}

func (s mapSource) Stat(_ context.Context, p string) (source.Entry, error) {
	c, ok := s[p]
	if !ok {
		return source.Entry{}, source.ErrNotExist
	}
	return source.Entry{Path: p, Kind: source.KindFile, Size: int64(len(c)), ModTime: base, Mode: 0o644}, nil
}

func (s mapSource) Close() error { return nil }

func (s mapSource) clone() mapSource {
	out := mapSource{}
	for k, v := range s {
		out[k] = v
	}
	return out
}

// runMap runs the target of the environment against a map source.
func (e *env) runMap(s mapSource) *Result {
	e.t.Helper()
	e.now = e.now.Add(time.Minute)
	r, err := e.target.Run(e.ctx, s, e.opts, RunOptions{Source: "test"})
	if err != nil {
		e.t.Fatalf("Run: %v", err)
	}
	return r
}

// onTree makes the environment's target run over another tree.
func (e *env) onTree(tree backend.Tree) {
	e.t.Helper()
	tg, err := Open(e.ctx, tree)
	if err != nil {
		e.t.Fatal(err)
	}
	e.tree, e.target = tree, tg
}

// scratch lists what is left in the scratch folder.
func (e *env) scratch() []string {
	var out []string
	_ = e.mem.List(e.ctx, ScratchDir+"/", func(i backend.Info) error { out = append(out, i.Name); return nil })
	return out
}

// Files the target refuses are reported; the rest is backed up.
func TestManyRefusedFiles(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	f := faulty.NewTree(e.mem)
	f.Add(faulty.Rule{Op: faulty.OpPut, Match: func(n string) bool { return strings.HasPrefix(n, "bad/") }, Err: errors.New("the parameter is incorrect")})
	e.onTree(f)
	s := mapSource{"z/last.txt": "last"}
	for i := range 3*maxTargetFailures + 1 {
		s[fmt.Sprintf("bad/%02d", i)] = "x"
	}
	r := e.runMap(s)
	if r.Status != StatusErrors || r.Counts.Copied != 1 || int(r.Counts.Failed) != len(s)-1 {
		t.Errorf("%s, %+v", r.Status, r.Counts)
	}
	wantFiles(t, "target", e.files(), map[string]string{"z/last.txt": "last"})
	if l := e.scratch(); len(l) != 0 {
		t.Errorf("left in the scratch folder: %v", l)
	}
}

// Names no backup can store cost only themselves.
func TestInvalidSourceNames(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	s := mapSource{"ok.txt": "ok"}
	for i := range maxTargetFailures + 5 {
		s[fmt.Sprintf("a\\%d", i)] = "x"
	}
	r := e.runMap(s)
	if r.Status != StatusErrors || r.Counts.Copied != 1 || int(r.Counts.Failed) != len(s)-1 {
		t.Errorf("%s, %+v", r.Status, r.Counts)
	}
}

// A folder that became a file, or the other way round, whose content moved
// into the new one.
func TestMoveBetweenFileAndFolder(t *testing.T) {
	one, two, three := randomText(3000), randomText(3001), randomText(3002)
	rest := mapSource{"keep.txt": "k", "k2": "2", "k3": "3", "k4": "4", "k5": "5"}
	cases := map[string][2]mapSource{
		"folder to file":  {{"a/report.txt": one}, {"a": one}},
		"file to folder":  {{"a": one}, {"a/a": one}},
		"deeper":          {{"a": one}, {"a/b/c/d": one}},
		"several at once": {{"a/1": one, "b/2": two, "c": three}, {"a": one, "b": two, "c/3": three}},
		"places swapped":  {{"a/x": one, "b": two}, {"a": two, "b/x": one}},
	}
	for name, c := range cases {
		for _, days := range []int{0, 30} {
			t.Run(fmt.Sprintf("%s, recycle %d", name, days), func(t *testing.T) {
				st := DefaultSettings(ModeMirror)
				st.RecycleDays = days
				e := newEnv(t, st, memory.Options{})
				for i := range c {
					s := rest.clone()
					for k, v := range c[i] {
						s[k] = v
					}
					r := e.runMap(s)
					if r.Status != StatusOK {
						t.Errorf("run %d: %s %+v", i+1, r.Status, r.Errors)
					}
					if i == 1 && (int(r.Counts.Moved) != len(c[1]) || r.Counts.Copied != 0) {
						t.Errorf("counts: %+v", r.Counts)
					}
					wantFiles(t, "target", e.files(), s)
					if r := e.runMap(s); int(r.Counts.Unchanged) != len(s) || r.Counts.Copied != 0 {
						t.Errorf("after run %d: %+v", i+1, r.Counts)
					}
				}
				if l := e.scratch(); len(l) != 0 {
					t.Errorf("left in the scratch folder: %v", l)
				}
			})
		}
	}
}

// A move that fails must not cost the copy the target has.
func TestFailedMoveKeepsTheOldCopy(t *testing.T) {
	c := randomText(3000)
	rest := mapSource{"keep.txt": "k", "k2": "2", "k3": "3", "k4": "4"}
	deny := func(op faulty.Op, prefix string) faulty.Rule {
		return faulty.Rule{Op: op, Match: func(n string) bool { return strings.HasPrefix(n, prefix) }}
	}
	for name, x := range map[string]struct {
		from, to, at string
		rules        []faulty.Rule
	}{
		"rename and copy fail": {"old.txt", "new.txt", "old.txt", []faulty.Rule{deny(faulty.OpRename, "old.txt"), deny(faulty.OpPut, "new.txt")}},
		"dates cannot be set":  {"old.txt", "new.txt", "new.txt", []faulty.Rule{deny(faulty.OpSetModTime, "new.txt")}},
		"folder stays":         {"a/f", "a", "a/f", []faulty.Rule{deny(faulty.OpRemoveDir, "a"), deny(faulty.OpPut, "a")}},
	} {
		for _, days := range []int{0, 30} {
			t.Run(fmt.Sprintf("%s, recycle %d", name, days), func(t *testing.T) {
				st := DefaultSettings(ModeMirror)
				st.RecycleDays = days
				e := newEnv(t, st, memory.Options{})
				s := rest.clone()
				s[x.from] = c
				e.runMap(s)
				f := faulty.NewTree(e.mem)
				for _, r := range x.rules {
					f.Add(r)
				}
				e.onTree(f)
				delete(s, x.from)
				s[x.to] = c
				r := e.runMap(s)
				if r.Status != StatusErrors {
					t.Errorf("the failed run: %s %+v", r.Status, r.Counts)
				}
				if e.files()[x.at] != c {
					t.Errorf("the copy is not at %s", x.at)
				}
				if _, ok := e.hashList()[x.at]; !ok {
					t.Errorf("%s left the hash list", x.at)
				}
				f.Reset()
				if r := e.runMap(s); r.Status != StatusOK {
					t.Errorf("the next run: %s %+v", r.Status, r.Errors)
				}
				wantFiles(t, "target", e.files(), s)
				if l := e.scratch(); len(l) != 0 {
					t.Errorf("left in the scratch folder: %v", l)
				}
			})
		}
	}
}

// What an interrupted run left in the scratch folder goes with the next.
func TestScratchIsCleaned(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	for _, n := range []string{"probe-1", "move-x-1", "case-y"} {
		if err := e.mem.Put(e.ctx, ScratchDir+"/"+n, strings.NewReader("x"), 1); err != nil {
			t.Fatal(err)
		}
	}
	e.runMap(mapSource{"a": "a"})
	if l := e.scratch(); len(l) != 0 {
		t.Errorf("left in the scratch folder: %v", l)
	}
}

// The date put into the name of a kept version must not make it too long.
func TestKeptVersionOfLongName(t *testing.T) {
	st := DefaultSettings(ModeSync)
	st.Overwrite = OverwriteKeepBoth
	ctx := context.Background()
	dir := t.TempDir()
	tree, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	tg, err := Create(ctx, tree, st, CreateOptions{Label: "test"})
	if err != nil {
		t.Fatal(err)
	}
	long := strings.Repeat("n", 251) + ".txt"
	for _, c := range []string{"first", "the second"} {
		r, err := tg.Run(ctx, mapSource{long: c}, &backup.Options{CacheDir: t.TempDir()}, RunOptions{Source: "test"})
		if err != nil || r.Status != StatusOK {
			t.Fatalf("Run = %+v, %v", r, err)
		}
	}
	kept := 0
	list, _ := os.ReadDir(dir)
	for _, f := range list {
		if strings.HasSuffix(f.Name(), ").txt") {
			kept++
		}
	}
	if kept != 1 {
		t.Errorf("%d kept versions", kept)
	}
}

// The Turkish i letters are not the same name, whether the target ignores
// case or not.
func TestTurkishNames(t *testing.T) {
	s := mapSource{"s\u0131n\u0131f.txt": "one", "sinif.txt": "two", "\u0130.txt": "three"}
	for _, folded := range []bool{false, true} {
		e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{CaseInsensitive: folded})
		if r := e.runMap(s); r.Status != StatusOK {
			t.Errorf("folded %v: %s %+v", folded, r.Status, r.Errors)
		}
		wantFiles(t, "target", e.files(), s)
	}
}

// Dates a disk can keep but a backup cannot write down.
func TestStrangeDates(t *testing.T) {
	ctx := context.Background()
	src, dst := t.TempDir(), t.TempDir()
	for name, at := range map[string]time.Time{
		"zero":   time.Unix(0, 0),
		"old":    time.Date(1650, 1, 1, 0, 0, 0, 0, time.UTC),
		"future": time.Date(2250, 1, 1, 0, 0, 0, 0, time.UTC),
		"far":    time.Date(12000, 1, 1, 0, 0, 0, 0, time.UTC),
	} {
		p := filepath.Join(src, name)
		if err := os.WriteFile(p, []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, at, at); err != nil {
			t.Logf("this disk cannot keep the date of %s: %v", name, err)
		}
	}
	from, err := localdir.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer from.Close()
	tree, err := local.Open(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	st := DefaultSettings(ModeMirror)
	st.Recovery = 10
	tg, err := Create(ctx, tree, st, CreateOptions{Label: "test"})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		r, err := tg.Run(ctx, from, &backup.Options{CacheDir: t.TempDir()}, RunOptions{Source: "test"})
		if err != nil || r.Status != StatusOK || (i > 0) != (r.Counts.Unchanged == 4) {
			t.Fatalf("run %d: %v, %+v", i+1, err, r)
		}
	}
}
