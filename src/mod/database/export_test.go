package database

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestOpenedAndExport(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "live.db")
	d, err := NewDatabase(file, false)
	if err != nil {
		t.Fatal(err)
	}
	if got := Opened(filepath.Join(dir, ".", "live.db")); got != d {
		t.Fatalf("Opened = %p, want %p", got, d)
	}
	if Opened(filepath.Join(dir, "other.db")) != nil {
		t.Fatal("a file that is not open was found")
	}
	if err := d.NewTable("t"); err != nil {
		t.Fatal(err)
	}
	if err := d.Write("t", "k", "value"); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	n, err := d.Export(&buf)
	if err != nil || n != int64(buf.Len()) || n == 0 {
		t.Fatalf("Export = %d, %v (%d bytes written)", n, err, buf.Len())
	}
	copyFile := filepath.Join(dir, "copy.db")
	if err := os.WriteFile(copyFile, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := NewDatabase(copyFile, true)
	if err != nil {
		t.Fatal(err)
	}
	var v string
	if err := c.Read("t", "k", &v); err != nil || v != "value" {
		t.Errorf("the copy holds %q, %v", v, err)
	}
	c.Close()

	d.Close()
	if Opened(file) != nil {
		t.Error("a closed database is still listed")
	}
}
