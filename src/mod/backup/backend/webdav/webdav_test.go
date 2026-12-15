package webdav

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/webdav"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

const (
	testUser     = "backup"
	testPassword = "correct horse"
)

// startServer runs golang.org/x/net/webdav over memory behind Basic auth.
func startServer(t *testing.T, useTLS bool) (remote.Config, *httptest.Server) {
	t.Helper()
	dav := &webdav.Handler{FileSystem: webdav.NewMemFS(), LockSystem: webdav.NewMemLS()}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != testUser || p != testPassword {
			w.Header().Set("WWW-Authenticate", `Basic realm="test"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		dav.ServeHTTP(w, r)
	})
	srv := httptest.NewUnstartedServer(h)
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	scheme := "webdav"
	if useTLS {
		srv.StartTLS()
		scheme = "webdavs"
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	c := remote.Config{Scheme: scheme, Host: host, User: testUser, Path: "/dav/backups/laptop"}
	fmt.Sscan(port, &c.Port)
	return c, srv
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
		cfg, _ := startServer(t, false)
		return openTree(t, cfg)
	})
}

func TestTLS(t *testing.T) {
	cfg, srv := startServer(t, true)
	ctx := context.Background()
	_, err := Open(ctx, cfg, remote.Secret{Password: testPassword}, remote.Options{})
	var ce *remote.CertificateError
	if !errors.As(err, &ce) {
		t.Fatalf("self-signed certificate: %v, want a CertificateError", err)
	}
	cfg.CertPin = remote.CertFingerprint(srv.Certificate())
	if ce.Fingerprint != cfg.CertPin {
		t.Fatalf("fingerprint %s, want %s", ce.Fingerprint, cfg.CertPin)
	}
	tree := openTree(t, cfg)
	if err := tree.Put(ctx, "a", strings.NewReader("over https"), 10); err != nil {
		t.Fatalf("Put over HTTPS: %v", err)
	}
}

func TestAuth(t *testing.T) {
	cfg, _ := startServer(t, false)
	if _, err := Open(context.Background(), cfg, remote.Secret{Password: "wrong"}, remote.Options{}); !errors.Is(err, remote.ErrAuth) {
		t.Fatalf("wrong password: %v, want ErrAuth", err)
	}
}

func TestNoModTime(t *testing.T) {
	cfg, _ := startServer(t, false)
	tree := openTree(t, cfg)
	if p := tree.Capabilities().ModTimePrecision; p != 0 {
		t.Fatalf("precision = %v, want 0", p)
	}
	ctx := context.Background()
	if err := tree.Put(ctx, "f", strings.NewReader("x"), 1); err != nil {
		t.Fatal(err)
	}
	if err := tree.SetModTime(ctx, "f", time.Now()); !errors.Is(err, remote.ErrNoModTime) {
		t.Fatalf("SetModTime = %v, want ErrNoModTime", err)
	}
}

// Names that need escaping in a URL survive the round trip.
func TestEscapedNames(t *testing.T) {
	cfg, _ := startServer(t, false)
	tree := openTree(t, cfg)
	ctx := context.Background()
	names := []string{"with space", "per%cent", "q?mark", "hash#tag", "日本語", "a+b"}
	for _, n := range names {
		if err := tree.Put(ctx, "e/"+n, strings.NewReader(n), int64(len(n))); err != nil {
			t.Fatalf("Put(%q): %v", n, err)
		}
	}
	list, err := tree.ReadDir(ctx, "e")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, e := range list {
		got[e.Name] = true
	}
	for _, n := range names {
		if !got["e/"+n] {
			t.Errorf("ReadDir lost %q: %v", n, got)
		}
		rc, err := tree.Get(ctx, "e/"+n, 0, -1)
		if err != nil {
			t.Fatalf("Get(%q): %v", n, err)
		}
		data, _ := io.ReadAll(rc)
		rc.Close()
		if string(data) != n {
			t.Errorf("Get(%q) = %q", n, data)
		}
	}
}

// A redirect is not followed: it would carry the password elsewhere.
func TestNoRedirect(t *testing.T) {
	srv := httptest.NewServer(http.RedirectHandler("http://example.com/", http.StatusFound))
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	cfg := remote.Config{Scheme: "webdav", Host: host, User: testUser, Path: "/x"}
	fmt.Sscan(port, &cfg.Port)
	_, err := Open(context.Background(), cfg, remote.Secret{Password: testPassword}, remote.Options{})
	if err == nil || !strings.Contains(err.Error(), "redirects") {
		t.Fatalf("Open = %v, want a redirect error", err)
	}
}
