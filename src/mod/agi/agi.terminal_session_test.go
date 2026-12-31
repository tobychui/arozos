package agi

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// runTerminalSession runs the Terminal's session.agi with the given messages
// of a client and returns what the session answers after its "ready".
func runTerminalSession(t *testing.T, requests ...map[string]interface{}) []map[string]interface{} {
	t.Helper()
	vm, _ := newTerminalShellVM(t)
	src, err := os.ReadFile(filepath.Join("..", "..", "web", "Terminal", "backend", "session.agi"))
	if err != nil {
		t.Fatal(err)
	}
	//The shell is loaded already. Its home folder is on a drive the test user
	//does not have, and so is every other path unless a test names test:/
	enc, _ := json.Marshal(requests)
	vm.Set("__requests", string(enc))
	if _, err := vm.Run(`
		var USERNAME = "alice", BUILD_VERSION = "test", HTTP_RESP = "", __sent = [];
		var includes = function () {}, requirelib = function () { return true; };
		var sendResp = function () {}, echo = sendResp, sendJSONResp = sendResp, exit = sendResp, delay = sendResp;
		__requests = JSON.parse(__requests);
		var websocket = {
			upgrade: function () { return true; },
			isClosed: function () { return false; },
			available: function () { return 0; },
			read: function () { return __requests.length ? JSON.stringify(__requests.shift()) : false; },
			send: function (s) { __sent.push(JSON.parse(s)); },
			close: function () { __sent.push({type: "closed", unread: __requests.length}); }
		};`); err != nil {
		t.Fatal(err)
	}
	if _, err := vm.Run(string(src)); err != nil {
		t.Fatalf("session.agi: %v", err)
	}
	v, _ := vm.Run(`JSON.stringify(__sent)`)
	var sent []map[string]interface{}
	if err := json.Unmarshal([]byte(v.String()), &sent); err != nil {
		t.Fatal(err)
	}
	if len(sent) == 0 || sent[0]["type"] != "ready" {
		t.Fatalf("session started with %v", sent)
	}
	return sent[1:]
}

func execRequests(lines ...string) (requests []map[string]interface{}) {
	for _, line := range lines {
		requests = append(requests, map[string]interface{}{"type": "exec", "code": line})
	}
	return requests
}

func messageTypes(messages []map[string]interface{}) string {
	types := []string{}
	for _, m := range messages {
		types = append(types, m["type"].(string))
	}
	return strings.Join(types, " ")
}

// exit leaves the shell for the AGI console, and there ends the session, in
// both ways of writing it
func TestTerminalSessionExit(t *testing.T) {
	for _, exit := range []string{"exit", "exit()", " exit ( ) ; "} {
		sent := runTerminalSession(t, execRequests("bash()", "echo bye; false", exit, "1 + 1", "exit()", "2 + 2")...)
		//The mode changes before the result, which makes a client show its prompt
		if got, want := messageTypes(sent), "shellmode result result shellmode result result result closed"; got != want {
			t.Fatalf("%q: messages %q, want %q", exit, got, want)
		}
		if sent[0]["active"] != true || sent[3]["active"] != false {
			t.Errorf("%q: shell mode went %v, %v", exit, sent[0]["active"], sent[3]["active"])
		}
		if sent[5]["output"] != "2" {
			t.Errorf("%q: 1 + 1 after the shell = %v", exit, sent[5]["output"])
		}
		if sent[7]["unread"] != 1.0 {
			t.Errorf("%q: exit() at the console did not end the session", exit)
		}
	}
}

// Output of the line that leaves the shell comes before the mode changes
func TestTerminalSessionExitOutput(t *testing.T) {
	sent := runTerminalSession(t, execRequests("bash()", "echo bye; exit")...)
	if got, want := messageTypes(sent), "shellmode result output shellmode result closed"; got != want {
		t.Fatalf("messages %q, want %q", got, want)
	}
}

// Within a command of several lines exit() is what the shell takes it for
func TestTerminalSessionExitFunction(t *testing.T) {
	sent := runTerminalSession(t, execRequests("bash()", "quit() {", "exit()", "{ echo x; }; }", "echo still here")...)
	if got, want := messageTypes(sent), "shellmode result result result result result closed"; got != want {
		t.Fatalf("messages %q, want %q", got, want)
	}
}

// open asks a client that can open windows, and waits for its own answer
func TestTerminalSessionOpen(t *testing.T) {
	type obj = map[string]interface{}
	run := func(hello obj, answers ...obj) []obj {
		requests := append([]obj{hello}, execRequests("bash()", "open test:/", "echo $?")...)
		if len(answers) > 0 {
			requests = append(requests[:3:3], append(answers, requests[3])...)
		}
		return runTerminalSession(t, requests...)
	}
	text := func(m obj) string { raw, _ := json.Marshal(m["chunks"]); return string(raw) }
	xterm := obj{"type": "hello", "term": "xterm", "cols": 80, "rows": 24, "open": true}

	sent := run(xterm, obj{"type": "opened", "id": 7, "error": "failed"}, obj{"type": "opened", "id": 1, "error": ""})
	if got, want := messageTypes(sent), "shellmode result open result result closed"; got != want {
		t.Fatalf("messages %q, want %q", got, want)
	}
	if sent[2]["path"] != "test:/" || sent[2]["id"] != 1.0 || sent[3]["status"] != 0.0 {
		t.Errorf("asked %v, result %v", sent[2], sent[3])
	}

	sent = run(xterm, obj{"type": "opened", "id": 1, "error": "blocked"})
	if sent[3]["status"] != 1.0 || !strings.Contains(text(sent[3]), "allow pop-ups") {
		t.Errorf("a blocked window: %v", sent[3])
	}

	//Ctrl+C while it waits
	sent = run(xterm, obj{"type": "interrupt"})
	if !strings.Contains(text(sent[3]), "^C") || !strings.Contains(text(sent[4]), "130") {
		t.Errorf("after an interrupt: %v, %v", sent[3], sent[4])
	}

	//A page from before the command, or another client
	for _, hello := range []obj{{"type": "hello", "cols": 80, "rows": 24}, {"type": "ping"}} {
		sent = run(hello)
		if strings.Contains(messageTypes(sent), "open") || !strings.Contains(asJSON(sent), "cannot open windows") {
			t.Errorf("hello %v: %v", hello, sent)
		}
	}
}
