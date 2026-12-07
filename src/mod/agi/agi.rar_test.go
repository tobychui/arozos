package agi

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
	"imuslab.com/arozos/mod/filesystem/rarfile/rartest"
)

// newArchiveTestVM returns a VM with ziplib loaded for a user from
// newFsTestUser who also has a tmp:/ drive.
func newArchiveTestVM(t *testing.T) (*otto.Otto, string, string) {
	t.Helper()
	u, dir := newFsTestUser(t)
	tmpDir := t.TempDir()
	u.HomeDirectories.Storages = append(u.HomeDirectories.Storages, &filesystem.FileSystemHandler{
		Name:                  "tmp",
		UUID:                  "tmp",
		Path:                  tmpDir + "/",
		Hierarchy:             "public",
		InitiationTime:        time.Now().Unix(),
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction("tmp", tmpDir+"/", "public", false),
		Filesystem:            "ext4",
	})
	vm := otto.New()
	minimalGateway().injectZipFileLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm, dir, tmpDir
}

// newRarTestVM is newArchiveTestVM with test:/in.rar in place.
func newRarTestVM(t *testing.T) (*otto.Otto, string, string) {
	t.Helper()
	vm, dir, tmpDir := newArchiveTestVM(t)
	writeTestRar(t, filepath.Join(dir, "in.rar"),
		rartest.File{Name: "a.txt", Data: []byte("alpha")},
		rartest.File{Name: "docs", Dir: true},
		rartest.File{Name: "docs/c.txt", Data: []byte("charlie")},
		rartest.File{Name: "empty", Dir: true},
	)
	return vm, dir, tmpDir
}

func writeTestRar(t *testing.T, file string, files ...rartest.File) {
	t.Helper()
	if err := os.WriteFile(file, rartest.Build(files...), 0644); err != nil {
		t.Fatalf("write rar: %v", err)
	}
}

// filesBelow returns the files in dir as slash separated paths with content.
func filesBelow(t *testing.T, dir string) map[string]string {
	t.Helper()
	got := map[string]string{}
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			data, err := os.ReadFile(p)
			if err != nil {
				t.Fatalf("read %s: %v", p, err)
			}
			rel, _ := filepath.Rel(dir, p)
			got[filepath.ToSlash(rel)] = string(data)
		}
		return nil
	})
	return got
}

func TestZiplibRarListDir(t *testing.T) {
	cases := []struct {
		name string
		dir  string
		want string // comma joined, "!" means the call throws
	}{
		{"root", "", "a.txt,docs/,empty/"},
		{"folder", "docs/", "c.txt"},
		{"folder without slash", "docs", "c.txt"},
		{"empty folder", "empty/", ""},
		{"missing folder", "nope/", "!"},
		{"a file is not a folder", "a.txt", "!"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, _, _ := newRarTestVM(t)
			val, err := vm.Run(`ziplib.listZipFileDir("test:/in.rar", "` + c.dir + `").sort().join(",")`)
			if c.want == "!" {
				if err == nil || !strings.HasPrefix(err.Error(), "ZipLibError") {
					t.Errorf("error = %v, want a ZipLibError", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("listZipFileDir: %v", err)
			}
			if got, _ := val.ToString(); got != c.want {
				t.Errorf("listed %q, want %q", got, c.want)
			}
		})
	}
}

func TestZiplibRarInformation(t *testing.T) {
	vm, dir, _ := newRarTestVM(t)
	cases := []struct {
		script string
		want   string
	}{
		{`ziplib.getCompressFileType("test:/in.rar")`, "rar"},
		{`ziplib.isValidZipFile("test:/in.rar")`, "true"},
		{`var tree = JSON.parse(ziplib.listZipFileContents("test:/in.rar"));
		  [tree.children.docs.isDir, tree.children.docs.children["c.txt"].size].join(",")`, "true,7"},
		{`var info = JSON.parse(ziplib.getZipFileInfo("test:/in.rar"));
		  [info.fileCount, info.dirCount, info.totalUncompressedSize].join(",")`, "2,2,12"},
	}
	for _, c := range cases {
		if got := runString(t, vm, c.script); got != c.want {
			t.Errorf("%s = %q, want %q", c.script, got, c.want)
		}
	}

	// A RAR under another name is found by its signature
	data, err := os.ReadFile(filepath.Join(dir, "in.rar"))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "comic.cbr"), data, 0644); err != nil {
		t.Fatalf("write: %v", err)
	}
	if got := runString(t, vm, `ziplib.getCompressFileType("test:/comic.cbr")`); got != "rar" {
		t.Errorf("type of a RAR named .cbr = %q, want rar", got)
	}
}

func TestZiplibRarGetFile(t *testing.T) {
	vm, _, tmpDir := newRarTestVM(t)
	if got := runString(t, vm, `ziplib.getFileFromZip("test:/in.rar", "docs/c.txt")`); got != "tmp:/c.txt" {
		t.Fatalf("returned %q, want tmp:/c.txt", got)
	}
	if got := filesBelow(t, tmpDir); !reflect.DeepEqual(got, map[string]string{"c.txt": "charlie"}) {
		t.Errorf("tmp holds %v", got)
	}
	if _, err := vm.Run(`ziplib.getFileFromZip("test:/in.rar", "nope.txt")`); err == nil {
		t.Errorf("a file that is not in the archive was returned")
	}
}

func TestZiplibRarExtract(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   map[string]string
	}{
		{"everything", `ziplib.extractAnyFile("test:/in.rar", "test:/out")`,
			map[string]string{"a.txt": "alpha", "docs/c.txt": "charlie"}},
		{"selected file is placed flat", `ziplib.extractPartialZip("test:/in.rar", ["docs/c.txt"], "test:/out")`,
			map[string]string{"c.txt": "charlie"}},
		{"selected folder keeps its name", `ziplib.extractPartialZip("test:/in.rar", '["docs/"]', "test:/out")`,
			map[string]string{"docs/c.txt": "charlie"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir, _ := newRarTestVM(t)
			if got := runString(t, vm, c.script); got != "true" {
				t.Fatalf("returned %q, want true", got)
			}
			if got := filesBelow(t, filepath.Join(dir, "out")); !reflect.DeepEqual(got, c.want) {
				t.Errorf("extracted %v, want %v", got, c.want)
			}
		})
	}
}

// Extract all stops at an existing file like it does for zip, extracting a
// selection replaces it, and a locked archive leaves it alone.
func TestZiplibRarExistingFiles(t *testing.T) {
	cases := []struct {
		name      string
		encrypted bool
		script    string
		wantErr   string
		wantA     string
	}{
		{"extract all", false, `ziplib.extractAnyFile("test:/in.rar", "test:/out")`, "already exists", "mine"},
		{"extract selected", false, `ziplib.extractPartialZip("test:/in.rar", ["a.txt"], "test:/out")`, "", "alpha"},
		{"encrypted", true, `ziplib.extractPartialZip("test:/in.rar", ["a.txt"], "test:/out")`, "password protected", "mine"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir, _ := newRarTestVM(t)
			writeTestRar(t, filepath.Join(dir, "in.rar"),
				rartest.File{Name: "a.txt", Data: []byte("alpha"), Encrypted: c.encrypted})
			existing := filepath.Join(dir, "out", "a.txt")
			if err := os.MkdirAll(filepath.Dir(existing), 0755); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			if err := os.WriteFile(existing, []byte("mine"), 0644); err != nil {
				t.Fatalf("write: %v", err)
			}

			_, err := vm.Run(c.script)
			if c.wantErr == "" && err != nil {
				t.Fatalf("%s: %v", c.script, err)
			}
			if c.wantErr != "" && (err == nil || !strings.Contains(err.Error(), c.wantErr)) {
				t.Fatalf("error = %v, want one saying %q", err, c.wantErr)
			}
			got, err := os.ReadFile(existing)
			if err != nil || string(got) != c.wantA {
				t.Errorf("a.txt holds %q (%v), want %q", got, err, c.wantA)
			}
		})
	}
}

func TestZiplibRarStaysInDestination(t *testing.T) {
	for _, script := range []string{
		`ziplib.extractAnyFile("test:/in.rar", "test:/a/out")`,
		`ziplib.extractPartialZip("test:/in.rar", ["/", "docs/"], "test:/a/out")`,
	} {
		vm, dir, _ := newRarTestVM(t)
		writeTestRar(t, filepath.Join(dir, "in.rar"),
			rartest.File{Name: "../escape.txt", Data: []byte("x")},
			rartest.File{Name: "docs/../../../escape.txt", Data: []byte("x")},
			rartest.File{Name: "docs/ok.txt", Data: []byte("fine")},
		)
		runString(t, vm, script)

		var names []string
		for name := range filesBelow(t, dir) {
			names = append(names, name)
		}
		sort.Strings(names)
		if len(names) != 2 || names[1] != "in.rar" || !strings.HasPrefix(names[0], "a/out/") {
			t.Errorf("%s left %v, want only the one safe file below a/out", script, names)
		}
	}
}
