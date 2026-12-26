package llm

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLMStudioAddress(t *testing.T) {
	for given, want := range map[string]string{
		"http://localhost:1234":                     "http://localhost:1234/v1",
		"http://localhost:1234/":                    "http://localhost:1234/v1",
		"http://localhost:1234/v1":                  "http://localhost:1234/v1",
		"http://localhost:1234/v1/chat/completions": "http://localhost:1234/v1",
		"http://localhost:1234/api/v1/":             "http://localhost:1234/v1",
		"http://localhost:1234/api/v0/models":       "http://localhost:1234/v1",
		" 192.168.0.9:1234 ":                        "http://192.168.0.9:1234/v1",
		"https://nas.example/lmstudio/v1":           "https://nas.example/lmstudio/v1",
		"":                                          "",
	} {
		if got := NewClient(given, "", FormatLMStudio, 0).Endpoint; got != want {
			t.Errorf("%q: %q, want %q", given, got, want)
		}
	}
}

func TestLMStudioModels(t *testing.T) {
	newest := `{"models":[{"type":"embedding","key":"embed"},{"type":"llm","key":"big","loaded_instances":[]},{"type":"llm","key":"small","loaded_instances":[{"id":"small"}]}]}`
	older := `{"object":"list","data":[{"id":"a","type":"vlm","state":"not-loaded"},{"id":"b","type":"llm","state":"loaded"},{"id":"c","type":"embeddings"}]}`
	openai := `{"data":[{"id":"x"},{"id":"y"}]}`
	const unknown = `{"error":"Unexpected endpoint or method. (GET /api/v1/models)"}`
	cases := []struct {
		name    string
		answers map[string]string
		want    string
	}{
		{"current version", map[string]string{"/api/v1/models": newest, "/api/v0/models": older, "/v1/models": openai}, "small big"},
		{"older version", map[string]string{"/api/v0/models": older, "/v1/models": openai}, "b a"},
		{"oldest version", map[string]string{"/v1/models": openai}, "x y"},
		{"nothing downloaded", map[string]string{"/api/v1/models": `{"models":[]}`, "/v1/models": `{"data":[]}`}, ""},
	}
	for _, tc := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer token" {
				t.Errorf("%s: no token for %s", tc.name, r.URL.Path)
			}
			if answer, ok := tc.answers[r.URL.Path]; ok {
				io.WriteString(w, answer)
			} else {
				io.WriteString(w, unknown) //with status 200, as LM Studio does
			}
		}))
		models, err := NewClient(srv.URL+"/v1", "token", FormatLMStudio, 0).ListModels()
		srv.Close()
		if err != nil || strings.Join(models, " ") != tc.want {
			t.Errorf("%s: %v %v, want %s", tc.name, models, err, tc.want)
		}
	}

	asked := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		http.Error(w, `{"error":"invalid token"}`, http.StatusUnauthorized)
	}))
	defer srv.Close()
	if _, err := NewClient(srv.URL, "", FormatLMStudio, 0).ListModels(); err == nil || !strings.Contains(err.Error(), "401") || asked != 1 {
		t.Errorf("wrong token: %v after %d requests", err, asked)
	}
}

func TestLMStudioChat(t *testing.T) {
	path := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		io.WriteString(w, `{"model":"small","choices":[{"message":{"role":"assistant","content":"Hi"},"finish_reason":"stop"}]}`)
	}))
	defer srv.Close()
	resp, err := NewClient(srv.URL+"/api/v1", "", FormatLMStudio, 0).Chat([]Message{{Role: "user", Content: "hi"}}, ChatOptions{Model: "small"})
	if err != nil || resp.Choices[0].Message.Content != "Hi" || path != "/v1/chat/completions" {
		t.Errorf("%v %+v at %s", err, resp, path)
	}
}
