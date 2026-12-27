package agi

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
)

// Long conversations of the Agents app: how much a model takes in
// (backend/lib/contexts.js) and the summary that keeps a chat below it
// (backend/lib/compact.js, backend/lib/agent.js)

// longChat saves a conversation of n questions with answers of about 500
// tokens each, and returns its id
func (h *agentsHost) longChat(n int) string {
	messages := []obj{}
	for i := 0; i < n; i++ {
		messages = append(messages,
			obj{"role": "user", "content": fmt.Sprintf("QUESTION%d", i)},
			obj{"role": "assistant", "content": fmt.Sprintf("ANSWER%d %s", i, strings.Repeat("word ", 360))})
	}
	const id = "longchat1"
	h.write("user/.appdata/Agents/sessions/"+id+".json", asJSON(obj{"id": id, "title": "Long"})+"\n"+asJSON(obj{"messages": messages}))
	return id
}

func (h *agentsHost) configure(settings obj) {
	h.write("user/.appdata/Agents/settings.json", asJSON(settings))
}

// saved returns the roles of the messages of a saved chat, by their first letters
func (h *agentsHost) saved(id string) string {
	h.t.Helper()
	s := h.post("Agents/backend/api.agi", obj{"action": "session", "id": id})["session"].(obj)
	roles := ""
	for _, m := range s["body"].(obj)["messages"].([]interface{}) {
		roles += m.(obj)["role"].(string)[:1]
	}
	return roles
}

func sent(request obj) []interface{} { return request["messages"].([]interface{}) }

func refuses(status int, text string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) { http.Error(w, asJSON(obj{"error": obj{"message": text}}), status) }
}

func TestAgentsCompactLongChat(t *testing.T) {
	h := newAgentsHost(t, says("THE NOTES"), says("Done"), says("Again"))
	id := h.longChat(16)
	h.configure(obj{"compactAt": 8000})
	msgs := h.ask(obj{"session": id}, obj{"text": "NEWQUESTION"}, nil)
	lastTurn(t, msgs, "done")
	made := ofType(msgs, "compacted")
	if len(h.requests) != 2 || len(made) != 1 || len(ofType(msgs, "compacting")) != 1 {
		t.Fatalf("%d requests, %d summaries", len(h.requests), len(made))
	}

	// the older messages are summed up, as text and without tools
	asked := asJSON(h.requests[0])
	if h.requests[0]["tools"] != nil || !strings.Contains(asked, `USER:\nQUESTION0\n\nASSISTANT:\nANSWER0 `) || strings.Contains(asked, "NEWQUESTION") || strings.Contains(asked, "ANSWER15") {
		t.Errorf("asked to sum up: %.600s", asked)
	}
	// and the newest are sent as they are, after the notes
	list := sent(h.requests[1])
	first := list[1].(obj)
	all := asJSON(list)
	if first["role"] != "user" || !strings.Contains(first["content"].(string), "THE NOTES") || !strings.Contains(first["content"].(string), "[End of the notes]\n\nQUESTION") {
		t.Errorf("after the instructions: %.400v", first)
	}
	if strings.Contains(all, "ANSWER0 ") || !strings.Contains(all, "ANSWER15 ") || !strings.HasSuffix(list[len(list)-1].(obj)["content"].(string), "NEWQUESTION") {
		t.Errorf("sent: %.300s ... %d messages", all, len(list))
	}
	for i := 2; i < len(list); i++ {
		if list[i].(obj)["role"] == list[i-1].(obj)["role"] {
			t.Errorf("message %d and the one before are both from the %v", i, list[i].(obj)["role"])
		}
	}

	// nothing is lost: the page and the file keep every message
	at := int(made[0]["index"].(float64))
	roles := h.saved(id)
	if len(roles) != 16*2+3 || strings.Index(roles, "s") != at || strings.Count(roles, "s") != 1 {
		t.Errorf("saved %s, the summary is at %d", roles, at)
	}
	m := made[0]["message"].(obj)
	if m["before"].(float64) < 8000 || m["after"].(float64) >= 8000 || m["request"] != nil {
		t.Errorf("summary: %v", m)
	}
	size := ofType(msgs, "context")[0]["context"].(obj)
	if size["limit"] != 8000.0 || size["used"].(float64) >= 8000 || size["size"] != 64000.0 {
		t.Errorf("size: %v", size)
	}

	// the notes are used again, without making new ones
	msgs = h.ask(obj{"session": id}, obj{"text": "ANOTHER"}, nil)
	lastTurn(t, msgs, "done")
	if len(h.requests) != 3 || !strings.Contains(asJSON(h.requests[2]), "THE NOTES") || strings.Contains(asJSON(h.requests[2]), "ANSWER0 ") {
		t.Errorf("%d requests, the last: %.500s", len(h.requests), asJSON(sent(h.requests[2])))
	}
}

func TestAgentsCompactAgainAndEditBefore(t *testing.T) {
	h := newAgentsHost(t, says("NOTES ONE"), says("a"), says(strings.Repeat("long ", 9000)), says("NOTES TWO"), says("b"), says("c"))
	id := h.longChat(16)
	h.configure(obj{"compactAt": 8000})
	next := []obj{{"type": "send", "text": "two"}, {"type": "send", "text": "three"}, {"type": "send", "text": "edited", "from": 0}}
	h.talk(obj{"session": id}, func(msg obj) ([]obj, error) {
		switch msg["type"] {
		case "ready":
			return []obj{{"type": "send", "text": "one"}}, nil
		case "turn-end":
			if len(next) == 0 {
				return nil, errHangUp
			}
			m := next[0]
			next = next[1:]
			return []obj{m}, nil
		}
		return nil, nil
	})
	if len(h.requests) != 6 {
		t.Fatalf("%d requests", len(h.requests))
	}
	second := asJSON(sent(h.requests[3]))
	if !strings.Contains(second, "NOTES ONE") || strings.Contains(second, "ANSWER0 ") {
		t.Errorf("the second summary starts from: %.700s", second)
	}
	if got := asJSON(sent(h.requests[4])); !strings.Contains(got, "NOTES TWO") || strings.Contains(got, "NOTES ONE") {
		t.Errorf("sent after the second: %.700s", got)
	}
	// what is asked again from the start knows nothing of either
	if got := asJSON(sent(h.requests[5])); strings.Contains(got, "NOTES") || h.saved(id) != "ua" {
		t.Errorf("edited: %s, saved %s", got[:200], h.saved(id))
	}
}

func TestAgentsCompactWhileWorking(t *testing.T) {
	big := strings.Repeat("line of a file ", 500)
	h := newAgentsHost(t, callsTool("read_file", obj{"path": "user:/a.txt"}), says("FIRST NOTES"), callsTool("read_file", obj{"path": "user:/b.txt"}), says("WORK NOTES"), says("Finished"))
	h.write("user/a.txt", big)
	h.write("user/b.txt", big+big)
	h.configure(obj{"compactAt": 4000, "contextSizes": obj{"m": 50000}})
	msgs := h.ask(obj{}, obj{"text": "Compare a and b", "files": []obj{{"path": "user:/a.txt", "name": "a.txt"}}}, nil)
	lastTurn(t, msgs, "done")
	list := sent(h.requests[len(h.requests)-1])
	last := list[len(list)-1].(obj)
	text := asJSON(list)
	if !strings.Contains(text, "WORK NOTES") || !strings.Contains(text, "Compare a and b") || !strings.Contains(text, "[Attached: user:/a.txt]") {
		t.Errorf("sent: %.900s", asJSON(list[1:]))
	}
	// a result never comes without its call
	calls := map[string]bool{}
	for _, m := range list {
		for _, c := range anyList(m.(obj)["tool_calls"]) {
			calls[c.(obj)["id"].(string)] = true
		}
		if id, ok := m.(obj)["tool_call_id"].(string); ok && !calls[id] {
			t.Errorf("a result without its call: %.200s", asJSON(m))
		}
	}
	if last["role"] == "assistant" {
		t.Errorf("the request ends with the assistant: %.200s", asJSON(last))
	}
}

func anyList(v interface{}) []interface{} { l, _ := v.([]interface{}); return l }

func TestAgentsCompactSwitchedOff(t *testing.T) {
	h := newAgentsHost(t, says("ok"), refuses(400, "This model's maximum context length is 8192 tokens."))
	id := h.longChat(16)
	h.configure(obj{"compactAt": 4000, "autoCompact": false})
	msgs := h.ask(obj{"session": id}, obj{"text": "Hi"}, nil)
	lastTurn(t, msgs, "done")
	if len(h.requests) != 1 || !strings.Contains(asJSON(h.requests[0]), "ANSWER0 ") {
		t.Errorf("%d requests", len(h.requests))
	}
	if size := ofType(msgs, "context")[0]["context"].(obj); size["limit"] != 0.0 {
		t.Errorf("size: %v", size)
	}
	lastTurn(t, h.ask(obj{"session": id}, obj{"text": "Hi"}, nil), "error")
}

func TestAgentsCompactAfterRefusal(t *testing.T) {
	h := newAgentsHost(t, refuses(400, "This model's maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens."), says("PART 1"), says("PART 2"), says("THE NOTES"), says("Done"), says("More"))
	id := h.longChat(16)
	turns := 0
	msgs := h.talk(obj{"session": id}, func(msg obj) ([]obj, error) {
		if msg["type"] == "ready" || msg["type"] == "turn-end" {
			if turns++; turns > 2 {
				return nil, errHangUp
			}
			return []obj{{"type": "send", "text": "Hi"}}, nil
		}
		return nil, nil
	})
	lastTurn(t, msgs, "done")
	// too much for one question too, so the notes grow piece by piece
	if len(h.requests) != 6 || !strings.Contains(asJSON(h.requests[2]), "PART 1") || !strings.Contains(asJSON(h.requests[4]), "THE NOTES") {
		t.Errorf("%d requests", len(h.requests))
	}
	// it remembers what the server said
	for _, m := range ofType(msgs, "context") {
		if size := m["context"].(obj); size["size"] != 8192.0 {
			t.Errorf("size: %v", size)
		}
	}
	// other errors are only shown
	h = newAgentsHost(t, refuses(429, "Rate limit reached: Limit 30000 tokens per min, requested tokens exceed it"))
	lastTurn(t, h.ask(obj{"session": h.longChat(16)}, obj{"text": "Hi"}, nil), "error")
	if len(h.requests) != 1 {
		t.Errorf("%d requests after a rate limit", len(h.requests))
	}
}

func TestAgentsCompactFails(t *testing.T) {
	h := newAgentsHost(t, refuses(500, "out of order"), says("Done"))
	id := h.longChat(16)
	h.configure(obj{"compactAt": 8000})
	msgs := h.ask(obj{"session": id}, obj{"text": "Hi"}, nil)
	lastTurn(t, msgs, "done")
	if n := ofType(msgs, "notice"); len(n) != 1 || !strings.HasPrefix(n[0]["text"].(string), "The older messages could not") {
		t.Errorf("notices: %v", n)
	}
	if strings.Contains(h.saved(id), "s") {
		t.Errorf("saved %s", h.saved(id))
	}
}

func TestAgentsCompactStopped(t *testing.T) {
	h := newAgentsHost(t, func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"model":"m","choices":[{"delta":{"content":"HALF"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		time.Sleep(2 * time.Second)
	})
	id := h.longChat(16)
	h.configure(obj{"compactAt": 8000})
	msgs := h.ask(obj{"session": id}, obj{"text": "Hi"}, func(msg obj) []obj {
		if msg["type"] == "compacting" {
			return []obj{{"type": "stop"}}
		}
		return nil
	})
	lastTurn(t, msgs, "stopped")
	if roles := h.saved(id); strings.Contains(roles, "s") || !strings.HasSuffix(roles, "u") {
		t.Errorf("saved %s", roles)
	}
}

func TestAgentsCompactNow(t *testing.T) {
	h := newAgentsHost(t, says("THE NOTES"), says("Hello"))
	id := h.longChat(2)
	now := func(session string) []obj {
		return h.talk(obj{"session": session}, func(msg obj) ([]obj, error) {
			switch msg["type"] {
			case "ready":
				return []obj{{"type": "compact"}}, nil
			case "turn-end":
				return nil, errHangUp
			}
			return nil, nil
		})
	}
	lastTurn(t, now(id), "compacted")
	if h.saved(id) != "uauas" {
		t.Errorf("saved %s", h.saved(id))
	}
	if end := lastTurn(t, now(id), "error"); end["error"] != "There is nothing to sum up yet" || len(h.requests) != 1 {
		t.Errorf("%v after %d requests", end, len(h.requests))
	}
	lastTurn(t, h.ask(obj{"session": id}, obj{"text": "And now?"}, nil), "done")
	list := sent(h.requests[1])
	if len(list) != 2 || !strings.Contains(asJSON(list), "THE NOTES") || !strings.Contains(asJSON(list), "And now?") {
		t.Errorf("sent: %s", asJSON(list[1:]))
	}
}

func TestAgentsCompactPrivateChat(t *testing.T) {
	h := newAgentsHost(t, says("THE NOTES"), says("Done"), says("More"))
	h.configure(obj{"compactAt": 4000})
	messages := []obj{}
	for i := 0; i < 12; i++ {
		messages = append(messages, obj{"role": "user", "content": "Q"}, obj{"role": "assistant", "content": strings.Repeat("word ", 360)})
	}
	msgs := h.ask(obj{"private": true, "messages": messages}, obj{"text": "Hi"}, nil)
	lastTurn(t, msgs, "done")
	states := ofType(msgs, "state")
	state := states[len(states)-1]["messages"].([]interface{})
	if !strings.Contains(asJSON(state), `"role":"summary"`) {
		t.Errorf("the page got %d messages without a summary", len(state))
	}
	if entries, _ := os.ReadDir(h.path("user/.appdata/Agents/sessions")); len(entries) != 0 {
		t.Errorf("a private chat was saved")
	}
	// handed back by the page after the connection was lost
	lastTurn(t, h.ask(obj{"private": true, "messages": state}, obj{"text": "Go on"}, nil), "done")
	if got := asJSON(sent(h.requests[2])); !strings.Contains(got, "THE NOTES") {
		t.Errorf("sent: %.300s", got)
	}
}

func TestAgentsContextSize(t *testing.T) {
	size := func(models string, settings obj, model string) (obj, obj) {
		h := newAgentsHost(t, says("ok"))
		h.models = models
		h.configure(settings)
		msgs := h.ask(obj{}, obj{"text": "Hi", "model": model}, nil)
		return ofType(msgs, "context")[0]["context"].(obj), h.post("Agents/backend/api.agi", obj{"action": "context", "model": model})["context"].(obj)
	}
	for _, tc := range []struct {
		name          string
		models, model string
		settings      obj
		size, limit   float64
		source        string
	}{
		{"from the list", "", "gpt-4o-mini", obj{}, 128000, 102400, "list"},
		{"from the server", `{"data":[{"id":"gpt-4o-mini","context_length":32000}]}`, "gpt-4o-mini", obj{}, 32000, 25600, "server"},
		{"the default model", `{"data":[{"id":"m","max_model_len":40000}]}`, "", obj{}, 40000, 32000, "server"},
		{"a guess", "", "nobody-knows", obj{}, 64000, 51200, "guess"},
		{"from the user", "", "nobody-knows", obj{"contextSizes": obj{"nobody-knows": 20000}}, 20000, 16000, "guess"},
		{"chosen", "", "gpt-4o", obj{"compactAt": 30000}, 128000, 30000, "list"},
		{"chosen above what fits", "", "gpt-4", obj{"compactAt": 500000}, 8192, 7372, "list"},
	} {
		got, api := size(tc.models, tc.settings, tc.model)
		if got["size"] != tc.size || got["limit"] != tc.limit || api["source"] != tc.source {
			t.Errorf("%s: %v, %v", tc.name, got, api)
		}
	}
}

func TestAgentsCrampedModel(t *testing.T) {
	h := newAgentsHost(t, says("ok"), says("ok"))
	h.models = `{"data":[{"id":"m","context_length":4096}]}`
	msgs := h.ask(obj{}, obj{"text": "Hi"}, nil)
	if n := ofType(msgs, "notice"); len(n) != 1 || n[0]["args"].([]interface{})[0] != 4096.0 {
		t.Errorf("notices: %v", n)
	}
}

func TestAgentsCompactSettings(t *testing.T) {
	h := newAgentsHost(t)
	save := func(change obj) obj {
		return h.post("Agents/backend/api.agi", obj{"action": "save-settings", "settings": change})["settings"].(obj)
	}
	s := save(obj{})
	if s["autoCompact"] != true || s["compactAt"] != nil || len(s["contextSizes"].(obj)) != 0 {
		t.Errorf("defaults: %v", s)
	}
	s = save(obj{"autoCompact": false, "compactAt": 10, "contextSizes": obj{"a": 9000.5, "b": "x", "c": 1, "": 5000, "d": 0}})
	if s["autoCompact"] != false || s["compactAt"] != 4000.0 || asJSON(s["contextSizes"]) != `{"a":9000,"c":1000}` {
		t.Errorf("saved: %v", s)
	}
	s = save(obj{"compactAt": "much", "contextSizes": []int{1}})
	if s["compactAt"] != 4000.0 || len(s["contextSizes"].(obj)) != 2 {
		t.Errorf("nonsense changed it: %v", s)
	}
	if s = save(obj{"compactAt": nil, "contextSizes": obj{}}); s["compactAt"] != nil || len(s["contextSizes"].(obj)) != 0 {
		t.Errorf("cleared: %v", s)
	}
}

func TestAgentsCompactPieces(t *testing.T) {
	vm := otto.New()
	if err := installJSExtensions(vm); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"contexts.js", "compact.js"} {
		src, err := os.ReadFile(filepath.Join("..", "..", "web", "Agents", "backend", "lib", f))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := vm.Run(string(src)); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
	}
	for code, want := range map[string]string{
		`AgentContexts.find("us.anthropic.claude-sonnet-4-5-20250929-v1:0")`:                                       "200000",
		`AgentContexts.find("openai/GPT-4.1-mini")`:                                                                "1047576",
		`AgentContexts.find("gpt-4-0613")`:                                                                         "8192",
		`AgentContexts.find("llama3.1:8b-instruct-q4_K_M")`:                                                        "128000",
		`AgentContexts.find("hf.co/someone/Qwen3-8B-GGUF")`:                                                        "32768",
		`AgentContexts.find("")`:                                                                                   "0",
		`AgentCompact.tokens("")`:                                                                                  "0",
		`AgentCompact.tokens("\u4eca\u5929\u5929\u6c23\u5f88\u597d")`:                                              "6",
		`AgentCompact.tokens(new Array(3601).join("a"))`:                                                           "1000",
		`AgentCompact.tooLong("prompt is too long: 1000123 tokens > 1000000 maximum")`:                             "true",
		`AgentCompact.named("prompt is too long: 1000123 tokens > 1000000 maximum")`:                               "1000000",
		`AgentCompact.named("This model's maximum context length is 128,000 tokens. However")`:                     "128000",
		`AgentCompact.tooLong("The input token count (5) exceeds the maximum number of tokens allowed (1048576)")`: "true",
		`AgentCompact.named("The input token count (5) exceeds the maximum number of tokens allowed (1048576)")`:   "1048576",
		`AgentCompact.tooLong("the request exceeds the available context size, try increasing it")`:                "true",
		`AgentCompact.tooLong("Rate limit reached for tokens per min (TPM): Limit 30000")`:                         "false",
		`AgentCompact.tooLong("usage quota exceeded: too many tokens")`:                                            "false",
		`AgentCompact.tooLong("model not found")`:                                                                  "false",
		`AgentCompact.pieces([{role: "user", content: new Array(9000).join("word ")}], 1000).length`:               "1",
		`(function () {
			var list = [], i, all, room = 1500;
			for (i = 0; i < 40; i++) list.push({role: "user", content: "Q" + i + "."}, {role: "assistant", content: "A" + i + ". " + new Array(300).join("word ")});
			all = AgentCompact.pieces(list, room);
			for (i = 0; i < 40; i++) if (all.join("").split("Q" + i + ".").length !== 2 || all.join("").split("A" + i + ".").length !== 2) return "lost " + i;
			for (i = 0; i < all.length; i++) if (AgentCompact.tokens(all[i]) > room * 1.05) return "too long";
			return all.length > 5 ? "ok" : all.length;
		})()`: "ok",
	} {
		v, err := vm.Run(code)
		if err != nil || v.String() != want {
			t.Errorf("%.200s = %v %v, want %s", code, v, err, want)
		}
	}
}
