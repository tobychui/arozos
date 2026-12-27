package llm

/*
	LLM Client

	A minimal Go client for OpenAI-compatible and Anthropic chat completion
	endpoints (OpenAI, Azure OpenAI, OpenRouter, Ollama, LM Studio, llama.cpp
	server, vLLM, Anthropic Claude, ...) and for OpenAI's Responses API. This package only speaks the wire
	protocol - it carries no ArozOS-specific knowledge (no AGI, no virtual
	paths, no system database, no pricing/quota), so it can be reused from
	anywhere in the codebase. The AGI binding that exposes it to WebApp
	backend scripts (config persistence, pricing, quota, usage metrics, Otto
	VM bindings) lives in mod/agi/agi.llm.go.

	Author: tobychui (AGI/ArozOS integration)
*/

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// The kinds of AI servers a Client can talk to.
const (
	FormatOpenAI    = "openai"           //chat completions, what most servers offer
	FormatLMStudio  = "lmstudio"         //the same with the addresses and model list of LM Studio
	FormatResponses = "openai-responses" //the Responses API of OpenAI, for its GPT and Codex models
	FormatAnthropic = "anthropic"
)

// ValidFormat reports whether format is one of the formats above.
func ValidFormat(format string) bool {
	switch format {
	case FormatOpenAI, FormatLMStudio, FormatResponses, FormatAnthropic:
		return true
	}
	return false
}

// Client talks to one AI server.
type Client struct {
	Endpoint  string //Base URL, e.g. https://api.openai.com/v1 or https://api.anthropic.com
	APIKey    string //Bearer token (OpenAI) or x-api-key (Anthropic)
	APIFormat string //One of the Format constants
	HTTP      *http.Client
}

// NewClient creates a client for the given endpoint. timeout <= 0 uses
// DefaultTimeout; a format that is not known becomes FormatOpenAI.
func NewClient(endpoint, apikey, format string, timeout time.Duration) *Client {
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	if format = strings.TrimSpace(format); !ValidFormat(format) {
		format = FormatOpenAI
	}
	endpoint = strings.TrimSpace(endpoint)
	if format == FormatLMStudio && endpoint != "" {
		endpoint = lmstudioRoot(endpoint) + "/v1"
	}
	return &Client{
		Endpoint:  endpoint,
		APIKey:    strings.TrimSpace(apikey),
		APIFormat: format,
		HTTP:      &http.Client{Timeout: timeout},
	}
}

// Chat sends a chat completion request and returns the unified response,
// dispatching to the configured wire format. GenerationMs/TokensPerSecond
// in the returned Usage are computed from the wall-clock request duration.
func (c *Client) Chat(messages []Message, opt ChatOptions) (*ChatResponse, error) {
	return c.timed(opt, func(opt ChatOptions) (*ChatResponse, error) {
		switch c.APIFormat {
		case FormatAnthropic:
			return c.chatAnthropic(messages, opt)
		case FormatResponses:
			return c.chatResponses(messages, opt)
		}
		return c.chatOpenAI(messages, opt)
	})
}

// ChatStream sends a streaming chat completion request, invoking cb for each
// incremental delta as it arrives, and returns the fully assembled response
// (with accumulated content/reasoning and usage) once the stream ends. It
// dispatches to the configured wire format. GenerationMs/TokensPerSecond are
// computed from the wall-clock request duration, exactly like Chat.
func (c *Client) ChatStream(messages []Message, opt ChatOptions, cb StreamCallback) (*ChatResponse, error) {
	return c.ChatStreamContext(context.Background(), messages, opt, cb)
}

// ChatStreamContext is ChatStream with a context. Cancelling it is not an
// error: the call returns what had arrived, with FinishCancelled as the finish
// reason and without half-written tool calls.
func (c *Client) ChatStreamContext(ctx context.Context, messages []Message, opt ChatOptions, cb StreamCallback) (*ChatResponse, error) {
	resp, err := c.timed(opt, func(opt ChatOptions) (*ChatResponse, error) {
		switch c.APIFormat {
		case FormatAnthropic:
			return c.chatAnthropicStream(ctx, messages, opt, cb)
		case FormatResponses:
			return c.chatResponsesStream(ctx, messages, opt, cb)
		}
		return c.chatOpenAIStream(ctx, messages, opt, cb)
	})
	if err != nil && ctx.Err() != nil {
		//Stopped before the first byte of the reply
		resp = &ChatResponse{Model: opt.Model, Choices: []Choice{{FinishReason: FinishCancelled}}}
		resp.Choices[0].Message.Role = "assistant"
		return resp, nil
	}
	return resp, err
}

// timed runs a completion, stepping the reasoning effort down when the
// endpoint refuses it, and fills in the timing part of the usage.
func (c *Client) timed(opt ChatOptions, send func(ChatOptions) (*ChatResponse, error)) (*ChatResponse, error) {
	start := time.Now()
	efforts := c.effortSteps(opt.ReasoningEffort)
	var resp *ChatResponse
	var err error
	for i, effort := range efforts {
		opt.ReasoningEffort = effort
		resp, err = send(opt)
		if err == nil {
			resp.ReasoningIgnored = i > 0 && effort == ""
			break
		}
		if !reasoningRefused(err) {
			break
		}
	}
	if err != nil {
		return nil, err
	}
	elapsed := time.Since(start)
	resp.Usage.GenerationMs = elapsed.Milliseconds()
	if resp.Usage.CompletionTokens > 0 && elapsed.Seconds() > 0 {
		resp.Usage.TokensPerSecond = float64(resp.Usage.CompletionTokens) / elapsed.Seconds()
	}
	return resp, nil
}

// effortLowDefault is an internal step of the Anthropic format: low effort with
// the thinking field left out, for models that cannot turn thinking off.
const effortLowDefault = "low-default"

// effortSteps lists the reasoning efforts to try, best first. The last one is
// always "", a request without any reasoning field.
func (c *Client) effortSteps(effort string) []string {
	effort = strings.ToLower(strings.TrimSpace(effort))
	switch effort {
	case "":
		return []string{""}
	case "xhigh", "max":
		if c.APIFormat == FormatResponses && effort == "max" {
			return []string{effort, "xhigh", "high", ""}
		}
		return []string{effort, "high", ""}
	case "minimal":
		return []string{effort, "low", ""}
	case "none":
		switch c.APIFormat {
		case FormatAnthropic:
			return []string{effort, effortLowDefault, ""}
		case FormatResponses:
			return []string{effort, "low", ""} //some models always think
		}
	}
	return []string{effort, ""}
}

// apiError is an error reported by the endpoint itself, as opposed to one of
// the network or of a stream that had already started.
type apiError struct {
	status int
	msg    string
}

func (e *apiError) Error() string { return e.msg }

// reasoningRefused reports whether the endpoint turned a request down because
// of its reasoning fields.
func reasoningRefused(err error) bool {
	var ae *apiError
	if !errors.As(err, &ae) || ae.status < 400 || ae.status >= 500 {
		return false
	}
	msg := strings.ToLower(ae.msg)
	for _, history := range []string{"signature", "bound to", "encrypted", "of type 'reasoning'"} {
		if strings.Contains(msg, history) {
			return false //about thinking in the history, not about the level
		}
	}
	return strings.Contains(msg, "think") || strings.Contains(msg, "reasoning") || strings.Contains(msg, "effort")
}

// ListModels lists model IDs exposed by the endpoint, dispatching to the
// configured wire format. Used by connectivity tests and AGI scripts; does
// not consume any tokens.
func (c *Client) ListModels() ([]string, error) {
	switch c.APIFormat {
	case FormatAnthropic:
		return c.listModelsAnthropic()
	case FormatLMStudio:
		return c.listModelsLMStudio()
	case FormatResponses:
		return c.listModelsResponses()
	}
	return c.listModelsOpenAI()
}

// getJSON reads a JSON answer into v.
func (c *Client) getJSON(address string, v interface{}) error {
	req, err := http.NewRequest("GET", address, nil)
	if err != nil {
		return err
	}
	return c.doJSON(req, v)
}

// doJSON sends a request with the key and reads its JSON answer into v.
func (c *Client) doJSON(req *http.Request, v interface{}) error {
	if c.APIKey != "" && c.APIFormat == FormatAnthropic {
		req.Header.Set("x-api-key", c.APIKey)
		req.Header.Set("anthropic-version", anthropicVersion)
	} else if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return errors.New("connection failed: " + err.Error())
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &apiError{resp.StatusCode, fmt.Sprintf("endpoint returned HTTP %d: %s", resp.StatusCode, truncate(string(body), 200))}
	}
	if err := json.Unmarshal(body, v); err != nil {
		return fmt.Errorf("unexpected response: %s", truncate(string(body), 200))
	}
	return nil
}

func (c *Client) httpClient() *http.Client {
	if c.HTTP == nil {
		return &http.Client{Timeout: DefaultTimeout}
	}
	return c.HTTP
}

func truncate(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "…"
}
