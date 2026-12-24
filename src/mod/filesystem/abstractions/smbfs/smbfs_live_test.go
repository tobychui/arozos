package smbfs

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tobychui/smbsrv"
	"github.com/tobychui/smbsrv/localfs"
)

// mountTestShare serves a temporary folder over SMB on this machine and
// returns the drive that mounted it, with the folder behind it.
func mountTestShare(t *testing.T) (ServerMessageBlockFileSystemAbstraction, string) {
	t.Helper()
	return mountShare(t, 0, func(s smbsrv.Share) smbsrv.Share { return s })
}

// mountShare is mountTestShare with a share that wrap may change. Requests
// that take longer than pendingAfter get an interim response first.
func mountShare(t *testing.T, pendingAfter time.Duration, wrap func(smbsrv.Share) smbsrv.Share) (ServerMessageBlockFileSystemAbstraction, string) {
	t.Helper()
	dir := t.TempDir()
	folder, err := localfs.New(localfs.Config{Name: "data", Path: dir, NoStreams: true})
	if err != nil {
		t.Fatal(err)
	}
	share := wrap(folder)
	hash := smbsrv.NTHash("test")
	backend, err := localfs.NewBackend(localfs.Options{
		Lookup: func(name string) (string, []byte, bool) { return "tester", hash, strings.EqualFold(name, "tester") },
		Shares: func(string) []smbsrv.Share { return []smbsrv.Share{share} },
	})
	if err != nil {
		t.Fatal(err)
	}
	srv, err := smbsrv.New(smbsrv.Config{
		Address: "127.0.0.1:0", ServerName: "TEST", Backend: backend,
		LoginDelay: time.Millisecond, PendingAfter: pendingAfter, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	fsa, err := NewServerMessageBlockFileSystemAbstraction("nas", "public", srv.Addr().String(), "data", "tester", "test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { fsa.Close() })
	return fsa, dir
}

// slowShare is a drive that has to wake up when a file is opened.
type slowShare struct{ smbsrv.Share }

func (s slowShare) Open(p string, flag int) (smbsrv.File, error) {
	time.Sleep(60 * time.Millisecond)
	return s.Share.Open(p, flag)
}

// The interim responses of a slow server must not fail a request.
func TestSlowServer(t *testing.T) {
	fsa, _ := mountShare(t, 5*time.Millisecond, func(s smbsrv.Share) smbsrv.Share { return slowShare{s} })
	for i := range 8 {
		name, data := "/f"+string(rune('a'+i)), bytes.Repeat([]byte("x"), 1000*i)
		if err := fsa.WriteFile(name, data, 0o644); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
		if got, err := fsa.ReadFile(name); err != nil || !bytes.Equal(got, data) {
			t.Fatalf("ReadFile: %d bytes, want %d (%v)", len(got), len(data), err)
		}
	}
}

// smallReads returns a few bytes per Read, as a network stream does.
type smallReads struct {
	r io.Reader
	n int
}

func (s smallReads) Read(p []byte) (int, error) {
	if len(p) > s.n {
		p = p[:s.n]
	}
	return s.r.Read(p)
}

func TestWriteStream(t *testing.T) {
	fsa, dir := mountTestShare(t)
	for _, size := range []int{0, 1, 5, 32767, 32768, 32769, 300000, 3 << 20} {
		body := bytes.Repeat([]byte("arozos!"), size/7+1)[:size]
		for _, step := range []int{1000, 1 << 20} {
			if err := fsa.WriteStream("/file.bin", smallReads{bytes.NewReader(body), step}, 0o644); err != nil {
				t.Fatalf("%d bytes in reads of %d: %v", size, step, err)
			}
			got, err := os.ReadFile(filepath.Join(dir, "file.bin"))
			if err != nil || !bytes.Equal(got, body) {
				t.Errorf("%d bytes in reads of %d: the server holds %d bytes (%v)", size, step, len(got), err)
			}
		}
	}
	// A shorter version leaves no tail of the longer one.
	if err := fsa.WriteStream("/file.bin", strings.NewReader("short"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "file.bin")); string(got) != "short" {
		t.Errorf("the replaced file holds %d bytes", len(got))
	}
	// The file is closed: it can be renamed and deleted right away.
	if err := fsa.Rename("/file.bin", "/other.bin"); err != nil {
		t.Errorf("rename after writing: %v", err)
	}
	if err := fsa.Remove("/other.bin"); err != nil {
		t.Errorf("remove after writing: %v", err)
	}
}

// Copying a file of the share onto the share, as File Manager does.
func TestWriteStreamFromSameShare(t *testing.T) {
	fsa, dir := mountTestShare(t)
	body := bytes.Repeat([]byte("0123456789"), 250000)
	if err := os.WriteFile(filepath.Join(dir, "a.bin"), body, 0o644); err != nil {
		t.Fatal(err)
	}
	src, err := fsa.ReadStream("/a.bin")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := fsa.WriteStream("/b.bin", src, 0o644); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "b.bin")); !bytes.Equal(got, body) {
		t.Errorf("the copy holds %d of %d bytes", len(got), len(body))
	}
}

func TestWriteStreamReportsReadErrors(t *testing.T) {
	fsa, _ := mountTestShare(t)
	broken := errors.New("the browser went away")
	err := fsa.WriteStream("/cut.bin", io.MultiReader(strings.NewReader("part"), errReader{broken}), 0o644)
	if !errors.Is(err, broken) {
		t.Errorf("got %v", err)
	}
	if err := fsa.Remove("/cut.bin"); err != nil {
		t.Errorf("remove after a failed write: %v", err)
	}
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

// Callers tell "not there" from "cannot say" by the error alone.
func TestStatMissing(t *testing.T) {
	fsa, _ := mountTestShare(t)
	for _, p := range []string{"/none.txt", "/no/such/folder/none.txt"} {
		if _, err := fsa.Stat(p); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("Stat(%q) = %v", p, err)
		}
	}
}
