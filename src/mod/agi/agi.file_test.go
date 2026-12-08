package agi

import (
	"bytes"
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
	"imuslab.com/arozos/mod/storage"
	user "imuslab.com/arozos/mod/user"
)

// newFsTestUser returns a user whose only storage is a read-write local file
// system in a temporary folder, reachable as "test:/". The public hierarchy
// keeps quota bookkeeping (which needs a database) out of the way.
func newFsTestUser(t *testing.T) (*user.User, string) {
	t.Helper()
	dir := t.TempDir()
	fsh := &filesystem.FileSystemHandler{
		Name:                  "test",
		UUID:                  "test",
		Path:                  dir + "/",
		Hierarchy:             "public",
		InitiationTime:        time.Now().Unix(),
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction("test", dir+"/", "public", false),
		Filesystem:            "ext4",
	}
	u := &user.User{
		Username: "alice",
		HomeDirectories: &storage.StoragePool{
			Owner:    "alice",
			Storages: []*filesystem.FileSystemHandler{fsh},
		},
	}
	return u, dir
}

// newFileLibTestVM returns a VM with filelib loaded for a user from newFsTestUser.
func newFileLibTestVM(t *testing.T) (*otto.Otto, string) {
	t.Helper()
	u, dir := newFsTestUser(t)
	vm := otto.New()
	minimalGateway().injectFileLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm, dir
}

// Scripts reach the library through the filelib object; a function that is
// registered but never attached to it is undefined for them.
func TestInjectFileLib_JSObjectExposed(t *testing.T) {
	vm, _ := newFileLibTestVM(t)

	present := []string{
		"writeFile", "readFile", "deleteFile", "walk", "glob", "aglob",
		"filesize", "fileExists", "isDir", "md5", "mkdir", "mtime",
		"rootName", "readdir", "readBinaryFile", "writeBinaryFile",
		"sha256", "copy", "rename", "readRange", "appendFile", "setMtime",
	}
	for _, fn := range present {
		val, err := vm.Run(`typeof filelib.` + fn)
		if err != nil {
			t.Fatalf("evaluating filelib.%s: %v", fn, err)
		}
		if s, _ := val.ToString(); s != "function" {
			t.Errorf("filelib.%s should be a function, got %q", fn, s)
		}
	}
}

func TestFileLibWriteBinaryFile(t *testing.T) {
	cases := []struct {
		name      string
		call      string
		wantBytes []byte // nil means the call throws and writes nothing
	}{
		{"ascii text", `filelib.writeBinaryFile("test:/out.bin", "68656c6c6f")`, []byte("hello")},
		{"zero and high bytes", `filelib.writeBinaryFile("test:/out.bin", "00ff10fe")`, []byte{0x00, 0xff, 0x10, 0xfe}},
		{"upper case hex", `filelib.writeBinaryFile("test:/out.bin", "DEADBEEF")`, []byte{0xde, 0xad, 0xbe, 0xef}},
		{"explicit hex", `filelib.writeBinaryFile("test:/out.bin", "6869", "hex")`, []byte("hi")},
		{"empty content", `filelib.writeBinaryFile("test:/out.bin", "")`, []byte{}},
		{"base64", `filelib.writeBinaryFile("test:/out.bin", "aGVsbG8=", "base64")`, []byte("hello")},
		{"base64 data url", `filelib.writeBinaryFile("test:/out.bin", "data:image/png;base64,AP8Q/g==", "base64")`, []byte{0x00, 0xff, 0x10, 0xfe}},
		{"invalid hex", `filelib.writeBinaryFile("test:/out.bin", "zz")`, nil},
		{"odd length hex", `filelib.writeBinaryFile("test:/out.bin", "abc")`, nil},
		{"invalid base64", `filelib.writeBinaryFile("test:/out.bin", "!!", "base64")`, nil},
		{"unknown encoding", `filelib.writeBinaryFile("test:/out.bin", "00", "utf8")`, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir := newFileLibTestVM(t)
			val, err := vm.Run(c.call)
			content, readErr := os.ReadFile(filepath.Join(dir, "out.bin"))
			if c.wantBytes == nil {
				if err == nil || !strings.HasPrefix(err.Error(), "FileLibError") {
					t.Errorf("error = %v, want a FileLibError", err)
				}
				if readErr == nil {
					t.Errorf("a failed write left a file behind: %x", content)
				}
				return
			}
			if err != nil {
				t.Fatalf("writeBinaryFile: %v", err)
			}
			if ok, _ := val.ToBoolean(); !ok {
				t.Fatalf("writeBinaryFile returned %v, want true", val)
			}
			if readErr != nil {
				t.Fatalf("file not written: %v", readErr)
			}
			if !bytes.Equal(content, c.wantBytes) {
				t.Errorf("file holds %x, want %x", content, c.wantBytes)
			}
		})
	}
}

func TestFileLibReadBinaryFile(t *testing.T) {
	cases := []struct {
		name    string
		content []byte // nil means the file does not exist
		call    string
		want    string // "" with a nil content means the call throws
	}{
		{"ascii text", []byte("hello"), `filelib.readBinaryFile("test:/in.bin")`, "68656c6c6f"},
		{"zero and high bytes", []byte{0x00, 0xff, 0x10, 0xfe}, `filelib.readBinaryFile("test:/in.bin")`, "00ff10fe"},
		{"empty file", []byte{}, `filelib.readBinaryFile("test:/in.bin")`, ""},
		{"explicit hex", []byte("hi"), `filelib.readBinaryFile("test:/in.bin", "hex")`, "6869"},
		{"base64", []byte("hello"), `filelib.readBinaryFile("test:/in.bin", "base64")`, "aGVsbG8="},
		{"missing file", nil, `filelib.readBinaryFile("test:/in.bin")`, ""},
		{"unknown encoding", []byte("hi"), `filelib.readBinaryFile("test:/in.bin", "utf8")`, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir := newFileLibTestVM(t)
			if c.content != nil {
				if err := os.WriteFile(filepath.Join(dir, "in.bin"), c.content, 0644); err != nil {
					t.Fatalf("write fixture: %v", err)
				}
			}
			val, err := vm.Run(c.call)
			if c.content == nil || c.name == "unknown encoding" {
				if err == nil || !strings.HasPrefix(err.Error(), "FileLibError") {
					t.Errorf("error = %v, want a FileLibError", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("readBinaryFile: %v", err)
			}
			if got, _ := val.ToString(); got != c.want {
				t.Errorf("readBinaryFile = %q, want %q", got, c.want)
			}
		})
	}
}

// What writeBinaryFile writes, readBinaryFile reads back unchanged, in hex and base64.
func TestFileLibBinaryRoundTrip(t *testing.T) {
	vm, _ := newFileLibTestVM(t)
	val, err := vm.Run(`
		var data = "";
		for (var i = 0; i < 256; i++) {
			data += (i < 16 ? "0" : "") + i.toString(16);
		}
		var b64 = filelib.writeBinaryFile("test:/all.bin", data) && filelib.readBinaryFile("test:/all.bin", "base64");
		filelib.writeBinaryFile("test:/copy.bin", b64, "base64") && filelib.readBinaryFile("test:/copy.bin") === data;
	`)
	if err != nil {
		t.Fatalf("round trip: %v", err)
	}
	if ok, _ := val.ToBoolean(); !ok {
		t.Errorf("bytes 00-ff did not survive a write and read back")
	}
}

// Paths on storage the user has no access to are refused with an exception.
func TestFileLibBinaryPermissionDenied(t *testing.T) {
	cases := []struct {
		name   string
		script string
	}{
		{"read", `filelib.readBinaryFile("other:/x.bin")`},
		{"write", `filelib.writeBinaryFile("other:/x.bin", "00")`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, _ := newFileLibTestVM(t)
			if _, err := vm.Run(c.script); err == nil {
				t.Errorf("%s on a storage outside the user's pool should throw", c.name)
			}
		})
	}
}

// A failing call throws an Error the script can catch, named after the library.
func TestFileLibErrorsAreCatchable(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string // e.name + ": " + e.message prefix
	}{
		{"read a missing file", `filelib.readFile("test:/missing.txt")`, "FileLibError: "},
		{"delete a missing file", `filelib.deleteFile("test:/missing.txt")`, "FileLibError: File not exists: test:/missing.txt"},
		{"walk a missing folder", `filelib.walk("test:/missing")`, "FileLibError: "},
		{"size of a missing file", `filelib.filesize("test:/missing.txt")`, "FileLibError: "},
		{"mtime of a missing file", `filelib.mtime("test:/missing.txt", true)`, "FileLibError: "},
		{"md5 of a missing file", `filelib.md5("test:/missing.txt")`, "FileLibError: "},
		{"read another drive", `filelib.readFile("other:/x.txt")`, "PermissionDenied: Path access denied: other:/x.txt"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, _ := newFileLibTestVM(t)
			val, err := vm.Run(`var caught = "none"; try { ` + c.script + `; } catch (e) { caught = e.name + ": " + e.message; } caught;`)
			if err != nil {
				t.Fatalf("the error escaped the try block: %v", err)
			}
			if got, _ := val.ToString(); !strings.HasPrefix(got, c.want) {
				t.Errorf("caught %q, want it to start with %q", got, c.want)
			}
		})
	}
}

// Yes/no questions answer false instead of throwing when the path is not there.
func TestFileLibQuestionsAnswerFalse(t *testing.T) {
	vm, dir := newFileLibTestVM(t)
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a"), 0644); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		script string
		want   bool
	}{
		{`filelib.fileExists("test:/a.txt")`, true},
		{`filelib.fileExists("test:/missing.txt")`, false},
		{`filelib.isDir("test:/")`, true},
		{`filelib.isDir("test:/a.txt")`, false},
		{`filelib.isDir("test:/missing")`, false},
	}
	for _, c := range cases {
		val, err := vm.Run(c.script)
		if err != nil {
			t.Errorf("%s threw %v", c.script, err)
			continue
		}
		if got, _ := val.ToBoolean(); got != c.want {
			t.Errorf("%s = %v, want %v", c.script, got, c.want)
		}
	}
}

func TestFileLibWriteReadDelete(t *testing.T) {
	vm, dir := newFileLibTestVM(t)
	val, err := vm.Run(`
		filelib.mkdir("test:/docs");
		filelib.writeFile("test:/docs/a.txt", "hello");
		var content = filelib.readFile("test:/docs/a.txt");
		filelib.deleteFile("test:/docs/a.txt");
		content + "|" + filelib.fileExists("test:/docs/a.txt");
	`)
	if err != nil {
		t.Fatalf("script: %v", err)
	}
	if got, _ := val.ToString(); got != "hello|false" {
		t.Errorf("script result = %q, want hello|false", got)
	}
	if info, err := os.Stat(filepath.Join(dir, "docs")); err != nil || !info.IsDir() {
		t.Errorf("mkdir did not create the folder: %v", err)
	}
}

// A full storage quota refuses writes to the user's own drive but not to a
// shared drive, which does not count toward it. (A successful write to the
// user's drive allocates quota in the database, which these tests run without.)
func TestWriteUserFileQuota(t *testing.T) {
	cases := []struct {
		name      string
		hierarchy string
		wantErr   bool
	}{
		{"user drive full", "user", true},
		{"shared drive ignores the quota", "public", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u, dir := newFsTestUser(t)
			fsh := u.HomeDirectories.Storages[0]
			fsh.Hierarchy = c.hierarchy
			u.StorageQuota = &quota.QuotaHandler{TotalStorageQuota: 100, UsedStorageQuota: 100}

			err := writeUserFile(u, fsh, "test:/a.bin", filepath.Join(dir, "a.bin"), []byte("data"))
			_, statErr := os.Stat(filepath.Join(dir, "a.bin"))
			if c.wantErr {
				if err == nil {
					t.Fatal("write on a full quota succeeded")
				}
				if statErr == nil {
					t.Error("a refused write left a file behind")
				}
				return
			}
			if err != nil {
				t.Fatalf("write: %v", err)
			}
			if statErr != nil {
				t.Errorf("file not written: %v", statErr)
			}
		})
	}
}

func TestBinaryContentEncoding(t *testing.T) {
	data := []byte{0x00, 0x7f, 0xff}
	for _, enc := range []string{"", "hex", "HEX", "base64", " Base64 "} {
		encoded, err := encodeBinaryContent(data, enc)
		if err != nil {
			t.Fatalf("encode %q: %v", enc, err)
		}
		decoded, err := decodeBinaryContent(encoded, enc)
		if err != nil {
			t.Fatalf("decode %q: %v", enc, err)
		}
		if !bytes.Equal(decoded, data) {
			t.Errorf("encoding %q: round trip gave %x, want %x", enc, decoded, data)
		}
	}
	if _, err := decodeBinaryContent("data:text/plain;base64", "base64"); err == nil {
		t.Error("a data URL without a comma decoded")
	}
}
