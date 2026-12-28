package mcp

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/database"
)

func newTestManager(t *testing.T) *Manager {
	t.Helper()
	return newTestManagerIn(t, t.TempDir())
}

func newTestManagerIn(t *testing.T, dir string) *Manager {
	t.Helper()
	db, err := database.NewDatabase(filepath.Join(dir, "test.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	m, err := NewManager(Options{
		Database: db,
		KeyDir:   filepath.Join(dir, "key"),
		IsAdmin:  func(username string) bool { return username == "admin" },
		Version:  "1",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		m.Close()
		db.Close()
	})
	return m
}

func codeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func save(t *testing.T, m *Manager, username string, input ServerInput) Server {
	t.Helper()
	if input.Auth == "" {
		input.Auth = AuthNone
	}
	server, err := m.Save(username, input)
	if err != nil {
		t.Fatalf("save %q: %v", input.Name, err)
	}
	return server
}

func ids(servers []Server) []string {
	out := []string{}
	for _, server := range servers {
		on := "-"
		if server.Enabled {
			on = "+"
		}
		out = append(out, on+server.ID)
	}
	return out
}

func TestWhoSeesWhichServer(t *testing.T) {
	m := newTestManager(t)
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Docs", URL: "http://10.0.0.5/mcp", Auth: AuthBearer, Token: "sekret", DefaultOn: true})
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Lab", URL: "http://10.0.0.6/mcp"})
	save(t, m, "alice", ServerInput{Scope: ScopePrivate, Name: "My notes", URL: "https://notes.example.com/mcp"})

	for username, want := range map[string][]string{
		"admin": {"+docs", "-lab"},
		"alice": {"+docs", "-lab", "+my-notes"},
		"bob":   {"+docs", "-lab"},
	} {
		list, err := m.List(username)
		if err != nil {
			t.Fatal(err)
		}
		if got := ids(list); !reflect.DeepEqual(got, want) {
			t.Errorf("%s sees %v, want %v", username, got, want)
		}
		text, _ := json.Marshal(list)
		if strings.Contains(string(text), "sekret") {
			t.Errorf("%s sees the key", username)
		}
		if username != "admin" && strings.Contains(string(text), "10.0.0.5") {
			t.Errorf("%s sees the address of a global server", username)
		}
	}

	//Everybody picks for themselves
	if err := m.SetEnabled("alice", "docs", false); err != nil {
		t.Fatal(err)
	}
	if err := m.SetEnabled("alice", "lab", true); err != nil {
		t.Fatal(err)
	}
	if err := m.SetEnabled("bob", "my-notes", true); codeOf(err) != CodeNotFound {
		t.Errorf("bob switched on a server of alice: %v", err)
	}
	alice, _ := m.List("alice")
	bob, _ := m.List("bob")
	if !reflect.DeepEqual(ids(alice), []string{"-docs", "+lab", "+my-notes"}) || !reflect.DeepEqual(ids(bob), []string{"+docs", "-lab"}) {
		t.Errorf("after the choice: %v and %v", ids(alice), ids(bob))
	}

	//A new global server never inherits a choice for an old one
	if err := m.Remove("admin", "docs"); err != nil {
		t.Fatal(err)
	}
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Docs", URL: "http://10.0.0.7/mcp", DefaultOn: true})
	alice, _ = m.List("alice")
	if !reflect.DeepEqual(ids(alice), []string{"+lab", "+docs", "+my-notes"}) {
		t.Errorf("after the new server: %v", ids(alice))
	}
}

func TestOnlyAdministratorsChangeGlobalServers(t *testing.T) {
	m := newTestManager(t)
	global := save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Docs", URL: "http://10.0.0.5/mcp"})
	private := save(t, m, "alice", ServerInput{Scope: ScopePrivate, Name: "Mine", URL: "https://example.com/mcp"})
	input := ServerInput{ID: global.ID, Name: "Taken", URL: "https://evil.example.com", Auth: AuthNone}
	if _, err := m.Save("alice", input); codeOf(err) != CodeDenied {
		t.Errorf("change: %v", err)
	}
	if _, err := m.Test(testContext(t), "alice", input); codeOf(err) != CodeDenied {
		t.Errorf("test with another address: %v", err)
	}
	if _, err := m.Save("alice", ServerInput{Scope: ScopeGlobal, Name: "New", URL: "https://example.com", Auth: AuthNone}); codeOf(err) != CodeDenied {
		t.Errorf("add: %v", err)
	}
	if err := m.Remove("alice", global.ID); codeOf(err) != CodeDenied {
		t.Errorf("remove: %v", err)
	}
	for _, username := range []string{"bob", "admin"} {
		if err := m.Remove(username, private.ID); codeOf(err) != CodeNotFound {
			t.Errorf("%s removes a private server: %v", username, err)
		}
		if _, err := m.Call(testContext(t), username, private.ID, "echo", nil, nil); codeOf(err) != CodeNotFound {
			t.Errorf("%s calls a private server: %v", username, err)
		}
	}
}

func TestSavedKeys(t *testing.T) {
	dir := t.TempDir()
	m := newTestManagerIn(t, dir)
	server := save(t, m, "alice", ServerInput{Scope: ScopePrivate, Name: "Mine", URL: "https://example.com/mcp", Auth: AuthHeaders,
		Headers: []HeaderInput{{"x-api-key", "one"}, {"X-Team", "two"}}})
	if !reflect.DeepEqual(server.Headers, []string{"X-Api-Key", "X-Team"}) || !server.HasSecret {
		t.Fatalf("saved %+v", server)
	}
	edit := ServerInput{ID: server.ID, Name: "Mine", URL: "https://example.com/other", Auth: AuthHeaders, Headers: []HeaderInput{{"X-Api-Key", ""}}}
	save(t, m, "alice", edit)
	stored, owner, _ := m.find("alice", server.ID)
	keys, err := m.openSecret(stored, owner)
	if err != nil || !reflect.DeepEqual(keys.Headers, map[string]string{"X-Api-Key": "one"}) {
		t.Fatalf("kept %v, %v", keys, err)
	}

	//The key stays with the server it was entered for
	for _, address := range []string{"https://evil.example.com/mcp", "http://example.com/mcp", "https://example.com:8443/mcp"} {
		edit.URL = address
		if _, err := m.Save("alice", edit); codeOf(err) != CodeInput {
			t.Errorf("the key went along to %s: %v", address, err)
		}
		if _, err := m.Test(testContext(t), "alice", edit); codeOf(err) != CodeInput {
			t.Errorf("the key was tested at %s: %v", address, err)
		}
	}

	//What is stored is sealed, and opens for no other entry
	raw, err := m.db.ListTable(m.table)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range raw {
		if bytes.Contains(entry[1], []byte(`"one"`)) || bytes.Contains(entry[1], []byte("X-Api-Key")) {
			t.Errorf("the key is readable: %s", entry[1])
		}
	}
	if _, err := m.openSecret(stored, "bob"); err == nil {
		t.Error("the key opens for another user")
	}

	//Without the key file the user enters it again
	if err := os.Remove(filepath.Join(dir, "key", keyFileName)); err != nil {
		t.Fatal(err)
	}
	box, err := loadSecretBox(filepath.Join(dir, "key"))
	if err != nil {
		t.Fatal(err)
	}
	m.box = box
	if _, err := m.Tools(testContext(t), "alice", server.ID); codeOf(err) != CodeAuth {
		t.Errorf("after the loss of the key file: %v", err)
	}
	if list, err := m.List("alice"); err != nil || len(list) != 1 {
		t.Errorf("the list after the loss of the key file: %v, %v", list, err)
	}
}

func TestInputIsChecked(t *testing.T) {
	m := newTestManager(t)
	good := func() ServerInput {
		return ServerInput{Scope: ScopePrivate, Name: "Mine", URL: "https://example.com/mcp", Auth: AuthNone}
	}
	for name, change := range map[string]func(*ServerInput){
		"no name":           func(i *ServerInput) { i.Name = " " },
		"long name":         func(i *ServerInput) { i.Name = strings.Repeat("字", maxName+1) },
		"long description":  func(i *ServerInput) { i.Description = strings.Repeat("a", maxDescription+1) },
		"no address":        func(i *ServerInput) { i.URL = "" },
		"no scheme":         func(i *ServerInput) { i.URL = "example.com/mcp" },
		"file address":      func(i *ServerInput) { i.URL = "file:///etc/passwd" },
		"no host":           func(i *ServerInput) { i.URL = "http:///mcp" },
		"user in address":   func(i *ServerInput) { i.URL = "https://a:b@example.com" },
		"unknown scope":     func(i *ServerInput) { i.Scope = "" },
		"unknown auth":      func(i *ServerInput) { i.Auth = "oauth" },
		"no token":          func(i *ServerInput) { i.Auth = AuthBearer },
		"token with a line": func(i *ServerInput) { i.Auth, i.Token = AuthBearer, "a\r\nX: b" },
		"no headers":        func(i *ServerInput) { i.Auth = AuthHeaders },
		"no value":          func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"X-Key", ""}} },
		"bad name":          func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"X Key", "a"}} },
		"reserved":          func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"host", "a"}} },
		"protocol header":   func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"MCP-Session-Id", "a"}} },
		"twice":             func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"X-Key", "a"}, {"x-key", "b"}} },
		"value with a line": func(i *ServerInput) { i.Auth, i.Headers = AuthHeaders, []HeaderInput{{"X-Key", "a\nb"}} },
	} {
		input := good()
		change(&input)
		if _, err := m.Save("alice", input); codeOf(err) != CodeInput {
			t.Errorf("%s: %v", name, err)
		}
	}
	input := good()
	input.ID = "missing"
	if _, err := m.Save("alice", input); codeOf(err) != CodeNotFound {
		t.Errorf("unknown id: %v", err)
	}
	for i := 0; i < maxServers; i++ {
		save(t, m, "alice", good())
	}
	if _, err := m.Save("alice", good()); codeOf(err) != CodeInput {
		t.Errorf("one server too many: %v", err)
	}
}

func TestIDs(t *testing.T) {
	m := newTestManager(t)
	add := func(username string, scope string, name string) string {
		return save(t, m, username, ServerInput{Scope: scope, Name: name, URL: "https://example.com"}).ID
	}
	for _, test := range []struct{ username, scope, name, want string }{
		{"alice", ScopePrivate, "My  Server!", "my-server"},
		{"alice", ScopePrivate, "my server", "my-server-2"},
		{"bob", ScopePrivate, "My Server", "my-server"},
		{"admin", ScopeGlobal, "My Server", "my-server-3"},
		{"bob", ScopePrivate, "知識庫", "server"},
		{"bob", ScopePrivate, "a very long name that goes on and on", "a-very-long-name-that-go"},
	} {
		if got := add(test.username, test.scope, test.name); got != test.want {
			t.Errorf("%q of %s became %q, want %q", test.name, test.username, got, test.want)
		}
	}
}

func TestPrivateServersStayOffTheLocalNetwork(t *testing.T) {
	fake := newFake(t, true)
	address := fake.start().URL
	m := newTestManager(t)
	private := save(t, m, "alice", ServerInput{Scope: ScopePrivate, Name: "Inside", URL: address})
	if _, err := m.Tools(testContext(t), "alice", private.ID); codeOf(err) != CodeLAN {
		t.Errorf("a user reached the local network: %v", err)
	}
	if _, err := m.Test(testContext(t), "alice", ServerInput{Scope: ScopePrivate, URL: address, Auth: AuthNone}); codeOf(err) != CodeLAN {
		t.Errorf("a test reached the local network: %v", err)
	}
	save(t, m, "admin", ServerInput{Scope: ScopePrivate, Name: "Inside", URL: address})
	if tools, err := m.Tools(testContext(t), "admin", "inside"); err != nil || len(tools) != 2 {
		t.Errorf("an administrator: %v, %v", tools, err)
	}
	global := save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Shared", URL: address})
	if tools, err := m.Tools(testContext(t), "alice", global.ID); err != nil || len(tools) != 2 {
		t.Errorf("a global server for a user: %v, %v", tools, err)
	}
	//Who is no longer an administrator loses it at once
	m.isAdmin = func(string) bool { return false }
	if _, err := m.Tools(testContext(t), "admin", "inside"); codeOf(err) != CodeLAN {
		t.Errorf("a former administrator: %v", err)
	}
}

func TestCallAndSessionsPerUser(t *testing.T) {
	fake := newFake(t, false)
	fake.key = "k"
	m := newTestManager(t)
	server := save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Shared", URL: fake.start().URL, Auth: AuthBearer, Token: "k"})
	for _, username := range []string{"alice", "bob", "alice"} {
		result, err := m.Call(testContext(t), username, server.ID, "echo", json.RawMessage(`{"text":"hi"}`), nil)
		if err != nil || result.Text() != "hi" {
			t.Fatalf("%s: %v, %v", username, result, err)
		}
	}
	calls := fake.asked("tools/call")
	first, second, third := calls[0].Header.Get("Mcp-Session-Id"), calls[1].Header.Get("Mcp-Session-Id"), calls[2].Header.Get("Mcp-Session-Id")
	if first == second || first != third {
		t.Errorf("sessions %s, %s, %s", first, second, third)
	}
	if got := len(fake.asked("tools/list")); got != 2 {
		t.Errorf("the tools were listed %d times", got)
	}
	if _, err := m.Call(testContext(t), "alice", server.ID, "missing", nil, nil); codeOf(err) != CodeNotFound {
		t.Errorf("unknown tool: %v", err)
	}
	if _, err := m.Call(testContext(t), "alice", server.ID, "echo", json.RawMessage(`[1]`), nil); codeOf(err) != CodeInput {
		t.Errorf("arguments in a list: %v", err)
	}

	//A changed server is not reached over the old connection
	if _, err := m.Save("admin", ServerInput{ID: server.ID, Name: "Shared", URL: server.URL, Auth: AuthBearer, Token: "other"}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Call(testContext(t), "alice", server.ID, "echo", nil, nil); codeOf(err) != CodeAuth {
		t.Errorf("after the key changed: %v", err)
	}
}

func TestHeaderMismatchReadsTheToolsAgain(t *testing.T) {
	fake := newFake(t, true)
	fake.onCall = func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool {
		if r.Header.Get("Mcp-Param-Text") == "" {
			fake.mu.Lock()
			fake.tools = `[{"name":"echo","inputSchema":{"type":"object","properties":{"text":{"type":"string","x-mcp-header":"Text"}}}}]`
			fake.mu.Unlock()
			fake.fail(w, 400, id, codeHeaderMismatch, "Mcp-Param-Text is missing")
			return true
		}
		return false
	}
	m := newTestManager(t)
	save(t, m, "admin", ServerInput{Scope: ScopePrivate, Name: "a", URL: fake.start().URL})
	result, err := m.Call(testContext(t), "admin", "a", "echo", json.RawMessage(`{"text":"hi"}`), nil)
	if err != nil || result.Text() != "hi" {
		t.Errorf("%v, %v", result, err)
	}
}

func TestToolset(t *testing.T) {
	one, two := newFake(t, true), newFake(t, false)
	m := newTestManager(t)
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "One", URL: one.start().URL, DefaultOn: true})
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Two", URL: two.start().URL})
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Down", URL: "http://127.0.0.1:1/mcp", DefaultOn: true})

	set, err := m.Toolset(testContext(t), "alice", nil)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, f := range set.Functions {
		names = append(names, f.Name)
	}
	if !reflect.DeepEqual(names, []string{"one__echo", "one__add_numbers"}) {
		t.Errorf("tools %v", names)
	}
	if set.Functions[1].Tool != "add.numbers" || strings.Contains(string(set.Functions[0].Parameters), "$schema") {
		t.Errorf("functions %+v", set.Functions)
	}
	if len(set.Failed) != 1 || set.Failed[0].Server != "down" || set.Failed[0].Code != CodeUnreachable {
		t.Errorf("failed %+v", set.Failed)
	}
	if len(set.Hints) != 1 || set.Hints[0].Instructions != "Echo first" {
		t.Errorf("hints %+v", set.Hints)
	}

	set, err = m.Toolset(testContext(t), "alice", []string{"two", "gone", "two"})
	if err != nil {
		t.Fatal(err)
	}
	if len(set.Functions) != 2 || set.Functions[0].Name != "two__echo" || len(set.Failed) != 1 || set.Failed[0].Code != CodeNotFound {
		t.Errorf("picked servers: %+v", set)
	}
	if set, err = m.Toolset(testContext(t), "alice", []string{}); err != nil || len(set.Functions)+len(set.Failed) != 0 {
		t.Errorf("no servers: %+v, %v", set, err)
	}
}

func TestFunctionNames(t *testing.T) {
	long := strings.Repeat("x", 80)
	taken := map[string]bool{}
	for _, tool := range []string{"a.b", "a/b", "a_b", long + "1", long + "2", "日本"} {
		name := functionName("srv", tool, taken)
		if taken[name] {
			t.Errorf("%q is there twice", name)
		}
		taken[name] = true
		if len(name) > maxFunctionName || strings.Trim(name, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != "" {
			t.Errorf("%q is not a name every model accepts", name)
		}
	}
}

func TestForgetAndIdleConnections(t *testing.T) {
	fake := newFake(t, false)
	m := newTestManager(t)
	save(t, m, "admin", ServerInput{Scope: ScopeGlobal, Name: "Shared", URL: fake.start().URL, DefaultOn: true})
	save(t, m, "alice", ServerInput{Scope: ScopePrivate, Name: "Mine", URL: "https://example.com"})
	for _, username := range []string{"alice", "bob"} {
		if _, err := m.Tools(testContext(t), username, "shared"); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Forget("alice"); err != nil {
		t.Fatal(err)
	}
	if err := m.Forget("nobody"); err != nil {
		t.Fatal(err)
	}
	if list, _ := m.List("alice"); !reflect.DeepEqual(ids(list), []string{"+shared"}) {
		t.Errorf("the next alice sees %v", ids(list))
	}
	if len(m.conns) != 1 {
		t.Errorf("%d connections after the user was removed", len(m.conns))
	}
	m.now = func() time.Time { return time.Now().Add(idleTimeout + time.Minute) }
	m.closeIdle()
	if len(m.conns) != 0 {
		t.Error("an idle connection stays open")
	}
}
