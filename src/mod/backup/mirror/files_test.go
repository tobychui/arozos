package mirror

import (
	"errors"
	"sort"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/memory"
)

func TestFiles(t *testing.T) {
	e := newEnv(t, DefaultSettings(ModeMirror), memory.Options{})
	empty, err := Create(e.ctx, memory.New(memory.Options{}), DefaultSettings(ModeMirror), CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if found, err := empty.Files(e.ctx, func(Entry) error { t.Fatal("called"); return nil }); found || err != nil {
		t.Fatalf("no run yet: %v, %v", found, err)
	}

	e.write("a.txt", "one")
	e.write("dir/b.txt", "two two")
	e.mustRun(StatusOK)
	var got []string
	found, err := e.target.Files(e.ctx, func(f Entry) error {
		got = append(got, f.Path)
		if f.Hash == "" || f.Size == 0 {
			t.Errorf("%s has no hash or size", f.Path)
		}
		return nil
	})
	sort.Strings(got)
	if !found || err != nil || len(got) != 2 || got[0] != "a.txt" || got[1] != "dir/b.txt" {
		t.Fatalf("Files = %v, %v, %v", got, found, err)
	}

	stop := errors.New("stop")
	n := 0
	if _, err := e.target.Files(e.ctx, func(Entry) error { n++; return stop }); !errors.Is(err, stop) || n != 1 {
		t.Fatalf("stop: %v after %d", err, n)
	}
}
