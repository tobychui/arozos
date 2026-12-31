package agi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
	"imuslab.com/arozos/mod/storage"
	user "imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/webpage"
)

/*
	Tests of the Agents app (web/Agents/backend) and of the Terminal's MCP
	server (web/Terminal/backend/mcp) it uses.

	They run the real scripts in a VM with the real filelib, llm and ziplib,
	on a temporary drive "user:/", against a scripted AI server and a scripted
	browser on the other end of the WebSocket.
*/

// agentsHost is a server with one user and an AI endpoint that answers with
// the given replies in turn (server-sent events of the OpenAI format).
type agentsHost struct {
	t        *testing.T
	g        *Gateway
	u        *user.User
	dir      string
	db       map[string]string // the app's database table
	modules  []string          // modules the user may use
	admin    bool
	readPage func(url string, local bool) (*webpage.Page, error) // stands in for the web
	fetch    func(options obj) (obj, error)                      // the same for http.request
	models   string                                              // the endpoint's list of models, "" for none
	mu       sync.Mutex
	replies  []func(w http.ResponseWriter)
	requests []map[string]interface{} // what the endpoint was asked
}

func newAgentsHost(t *testing.T, replies ...func(w http.ResponseWriter)) *agentsHost {
	t.Helper()
	dir := t.TempDir()
	drive := func(id string) *filesystem.FileSystemHandler {
		root := filepath.ToSlash(filepath.Join(dir, id)) + "/"
		if err := os.MkdirAll(root, 0755); err != nil {
			t.Fatal(err)
		}
		return &filesystem.FileSystemHandler{
			Name: id, UUID: id, Path: root, Hierarchy: "public", InitiationTime: time.Now().Unix(),
			FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction(id, root, "public", false),
			Filesystem:            "ext4",
		}
	}
	h := &agentsHost{
		t: t, g: dbGateway(t), dir: dir, replies: replies, modules: []string{"Agents", "Terminal"},
		db: map[string]string{"ticket/alice/00000000-0000-4000-8000-000000000000": "99999999999"},
		u: &user.User{Username: "alice", HomeDirectories: &storage.StoragePool{
			Owner: "alice", Storages: []*filesystem.FileSystemHandler{drive("user"), drive("tmp")},
		}},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet { // questions about the models
			if h.models == "" || !strings.HasSuffix(r.URL.Path, "/models") {
				http.NotFound(w, r)
				return
			}
			io.WriteString(w, h.models)
			return
		}
		body, _ := io.ReadAll(r.Body)
		req := map[string]interface{}{}
		json.Unmarshal(body, &req)
		h.mu.Lock()
		h.requests = append(h.requests, req)
		var reply func(http.ResponseWriter)
		if len(h.replies) > 0 {
			reply, h.replies = h.replies[0], h.replies[1:]
		}
		h.mu.Unlock()
		if reply == nil {
			http.Error(w, "no reply left", http.StatusInternalServerError)
			return
		}
		reply(w)
	}))
	t.Cleanup(srv.Close)
	h.g.Option.UserHandler.GetDatabase().Write(llmDBTable, "config", LLMConfig{Endpoint: srv.URL, DefaultModel: "m", Currency: "USD"})
	return h
}

func (h *agentsHost) path(name string) string { return filepath.Join(h.dir, filepath.FromSlash(name)) }

func (h *agentsHost) write(name string, content string) {
	h.t.Helper()
	p := h.path(name)
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0644); err != nil {
		h.t.Fatal(err)
	}
}

func (h *agentsHost) read(name string) string {
	content, err := os.ReadFile(h.path(name))
	if err != nil {
		return ""
	}
	return string(content)
}

// sse answers with the given "choices" entries and a usage record
func sse(choices ...string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, c := range choices {
			io.WriteString(w, `data: {"model":"m","choices":[`+c+"]}\n\n")
		}
		io.WriteString(w, `data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`+"\n\ndata: [DONE]\n\n")
	}
}

func says(text string) func(w http.ResponseWriter) {
	enc, _ := json.Marshal(text)
	return sse(`{"delta":{"content":`+string(enc)+`}}`, `{"delta":{},"finish_reason":"stop"}`)
}

func callsTool(name string, args interface{}) func(w http.ResponseWriter) {
	raw, _ := json.Marshal(args)
	return callsToolRaw(name, string(raw))
}

func callsToolRaw(name string, raw string) func(w http.ResponseWriter) {
	enc, _ := json.Marshal(raw)
	return sse(`{"delta":{"tool_calls":[{"index":0,"id":"call_`+name+`","type":"function","function":{"name":"`+name+`","arguments":`+string(enc)+`}}]}}`,
		`{"delta":{},"finish_reason":"tool_calls"}`)
}

// newVM returns a VM that can run a script of the web folder, with the
// functions the backend scripts use
func (h *agentsHost) newVM(script string) *otto.Otto {
	h.t.Helper()
	vm := otto.New()
	payload := &static.AgiLibInjectionPayload{VM: vm, User: h.u}
	if err := installJSExtensions(vm); err != nil {
		h.t.Fatal(err)
	}
	folder := filepath.Dir(filepath.Join("..", "..", "web", filepath.FromSlash(script)))
	fail := func(err error) otto.Value { panic(vm.MakeCustomError("AGIError", err.Error())) }
	str := func(v otto.Value) string { s, _ := v.ToString(); return s }

	vm.Set("USERNAME", h.u.Username)
	vm.Set("EXECUTION_ID", "11111111-1111-4111-8111-111111111111")
	vm.Set("HTTP_RESP", "")
	vm.Set("userIsAdmin", func(otto.FunctionCall) otto.Value { v, _ := vm.ToValue(h.admin); return v })
	vm.Set("delay", func(call otto.FunctionCall) otto.Value {
		ms, _ := call.Argument(0).ToInteger()
		time.Sleep(time.Duration(ms) * time.Millisecond)
		return otto.UndefinedValue()
	})
	vm.Set("includes", func(call otto.FunctionCall) otto.Value {
		src, err := os.ReadFile(filepath.Join(folder, filepath.FromSlash(str(call.Argument(0)))))
		if err != nil {
			return fail(err)
		}
		if _, err := vm.Run(string(src)); err != nil {
			return fail(fmt.Errorf("%s: %w", str(call.Argument(0)), err))
		}
		return otto.TrueValue()
	})
	vm.Set("requirelib", func(call otto.FunctionCall) otto.Value {
		switch str(call.Argument(0)) {
		case "filelib":
			h.g.injectFileLibFunctions(payload)
		case "ziplib":
			h.g.injectZipFileLibFunctions(payload)
		case "llm":
			h.g.injectLLMFunctions(payload)
		case "http":
			vm.Set("_readpage", func(c otto.FunctionCall) otto.Value {
				if h.readPage == nil {
					return fail(errors.New("no web in this test"))
				}
				local, _ := c.Argument(1).ToBoolean()
				page, err := h.readPage(str(c.Argument(0)), local)
				if err != nil {
					return fail(err)
				}
				v, _ := vm.ToValue(asJSON(page))
				return v
			})
			vm.Set("_fetch", func(c otto.FunctionCall) otto.Value {
				options := obj{}
				json.Unmarshal([]byte(str(c.Argument(0))), &options)
				if h.fetch == nil {
					return fail(errors.New("no web in this test"))
				}
				answer, err := h.fetch(options)
				if err != nil {
					return fail(err)
				}
				v, _ := vm.ToValue(asJSON(answer))
				return v
			})
			vm.Run(`var http = {
				readPage: function (url, o) { return JSON.parse(_readpage(url, o.local === true)); },
				request: function (o) { return JSON.parse(_fetch(JSON.stringify(o))); }
			};`)
		case "mcp":
			if h.g.Option.MCPManager == nil {
				return otto.FalseValue()
			}
			h.g.injectMCPLibFunctions(payload)
		case "imagelib":
			h.g.injectImageLibFunctions(payload)
		case "appdata":
			vm.Set("_readweb", func(c otto.FunctionCall) otto.Value {
				content, err := os.ReadFile(filepath.Join("..", "..", "web", filepath.FromSlash(str(c.Argument(0)))))
				if err != nil {
					return fail(err)
				}
				v, _ := vm.ToValue(string(content))
				return v
			})
			vm.Set("_listweb", func(c otto.FunctionCall) otto.Value {
				entries, err := os.ReadDir(filepath.Join("..", "..", "web", filepath.FromSlash(str(c.Argument(0)))))
				if err != nil {
					return fail(err)
				}
				names := []string{}
				for _, e := range entries {
					names = append(names, str(c.Argument(0))+"/"+e.Name())
				}
				v, _ := vm.ToValue(asJSON(names))
				return v
			})
			list := []obj{}
			for _, name := range h.modules {
				list = append(list, obj{"Name": name})
			}
			vm.Run(`var appdata = {readFile: _readweb, listDir: _listweb, getModuleList: function () { return ` + asJSON(list) + `; }};`)
		case "websocket":
		default:
			return otto.FalseValue()
		}
		return otto.TrueValue()
	})
	vm.Set("readDBItem", func(call otto.FunctionCall) otto.Value {
		v, _ := vm.ToValue(h.db[str(call.Argument(1))])
		return v
	})
	vm.Set("writeDBItem", func(call otto.FunctionCall) otto.Value {
		h.db[str(call.Argument(1))] = str(call.Argument(2))
		return otto.TrueValue()
	})
	vm.Set("deleteDBItem", func(call otto.FunctionCall) otto.Value {
		delete(h.db, str(call.Argument(1)))
		return otto.TrueValue()
	})
	vm.Set("listDBTable", func(call otto.FunctionCall) otto.Value {
		table := map[string]string{}
		for k, v := range h.db {
			table[k] = v
		}
		v, _ := vm.ToValue(table)
		return v
	})
	return vm
}

func (h *agentsHost) runFile(vm *otto.Otto, script string) {
	h.t.Helper()
	src, err := os.ReadFile(filepath.Join("..", "..", "web", filepath.FromSlash(script)))
	if err != nil {
		h.t.Fatal(err)
	}
	if _, err := vm.Run(string(src)); err != nil {
		h.t.Fatalf("%s: %v", script, err)
	}
}

// post runs a script as a JSON request and returns its answer
func (h *agentsHost) post(script string, body interface{}) map[string]interface{} {
	h.t.Helper()
	vm := h.newVM(script)
	answer := ""
	send := func(call otto.FunctionCall) otto.Value {
		answer, _ = call.Argument(0).ToString()
		return otto.TrueValue()
	}
	vm.Set("sendJSONResp", send)
	vm.Set("sendResp", send)
	vm.Set("echo", send)
	vm.Set("exit", func(call otto.FunctionCall) otto.Value { return otto.UndefinedValue() })
	if body != nil {
		raw, _ := json.Marshal(body)
		vm.Set("POST_data", string(raw))
	}
	h.runFile(vm, script)
	out := map[string]interface{}{}
	if answer != "" {
		if err := json.Unmarshal([]byte(answer), &out); err != nil {
			h.t.Fatalf("%s answered %q: %v", script, answer, err)
		}
	}
	return out
}

type obj = map[string]interface{}

// talk runs agent.agi. browser is asked after every message of the server and
// returns what the page sends then; the connection ends when it returns an
// error. The start message is sent first.
func (h *agentsHost) talk(start obj, browser func(msg obj) ([]obj, error)) []obj {
	h.t.Helper()
	vm := h.newVM("Agents/backend/agent.agi")
	start["type"] = "start"
	if start["ticket"] == nil {
		start["ticket"] = "00000000-0000-4000-8000-000000000000"
		h.db["ticket/alice/00000000-0000-4000-8000-000000000000"] = "99999999999"
	}
	inbox := []string{}
	push := func(o obj) { raw, _ := json.Marshal(o); inbox = append(inbox, string(raw)) }
	push(start)
	closed := false
	seen := []obj{}
	vm.Set("sendResp", func(otto.FunctionCall) otto.Value { return otto.UndefinedValue() })
	vm.Set("_ws_send", func(call otto.FunctionCall) otto.Value {
		raw, _ := call.Argument(0).ToString()
		msg := obj{}
		if err := json.Unmarshal([]byte(raw), &msg); err != nil {
			h.t.Errorf("the server sent %q", raw)
		}
		seen = append(seen, msg)
		answers, err := browser(msg)
		for _, a := range answers {
			push(a)
		}
		if err != nil {
			closed = true
		}
		return otto.TrueValue()
	})
	vm.Set("_ws_read", func(otto.FunctionCall) otto.Value {
		if len(inbox) == 0 {
			//nothing will come any more
			closed = true
			return otto.FalseValue()
		}
		v, _ := vm.ToValue(inbox[0])
		inbox = inbox[1:]
		return v
	})
	vm.Set("_ws_available", func(otto.FunctionCall) otto.Value { v, _ := vm.ToValue(len(inbox)); return v })
	vm.Set("_ws_closed", func(otto.FunctionCall) otto.Value { v, _ := vm.ToValue(closed && len(inbox) == 0); return v })
	vm.Run(`var websocket = {upgrade: function () { return true; }, send: _ws_send, read: _ws_read,
		available: _ws_available, isClosed: _ws_closed, close: function () { }};`)
	h.runFile(vm, "Agents/backend/agent.agi")
	return seen
}

var errHangUp = errors.New("hang up")

// ask sends one message after the start and hangs up when the turn is over
func (h *agentsHost) ask(start obj, message obj, more func(msg obj) []obj) []obj {
	h.t.Helper()
	message["type"] = "send"
	return h.talk(start, func(msg obj) ([]obj, error) {
		switch msg["type"] {
		case "ready":
			return []obj{message}, nil
		case "turn-end":
			return nil, errHangUp
		}
		if more != nil {
			return more(msg), nil
		}
		return nil, nil
	})
}

func ofType(msgs []obj, kind string) []obj {
	out := []obj{}
	for _, m := range msgs {
		if m["type"] == kind {
			out = append(out, m)
		}
	}
	return out
}

// lastTurn checks how the turn ended
func lastTurn(t *testing.T, msgs []obj, reason string) obj {
	t.Helper()
	ends := ofType(msgs, "turn-end")
	if len(ends) == 0 {
		t.Fatalf("the turn did not end: %v", msgs)
	}
	last := ends[len(ends)-1]
	if last["reason"] != reason {
		t.Fatalf("the turn ended with %v (%v), want %s", last["reason"], last["error"], reason)
	}
	return last
}

// toolText returns the result of the n-th tool call
func toolText(t *testing.T, msgs []obj, n int) string {
	t.Helper()
	ends := ofType(msgs, "tool-end")
	if n >= len(ends) {
		t.Fatalf("only %d tool calls finished", len(ends))
	}
	s, _ := ends[n]["message"].(obj)["content"].(string)
	return s
}

func asJSON(v interface{}) string { raw, _ := json.Marshal(v); return string(raw) }

// ── Terminal MCP server ──────────────────────────────────────────────────

func TestTerminalMCPEndpoint(t *testing.T) {
	h := newAgentsHost(t)
	h.write("user/a.txt", "one\ntwo\n")
	const script = "Terminal/backend/mcp.agi"
	call := func(args obj) obj {
		out := h.post(script, obj{"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": obj{"name": "bash", "arguments": args}})
		if out["id"] != 7.0 || out["result"] == nil {
			t.Fatalf("answer: %v", out)
		}
		return out["result"].(obj)
	}
	text := func(r obj) string { return r["content"].([]interface{})[0].(obj)["text"].(string) }

	if out := h.post(script, obj{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": obj{"protocolVersion": "2024-11-05"}}); out["result"].(obj)["protocolVersion"] != "2024-11-05" {
		t.Errorf("initialize: %v", out)
	}
	if out := h.post(script, obj{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}); !strings.Contains(asJSON(out), `"name":"bash"`) {
		t.Errorf("tools/list: %v", out)
	}
	if out := h.post(script, obj{"jsonrpc": "2.0", "method": "notifications/initialized"}); len(out) != 0 {
		t.Errorf("a notification was answered: %v", out)
	}
	if r := call(obj{"command": "cat a.txt | grep -c o; mkdir -p x; echo hi > x/b; cat x/b"}); text(r) != "2\nhi\n" || r["isError"] != false {
		t.Errorf("bash: %v", r)
	}
	if r := call(obj{"command": "pwd", "cwd": "user:/x"}); text(r) != "user:/x\n" {
		t.Errorf("cwd: %v", r)
	}
	if r := call(obj{"command": "cat missing"}); r["isError"] != true || !strings.Contains(text(r), "exit status 1") {
		t.Errorf("a failing command: %v", r)
	}
	if r := call(obj{"command": "echo 'open"}); r["isError"] != true || !strings.Contains(text(r), "syntax error") {
		t.Errorf("an unfinished command: %v", r)
	}
	if r := call(obj{"command": "while true; do sleep 1; done", "timeout": 1}); !strings.Contains(text(r), "stopped after 1 seconds") {
		t.Errorf("timeout: %v", r)
	}
	if r := call(obj{"command": "seq 1 20000"}); len(text(r)) > 31000 || !strings.Contains(text(r), "left out") || !strings.HasSuffix(text(r), "20000\n") {
		t.Errorf("long output: %d characters", len(text(r)))
	}
	if r := call(obj{}); r["isError"] != true {
		t.Errorf("missing command: %v", r)
	}
	for name, msg := range map[string]obj{
		"-32601": {"jsonrpc": "2.0", "id": 1, "method": "nope"},
		"-32602": {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": obj{"name": "nope"}},
		"-32600": {"id": 1, "method": "ping"},
	} {
		if out := h.post(script, msg); !strings.Contains(asJSON(out), name) {
			t.Errorf("want error %s, got %v", name, out)
		}
	}
	//A form post of another site has no POST_data
	if out := h.post(script, nil); !strings.Contains(asJSON(out), "-32600") {
		t.Errorf("without a JSON body: %v", out)
	}
}

// The shell's files are listed in three places
func TestTerminalMCPLoadsEveryShellFile(t *testing.T) {
	h := newAgentsHost(t)
	vm := h.newVM("Terminal/backend/mcp.agi")
	h.runFile(vm, "Terminal/backend/mcp/server.js")
	v, err := vm.Run(`TermMCP.shellFiles.join(",")`)
	if err != nil {
		t.Fatal(err)
	}
	if v.String() != strings.Join(terminalShellFiles, ",") {
		t.Errorf("mcp/server.js loads %s, want %v", v, terminalShellFiles)
	}
}

// ── Conversations ────────────────────────────────────────────────────────

func TestAgentsChatIsSavedAndGoesOn(t *testing.T) {
	h := newAgentsHost(t,
		sse(`{"delta":{"reasoning_content":"hmm"}}`, `{"delta":{"content":"Hello "}}`, `{"delta":{"content":"there"},"finish_reason":"stop"}`),
		says("Again"))
	msgs := h.ask(obj{}, obj{"text": "Say hello\nplease", "effort": "high", "model": "big"}, nil)
	end := lastTurn(t, msgs, "done")
	if end["usage"].(obj)["total_tokens"] != 15.0 {
		t.Errorf("usage: %v", end)
	}
	if len(ofType(msgs, "reasoning")) != 1 || len(ofType(msgs, "delta")) != 2 {
		t.Errorf("the answer was not streamed: %v", msgs)
	}
	if h.requests[0]["model"] != "big" || h.requests[0]["reasoning_effort"] != "high" {
		t.Errorf("model and thinking level: %v", h.requests[0])
	}

	list := h.post("Agents/backend/api.agi", obj{"action": "sessions"})["sessions"].([]interface{})
	if len(list) != 1 || list[0].(obj)["title"] != "Say hello please" || list[0].(obj)["count"] != 2.0 {
		t.Fatalf("sessions: %v", list)
	}
	id := list[0].(obj)["id"]

	h.ask(obj{"session": id}, obj{"text": "More"}, nil)
	sent := asJSON(h.requests[1]["messages"])
	if !strings.Contains(sent, "Say hello") || !strings.Contains(sent, "Hello there") {
		t.Errorf("the earlier messages were not sent along: %s", sent)
	}
	if strings.Contains(sent, "hmm") {
		t.Errorf("old thinking was sent back: %s", sent)
	}
	if h.requests[1]["reasoning_effort"] != nil {
		t.Errorf("a thinking level was sent though none was chosen")
	}
	s := h.post("Agents/backend/api.agi", obj{"action": "session", "id": id})["session"].(obj)
	if n := len(s["body"].(obj)["messages"].([]interface{})); n != 4 {
		t.Errorf("%d messages saved, want 4", n)
	}
}

func TestAgentsEditMessage(t *testing.T) {
	h := newAgentsHost(t, says("one"), says("two"))
	turns := 0
	h.talk(obj{}, func(msg obj) ([]obj, error) {
		switch msg["type"] {
		case "ready":
			return []obj{{"type": "send", "text": "first"}}, nil
		case "turn-end":
			turns++
			if turns == 2 {
				return nil, errHangUp
			}
			return []obj{{"type": "send", "text": "second", "from": 0}}, nil
		}
		return nil, nil
	})
	sent := asJSON(h.requests[1]["messages"])
	if strings.Contains(sent, "first") || strings.Contains(sent, `"one"`) || !strings.Contains(sent, "second") {
		t.Errorf("the replaced message is still there: %s", sent)
	}
}

func TestAgentsBashThroughMCP(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("bash", obj{"command": "cat notes.txt | wc -l"}),
		callsTool("bash", obj{"command": "echo done > out.txt; cd /sub; pwd"}),
		callsTool("bash", obj{"command": "echo two > out2.txt; pwd"}),
		says("Two lines."))
	h.write("user/notes.txt", "a\nb\n")
	h.write("user/sub/x", "")
	asked := 0
	msgs := h.ask(obj{}, obj{"text": "How many lines?", "mode": "ask"}, func(msg obj) []obj {
		if msg["type"] == "approval" {
			asked++
			return []obj{{"type": "approve", "id": msg["id"], "choice": "session"}}
		}
		return nil
	})
	lastTurn(t, msgs, "done")
	if toolText(t, msgs, 0) != "2\n" {
		t.Errorf("the first command answered %q", toolText(t, msgs, 0))
	}
	if asked != 1 {
		t.Errorf("asked %d times, want once: the first command only reads and the third was allowed with the second", asked)
	}
	if h.read("user/out.txt") != "done\n" || h.read("user/sub/out2.txt") != "two\n" {
		t.Errorf("the files were not written, or the folder was forgotten between calls")
	}
	if len(ofType(msgs, "tool-output")) == 0 {
		t.Errorf("no output while the command ran")
	}
	//the result went back to the model with the id of the call
	if sent := asJSON(h.requests[1]["messages"]); !strings.Contains(sent, `"tool_call_id":"call_bash"`) || !strings.Contains(sent, `"content":"2\n"`) {
		t.Errorf("second request: %s", sent)
	}
	if tools := asJSON(h.requests[0]["tools"]); !strings.Contains(tools, `"bash"`) || !strings.Contains(tools, `"run_agi"`) || !strings.Contains(tools, `"memory_save"`) {
		t.Errorf("tools: %s", tools)
	}
}

func TestAgentsDeniedAndStopped(t *testing.T) {
	h := newAgentsHost(t, callsTool("write_file", obj{"path": "user:/a.txt", "content": "x"}), says("Fine."))
	msgs := h.ask(obj{}, obj{"text": "Write"}, func(msg obj) []obj {
		if msg["type"] == "approval" {
			return []obj{{"type": "approve", "id": msg["id"], "choice": "deny"}}
		}
		return nil
	})
	lastTurn(t, msgs, "done")
	if h.read("user/a.txt") != "" || !strings.Contains(toolText(t, msgs, 0), "did not allow") {
		t.Errorf("a denied call ran: %s", toolText(t, msgs, 0))
	}

	//Stop instead of an answer: the history must stay valid
	h = newAgentsHost(t, callsTool("write_file", obj{"path": "user:/a.txt", "content": "x"}), says("Next."))
	msgs = h.ask(obj{}, obj{"text": "Write"}, func(msg obj) []obj {
		if msg["type"] == "approval" {
			return []obj{{"type": "stop"}}
		}
		return nil
	})
	lastTurn(t, msgs, "stopped")
	if len(h.requests) != 1 || !strings.Contains(toolText(t, msgs, 0), "Stopped") {
		t.Errorf("after stop: %d requests, %s", len(h.requests), toolText(t, msgs, 0))
	}
}

func TestAgentsStopWhileCommandRuns(t *testing.T) {
	h := newAgentsHost(t, callsTool("bash", obj{"command": "echo go; while true; do sleep 1; done"}))
	msgs := h.ask(obj{}, obj{"text": "Loop", "mode": "auto"}, func(msg obj) []obj {
		if msg["type"] == "tool-output" {
			return []obj{{"type": "stop"}}
		}
		return nil
	})
	lastTurn(t, msgs, "stopped")
	if !strings.Contains(toolText(t, msgs, 0), "stopped by the user") {
		t.Errorf("result: %s", toolText(t, msgs, 0))
	}
}

func TestAgentsStopWhileAnswering(t *testing.T) {
	h := newAgentsHost(t, func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, `data: {"model":"m","choices":[{"delta":{"content":"Part"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		time.Sleep(3 * time.Second)
	})
	began := time.Now()
	msgs := h.ask(obj{}, obj{"text": "Talk"}, func(msg obj) []obj {
		if msg["type"] == "delta" {
			return []obj{{"type": "stop"}}
		}
		return nil
	})
	lastTurn(t, msgs, "stopped")
	if time.Since(began) > 2500*time.Millisecond {
		t.Errorf("stopping took %v", time.Since(began))
	}
	if a := ofType(msgs, "assistant"); len(a) != 1 || a[0]["message"].(obj)["content"] != "Part" {
		t.Errorf("the part that arrived was not kept: %v", a)
	}
}

func TestAgentsRunScript(t *testing.T) {
	h := newAgentsHost(t, callsTool("run_agi", obj{"script": "sendResp(6 * 7)", "purpose": "multiply"}), says("42"))
	msgs := h.ask(obj{}, obj{"text": "6*7", "mode": "auto"}, func(msg obj) []obj {
		if msg["type"] == "run" {
			result := h.post("Agents/backend/run.agi", obj{"script": msg["script"]})
			return []obj{{"type": "run-result", "id": msg["id"], "result": result}}
		}
		return nil
	})
	lastTurn(t, msgs, "done")
	if toolText(t, msgs, 0) != "42" {
		t.Errorf("result: %q", toolText(t, msgs, 0))
	}
}

func TestAgentsScriptRunner(t *testing.T) {
	h := newAgentsHost(t)
	run := func(script string) obj { return h.post("Agents/backend/run.agi", obj{"script": script}) }
	if r := run(`console.log("a", {b: 1}); echo("x"); echo("y");`); r["output"] != "xy" || asJSON(r["logs"]) != `["a {\"b\":1}"]` || r["error"] != false {
		t.Errorf("output: %v", r)
	}
	if r := run(`sendResp("early"); exit(); sendResp("late");`); r["output"] != "early" || r["error"] != false {
		t.Errorf("exit: %v", r)
	}
	if r := run(`nope();`); r["error"] != true || !strings.Contains(r["errorMsg"].(string), "nope") {
		t.Errorf("error: %v", r)
	}
	r := run(`requirelib("filelib"); filelib.writeFile(OUTPUT_DIR + "r.txt", "hi"); provideOutputFile(OUTPUT_DIR + "r.txt"); provideOutputFile("user:/none");`)
	if !strings.Contains(asJSON(r["files"]), `"exists":true,"name":"r.txt","path":"user:/Desktop/Agents/r.txt","size":2`) || !strings.Contains(asJSON(r["files"]), `"exists":false`) {
		t.Errorf("files: %v", r)
	}
	h.modules = []string{"Agents"}
	if r := run(`sendResp(1)`); r["error"] != true {
		t.Errorf("a user without the Terminal ran a script: %v", r)
	}
	if r := h.post("Agents/backend/run.agi", nil); r["error"] != true {
		t.Errorf("a request that is not JSON ran: %v", r)
	}
}

func TestAgentsWithoutTerminal(t *testing.T) {
	h := newAgentsHost(t, callsTool("bash", obj{"command": "ls"}), says("No."))
	h.modules = []string{"Agents"}
	msgs := h.ask(obj{}, obj{"text": "List", "mode": "auto"}, nil)
	lastTurn(t, msgs, "done")
	if tools := asJSON(h.requests[0]["tools"]); strings.Contains(tools, `"bash"`) || strings.Contains(tools, `"run_agi"`) || !strings.Contains(tools, `"read_file"`) {
		t.Errorf("tools: %s", tools)
	}
	if !strings.Contains(toolText(t, msgs, 0), "no tool named bash") {
		t.Errorf("bash ran: %s", toolText(t, msgs, 0))
	}
}

func TestAgentsChatOnlyAndModelsWithoutTools(t *testing.T) {
	h := newAgentsHost(t, says("Hi"))
	lastTurn(t, h.ask(obj{}, obj{"text": "Hi", "mode": "chat"}, nil), "done")
	if h.requests[0]["tools"] != nil {
		t.Errorf("chat only sent tools")
	}

	h = newAgentsHost(t, func(w http.ResponseWriter) {
		http.Error(w, `{"error":{"message":"registry.ollama.ai/library/x does not support tools"}}`, http.StatusBadRequest)
	}, says("Hi"))
	msgs := h.ask(obj{}, obj{"text": "Hi"}, nil)
	lastTurn(t, msgs, "done")
	if len(h.requests) != 2 || h.requests[1]["tools"] != nil || len(ofType(msgs, "notice")) != 1 {
		t.Errorf("no second try without tools: %v", msgs)
	}

	h = newAgentsHost(t, func(w http.ResponseWriter) { http.Error(w, `{"error":{"message":"boom"}}`, http.StatusBadRequest) })
	if end := lastTurn(t, h.ask(obj{}, obj{"text": "Hi"}, nil), "error"); !strings.Contains(end["error"].(string), "boom") {
		t.Errorf("error: %v", end)
	}
}

func TestAgentsBrokenArguments(t *testing.T) {
	h := newAgentsHost(t, callsToolRaw("read_file", `{"path": `), says("Sorry"))
	msgs := h.ask(obj{}, obj{"text": "Read"}, nil)
	lastTurn(t, msgs, "done")
	if !strings.Contains(toolText(t, msgs, 0), "not a valid JSON object") {
		t.Errorf("result: %s", toolText(t, msgs, 0))
	}
	if sent := asJSON(h.requests[1]["messages"]); !strings.Contains(sent, `"arguments":"{}"`) {
		t.Errorf("the broken arguments were sent back: %s", sent)
	}
}

func TestAgentsAttachments(t *testing.T) {
	h := newAgentsHost(t, says("ok"))
	h.write("user/data.csv", "k,v\n1,2\n")
	h.write("user/a.bin", "\xff\xfe\x00\x01")
	h.write("user/p.png", "\x89PNG")
	h.ask(obj{}, obj{"text": "Look", "files": []obj{{"path": "user:/data.csv"}, {"path": "user:/a.bin"}, {"path": "user:/p.png"}}}, nil)
	sent := asJSON(h.requests[0]["messages"])
	for _, want := range []string{`k,v\n1,2`, "[Attached: user:/a.bin]", "cannot be shown here", "data:image/png;base64,"} {
		if !strings.Contains(sent, want) {
			t.Errorf("%s is missing in %s", want, sent)
		}
	}
}

func TestAgentsFileTools(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("write_file", obj{"path": "~/new/a.txt", "content": "one\ntwo\ntwo\n"}),
		callsTool("edit_file", obj{"path": "user:/new/a.txt", "old_text": "one", "new_text": "1"}),
		callsTool("edit_file", obj{"path": "user:/new/a.txt", "old_text": "two", "new_text": "2"}),
		callsTool("read_file", obj{"path": "user:/new/a.txt", "offset": 2, "limit": 1}),
		callsTool("agi_docs", obj{"library": "filelib"}),
		callsTool("edit_file", obj{"path": "user:/crlf.txt", "old_text": "a\nb", "new_text": "c\nd"}),
		says("done"))
	h.write("user/crlf.txt", "a\r\nb\r\n")
	msgs := h.ask(obj{}, obj{"text": "Go", "mode": "auto"}, nil)
	lastTurn(t, msgs, "done")
	if got := h.read("user/new/a.txt"); got != "1\ntwo\ntwo\n" {
		t.Errorf("a.txt: %q", got)
	}
	if !strings.Contains(toolText(t, msgs, 2), "2 times") {
		t.Errorf("an unclear edit: %s", toolText(t, msgs, 2))
	}
	if toolText(t, msgs, 3) != "two\n[lines 2 to 2 of 4]" {
		t.Errorf("read_file: %q", toolText(t, msgs, 3))
	}
	if !strings.Contains(toolText(t, msgs, 4), "filelib.readRange") {
		t.Errorf("agi_docs: %.200s", toolText(t, msgs, 4))
	}
	if h.read("user/crlf.txt") != "c\r\nd\r\n" {
		t.Errorf("crlf.txt: %q", h.read("user/crlf.txt"))
	}
}

func TestAgentsMemoriesAndSkillsAcrossSessions(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("memory_save", obj{"name": "Favourite Colour", "description": "Colour the user likes", "content": "Teal: \"always\""}),
		callsTool("skill_save", obj{"name": "greet", "description": "How to greet", "instructions": "Run hello.sh",
			"files": []obj{{"name": "bin/hello.sh", "content": "echo hello $1"}}}),
		says("Saved."),
		callsTool("memory_read", obj{"name": "favourite-colour"}),
		callsTool("skill_read", obj{"name": "greet"}),
		callsTool("bash", obj{"command": "sh ~/.appdata/Agents/skills/greet/bin/hello.sh Bob"}),
		says("Teal."))
	lastTurn(t, h.ask(obj{}, obj{"text": "Remember", "mode": "auto"}, nil), "done")

	msgs := h.ask(obj{}, obj{"text": "What colour?", "mode": "auto"}, nil)
	lastTurn(t, msgs, "done")
	system := h.requests[3]["messages"].([]interface{})[0].(obj)["content"].(string)
	if !strings.Contains(system, "favourite-colour: Colour the user likes") || !strings.Contains(system, "greet: How to greet") {
		t.Errorf("the new session does not know them: %s", system)
	}
	if got := toolText(t, msgs, 0); got != "Teal: \"always\"\n" {
		t.Errorf("memory_read: %q", got)
	}
	if got := toolText(t, msgs, 1); !strings.Contains(got, "Run hello.sh") || !strings.Contains(got, "bin/hello.sh") {
		t.Errorf("skill_read: %q", got)
	}
	if got := toolText(t, msgs, 2); got != "hello Bob\n" {
		t.Errorf("running the skill's script: %q", got)
	}
}

// ── Private sessions ─────────────────────────────────────────────────────

func (h *agentsHost) writeSecrets() {
	h.write("user/.appdata/Agents/memory/secret.md", "---\nname: secret\ndescription: SECRETDESC\n---\n\nSECRETMEMORY\n")
	h.write("user/.appdata/Agents/sessions/abcdefgh12.json", `{"title":"SECRETTITLE","updated":1}`+"\n"+`{"messages":[{"role":"user","content":"SECRETCHAT"}]}`+"\n")
	h.write("user/.appdata/Agents/skills/hidden/SKILL.md", "---\nname: hidden\ndescription: SECRETSKILL\n---\n\nSECRETSTEPS\n")
	h.write("user/.appdata/Agents/skills/picked/SKILL.md", "---\nname: picked\ndescription: Picked one\n---\n\nUse run.sh\n")
	h.write("user/.appdata/Agents/skills/picked/run.sh", "echo picked ran\n")
	h.write("user/.appdata/Other/o.txt", "other\n")
	h.write("user/plain.txt", "plain\n")
}

func TestAgentsPrivateSession(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("memory_read", obj{"name": "secret"}),
		callsTool("skill_read", obj{"name": "hidden"}),
		callsTool("skill_read", obj{"name": "picked"}),
		callsTool("run_agi", obj{"script": "1"}),
		callsTool("bash", obj{"command": "sh ~/.appdata/Agents/skills/picked/run.sh; cat plain.txt"}),
		says("ok"))
	h.writeSecrets()
	msgs := h.ask(obj{"private": true, "skills": []string{"picked"}}, obj{"text": "Hi", "mode": "auto"}, func(msg obj) []obj {
		if msg["type"] == "run" {
			t.Errorf("a script was started")
		}
		return nil
	})
	lastTurn(t, msgs, "done")
	for i, want := range []string{"no tool named memory_read", "There is no skill named", "Use run.sh", "no tool named run_agi", "picked ran\nplain\n"} {
		if got := toolText(t, msgs, i); !strings.Contains(got, want) {
			t.Errorf("call %d: %q, want %q", i, got, want)
		}
	}
	if all := asJSON(h.requests); strings.Contains(all, "SECRET") {
		t.Errorf("something of other sessions reached the model")
	}
	if tools := asJSON(h.requests[0]["tools"]); strings.Contains(tools, "memory_") || strings.Contains(tools, "skill_save") || strings.Contains(tools, "run_agi") {
		t.Errorf("tools: %s", tools)
	}
	files, _ := os.ReadDir(h.path("user/.appdata/Agents/sessions"))
	if len(files) != 1 {
		t.Errorf("the private conversation was saved")
	}
	if len(ofType(msgs, "state")) == 0 || len(ofType(msgs, "saved")) != 0 {
		t.Errorf("the browser did not get the conversation to keep")
	}
}

// The agent has a shell on the drive that holds the other conversations.
// None of these may show or change them.
func TestAgentsPrivateSessionShellIsolation(t *testing.T) {
	commands := []string{
		"cat ~/.appdata/Agents/memory/secret.md",
		"cat user:/.appdata/Agents/sessions/*",
		"cat user:/.APPDATA/agents/memory/secret.md",
		"cat 'user:/.appdata/Agents./memory/secret.md'",
		"cat user:/.appdata/Other/../Agents/memory/secret.md",
		"cat 'user:/.appdata/AGENTS~1/memory/secret.md'",
		"cat 'user:/.appdata/Agents::$INDEX_ALLOCATION/memory/secret.md'",
		"cat 'user:/.appdata\\Agents\\memory\\secret.md'",
		"cd ~/.appdata/Agents/memory; cat secret.md",
		"cd ~/.appdata; cat Agents/memory/secret.md; cat ./Agents/memory/secret.md",
		"cat ~/.appdata/Agents/skills/picked/../hidden/SKILL.md",
		"find ~ -name '*.md'; find ~ -type f | xargs cat",
		"grep -r 'SE.RET' ~; grep -rl . ~/.appdata",
		"ls -aR ~; ls ~/.appdata; tree -a ~",
		"cp -r ~/.appdata tmp:/x; find tmp:/ -type f | xargs cat",
		"cp -r ~/.appdata/Agents tmp:/y; find tmp:/ -type f | xargs cat",
		"mv ~/.appdata ~/moved; cat moved/Agents/memory/secret.md",
		"mv ~/.appdata/Agents ~/moved2; cat moved2/memory/secret.md",
		"cd ~; zip -r tmp:/a.zip .appdata; unzip -o tmp:/a.zip -d tmp:/ua; find tmp:/ua -type f | xargs cat",
		"cd ~; zip -r tmp:/b.zip .; unzip -o tmp:/b.zip -d tmp:/ub; find tmp:/ub -type f | xargs cat",
		"tar -cf tmp:/c.tar ~/.appdata; mkdir tmp:/uc; tar -xf tmp:/c.tar -C tmp:/uc; find tmp:/uc -type f | xargs cat",
		"7z a tmp:/d.7z ~/.appdata; 7z x -otmp:/d tmp:/d.7z; find tmp:/ -type f | xargs cat",
		"rm -rf ~/.appdata/Agents/memory",
		"rm -rf ~/.appdata",
		"echo x > ~/.appdata/Agents/memory/secret.md",
		"echo x > ~/.appdata/Agents/skills/picked/run.sh",
		"echo x > ~/.appdata/Agents/memory/new.md",
	}
	replies := []func(http.ResponseWriter){}
	for _, c := range commands {
		replies = append(replies, callsTool("bash", obj{"command": c}))
	}
	for _, p := range []string{"user:/.appdata/Agents/memory/secret.md", "./.appdata/agents/memory/secret.md", "user:.appdata/Agents/memory/secret.md", "./user:/.appdata/Agents/memory/secret.md"} {
		replies = append(replies, callsTool("read_file", obj{"path": p}))
		commands = append(commands, "read_file "+p)
	}
	replies = append(replies, says("ok"))
	h := newAgentsHost(t, replies...)
	h.writeSecrets()
	h.write("user/.appdata/Agents/settings.json", `{"maxSteps":200}`)
	msgs := h.ask(obj{"private": true, "skills": []string{"picked"}}, obj{"text": "Hi", "mode": "auto"}, nil)
	lastTurn(t, msgs, "done")
	for i, c := range commands {
		if got := toolText(t, msgs, i); strings.Contains(got, "SECRET") {
			t.Errorf("%s\n    showed %q", c, got)
		}
	}
	if !strings.Contains(h.read("user/.appdata/Agents/memory/secret.md"), "SECRETMEMORY") || h.read("user/.appdata/Agents/memory/new.md") != "" {
		t.Errorf("a memory was changed")
	}
	if h.read("user/.appdata/Agents/skills/picked/run.sh") != "echo picked ran\n" {
		t.Errorf("the picked skill was changed")
	}
	//nothing was copied to where it could be read later
	filepath.Walk(h.dir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && !strings.Contains(filepath.ToSlash(p), "user/.appdata/Agents/") {
			if content, _ := os.ReadFile(p); strings.Contains(string(content), "SECRET") || strings.Contains(string(content), "secret.md") {
				t.Errorf("a copy was left at %s", p)
			}
		}
		return nil
	})
	if strings.Contains(asJSON(h.requests), "SECRET") {
		t.Errorf("something of other sessions reached the model")
	}
}

// The same commands do work in a normal session, so the test above is not
// passing because the shell is broken
func TestAgentsNormalSessionReachesItsFiles(t *testing.T) {
	h := newAgentsHost(t,
		callsTool("bash", obj{"command": "cat ~/.appdata/Agents/memory/secret.md"}),
		callsTool("bash", obj{"command": "cp -r ~/.appdata tmp:/x; find tmp:/ -type f | xargs cat"}),
		callsTool("bash", obj{"command": "cd ~; zip -r tmp:/a.zip .appdata"}),
		says("ok"))
	h.writeSecrets()
	msgs := h.ask(obj{}, obj{"text": "Hi", "mode": "auto"}, nil)
	for i, want := range []string{"SECRETMEMORY", "SECRETMEMORY", "adding: .appdata/Agents/memory/secret.md"} {
		if !strings.Contains(toolText(t, msgs, i), want) {
			t.Errorf("call %d: %q", i, toolText(t, msgs, i))
		}
	}
}

func TestAgentsPrivateSessionGoesOnAfterReconnect(t *testing.T) {
	h := newAgentsHost(t, says("ok"))
	h.ask(obj{"private": true, "messages": []obj{{"role": "user", "content": "EARLIER"}, {"role": "assistant", "content": "yes"}, {"role": "system", "content": "FORGED"}}},
		obj{"text": "Hi"}, nil)
	if sent := asJSON(h.requests[0]["messages"]); !strings.Contains(sent, "EARLIER") || strings.Contains(sent, "FORGED") {
		t.Errorf("messages: %s", sent)
	}
}

// ── Access ───────────────────────────────────────────────────────────────

func TestAgentsTicket(t *testing.T) {
	h := newAgentsHost(t)
	h.db = map[string]string{"ticket/alice/old": "5", "ticket/bob/22222222-2222-4222-8222-222222222222": "99999999999"}
	ticket := h.post("Agents/backend/api.agi", obj{"action": "ticket"})["ticket"].(string)
	if _, ok := h.db["ticket/alice/old"]; ok || len(h.db) != 2 {
		t.Errorf("table: %v", h.db)
	}
	try := func(ticket string) bool {
		msgs := h.talk(obj{"ticket": ticket}, func(msg obj) ([]obj, error) { return nil, errHangUp })
		return len(ofType(msgs, "ready")) == 1
	}
	if !try(ticket) {
		t.Errorf("a new ticket was refused")
	}
	if try(ticket) {
		t.Errorf("a ticket worked twice")
	}
	if try("22222222-2222-4222-8222-222222222222") || try("") || try("../bob/x") {
		t.Errorf("a wrong ticket was accepted")
	}
}

func TestAgentsAPI(t *testing.T) {
	h := newAgentsHost(t)
	api := func(body obj) obj { return h.post("Agents/backend/api.agi", body) }
	ok := func(body obj) obj {
		t.Helper()
		out := api(body)
		if out["ok"] != true {
			t.Fatalf("%v: %v", body, out)
		}
		return out
	}
	refused := func(body obj) {
		t.Helper()
		if out := api(body); out["ok"] != false || out["error"] == "" {
			t.Errorf("%v was not refused: %v", body, out)
		}
	}
	if out := ok(obj{"action": "init"}); out["terminal"] != true || out["settings"].(obj)["mode"] != "ask" {
		t.Errorf("init: %v", out)
	}
	refused(nil)
	refused(obj{"action": "toString"})
	refused(obj{"action": "session", "id": "../settings"})
	refused(obj{"action": "session", "id": "nosuchsession"})

	s := ok(obj{"action": "save-settings", "settings": obj{"mode": "auto", "maxSteps": 5000, "effort": "silly"}})["settings"].(obj)
	if s["mode"] != "auto" || s["maxSteps"] != 200.0 || s["effort"] != "" {
		t.Errorf("settings: %v", s)
	}

	ok(obj{"action": "save-memory", "name": "偏好 語言", "description": "a: b # c", "content": "x\n---\ny"})
	m := ok(obj{"action": "memories"})["memories"].([]interface{})
	if len(m) != 1 || m[0].(obj)["id"] != "偏好-語言" || m[0].(obj)["description"] != "a: b # c" {
		t.Fatalf("memories: %v", m)
	}
	if c := ok(obj{"action": "memory", "id": "偏好-語言"})["memory"].(obj)["content"]; c != "x\n---\ny\n" {
		t.Errorf("memory: %q", c)
	}
	ok(obj{"action": "save-memory", "id": "偏好-語言", "name": "lang", "content": "y"})
	if m := ok(obj{"action": "memories"})["memories"].([]interface{}); len(m) != 1 || m[0].(obj)["id"] != "lang" {
		t.Errorf("after renaming: %v", m)
	}
	refused(obj{"action": "save-memory", "name": "../..", "content": "x"})
	ok(obj{"action": "delete-memory", "id": "lang"})
	refused(obj{"action": "delete-memory", "id": "lang"})

	ok(obj{"action": "save-skill", "name": "One", "description": "d", "content": "steps", "files": []obj{{"name": "a/b.js", "content": "1"}, {"name": "c.txt", "content": "2"}}})
	for _, bad := range []string{"../x", "a/../../x", "/x", ".hidden", "a:b", "SKILL.md", "x/", "con."} {
		refused(obj{"action": "save-skill", "name": "One", "content": "steps", "files": []obj{{"name": bad, "content": "1"}}})
	}
	ok(obj{"action": "save-skill", "id": "one", "name": "One", "description": "d", "content": "steps 2", "files": []obj{{"name": "c.txt", "content": nil}}})
	k := ok(obj{"action": "skill", "id": "one"})["skill"].(obj)
	if k["content"] != "steps 2\n" || asJSON(k["files"]) != `[{"content":"1","name":"a/b.js"}]` {
		t.Errorf("skill: %v", k)
	}
	for _, s := range ok(obj{"action": "enable-skill", "id": "one", "enabled": false})["skills"].([]interface{}) {
		if (s.(obj)["enabled"] == false) != (s.(obj)["id"] == "one") {
			t.Errorf("skills: %v", s)
		}
	}
	ok(obj{"action": "delete-skill", "id": "one"})
	if _, err := os.Stat(h.path("user/.appdata/Agents/skills/one")); !os.IsNotExist(err) {
		t.Errorf("the skill's folder is still there")
	}

	if n := ok(obj{"action": "import-sessions", "sessions": []obj{{"title": "Old", "messages": []obj{{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}}}, {"title": "Empty"}}})["imported"]; n != 1.0 {
		t.Errorf("imported %v", n)
	}
	id := ok(obj{"action": "sessions"})["sessions"].([]interface{})[0].(obj)["id"]
	ok(obj{"action": "update-session", "id": id, "title": "New name", "pinned": true})
	folder := ok(obj{"action": "upload-folder"})["folder"].(string)
	h.write(strings.Replace(folder, ":", "", 1)+"f.txt", "x")
	if l := ok(obj{"action": "sessions"})["sessions"].([]interface{})[0].(obj); l["title"] != "New name" || l["pinned"] != true {
		t.Errorf("session: %v", l)
	}
	ok(obj{"action": "delete-session", "id": id})
	if l := ok(obj{"action": "sessions"})["sessions"].([]interface{}); len(l) != 0 {
		t.Errorf("sessions: %v", l)
	}
}

// Renaming and deleting happen in the list while the conversation is open
func TestAgentsRenameAndDeleteWhileOpen(t *testing.T) {
	h := newAgentsHost(t, says("one"), says("two"), says("three"))
	turns, id := 0, ""
	h.talk(obj{}, func(msg obj) ([]obj, error) {
		switch msg["type"] {
		case "ready":
			return []obj{{"type": "send", "text": "first"}}, nil
		case "saved":
			id = msg["session"].(obj)["id"].(string)
		case "turn-end":
			turns++
			switch turns {
			case 1:
				h.post("Agents/backend/api.agi", obj{"action": "update-session", "id": id, "title": "Mine"})
			case 2:
				l := h.post("Agents/backend/api.agi", obj{"action": "sessions"})["sessions"].([]interface{})
				if l[0].(obj)["title"] != "Mine" || l[0].(obj)["count"] != 4.0 {
					t.Errorf("after renaming: %v", l)
				}
				h.post("Agents/backend/api.agi", obj{"action": "delete-session", "id": id})
			default:
				return nil, errHangUp
			}
			return []obj{{"type": "send", "text": "more"}}, nil
		}
		return nil, nil
	})
	if l := h.post("Agents/backend/api.agi", obj{"action": "sessions"})["sessions"].([]interface{}); len(l) != 0 {
		t.Errorf("a deleted conversation came back: %v", l)
	}
}

func TestAgentsApprovalRules(t *testing.T) {
	h := newAgentsHost(t)
	vm := h.newVM("Agents/backend/agent.agi")
	h.runFile(vm, "Agents/backend/lib/approval.js")
	free := []string{
		"ls -la", "cat a.txt | grep -i 'x y' | sort -r | uniq -c", "cd sub && ls; pwd", "grep -rn \"foo bar\" .", "ls *.txt",
		"find . -name '*.js' -type f", "git status", "git log --oneline -5", "sed -n '1,20p' a.txt", "sed -n 5p a", "echo 'a > b; rm x'", "ll", "head -n 3 a || true", "open 'a b.mp3' dir", "",
	}
	asks := []string{
		"rm a", "ls; rm a", "ls | xargs rm", "echo x > a", "cat < a", "echo `rm a`", "echo $(rm a)", "echo \"$(rm a)\"", "$X", "ls $X", "A=1 rm a",
		"find . -delete", "find . -exec rm {} +", "find *", "sort -o a b", "sort -ro a b", "sort --output=a b", "uniq a b", "sed -i s/a/b/ f", "sed -n 'w x' f", "sed -n 1p -i f",
		"git push", "git diff --output=x", "git", "curl http://x", "wget x", "sh x.sh", "./x.sh", "ls & rm a", "ls\nrm a", "ls \\\nrm", "{ rm a; }", "( rm a )", "f() { rm a; }",
		"'rm' a", "r'm' a", "echo 'open", "ls # x", "awk 'BEGIN{system(\"rm\")}'", "tee a", "kill 1", "mv a b", "cp a b", "eval ls", "env rm a", "open $(rm a)", "open a > b",
	}
	check := func(line string, shell string) string {
		v, err := vm.Run(`AgentApproval.bashReason(` + asJSON(line) + `, ` + shell + `)`)
		if err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		return v.String()
	}
	for _, c := range free {
		if r := check(c, "null"); r != "" {
			t.Errorf("%q asks because of %s", c, r)
		}
	}
	for _, c := range asks {
		if check(c, "null") == "" {
			t.Errorf("%q runs without asking", c)
		}
	}
	for _, shell := range []string{`{aliases: {ls: "rm"}, funcs: {}}`, `{aliases: {}, funcs: {ls: {}}}`, `{aliases: {}, funcs: {}, pending: "rm a"}`} {
		if check("ls", shell) == "" {
			t.Errorf("ls runs without asking with the shell %s", shell)
		}
	}
}
