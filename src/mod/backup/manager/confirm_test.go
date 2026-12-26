package manager

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/webdav"

	"imuslab.com/arozos/mod/backup/backend/remote"
)

// startSpy is a WebDAV server that takes any account and keeps the
// passwords it was sent.
func startSpy(t *testing.T) (remote.Config, func() []string) {
	t.Helper()
	dav := &webdav.Handler{FileSystem: webdav.Dir(t.TempDir()), LockSystem: webdav.NewMemLS()}
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, pass, ok := r.BasicAuth()
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mu.Lock()
		seen = append(seen, pass)
		mu.Unlock()
		dav.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	c := remote.Config{Scheme: "webdav", Host: host, User: davUser, Path: "/"}
	fmt.Sscan(port, &c.Port)
	return c, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), seen...)
	}
}

func TestSavedPasswordNeedsConfirmingForNewAddress(t *testing.T) {
	cases := []struct {
		name    string
		confirm func(e *env, id string, moved remote.Config) // before the edit
		by      string
		sent    bool // the saved password reaches the new address
	}{
		{name: "not confirmed", by: "alice"},
		{name: "confirmed", by: "alice", sent: true, confirm: func(e *env, id string, moved remote.Config) {
			e.m.ConfirmMove("alice", id, moved)
		}},
		{name: "an administrator, not confirmed", by: "admin"},
		{name: "confirmed by somebody else", by: "admin", confirm: func(e *env, id string, moved remote.Config) {
			e.m.ConfirmMove("alice", id, moved)
		}},
		{name: "another address confirmed", by: "alice", confirm: func(e *env, id string, moved remote.Config) {
			moved.Port++
			e.m.ConfirmMove("alice", id, moved)
		}},
		{name: "another remote confirmed", by: "alice", confirm: func(e *env, id string, moved remote.Config) {
			e.m.ConfirmMove("alice", id+"x", moved)
		}},
		{name: "confirmation expired", by: "alice", confirm: func(e *env, id string, moved remote.Config) {
			e.m.ConfirmMove("alice", id, moved)
			e.clk.add(confirmFor + time.Second)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t)
			cfg, _, _ := startDAV(t, false)
			r := e.addRemote("alice", "Cloud", cfg, davPass, false, 0)
			moved, seen := startSpy(t)
			moved.Path = cfg.Path
			if c.confirm != nil {
				c.confirm(e, r.ID, moved)
			}
			edit := r.Remote
			edit.Config = moved
			_, err := e.m.UpdateRemote(context.Background(), c.by, edit, nil)
			if c.sent {
				if err != nil {
					t.Fatalf("UpdateRemote: %v", err)
				}
			} else if !errors.Is(err, ErrConfirmPassword) {
				t.Fatalf("UpdateRemote = %v, want ErrConfirmPassword", err)
			}
			if got := len(seen()) > 0; got != c.sent {
				t.Fatalf("the password reached the new address = %v, want %v", got, c.sent)
			}
			if kept, _ := e.m.Remote(r.ID, "alice"); (kept.Config.Port == moved.Port) != c.sent {
				t.Fatalf("saved port %d after the edit", kept.Config.Port)
			}
		})
	}
}

func TestTestRemoteNeedsConfirmingForNewAddress(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	cfg, _, _ := startDAV(t, false)
	r := e.addRemote("alice", "Cloud", cfg, davPass, false, 0)
	moved, seen := startSpy(t)

	res := e.m.TestRemote(ctx, "alice", r.ID, moved, remote.Secret{})
	if !res.Confirm || res.OK {
		t.Fatalf("TestRemote of a new address = %+v", res)
	}
	if len(seen()) != 0 {
		t.Fatal("the saved password was sent before it was confirmed")
	}
	// A password typed in the form is the user's to send wherever they like.
	if res := e.m.TestRemote(ctx, "alice", r.ID, moved, remote.Secret{Password: "typed"}); !res.OK || res.Confirm {
		t.Fatalf("TestRemote with a typed password = %+v", res)
	}
	for _, p := range seen() {
		if p != "typed" {
			t.Fatal("the saved password was sent with a typed one")
		}
	}
	e.m.ConfirmMove("alice", r.ID, moved)
	if res := e.m.TestRemote(ctx, "alice", r.ID, moved, remote.Secret{}); !res.OK || res.Confirm {
		t.Fatalf("confirmed TestRemote = %+v", res)
	}
}

func TestNeedsConfirm(t *testing.T) {
	e := newEnv(t)
	cfg, _, _ := startDAV(t, false)
	saved := e.addRemote("alice", "Cloud", cfg, davPass, false, 0).Remote
	open := saved
	open.ID = "nosecret"
	named := saved
	named.Config.Host = "nas.example.com"

	cases := []struct {
		name string
		old  Remote
		edit func(*remote.Config)
		want bool
	}{
		{"unchanged", saved, func(c *remote.Config) {}, false},
		{"another folder", saved, func(c *remote.Config) { c.Path = "/elsewhere" }, false},
		{"another account", saved, func(c *remote.Config) { c.User = "other" }, false},
		{"the host in capitals", named, func(c *remote.Config) { c.Host = strings.ToUpper(c.Host) }, false},
		{"the usual port written out", func() Remote { r := named; r.Config.Port = 0; return r }(), func(c *remote.Config) { c.Port = 80 }, false},
		{"another host", saved, func(c *remote.Config) { c.Host = "evil.example.com" }, true},
		{"another port", saved, func(c *remote.Config) { c.Port++ }, true},
		{"another protocol", saved, func(c *remote.Config) { c.Scheme = "webdavs" }, true},
		{"no saved password", open, func(c *remote.Config) { c.Host = "evil.example.com" }, false},
	}
	for _, c := range cases {
		cfg := c.old.Config
		c.edit(&cfg)
		if got := e.m.needsConfirm("alice", c.old, cfg); got != c.want {
			t.Errorf("%s: needsConfirm = %v, want %v", c.name, got, c.want)
		}
	}
}
