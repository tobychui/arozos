package llm

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Tests of tool calls, reasoning effort and stopping a stream.

var testTools = []Tool{{Type: "function", Function: ToolDefinition{
	Name:        "bash",
	Description: "Run a command",
	Parameters:  json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`),
}}}

// recorder is a mock endpoint that keeps every request body and answers the
// n-th request with the n-th reply (the last one repeats).
type recorder struct {
	*httptest.Server
	bodies []map[string]interface{}
}

type reply struct {
	status int
	body   string
}

func newRecorder(t *testing.T, replies ...reply) *recorder {
	t.Helper()
	rec := &recorder{}
	rec.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body := map[string]interface{}{}
		json.Unmarshal(raw, &body)
		rec.bodies = append(rec.bodies, body)
		n := len(rec.bodies) - 1
		if n >= len(replies) {
			n = len(replies) - 1
		}
		w.WriteHeader(replies[n].status)
		io.WriteString(w, replies[n].body)
	}))
	t.Cleanup(rec.Close)
	return rec
}

func (r *recorder) last() string {
	b, _ := json.Marshal(r.bodies[len(r.bodies)-1])
	return string(b)
}

func sse(events ...string) string {
	return "data: " + strings.Join(events, "\n\ndata: ") + "\n\n"
}

// toolHistory is a conversation with one finished tool call.
func toolHistory(provider string) []Message {
	assistant := Message{Role: "assistant", Content: "Looking.", ReasoningContent: "hm", ToolCalls: []ToolCall{
		{ID: "c1", Type: "function", Function: ToolFunction{Name: "bash", Arguments: `{"command":"ls"}`}},
		{ID: "c2", Type: "function", Function: ToolFunction{Name: "bash", Arguments: `{broken`}},
	}}
	if provider != "" {
		assistant.ProviderContent = json.RawMessage(provider)
	}
	return []Message{
		{Role: "system", Content: "be brief"},
		{Role: "user", Content: "list"},
		assistant,
		{Role: "tool", ToolCallID: "c1", Content: "a.txt"},
		{Role: "tool", ToolCallID: "c2", Content: ""},
		{Role: "user", Content: "thanks"},
	}
}

func TestOpenAIToolRequest(t *testing.T) {
	rec := newRecorder(t, reply{200, `{"model":"m","choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"x","type":"function","function":{"name":"bash","arguments":"{\"command\":\"pwd\"}"}}]},"finish_reason":"tool_calls"}]}`})
	c := NewClient(rec.URL, "", "openai", time.Second*5)
	resp, err := c.Chat(toolHistory(`[{"type":"text","text":"secret"}]`), ChatOptions{Model: "m", Tools: testTools, ToolChoice: "none", ReasoningEffort: "high"})
	if err != nil {
		t.Fatal(err)
	}
	calls := resp.Choices[0].Message.ToolCalls
	if len(calls) != 1 || calls[0].ID != "x" || calls[0].Function.Arguments != `{"command":"pwd"}` {
		t.Errorf("tool calls = %+v", calls)
	}
	sent := rec.last()
	for _, want := range []string{`"tool_choice":"none"`, `"reasoning_effort":"high"`, `"tool_call_id":"c1"`, `"reasoning_content":"hm"`, `"parameters":{`} {
		if !strings.Contains(sent, want) {
			t.Errorf("request lacks %s: %s", want, sent)
		}
	}
	if strings.Contains(sent, "provider_content") || strings.Contains(sent, "secret") {
		t.Errorf("provider content reached an OpenAI endpoint: %s", sent)
	}
}

func TestOpenAIStreamToolCalls(t *testing.T) {
	cases := []struct {
		name   string
		events []string
		want   []string //name arguments
	}{
		{"split arguments", []string{
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"bash","arguments":""}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"command\":"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"ls\"}"}}]},"finish_reason":"tool_calls"}]}`, `[DONE]`,
		}, []string{`bash {"command":"ls"}`}},
		{"two calls", []string{
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"bash","arguments":"{}"}},{"index":1,"id":"b","function":{"name":"read","arguments":"{}"}}]}}]}`,
		}, []string{"bash {}", "read {}"}},
		{"every index 0", []string{
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"bash","arguments":"{}"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"b","function":{"name":"read","arguments":"{}"}}]}}]}`,
		}, []string{"bash {}", "read {}"}},
		{"no index", []string{
			`{"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"bash","arguments":"{"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"}"}}]}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"id":"b","function":{"name":"read","arguments":"{}"}}]}}]}`,
		}, []string{"bash {}", "read {}"}},
		{"no id", []string{
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"bash","arguments":"{}"}}]}}]}`,
		}, []string{"bash {}"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := newRecorder(t, reply{200, sse(tc.events...)})
			pieces := 0
			resp, err := NewClient(rec.URL, "", "openai", time.Second*5).ChatStream(toolHistory(""), ChatOptions{Model: "m", Tools: testTools}, func(d StreamDelta) {
				if d.Tool != nil {
					pieces++
				}
			})
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, call := range resp.Choices[0].Message.ToolCalls {
				if call.ID == "" || call.Type != "function" {
					t.Errorf("incomplete call %+v", call)
				}
				got = append(got, call.Function.Name+" "+call.Function.Arguments)
			}
			if strings.Join(got, "|") != strings.Join(tc.want, "|") {
				t.Errorf("calls = %q, want %q", got, tc.want)
			}
			if pieces == 0 {
				t.Error("no tool deltas reached the callback")
			}
		})
	}
}

func TestAnthropicToolMessages(t *testing.T) {
	system, msgs := toAnthropicMessages(toolHistory(""))
	b, _ := json.Marshal(msgs)
	want := `[{"role":"user","content":"list"},` +
		`{"role":"assistant","content":[{"type":"text","text":"Looking."},{"type":"tool_use","id":"c1","name":"bash","input":{"command":"ls"}},{"type":"tool_use","id":"c2","name":"bash","input":{}}]},` +
		`{"role":"user","content":[{"type":"tool_result","tool_use_id":"c1","content":"a.txt"},{"type":"tool_result","tool_use_id":"c2","content":""}]},` +
		`{"role":"user","content":"thanks"}]`
	if system != "be brief" || string(b) != want {
		t.Errorf("system %q, messages\n%s\nwant\n%s", system, b, want)
	}

	raw := `[{"type":"thinking","thinking":"","signature":"sig"},{"type":"tool_use","id":"c1","name":"bash","input":{}}]`
	_, msgs = toAnthropicMessages(toolHistory(raw))
	if b, _ := json.Marshal(msgs[1].Content); string(b) != raw {
		t.Errorf("provider content changed on the way back: %s", b)
	}
}

func TestAnthropicStreamToolUse(t *testing.T) {
	rec := newRecorder(t, reply{200, sse(
		`{"type":"message_start","message":{"model":"claude","usage":{"input_tokens":5}}}`,
		`{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"let me look"}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"SIG"}}`,
		`{"type":"content_block_stop","index":0}`,
		`{"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"XYZ"}}`,
		`{"type":"content_block_stop","index":1}`,
		`{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"bash","input":{}}}`,
		`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":""}}`,
		`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"command\":"}}`,
		`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"ls\"}"}}`,
		`{"type":"content_block_stop","index":2}`,
		`{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}`,
		`{"type":"message_stop"}`,
	)})
	resp, err := NewClient(rec.URL, "k", "anthropic", time.Second*5).ChatStream([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "claude", Tools: testTools, ReasoningEffort: "medium"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg := resp.Choices[0].Message
	if len(msg.ToolCalls) != 1 || msg.ToolCalls[0].Function.Arguments != `{"command":"ls"}` || msg.ReasoningContent != "let me look" {
		t.Errorf("message = %+v", msg)
	}
	want := `[{"signature":"SIG","thinking":"let me look","type":"thinking"},{"type":"redacted_thinking","data":"XYZ"},{"type":"tool_use","id":"t1","name":"bash","input":{"command":"ls"}}]`
	if string(msg.ProviderContent) != want {
		t.Errorf("provider content = %s", msg.ProviderContent)
	}
	sent := rec.last()
	for _, w := range []string{`"thinking":{"display":"summarized","type":"adaptive"}`, `"output_config":{"effort":"medium"}`, `"input_schema":{`, `"max_tokens":16000`} {
		if !strings.Contains(sent, w) {
			t.Errorf("request lacks %s: %s", w, sent)
		}
	}
}

func TestReasoningFallback(t *testing.T) {
	okOpenAI := reply{200, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`}
	okAnthropic := reply{200, `{"content":[{"type":"text","text":"ok"}]}`}
	refuse := reply{400, `{"error":{"message":"\"m\" does not support thinking"}}`}
	cases := []struct {
		name, format, effort string
		replies              []reply
		requests             int
		ignored, fails       bool
	}{
		{"accepted", "openai", "high", []reply{okOpenAI}, 1, false, false},
		{"not a thinking model", "openai", "high", []reply{refuse, okOpenAI}, 2, true, false},
		{"level too high", "openai", "max", []reply{refuse, okOpenAI}, 2, false, false},
		{"always thinking", "anthropic", "none", []reply{refuse, okAnthropic}, 2, false, false},
		{"other error", "openai", "high", []reply{{400, `{"error":{"message":"model not found"}}`}}, 1, false, true},
		{"foreign thinking block", "anthropic", "high", []reply{{400, `{"error":{"message":"thinking block is bound to a different conversation"}}`}}, 1, false, true},
		{"server error", "openai", "high", []reply{{500, `{"error":{"message":"thinking failed"}}`}}, 1, false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := newRecorder(t, tc.replies...)
			resp, err := NewClient(rec.URL, "", tc.format, time.Second*5).Chat([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m", ReasoningEffort: tc.effort})
			if (err != nil) != tc.fails {
				t.Fatalf("err = %v", err)
			}
			if len(rec.bodies) != tc.requests {
				t.Errorf("%d requests, want %d", len(rec.bodies), tc.requests)
			}
			if err == nil && resp.ReasoningIgnored != tc.ignored {
				t.Errorf("ReasoningIgnored = %v", resp.ReasoningIgnored)
			}
		})
	}
}

func TestStreamCancel(t *testing.T) {
	for _, tc := range []struct{ name, first string }{
		{"while writing", `{"choices":[{"delta":{"content":"half","tool_calls":[{"index":0,"id":"a","function":{"name":"bash","arguments":"{"}}]}}]}`},
		{"before the first byte", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.first != "" {
					io.WriteString(w, "data: "+tc.first+"\n\n")
					w.(http.Flusher).Flush()
				}
				select {
				case <-r.Context().Done():
				case <-release:
				}
			}))
			defer srv.Close()
			defer close(release)
			ctx, cancel := context.WithCancel(context.Background())
			if tc.first == "" {
				time.AfterFunc(50*time.Millisecond, cancel)
			}
			defer cancel()
			resp, err := NewClient(srv.URL, "", "openai", time.Second*5).ChatStreamContext(ctx, []Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m"}, func(StreamDelta) { cancel() })
			if err != nil {
				t.Fatal(err)
			}
			choice := resp.Choices[0]
			if choice.FinishReason != FinishCancelled || len(choice.Message.ToolCalls) != 0 {
				t.Errorf("choice = %+v", choice)
			}
			if tc.first != "" && choice.Message.Content != "half" {
				t.Errorf("content = %q", choice.Message.Content)
			}
		})
	}
}
