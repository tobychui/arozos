package mirror

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend/memory"
	"imuslab.com/arozos/mod/backup/source"
)

// copyEnv is a second mirror whose source is the backup of e.
func copyEnv(t *testing.T, e *env) (*Target, *memory.Tree, func() *Result) {
	t.Helper()
	mem := memory.New(memory.Options{})
	tg, err := Create(e.ctx, mem, DefaultSettings(ModeMirror), CreateOptions{Label: "copy"})
	if err != nil {
		t.Fatal(err)
	}
	run := func() *Result {
		t.Helper()
		e.now = e.now.Add(time.Minute)
		res, err := tg.Run(e.ctx, e.target.Source(), e.opts, RunOptions{Source: "the first backup"})
		if err != nil || res.Status != StatusOK {
			t.Fatalf("copy run: %+v %v", res, err)
		}
		return res
	}
	return tg, mem, run
}

func filesOf(mem *memory.Tree) map[string]string {
	out := map[string]string{}
	for p, c := range mem.Files() {
		if !isMeta(p) {
			out[p] = c
		}
	}
	return out
}

func TestTargetSource(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "alpha")
	e.write("docs/b.txt", "bravo")
	e.write("docs/deep/c.txt", "charlie")
	e.mustRun(StatusOK)
	e.write("a.txt", "alpha two") // puts the old a.txt in the recycle area
	e.mustRun(StatusOK)
	if len(e.recycled()) == 0 {
		t.Fatal("the test needs something in the recycle area")
	}

	_, mem, run := copyEnv(t, e)
	run()
	wantFiles(t, "the copy", filesOf(mem), e.files())
	for p := range mem.Files() {
		if strings.HasPrefix(p, RecycleDir+"/") {
			t.Errorf("the copy took the recycle area of the original: %s", p)
		}
	}
	// The copy keeps the times, so its hash list agrees with the original's.
	orig := e.hashList()
	cp := &env{t: t, ctx: e.ctx, mem: mem}
	for p, en := range cp.hashList() {
		if o := orig[p]; o.Hash != en.Hash || !o.ModTime.Equal(en.ModTime) {
			t.Errorf("%s: copy %+v, original %+v", p, en, o)
		}
	}

	// Changes follow.
	e.remove("docs/b.txt")
	e.write("new.txt", "november")
	e.mustRun(StatusOK)
	if res := run(); res.Counts.Copied != 1 || res.Counts.Removed != 1 {
		t.Errorf("copy after changes: %+v", res.Counts)
	}
	wantFiles(t, "the copy after changes", filesOf(mem), e.files())

	// Each repairs the other: a file lost from the original comes back
	// from the copy, with no records and no source.
	if err := e.mem.Delete(e.ctx, "docs/deep/c.txt"); err != nil {
		t.Fatal(err)
	}
	res, err := e.target.Repair(e.ctx, e.opts, RepairOptions{Share: 1, From: mem})
	if err != nil || res.Fetched != 1 || res.LostCount != 0 {
		t.Fatalf("repair from the copy: %+v %v", res, err)
	}
	if got := e.files()["docs/deep/c.txt"]; got != "charlie" {
		t.Errorf("repaired file holds %q", got)
	}
}

func TestTargetSourceHidesMetadata(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	e.write("a.txt", "alpha")
	e.mustRun(StatusOK)
	s := e.target.Source()
	ctx := context.Background()
	ents, err := s.ReadDir(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(ents) != 1 || ents[0].Path != "a.txt" || ents[0].Kind != source.KindFile {
		t.Errorf("root of the source: %+v", ents)
	}
	for _, p := range []string{".arozbackup", ".arozbackup/manifest.json", HashListName} {
		if _, err := s.Stat(ctx, p); !errors.Is(err, source.ErrNotExist) {
			t.Errorf("Stat %s: %v", p, err)
		}
		if _, err := s.Open(ctx, p); !errors.Is(err, source.ErrNotExist) {
			t.Errorf("Open %s: %v", p, err)
		}
	}
	if _, err := s.ReadDir(ctx, ".arozbackup"); !errors.Is(err, source.ErrNotExist) {
		t.Errorf("ReadDir of the backup's folder: %v", err)
	}
	rc, err := s.Open(ctx, "a.txt")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(rc)
	rc.Close()
	if string(b) != "alpha" {
		t.Errorf("a.txt reads %q", b)
	}
}
