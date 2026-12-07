package agi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/robertkrimen/otto"
)

// newDuplicateTestVM is newZipLibTestVM plus folders that share names with
// a.txt and docs/: other/a.txt, other/docs/c.txt, more/docs/d.txt and
// other/b.txt/ (a folder named like the file b.txt).
func newDuplicateTestVM(t *testing.T) (*otto.Otto, string) {
	t.Helper()
	vm, dir := newZipLibTestVM(t)
	for _, name := range []string{"other/a.txt", "other/docs/c.txt", "more/docs/d.txt", "other/b.txt/e.txt"} {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(p, []byte(name), 0644); err != nil {
			t.Fatalf("write fixture: %v", err)
		}
	}
	return vm, dir
}

var duplicateSourceCases = []struct {
	name      string
	sources   string
	duplicate string // the path in the archive both claim, "" when they fit
}{
	{"same file twice", `["test:/a.txt", "test:/a.txt"]`, "a.txt"},
	{"two files of one name", `["test:/a.txt", "test:/other/a.txt"]`, "a.txt"},
	{"same folder twice", `["test:/docs", "test:/docs"]`, "docs/c.txt"},
	{"folders sharing a file", `["test:/docs", "test:/other/docs"]`, "docs/c.txt"},
	{"file and folder of one name", `["test:/b.txt", "test:/other/b.txt"]`, "b.txt"},
	{"folder and file of one name", `["test:/other/b.txt", "test:/b.txt"]`, "b.txt"},
	{"different names", `["test:/a.txt", "test:/b.txt", "test:/docs"]`, ""},
	{"folders of one name with different files", `["test:/docs", "test:/more/docs"]`, ""},
}

func TestZiplibCreateRefusesDuplicatePaths(t *testing.T) {
	creators := []struct{ call, output, format string }{
		{"ziplib.createZipFile", "out.zip", ""},
		{"ziplib.createTarFile", "out.tar", ""},
		{"ziplib.createTarGzFile", "out.tar.gz", ""},
		{"ziplib.createAnyZipFile", "out.zip", "zip"},
		{"ziplib.createAnyZipFile", "out.tar", "tar"},
		{"ziplib.createAnyZipFile", "out.tar.gz", "tar.gz"},
	}
	for _, creator := range creators {
		for _, c := range duplicateSourceCases {
			t.Run(creator.call+" "+creator.output+" "+c.name, func(t *testing.T) {
				vm, dir := newDuplicateTestVM(t)
				script := creator.call + `(` + c.sources + `, "test:/` + creator.output + `"`
				if creator.format != "" {
					script += `, "` + creator.format + `"`
				}
				_, err := vm.Run(script + `)`)
				_, statErr := os.Stat(filepath.Join(dir, creator.output))
				if c.duplicate == "" {
					if err != nil || statErr != nil {
						t.Fatalf("create failed: %v / %v", err, statErr)
					}
					return
				}
				if err == nil || !strings.Contains(err.Error(), "same path in the archive: "+c.duplicate) {
					t.Errorf("error = %v, want a duplicate of %s", err, c.duplicate)
				}
				if !os.IsNotExist(statErr) {
					t.Errorf("an archive was left behind (%v)", statErr)
				}
			})
		}
	}
}

// A refused createZipFile leaves the file it would have replaced alone.
func TestZiplibCreateDuplicateKeepsExistingOutput(t *testing.T) {
	vm, dir := newDuplicateTestVM(t)
	output := filepath.Join(dir, "out.zip")
	if err := os.WriteFile(output, []byte("previous"), 0644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	if _, err := vm.Run(`ziplib.createZipFile(["test:/a.txt", "test:/other/a.txt"], "test:/out.zip")`); err == nil {
		t.Fatal("no error for two files of one name")
	}
	if data, err := os.ReadFile(output); err != nil || string(data) != "previous" {
		t.Errorf("existing output = %q, %v, want it untouched", data, err)
	}
}

func TestZiplibAddFileToZipRefusesDuplicatePaths(t *testing.T) {
	cases := []struct {
		name      string
		initial   string
		add       string
		duplicate string // "" when the source fits
	}{
		{"same file again", `["test:/a.txt"]`, "test:/a.txt", "a.txt"},
		{"another file of one name", `["test:/a.txt"]`, "test:/other/a.txt", "a.txt"},
		{"same folder again", `["test:/docs"]`, "test:/docs", "docs/c.txt"},
		{"file where a folder is", `["test:/other/b.txt"]`, "test:/b.txt", "b.txt"},
		{"folder where a file is", `["test:/b.txt"]`, "test:/other/b.txt", "b.txt"},
		{"new name", `["test:/a.txt"]`, "test:/b.txt", ""},
		{"new file in a folder already there", `["test:/docs"]`, "test:/more/docs", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, dir := newDuplicateTestVM(t)
			runString(t, vm, `ziplib.createZipFile(`+c.initial+`, "test:/out.zip")`)
			zipFile := filepath.Join(dir, "out.zip")
			before, err := os.ReadFile(zipFile)
			if err != nil {
				t.Fatalf("read zip: %v", err)
			}
			_, err = vm.Run(`ziplib.addFileToZip("test:/out.zip", "` + c.add + `")`)
			after, readErr := os.ReadFile(zipFile)
			if readErr != nil {
				t.Fatalf("read zip: %v", readErr)
			}
			if c.duplicate == "" {
				if err != nil || len(after) <= len(before) {
					t.Fatalf("add failed: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), "same path in the archive: "+c.duplicate) {
				t.Errorf("error = %v, want a duplicate of %s", err, c.duplicate)
			}
			if string(after) != string(before) {
				t.Error("the zip was changed")
			}
			if left, _ := filepath.Glob(filepath.Join(dir, "*.tmp")); len(left) > 0 {
				t.Errorf("temporary files left behind: %v", left)
			}
		})
	}
}
