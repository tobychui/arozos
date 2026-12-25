package smb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/tobychui/smbsrv"
	"github.com/tobychui/smbsrv/localfs"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

const (
	testUser     = "backup"
	testPassword = "correct horse"
)

// startServer serves a temporary folder as the share "data" with smbsrv,
// a server written apart from the client, so a mistake cannot hide by being
// made the same way on both ends.
func startServer(t *testing.T) remote.Config {
	t.Helper()
	return serve(t, 0, func(s smbsrv.Share) smbsrv.Share { return s })
}

// serve is startServer with a share that wrap may change. Requests that take
// longer than pendingAfter get an interim response first.
func serve(t *testing.T, pendingAfter time.Duration, wrap func(smbsrv.Share) smbsrv.Share) remote.Config {
	t.Helper()
	folder, err := localfs.New(localfs.Config{Name: "data", Path: t.TempDir(), NoStreams: true})
	if err != nil {
		t.Fatal(err)
	}
	share := wrap(folder)
	hash := smbsrv.NTHash(testPassword)
	be, err := localfs.NewBackend(localfs.Options{
		Lookup: func(name string) (string, []byte, bool) {
			if strings.EqualFold(name, testUser) {
				return testUser, hash, true
			}
			return "", nil, false
		},
		Shares: func(string) []smbsrv.Share { return []smbsrv.Share{share} },
	})
	if err != nil {
		t.Fatal(err)
	}
	srv, err := smbsrv.New(smbsrv.Config{
		Address:      "127.0.0.1:0",
		ServerName:   "AROZTEST",
		Backend:      be,
		LoginDelay:   time.Millisecond,
		PendingAfter: pendingAfter,
		Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	host, port, _ := net.SplitHostPort(srv.Addr().String())
	c := remote.Config{Scheme: "smb", Host: host, User: testUser, Path: "data/backups/laptop"}
	fmt.Sscan(port, &c.Port)
	return c
}

func openTree(t *testing.T, cfg remote.Config) *remote.Tree {
	t.Helper()
	tree, err := Open(context.Background(), cfg, remote.Secret{Password: testPassword}, remote.Options{Timeout: 10 * time.Second})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { tree.Close() })
	if err := tree.EnsureRoot(context.Background(), true); err != nil {
		t.Fatalf("EnsureRoot: %v", err)
	}
	return tree
}

func TestConformance(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree {
		return openTree(t, startServer(t))
	})
}

// slowShare is a drive that has to wake up for some requests.
type slowShare struct {
	smbsrv.Share
	delay time.Duration
}

func (s slowShare) Open(p string, flag int) (smbsrv.File, error) {
	time.Sleep(s.delay)
	return s.Share.Open(p, flag)
}

func (s slowShare) Rename(from, to string) error {
	time.Sleep(s.delay)
	return s.Share.Rename(from, to)
}

// A server that insists on signing sends unsigned interim responses while a
// request takes long. They must not fail it.
func TestSlowServer(t *testing.T) {
	tree := openTree(t, serve(t, 5*time.Millisecond, func(s smbsrv.Share) smbsrv.Share {
		return slowShare{Share: s, delay: 60 * time.Millisecond}
	}))
	ctx := context.Background()
	// Many in a row, so credits lost with an interim response would show.
	for i := range 12 {
		name, data := fmt.Sprintf("d/%d", i), strings.Repeat("x", 1000*i)
		if err := tree.Put(ctx, name, strings.NewReader(data), int64(len(data))); err != nil {
			t.Fatalf("Put %s: %v", name, err)
		}
		if err := tree.Rename(ctx, name, name+".moved"); err != nil {
			t.Fatalf("Rename %s: %v", name, err)
		}
		r, err := tree.Get(ctx, name+".moved", 0, -1)
		if err != nil {
			t.Fatalf("Get %s: %v", name, err)
		}
		got, err := io.ReadAll(r)
		r.Close()
		if err != nil || string(got) != data {
			t.Fatalf("%s came back with %d bytes, want %d (%v)", name, len(got), len(data), err)
		}
	}
}

func TestShareRoot(t *testing.T) {
	cfg := startServer(t)
	cfg.Path = "data"
	tree := openTree(t, cfg)
	ctx := context.Background()
	if err := tree.Put(ctx, "top", strings.NewReader("x"), 1); err != nil {
		t.Fatalf("Put at the share root: %v", err)
	}
	list, err := tree.ReadDir(ctx, "")
	if err != nil || len(list) != 1 || list[0].Name != "top" {
		t.Fatalf("ReadDir(root) = %+v, %v", list, err)
	}
}

func TestLoginErrors(t *testing.T) {
	cfg := startServer(t)
	ctx := context.Background()
	if _, err := Open(ctx, cfg, remote.Secret{Password: "wrong"}, remote.Options{}); !errors.Is(err, remote.ErrAuth) {
		t.Fatalf("wrong password: %v, want ErrAuth", err)
	}
	cfg.Path = "nosuchshare/x"
	_, err := Open(ctx, cfg, remote.Secret{Password: testPassword}, remote.Options{})
	if err == nil || !strings.Contains(err.Error(), "no share named") {
		t.Fatalf("missing share: %v", err)
	}
}

// Times survive at the precision the mirror relies on.
func TestModTime(t *testing.T) {
	tree := openTree(t, startServer(t))
	ctx := context.Background()
	when := time.Date(2021, 6, 7, 8, 9, 10, 123456700, time.UTC)
	if err := tree.Put(ctx, "f", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	if err := tree.SetModTime(ctx, "f", when); err != nil {
		t.Fatal(err)
	}
	info, err := tree.Stat(ctx, "f")
	if err != nil {
		t.Fatal(err)
	}
	if d := info.ModTime.Sub(when); d < -time.Second || d > time.Second {
		t.Fatalf("ModTime = %v, want %v", info.ModTime, when)
	}
}
