package repo

import (
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/backend/memory"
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
