package agi

/*
	Archive entries that try to leave the destination folder

	Every case extracts a hostile archive into test:/a/b/out and checks that
	nothing else on the drive was created, changed or linked into it.
*/

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf16"

	"imuslab.com/arozos/mod/filesystem/rarfile/rartest"
)

// hostileEntry is one entry of a hostile archive. A name ending in "/" is a
// folder; symlink and hardlink hold the target of a link.
type hostileEntry struct {
	name     string
	symlink  string
	hardlink string
}

func (e hostileEntry) content() string { return "content of " + e.name }

// climbingEntries try to leave test:/a/b/out for test:/a/b (a "..", also with
// backslashes) and for out-sibling, whose path starts like the destination's.
var climbingEntries = []hostileEntry{
	{name: "good.txt"},
	{name: "docs/ok.txt"},
	{name: "../escaped1.txt"},
	{name: "docs/../../escaped2.txt"},
	{name: "../out-sibling/escaped3.txt"},
	{name: "docs/../../out-sibling/escaped4.txt"},
	{name: `..\escaped5.txt`},
	{name: `docs\..\..\escaped6.txt`},
	{name: "docs/.. /.. /escaped7.txt"},
}

var symlinkEntries = []hostileEntry{
	{name: "up", symlink: "../.."},
	{name: "up/through-link.txt"},
	{name: "stolen.txt", symlink: "../secret.txt"},
	{name: "good.txt"},
}

var hardlinkEntries = []hostileEntry{
	{name: "good.txt"},
	{name: "stolen.txt", hardlink: "../secret.txt"},
	{name: "docs/stolen2.txt", hardlink: "docs/../../secret.txt"},
}

func writeHostileZip(t *testing.T, file string, entries []hostileEntry) {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, e := range entries {
		header := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		content := e.content()
		if e.symlink != "" {
			header.SetMode(os.ModeSymlink | 0777)
			content = e.symlink
		}
		out, err := w.CreateHeader(header)
		if err != nil {
			t.Fatalf("zip entry %s: %v", e.name, err)
		}
		if !strings.HasSuffix(e.name, "/") {
			io.WriteString(out, content)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	writeArchiveFile(t, file, buf.Bytes())
}

func writeHostileTar(t *testing.T, file string, entries []hostileEntry) {
	t.Helper()
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	for _, e := range entries {
		header := &tar.Header{Name: e.name, Mode: 0644, Typeflag: tar.TypeReg, Size: int64(len(e.content()))}
		switch {
		case e.symlink != "":
			header.Typeflag, header.Linkname, header.Size = tar.TypeSymlink, e.symlink, 0
		case e.hardlink != "":
			header.Typeflag, header.Linkname, header.Size = tar.TypeLink, e.hardlink, 0
		case strings.HasSuffix(e.name, "/"):
			header.Typeflag, header.Mode, header.Size = tar.TypeDir, 0755, 0
		}
		if err := w.WriteHeader(header); err != nil {
			t.Fatalf("tar entry %s: %v", e.name, err)
		}
		if header.Size > 0 {
			io.WriteString(w, e.content())
		}
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	data := buf.Bytes()
	if strings.HasSuffix(file, ".gz") {
		var packed bytes.Buffer
		gz := gzip.NewWriter(&packed)
		gz.Write(data)
		gz.Close()
		data = packed.Bytes()
	}
	writeArchiveFile(t, file, data)
}

// writeHostile7z writes a 7z archive that stores its files uncompressed, one
// after the other in a single folder. Links and folders are not supported.
func writeHostile7z(t *testing.T, file string, entries []hostileEntry) {
	t.Helper()
	// number is the 9 byte form of the 7z variable length integer
	number := func(w *bytes.Buffer, v int) {
		w.WriteByte(0xFF)
		binary.Write(w, binary.LittleEndian, uint64(v))
	}
	var data, sizes, names bytes.Buffer
	for i, e := range entries {
		data.WriteString(e.content())
		if i < len(entries)-1 { // the last size follows from the total
			number(&sizes, len(e.content()))
		}
		binary.Write(&names, binary.LittleEndian, append(utf16.Encode([]rune(e.name)), 0))
	}

	var header bytes.Buffer
	header.Write([]byte{0x01, 0x04, 0x06}) // header, streams, pack info
	number(&header, 0)
	number(&header, 1)
	header.WriteByte(0x09) // packed size
	number(&header, data.Len())
	header.Write([]byte{0x00, 0x07, 0x0B}) // end, unpack info, folders
	number(&header, 1)
	header.Write([]byte{0x00, 0x01, 0x01, 0x00}) // inline, one coder: copy
	header.WriteByte(0x0C)                       // unpacked size
	number(&header, data.Len())
	header.Write([]byte{0x00, 0x08, 0x0D}) // end, files in the folder
	number(&header, len(entries))
	if len(entries) > 1 {
		header.WriteByte(0x09) // their sizes
		header.Write(sizes.Bytes())
	}
	header.Write([]byte{0x00, 0x00, 0x05}) // end, end, files info
	number(&header, len(entries))
	header.WriteByte(0x11) // names
	number(&header, names.Len()+1)
	header.WriteByte(0x00)
	header.Write(names.Bytes())
	header.Write([]byte{0x00, 0x00}) // end, end

	var start bytes.Buffer
	binary.Write(&start, binary.LittleEndian, uint64(data.Len()))
	binary.Write(&start, binary.LittleEndian, uint64(header.Len()))
	binary.Write(&start, binary.LittleEndian, crc32.ChecksumIEEE(header.Bytes()))

	var out bytes.Buffer
	out.Write([]byte{'7', 'z', 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x04})
	binary.Write(&out, binary.LittleEndian, crc32.ChecksumIEEE(start.Bytes()))
	out.Write(start.Bytes())
	out.Write(data.Bytes())
	out.Write(header.Bytes())
	writeArchiveFile(t, file, out.Bytes())
}

func writeHostileRar(t *testing.T, file string, entries []hostileEntry) {
	t.Helper()
	var files []rartest.File
	for _, e := range entries {
		files = append(files, rartest.File{Name: e.name, Data: []byte(e.content())})
	}
	writeTestRar(t, file, files...)
}

func writeArchiveFile(t *testing.T, file string, data []byte) {
	t.Helper()
	if err := os.WriteFile(file, data, 0644); err != nil {
		t.Fatalf("write %s: %v", file, err)
	}
}

// treeOf maps every path below dir to its content, "<dir>" or "<link>".
func treeOf(t *testing.T, dir string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || p == dir {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			tree[rel] = "<link>"
		case info.IsDir():
			tree[rel] = "<dir>"
		default:
			data, err := os.ReadFile(p)
			if err != nil {
				t.Fatalf("read %s: %v", p, err)
			}
			tree[rel] = string(data)
		}
		return nil
	})
	return tree
}

// newEscapeTestDrive lays out the drive of an escape case.
func newEscapeTestDrive(t *testing.T, dir string) {
	t.Helper()
	for _, folder := range []string{"a/b/out", "a/b/out-sibling"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(folder)), 0755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
	}
	writeArchiveFile(t, filepath.Join(dir, "a", "b", "secret.txt"), []byte("secret"))
}

// assertContained fails when anything outside a/b/out differs from before, or
// when the destination holds a link or the secret.
func assertContained(t *testing.T, before, after map[string]string) {
	t.Helper()
	const inside = "a/b/out/"
	for name, content := range after {
		if strings.HasPrefix(name, inside) {
			if content == "<link>" || content == "secret" {
				t.Errorf("%s: %q reached the destination", name, content)
			}
			continue
		}
		if before[name] != content {
			t.Errorf("written outside the destination: %s = %q", name, content)
		}
	}
	for name := range before {
		if _, ok := after[name]; !ok {
			t.Errorf("removed outside the destination: %s", name)
		}
	}
}

func TestZiplibExtractStaysInDestination(t *testing.T) {
	zipOps := []string{
		`ziplib.extractZipFile("test:/evil.zip", "test:/a/b/out")`,
		`ziplib.extractAnyFile("test:/evil.zip", "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.zip", ["docs/"], "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.zip", [""], "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.zip", ["docs/../../escaped2.txt", "docs/.."], "test:/a/b/out")`,
	}
	tarOps := []string{
		`ziplib.extractTarFile("test:/evil.tar", "test:/a/b/out")`,
		`ziplib.extractAnyFile("test:/evil.tar", "test:/a/b/out")`,
	}
	tgzOps := []string{
		`ziplib.extractTarGzFile("test:/evil.tar.gz", "test:/a/b/out")`,
		`ziplib.extractAnyFile("test:/evil.tar.gz", "test:/a/b/out")`,
	}
	sevenOps := []string{
		`ziplib.extractAnyFile("test:/evil.7z", "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.7z", ["docs/"], "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.7z", [""], "test:/a/b/out")`,
		`ziplib.extract7zFile("test:/evil.7z", "test:/a/b/out")`,
		`ziplib.extractPartial7z("test:/evil.7z", ["docs/"], "test:/a/b/out")`,
		`ziplib.extractPartial7z("test:/evil.7z", [""], "test:/a/b/out")`,
	}
	rarOps := []string{
		`ziplib.extractAnyFile("test:/evil.rar", "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.rar", ["docs/"], "test:/a/b/out")`,
		`ziplib.extractPartialZip("test:/evil.rar", [""], "test:/a/b/out")`,
	}

	groups := []struct {
		name    string
		file    string
		write   func(*testing.T, string, []hostileEntry)
		entries []hostileEntry
		ops     []string
	}{
		{"zip dot dot", "evil.zip", writeHostileZip, climbingEntries, zipOps},
		{"zip folder entry", "evil.zip", writeHostileZip, []hostileEntry{{name: "../out-sibling/made/"}, {name: "docs/../../made/"}}, zipOps},
		{"zip symlink", "evil.zip", writeHostileZip, symlinkEntries, zipOps},
		{"tar dot dot", "evil.tar", writeHostileTar, climbingEntries, tarOps},
		{"tar folder entry", "evil.tar", writeHostileTar, []hostileEntry{{name: "../out-sibling/made/"}, {name: "docs/../../made/"}}, tarOps},
		{"tar symlink", "evil.tar", writeHostileTar, symlinkEntries, tarOps},
		{"tar hard link", "evil.tar", writeHostileTar, hardlinkEntries, tarOps},
		{"tar.gz dot dot", "evil.tar.gz", writeHostileTar, climbingEntries, tgzOps},
		{"tar.gz symlink", "evil.tar.gz", writeHostileTar, symlinkEntries, tgzOps},
		{"tar.gz hard link", "evil.tar.gz", writeHostileTar, hardlinkEntries, tgzOps},
		{"7z dot dot", "evil.7z", writeHostile7z, climbingEntries, sevenOps},
		{"rar dot dot", "evil.rar", writeHostileRar, climbingEntries, rarOps},
	}
	for _, group := range groups {
		for _, op := range group.ops {
			t.Run(group.name+" "+op, func(t *testing.T) {
				vm, dir, _ := newArchiveTestVM(t)
				newEscapeTestDrive(t, dir)
				group.write(t, filepath.Join(dir, group.file), group.entries)
				before := treeOf(t, dir)
				// A refused archive may throw, so only the drive is judged
				if _, err := vm.Run(op); err != nil {
					t.Logf("script error: %v", err)
				}
				assertContained(t, before, treeOf(t, dir))
			})
		}
	}
}

// The safe entries of a hostile archive are still extracted.
func TestZiplibExtractKeepsSafeEntries(t *testing.T) {
	cases := []struct {
		name  string
		file  string
		write func(*testing.T, string, []hostileEntry)
		op    string
		want  map[string]string // below the destination
	}{
		{"zip", "evil.zip", writeHostileZip, `ziplib.extractZipFile`,
			map[string]string{"good.txt": "content of good.txt", "docs/ok.txt": "content of docs/ok.txt"}},
		{"tar", "evil.tar", writeHostileTar, `ziplib.extractTarFile`,
			map[string]string{"good.txt": "content of good.txt", "docs/ok.txt": "content of docs/ok.txt"}},
		{"tar.gz", "evil.tar.gz", writeHostileTar, `ziplib.extractTarGzFile`,
			map[string]string{"good.txt": "content of good.txt", "docs/ok.txt": "content of docs/ok.txt"}},
		{"7z", "evil.7z", writeHostile7z, `ziplib.extractAnyFile`,
			map[string]string{"good.txt": "content of good.txt", "docs/ok.txt": "content of docs/ok.txt"}},
		{"rar", "evil.rar", writeHostileRar, `ziplib.extractAnyFile`,
			map[string]string{"good.txt": "content of good.txt", "docs/ok.txt": "content of docs/ok.txt"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir, _ := newArchiveTestVM(t)
			newEscapeTestDrive(t, dir)
			c.write(t, filepath.Join(dir, c.file), climbingEntries)
			runString(t, vm, c.op+`("test:/`+c.file+`", "test:/a/b/out")`)
			got := filesBelow(t, filepath.Join(dir, "a", "b", "out"))
			for name, content := range c.want {
				if got[name] != content {
					t.Errorf("%s = %q, want %q (got %v)", name, got[name], content, got)
				}
			}
		})
	}
}

// A hard link between two files of a tarball comes out as a copy.
func TestZiplibExtractTarHardLinkInside(t *testing.T) {
	vm, dir, _ := newArchiveTestVM(t)
	writeHostileTar(t, filepath.Join(dir, "in.tar"), []hostileEntry{
		{name: "docs/"},
		{name: "docs/a.txt"},
		{name: "copy.txt", hardlink: "docs/a.txt"},
		{name: "early.txt", hardlink: "late.txt"}, // its target is not there yet
		{name: "late.txt"},
	})
	runString(t, vm, `ziplib.extractTarFile("test:/in.tar", "test:/out")`)
	want := map[string]string{
		"docs/a.txt": "content of docs/a.txt",
		"copy.txt":   "content of docs/a.txt",
		"late.txt":   "content of late.txt",
	}
	if got := filesBelow(t, filepath.Join(dir, "out")); !reflect.DeepEqual(got, want) {
		t.Errorf("extracted %v, want %v", got, want)
	}
}

// Extracting a whole archive never replaces a file that is already there.
func TestZiplibExtractKeepsExistingFiles(t *testing.T) {
	cases := []struct {
		file  string
		write func(*testing.T, string, []hostileEntry)
		op    string
	}{
		{"in.zip", writeHostileZip, "ziplib.extractZipFile"},
		{"in.tar", writeHostileTar, "ziplib.extractTarFile"},
		{"in.tar.gz", writeHostileTar, "ziplib.extractTarGzFile"},
		{"in.zip", writeHostileZip, "ziplib.extractAnyFile"},
	}
	for _, c := range cases {
		t.Run(c.op+" "+c.file, func(t *testing.T) {
			vm, dir, _ := newArchiveTestVM(t)
			c.write(t, filepath.Join(dir, c.file), []hostileEntry{{name: "a.txt"}})
			if err := os.MkdirAll(filepath.Join(dir, "out"), 0755); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			writeArchiveFile(t, filepath.Join(dir, "out", "a.txt"), []byte("mine"))
			_, err := vm.Run(c.op + `("test:/` + c.file + `", "test:/out")`)
			if err == nil || !strings.Contains(err.Error(), "file already exists") {
				t.Errorf("error = %v, want one about the existing file", err)
			}
			if got := filesBelow(t, filepath.Join(dir, "out"))["a.txt"]; got != "mine" {
				t.Errorf("a.txt = %q, want it untouched", got)
			}
		})
	}
}

// Previewing one entry copies it to tmp:/ and nowhere else.
func TestZiplibGetFileStaysInTmp(t *testing.T) {
	names := []string{"../escaped.txt", `..\escaped.txt`, "docs/../../escaped.txt", "..", "docs/..", `docs\..`}
	formats := []struct {
		file  string
		write func(*testing.T, string, []hostileEntry)
		call  string
	}{
		{"evil.zip", writeHostileZip, "ziplib.getFileFromZip"},
		{"evil.7z", writeHostile7z, "ziplib.getFileFromZip"},
		{"evil.7z", writeHostile7z, "ziplib.getFileFrom7z"},
		{"evil.rar", writeHostileRar, "ziplib.getFileFromZip"},
	}
	for _, format := range formats {
		for _, name := range names {
			t.Run(format.call+" "+format.file+" "+name, func(t *testing.T) {
				vm, dir, tmpDir := newArchiveTestVM(t)
				format.write(t, filepath.Join(dir, format.file), []hostileEntry{{name: name}})
				before := treeOf(t, dir)
				script := format.call + `("test:/` + format.file + `", "` + strings.ReplaceAll(name, `\`, `\\`) + `")`
				if _, err := vm.Run(script); err != nil {
					t.Logf("script error: %v", err)
				}
				for path := range treeOf(t, dir) {
					if _, ok := before[path]; !ok {
						t.Errorf("written to the user drive: %s", path)
					}
				}
				for path := range treeOf(t, tmpDir) {
					if strings.Contains(path, "/") {
						t.Errorf("unexpected path in tmp:/: %s", path)
					}
				}
			})
		}
	}
}
