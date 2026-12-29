package prouter

import (
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"imuslab.com/arozos/mod/auth"
	db "imuslab.com/arozos/mod/database"
	"imuslab.com/arozos/mod/permission"
	"imuslab.com/arozos/mod/share/shareEntry"
	"imuslab.com/arozos/mod/storage"
	"imuslab.com/arozos/mod/user"
)

// ── inRange ────────────────────────────────────────────────────────────────────

func TestInRange_Inside(t *testing.T) {
	r := ipRange{
		start: net.ParseIP("192.168.0.0"),
		end:   net.ParseIP("192.168.255.255"),
	}
	if !inRange(r, net.ParseIP("192.168.1.100")) {
		t.Error("expected 192.168.1.100 to be in range 192.168.0.0-192.168.255.255")
	}
}

func TestInRange_Outside(t *testing.T) {
	r := ipRange{
		start: net.ParseIP("192.168.0.0"),
		end:   net.ParseIP("192.168.255.255"),
	}
	if inRange(r, net.ParseIP("10.0.0.1")) {
		t.Error("expected 10.0.0.1 to be outside range 192.168.0.0-192.168.255.255")
	}
}

func TestInRange_StartBoundary(t *testing.T) {
	r := ipRange{
		start: net.ParseIP("10.0.0.0"),
		end:   net.ParseIP("10.255.255.255"),
	}
	if !inRange(r, net.ParseIP("10.0.0.0")) {
		t.Error("expected start of range to be included")
	}
}

// ── isPrivateSubnet ────────────────────────────────────────────────────────────

func TestIsPrivateSubnet_RFC1918_10(t *testing.T) {
	if !isPrivateSubnet(net.ParseIP("10.10.10.10")) {
		t.Error("10.10.10.10 should be private (10.0.0.0/8)")
	}
}

func TestIsPrivateSubnet_RFC1918_172(t *testing.T) {
	if !isPrivateSubnet(net.ParseIP("172.16.5.1")) {
		t.Error("172.16.5.1 should be private (172.16.0.0/12)")
	}
}

func TestIsPrivateSubnet_RFC1918_192_168(t *testing.T) {
	if !isPrivateSubnet(net.ParseIP("192.168.100.50")) {
		t.Error("192.168.100.50 should be private (192.168.0.0/16)")
	}
}

func TestIsPrivateSubnet_Public(t *testing.T) {
	if isPrivateSubnet(net.ParseIP("8.8.8.8")) {
		t.Error("8.8.8.8 should not be private")
	}
}

func TestIsPrivateSubnet_Public2(t *testing.T) {
	if isPrivateSubnet(net.ParseIP("1.1.1.1")) {
		t.Error("1.1.1.1 should not be private")
	}
}

// ── checkIfLAN ─────────────────────────────────────────────────────────────────

func TestCheckIfLAN_Loopback127(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "127.0.0.1:8080"
	if !checkIfLAN(req) {
		t.Error("expected 127.0.0.1 to be considered LAN")
	}
}

func TestCheckIfLAN_Loopback_IPv6(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "[::1]:8080"
	if !checkIfLAN(req) {
		t.Error("expected ::1 to be considered LAN")
	}
}

func TestCheckIfLAN_PrivateIP(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "192.168.1.50:12345"
	if !checkIfLAN(req) {
		t.Error("expected 192.168.1.50 to be considered LAN")
	}
}

func TestCheckIfLAN_PublicIP(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "8.8.8.8:12345"
	if checkIfLAN(req) {
		t.Error("expected 8.8.8.8 to NOT be considered LAN")
	}
}

func TestCheckIfLAN_XForwardedFor_Private(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-FORWARDED-FOR", "10.0.0.5")
	if !checkIfLAN(req) {
		t.Error("expected private X-Forwarded-For IP to be LAN")
	}
}

func TestCheckIfLAN_XForwardedFor_Public(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-FORWARDED-FOR", "203.0.113.1")
	if checkIfLAN(req) {
		t.Error("expected public X-Forwarded-For IP to NOT be LAN")
	}
}

func TestCheckIfLAN_XRealIP_Private(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-Real-Ip", "172.16.0.1")
	if !checkIfLAN(req) {
		t.Error("expected private X-Real-Ip to be LAN")
	}
}

// ── NewModuleRouter ────────────────────────────────────────────────────────────

func TestNewModuleRouter_Basic(t *testing.T) {
	option := RouterOption{
		ModuleName: "test-module",
		AdminOnly:  false,
		RequireLAN: false,
		// UserHandler and DeniedHandler left nil — not called in constructor
	}
	router := NewModuleRouter(option)
	if router == nil {
		t.Fatal("NewModuleRouter returned nil")
	}
	if router.moduleUUID != "test-module" {
		t.Errorf("expected moduleUUID='test-module', got %q", router.moduleUUID)
	}
	if router.adminOnly {
		t.Error("expected adminOnly=false")
	}
	if router.requireLAN {
		t.Error("expected requireLAN=false")
	}
	if router.endpoints == nil {
		t.Error("endpoints map should be initialized")
	}
	if len(router.endpoints) != 0 {
		t.Errorf("expected 0 endpoints initially, got %d", len(router.endpoints))
	}
}

func TestNewModuleRouter_AdminOnly(t *testing.T) {
	option := RouterOption{
		ModuleName: "admin-module",
		AdminOnly:  true,
	}
	router := NewModuleRouter(option)
	if !router.adminOnly {
		t.Error("expected adminOnly=true")
	}
}

func TestNewModuleRouter_RequireLAN(t *testing.T) {
	option := RouterOption{
		ModuleName: "lan-module",
		RequireLAN: true,
	}
	router := NewModuleRouter(option)
	if !router.requireLAN {
		t.Error("expected requireLAN=true")
	}
}

// ── RouterOption struct ────────────────────────────────────────────────────────

func TestRouterOption_Fields(t *testing.T) {
	option := RouterOption{
		ModuleName:   "my-module",
		AdminOnly:    true,
		RequireLAN:   true,
		RequireCSRFT: false,
	}
	if option.ModuleName != "my-module" {
		t.Errorf("unexpected ModuleName: %s", option.ModuleName)
	}
	if !option.AdminOnly {
		t.Error("expected AdminOnly=true")
	}
	if !option.RequireLAN {
		t.Error("expected RequireLAN=true")
	}
}

// ── privateRanges ──────────────────────────────────────────────────────────────

func TestPrivateRanges_NonEmpty(t *testing.T) {
	if len(privateRanges) == 0 {
		t.Error("privateRanges should not be empty")
	}
}

func TestPrivateRanges_Contains10Block(t *testing.T) {
	found := false
	for _, r := range privateRanges {
		if r.start.String() == "10.0.0.0" {
			found = true
			break
		}
	}
	if !found {
		t.Error("privateRanges should contain the 10.0.0.0/8 range")
	}
}

// TestHandleFunc_DuplicateEndpoint verifies that registering the same endpoint
// twice returns an error on the second call (before the UserHandler is accessed).
func TestHandleFunc_DuplicateEndpoint(t *testing.T) {
	router := NewModuleRouter(RouterOption{ModuleName: "dup-module"})
	// Pre-populate the endpoints map directly (we're in the same package).
	dummyHandler := func(w http.ResponseWriter, r *http.Request) {}
	router.endpoints["/test/dup"] = dummyHandler

	err := router.HandleFunc("/test/dup", dummyHandler)
	if err == nil {
		t.Error("expected error for duplicate endpoint registration, got nil")
	}
	if err.Error() != "Endpoint register duplicated" {
		t.Errorf("unexpected error message: %q", err.Error())
	}
}

// Requests that come with the login of a user, made by different pages
func TestRequestsOfOtherWebsites(t *testing.T) {
	t.Chdir(t.TempDir())
	database, err := db.NewDatabase(filepath.Join(t.TempDir(), "test.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	agent := auth.NewAuthenticationAgent("testsession", []byte("supersecretkey1234567890"), database, false, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	t.Cleanup(func() {
		agent.Close()
		database.Close()
	})
	if err := agent.CreateUserAccount("alice", "password", []string{"user"}); err != nil {
		t.Fatal(err)
	}
	groups, err := permission.NewPermissionHandler(database)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := storage.NewStoragePool(nil, "system")
	if err != nil {
		t.Fatal(err)
	}
	shares := shareEntry.NewShareEntryTable(database)
	users, err := user.NewUserHandler(database, agent, groups, pool, &shares)
	if err != nil {
		t.Fatal(err)
	}

	router := NewModuleRouter(RouterOption{UserHandler: users, DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	}})
	ran := false
	handler := func(w http.ResponseWriter, r *http.Request) { ran = true }
	router.HandleFunc("/test/origin/any", handler)
	router.HandlePost("/test/origin/post", handler)

	login := httptest.NewRecorder()
	agent.LoginUserByRequest(login, httptest.NewRequest("POST", "/", nil), "alice", false)

	const own, other = "http://nas:8080", "http://nas:9000"
	tests := []struct {
		name     string
		method   string
		path     string
		origin   string
		upgrade  bool
		loggedIn bool
		want     int
	}{
		{"own page reads", "GET", "/test/origin/any", "", false, true, 200},
		{"own page posts", "POST", "/test/origin/any", own, false, true, 200},
		{"own page opens a WebSocket", "GET", "/test/origin/any", own, true, true, 200},
		{"other page posts", "POST", "/test/origin/any", other, false, true, 403},
		{"other page opens a WebSocket", "GET", "/test/origin/any", other, true, true, 403},
		{"link", "GET", "/test/origin/post", "", false, true, 405},
		{"head", "HEAD", "/test/origin/post", "", false, true, 405},
		{"own page posts a change", "POST", "/test/origin/post", own, false, true, 200},
		{"program posts a change", "POST", "/test/origin/post", "", false, true, 200},
		{"other page posts a change", "POST", "/test/origin/post", other, false, true, 403},
		{"nobody posts a change", "POST", "/test/origin/post", own, false, false, 401},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			r := httptest.NewRequest(test.method, test.path, nil)
			r.Host = "nas:8080"
			if test.origin != "" {
				r.Header.Set("Origin", test.origin)
			}
			if test.upgrade {
				r.Header.Set("Upgrade", "websocket")
			}
			if test.loggedIn {
				for _, cookie := range login.Result().Cookies() {
					r.AddCookie(cookie)
				}
			}
			ran = false
			w := httptest.NewRecorder()
			http.DefaultServeMux.ServeHTTP(w, r)
			if w.Code != test.want || ran != (test.want == 200) {
				t.Errorf("status %d, handler ran: %v, want status %d", w.Code, ran, test.want)
			}
		})
	}
}
