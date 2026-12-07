package arozfs

import (
	"errors"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCleanArchiveName(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"plain file", "a.txt", "a.txt"},
		{"nested", "docs/sub/a.txt", "docs/sub/a.txt"},
		{"folder", "docs/", "docs"},
		{"backslashes", `docs\a.txt`, "docs/a.txt"},
		{"leading slash", "/a.txt", "a.txt"},
		{"leading backslashes", `\\host\share\a.txt`, "host/share/a.txt"},
		{"dot elements", "./docs/./a.txt", "docs/a.txt"},
		{"double slash", "docs//a.txt", "docs/a.txt"},
		{"dots in a name", "docs/a..b/...x", "docs/a..b/...x"},
		{"hidden file", ".config/.env", ".config/.env"},
		{"parent", "..", ""},
		{"parent first", "../a.txt", ""},
		{"parent inside", "docs/../../a.txt", ""},
		{"parent that stays inside", "docs/../a.txt", ""},
		{"parent with backslashes", `docs\..\..\a.txt`, ""},
		{"parent last", "docs/..", ""},
		{"parent with trailing space", "docs/.. /a.txt", ""},
		{"only dots", "docs/.../a.txt", ""},
		{"NUL byte", "a\x00b", ""},
		{"empty", "", ""},
		{"root", "./", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := CleanArchiveName(c.in); got != c.want {
				t.Errorf("CleanArchiveName(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

func TestArchiveEntryPath(t *testing.T) {
	dest := filepath.Join("some", "out")
	cases := []struct {
		name   string
		in     string
		want   string // below dest, slash separated
		wantOK bool
	}{
		{"file", "docs/a.txt", "docs/a.txt", true},
		{"absolute stays inside", "/a.txt", "a.txt", true},
		{"parent", "../a.txt", "", false},
		{"parent with a sibling's name", "../out-sibling/a.txt", "", false},
		{"destination itself", ".", "", false},
		{"empty", "", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, ok := ArchiveEntryPath(dest, c.in)
			if ok != c.wantOK {
				t.Fatalf("ok = %v, want %v (%q)", ok, c.wantOK, got)
			}
			want := ""
			if c.wantOK {
				want = filepath.Join(dest, filepath.FromSlash(c.want))
			}
			if got != want {
				t.Errorf("ArchiveEntryPath(%q) = %q, want %q", c.in, got, want)
			}
		})
	}
}

// Whatever the host makes of a name, the result never leaves the destination.
func TestArchiveEntryPathStaysBelowDest(t *testing.T) {
	dest := t.TempDir()
	names := []string{"C:/x", `C:\x`, "C:x", "NUL", "con.txt", "a:b", "~/x", "%2e%2e/x", "x/\u2025/y"} // arozos-lint-ignore: hostile entry names, never used as host paths
	if runtime.GOOS == "windows" {
		names = append(names, `\\?\C:\x`, "COM1") // arozos-lint-ignore: hostile entry names, never used as host paths
	}
	for _, name := range names {
		target, ok := ArchiveEntryPath(dest, name)
		if ok && !strings.HasPrefix(target, dest+string(filepath.Separator)) {
			t.Errorf("ArchiveEntryPath(%q) = %q, outside %q", name, target, dest)
		}
	}
}

func TestArchiveNames(t *testing.T) {
	cases := []struct {
		name    string
		entries []string // taken in order, a folder ends with "/"
		clash   string   // path the last entry clashes on, "" when it fits
	}{
		{"different files", []string{"a", "b", "docs/a"}, ""},
		{"folder shared", []string{"docs/", "docs/a", "docs/", "docs/b"}, ""},
		{"file twice", []string{"a", "a"}, "a"},
		{"nested file twice", []string{"docs/sub/a", "docs/sub/a"}, "docs/sub/a"},
		{"file over a folder", []string{"docs/a", "docs"}, "docs"},
		{"folder over a file", []string{"docs", "docs/"}, "docs"},
		{"file below a file", []string{"docs", "docs/a"}, "docs"},
		{"case differs", []string{"a", "A"}, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			names := ArchiveNames{}
			var err error
			for i, entry := range c.entries {
				if strings.HasSuffix(entry, "/") {
					err = names.AddFolder(entry)
				} else {
					err = names.AddFile(entry)
				}
				if err != nil && i < len(c.entries)-1 {
					t.Fatalf("entry %d (%s) refused early: %v", i, entry, err)
				}
			}
			if c.clash == "" {
				if err != nil {
					t.Errorf("refused: %v", err)
				}
				return
			}
			if !errors.Is(err, ErrDuplicateArchiveEntry) || !strings.HasSuffix(err.Error(), ": "+c.clash) {
				t.Errorf("error = %v, want a clash on %s", err, c.clash)
			}
		})
	}
}
