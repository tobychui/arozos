package agi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/aiservers/mcp"
)

// startMCPServer runs an MCP server with a few tools: echo, fail, picture,
// the only one marked as read only, and slow, which reports progress and only
// ends when the caller leaves.
func startMCPServer(t *testing.T) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name      string            `json:"name"`
				Arguments map[string]string `json:"arguments"`
			} `json:"params"`
		}
		json.NewDecoder(r.Body).Decode(&m)
		result := ""
		switch m.Method + " " + m.Params.Name {
		case "server/discover ":
			result = `{"supportedVersions":["` + mcp.ModernVersion + `"],"instructions":"Be kind"}`
		case "tools/list ":
			result = `{"tools":[
				{"name":"echo","title":"Echo","description":"Says it again","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}},
				{"name":"fail"},{"name":"picture","annotations":{"readOnlyHint":true}},{"name":"slow"}]}`
		case "tools/call echo":
			text, _ := json.Marshal("you said " + m.Params.Arguments["text"])
			result = `{"content":[{"type":"text","text":` + string(text) + `}],"structuredContent":{"n":1}}`
		case "tools/call fail":
			result = `{"content":[{"type":"text","text":"no luck"}],"isError":true}`
		case "tools/call picture":
			result = `{"content":[{"type":"image","data":"QUJD","mimeType":"image/png"}]}`
		case "tools/call slow":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progressToken\":%s,\"progress\":1,\"total\":3,\"message\":\"working\"}}\n\n", m.ID)
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
				t.Error("nobody stopped the slow tool")
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"jsonrpc":"2.0","id":`+string(m.ID)+`,"result":`+result+`}`)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func mcpGateway(t *testing.T) *Gateway {
	t.Helper()
	g := dbGateway(t)
	addMCPServers(t, g)
	return g
}

// addMCPServers gives the users of a gateway the global servers "tools" (on)
// and "down" (off, not reachable).
func addMCPServers(t *testing.T, g *Gateway) {
	t.Helper()
	manager, err := mcp.NewManager(mcp.Options{
		Database: g.Option.UserHandler.GetDatabase(),
		KeyDir:   filepath.Join(t.TempDir(), "key"),
		IsAdmin:  func(username string) bool { return username == "admin" },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(manager.Close)
	for _, input := range []mcp.ServerInput{
		{Name: "Tools", URL: startMCPServer(t), Description: "For tests", DefaultOn: true},
		{Name: "Down", URL: "http://127.0.0.1:1/mcp"},
	} {
		input.Scope, input.Auth = mcp.ScopeGlobal, mcp.AuthNone
		if _, err := manager.Save("admin", input); err != nil {
			t.Fatal(err)
		}
	}
	g.Option.MCPManager = manager
}

func newMCPTestVM(t *testing.T) *otto.Otto {
	t.Helper()
	vm := otto.New()
	mcpGateway(t).injectMCPLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: stubUser("alice")})
	return vm
}

func TestMCPLibCalls(t *testing.T) {
	vm := newMCPTestVM(t)
	for _, c := range []struct{ script, want string }{
		{`mcp.servers().map(function (s) { return s.id + ":" + s.scope + ":" + s.enabled; }).join(" ")`, "tools:global:true down:global:false"},
		{`JSON.stringify(mcp.servers()).indexOf("127.0.0.1")`, "-1"},
		{`mcp.enable("down") && mcp.disable("tools")`, "true"},
		{`mcp.servers().map(function (s) { return s.enabled; }).join(" ")`, "false true"},
		{`mcp.disable("down") && mcp.enable("tools")`, "true"},
		{`mcp.tools("tools").length + mcp.tools("tools")[0].inputSchema.properties.text.type`, "4string"},
		{`var r = mcp.call("tools", "echo", {text: "hi"}); r.ok + " " + r.text + " " + r.structured.n`, "true you said hi 1"},
		{`var r = mcp.call("tools", "fail"); r.ok + " " + r.text`, "false no luck"},
		{`mcp.call("tools", "picture").content[0].data`, "QUJD"},
		{`var r = mcp.call("tools", "picture", {}, {data: false}); r.content[0].data + " " + r.text`, "undefined [image image/png]"},
		{`var seen = []; var r = mcp.call("tools", "slow", {}, {tick_ms: 50}, function (p) { seen.push(p.message); return p.message !== "working"; });
			r.stopped + " " + r.ok + " " + seen.pop()`, "true false working"},
		{`var s = mcp.toolset(); s.definitions[0].function.name + " " + s.definitions[0].type + " " + s.failed.length + " " + s.hints[0].instructions`, "tools__echo function 0 Be kind"},
		{`mcp.toolset().tools["tools__echo"].tool + mcp.toolset().tools["tools__echo"].title + mcp.toolset().tools["tools__echo"].serverName`, "echoEchoTools"},
		{`var s = mcp.toolset(["down", "gone"]); s.definitions.length + " " + s.failed.map(function (f) { return f.server + ":" + f.code; }).sort().join(" ")`, "0 down:unreachable gone:notfound"},
		{`mcp.toolset([]).definitions.length + mcp.toolset(false).definitions.length`, "0"},
		{`mcp.toolset("tools").definitions.length`, "4"},
	} {
		if got := runString(t, vm, c.script); got != c.want {
			t.Errorf("%s = %q, want %q", c.script, got, c.want)
		}
	}
}

func TestMCPLibErrors(t *testing.T) {
	vm := newMCPTestVM(t)
	for _, c := range []struct{ script, want string }{
		{`mcp.enable("gone")`, "no MCP server"},
		{`mcp.tools("down")`, "cannot be reached"},
		{`mcp.call("tools", "gone")`, "has no tool"},
		{`mcp.call("tools", "slow", {}, {timeout: 0.2})`, "in time"},
		{`mcp.toolset(5)`, "list of ids"},
	} {
		got := runString(t, vm, `try { `+c.script+`; "no error" } catch (e) { e.name + ": " + e.message }`)
		if !strings.HasPrefix(got, errNameMCP+": ") || !strings.Contains(got, c.want) {
			t.Errorf("%s threw %q, want a %s about %q", c.script, got, errNameMCP, c.want)
		}
	}
	anon := otto.New()
	mcpGateway(t).injectMCPLibFunctions(&static.AgiLibInjectionPayload{VM: anon})
	if got := runString(t, anon, `try { mcp.servers(); "no error" } catch (e) { e.name }`); got != errNameMCP {
		t.Errorf("a script without a user got %q", got)
	}
}

func TestParseMCPPick(t *testing.T) {
	for raw, want := range map[string]string{
		"": "false []", "null": "false []", "false": "false []", "true": "true []",
		`"a"`: "true [a]", `["a","b"]`: "true [a b]", "[]": "true []", "3": "error", `{"a":1}`: "error",
	} {
		pick, err := parseMCPPick(json.RawMessage(raw))
		got := fmt.Sprintf("%v %v", pick.on, pick.ids)
		if err != nil {
			got = "error"
		}
		if got != want {
			t.Errorf("%s = %s, want %s", raw, got, want)
		}
	}
	if all, _ := parseMCPPick(json.RawMessage("true")); all.ids != nil {
		t.Error("true has to mean the servers of the user, not an empty list")
	}
	if none, _ := parseMCPPick(json.RawMessage("[]")); none.ids == nil {
		t.Error("an empty list has to mean no servers")
	}
}

func TestLLMChatWithMCP(t *testing.T) {
	call := func(id string, name string, args string) string {
		quoted, _ := json.Marshal(args)
		return `{"id":"` + id + `","type":"function","function":{"name":"` + name + `","arguments":` + string(quoted) + `}}`
	}
	var bodies []string
	replies := []string{}
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, string(body))
		reply := `"content":"Done."`
		if len(replies) == 1 {
			reply = `"content":"","tool_calls":[` + replies[0] + `]`
		} else if len(replies) >= len(bodies) {
			reply = `"content":"","tool_calls":[` + replies[len(bodies)-1] + `]`
		}
		io.WriteString(w, `{"choices":[{"message":{"role":"assistant",`+reply+`}}],"usage":{"total_tokens":10,"prompt_tokens":6,"completion_tokens":4}}`)
	}))
	defer model.Close()
	g := mcpGateway(t)
	g.Option.UserHandler.GetDatabase().Write(llmDBTable, "config", LLMConfig{Endpoint: model.URL, DefaultModel: "m"})
	run := func(script string) string {
		bodies = nil
		vm := otto.New()
		g.injectLLMFunctions(&static.AgiLibInjectionPayload{VM: vm, User: stubUser("alice")})
		return runString(t, vm, `try { `+script+` } catch (e) { e.name + ": " + e.message }`)
	}

	replies = []string{
		call("a", "tools__echo", `{"text":"hello"}`) + "," + call("b", "tools__fail", ""),
		call("c", "nothing", `{}`) + "," + call("d", "tools__echo", `{"text":`),
	}
	if got := run(`llm.chat("Say hello", {mcp: true, approve: true})`); got != "Done." {
		t.Fatalf("answer %q", got)
	}
	if len(bodies) != 3 || !strings.Contains(bodies[0], `"tools__echo"`) {
		t.Fatalf("requests: %v", bodies)
	}
	for _, want := range []string{"you said hello", "Error: no luck", "there is no tool", "not valid JSON"} {
		if !strings.Contains(bodies[2], want) {
			t.Errorf("the model did not get %q: %s", want, bodies[2])
		}
	}

	//Without the option nothing changes
	replies = nil
	if got := run(`llm.chat("Hi")`); got != "Done." || strings.Contains(bodies[0], "tools") {
		t.Errorf("without mcp: %q, %v", got, bodies)
	}
	//A server the script names has to answer; the ones switched on do not
	if got := run(`llm.chat("Hi", {mcp: ["tools", "down"]})`); !strings.HasPrefix(got, "LLMError: ") || !strings.Contains(got, "Down") || len(bodies) != 0 {
		t.Errorf("unreachable server: %q", got)
	}
	g.Option.MCPManager.SetEnabled("alice", "down", true)
	if got := run(`llm.chat("Hi", {mcp: true})`); got != "Done." {
		t.Errorf("one of the servers is down: %q", got)
	}
	//A model that never stops has to answer after its steps
	replies = []string{call("x", "tools__echo", `{"text":"x"}`)}
	run(`llm.chat("Loop", {mcp: "tools", max_steps: 3})`)
	if len(bodies) != 4 || !strings.Contains(bodies[3], `"tool_choice":"none"`) {
		t.Errorf("%d requests, the last: %s", len(bodies), bodies[len(bodies)-1])
	}

	//Which tools may run
	const refused, echoed, pictured = "may not be used here", "you said hello", "[image image/png]"
	for _, c := range []struct {
		script string
		answer string
		sent   string //what the model has to get, " + " between the parts
	}{
		{`llm.chat("Go", {mcp: true})`, "Done.", refused + " + " + pictured},
		{`llm.chat("Go", {mcp: true, approve: null})`, "Done.", refused + " + " + pictured},
		{`llm.chat("Go", {mcp: true, approve: true})`, "Done.", echoed + " + " + pictured},
		{`llm.chat("Go", {mcp: true, approve: function () { return false; }})`, "Done.", refused},
		{`llm.chat("Go", {mcp: true, approve: function () { return "yes"; }})`, "Done.", refused},
		{`llm.chat("Go", {mcp: true, approve: function () {}})`, "Done.", refused},
		{`llm.chat("Go", {mcp: true, approve: function (c) { return c.tool === "echo"; }})`, "Done.", echoed + " + " + refused},
		{`var asked = []; llm.chat("Go", {mcp: true, approve: function (c) { asked.push(c); return true; }}); JSON.stringify(asked)`,
			`[{"args":{"text":"hello"},"readOnly":false,"server":"tools","serverName":"Tools","title":"Echo","tool":"echo"},` +
				`{"args":{},"readOnly":true,"server":"tools","serverName":"Tools","title":"picture","tool":"picture"}]`, echoed + " + " + pictured},
		{`llm.chat("Go", {mcp: true, approve: function () { throw new Error("cannot ask"); }})`, "LLMError: Error: cannot ask", ""},
		{`llm.chat("Go", {mcp: true, approve: false})`, "LLMError: the approve option has to be a function, or true to run every tool", ""},
		{`llm.chat("Go", {mcp: true, approve: "echo"})`, "LLMError: the approve option has to be a function, or true to run every tool", ""},
	} {
		//Two entries, as a single one is repeated for ever: after the tools the model answers
		replies = []string{call("a", "tools__echo", `{"text":"hello"}`) + "," + call("b", "tools__picture", ""), call("c", "nothing", `{}`)}
		if got := run(c.script); got != c.answer {
			t.Errorf("%s = %q, want %q", c.script, got, c.answer)
		}
		if c.sent == "" {
			if len(bodies) > 1 {
				t.Errorf("%s went on after the error", c.script)
			}
			continue
		}
		if len(bodies) != 3 {
			t.Errorf("%s made %d requests", c.script, len(bodies))
			continue
		}
		for _, text := range []string{refused, echoed, pictured} {
			if got, want := strings.Contains(bodies[1], text), strings.Contains(c.sent, text); got != want {
				t.Errorf("%s: the model got %q: %v, want %v", c.script, text, got, want)
			}
		}
	}
}
