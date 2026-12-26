package agi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/permission"
	user "imuslab.com/arozos/mod/user"
)

// ─── body builder ────────────────────────────────────────────────────────────

func TestBuildHTTPRequestBody(t *testing.T) {
	//bodyBase64 takes precedence and decodes to raw bytes
	t.Run("base64", func(t *testing.T) {
		raw := []byte{0x00, 0x01, 0x02, 0xff}
		opt := httpRequestOptions{BodyBase64: base64.StdEncoding.EncodeToString(raw)}
		r, ct, err := buildHTTPRequestBody(opt)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ct != "application/octet-stream" {
			t.Errorf("unexpected content-type: %q", ct)
		}
		got, _ := io.ReadAll(r)
		if string(got) != string(raw) {
			t.Errorf("binary body not decoded correctly: %v", got)
		}
	})

	t.Run("invalid base64", func(t *testing.T) {
		_, _, err := buildHTTPRequestBody(httpRequestOptions{BodyBase64: "!!!not base64!!!"})
		if err == nil {
			t.Error("expected error for invalid base64 body")
		}
	})

	t.Run("form", func(t *testing.T) {
		opt := httpRequestOptions{Form: map[string]string{"a": "1", "b": "hello world"}}
		r, ct, err := buildHTTPRequestBody(opt)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ct != "application/x-www-form-urlencoded" {
			t.Errorf("unexpected content-type: %q", ct)
		}
		got, _ := io.ReadAll(r)
		values, _ := url.ParseQuery(string(got))
		if values.Get("a") != "1" || values.Get("b") != "hello world" {
			t.Errorf("form not encoded correctly: %q", string(got))
		}
	})

	t.Run("json", func(t *testing.T) {
		opt := httpRequestOptions{JSON: json.RawMessage(`{"x":1}`)}
		r, ct, err := buildHTTPRequestBody(opt)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ct != "application/json" {
			t.Errorf("unexpected content-type: %q", ct)
		}
		got, _ := io.ReadAll(r)
		if strings.TrimSpace(string(got)) != `{"x":1}` {
			t.Errorf("json body mismatch: %q", string(got))
		}
	})

	t.Run("raw", func(t *testing.T) {
		opt := httpRequestOptions{Body: "plain text"}
		r, ct, err := buildHTTPRequestBody(opt)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if ct != "" {
			t.Errorf("raw body should carry no default content-type, got %q", ct)
		}
		got, _ := io.ReadAll(r)
		if string(got) != "plain text" {
			t.Errorf("raw body mismatch: %q", string(got))
		}
	})

	t.Run("empty", func(t *testing.T) {
		r, ct, err := buildHTTPRequestBody(httpRequestOptions{})
		if err != nil || r != nil || ct != "" {
			t.Errorf("empty options should yield no body, got r=%v ct=%q err=%v", r, ct, err)
		}
	})
}

// ─── request execution ───────────────────────────────────────────────────────

func TestDoHTTPRequestMethodHeadersAndBody(t *testing.T) {
	var gotMethod, gotHeader, gotBody, gotContentType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotHeader = r.Header.Get("X-Custom")
		gotContentType = r.Header.Get("Content-Type")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.Header().Set("X-Reply", "pong")
		w.WriteHeader(201)
		io.WriteString(w, "created")
	}))
	defer srv.Close()

	resp, err := doHTTPRequest(context.Background(), httpRequestOptions{
		URL:     srv.URL,
		Method:  "put",
		Headers: map[string]string{"X-Custom": "yes"},
		Body:    "the payload",
	}, true)

	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if gotMethod != "PUT" {
		t.Errorf("method not applied/uppercased, got %q", gotMethod)
	}
	if gotHeader != "yes" {
		t.Errorf("custom header not sent, got %q", gotHeader)
	}
	if gotBody != "the payload" {
		t.Errorf("body not sent, got %q", gotBody)
	}
	if gotContentType != "" {
		t.Errorf("raw body should not set a content-type, got %q", gotContentType)
	}
	if resp.Status != 201 || !resp.Ok {
		t.Errorf("status/ok mismatch: status=%d ok=%v", resp.Status, resp.Ok)
	}
	if resp.Body != "created" {
		t.Errorf("response body mismatch: %q", resp.Body)
	}
	if len(resp.Headers["X-Reply"]) == 0 || resp.Headers["X-Reply"][0] != "pong" {
		t.Errorf("response headers not captured: %v", resp.Headers)
	}
}

func TestDoHTTPRequestFormAndContentTypeOverride(t *testing.T) {
	var gotContentType, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotContentType = r.Header.Get("Content-Type")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		io.WriteString(w, "ok")
	}))
	defer srv.Close()

	//Form body sets the urlencoded content type by default.
	if _, err := doHTTPRequest(context.Background(), httpRequestOptions{URL: srv.URL, Method: "POST", Form: map[string]string{"k": "v"}}, true); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if gotContentType != "application/x-www-form-urlencoded" {
		t.Errorf("form content-type not defaulted, got %q", gotContentType)
	}
	if values, _ := url.ParseQuery(gotBody); values.Get("k") != "v" {
		t.Errorf("form body mismatch: %q", gotBody)
	}

	//Explicit contentType option overrides the default.
	doHTTPRequest(context.Background(), httpRequestOptions{URL: srv.URL, Method: "POST", Body: "x", ContentType: "text/csv"}, true)
	if gotContentType != "text/csv" {
		t.Errorf("contentType override not applied, got %q", gotContentType)
	}
}

func TestDoHTTPRequestBinaryResponse(t *testing.T) {
	raw := []byte{0x10, 0x20, 0x30, 0xff, 0x00}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(raw)
	}))
	defer srv.Close()

	resp, err := doHTTPRequest(context.Background(), httpRequestOptions{URL: srv.URL, ResponseType: "base64"}, true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	decoded, err := base64.StdEncoding.DecodeString(resp.Body)
	if err != nil {
		t.Fatalf("response body was not valid base64: %v", err)
	}
	if string(decoded) != string(raw) {
		t.Errorf("binary response mismatch: %v", decoded)
	}
}

func TestDoHTTPRequestBasicAuth(t *testing.T) {
	var gotUser, gotPass string
	var ok bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUser, gotPass, ok = r.BasicAuth()
		io.WriteString(w, "ok")
	}))
	defer srv.Close()

	doHTTPRequest(context.Background(), httpRequestOptions{URL: srv.URL, Username: "alice", Password: "s3cr3t"}, true)
	if !ok || gotUser != "alice" || gotPass != "s3cr3t" {
		t.Errorf("basic auth not applied: user=%q pass=%q ok=%v", gotUser, gotPass, ok)
	}
}

func TestDoHTTPRequestNoFollowRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/start" {
			http.Redirect(w, r, "/dest", http.StatusFound)
			return
		}
		io.WriteString(w, "final")
	}))
	defer srv.Close()

	follow := false
	resp, err := doHTTPRequest(context.Background(), httpRequestOptions{URL: srv.URL + "/start", FollowRedirect: &follow}, true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if resp.Status != http.StatusFound {
		t.Errorf("expected 302 when not following redirect, got %d", resp.Status)
	}
	if len(resp.Headers["Location"]) == 0 || !strings.HasSuffix(resp.Headers["Location"][0], "/dest") {
		t.Errorf("expected Location header, got %v", resp.Headers)
	}
}

func TestDoHTTPRequestMissingURL(t *testing.T) {
	if _, err := doHTTPRequest(context.Background(), httpRequestOptions{}, true); err == nil {
		t.Error("expected an error when url is missing")
	}
}

// ─── JS object exposure ─────────────────────────────────────────────────────

func TestInjectHTTPLib_JSObjectExposed(t *testing.T) {
	g := minimalGateway()
	vm := otto.New()
	payload := &static.AgiLibInjectionPayload{VM: vm, User: &user.User{Username: "alice"}}
	g.injectHTTPFunctions(payload)

	for _, method := range []string{"request", "get", "post", "put", "patch", "delete", "postForm", "postJSON", "head", "download", "getb64", "getCode", "redirect"} {
		val, err := vm.Run(`typeof http.` + method)
		if err != nil {
			t.Fatalf("evaluating http.%s: %v", method, err)
		}
		s, _ := val.ToString()
		if s != "function" {
			t.Errorf("http.%s should be a function, got %q", method, s)
		}
	}
}

func TestHTTPRequestFromVM(t *testing.T) {
	var gotMethod, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		io.WriteString(w, "hello vm")
	}))
	defer srv.Close()

	g := minimalGateway()
	vm := otto.New()
	payload := &static.AgiLibInjectionPayload{VM: vm, User: httpTestUser(t, true)}
	g.injectHTTPFunctions(payload)

	val, err := vm.Run(`
		var resp = http.request({url: "` + srv.URL + `", method: "POST", body: "vm-body"});
		resp.status + "|" + resp.ok + "|" + resp.body;
	`)
	if err != nil {
		t.Fatalf("vm run error: %v", err)
	}
	out, _ := val.ToString()
	if out != "200|true|hello vm" {
		t.Errorf("unexpected VM response object: %q", out)
	}
	if gotMethod != "POST" || gotBody != "vm-body" {
		t.Errorf("request not sent as expected: method=%q body=%q", gotMethod, gotBody)
	}
}

// ─── local network guard ─────────────────────────────────────────────────────

// httpTestUser returns alice from newFsTestUser, an administrator when admin
// is set.
func httpTestUser(t *testing.T, admin bool) *user.User {
	t.Helper()
	u, _ := newFsTestUser(t)
	if admin {
		u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
	}
	return u
}

// runHTTPScript runs script in a VM with the http library loaded for u and
// returns its result, or "<error name>: <message>" when it throws.
func runHTTPScript(t *testing.T, u *user.User, target string, script string) string {
	t.Helper()
	vm := otto.New()
	minimalGateway().injectHTTPFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	val, err := vm.Run(`var URL = "` + target + `"; try { ` + script + `; "done"; } catch (e) { e.name + ": " + e.message; }`)
	if err != nil {
		t.Fatalf("%s: %v", script, err)
	}
	out, _ := val.ToString()
	return out
}

// Every function of the library that connects somewhere is refused the local
// network unless the user is an administrator, before anything is sent, and
// the refusal is a catchable PermissionDenied.
func TestHTTPLibLocalNetwork(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		io.WriteString(w, "internal")
	}))
	defer srv.Close()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatalf("test server address: %v", err)
	}

	calls := []struct {
		name   string
		script string
	}{
		{"get", `http.get(URL)`},
		{"get with headers", `http.get(URL, {})`},
		{"post", `http.post(URL, "{}")`},
		{"post with headers", `http.post(URL, "x", {}, "text/plain")`},
		{"put", `http.put(URL, "x")`},
		{"delete", `http.delete(URL)`},
		{"postForm", `http.postForm(URL, {a: "1"})`},
		{"postJSON", `http.postJSON(URL, {a: 1})`},
		{"request", `http.request({url: URL})`},
		{"head", `http.head(URL)`},
		{"getb64", `http.getb64(URL)`},
		{"getCode", `http.getCode(URL)`},
		{"download", `http.download(URL + "/f.bin", "test:/", "f.bin")`},
	}
	targets := []string{
		srv.URL,                             //127.0.0.1
		"http://localhost:" + port,          //a name that resolves to loopback
		"http://[::ffff:127.0.0.1]:" + port, //IPv4 mapped IPv6
	}
	for _, target := range targets {
		for _, c := range calls {
			before := atomic.LoadInt32(&hits)
			got := runHTTPScript(t, httpTestUser(t, false), target, c.script)
			if !strings.HasPrefix(got, errNamePermission+": ") || !strings.Contains(got, "local network") {
				t.Errorf("%s %s as a user: got %q, want a PermissionDenied about the local network", c.name, target, got)
			}
			if n := atomic.LoadInt32(&hits); n != before {
				t.Errorf("%s %s as a user reached the server", c.name, target)
			}
		}
	}

	//Administrators keep full access
	for _, c := range calls {
		before := atomic.LoadInt32(&hits)
		admin := httpTestUser(t, true)
		if got := runHTTPScript(t, admin, srv.URL, c.script); got != "done" {
			t.Errorf("%s as an administrator: got %q", c.name, got)
		}
		if n := atomic.LoadInt32(&hits); n == before {
			t.Errorf("%s as an administrator did not reach the server", c.name)
		}
	}
}

// readPage keeps administrators off the local network too, unless the script
// asks for it
func TestHTTPLibReadPage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "<title>T</title><h1>Internal</h1>")
	}))
	defer srv.Close()
	cases := []struct {
		name  string
		admin bool
		call  string
		want  string
	}{
		{"user", false, `http.readPage(URL)`, errNamePermission},
		{"user who asks", false, `http.readPage(URL, {local: true})`, errNamePermission},
		{"administrator", true, `http.readPage(URL)`, errNamePermission},
		{"administrator who asks", true, `http.readPage(URL, {local: true})`, "read"},
		{"bad address", true, `http.readPage("ftp://example.com")`, errNameHTTP},
		{"no address", true, `http.readPage()`, errNameHTTP},
		{"bad option", true, `http.readPage(URL, {timeout: "x"})`, errNameHTTP},
	}
	for _, c := range cases {
		got := runHTTPScript(t, httpTestUser(t, c.admin), srv.URL, `var p = `+c.call+`; if (p.text === "# Internal" && p.title === "T" && p.ok && p.format === "markdown") throw {name: "read", message: ""}`)
		if !strings.HasPrefix(got, c.want+": ") {
			t.Errorf("%s: got %q, want %s", c.name, got, c.want)
		}
	}
}

// A script running without a user is refused the local network too, rather
// than trusted.
func TestHTTPLibLocalNetworkWithoutUser(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "internal")
	}))
	defer srv.Close()
	if got := runHTTPScript(t, nil, srv.URL, `http.get(URL)`); !strings.HasPrefix(got, errNamePermission+": ") {
		t.Errorf("no user: got %q, want PermissionDenied", got)
	}
}

// An administrator's download lands on the drive; a refused one leaves no
// file behind.
func TestHTTPLibDownloadLocalNetwork(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "file body")
	}))
	defer srv.Close()

	for _, admin := range []bool{true, false} {
		u, dir := newFsTestUser(t)
		if admin {
			u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
		}
		runHTTPScript(t, u, srv.URL, `http.download(URL + "/f.bin", "test:/", "f.bin")`)
		data, err := os.ReadFile(filepath.Join(dir, "f.bin"))
		if admin && (err != nil || string(data) != "file body") {
			t.Errorf("administrator download: %q, %v", data, err)
		}
		if !admin && err == nil {
			t.Errorf("a refused download wrote a file")
		}
	}
}
