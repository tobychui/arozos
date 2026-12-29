package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeServer answers like an MCP server and remembers what it was asked.
type fakeServer struct {
	t      *testing.T
	modern bool
	sse    bool
	key    string //wanted in Authorization

	mu       sync.Mutex
	requests []fakeRequest
	sessions map[string]bool
	issued   int
	onCall   func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool
	tools    string
}

type fakeRequest struct {
	Method string
	Header http.Header
	Params map[string]interface{}
}

const echoTools = `[{"name":"echo","title":"Echo","description":"Says it again","inputSchema":{"$schema":"x","type":"object","properties":{"text":{"type":"string"}}}},
	{"name":"add.numbers","description":"Adds","inputSchema":{"type":"object","properties":{"a":{"type":"number"}}}}]`

func newFake(t *testing.T, modern bool) *fakeServer {
	return &fakeServer{t: t, modern: modern, sessions: map[string]bool{}, tools: echoTools}
}

func (f *fakeServer) start() *httptest.Server {
	server := httptest.NewServer(f)
	f.t.Cleanup(server.Close)
	return server
}

func (f *fakeServer) asked(method string) []fakeRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []fakeRequest{}
	for _, r := range f.requests {
		if r.Method == method {
			out = append(out, r)
		}
	}
	return out
}

func (f *fakeServer) forgetSessions() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions = map[string]bool{}
}

func (f *fakeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if f.key != "" && r.Header.Get("Authorization") != "Bearer "+f.key {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodDelete {
		f.mu.Lock()
		f.requests = append(f.requests, fakeRequest{Method: "DELETE", Header: r.Header.Clone()})
		f.mu.Unlock()
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var m struct {
		ID     json.RawMessage        `json:"id"`
		Method string                 `json:"method"`
		Params map[string]interface{} `json:"params"`
	}
	if err := json.NewDecoder(r.Body).Decode(&m); err != nil {
		f.t.Errorf("request is not JSON: %v", err)
	}
	f.mu.Lock()
	f.requests = append(f.requests, fakeRequest{Method: m.Method, Header: r.Header.Clone(), Params: m.Params})
	f.mu.Unlock()

	if f.modern {
		if r.Header.Get("MCP-Protocol-Version") != ModernVersion || r.Header.Get("Mcp-Method") != m.Method {
			f.fail(w, 400, m.ID, codeHeaderMismatch, "headers are missing")
			return
		}
		meta, _ := m.Params["_meta"].(map[string]interface{})
		if meta[metaVersion] != ModernVersion || meta[metaClientInfo] == nil || meta[metaCapabilities] == nil {
			f.fail(w, 400, m.ID, -32602, "_meta is missing")
			return
		}
	} else if m.Method != "initialize" {
		f.mu.Lock()
		known := f.sessions[r.Header.Get("Mcp-Session-Id")]
		f.mu.Unlock()
		if !known {
			status := http.StatusBadRequest
			if r.Header.Get("Mcp-Session-Id") != "" {
				status = http.StatusNotFound
			}
			f.fail(w, status, nil, -32000, "Bad Request: No valid session ID provided")
			return
		}
	}

	switch m.Method {
	case "server/discover":
		f.answer(w, m.ID, `{"resultType":"complete","supportedVersions":["2026-07-28"],"capabilities":{"tools":{}},"instructions":"Echo first","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"fake","version":"2"}}}`)
	case "initialize":
		f.mu.Lock()
		f.issued++
		session := fmt.Sprintf("session-%d", f.issued)
		f.sessions[session] = true
		f.mu.Unlock()
		w.Header().Set("Mcp-Session-Id", session)
		f.answer(w, m.ID, `{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"old fake","version":"1"}}`)
	case "notifications/initialized", "notifications/cancelled", "":
		w.WriteHeader(http.StatusAccepted)
	case "tools/list":
		f.answer(w, m.ID, `{"tools":`+f.tools+`}`)
	case "tools/call":
		if f.onCall != nil && f.onCall(w, r, m.ID, m.Params) {
			return
		}
		args, _ := m.Params["arguments"].(map[string]interface{})
		text, _ := json.Marshal(args["text"])
		f.answer(w, m.ID, `{"content":[{"type":"text","text":`+string(text)+`}]}`)
	default:
		f.fail(w, 200, m.ID, codeMethodNotFound, "Method not found")
	}
}

func (f *fakeServer) answer(w http.ResponseWriter, id json.RawMessage, result string) {
	body := `{"jsonrpc":"2.0","id":` + string(id) + `,"result":` + strings.ReplaceAll(result, "\n", " ") + `}`
	if f.sse {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		io.WriteString(w, ": hello\r\n\r\nevent: message\r\ndata: "+body+"\r\n\r\n")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	io.WriteString(w, body)
}

func (f *fakeServer) fail(w http.ResponseWriter, status int, id json.RawMessage, code int, message string) {
	if id == nil {
		id = json.RawMessage("null")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"error":{"code":%d,"message":%q}}`, id, code, message)
}

func testContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func TestBothProtocols(t *testing.T) {
	for _, test := range []struct {
		name     string
		modern   bool
		sse      bool
		protocol string
		server   string
	}{
		{"modern", true, false, ModernVersion, "fake 2"},
		{"modern stream", true, true, ModernVersion, "fake 2"},
		{"legacy", false, false, "2025-06-18", "old fake 1"},
		{"legacy stream", false, true, "2025-06-18", "old fake 1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			fake := newFake(t, test.modern)
			fake.sse = test.sse
			client := NewClient(ClientOptions{URL: fake.start().URL, Version: "9"})
			ctx := testContext(t)
			tools, skipped, err := client.ListTools(ctx)
			if err != nil {
				t.Fatalf("list: %v", err)
			}
			if len(tools) != 2 || skipped != 0 || tools[0].Name != "echo" || tools[0].Title != "Echo" {
				t.Fatalf("tools: %+v, skipped %d", tools, skipped)
			}
			if client.Protocol() != test.protocol || client.Info().String() != test.server {
				t.Errorf("connected to %q with %q", client.Info(), client.Protocol())
			}
			result, err := client.CallTool(ctx, "echo", json.RawMessage(`{"text":"你好"}`), nil)
			if err != nil {
				t.Fatalf("call: %v", err)
			}
			if result.Text() != "你好" || result.IsError {
				t.Errorf("result: %+v", result)
			}
			call := fake.asked("tools/call")[0]
			if test.modern && call.Header.Get("Mcp-Name") != "echo" {
				t.Errorf("Mcp-Name is %q", call.Header.Get("Mcp-Name"))
			}
			if !test.modern && (call.Header.Get("Mcp-Session-Id") != "session-1" || call.Header.Get("MCP-Protocol-Version") != "2025-06-18") {
				t.Errorf("headers of an older call: %v", call.Header)
			}
			client.Close(ctx)
			if got := len(fake.asked("DELETE")); got != map[bool]int{true: 0, false: 1}[test.modern] {
				t.Errorf("sessions ended: %d", got)
			}
		})
	}
}

func TestSessionLostIsRenewedOnce(t *testing.T) {
	fake := newFake(t, false)
	client := NewClient(ClientOptions{URL: fake.start().URL})
	ctx := testContext(t)
	if err := client.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	fake.forgetSessions()
	result, err := client.CallTool(ctx, "echo", json.RawMessage(`{"text":"again"}`), nil)
	if err != nil || result.Text() != "again" {
		t.Fatalf("after a restart of the server: %v, %v", result, err)
	}
	if got := len(fake.asked("initialize")); got != 2 {
		t.Errorf("signed on %d times", got)
	}
}

func TestRefusedKeyIsNotTriedTwice(t *testing.T) {
	fake := newFake(t, false)
	fake.key = "right"
	server := fake.start()
	client := NewClient(ClientOptions{URL: server.URL, Headers: map[string]string{"Authorization": "Bearer wrong"}})
	_, _, err := client.ListTools(testContext(t))
	if got := describe(err); got.Code != CodeAuth {
		t.Fatalf("error %q (%s)", got, got.Code)
	}
	if len(fake.asked("initialize")) != 0 {
		t.Error("the older protocol was tried after 401")
	}
	client = NewClient(ClientOptions{URL: server.URL, Headers: map[string]string{"Authorization": "Bearer right"}})
	if _, _, err := client.ListTools(testContext(t)); err != nil {
		t.Fatalf("with the right key: %v", err)
	}
}

func TestSilentServerGetsOlderProtocol(t *testing.T) {
	old := discoverTimeout
	discoverTimeout = 100 * time.Millisecond
	defer func() { discoverTimeout = old }()
	fake := newFake(t, false)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Mcp-Method") == "server/discover" {
			io.Copy(io.Discard, r.Body)
			<-r.Context().Done()
			return
		}
		fake.ServeHTTP(w, r)
	}))
	defer server.Close()
	client := NewClient(ClientOptions{URL: server.URL})
	if err := client.Connect(testContext(t)); err != nil {
		t.Fatal(err)
	}
	if client.Protocol() != "2025-06-18" {
		t.Errorf("protocol %q", client.Protocol())
	}
}

func TestErrorsAreDescribed(t *testing.T) {
	respond := func(status int, kind string, body string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", kind)
			w.WriteHeader(status)
			io.WriteString(w, body)
		}
	}
	for _, test := range []struct {
		name    string
		handler http.HandlerFunc
		code    string
	}{
		{"a website", respond(200, "text/html", "<html></html>"), CodeNotMCP},
		{"no such page", respond(404, "text/plain", "not found"), CodeNotMCP},
		{"only GET", respond(405, "text/plain", ""), CodeNotMCP},
		{"forbidden", respond(403, "text/plain", ""), CodeAuth},
		{"broken", respond(500, "text/plain", "oops"), CodeServer},
		{"empty", respond(200, "application/json", ""), CodeNotMCP},
		{"empty stream", respond(200, "text/event-stream", ""), CodeNotMCP},
		{"null", respond(200, "application/json", "null"), CodeNotMCP},
		{"list", respond(200, "application/json", "[]"), CodeNotMCP},
		{"unknown version", respond(400, "application/json", `{"jsonrpc":"2.0","id":1,"error":{"code":-32022,"message":"too old","data":{"supported":["2030-01-01"]}}}`), CodeServer},
		{"other server", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://127.0.0.1:1/elsewhere", http.StatusTemporaryRedirect)
		}, CodeMoved},
		{"too large", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			chunk := strings.Repeat(" ", 1<<20)
			for i := 0; i < 20; i++ {
				if _, err := io.WriteString(w, chunk); err != nil {
					return
				}
			}
		}, CodeServer},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(test.handler)
			defer server.Close()
			_, _, err := NewClient(ClientOptions{URL: server.URL}).ListTools(testContext(t))
			if err == nil {
				t.Fatal("no error")
			}
			got := describe(err)
			if got.Code != test.code {
				t.Errorf("code %s for %v", got.Code, err)
			}
			if strings.Contains(got.Message, "127.0.0.1") {
				t.Errorf("the message gives the address away: %s", got.Message)
			}
		})
	}
	server := httptest.NewServer(http.NotFoundHandler())
	server.Close()
	if err := NewClient(ClientOptions{URL: server.URL}).Connect(testContext(t)); describe(err).Code != CodeUnreachable {
		t.Errorf("closed port: %v", err)
	}
}

func TestRedirectOnTheSameServerIsFollowed(t *testing.T) {
	fake := newFake(t, true)
	fake.key = "k"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/mcp" {
			http.Redirect(w, r, "/mcp/", http.StatusTemporaryRedirect)
			return
		}
		fake.ServeHTTP(w, r)
	}))
	defer server.Close()
	client := NewClient(ClientOptions{URL: server.URL + "/mcp", Headers: map[string]string{"Authorization": "Bearer k"}})
	if _, _, err := client.ListTools(testContext(t)); err != nil {
		t.Fatal(err)
	}
}

func TestProgressPingAndResume(t *testing.T) {
	fake := newFake(t, false)
	pinged := make(chan string, 4)
	var token float64
	inner := fake.start()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			if r.Header.Get("Last-Event-ID") != "e1" {
				t.Errorf("Last-Event-ID %q", r.Header.Get("Last-Event-ID"))
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: {\"jsonrpc\":\"2.0\",\"id\":\"%.0f\",\ndata: \"result\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}", token)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), `"id":"s1"`) || strings.Contains(string(body), `"id":"s2"`) {
			pinged <- string(body)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		fake.ServeHTTP(w, r)
	}))
	defer server.Close()
	_ = inner
	fake.onCall = func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool {
		meta := params["_meta"].(map[string]interface{})
		token = meta["progressToken"].(float64)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "id: e1\nretry: 10\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progressToken\":%.0f,\"progress\":1,\"total\":2,\"message\":\"half\"}}\n\n", token)
		io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"id\":\"s1\",\"method\":\"ping\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"s2\",\"method\":\"sampling/createMessage\"}\n\n")
		return true
	}
	client := NewClient(ClientOptions{URL: server.URL})
	var seen []string
	result, err := client.CallTool(testContext(t), "echo", nil, func(progress float64, total float64, message string) {
		seen = append(seen, fmt.Sprintf("%v/%v %s", progress, total, message))
	})
	if err != nil || result.Text() != "done" {
		t.Fatalf("%v, %v", result, err)
	}
	if !reflect.DeepEqual(seen, []string{"1/2 half"}) {
		t.Errorf("progress: %v", seen)
	}
	if first := <-pinged; !strings.Contains(first, `"result":{}`) {
		t.Errorf("answer to ping: %s", first)
	}
	if second := <-pinged; !strings.Contains(second, "-32601") {
		t.Errorf("answer to sampling: %s", second)
	}
}

func TestStoppedCallIsCancelled(t *testing.T) {
	fake := newFake(t, false)
	started := make(chan struct{})
	fake.onCall = func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		return true
	}
	client := NewClient(ClientOptions{URL: fake.start().URL})
	ctx, cancel := context.WithCancel(testContext(t))
	go func() {
		<-started
		time.Sleep(50 * time.Millisecond)
		cancel()
	}()
	_, err := client.CallTool(ctx, "echo", nil, nil)
	if !errors.Is(err, context.Canceled) || describe(err).Code != CodeStopped {
		t.Fatalf("error %v", err)
	}
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if notes := fake.asked("notifications/cancelled"); len(notes) == 1 {
			if notes[0].Params["requestId"] == nil {
				t.Error("the note names no request")
			}
			return
		}
		if time.Now().After(end) {
			t.Fatal("the server was not told")
		}
	}
}

func TestInputRequired(t *testing.T) {
	fake := newFake(t, true)
	round := 0
	fake.onCall = func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool {
		round++
		if params["requestState"] == "step1" {
			fake.answer(w, id, `{"resultType":"complete","content":[{"type":"text","text":"ok"}]}`)
		} else {
			fake.answer(w, id, `{"resultType":"input_required","requestState":"step1"}`)
		}
		return true
	}
	client := NewClient(ClientOptions{URL: fake.start().URL})
	result, err := client.CallTool(testContext(t), "echo", nil, nil)
	if err != nil || result.Text() != "ok" || round != 2 {
		t.Fatalf("%v, %v after %d rounds", result, err, round)
	}

	for name, answer := range map[string]string{
		"asks the user": `{"resultType":"input_required","requestState":"x","inputRequests":{"a":{"method":"elicitation/create"}}}`,
		"never ends":    `{"resultType":"input_required","requestState":"x"}`,
	} {
		fake.onCall = func(w http.ResponseWriter, r *http.Request, id json.RawMessage, params map[string]interface{}) bool {
			fake.answer(w, id, answer)
			return true
		}
		_, err := client.CallTool(testContext(t), "echo", nil, nil)
		var unsupported *UnsupportedError
		if !errors.As(err, &unsupported) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestHeaderParams(t *testing.T) {
	fake := newFake(t, true)
	fake.tools = `[
		{"name":"route","inputSchema":{"type":"object","properties":{
			"region":{"type":"string","x-mcp-header":"Region"},
			"options":{"type":"object","properties":{"count":{"type":"integer","x-mcp-header":"Count"},"dry":{"type":"boolean","x-mcp-header":"Dry"}}}}}},
		{"name":"twice","inputSchema":{"type":"object","properties":{"a":{"type":"string","x-mcp-header":"X"},"b":{"type":"string","x-mcp-header":"x"}}}},
		{"name":"number","inputSchema":{"type":"object","properties":{"a":{"type":"number","x-mcp-header":"X"}}}},
		{"name":"injected","inputSchema":{"type":"object","properties":{"a":{"type":"string","x-mcp-header":"X\r\nY: 1"}}}},
		{"name":"in a list","inputSchema":{"type":"object","properties":{"a":{"type":"array","items":{"type":"string","x-mcp-header":"X"}}}}},
		{"name":"only data","inputSchema":{"type":"object","properties":{"x-mcp-header":{"type":"string","default":{"x-mcp-header":"?"}}}}}]`
	client := NewClient(ClientOptions{URL: fake.start().URL})
	ctx := testContext(t)
	tools, skipped, err := client.ListTools(ctx)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, tool := range tools {
		names = append(names, tool.Name)
	}
	if !reflect.DeepEqual(names, []string{"route", "only data"}) || skipped != 4 {
		t.Fatalf("tools %v, skipped %d", names, skipped)
	}
	if _, err := client.CallTool(ctx, "route", json.RawMessage(`{"region":"東京","options":{"count":3,"dry":true}}`), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CallTool(ctx, "route", json.RawMessage(`{"region":"eu","options":null}`), nil); err != nil {
		t.Fatal(err)
	}
	calls := fake.asked("tools/call")
	first, second := calls[0].Header, calls[1].Header
	if first.Get("Mcp-Param-Region") != "=?base64?5p2x5Lqs?=" || first.Get("Mcp-Param-Count") != "3" || first.Get("Mcp-Param-Dry") != "true" {
		t.Errorf("headers: %v", first)
	}
	if second.Get("Mcp-Param-Region") != "eu" || len(second.Values("Mcp-Param-Count")) != 0 {
		t.Errorf("headers: %v", second)
	}
}

func TestEncodeHeaderValue(t *testing.T) {
	for value, want := range map[string]string{
		"plain text":      "plain text",
		"":                "",
		" space":          "=?base64?IHNwYWNl?=",
		"a\nb":            "=?base64?YQpi?=",
		"=?base64?eA==?=": "=?base64?PT9iYXNlNjQ/ZUE9PT89?=",
	} {
		if got := encodeHeaderValue(value); got != want {
			t.Errorf("%q became %q, want %q", value, got, want)
		}
	}
}

func TestReadOnlyHint(t *testing.T) {
	for annotations, want := range map[string]bool{
		"": false, "null": false, "{}": false, `{"readOnlyHint":false}`: false, `{"readOnlyHint":"true"}`: false,
		`{"readOnlyHint":1}`: false, `{"destructiveHint":false}`: false, `{"readOnlyHint":true,"title":"Look"}`: true,
	} {
		tool := Tool{Annotations: json.RawMessage(annotations)}
		if got := tool.ReadOnly(); got != want {
			t.Errorf("%s: %v", annotations, got)
		}
	}
}

func TestToolPagesAndLimits(t *testing.T) {
	page := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		json.NewDecoder(r.Body).Decode(&m)
		w.Header().Set("Content-Type", "application/json")
		if m.Method == "server/discover" {
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"supportedVersions":["%s"]}}`, m.ID, ModernVersion)
			return
		}
		page++
		tools := []string{`{"name":""}`, `42`, `{"name":"huge","inputSchema":{"type":"object","x":"` + strings.Repeat("x", maxToolSchema) + `"}}`}
		for i := 0; i < 30; i++ {
			tools = append(tools, fmt.Sprintf(`{"name":"t%d_%d","description":%q}`, page, i, strings.Repeat("字", maxToolDescription+5)))
		}
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"tools":[%s],"nextCursor":"p%d"}}`, m.ID, strings.Join(tools, ","), page)
	}))
	defer server.Close()
	tools, skipped, err := NewClient(ClientOptions{URL: server.URL}).ListTools(testContext(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) != maxTools || skipped == 0 || page != 7 {
		t.Errorf("%d tools on %d pages, skipped %d", len(tools), page, skipped)
	}
	if got := len([]rune(tools[0].Description)); got != maxToolDescription+1 {
		t.Errorf("description of %d characters", got)
	}
	if string(tools[0].InputSchema) != `{"type":"object","properties":{}}` {
		t.Errorf("schema %s", tools[0].InputSchema)
	}
}

func TestResultText(t *testing.T) {
	for _, test := range []struct{ name, result, want string }{
		{"texts", `{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}`, "a\n\nb"},
		{"picture", `{"content":[{"type":"image","data":"AA==","mimeType":"image/png"}]}`, "[image image/png]"},
		{"link", `{"content":[{"type":"resource_link","uri":"https://x.test/a","name":"A"}]}`, "[A] https://x.test/a"},
		{"document", `{"content":[{"type":"resource","resource":{"uri":"file:///a.txt","text":"hello"}}]}`, "file:///a.txt\nhello"},
		{"file", `{"content":[{"type":"resource","resource":{"uri":"file:///a.bin","blob":"AA=="}}]}`, "[file file:///a.bin]"},
		{"no resource", `{"content":[{"type":"resource"}]}`, ""},
		{"structured only", `{"content":[],"structuredContent":{"a":1}}`, `{"a":1}`},
		{"nothing", `{}`, ""},
	} {
		var result CallResult
		if err := json.Unmarshal([]byte(test.result), &result); err != nil {
			t.Fatal(err)
		}
		if got := result.Text(); got != test.want {
			t.Errorf("%s: %q", test.name, got)
		}
	}
}
