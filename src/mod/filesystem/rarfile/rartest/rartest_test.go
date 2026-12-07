package rartest

import (
	"bytes"
	"io"
	"testing"

	"github.com/nwaples/rardecode/v2"
)

// The decoder must accept what Build writes, data and checksum included.
func TestBuildIsReadByTheDecoder(t *testing.T) {
	files := []File{
		{Name: "docs", Dir: true},
		{Name: "docs/a.txt", Data: []byte("alpha")},
		{Name: "empty.txt"},
	}
	r, err := rardecode.NewReader(bytes.NewReader(Build(files...)))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	for _, want := range files {
		h, err := r.Next()
		if err != nil {
			t.Fatalf("next: %v", err)
		}
		if h.Name != want.Name || h.IsDir != want.Dir {
			t.Errorf("entry = %q (dir %v), want %q (dir %v)", h.Name, h.IsDir, want.Name, want.Dir)
		}
		got, err := io.ReadAll(r)
		if err != nil {
			t.Fatalf("read %s: %v", want.Name, err)
		}
		if !bytes.Equal(got, want.Data) {
			t.Errorf("%s holds %q, want %q", want.Name, got, want.Data)
		}
	}
	if _, err := r.Next(); err != io.EOF {
		t.Errorf("after the last entry: %v, want EOF", err)
	}
}
