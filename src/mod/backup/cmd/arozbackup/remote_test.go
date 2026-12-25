package main

import (
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"golang.org/x/net/webdav"
)

// serveDAV shares a folder over WebDAV behind a password, as a NAS would.
func serveDAV(t *testing.T, dir string, readOnly bool) string {
	t.Helper()
	dav := &webdav.Handler{FileSystem: webdav.Dir(dir), LockSystem: webdav.NewMemLS()}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != "nas" || p != "nas password" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if readOnly && r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != "PROPFIND" && r.Method != http.MethodOptions {
			t.Errorf("a read-only command sent %s %s", r.Method, r.URL.Path)
			http.Error(w, "read only", http.StatusForbidden)
			return
		}
		dav.ServeHTTP(w, r)
	}))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.Start()
	t.Cleanup(srv.Close)
	return "webdav://nas@" + strings.TrimPrefix(srv.URL, "http://") + "/"
}

// The read-only commands work on a backup on a server and send nothing but
// reads.
func TestRemoteLocation(t *testing.T) {
	noPrompt(t)
	useUTC(t)
	loc := serveDAV(t, fixture(t, "plain"), true)

	t.Setenv(envTargetPassword, "")
	if code, _, errOut := runCLI("info", loc); code != exitFailed || !strings.Contains(errOut, envTargetPassword) {
		t.Fatalf("info without a password = %d %q", code, errOut)
	}
	t.Setenv(envTargetPassword, "wrong")
	if code, _, errOut := runCLI("info", loc); code != exitFailed || !strings.Contains(errOut, "password") {
		t.Fatalf("info with a wrong password = %d %q", code, errOut)
	}
	t.Setenv(envTargetPassword, "nas password")
	code, out, errOut := runCLI("info", loc)
	if code != exitOK || !strings.Contains(out, "versioned") {
		t.Fatalf("info = %d %q %q", code, out, errOut)
	}
	if code, out, errOut := runCLI("snapshots", loc); code != exitOK || strings.Count(out, "\n") < 2 {
		t.Fatalf("snapshots = %d %q %q", code, out, errOut)
	}
	if code, _, errOut := runCLI("check", loc); code != exitOK {
		t.Fatalf("check = %d %q", code, errOut)
	}
	// WebDAV keeps no times, so a mirror backup cannot live there, but a
	// repository is fine; mirror commands say why they cannot run.
	if code, _, errOut := runCLI("mirror", "verify", loc); code == exitOK || !strings.Contains(errOut, "not a mirror") {
		t.Fatalf("mirror verify on a repository = %d %q", code, errOut)
	}
}
