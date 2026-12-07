package filesystem

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// hostileNames try to leave <root>/a/b/out for <root>/a/b and for a sibling of
// the destination. Names ending in "/" are folders.
var hostileNames = []string{
	"good.txt",
	"docs/",
	"docs/ok.txt",
	"../escaped1.txt",
	"docs/../../escaped2.txt",
	"../out-sibling/escaped3.txt",
	"../made/",
	`..\escaped4.txt`,
}

// extractedByAll is what a hostile archive of hostileNames leaves in out.
var extractedByAll = map[string]string{"good.txt": "good.txt", "docs/ok.txt": "docs/ok.txt"}

func hostileZipFile(t *testing.T, file string) {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, name := range hostileNames {
		out, err := w.Create(name)
		if err != nil {
			t.Fatalf("zip entry %s: %v", name, err)
		}
		if !strings.HasSuffix(name, "/") {
			io.WriteString(out, name)
		}
	}
	w.Close()
	if err := os.WriteFile(file, buf.Bytes(), 0644); err != nil {
		t.Fatalf("write zip: %v", err)
	}
}

func hostileTarGz() []byte {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	w := tar.NewWriter(gz)
	for _, name := range hostileNames {
		if strings.HasSuffix(name, "/") {
			w.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeDir, Mode: 0755})
			continue
		}
		w.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0644, Size: int64(len(name))})
		io.WriteString(w, name)
	}
	w.Close()
	gz.Close()
	return buf.Bytes()
}

// listTree maps every path below dir to its content, folders to "/".
func listTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || p == dir {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		if info.IsDir() {
			tree[filepath.ToSlash(rel)] = "/"
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		tree[filepath.ToSlash(rel)] = string(data)
		return nil
	})
	return tree
}

func TestExtractionStaysInDestination(t *testing.T) {
	cases := []struct {
		name    string
		extract func(t *testing.T, root, dest string) error
	}{
		{"Unzip", func(t *testing.T, root, dest string) error {
			hostileZipFile(t, filepath.Join(root, "evil.zip"))
			return Unzip(filepath.Join(root, "evil.zip"), dest)
		}},
		{"ArozUnzipFileWithProgress", func(t *testing.T, root, dest string) error {
			hostileZipFile(t, filepath.Join(root, "evil.zip"))
			last, total := 0, 0
			err := ArozUnzipFileWithProgress([]string{filepath.Join(root, "evil.zip")}, dest, func(_ string, current int, all int, _ float64) int {
				last, total = current, all
				return FsOpr_Continue
			})
			// Skipped entries still count, so the task reaches 100%
			if last != len(hostileNames) || total != len(hostileNames) {
				t.Errorf("last progress = %d / %d, want %d / %d", last, total, len(hostileNames), len(hostileNames))
			}
			return err
		}},
		{"ExtractTarGzipByStream", func(t *testing.T, root, dest string) error {
			if err := os.MkdirAll(dest, 0755); err != nil {
				return err
			}
			return ExtractTarGzipByStream(dest, bytes.NewReader(hostileTarGz()), true)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			for _, folder := range []string{"a/b/out-sibling", "cwd"} {
				if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(folder)), 0755); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
			}
			// A folder created relative to the working directory shows up here
			previous, err := os.Getwd()
			if err != nil {
				t.Fatalf("getwd: %v", err)
			}
			if err := os.Chdir(filepath.Join(root, "cwd")); err != nil {
				t.Fatalf("chdir: %v", err)
			}
			defer os.Chdir(previous)

			if err := c.extract(t, root, filepath.Join(root, "a", "b", "out")); err != nil {
				t.Errorf("extract: %v", err)
			}

			got := map[string]string{}
			for name, content := range listTree(t, root) {
				switch {
				case name == "evil.zip" || name == "cwd" || name == "a" || name == "a/b" || name == "a/b/out" || name == "a/b/out-sibling":
				case strings.HasPrefix(name, "a/b/out/"):
					if content != "/" {
						got[strings.TrimPrefix(name, "a/b/out/")] = content
					}
				default:
					t.Errorf("written outside the destination: %s = %q", name, content)
				}
			}
			if !reflect.DeepEqual(got, extractedByAll) {
				t.Errorf("extracted %v, want %v", got, extractedByAll)
			}
		})
	}
}
