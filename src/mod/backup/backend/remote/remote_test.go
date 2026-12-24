package remote

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"path"
	"sort"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
)

// memFS is an FS in memory. Without atomic it cannot replace by renaming,
// like SMB; failRename makes the nth rename fail, as a crash would.
type memFS struct {
	mu         sync.Mutex
	files      map[string]*memNode
	atomic     bool
	failRename int
	renames    int
}

type memNode struct {
	data []byte
	mod  time.Time
	dir  bool
}

func newMemFS(atomic bool) *memFS {
	return &memFS{files: map[string]*memNode{"/srv": {dir: true}}, atomic: atomic}
}

func pathErr(op, p string, err error) error { return &fs.PathError{Op: op, Path: p, Err: err} }

func (m *memFS) node(p string) (*memNode, error) {
	n, ok := m.files[p]
	if !ok {
		return nil, pathErr("stat", p, fs.ErrNotExist)
	}
	return n, nil
}

func (m *memFS) Stat(_ context.Context, p string) (FileInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, err := m.node(p)
	if err != nil {
		return FileInfo{}, err
	}
	return FileInfo{Name: path.Base(p), Size: int64(len(n.data)), ModTime: n.mod, IsDir: n.dir}, nil
}

func (m *memFS) ReadDir(_ context.Context, p string) ([]FileInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, err := m.node(p)
	if err != nil {
		return nil, err
	}
	if !n.dir {
		return nil, errors.New("not a directory")
	}
	var out []FileInfo
	for name, c := range m.files {
		if path.Dir(name) == p && name != p {
			out = append(out, FileInfo{Name: path.Base(name), Size: int64(len(c.data)), ModTime: c.mod, IsDir: c.dir})
		}
	}
	return out, nil
}

func (m *memFS) Open(_ context.Context, p string, off, n int64) (io.ReadCloser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, err := m.node(p)
	if err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(f.data[off : off+n])), nil
}

func (m *memFS) parentOK(p string) error {
	parent, ok := m.files[path.Dir(p)]
	if !ok {
		return pathErr("create", p, fs.ErrNotExist)
	}
	if !parent.dir {
		return pathErr("create", p, errors.New("parent is a file"))
	}
	return nil
}

var errNameTooLong = errors.New("file name too long")

func (m *memFS) Create(_ context.Context, p string, r io.Reader, _ int64) error {
	if len(path.Base(p)) > 255 {
		return pathErr("create", p, errNameTooLong)
	}
	m.mu.Lock()
	if err := m.parentOK(p); err != nil {
		m.mu.Unlock()
		return err
	}
	n := &memNode{mod: time.Now()}
	m.files[p] = n // visible while written, as on a real server
	m.mu.Unlock()
	data, err := io.ReadAll(r)
	m.mu.Lock()
	n.data = data
	m.mu.Unlock()
	return err
}

func (m *memFS) Mkdir(_ context.Context, p string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.files[p]; ok {
		return pathErr("mkdir", p, fs.ErrExist)
	}
	if err := m.parentOK(p); err != nil {
		return err
	}
	m.files[p] = &memNode{dir: true, mod: time.Now()}
	return nil
}

func (m *memFS) Remove(_ context.Context, p string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, err := m.node(p)
	if err != nil {
		return err
	}
	if n.dir {
		return errors.New("is a directory")
	}
	delete(m.files, p)
	return nil
}

func (m *memFS) RemoveDir(_ context.Context, p string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.node(p); err != nil {
		return err
	}
	for name := range m.files {
		if path.Dir(name) == p && name != p {
			return errors.New("not empty")
		}
	}
	delete(m.files, p)
	return nil
}

func (m *memFS) Rename(_ context.Context, from, to string, replace bool) error {
	if len(path.Base(to)) > 255 {
		return pathErr("rename", to, errNameTooLong)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.renames++
	if m.failRename > 0 && m.renames == m.failRename {
		return errors.New("connection lost")
	}
	n, err := m.node(from)
	if err != nil {
		return err
	}
	if _, ok := m.files[to]; ok {
		if !replace {
			return pathErr("rename", to, fs.ErrExist)
		}
		if !m.atomic {
			return ErrCannotReplace
		}
	}
	if err := m.parentOK(to); err != nil {
		return err
	}
	delete(m.files, from)
	m.files[to] = n
	return nil
}

func (m *memFS) SetModTime(_ context.Context, p string, t time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, err := m.node(p)
	if err != nil {
		return err
	}
	n.mod = t
	return nil
}

func (m *memFS) Close() error { return nil }

func (m *memFS) names() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for name := range m.files {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

var memFeatures = Features{RangeRead: true, ModTimePrecision: time.Millisecond}

func TestConformance(t *testing.T) {
	for _, atomic := range []bool{true, false} {
		name := "AtomicReplace"
		if !atomic {
			name = "MoveAside"
		}
		t.Run(name, func(t *testing.T) {
			backendtest.RunTree(t, func(t *testing.T) backend.Tree {
				f := memFeatures
				f.AtomicReplace = atomic
				tree := NewTree(newMemFS(atomic), "/srv/backup", f)
				if err := tree.EnsureRoot(context.Background(), true); err != nil {
					t.Fatal(err)
				}
				return tree
			})
		})
	}
}

func TestEnsureRoot(t *testing.T) {
	ctx := context.Background()
	m := newMemFS(true)
	tree := NewTree(m, "/srv/a/b", memFeatures)
	if err := tree.EnsureRoot(ctx, false); err == nil {
		t.Fatalf("EnsureRoot without create succeeded on a missing folder")
	}
	if err := tree.EnsureRoot(ctx, true); err != nil {
		t.Fatalf("EnsureRoot(create): %v", err)
	}
	if fi, err := m.Stat(ctx, "/srv/a/b"); err != nil || !fi.IsDir {
		t.Fatalf("root not made: %+v, %v", fi, err)
	}
	m.files["/srv/file"] = &memNode{data: []byte("x")}
	if err := NewTree(m, "/srv/file", memFeatures).EnsureRoot(ctx, true); err == nil {
		t.Fatalf("EnsureRoot on a file succeeded")
	}
}

func TestFullPaths(t *testing.T) {
	tests := []struct {
		root, name, want string
	}{
		{"/srv/b", "x/y", "/srv/b/x/y"},
		{"/srv/b/", "x", "/srv/b/x"},
		{"/", "x", "/x"},
		{"/", "", "/"},
		{"", "x", "x"},
		{".", "", "."},
		{"home/b", "", "home/b"},
	}
	for _, tt := range tests {
		if got := NewTree(newMemFS(true), tt.root, memFeatures).full(tt.name); got != tt.want {
			t.Errorf("root %q full(%q) = %q, want %q", tt.root, tt.name, got, tt.want)
		}
	}
}

// A crash between moving the old copy aside and renaming the new one in
// leaves the name missing; the next look at it puts the old copy back.
func TestMoveAsideRecovery(t *testing.T) {
	ctx := context.Background()
	for _, how := range []string{"Stat", "Get", "ReadDir", "CleanTemp"} {
		t.Run(how, func(t *testing.T) {
			m := newMemFS(false)
			tree := NewTree(m, "/srv", memFeatures)
			if err := tree.Put(ctx, "dir/manifest", strings.NewReader("old"), 3); err != nil {
				t.Fatal(err)
			}
			// Renames of the next Put: the refused replace (1), old copy
			// aside (2), new one in (3).
			m.renames, m.failRename = 0, 3
			if err := tree.Put(ctx, "dir/manifest", strings.NewReader("new"), 3); err == nil {
				t.Fatalf("Put succeeded through a failed rename")
			}
			// The rollback renamed the old copy back: simulate the crash
			// that would have stopped it.
			m.failRename = 0
			m.mu.Lock()
			m.files["/srv/dir/manifest"+asideSuffix] = m.files["/srv/dir/manifest"]
			delete(m.files, "/srv/dir/manifest")
			m.mu.Unlock()

			switch how {
			case "Stat":
				if info, err := tree.Stat(ctx, "dir/manifest"); err != nil || info.Size != 3 {
					t.Fatalf("Stat = %+v, %v", info, err)
				}
			case "Get":
				rc, err := tree.Get(ctx, "dir/manifest", 0, -1)
				if err != nil {
					t.Fatal(err)
				}
				data, _ := io.ReadAll(rc)
				rc.Close()
				if string(data) != "old" {
					t.Fatalf("Get = %q, want the old copy", data)
				}
			case "ReadDir":
				list, err := tree.ReadDir(ctx, "dir")
				if err != nil || len(list) != 1 || list[0].Name != "dir/manifest" {
					t.Fatalf("ReadDir = %+v, %v", list, err)
				}
			case "CleanTemp":
				n, err := tree.CleanTemp(ctx, -time.Hour)
				if err != nil || n != 1 {
					t.Fatalf("CleanTemp = %d, %v", n, err)
				}
			}
			want := []string{"/srv", "/srv/dir", "/srv/dir/manifest"}
			if got := m.names(); strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("server holds %v, want %v", got, want)
			}
		})
	}
}

// A failed rename during a swap puts the old copy back at once.
func TestMoveAsideRollback(t *testing.T) {
	ctx := context.Background()
	m := newMemFS(false)
	tree := NewTree(m, "/srv", memFeatures)
	if err := tree.Put(ctx, "f", strings.NewReader("old"), 3); err != nil {
		t.Fatal(err)
	}
	m.renames, m.failRename = 0, 3
	if err := tree.Put(ctx, "f", strings.NewReader("new"), 3); err == nil {
		t.Fatalf("Put succeeded through a failed rename")
	}
	m.failRename = 0
	rc, err := tree.Get(ctx, "f", 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(rc)
	rc.Close()
	if string(data) != "old" {
		t.Fatalf("after a failed swap the file holds %q, want old", data)
	}
	if got := m.names(); len(got) != 2 {
		t.Fatalf("leftovers on the server: %v", got)
	}
}

func TestCleanTempKeepsRecent(t *testing.T) {
	ctx := context.Background()
	m := newMemFS(true)
	tree := NewTree(m, "/srv", memFeatures)
	m.files["/srv/old"+backend.TempMarker+"1"] = &memNode{mod: time.Now().Add(-48 * time.Hour)}
	m.files["/srv/new"+backend.TempMarker+"2"] = &memNode{mod: time.Now()}
	n, err := tree.CleanTemp(ctx, 24*time.Hour)
	if err != nil || n != 1 {
		t.Fatalf("CleanTemp = %d, %v, want 1", n, err)
	}
	if _, ok := m.files["/srv/new"+backend.TempMarker+"2"]; !ok {
		t.Fatalf("CleanTemp removed a write that may still be running")
	}
}

func TestSetModTimeWithoutTimes(t *testing.T) {
	ctx := context.Background()
	f := memFeatures
	f.ModTimePrecision = 0
	tree := NewTree(newMemFS(true), "/srv", f)
	if err := tree.Put(ctx, "f", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	if err := tree.SetModTime(ctx, "f", time.Now()); !errors.Is(err, ErrNoModTime) {
		t.Fatalf("SetModTime = %v, want ErrNoModTime", err)
	}
}

func TestExactReader(t *testing.T) {
	boom := errors.New("boom")
	tests := []struct {
		name    string
		r       io.Reader
		size    int64
		wantErr error
		wantN   int64
	}{
		{"exact", strings.NewReader("12345"), 5, nil, 5},
		{"empty", strings.NewReader(""), 0, nil, 0},
		{"unknown", strings.NewReader("123"), -1, nil, 3},
		{"short", strings.NewReader("123"), 5, backend.ErrSizeMismatch, 3},
		{"long", strings.NewReader("1234567"), 5, backend.ErrSizeMismatch, 5},
		{"emptyButData", strings.NewReader("1"), 0, backend.ErrSizeMismatch, 0},
		{"oneByteReads", iotest.OneByteReader(strings.NewReader("12345")), 5, nil, 5},
		{"failing", io.MultiReader(strings.NewReader("12"), iotest.ErrReader(boom)), 5, boom, 2},
		{"failingUnknown", io.MultiReader(strings.NewReader("12"), iotest.ErrReader(boom)), -1, boom, 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e := NewExactReader(tt.r, tt.size)
			_, err := io.Copy(io.Discard, e)
			if err == nil {
				err = e.Check()
			}
			if !errors.Is(err, tt.wantErr) || (tt.wantErr == nil && err != nil) {
				t.Fatalf("err = %v, want %v", err, tt.wantErr)
			}
			if tt.wantErr != nil && !errors.Is(e.Err(), tt.wantErr) {
				t.Fatalf("Err() = %v, want %v", e.Err(), tt.wantErr)
			}
			if e.Count() != tt.wantN {
				t.Fatalf("Count = %d, want %d", e.Count(), tt.wantN)
			}
		})
	}
}

// A body that is too long fails before the consumer gets its last bytes,
// so an upload with a fixed length never completes.
func TestExactReaderHoldsBackLastBytes(t *testing.T) {
	e := NewExactReader(strings.NewReader("1234567"), 5)
	got, err := io.ReadAll(io.LimitReader(e, 5))
	if len(got) == 5 || !errors.Is(err, backend.ErrSizeMismatch) {
		t.Fatalf("read %q, %v: the consumer got the whole declared length", got, err)
	}
}

func TestParseURL(t *testing.T) {
	tests := []struct {
		in   string
		want Config
		bad  bool
	}{
		{in: "sftp://alice@nas.example:2222/srv/backup", want: Config{Scheme: "sftp", Host: "nas.example", Port: 2222, User: "alice", Path: "/srv/backup"}},
		{in: "sftp://alice@nas/~/backup", want: Config{Scheme: "sftp", Host: "nas", User: "alice", Path: "backup"}},
		{in: "sftp://alice@nas/~", want: Config{Scheme: "sftp", Host: "nas", User: "alice"}},
		{in: "sftp://alice@nas/", want: Config{Scheme: "sftp", Host: "nas", User: "alice", Path: "/"}},
		{in: "SFTP://h/x?hostkey=SHA256:abc", want: Config{Scheme: "sftp", Host: "h", Path: "/x", HostKey: "SHA256:abc"}},
		{in: "smb://CORP;bob@fileserver/Backups/Laptop", want: Config{Scheme: "smb", Host: "fileserver", User: "bob", Domain: "CORP", Path: "Backups/Laptop"}},
		{in: "smb://bob@fileserver/Backups?domain=CORP", want: Config{Scheme: "smb", Host: "fileserver", User: "bob", Domain: "CORP", Path: "Backups"}},
		{in: "ftps://u@ftp.example:990/b", want: Config{Scheme: "ftps", Host: "ftp.example", Port: 990, User: "u", Path: "/b"}},
		{in: "webdavs://u@cloud.example/remote.php/dav/files/u/b/", want: Config{Scheme: "webdavs", Host: "cloud.example", User: "u", Path: "/remote.php/dav/files/u/b"}},
		{in: "s3://AKID@s3.eu-west-1.amazonaws.com/bucket/pre/fix?region=eu-west-1", want: Config{Scheme: "s3", Host: "s3.eu-west-1.amazonaws.com", User: "AKID", Path: "bucket/pre/fix", Region: "eu-west-1"}},
		{in: "s3+http://key@[::1]:9000/bucket", want: Config{Scheme: "s3+http", Host: "::1", Port: 9000, User: "key", Path: "bucket"}},
		{in: "sftp://alice:secret@nas/x", bad: true},
		{in: "gopher://nas/x", bad: true},
		{in: "smb://bob@fileserver/", bad: true},
		{in: "s3://key@endpoint/", bad: true},
		{in: "s3://endpoint/bucket", want: Config{Scheme: "s3", Host: "endpoint", Path: "bucket"}},
		{in: "sftp://nas/../etc", bad: true},
		{in: "ftp://nas:99999/x", bad: true},
		{in: "sftp://nas/x?hostkey=MD5:ab", bad: true},
	}
	for _, tt := range tests {
		got, err := ParseURL(tt.in)
		if tt.bad {
			if err == nil {
				t.Errorf("ParseURL(%q) = %+v, want an error", tt.in, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("ParseURL(%q): %v", tt.in, err)
			continue
		}
		if got != tt.want {
			t.Errorf("ParseURL(%q) = %+v, want %+v", tt.in, got, tt.want)
		}
		back, err := ParseURL(got.URL())
		if err != nil || back != got {
			t.Errorf("ParseURL(URL()) of %q = %+v, %v (URL %s)", tt.in, back, err, got.URL())
		}
	}
}

func TestIsURL(t *testing.T) {
	tests := map[string]bool{
		"sftp://h/x":       true,
		`D:\Backup`:        false,
		"/mnt/usb":         false,
		"./a://b":          false,
		"s3+http://h/b":    true,
		"relative/dir":     false,
		`C:\odd://dir`:     false,
		"webdavs://h/path": true,
	}
	for in, want := range tests {
		if got := IsURL(in); got != want {
			t.Errorf("IsURL(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestConfigAddress(t *testing.T) {
	tests := []struct {
		c    Config
		want string
	}{
		{Config{Scheme: "sftp", Host: "h"}, "h:22"},
		{Config{Scheme: "ftps", Host: "h"}, "h:21"},
		{Config{Scheme: "webdavs", Host: "h"}, "h:443"},
		{Config{Scheme: "smb", Host: "h", Port: 4445}, "h:4445"},
		{Config{Scheme: "s3+http", Host: "::1"}, "[::1]:80"},
	}
	for _, tt := range tests {
		if got := tt.c.Address(); got != tt.want {
			t.Errorf("%+v.Address() = %q, want %q", tt.c, got, tt.want)
		}
	}
	if !(Config{Scheme: "ftps", Port: 990}).ImplicitTLS() || (Config{Scheme: "ftps"}).ImplicitTLS() {
		t.Errorf("ImplicitTLS is wrong")
	}
}

func TestTLSPinning(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "ok")
	}))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0) // refused handshakes are the point
	srv.StartTLS()
	defer srv.Close()
	fp := CertFingerprint(srv.Certificate())
	get := func(c Config) error {
		tr := &http.Transport{TLSClientConfig: c.TLSConfig()}
		defer tr.CloseIdleConnections()
		resp, err := (&http.Client{Transport: tr, Timeout: 10 * time.Second}).Get(srv.URL)
		if err == nil {
			resp.Body.Close()
		}
		return err
	}
	// httptest certificates are for 127.0.0.1 and example.com.
	base := Config{Scheme: "webdavs", Host: "127.0.0.1"}

	var ce *CertificateError
	if err := get(base); !errors.As(err, &ce) || ce.Fingerprint != fp || ce.Pinned != "" {
		t.Fatalf("unpinned self-signed certificate: %v, want a CertificateError with %s", err, fp)
	}
	pinned := base
	pinned.CertPin = "SHA256:" + strings.ToUpper(fp)
	if err := get(pinned); err != nil {
		t.Fatalf("pinned certificate refused: %v", err)
	}
	wrong := base
	wrong.CertPin = strings.Repeat("ab", 32)
	if err := get(wrong); !errors.As(err, &ce) || ce.Pinned == "" {
		t.Fatalf("wrong pin: %v, want a CertificateError naming the pin", err)
	}
	if _, ok := any(base.TLSConfig()).(*tls.Config); !ok {
		t.Fatal("unreachable")
	}
}

func TestHostKeyErrorText(t *testing.T) {
	unknown := (&HostKeyError{Algorithm: "ssh-ed25519", Fingerprint: "SHA256:a"}).Error()
	changed := (&HostKeyError{Algorithm: "ssh-ed25519", Fingerprint: "SHA256:a", Expected: "SHA256:b"}).Error()
	if !strings.Contains(unknown, "not trusted yet") || !strings.Contains(changed, "changed") {
		t.Fatalf("messages: %q / %q", unknown, changed)
	}
}

// The old copy of a file with a long name is found again after a crash, too.
func TestMoveAsideLongName(t *testing.T) {
	ctx := context.Background()
	m := newMemFS(false)
	tree := NewTree(m, "/srv", memFeatures)
	name := "dir/" + strings.Repeat("n", 255)
	if err := tree.Put(ctx, name, strings.NewReader("old"), 3); err != nil {
		t.Fatal(err)
	}
	m.renames, m.failRename = 0, 3
	if err := tree.Put(ctx, name, strings.NewReader("new"), 3); err == nil {
		t.Fatal("Put succeeded through a failed rename")
	}
	m.failRename = 0
	if i, err := tree.Stat(ctx, name); err != nil || i.Size != 3 {
		t.Fatalf("the old copy was not put back: %v", err)
	}
	m.mu.Lock()
	m.files[asideName("/srv/"+name)] = m.files["/srv/"+name]
	delete(m.files, "/srv/"+name)
	m.mu.Unlock()
	rc, err := tree.Get(ctx, name, 0, -1)
	if err != nil {
		t.Fatalf("after a crash: %v", err)
	}
	data, _ := io.ReadAll(rc)
	rc.Close()
	if string(data) != "old" {
		t.Errorf("after a crash the file holds %q", data)
	}
}

// Files a backup cannot have written are left out of listings.
func TestForeignNamesAreLeftOut(t *testing.T) {
	ctx := context.Background()
	m := newMemFS(true)
	tree := NewTree(m, "/srv", memFeatures)
	if err := tree.Put(ctx, "a.txt", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{`b\c.txt`, "caf\xe9.txt", "caf\xe8.txt"} {
		m.files["/srv/"+n] = &memNode{}
	}
	list, err := tree.ReadDir(ctx, "")
	if err != nil || len(list) != 1 || list[0].Name != "a.txt" {
		t.Errorf("ReadDir = %+v, %v", list, err)
	}
}
