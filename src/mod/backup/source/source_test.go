package source

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"strings"
	"testing"
)

// fakeSource is a fixed tree; dirs listed in fail cannot be read.
type fakeSource struct {
	dirs map[string][]Entry
	fail map[string]bool
}

func (f *fakeSource) ReadDir(ctx context.Context, dir string) ([]Entry, error) {
	if f.fail[dir] {
		return nil, fs.ErrPermission
	}
	entries, ok := f.dirs[dir]
	if !ok {
		return nil, ErrNotExist
	}
	out := make([]Entry, len(entries))
	copy(out, entries)
	return out, nil
}

func (f *fakeSource) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	return nil, ErrNotExist
}

func (f *fakeSource) Stat(ctx context.Context, p string) (Entry, error) { return Entry{}, ErrNotExist }
func (f *fakeSource) Close() error                                      { return nil }

func newFake() *fakeSource {
	d := func(p string) Entry { return Entry{Path: p, Kind: KindDir} }
	f := func(p string) Entry { return Entry{Path: p, Kind: KindFile} }
	return &fakeSource{dirs: map[string][]Entry{
		"":       {f("b.txt"), d("a"), d("locked"), f("a.txt")},
		"a":      {f("a/2"), d("a/sub"), f("a/1")},
		"a/sub":  {f("a/sub/x")},
		"locked": {f("locked/secret")},
	}, fail: map[string]bool{}}
}

func TestWalk(t *testing.T) {
	ctx := context.Background()
	tests := []struct {
		name     string
		fail     string
		skip     string
		want     string
		wantErrs string
	}{
		{"sorted depth first", "", "", "a,a/1,a/2,a/sub,a/sub/x,a.txt,b.txt,locked,locked/secret", ""},
		{"unreadable folder is reported and skipped", "locked", "", "a,a/1,a/2,a/sub,a/sub/x,a.txt,b.txt,locked", "locked"},
		{"SkipDir", "", "a", "a,a.txt,b.txt,locked,locked/secret", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			src := newFake()
			if tt.fail != "" {
				src.fail[tt.fail] = true
			}
			var seen, errs []string
			err := Walk(ctx, src, "", func(e Entry, err error) error {
				if err != nil {
					errs = append(errs, e.Path)
					return nil
				}
				seen = append(seen, e.Path)
				if e.Path == tt.skip {
					return SkipDir
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(seen, ","); got != tt.want {
				t.Errorf("visited %s, want %s", got, tt.want)
			}
			if got := strings.Join(errs, ","); got != tt.wantErrs {
				t.Errorf("errors for %s, want %s", got, tt.wantErrs)
			}
		})
	}
}

func TestWalkStops(t *testing.T) {
	ctx := context.Background()
	stop := errors.New("stop")
	n := 0
	err := Walk(ctx, newFake(), "", func(e Entry, err error) error {
		n++
		if n == 3 {
			return stop
		}
		return nil
	})
	if !errors.Is(err, stop) || n != 3 {
		t.Fatalf("Walk = %v after %d entries", err, n)
	}
	if err := Walk(ctx, newFake(), "missing", func(Entry, error) error { return nil }); !errors.Is(err, ErrNotExist) {
		t.Fatalf("Walk of a missing dir = %v", err)
	}
	if err := Walk(ctx, newFake(), "../x", func(Entry, error) error { return nil }); err == nil {
		t.Fatalf("Walk accepted a bad dir")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := Walk(canceled, newFake(), "", func(Entry, error) error { return nil }); !errors.Is(err, context.Canceled) {
		t.Fatalf("Walk on a canceled context = %v", err)
	}
}

func TestKindOf(t *testing.T) {
	tests := map[fs.FileMode]Kind{
		0o644:                  KindFile,
		fs.ModeDir | 0o755:     KindDir,
		fs.ModeSymlink | 0o777: KindSymlink,
		fs.ModeNamedPipe:       KindOther,
		fs.ModeDevice:          KindOther,
	}
	for mode, want := range tests {
		if got := KindOf(mode); got != want {
			t.Errorf("KindOf(%v) = %v, want %v", mode, got, want)
		}
	}
}
