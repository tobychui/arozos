package mirror

import (
	"context"
	"sort"
	"sync"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/source"
)

func TestOnlySetWalk(t *testing.T) {
	o := newOnlySet([]string{"Photos/2026/a.jpg", "Docs", `Work\Report`})
	for _, c := range []struct {
		dir  string
		want bool
	}{
		{"Photos", true},
		{"Photos/2026", true},
		{"photos/2026", true}, // folded: walking too much is harmless
		{"Photos/2025", false},
		{"Photos/2026/a.jpg", true},
		{"Docs", true},
		{"Docs/deep/er", true},
		{"Doc", false},
		{"Docs2", false},
		{"Work", true},
		{"Work/Report/x", true},
		{"Music", false},
	} {
		if got := o.walk(c.dir); got != c.want {
			t.Errorf("walk(%q) = %v, want %v", c.dir, got, c.want)
		}
	}
	if newOnlySet([]string{"a", "/"}) != nil || newOnlySet([]string{"."}) != nil {
		t.Error("a change of the whole source did not walk everything")
	}
	var none *onlySet
	if !none.walk("anything") {
		t.Error("a full run skipped a folder")
	}
}

// countingSource records the folders a run reads.
type countingSource struct {
	source.Source
	mu   sync.Mutex
	dirs []string
}

func (c *countingSource) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	c.mu.Lock()
	c.dirs = append(c.dirs, dir)
	c.mu.Unlock()
	return c.Source.ReadDir(ctx, dir)
}

func (e *env) runOnly(only ...string) (*Result, []string) {
	e.t.Helper()
	e.now = e.now.Add(60e9)
	cs := &countingSource{Source: e.src}
	res, err := e.target.Run(e.ctx, cs, e.opts, RunOptions{Source: "test source", Only: only})
	if err != nil {
		e.t.Fatalf("Run: %v (%+v)", err, res)
	}
	sort.Strings(cs.dirs)
	return res, cs.dirs
}

func TestPartialRun(t *testing.T) {
	for _, folded := range []bool{false, true} {
		t.Run(map[bool]string{false: "exact", true: "folded"}[folded], func(t *testing.T) {
			testPartialRun(t, memory.Options{CaseInsensitive: folded})
		})
	}
}

func testPartialRun(t *testing.T, mo memory.Options) {
	e := newEnv(t, DefaultSettings(ModeMirror), mo)
	e.write("top.txt", "top")
	e.write("B-side.txt", "sorts between b and b/ in plain string order")
	e.write("A.txt", "before a/ when folded")
	e.write("a/x.txt", "x")
	e.write("b/c/y.txt", "y")
	e.write("b/c/deep/z.txt", "z")
	e.write("b/keep.txt", "keep")
	e.write("d/w.txt", "w")
	e.write("d/sub/v.txt", "v")
	e.mustRun(StatusOK)
	before := e.hashList()

	e.write("a/x.txt", "x two")
	e.write("b/c/deep/z.txt", "z two")
	e.write("d/w.txt", "w two") // not named: missed until a full run
	e.write("top.txt", "top two")
	e.write("new/n.txt", "n")
	res, dirs := e.runOnly("a/x.txt", "b/c")
	if !res.Partial || res.Status != StatusOK {
		t.Fatalf("partial run: %+v", res)
	}
	// The root and the folders on the way are read; d and its subfolder
	// are not, but new/ is new on the target and so read whole.
	if got, want := dirs, []string{"", "a", "b", "b/c", "b/c/deep", "new"}; !equalStrings(got, want) {
		t.Errorf("folders read: %v, want %v", got, want)
	}
	files := e.files()
	for p, want := range map[string]string{"a/x.txt": "x two", "b/c/deep/z.txt": "z two", "top.txt": "top two", "new/n.txt": "n", "d/w.txt": "w"} {
		if files[p] != want {
			t.Errorf("%s holds %q, want %q", p, files[p], want)
		}
	}
	// The hash list still holds every file; the skipped ones as they were.
	after := e.hashList()
	if len(after) != len(before)+1 {
		t.Errorf("hash list has %d entries, want %d", len(after), len(before)+1)
	}
	for _, p := range []string{"d/w.txt", "d/sub/v.txt", "b/keep.txt"} {
		if after[p].Hash != before[p].Hash || after[p].Hash == "" {
			t.Errorf("%s: entry %+v, was %+v", p, after[p], before[p])
		}
	}
	if res.Counts.Unchanged < 2 {
		t.Errorf("skipped files not counted as unchanged: %+v", res.Counts)
	}

	// A full run catches what the partial one missed.
	full := e.mustRun(StatusOK)
	if full.Partial || full.Counts.Replaced != 1 || e.files()["d/w.txt"] != "w two" {
		t.Errorf("full run after partial: %+v", full.Counts)
	}

	// A removed folder named in Only goes, after a guard-free count.
	e.remove("b/c/y.txt")
	e.remove("b/c/deep/z.txt")
	res, _ = e.runOnly("b/c")
	if res.Counts.Removed != 2 {
		t.Errorf("removal through a partial run: %+v", res.Counts)
	}
	if _, ok := e.files()["b/c/y.txt"]; ok {
		t.Error("a removed folder stayed")
	}
}

// The guard still sees every file of the backup in a partial run, so a
// few changes in a big tree do not look like mass deletion.
func TestPartialRunGuardCountsAll(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	for i := 0; i < 20; i++ {
		e.write("keep/f"+string(rune('a'+i))+".txt", "k")
	}
	e.write("small/one.txt", "1")
	e.write("small/two.txt", "2")
	e.mustRun(StatusOK)
	e.remove("small/one.txt")
	e.remove("small/two.txt")
	res, _ := e.runOnly("small")
	if res.Guard.Tripped() || res.Counts.Removed != 2 {
		t.Errorf("2 of 22 removed: guard %+v counts %+v", res.Guard, res.Counts)
	}
}

func TestPartialRunFallsBack(t *testing.T) {
	// Without a hash list the run reads everything.
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a/x.txt", "x")
	e.write("b/y.txt", "y")
	res, dirs := e.runOnly("a")
	if res.Partial || len(dirs) != 3 {
		t.Errorf("first run: partial %v, folders %v", res.Partial, dirs)
	}
	// Nor with the whole source named.
	e.write("b/y.txt", "y two")
	res, _ = e.runOnly("")
	if res.Partial || e.files()["b/y.txt"] != "y two" {
		t.Errorf("run of the whole source: partial %v", res.Partial)
	}
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
