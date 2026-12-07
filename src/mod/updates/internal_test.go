package updates

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestExtractTarGzStaysInDestination(t *testing.T) {
	cases := []struct {
		name     string
		entry    string
		inside   string // where it lands below the destination, "" when skipped
		isFolder bool
	}{
		{"file", "web/a.txt", "web/a.txt", false},
		{"folder", "web/sub/", "web/sub", true},
		{"file leaving the destination", "../escaped.txt", "", false},
		{"folder leaving the destination", "../made/", "", true},
		{"sibling of the destination", "../updates-other/escaped.txt", "", false},
		{"backslashes", `..\escaped.txt`, "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			dest := filepath.Join(root, "updates")
			for _, folder := range []string{filepath.Join(dest, "web"), filepath.Join(root, "updates-other")} {
				if err := os.MkdirAll(folder, 0755); err != nil {
					t.Fatalf("mkdir: %v", err)
				}
			}

			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			w := tar.NewWriter(gz)
			header := &tar.Header{Name: c.entry, Typeflag: tar.TypeReg, Mode: 0644, Size: 4}
			if c.isFolder {
				header.Typeflag, header.Size = tar.TypeDir, 0
			}
			w.WriteHeader(header)
			if !c.isFolder {
				io.WriteString(w, "data")
			}
			w.Close()
			gz.Close()

			if err := extractTarGz(&buf, dest, func(int, float64, string) {}); err != nil {
				t.Fatalf("extractTarGz: %v", err)
			}
			for _, outside := range []string{"escaped.txt", "made", "updates-other/escaped.txt"} {
				if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(outside))); !os.IsNotExist(err) {
					t.Errorf("written outside the destination: %s", outside)
				}
			}
			if c.inside != "" {
				if _, err := os.Stat(filepath.Join(dest, filepath.FromSlash(c.inside))); err != nil {
					t.Errorf("missing %s: %v", c.inside, err)
				}
			}
		})
	}
}
