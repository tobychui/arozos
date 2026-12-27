package llm

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestContextSize(t *testing.T) {
	const lmstudio = `{"models":[{"key":"big","max_context_length":131072,"loaded_instances":[]},
		{"key":"small","max_context_length":32768,"loaded_instances":[{"id":"small:2","config":{"context_length":8192}}]}]}`
	const running = `{"models":[{"name":"qwen3:30b","context_length":16384},{"name":"gemma:latest","context_length":4096}]}`
	const show = `{"model_info":{"general.parameter_count":7,"qwen3.context_length":262144}}`
	cases := []struct {
		name    string
		format  string
		path    string
		model   string
		answers map[string]string
		want    ContextSize
		fails   bool
	}{
		{"Claude", FormatAnthropic, "/v1", "claude-x", map[string]string{"/v1/models/claude-x": `{"id":"claude-x","max_input_tokens":1000000}`}, ContextSize{1000000, true}, false},
		{"Claude, not said", FormatAnthropic, "", "claude-x", map[string]string{"/v1/models/claude-x": `{"id":"claude-x","max_input_tokens":null}`}, ContextSize{}, false},
		{"Claude, unknown model", FormatAnthropic, "", "claude-y", nil, ContextSize{}, true},
		{"LM Studio, loaded", FormatLMStudio, "", "small", map[string]string{"/api/v1/models": lmstudio}, ContextSize{8192, true}, false},
		{"LM Studio, by its other name", FormatLMStudio, "", "small:2", map[string]string{"/api/v1/models": lmstudio}, ContextSize{8192, true}, false},
		{"LM Studio, not loaded", FormatLMStudio, "", "big", map[string]string{"/api/v1/models": lmstudio}, ContextSize{131072, false}, false},
		{"LM Studio, older", FormatLMStudio, "", "b", map[string]string{"/api/v1/models": `{"error":"Unexpected endpoint"}`,
			"/api/v0/models": `{"data":[{"id":"a","max_context_length":9},{"id":"b","max_context_length":32768,"loaded_context_length":4096}]}`}, ContextSize{4096, true}, false},
		{"OpenRouter", FormatOpenAI, "/v1", "x/y", map[string]string{"/v1/models": `{"data":[{"id":"x","context_length":5},{"id":"x/y","context_length":200000}]}`}, ContextSize{200000, true}, false},
		{"vLLM", FormatOpenAI, "/v1/", "m", map[string]string{"/v1/models": `{"data":[{"id":"m","max_model_len":40960}]}`}, ContextSize{40960, true}, false},
		{"llama.cpp", FormatOpenAI, "/v1", "m", map[string]string{"/v1/models": `{"data":[{"id":"m","meta":{"n_ctx_train":131072}}]}`}, ContextSize{131072, false}, false},
		{"llama.cpp, newer", FormatOpenAI, "/v1", "m", map[string]string{"/v1/models": `{"data":[{"id":"m","meta":{"n_ctx":4096,"n_ctx_train":131072}}]}`}, ContextSize{4096, true}, false},
		{"Ollama, loaded", FormatOpenAI, "/v1", "qwen3:30b", map[string]string{"/v1/models": `{"data":[{"id":"qwen3:30b"}]}`, "/api/ps": running, "/api/show": show}, ContextSize{16384, true}, false},
		{"Ollama, without the tag", FormatOpenAI, "/v1", "gemma", map[string]string{"/v1/models": `{"data":[]}`, "/api/ps": running}, ContextSize{4096, true}, false},
		{"Ollama, not loaded", FormatOpenAI, "/v1", "qwen3:8b", map[string]string{"/v1/models": `{"data":[{"id":"qwen3:8b"}]}`, "/api/ps": `{"models":[]}`, "/api/show": show}, ContextSize{262144, false}, false},
		{"not said", FormatOpenAI, "/v1", "gpt", map[string]string{"/v1/models": `{"data":[{"id":"gpt"}]}`}, ContextSize{}, false},
		{"no such list", FormatOpenAI, "/v1", "gpt", nil, ContextSize{}, true},
		{"OpenAI", FormatResponses, "/v1", "gpt", nil, ContextSize{}, false},
		{"no model", FormatOpenAI, "/v1", " ", nil, ContextSize{}, false},
	}
	for _, tc := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if tc.format == FormatAnthropic && (r.Header.Get("x-api-key") != "key" || r.Header.Get("anthropic-version") == "") {
				t.Errorf("%s: headers %v", tc.name, r.Header)
			}
			if r.URL.Path == "/api/show" {
				if body, _ := io.ReadAll(r.Body); r.Method != "POST" || !strings.Contains(string(body), tc.model) {
					t.Errorf("%s: asked %s %s", tc.name, r.Method, body)
				}
			}
			if answer, ok := tc.answers[r.URL.Path]; ok {
				io.WriteString(w, answer)
			} else {
				http.NotFound(w, r)
			}
		}))
		got, err := NewClient(srv.URL+tc.path, "key", tc.format, 0).ContextSize(tc.model)
		srv.Close()
		if got != tc.want || (err != nil) != tc.fails {
			t.Errorf("%s: %+v %v, want %+v", tc.name, got, err, tc.want)
		}
	}
}
