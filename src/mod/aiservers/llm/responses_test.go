package llm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const responsesDone = `{"type":"response.completed","response":{"model":"gpt-x","status":"completed","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}`

func TestResponsesURL(t *testing.T) {
	for endpoint, want := range map[string]string{
		"https://api.openai.com/v1":                   "https://api.openai.com/v1/responses",
		"https://api.openai.com":                      "https://api.openai.com/v1/responses",
		" https://api.openai.com/ ":                   "https://api.openai.com/v1/responses",
		"https://api.openai.com/v1/responses":         "https://api.openai.com/v1/responses",
		"https://api.openai.com/v1/chat/completions/": "https://api.openai.com/v1/responses",
		"https://x.openai.azure.com/openai/v1":        "https://x.openai.azure.com/openai/v1/responses",
	} {
		if got := responsesURL(endpoint, "/responses"); got != want {
			t.Errorf("%q: %s, want %s", endpoint, got, want)
		}
	}
}

func TestResponsesRequest(t *testing.T) {
	rec := newRecorder(t, reply{200, `{"model":"gpt-x","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hi"}]}],"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}`})
	c := NewClient(rec.URL+"/v1", "key", FormatResponses, 0)
	temperature, most := 0.5, 4
	messages := append(toolHistory(""), Message{Role: "user", Content: []interface{}{
		map[string]interface{}{"type": "text", "text": "what is this"},
		map[string]interface{}{"type": "image_url", "image_url": map[string]interface{}{"url": "data:image/png;base64,AA=="}},
	}})
	resp, err := c.Chat(messages, ChatOptions{Model: "gpt-x", Temperature: &temperature, MaxTokens: &most, ReasoningEffort: "high", ToolChoice: "auto",
		Tools: []Tool{{Type: "function", Function: ToolDefinition{Name: "bash", Description: "d", Parameters: json.RawMessage(`{"type":"object"}`)}}, {Type: "function", Function: ToolDefinition{Name: "bare"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if ch := resp.Choices[0]; ch.Message.Content != "Hi" || ch.FinishReason != "stop" || ch.Message.ProviderContent != nil || resp.Usage.TotalTokens != 5 || resp.Usage.PromptTokens != 3 {
		t.Errorf("reply: %+v", resp)
	}
	body := rec.bodies[0]
	input, _ := json.Marshal(body["input"])
	want := `[{"content":"be brief","role":"developer"},{"content":"list","role":"user"},{"content":"Looking.","role":"assistant"},` +
		`{"arguments":"{\"command\":\"ls\"}","call_id":"c1","name":"bash","type":"function_call"},{"arguments":"{broken","call_id":"c2","name":"bash","type":"function_call"},` +
		`{"call_id":"c1","output":"a.txt","type":"function_call_output"},{"call_id":"c2","output":"","type":"function_call_output"},{"content":"thanks","role":"user"},` +
		`{"content":[{"text":"what is this","type":"input_text"},{"image_url":"data:image/png;base64,AA==","type":"input_image"}],"role":"user"}]`
	if string(input) != want {
		t.Errorf("input:\n%s\nwant\n%s", input, want)
	}
	delete(body, "input")
	rest, _ := json.Marshal(body)
	want = `{"max_output_tokens":16,"model":"gpt-x","reasoning":{"effort":"high","summary":"auto"},"store":false,"stream":false,"temperature":0.5,` +
		`"tools":[{"description":"d","name":"bash","parameters":{"type":"object"},"strict":false,"type":"function"},{"name":"bare","parameters":{"properties":{},"type":"object"},"strict":false,"type":"function"}]}`
	if string(rest) != want {
		t.Errorf("request:\n%s\nwant\n%s", rest, want)
	}
}

func TestResponsesStreamToolCall(t *testing.T) {
	thinking := `{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"First"},{"type":"summary_text","text":"Second"}],"encrypted_content":"SEALED"}`
	message := `{"id":"msg_1","type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Let me look."}]}`
	call := `{"id":"fc_1","type":"function_call","call_id":"call_9","name":"bash","arguments":"{\"command\":\"ls\"}"}`
	rec := newRecorder(t, reply{200, "event: response.created\n" + sse(
		`{"type":"response.created","response":{"status":"in_progress"}}`,
		`{"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning"}}`,
		`{"type":"response.reasoning_summary_part.added","output_index":0,"summary_index":0}`,
		`{"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"First"}`,
		`{"type":"response.reasoning_summary_part.added","output_index":0,"summary_index":1}`,
		`{"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"Second"}`,
		`{"type":"response.output_item.done","output_index":0,"item":`+thinking+`}`,
		`{"type":"response.output_text.delta","output_index":1,"delta":"Let me "}`,
		`{"type":"response.output_text.delta","output_index":1,"delta":"look."}`,
		`{"type":"response.output_item.done","output_index":1,"item":`+message+`}`,
		`{"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","name":"bash","arguments":""}}`,
		`{"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\"command\":"}`,
		`{"type":"response.function_call_arguments.delta","output_index":2,"delta":"\"ls\"}"}`,
		`{"type":"response.output_item.done","output_index":2,"item":`+call+`}`,
		responsesDone)})
	c := NewClient(rec.URL+"/v1", "key", FormatResponses, 0)
	var text, think, tool string
	resp, err := c.ChatStream(toolHistory(""), ChatOptions{Model: "gpt-x"}, func(d StreamDelta) {
		text += d.Content
		think += d.Reasoning
		if d.Tool != nil {
			tool += d.Tool.Name + d.Tool.Arguments
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	m := resp.Choices[0].Message
	if text != "Let me look." || think != "First\n\nSecond" || tool != `bash{"command":"ls"}` || m.Content != text || m.ReasoningContent != think {
		t.Errorf("deltas %q %q %q, message %+v", text, think, tool, m)
	}
	if len(m.ToolCalls) != 1 || m.ToolCalls[0].ID != "call_9" || m.ToolCalls[0].Function.Arguments != `{"command":"ls"}` || resp.Choices[0].FinishReason != "tool_calls" || resp.Usage.CompletionTokens != 5 {
		t.Errorf("reply: %+v", resp)
	}

	//what it sent goes back unchanged, and to no other server
	history := toolHistory(string(m.ProviderContent))
	c.ChatStream(history, ChatOptions{Model: "gpt-x"}, nil)
	sent, _ := json.Marshal(rec.bodies[1]["input"].([]interface{})[2:5])
	var want bytesJSON
	json.Unmarshal([]byte("["+thinking+","+message+","+call+"]"), &want.v)
	if wanted, _ := json.Marshal(want.v); string(sent) != string(wanted) {
		t.Errorf("sent back:\n%s\nwant\n%s", sent, wanted)
	}
	if _, msgs := toAnthropicMessages(history); strings.Contains(jsonOf(msgs), "SEALED") || !strings.Contains(jsonOf(msgs), `"tool_use"`) {
		t.Errorf("the Anthropic format got it: %s", jsonOf(msgs))
	}
	if input := jsonOf(toResponsesInput(toolHistory(`[{"type":"thinking","thinking":"x","signature":"SIGNED"}]`))); strings.Contains(input, "SIGNED") || !strings.Contains(input, `"function_call"`) {
		t.Errorf("a reply of Anthropic was sent: %s", input)
	}
}

type bytesJSON struct{ v interface{} }

func jsonOf(v interface{}) string { b, _ := json.Marshal(v); return string(b) }

func TestResponsesStreamEndings(t *testing.T) {
	cases := []struct {
		name, body, finish, failure string
	}{
		{"cut off", sse(`{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","call_id":"c","name":"bash","arguments":"{\"comm"}}`,
			`{"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}`), "length", ""},
		{"filtered", sse(`{"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}`), "content_filter", ""},
		{"refusal", sse(`{"type":"response.refusal.delta","delta":"No."}`, `{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"refusal","refusal":"No."}]}]}}`), "stop", ""},
		{"failed", sse(`{"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"it broke"}}}`), "", "it broke"},
		{"error event", sse(`{"type":"error","code":"x","message":"too many requests"}`), "", "too many requests"},
		{"nested error", sse(`{"type":"error","error":{"message":"no quota"}}`), "", "no quota"},
		{"connection lost", sse(`{"type":"response.output_text.delta","delta":"Hel"}`), "", "before its answer was complete"},
	}
	for _, tc := range cases {
		rec := newRecorder(t, reply{200, tc.body})
		resp, err := NewClient(rec.URL, "", FormatResponses, 0).ChatStream([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m"}, nil)
		if tc.failure != "" {
			if err == nil || !strings.Contains(err.Error(), tc.failure) {
				t.Errorf("%s: %v", tc.name, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", tc.name, err)
			continue
		}
		if ch := resp.Choices[0]; ch.FinishReason != tc.finish || len(ch.Message.ToolCalls) != 0 || ch.Message.ProviderContent != nil {
			t.Errorf("%s: %+v", tc.name, ch)
		}
	}
}

func TestResponsesStreamCancel(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, sse(`{"type":"response.output_text.delta","delta":"Hel"}`))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resp, err := NewClient(srv.URL, "", FormatResponses, 0).ChatStreamContext(ctx, []Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m"}, func(StreamDelta) { cancel() })
	if err != nil || resp.Choices[0].FinishReason != FinishCancelled || resp.Choices[0].Message.Content != "Hel" {
		t.Errorf("%v %+v", err, resp)
	}
}

// Models that do not think, or not for this account, refuse the fields one
// after another
func TestResponsesReasoningRefused(t *testing.T) {
	ok := reply{200, sse(responsesDone)}
	rec := newRecorder(t,
		reply{400, `{"error":{"message":"Your organization must be verified to generate reasoning summaries.","param":"reasoning.summary"}}`},
		reply{400, `{"error":{"message":"Unsupported value: 'none' is not supported with this model.","param":"reasoning.effort"}}`},
		reply{400, `{"error":{"message":"Unsupported parameter: 'reasoning.effort' is not supported with this model."}}`},
		ok, ok)
	c := NewClient(rec.URL, "", FormatResponses, 0)
	resp, err := c.ChatStream([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m", ReasoningEffort: "none"}, nil)
	if err != nil || !resp.ReasoningIgnored {
		t.Fatalf("%v %+v", err, resp)
	}
	steps := []string{}
	for _, b := range rec.bodies {
		steps = append(steps, jsonOf(b["reasoning"]))
	}
	if got := strings.Join(steps, " "); got != `{"effort":"none","summary":"auto"} {"effort":"none"} {"effort":"low"} null` {
		t.Errorf("tried %s", got)
	}
	//it is not asked for a summary again
	c.ChatStream([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m"}, nil)
	if got := jsonOf(rec.bodies[len(rec.bodies)-1]["reasoning"]); got != "null" {
		t.Errorf("asked again: %s", got)
	}

	if reasoningRefused(&apiError{400, "Item 'rs_1' of type 'reasoning' was provided without its required following item."}) ||
		reasoningRefused(&apiError{400, "The encrypted content for item rs_1 could not be verified."}) || !reasoningRefused(&apiError{400, "Unsupported parameter: 'reasoning.effort'"}) {
		t.Errorf("a problem of the history is taken for one of the level")
	}
	var ae *apiError
	rec = newRecorder(t, reply{401, `{"error":{"message":"Incorrect API key provided"}}`})
	if _, err := NewClient(rec.URL, "x", FormatResponses, 0).Chat([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "m"}); !errors.As(err, &ae) || ae.status != 401 || len(rec.bodies) != 1 {
		t.Errorf("%v after %d requests", err, len(rec.bodies))
	}
}

func TestResponsesListModels(t *testing.T) {
	rec := newRecorder(t, reply{200, `{"data":[{"id":"gpt-old","created":1},{"id":"gpt-image-9","created":9},{"id":"text-embedding-3","created":2},{"id":"gpt-new-codex","created":5}]}`})
	models, err := NewClient(rec.URL, "", FormatResponses, 0).ListModels()
	if err != nil || strings.Join(models, " ") != "gpt-new-codex gpt-old" {
		t.Errorf("%v %v", models, err)
	}
	rec = newRecorder(t, reply{200, `{"data":[{"id":"only-image","created":1}]}`})
	if models, _ := NewClient(rec.URL, "", FormatResponses, 0).ListModels(); strings.Join(models, " ") != "only-image" {
		t.Errorf("nothing is left of %v", models)
	}
}
