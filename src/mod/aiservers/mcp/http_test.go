package mcp

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func as(username string) UserFunc {
	return func(w http.ResponseWriter, r *http.Request) (string, error) {
		if username == "" {
			return "", errors.New("not signed in")
		}
		return username, nil
	}
}

func ask(t *testing.T, handler http.HandlerFunc, kind string, body string) map[string]interface{} {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
	r.Header.Set("Content-Type", kind)
	w := httptest.NewRecorder()
	handler(w, r)
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("the answer may be cached")
	}
	var out interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("answer %q", w.Body)
	}
	if fields, ok := out.(map[string]interface{}); ok {
		return fields
	}
	return map[string]interface{}{"value": out}
}

func TestEndpoints(t *testing.T) {
	m := newTestManager(t)
	fake := newFake(t, true)
	address := fake.start().URL
	const plain = "application/json; charset=utf-8"

	saved := ask(t, m.HandleSave(as("admin")), plain, `{"scope":"global","name":"Shared","url":"`+address+`","auth":"none","defaultOn":true}`)
	if saved["id"] != "shared" || saved["defaultOn"] != true {
		t.Fatalf("saved %v", saved)
	}
	tested := ask(t, m.HandleTest(as("alice")), plain, `{"id":"shared"}`)
	if tools, _ := tested["tools"].([]interface{}); len(tools) != 2 || tested["protocol"] != ModernVersion {
		t.Errorf("tested %v", tested)
	}
	if got := ask(t, m.HandleEnable(as("alice")), plain, `{"id":"shared","enabled":false}`); got["value"] != true {
		t.Errorf("switched off: %v", got)
	}
	list := ask(t, m.HandleList(as("alice")), "", "")
	server := list["servers"].([]interface{})[0].(map[string]interface{})
	if list["admin"] != false || server["enabled"] != false || server["url"] != nil {
		t.Errorf("list of a user: %v", list)
	}
	if got := ask(t, m.HandleRemove(as("alice")), plain, `{"id":"shared"}`); got["code"] != CodeDenied {
		t.Errorf("removed by a user: %v", got)
	}
	if got := ask(t, m.HandleRemove(as("admin")), plain, `{"id":"shared"}`); got["value"] != true {
		t.Errorf("removed: %v", got)
	}
}

func TestRequestsAreChecked(t *testing.T) {
	m := newTestManager(t)
	good := `{"scope":"private","name":"A","url":"https://example.com","auth":"none"}`
	for name, test := range map[string]struct{ username, kind, body, code string }{
		"nobody":        {"", "application/json", good, CodeDenied},
		"a form":        {"alice", "application/x-www-form-urlencoded", good, CodeInput},
		"plain text":    {"alice", "text/plain", good, CodeInput},
		"no JSON":       {"alice", "application/json", "{", CodeInput},
		"a lot of data": {"alice", "application/json", `{"name":"` + strings.Repeat("a", maxRequestBody) + `"}`, CodeInput},
	} {
		if got := ask(t, m.HandleSave(as(test.username)), test.kind, test.body); got["code"] != test.code {
			t.Errorf("%s: %v", name, got)
		}
	}
	if list, _ := m.List("alice"); len(list) != 0 {
		t.Errorf("something was saved: %v", list)
	}
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	m.HandleSave(as("alice"))(w, r)
	if !strings.Contains(w.Body.String(), CodeInput) {
		t.Errorf("GET: %s", w.Body)
	}
}
