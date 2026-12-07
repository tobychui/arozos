package rarfile

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/filesystem/rarfile/rartest"
)

// writeArchive stores the bytes as name in a temporary folder and returns the
// full path.
func writeArchive(t *testing.T, name string, content []byte) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(file, content, 0644); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	return file
}

// readAll walks the archive and returns the content of every file in it.
func readAll(t *testing.T, file string) (map[string]string, error) {
	t.Helper()
	got := map[string]string{}
	err := Walk(file, func(e Entry, content io.Reader) error {
		if e.IsDir {
			return nil
		}
		data, err := io.ReadAll(content)
		got[e.Name] = string(data)
		return err
	})
	return got, err
}

func TestListAndWalk(t *testing.T) {
	file := writeArchive(t, "in.rar", rartest.Build(
		rartest.File{Name: "a.txt", Data: []byte("alpha")},
		rartest.File{Name: "docs", Dir: true},
		rartest.File{Name: "docs/日本語.txt", Data: []byte("nihongo")},
		rartest.File{Name: "link", Symlink: "a.txt"},
	))

	entries, err := List(file)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name)
	}
	if want := []string{"a.txt", "docs", "docs/日本語.txt"}; !reflect.DeepEqual(names, want) {
		t.Errorf("List = %v, want %v (links are left out)", names, want)
	}
	if entries[0].Size != 5 || entries[0].IsDir || !entries[1].IsDir {
		t.Errorf("unexpected entry details: %+v", entries)
	}

	got, err := readAll(t, file)
	if err != nil {
		t.Fatalf("Walk: %v", err)
	}
	want := map[string]string{"a.txt": "alpha", "docs/日本語.txt": "nihongo"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("contents = %v, want %v", got, want)
	}
}

func TestWalkStops(t *testing.T) {
	file := writeArchive(t, "in.rar", rartest.Build(
		rartest.File{Name: "a.txt", Data: []byte("alpha")},
		rartest.File{Name: "b.txt", Data: []byte("bravo")},
	))
	boom := errors.New("boom")
	cases := []struct {
		name   string
		result error
		want   error
	}{
		{"SkipAll is not an error", fs.SkipAll, nil},
		{"other errors are returned", boom, boom},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			calls := 0
			err := Walk(file, func(Entry, io.Reader) error {
				calls++
				return c.result
			})
			if !errors.Is(err, c.want) {
				t.Errorf("error = %v, want %v", err, c.want)
			}
			if calls != 1 {
				t.Errorf("fn ran %d times, want 1", calls)
			}
		})
	}
}

// Entries that would be written outside the destination never reach callers.
func TestUnsafeEntriesAreDropped(t *testing.T) {
	file := writeArchive(t, "evil.rar", rartest.Build(
		rartest.File{Name: "../escape.txt", Data: []byte("x")},
		rartest.File{Name: "docs/../../escape.txt", Data: []byte("x")},
		rartest.File{Name: "ok.txt", Data: []byte("fine")},
	))
	got, err := readAll(t, file)
	if err != nil {
		t.Fatalf("Walk: %v", err)
	}
	if want := map[string]string{"ok.txt": "fine"}; !reflect.DeepEqual(got, want) {
		t.Errorf("contents = %v, want %v", got, want)
	}
}

func TestErrors(t *testing.T) {
	encrypted := rartest.Build(rartest.File{Name: "a.txt", Data: []byte("alpha"), Encrypted: true})
	damaged := rartest.Build(rartest.File{Name: "a.txt", Data: []byte("alpha-damaged-here")})
	damaged[len(damaged)-12] ^= 0xFF // inside the stored data

	cases := []struct {
		name    string
		content []byte
		listErr error // nil: List works
		walkErr error // nil: any error
	}{
		{"not a rar file", []byte("PK\x03\x04 this is something else entirely"), ErrNotRar, ErrNotRar},
		{"encrypted headers", rartest.EncryptedHeaders(), ErrEncrypted, ErrEncrypted},
		{"encrypted file", encrypted, nil, ErrEncrypted},
		{"damaged data", damaged, nil, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			file := writeArchive(t, "in.rar", c.content)
			_, err := List(file)
			if !errors.Is(err, c.listErr) {
				t.Errorf("List error = %v, want %v", err, c.listErr)
			}
			_, err = readAll(t, file)
			if err == nil {
				t.Fatalf("reading the content worked, want an error")
			}
			if c.walkErr != nil && !errors.Is(err, c.walkErr) {
				t.Errorf("Walk error = %v, want %v", err, c.walkErr)
			}
		})
	}
}

func TestMissingFileDoesNotShowHostPath(t *testing.T) {
	dir := t.TempDir()
	_, err := List(filepath.Join(dir, "gone.rar"))
	if err == nil {
		t.Fatalf("List of a missing file worked")
	}
	if strings.Contains(err.Error(), dir) {
		t.Errorf("error shows the host path: %v", err)
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("error = %v, want not exist", err)
	}
}

func TestMultiPart(t *testing.T) {
	content := strings.Repeat("0123456789", 100)
	first, second := rartest.BuildSplit(rartest.File{Name: "big.txt", Data: []byte(content)}, 300)
	dir := t.TempDir()
	part1 := filepath.Join(dir, "set.part1.rar")
	part2 := filepath.Join(dir, "set.part2.rar")
	for file, data := range map[string][]byte{part1: first, part2: second} {
		if err := os.WriteFile(file, data, 0644); err != nil {
			t.Fatalf("write part: %v", err)
		}
	}

	got, err := readAll(t, part1)
	if err != nil {
		t.Fatalf("reading from the first part: %v", err)
	}
	if got["big.txt"] != content {
		t.Errorf("got %d bytes, want %d", len(got["big.txt"]), len(content))
	}

	if _, err := List(part2); !errors.Is(err, ErrNotFirstVolume) {
		t.Errorf("opening the second part: %v, want %v", err, ErrNotFirstVolume)
	}

	if err := os.Remove(part2); err != nil {
		t.Fatalf("remove: %v", err)
	}
	_, err = readAll(t, part1)
	if err == nil || !strings.Contains(err.Error(), "set.part2.rar") || strings.Contains(err.Error(), dir) {
		t.Errorf("missing part: %v, want an error naming set.part2.rar only", err)
	}
}

func TestIs(t *testing.T) {
	archive := rartest.Build(rartest.File{Name: "a.txt", Data: []byte("alpha")})
	cases := []struct {
		name    string
		content []byte
		want    bool
	}{
		{"a.rar", archive, true},
		{"a.RAR", []byte("not really"), true},
		{"comic.cbr", archive, true},
		{"a.zip", []byte("PK\x03\x04rest"), false},
		{"short.bin", []byte("Ra"), false},
	}
	for _, c := range cases {
		if got := Is(writeArchive(t, c.name, c.content)); got != c.want {
			t.Errorf("Is(%s) = %v, want %v", c.name, got, c.want)
		}
	}
}
