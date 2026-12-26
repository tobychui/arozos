package llm

import (
	"encoding/json"
	"time"
)

// DefaultTimeout is used when NewClient is called with timeout <= 0.
const DefaultTimeout = 120 * time.Second

// ImageURL is an OpenAI-style image content reference (data URI or remote URL).
type ImageURL struct {
	URL string `json:"url"`
}

// ContentPart is one part of a multimodal message's content array.
type ContentPart struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
}

// Message is one OpenAI-style chat message. Content is either a plain string
// or a []ContentPart / []interface{} for multimodal (vision/file) messages.
//
// An assistant message that called tools carries ToolCalls, and every call is
// answered by a message of role "tool" with the call's id in ToolCallID.
type Message struct {
	Role       string      `json:"role"`
	Content    interface{} `json:"content"`
	ToolCalls  []ToolCall  `json:"tool_calls,omitempty"`
	ToolCallID string      `json:"tool_call_id,omitempty"`

	//ReasoningContent hands the thinking text of an assistant message back to
	//the endpoint it came from. Some OpenAI-compatible endpoints want it
	//inside a tool loop; leave it empty otherwise.
	ReasoningContent string `json:"reasoning_content,omitempty"`

	//ProviderContent is the assistant reply exactly as the endpoint sent it
	//(see Choice). The Anthropic and OpenAI Responses formats use it, each
	//only what came from itself; other endpoints never get it.
	ProviderContent json.RawMessage `json:"provider_content,omitempty"`
}

// ToolCall is one tool invocation requested by the model.
type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"` //always "function"
	Function ToolFunction `json:"function"`
}

// ToolFunction names the tool and holds its arguments as a JSON string, just
// as the model wrote them: they may be invalid JSON.
type ToolFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// Tool describes a tool the model may call.
type Tool struct {
	Type     string         `json:"type"` //always "function"
	Function ToolDefinition `json:"function"`
}

// ToolDefinition is the name, purpose and JSON Schema of a tool's arguments.
type ToolDefinition struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

// ChatOptions are the per-call parameters for Client.Chat.
type ChatOptions struct {
	Model       string   //Required: which model to use
	Temperature *float64 //Sampling temperature
	MaxTokens   *int     //Maximum tokens to generate

	Tools      []Tool //Tools the model may call
	ToolChoice string //"auto" (default), "none" or "required"

	//ReasoningEffort asks a thinking model for more or less thinking: "none",
	//"minimal", "low", "medium", "high", "xhigh" or "max". Empty leaves the
	//model's default. A level the endpoint rejects is lowered or left out, see
	//ChatResponse.ReasoningIgnored.
	ReasoningEffort string
}

// StreamDelta is one incremental chunk emitted during a streaming completion.
// Content carries newly generated answer text; Reasoning carries newly
// generated chain-of-thought text. Either (or, rarely, both) may be non-empty
// for a given delta.
type StreamDelta struct {
	Content   string
	Reasoning string
	Tool      *ToolDelta //set while the model writes a tool call
}

// ToolDelta is a piece of a tool call that is being written. Name comes with
// the first piece only on most endpoints.
type ToolDelta struct {
	Index     int
	Name      string
	Arguments string
}

// StreamCallback receives each StreamDelta as it arrives. It runs on the same
// goroutine that called Client.ChatStream, so implementations must not block
// for long and need no locking of their own.
type StreamCallback func(StreamDelta)

// Usage is the token usage / timing for one completion.
type Usage struct {
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	TotalTokens      int64   `json:"total_tokens"`
	TokensPerSecond  float64 `json:"tokens_per_second"` //completion tokens / generation time
	GenerationMs     int64   `json:"generation_ms"`     //wall-clock duration of the request
}

// Choice is one completion choice.
type Choice struct {
	Index   int `json:"index"`
	Message struct {
		Role    string `json:"role"`
		Content string `json:"content"`
		//ReasoningContent holds the model's chain-of-thought / "thinking"
		//output when the endpoint returns it as a separate field (DeepSeek's
		//reasoning_content, OpenRouter's reasoning) or as Anthropic thinking
		//content blocks. Empty when the model does not expose reasoning.
		ReasoningContent string `json:"reasoning_content,omitempty"`
		//ToolCalls are the tools the model wants to run before it goes on.
		ToolCalls []ToolCall `json:"tool_calls,omitempty"`
		//ProviderContent is the reply in the endpoint's own format, set for
		//Anthropic and OpenAI Responses replies that hold thinking or tool
		//calls. Send it back unchanged in Message.ProviderContent: the thinking
		//in it is signed or encrypted, and an edited or reordered block is
		//refused.
		ProviderContent json.RawMessage `json:"provider_content,omitempty"`
	} `json:"message"`
	FinishReason string `json:"finish_reason"`
}

// ChatResponse is the unified response shape returned by Client.Chat,
// regardless of the format of the endpoint.
type ChatResponse struct {
	Model   string   `json:"model"`
	Choices []Choice `json:"choices"`
	Usage   Usage    `json:"usage"`

	//ReasoningIgnored is set when the endpoint refused every form of the
	//requested ReasoningEffort and answered without it.
	ReasoningIgnored bool `json:"reasoning_ignored,omitempty"`
}

// FinishCancelled is the FinishReason of a stream that was stopped through its
// context; the response holds what had arrived until then.
const FinishCancelled = "cancelled"
