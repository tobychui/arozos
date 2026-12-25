package main

import (
	"encoding/json"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/appproxy"
	"imuslab.com/arozos/mod/appstore"
)

// testAppRecords is the database of Container Apps
type testAppRecords map[string][]byte

func (s testAppRecords) NewTable(string) error { return nil }

func (s testAppRecords) Write(_ string, key string, value interface{}) error {
	content, err := json.Marshal(value)
	s[key] = content
	return err
}

func (s testAppRecords) Read(_ string, key string, assignee interface{}) error {
	return json.Unmarshal(s[key], assignee)
}

func (s testAppRecords) Delete(_ string, key string) error {
	delete(s, key)
	return nil
}

func (s testAppRecords) ListTable(string) ([][][]byte, error) {
	return [][][]byte{}, nil
}

func TestPublishStoreApp(t *testing.T) {
	previous := appProxyManager
	defer func() { appProxyManager = previous }()
	appProxyManager = nil
	listing := appstore.Listing{Stack: "ghost", Title: "Ghost Blog", Image: "ghost:5", Icon: []byte("\x89PNG\r\n\x1a\nxxxxxxxx"),
		Web: appstore.WebPage{Port: 8443, Path: "/admin?a=1", Secure: true}, Groups: []string{"family"}, User: "admin"}
	if err := publishStoreApp(listing); err == nil {
		t.Errorf("published without Container Apps")
	}

	manager, err := appproxy.NewManager(appproxy.Options{Store: testAppRecords{}, SelfPort: 8080, IconDir: filepath.Join(t.TempDir(), "icons")})
	if err != nil {
		t.Fatal(err)
	}
	appProxyManager = manager
	if err := publishStoreApp(listing); err != nil {
		t.Fatal(err)
	}
	app, ok := manager.Get("ghost-blog")
	if !ok || app.Target != "127.0.0.1:8443" || !app.TargetTLS || app.StartPath != "/admin?a=1" || app.Mode != appproxy.ModeDirect ||
		app.Trusted || !app.RequireLogin || app.Stack != "ghost" || strings.Join(app.AllowedGroups, ",") != "family" ||
		!strings.HasPrefix(app.Icon, "system/appproxy/icon?slug=ghost-blog") {
		t.Errorf("app = %+v", app)
	}

	//A second app with the same name, too long and without an icon
	listing.Stack, listing.Title, listing.Icon = "other", strings.Repeat("\u8a18", 40), nil
	if err := publishStoreApp(listing); err != nil {
		t.Fatal(err)
	}
	if app, ok = manager.Get("app"); !ok || app.Icon != "" || len(app.Name) > 64 {
		t.Errorf("app = %+v", app)
	}

	unpublishStack("ghost")
	if _, ok := manager.Get("ghost-blog"); ok || manager.Count() != 1 {
		t.Errorf("the app of the deleted stack is still there")
	}
}

func TestAbsolutePath(t *testing.T) {
	if got := absolutePath("x"); !filepath.IsAbs(got) || filepath.Base(got) != "x" {
		t.Errorf("got %q", got)
	}
}

func TestDockerEngineArchitecture(t *testing.T) {
	answer, questions := "", 0
	architecture := dockerEngineArchitecture(func() string {
		questions++
		return answer
	})

	//An engine that is still starting does not answer
	if got := architecture(); got != runtime.GOARCH {
		t.Errorf("without an answer: %q, want the host's %q", got, runtime.GOARCH)
	}
	answer = "riscv64"
	for i := 0; i < 3; i++ {
		if got := architecture(); got != "riscv64" {
			t.Errorf("got %q", got)
		}
	}
	if questions != 2 {
		t.Errorf("asked %d times, want 2", questions)
	}
}
