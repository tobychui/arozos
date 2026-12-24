package mirror

import (
	"context"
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
