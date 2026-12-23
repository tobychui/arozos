package agi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
	"imuslab.com/arozos/mod/quota"
	user "imuslab.com/arozos/mod/user"
)

// addTestDrive gives a user from newFsTestUser a second local drive, id, and
// returns its folder
func addTestDrive(t *testing.T, u *user.User, id string, hierarchy string) string {
	t.Helper()
	dir := t.TempDir()
	u.HomeDirectories.Storages = append(u.HomeDirectories.Storages, &filesystem.FileSystemHandler{
		Name:                  id,
		UUID:                  id,
		Path:                  dir + "/",
		Hierarchy:             hierarchy,
		InitiationTime:        time.Now().Unix(),
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction(id, dir+"/", hierarchy, false),
		Filesystem:            "ext4",
	})
	return dir
}

// fileLibVMFor loads filelib into a new VM for u
func fileLibVMFor(u *user.User) *otto.Otto {
	vm := otto.New()
	minimalGateway().injectFileLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm
}

// readTree lists the files under dir as slash path => content, folders as "/"
func readTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || p == dir {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		rel = filepath.ToSlash(rel)
		if info.IsDir() {
			tree[rel+"/"] = ""
			return nil
		}
		b, _ := os.ReadFile(p)
		tree[rel] = string(b)
		return nil
	})
	return tree
}

func sameTree(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if w, ok := b[k]; !ok || w != v {
			return false
		}
	}
	return true
}

// fileOpCase runs a script on drive test:/ (and second:/) set up with files
type fileOpCase struct {
	name   string
	files  map[string]string // on test:/
	script string
	err    string            // prefix of the caught error, empty when it must succeed
	want   map[string]string // test:/ afterwards, nil to skip
	second map[string]string // second:/ afterwards, nil to skip
}

func runFileOpCases(t *testing.T, cases []fileOpCase) {
	t.Helper()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u, dir := newFsTestUser(t)
			secondDir := addTestDrive(t, u, "second", "public")
			writeTree(t, dir, c.files)
			vm := fileLibVMFor(u)

			val, err := vm.Run(`var caught = ""; try { ` + c.script + `; } catch (e) { caught = e.name + ": " + e.message; } caught;`)
			if err != nil {
				t.Fatalf("the error escaped the try block: %v", err)
			}
			caught, _ := val.ToString()
			if c.err == "" && caught != "" {
				t.Fatalf("script threw %q", caught)
			}
			if c.err != "" && !strings.HasPrefix(caught, c.err) {
				t.Fatalf("caught %q, want it to start with %q", caught, c.err)
			}
			if c.want != nil {
				if got := readTree(t, dir); !sameTree(got, c.want) {
					t.Errorf("test:/ holds %v, want %v", got, c.want)
				}
			}
			if c.second != nil {
				if got := readTree(t, secondDir); !sameTree(got, c.second) {
					t.Errorf("second:/ holds %v, want %v", got, c.second)
				}
			}
		})
	}
}

func TestFileLibCopy(t *testing.T) {
	runFileOpCases(t, []fileOpCase{
		{
			name:   "file to a new name",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.copy("test:/a.txt", "test:/b.txt")`,
			want:   map[string]string{"a.txt": "A", "b.txt": "A"},
		},
		{
			name:   "file onto a file",
			files:  map[string]string{"a.txt": "A", "b.txt": "B"},
			script: `filelib.copy("test:/a.txt", "test:/b.txt")`,
			err:    "FileLibError: destination already exists",
			want:   map[string]string{"a.txt": "A", "b.txt": "B"},
		},
		{
			name:   "file onto a file with overwrite",
			files:  map[string]string{"a.txt": "A", "b.txt": "longer B"},
			script: `filelib.copy("test:/a.txt", "test:/b.txt", true)`,
			want:   map[string]string{"a.txt": "A", "b.txt": "A"},
		},
		{
			name:   "file onto a folder",
			files:  map[string]string{"a.txt": "A", "d/": ""},
			script: `filelib.copy("test:/a.txt", "test:/d", true)`,
			err:    "FileLibError: cannot replace a folder with a file",
		},
		{
			name:   "folder with everything in it",
			files:  map[string]string{"d/x.txt": "X", "d/sub/y.txt": "Y", "d/empty/": ""},
			script: `filelib.copy("test:/d", "test:/e")`,
			want: map[string]string{
				"d/": "", "d/x.txt": "X", "d/sub/": "", "d/sub/y.txt": "Y", "d/empty/": "",
				"e/": "", "e/x.txt": "X", "e/sub/": "", "e/sub/y.txt": "Y", "e/empty/": "",
			},
		},
		{
			name:   "folder merged into a folder",
			files:  map[string]string{"d/x.txt": "new", "e/x.txt": "old", "e/keep.txt": "K"},
			script: `filelib.copy("test:/d", "test:/e", true)`,
			want:   map[string]string{"d/": "", "d/x.txt": "new", "e/": "", "e/x.txt": "new", "e/keep.txt": "K"},
		},
		{
			name:   "folder onto a folder",
			files:  map[string]string{"d/x.txt": "X", "e/": ""},
			script: `filelib.copy("test:/d", "test:/e")`,
			err:    "FileLibError: destination already exists",
		},
		{
			name:   "folder into itself",
			files:  map[string]string{"d/x.txt": "X"},
			script: `filelib.copy("test:/d", "test:/d/inner")`,
			err:    "FileLibError: cannot copy or move a folder into itself",
			want:   map[string]string{"d/": "", "d/x.txt": "X"},
		},
		{
			name:   "onto itself",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.copy("test:/a.txt", "test:/a.txt", true)`,
			err:    "FileLibError: source and destination are the same",
		},
		{
			name:   "into a missing folder",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.copy("test:/a.txt", "test:/missing/a.txt")`,
			err:    "FileLibError: destination folder does not exist",
		},
		{
			name:   "missing source",
			script: `filelib.copy("test:/missing.txt", "test:/b.txt")`,
			err:    "FileLibError: ",
		},
		{
			name:   "to another drive",
			files:  map[string]string{"d/x.txt": "X"},
			script: `filelib.copy("test:/d", "second:/d")`,
			want:   map[string]string{"d/": "", "d/x.txt": "X"},
			second: map[string]string{"d/": "", "d/x.txt": "X"},
		},
		{
			name:   "to a drive the user cannot reach",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.copy("test:/a.txt", "other:/a.txt")`,
			err:    "PermissionDenied: ",
		},
	})
}

func TestFileLibRename(t *testing.T) {
	runFileOpCases(t, []fileOpCase{
		{
			name:   "file to a new name",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.rename("test:/a.txt", "test:/b.txt")`,
			want:   map[string]string{"b.txt": "A"},
		},
		{
			name:   "file into a folder",
			files:  map[string]string{"a.txt": "A", "d/": ""},
			script: `filelib.rename("test:/a.txt", "test:/d/a.txt")`,
			want:   map[string]string{"d/": "", "d/a.txt": "A"},
		},
		{
			name:   "file onto a file",
			files:  map[string]string{"a.txt": "A", "b.txt": "B"},
			script: `filelib.rename("test:/a.txt", "test:/b.txt")`,
			err:    "FileLibError: destination already exists",
			want:   map[string]string{"a.txt": "A", "b.txt": "B"},
		},
		{
			name:   "file onto a file with overwrite",
			files:  map[string]string{"a.txt": "A", "b.txt": "B"},
			script: `filelib.rename("test:/a.txt", "test:/b.txt", true)`,
			want:   map[string]string{"b.txt": "A"},
		},
		{
			name:   "folder onto a folder, even with overwrite",
			files:  map[string]string{"d/x.txt": "X", "e/": ""},
			script: `filelib.rename("test:/d", "test:/e", true)`,
			err:    "FileLibError: destination already exists",
		},
		{
			name:   "folder",
			files:  map[string]string{"d/sub/x.txt": "X"},
			script: `filelib.rename("test:/d", "test:/e")`,
			want:   map[string]string{"e/": "", "e/sub/": "", "e/sub/x.txt": "X"},
		},
		{
			name:   "folder into itself",
			files:  map[string]string{"d/x.txt": "X"},
			script: `filelib.rename("test:/d", "test:/d/inner")`,
			err:    "FileLibError: cannot copy or move a folder into itself",
		},
		{
			name:   "a name that starts like the folder is not inside it",
			files:  map[string]string{"d/x.txt": "X"},
			script: `filelib.rename("test:/d", "test:/d2")`,
			want:   map[string]string{"d2/": "", "d2/x.txt": "X"},
		},
		{
			name:   "the root of a drive",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.rename("test:/", "second:/moved")`,
			err:    "FileLibError: cannot move the root of a drive",
			want:   map[string]string{"a.txt": "A"},
			second: map[string]string{},
		},
		{
			name:   "root through parent on another drive",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.rename("test:/a/..", "second:/moved")`,
			err:    "FileLibError: cannot move the root of a drive",
			want:   map[string]string{"a.txt": "A"},
			second: map[string]string{},
		},
		{
			name:   "root through parent on the same drive",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.rename("test:/a/b/../..", "test:/moved")`,
			err:    "FileLibError: cannot move the root of a drive",
			want:   map[string]string{"a.txt": "A"},
		},
		{
			name:   "file to another drive",
			files:  map[string]string{"a.txt": "A"},
			script: `filelib.rename("test:/a.txt", "second:/b.txt")`,
			want:   map[string]string{},
			second: map[string]string{"b.txt": "A"},
		},
		{
			name:   "folder to another drive",
			files:  map[string]string{"d/sub/x.txt": "X", "keep.txt": "K"},
			script: `filelib.rename("test:/d", "second:/d")`,
			want:   map[string]string{"keep.txt": "K"},
			second: map[string]string{"d/": "", "d/sub/": "", "d/sub/x.txt": "X"},
		},
		{
			name:   "from a drive the user cannot reach",
			script: `filelib.rename("other:/a.txt", "test:/a.txt")`,
			err:    "PermissionDenied: ",
		},
	})
}

func TestFileLibReadRange(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string
		err    bool
	}{
		{"whole file", `filelib.readRange("test:/f.txt")`, "0123456789", false},
		{"from an offset", `filelib.readRange("test:/f.txt", 3)`, "3456789", false},
		{"offset and length", `filelib.readRange("test:/f.txt", 2, 3)`, "234", false},
		{"length past the end", `filelib.readRange("test:/f.txt", 8, 100)`, "89", false},
		{"offset past the end", `filelib.readRange("test:/f.txt", 50, 5)`, "", false},
		{"zero length", `filelib.readRange("test:/f.txt", 2, 0)`, "", false},
		{"negative offset", `filelib.readRange("test:/f.txt", -4)`, "6789", false},
		{"negative offset past the start", `filelib.readRange("test:/f.txt", -40, 2)`, "01", false},
		{"negative length reads to the end", `filelib.readRange("test:/f.txt", 7, -1)`, "789", false},
		{"null offset", `filelib.readRange("test:/f.txt", null, 2)`, "01", false},
		{"hex", `filelib.readRange("test:/bin", 1, 2, "hex")`, "ff10", false},
		{"base64", `filelib.readRange("test:/bin", 0, 4, "base64")`, "AP8Q/g==", false},
		{"text by name", `filelib.readRange("test:/f.txt", 0, 1, "text")`, "0", false},
		{"unknown encoding", `filelib.readRange("test:/f.txt", 0, 1, "utf16")`, "", true},
		{"a folder", `filelib.readRange("test:/d")`, "", true},
		{"a missing file", `filelib.readRange("test:/missing")`, "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir := newFileLibTestVM(t)
			writeTree(t, dir, map[string]string{"f.txt": "0123456789", "bin": "\x00\xff\x10\xfe", "d/": ""})
			val, err := vm.Run(c.script)
			if c.err {
				if err == nil {
					t.Fatalf("got %v, want an error", val)
				}
				return
			}
			if err != nil {
				t.Fatalf("readRange: %v", err)
			}
			if got, _ := val.ToString(); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestReadRangeLimit(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "big")
	f, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(maxReadRange + 10); err != nil {
		t.Fatal(err)
	}
	f.Close()
	fsa := localfs.NewLocalFileSystemAbstraction("t", dir+"/", "public", false)

	if _, err := readRange(fsa, name, 0, -1); err == nil {
		t.Error("reading more than the limit in one call should fail")
	}
	data, err := readRange(fsa, name, 10, -1)
	if err != nil {
		t.Fatalf("reading exactly the limit: %v", err)
	}
	if len(data) != maxReadRange {
		t.Errorf("got %d bytes, want %d", len(data), maxReadRange)
	}
}

func TestFileLibAppendFile(t *testing.T) {
	runFileOpCases(t, []fileOpCase{
		{
			name:   "to a file",
			files:  map[string]string{"a.txt": "one\n"},
			script: `filelib.appendFile("test:/a.txt", "two\n"); filelib.appendFile("test:/a.txt", "three")`,
			want:   map[string]string{"a.txt": "one\ntwo\nthree"},
		},
		{
			name:   "creates the file",
			script: `filelib.appendFile("test:/new.txt", "hi")`,
			want:   map[string]string{"new.txt": "hi"},
		},
		{
			name:   "hex bytes",
			files:  map[string]string{"b": "A"},
			script: `filelib.appendFile("test:/b", "4243", "hex")`,
			want:   map[string]string{"b": "ABC"},
		},
		{
			name:   "invalid hex",
			files:  map[string]string{"b": "A"},
			script: `filelib.appendFile("test:/b", "zz", "hex")`,
			err:    "FileLibError: content is not valid hex",
			want:   map[string]string{"b": "A"},
		},
		{
			name:   "a folder",
			files:  map[string]string{"d/": ""},
			script: `filelib.appendFile("test:/d", "x")`,
			err:    "FileLibError: is a folder",
		},
		{
			name:   "in a missing folder",
			script: `filelib.appendFile("test:/missing/a.txt", "x")`,
			err:    "FileLibError: ",
		},
	})
}

func TestFileLibSetMtime(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string
		err    bool
	}{
		{"whole seconds", `filelib.setMtime("test:/a.txt", 1700000000); filelib.mtime("test:/a.txt", true)`, "1700000000", false},
		{"fractional seconds", `filelib.setMtime("test:/a.txt", 1600000000.75); filelib.mtime("test:/a.txt", true)`, "1600000000", false},
		{"a folder", `filelib.setMtime("test:/d", 1500000000); filelib.mtime("test:/d", true)`, "1500000000", false},
		{"a missing file", `filelib.setMtime("test:/missing", 1)`, "", true},
		{"not a number", `filelib.setMtime("test:/a.txt", "soon")`, "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir := newFileLibTestVM(t)
			writeTree(t, dir, map[string]string{"a.txt": "A", "d/": ""})
			val, err := vm.Run(c.script)
			if c.err {
				if err == nil {
					t.Fatalf("got %v, want an error", val)
				}
				return
			}
			if err != nil {
				t.Fatalf("setMtime: %v", err)
			}
			if got, _ := val.ToString(); got != c.want {
				t.Errorf("mtime = %s, want %s", got, c.want)
			}
		})
	}
}

func TestFileLibHashes(t *testing.T) {
	cases := []struct {
		script string
		want   string
	}{
		{`filelib.sha256("test:/abc")`, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"},
		{`filelib.sha256("test:/empty")`, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"},
		{`filelib.md5("test:/abc")`, "900150983cd24fb0d6963f7d28e17f72"},
	}
	vm, dir := newFileLibTestVM(t)
	writeTree(t, dir, map[string]string{"abc": "abc", "empty": ""})
	for _, c := range cases {
		val, err := vm.Run(c.script)
		if err != nil {
			t.Errorf("%s: %v", c.script, err)
			continue
		}
		if got, _ := val.ToString(); got != c.want {
			t.Errorf("%s = %s, want %s", c.script, got, c.want)
		}
	}
	if _, err := vm.Run(`filelib.sha256("test:/missing")`); err == nil {
		t.Error("sha256 of a missing file should throw")
	}
}

func TestFileLibReaddirHidden(t *testing.T) {
	cases := []struct {
		script string
		want   string
	}{
		{`filelib.readdir("test:/").map(function(f){ return f.Filename; }).join(",")`, "a.txt"},
		{`filelib.readdir("test:/", "default", false).map(function(f){ return f.Filename; }).join(",")`, "a.txt"},
		{`filelib.readdir("test:/", "default", true).map(function(f){ return f.Filename; }).join(",")`, ".dot,.hidden,a.txt"},
	}
	vm, dir := newFileLibTestVM(t)
	writeTree(t, dir, map[string]string{"a.txt": "A", ".hidden": "H", ".dot/": ""})
	for _, c := range cases {
		val, err := vm.Run(c.script)
		if err != nil {
			t.Errorf("%s: %v", c.script, err)
			continue
		}
		if got, _ := val.ToString(); got != c.want {
			t.Errorf("%s = %q, want %q", c.script, got, c.want)
		}
	}
}

// Files that land on or leave the user's own drive move the quota with them,
// and a copy that does not fit is refused before anything is written.
func TestFileOpsQuota(t *testing.T) {
	cases := []struct {
		name     string
		total    int64
		used     int64
		script   string
		wantErr  bool
		wantUsed int64
	}{
		{"copy onto the user drive", 1000, 100, `filelib.copy("second:/d", "test:/d")`, false, 107},
		{"copy that does not fit", 103, 100, `filelib.copy("second:/d", "test:/d")`, true, 100},
		{"copy replacing a file", 1000, 100, `filelib.copy("second:/d/a.txt", "test:/old.txt", true)`, false, 100 - 6 + 3},
		{"move off the user drive", 1000, 100, `filelib.rename("test:/old.txt", "second:/old.txt")`, false, 94},
		{"move onto the user drive", 1000, 100, `filelib.rename("second:/d", "test:/d")`, false, 107},
		{"move on the user drive", 1000, 100, `filelib.rename("test:/old.txt", "test:/new.txt")`, false, 100},
		{"rename replacing a file", 1000, 100, `filelib.copy("second:/d/a.txt", "test:/a.txt"); filelib.rename("test:/a.txt", "test:/old.txt", true)`, false, 100 + 3 - 6},
		{"append", 1000, 100, `filelib.appendFile("test:/old.txt", "12345")`, false, 105},
		{"append that does not fit", 102, 100, `filelib.appendFile("test:/old.txt", "12345")`, true, 100},
		{"copy on the shared drive", 100, 100, `filelib.copy("second:/d", "second:/e")`, false, 100},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u, dir := newFsTestUser(t)
			u.HomeDirectories.Storages[0].Hierarchy = "user"
			u.StorageQuota = &quota.QuotaHandler{TotalStorageQuota: c.total, UsedStorageQuota: c.used}
			secondDir := addTestDrive(t, u, "second", "public")
			writeTree(t, dir, map[string]string{"old.txt": "oldold"})
			writeTree(t, secondDir, map[string]string{"d/a.txt": "aaa", "d/b.txt": "bbbb"})
			vm := fileLibVMFor(u)

			_, err := vm.Run(c.script)
			if c.wantErr != (err != nil) {
				t.Fatalf("error = %v, want error %v", err, c.wantErr)
			}
			if u.StorageQuota.UsedStorageQuota != c.wantUsed {
				t.Errorf("used quota = %d, want %d", u.StorageQuota.UsedStorageQuota, c.wantUsed)
			}
		})
	}
}

func TestIsDriveRoot(t *testing.T) {
	cases := []struct {
		vpath string
		want  bool
	}{
		{"user:/", true},
		{"user:", true},
		{"user:/.", true},
		{"user://", true},
		{"user:/a/..", true},
		{"user:/a/b/../..", true},
		{`user:\a\..`, true},
		{"user:/a", false},
		{"user:/a/", false},
		{"user:/a/../b", false},
		{"user:/.config", false},
		{"no-drive", false},
	}
	for _, c := range cases {
		if got := isDriveRoot(c.vpath); got != c.want {
			t.Errorf("isDriveRoot(%q) = %v, want %v", c.vpath, got, c.want)
		}
	}
}

func TestSameOrInside(t *testing.T) {
	a := &filesystem.FileSystemHandler{UUID: "a"}
	b := &filesystem.FileSystemHandler{UUID: "b"}
	cases := []struct {
		name      string
		destFsh   *filesystem.FileSystemHandler
		src, dest string
		want      bool
	}{
		{"same path", a, "/x/d", "/x/d", true},
		{"inside", a, "/x/d", "/x/d/e", true},
		{"sibling with the same prefix", a, "/x/d", "/x/d2", false},
		{"parent", a, "/x/d", "/x", false},
		{"under the root", a, "/", "/x", true},
		{"another drive", b, "/x/d", "/x/d/e", false},
	}
	for _, c := range cases {
		if got := sameOrInside(a, c.src, c.destFsh, c.dest); got != c.want {
			t.Errorf("%s: sameOrInside(%q, %q) = %v, want %v", c.name, c.src, c.dest, got, c.want)
		}
	}
}

func TestFileLibAglob(t *testing.T) {
	cases := []struct {
		script string
		want   string
	}{
		{`filelib.aglob("test:/Music/*.mp3")`, "test:/Music/one.mp3"},
		{`filelib.aglob("test:/Music/*/*.mp3")`, "test:/Music/Album/two.mp3"},
		{`filelib.aglob("test:/Music/**/*.mp3", "default").sort()`, "test:/Music/Album/Disc 1/three.mp3,test:/Music/Album/two.mp3,test:/Music/one.mp3"},
		{`filelib.aglob("test:/**/three.mp3")`, "test:/Music/Album/Disc 1/three.mp3"},
		{`filelib.aglob("test:/M*/**/two.mp3")`, "test:/Music/Album/two.mp3"},
		{`filelib.aglob("test:/[Live]/**/*.mp3")`, "test:/[Live]/four.mp3"},
		{`filelib.aglob("test:/Music/Album/**")`, "test:/Music/Album/cover.jpg,test:/Music/Album/Disc 1,test:/Music/Album/Disc 1/three.mp3,test:/Music/Album/two.mp3"},
		{`filelib.aglob("test:/Nowhere/**/*.mp3")`, ""},
		//glob() keeps to one folder
		{`filelib.glob("test:/Music/*.mp3")`, "test:/Music/one.mp3"},
	}
	vm, dir := newFileLibTestVM(t)
	writeTree(t, dir, map[string]string{
		"Music/one.mp3": "1", "Music/Album/two.mp3": "2", "Music/Album/Disc 1/three.mp3": "3",
		"Music/Album/cover.jpg": "4", "Music/.metadata/hidden.mp3": "5", "[Live]/four.mp3": "6",
	})
	for _, c := range cases {
		val, err := vm.Run(c.script + `.join(",")`)
		if err != nil {
			t.Errorf("%s: %v", c.script, err)
			continue
		}
		if got, _ := val.ToString(); got != c.want {
			t.Errorf("%s = %q, want %q", c.script, got, c.want)
		}
	}

	//A search never leaves the drive, and an unknown one is refused
	for _, pattern := range []string{"test:/../**/*", "nodrive:/**/*.mp3", "**/*.mp3"} {
		val, err := vm.Run(`filelib.aglob("` + pattern + `").join(",")`)
		if err == nil && val.String() != "" {
			t.Errorf("aglob(%q) found %s", pattern, val.String())
		}
	}
}
