package appproxy

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
)

func directEndpoint(slug string, target string, start string) Endpoint {
	return Endpoint{Slug: slug, Name: slug, Target: target, StartPath: start, Mode: ModeDirect, RequireLogin: true}
}

func TestDirectModeSettings(t *testing.T) {
	ep := directEndpoint("ghost", "127.0.0.1:8081", " admin ")
	ep.Trusted, ep.RootRedirect, ep.RewriteRoot, ep.AllowFraming = true, true, true, true
	ep.Hostname, ep.OpenIn = "ghost.example.com", OpenInFloat
	if err := ep.Normalize(8080); err != nil {
		t.Fatal(err)
	}
	if ep.Trusted || ep.RootRedirect || ep.RewriteRoot || ep.AllowFraming || ep.Hostname != "" || ep.OpenIn != OpenInTab || ep.StartPath != "/admin" {
		t.Errorf("endpoint = %+v", ep)
	}
	ep = directEndpoint("self", "localhost:8080", "")
	if err := ep.Normalize(8080); err == nil {
		t.Errorf("ArozOS itself was accepted")
	}
}

func TestNormalizeStartPath(t *testing.T) {
	good := map[string]string{
		"": "", "/": "", " / ": "", "admin": "/admin", "/vnc.html?resize=remote&autoconnect=1": "/vnc.html?resize=remote&autoconnect=1",
		"/#/login": "/#/login",
	}
	for start, want := range good {
		if got, err := normalizeStartPath(start); err != nil || got != want {
			t.Errorf("normalizeStartPath(%q) = %q, %v, want %q", start, got, err, want)
		}
	}
	for _, start := range []string{"//evil.example", "/a b", "/\\evil.example", "/a\nb", "/\"x", "/%zz", "/<x>", "/" + strings.Repeat("a", maxStartPath)} {
		if got, err := normalizeStartPath(start); err == nil {
			t.Errorf("normalizeStartPath(%q) = %q", start, got)
		}
	}
}

func TestDirectOrigin(t *testing.T) {
	tests := []struct {
		target, host, want string
		tls                bool
	}{
		{"127.0.0.1:8081", "nas.local:8080", "http://nas.local:8081", false},
		{"localhost:8443", "nas.local", "https://nas.local:8443", true},
		{"127.0.0.1:8081", "[fd00::1]:8080", "http://[fd00::1]:8081", false},
		{"192.168.1.9:3000", "nas.local:8080", "http://192.168.1.9:3000", false},
	}
	for _, test := range tests {
		ep := Endpoint{Target: test.target, TargetTLS: test.tls}
		if got := ep.DirectOrigin(test.host); got != test.want {
			t.Errorf("DirectOrigin(%q) of %s = %q, want %q", test.host, test.target, got, test.want)
		}
	}
}

func TestDirectModeRedirects(t *testing.T) {
	m := newTestManager(t, nil)
	ep := directEndpoint("ghost", "127.0.0.1:8081", "/start?a=1")
	ep.AllowedGroups = []string{"users"}
	if _, err := m.Save(ep, true, "admin", ""); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		path, user, want string
		code             int
	}{
		{"/app/ghost/", "alice", "http://nas.local:8081/start?a=1", http.StatusFound},
		{"/app/ghost/start?a=1", "alice", "http://nas.local:8081/start?a=1", http.StatusFound},
		{"/app/ghost/post/5?x=y", "alice", "http://nas.local:8081/post/5?x=y", http.StatusFound},
		{"/app/ghost/files/a%23b", "alice", "http://nas.local:8081/files/a%23b", http.StatusFound},
		{"/app/ghost/what%3F%20now?q=%23", "alice", "http://nas.local:8081/what%3F%20now?q=%23", http.StatusFound},
		{"/app/ghost/a%2Fb", "alice", "http://nas.local:8081/a%2Fb", http.StatusFound},
		{"/app/ghost/%2Fevil.example/", "alice", "http://nas.local:8081/%2Fevil.example/", http.StatusFound},
		{"/app/ghost//evil.example/", "alice", "http://nas.local:8081/", http.StatusFound},
		{"/app/ghost/", "bob", "", http.StatusForbidden},
	}
	for _, test := range tests {
		r := httptest.NewRequest("GET", "http://nas.local:8080"+test.path, nil)
		r.Header.Set("X-Test-User", test.user)
		w := httptest.NewRecorder()
		if !m.HandleRequest(w, r) {
			t.Errorf("%s: not handled", test.path)
		}
		if got := w.Header().Get("Location"); w.Code != test.code || got != test.want {
			t.Errorf("%s as %s: %d %q, want %d %q", test.path, test.user, w.Code, got, test.code, test.want)
		}
	}
	//Without a login the page of the app is not named
	r := httptest.NewRequest("GET", "http://nas.local:8080/app/ghost/", nil)
	r.Header.Set("Accept", "text/html")
	w := httptest.NewRecorder()
	m.HandleRequest(w, r)
	if strings.Contains(w.Header().Get("Location"), "8081") {
		t.Errorf("anonymous visitor sent to %q", w.Header().Get("Location"))
	}
}

func TestEntryPathOfOtherModes(t *testing.T) {
	ep := pathEndpoint("vnc", "127.0.0.1:6080")
	ep.StartPath = "/vnc.html?a=1"
	if got := toAppInfo(ep).URL; got != "app/vnc/vnc.html?a=1" {
		t.Errorf("URL = %q", got)
	}
	if got := toAppInfo(pathEndpoint("plain", "127.0.0.1:1")).URL; got != "app/plain/" {
		t.Errorf("URL = %q", got)
	}
}

func TestStackOfAnApp(t *testing.T) {
	m := newTestManager(t, nil)
	ep := directEndpoint("ghost", "127.0.0.1:8081", "")
	ep.Stack = "ghost-stack"
	if _, err := m.Save(ep, true, "admin", ""); err != nil {
		t.Fatal(err)
	}
	//An edit by an administrator does not know about it
	ep.Stack = ""
	if saved, err := m.Save(ep, false, "admin", ""); err != nil || saved.Stack != "ghost-stack" {
		t.Errorf("saved = %+v, %v", saved, err)
	}
	if apps := m.StackApps("ghost-stack"); len(apps) != 1 || apps[0] != "ghost" {
		t.Errorf("apps = %v", apps)
	}
	if apps := m.StackApps(""); len(apps) != 0 {
		t.Errorf("apps without a stack = %v", apps)
	}

	//The page cannot claim a stack
	form := url.Values{"create": {"true"}, "data": {`{"Slug":"other","Target":"127.0.0.1:1","Mode":"direct","Stack":"ghost-stack"}`}}
	r := httptest.NewRequest("POST", "/", strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	m.HandleAdminSave(httptest.NewRecorder(), r)
	if other, ok := m.Get("other"); !ok || other.Stack != "" {
		t.Errorf("other = %+v", other)
	}
}

func TestFreeSlug(t *testing.T) {
	m := newTestManager(t, nil)
	long := strings.Repeat("a", 80)
	for _, slug := range []string{"ghost", "ghost-2", "app", strings.Repeat("a", 58)} {
		if _, err := m.Save(directEndpoint(slug, "127.0.0.1:1", ""), true, "admin", ""); err != nil {
			t.Fatal(err)
		}
	}
	for name, want := range map[string]string{"Ghost": "ghost-3", "記事本": "app-2", "New App": "new-app", long: strings.Repeat("a", 58) + "-2"} {
		if got := m.FreeSlug(name); got != want || !ValidSlug(got) {
			t.Errorf("FreeSlug(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestIcons(t *testing.T) {
	m := newTestManager(t, nil)
	if _, err := m.SaveIcon("ghost", "image/png", []byte("x")); err == nil {
		t.Errorf("saved without a folder")
	}
	m.opts.IconDir = t.TempDir() + "/icons"
	ep := directEndpoint("ghost", "127.0.0.1:8081", "")
	ep.AllowedGroups = []string{"users"}
	icon, err := m.SaveIcon("ghost", "image/png", []byte("old"))
	if err != nil {
		t.Fatal(err)
	}
	if icon, err = m.SaveIcon("ghost", "image/svg+xml", []byte("<svg/>")); err != nil {
		t.Fatal(err)
	}
	ep.Icon = icon
	if _, err := m.Save(ep, true, "admin", ""); err != nil {
		t.Fatal(err)
	}
	get := func(slug string, user string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/system/appproxy/icon?slug="+url.QueryEscape(slug), nil)
		r.Header.Set("X-Test-User", user)
		w := httptest.NewRecorder()
		m.HandleIcon(w, r)
		return w
	}
	if w := get("ghost", "alice"); w.Code != http.StatusOK || w.Body.String() != "<svg/>" || w.Header().Get("Content-Type") != "image/svg+xml" ||
		!strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox") {
		t.Errorf("icon: %d %q %v", w.Code, w.Body, w.Header())
	}
	if w := get("ghost", "bob"); w.Code != http.StatusNotFound {
		t.Errorf("a user without access got the icon")
	}
	if w := get("../ghost", "admin"); w.Code != http.StatusNotFound {
		t.Errorf("a path was accepted")
	}
	for _, bad := range [][2]string{{"../x", "image/png"}, {"ghost", "text/html"}} {
		if _, err := m.SaveIcon(bad[0], bad[1], []byte("x")); err == nil {
			t.Errorf("saved %v", bad)
		}
	}
	if err := m.Delete("ghost"); err != nil {
		t.Fatal(err)
	}
	if left, _ := os.ReadDir(m.opts.IconDir); len(left) != 0 {
		t.Errorf("%d icons left", len(left))
	}
}
