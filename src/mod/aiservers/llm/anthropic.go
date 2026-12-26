package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const (
	anthropicVersion          = "2023-06-01" //API version header sent to the Anthropic API
	anthropicDefaultMaxTokens = 4096         //Used when a call does not specify MaxTokens; Anthropic requires this field
	anthropicAgentMaxTokens   = 16000        //The same for calls that think or use tools: thinking counts toward the limit
)

type anthropicImageSource struct {
	Type      string `json:"type"`                 //"base64" or "url"
	MediaType string `json:"media_type,omitempty"` //e.g. image/png (base64 only)
	Data      string `json:"data,omitempty"`       //base64 payload (base64 only)
	URL       string `json:"url,omitempty"`        //remote URL (url source only)
}

type anthropicContentBlock struct {
	Type   string                `json:"type"` //"text", "image", "tool_use" or "tool_result"
	Text   string                `json:"text,omitempty"`
	Source *anthropicImageSource `json:"source,omitempty"`

	//tool_use
	ID    string          `json:"id,omitempty"`
	Name  string          `json:"name,omitempty"`
	Input json.RawMessage `json:"input,omitempty"`

	//tool_result
	ToolUseID string  `json:"tool_use_id,omitempty"`
	Content   *string `json:"content,omitempty"`
}

type anthropicTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"input_schema"`
}

type anthropicToolChoice struct {
	Type string `json:"type"` //"auto", "any" or "none"
}

type anthropicThinking struct {
	Type    string `json:"type"`              //"adaptive" or "disabled"
	Display string `json:"display,omitempty"` //"summarized" sends the thinking text
}

type anthropicOutputConfig struct {
	Effort string `json:"effort,omitempty"`
}

type anthropicMessage struct {
	Role    string      `json:"role"`    //"user" or "assistant"
	Content interface{} `json:"content"` //string or []anthropicContentBlock
}

type anthropicRequest struct {
	Model       string             `json:"model"`
	MaxTokens   int                `json:"max_tokens"`
	System      string             `json:"system,omitempty"`
	Messages    []anthropicMessage `json:"messages"`
	Temperature *float64           `json:"temperature,omitempty"`
	Stream      bool               `json:"stream"`

	Tools        []anthropicTool        `json:"tools,omitempty"`
	ToolChoice   *anthropicToolChoice   `json:"tool_choice,omitempty"`
	Thinking     *anthropicThinking     `json:"thinking,omitempty"`
	OutputConfig *anthropicOutputConfig `json:"output_config,omitempty"`
}

type anthropicResponse struct {
	Model   string            `json:"model"`
	Content []json.RawMessage `json:"content"` //see anthropicReplyBlock
	Usage   struct {
		InputTokens  int64 `json:"input_tokens"`
		OutputTokens int64 `json:"output_tokens"`
	} `json:"usage"`
	StopReason string `json:"stop_reason"`
	Error      *struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// anthropicReasoning maps a reasoning effort onto the thinking and effort
// fields. Adaptive thinking is what current models use; its text is only sent
// when a summary is asked for.
func anthropicReasoning(effort string) (*anthropicThinking, *anthropicOutputConfig) {
	switch effort {
	case "":
		return nil, nil
	case "none":
		return &anthropicThinking{Type: "disabled"}, nil
	case effortLowDefault:
		return nil, &anthropicOutputConfig{Effort: "low"}
	case "minimal":
		effort = "low"
	}
	return &anthropicThinking{Type: "adaptive", Display: "summarized"}, &anthropicOutputConfig{Effort: effort}
}

// anthropicTools converts the unified tools and tool choice.
func anthropicTools(tools []Tool, choice string) ([]anthropicTool, *anthropicToolChoice) {
	if len(tools) == 0 {
		return nil, nil
	}
	out := make([]anthropicTool, 0, len(tools))
	for _, t := range tools {
		schema := t.Function.Parameters
		if len(schema) == 0 {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		out = append(out, anthropicTool{Name: t.Function.Name, Description: t.Function.Description, InputSchema: schema})
	}
	switch choice {
	case "none":
		return out, &anthropicToolChoice{Type: "none"}
	case "required":
		return out, &anthropicToolChoice{Type: "any"}
	}
	return out, nil
}

// anthropicToolInput turns the argument string of a tool call into the JSON
// object the API wants; text that is not one becomes an empty object.
func anthropicToolInput(arguments string) json.RawMessage {
	var obj map[string]interface{}
	if json.Unmarshal([]byte(arguments), &obj) != nil || obj == nil {
		return json.RawMessage("{}")
	}
	return json.RawMessage(arguments)
}

// toAnthropicMessages converts the conversation. The system prompt becomes a
// field of its own, and the results of several tool calls go into one user
// message.
func toAnthropicMessages(messages []Message) (string, []anthropicMessage) {
	system := ""
	out := []anthropicMessage{}
	var results []anthropicContentBlock
	flush := func() {
		if len(results) > 0 {
			out = append(out, anthropicMessage{Role: "user", Content: results})
			results = nil
		}
	}
	for _, m := range messages {
		if m.Role == "tool" {
			text, ok := m.Content.(string)
			if !ok {
				b, _ := json.Marshal(m.Content)
				text = string(b)
			}
			results = append(results, anthropicContentBlock{Type: "tool_result", ToolUseID: m.ToolCallID, Content: &text})
			continue
		}
		flush()
		switch {
		case m.Role == "system":
			if s, ok := m.Content.(string); ok {
				if system != "" {
					system += "\n\n"
				}
				system += s
			}
		case m.Role == "assistant" && len(m.ProviderContent) > 0 && len(ownReplyItems(m.ProviderContent)) == 0:
			out = append(out, anthropicMessage{Role: m.Role, Content: m.ProviderContent})
		case len(m.ToolCalls) > 0:
			blocks := []anthropicContentBlock{}
			if s, ok := m.Content.(string); ok && strings.TrimSpace(s) != "" {
				blocks = append(blocks, anthropicContentBlock{Type: "text", Text: s})
			}
			for _, call := range m.ToolCalls {
				blocks = append(blocks, anthropicContentBlock{Type: "tool_use", ID: call.ID, Name: call.Function.Name, Input: anthropicToolInput(call.Function.Arguments)})
			}
			out = append(out, anthropicMessage{Role: m.Role, Content: blocks})
		default:
			out = append(out, anthropicMessage{Role: m.Role, Content: toAnthropicContent(m.Content)})
		}
	}
	flush()
	return system, out
}

// anthropicHTTPRequest builds the HTTP request of a Messages call.
func (c *Client) anthropicHTTPRequest(ctx context.Context, messages []Message, opt ChatOptions, stream bool) (*http.Request, error) {
	system, amsgs := toAnthropicMessages(messages)
	maxTokens := anthropicDefaultMaxTokens
	if len(opt.Tools) > 0 || (opt.ReasoningEffort != "" && opt.ReasoningEffort != "none") {
		maxTokens = anthropicAgentMaxTokens
	}
	if opt.MaxTokens != nil && *opt.MaxTokens > 0 {
		maxTokens = *opt.MaxTokens
	}

	reqStruct := anthropicRequest{
		Model:       opt.Model,
		MaxTokens:   maxTokens,
		System:      system,
		Messages:    amsgs,
		Temperature: opt.Temperature,
		Stream:      stream,
	}
	reqStruct.Tools, reqStruct.ToolChoice = anthropicTools(opt.Tools, opt.ToolChoice)
	reqStruct.Thinking, reqStruct.OutputConfig = anthropicReasoning(opt.ReasoningEffort)
	body, err := json.Marshal(reqStruct)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, "POST", anthropicURL(c.Endpoint), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	}
	req.Header.Set("User-Agent", "arozos-llm-client/1.0")
	req.Header.Set("anthropic-version", anthropicVersion)
	if c.APIKey != "" {
		req.Header.Set("x-api-key", c.APIKey)
	}
	return req, nil
}

// anthropicReply is a reply being put together from its content blocks.
type anthropicReply struct {
	text, thinking strings.Builder
	calls          []ToolCall
	blocks         []json.RawMessage
	keep           bool //the blocks hold thinking or tool calls
}

// anthropicReplyBlock is one content block of a reply.
type anthropicReplyBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	Signature string          `json:"signature"`
	Data      string          `json:"data"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
}

// add appends a finished block. raw is the block as the API sent it.
func (r *anthropicReply) add(b anthropicReplyBlock, raw json.RawMessage) {
	switch b.Type {
	case "text":
		r.text.WriteString(b.Text)
		if b.Text == "" {
			return //an empty text block is refused when it is sent back
		}
	case "thinking":
		r.thinking.WriteString(b.Thinking)
		if b.Signature == "" {
			return //only a signed block can be sent back
		}
		r.keep = true
	case "redacted_thinking":
		r.keep = true
	case "tool_use":
		args := string(b.Input)
		if strings.TrimSpace(args) == "" {
			args = "{}"
		}
		r.calls = append(r.calls, ToolCall{ID: b.ID, Type: "function", Function: ToolFunction{Name: b.Name, Arguments: args}})
		r.keep = true
	}
	r.blocks = append(r.blocks, raw)
}

// choice returns the finished reply in the unified shape.
func (r *anthropicReply) choice(stopReason string) Choice {
	choice := Choice{FinishReason: stopReason}
	choice.Message.Role = "assistant"
	choice.Message.Content = r.text.String()
	choice.Message.ReasoningContent = r.thinking.String()
	choice.Message.ToolCalls = r.calls
	if r.keep {
		choice.Message.ProviderContent, _ = json.Marshal(r.blocks)
	}
	return choice
}

// chatAnthropic performs an Anthropic Messages API call and maps the result
// back into the unified ChatResponse shape.
func (c *Client) chatAnthropic(messages []Message, opt ChatOptions) (*ChatResponse, error) {
	req, err := c.anthropicHTTPRequest(context.Background(), messages, opt, false)
	if err != nil {
		return nil, err
	}

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, errors.New("request to AI endpoint failed: " + err.Error())
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	parsed := &anthropicResponse{}
	if err := json.Unmarshal(respBody, parsed); err != nil {
		return nil, fmt.Errorf("unexpected response (HTTP %d): %s", resp.StatusCode, truncate(string(respBody), 300))
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return nil, &apiError{resp.StatusCode, "AI endpoint error: " + parsed.Error.Message}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &apiError{resp.StatusCode, fmt.Sprintf("AI endpoint returned HTTP %d: %s", resp.StatusCode, truncate(string(respBody), 300))}
	}

	//Map the Anthropic response onto the unified ChatResponse. Text blocks
	//form the answer; thinking blocks are collected separately so callers can
	//show the model's reasoning in a dedicated (collapsible) section.
	var reply anthropicReply
	for _, raw := range parsed.Content {
		var block anthropicReplyBlock
		if json.Unmarshal(raw, &block) == nil {
			reply.add(block, raw)
		}
	}
	unified := &ChatResponse{Model: parsed.Model}
	unified.Choices = append(unified.Choices, reply.choice(parsed.StopReason))
	unified.Usage = Usage{
		PromptTokens:     parsed.Usage.InputTokens,
		CompletionTokens: parsed.Usage.OutputTokens,
		TotalTokens:      parsed.Usage.InputTokens + parsed.Usage.OutputTokens,
	}
	return unified, nil
}

// anthropicStreamEvent is one SSE "data:" payload from a streaming Messages
// call. A single struct covers every event type (message_start,
// content_block_delta, message_delta, error, ...) since they are
// distinguished by the Type field and use disjoint sub-objects.
type anthropicStreamEvent struct {
	Type    string `json:"type"`
	Message *struct {
		Model string `json:"model"`
		Usage *struct {
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
		} `json:"usage"`
	} `json:"message"`
	Index        int             `json:"index"`
	ContentBlock json.RawMessage `json:"content_block"`
	Delta        *struct {
		Type        string `json:"type"`
		Text        string `json:"text"`
		Thinking    string `json:"thinking"`
		Signature   string `json:"signature"`
		PartialJSON string `json:"partial_json"`
		StopReason  string `json:"stop_reason"`
	} `json:"delta"`
	Usage *struct {
		OutputTokens int64 `json:"output_tokens"`
	} `json:"usage"`
	Error *struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
}

// chatAnthropicStream performs a streaming Anthropic Messages call, invoking cb
// for each text/thinking delta and assembling the unified response. Anthropic
// splits usage across message_start (input tokens) and message_delta (output
// tokens), so both are accumulated before computing the total.
func (c *Client) chatAnthropicStream(ctx context.Context, messages []Message, opt ChatOptions, cb StreamCallback) (*ChatResponse, error) {
	req, err := c.anthropicHTTPRequest(ctx, messages, opt, true)
	if err != nil {
		return nil, err
	}

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, errors.New("request to AI endpoint failed: " + err.Error())
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		respBody, _ := io.ReadAll(resp.Body)
		if msg := openaiErrorMessage(respBody); msg != "" {
			return nil, &apiError{resp.StatusCode, "AI endpoint error: " + msg}
		}
		return nil, &apiError{resp.StatusCode, fmt.Sprintf("AI endpoint returned HTTP %d: %s", resp.StatusCode, truncate(string(respBody), 300))}
	}

	var reply anthropicReply
	var block *anthropicReplyBlock //the content block being streamed
	var blockRaw json.RawMessage   //as content_block_start sent it
	var partial strings.Builder    //the arguments of a tool call so far
	toolIndex := -1
	//finishBlock closes the open block, putting its streamed parts in place
	finishBlock := func() {
		if block == nil {
			return
		}
		raw := blockRaw
		switch block.Type {
		case "text":
			raw, _ = json.Marshal(map[string]string{"type": "text", "text": block.Text})
		case "thinking":
			raw, _ = json.Marshal(map[string]string{"type": "thinking", "thinking": block.Thinking, "signature": block.Signature})
		case "tool_use":
			block.Input = json.RawMessage(partial.String())
			raw, _ = json.Marshal(anthropicContentBlock{Type: "tool_use", ID: block.ID, Name: block.Name, Input: anthropicToolInput(partial.String())})
		}
		reply.add(*block, raw)
		block = nil
	}
	var model, stopReason string
	var inputTokens, outputTokens int64

	reader := bufio.NewReader(resp.Body)
	for {
		line, readErr := reader.ReadString('\n')
		if trimmed := strings.TrimRight(line, "\r\n"); strings.HasPrefix(trimmed, "data:") {
			data := strings.TrimSpace(trimmed[len("data:"):])
			if data != "" {
				var ev anthropicStreamEvent
				if json.Unmarshal([]byte(data), &ev) == nil {
					switch ev.Type {
					case "message_start":
						if ev.Message != nil {
							if ev.Message.Model != "" {
								model = ev.Message.Model
							}
							if ev.Message.Usage != nil {
								inputTokens = ev.Message.Usage.InputTokens
							}
						}
					case "content_block_start":
						finishBlock()
						block, blockRaw = &anthropicReplyBlock{}, ev.ContentBlock
						json.Unmarshal(ev.ContentBlock, block)
						partial.Reset()
						if block.Type == "tool_use" {
							toolIndex++
							if cb != nil {
								cb(StreamDelta{Tool: &ToolDelta{Index: toolIndex, Name: block.Name}})
							}
						}
					case "content_block_delta":
						if ev.Delta != nil {
							//Endpoints that imitate this API may not announce a block
							implied := map[string]string{"text_delta": "text", "thinking_delta": "thinking"}[ev.Delta.Type]
							if block == nil || (implied != "" && block.Type != implied) {
								finishBlock()
								block = &anthropicReplyBlock{Type: implied}
							}
							d := StreamDelta{}
							switch {
							case ev.Delta.Type == "thinking_delta":
								d.Reasoning = ev.Delta.Thinking
								block.Thinking += ev.Delta.Thinking
							case ev.Delta.Type == "signature_delta":
								block.Signature += ev.Delta.Signature
							case ev.Delta.Type == "input_json_delta":
								partial.WriteString(ev.Delta.PartialJSON)
								d.Tool = &ToolDelta{Index: toolIndex, Arguments: ev.Delta.PartialJSON}
							case ev.Delta.Text != "":
								d.Content = ev.Delta.Text
								block.Text += ev.Delta.Text
							}
							if cb != nil && (d.Content != "" || d.Reasoning != "" || d.Tool != nil) {
								cb(d)
							}
						}
					case "content_block_stop":
						finishBlock()
					case "message_delta":
						if ev.Delta != nil && ev.Delta.StopReason != "" {
							stopReason = ev.Delta.StopReason
						}
						if ev.Usage != nil {
							outputTokens = ev.Usage.OutputTokens
						}
					case "error":
						if ev.Error != nil && ev.Error.Message != "" {
							return nil, errors.New("AI endpoint error: " + ev.Error.Message)
						}
					}
				}
			}
		}
		if readErr != nil {
			break
		}
	}

	finishBlock()

	unified := &ChatResponse{Model: model}
	choice := reply.choice(stopReason)
	if ctx.Err() != nil {
		//Half-written blocks have no signature and cannot be sent back
		choice.FinishReason = FinishCancelled
		choice.Message.ToolCalls = nil
		choice.Message.ProviderContent = nil
	}
	unified.Choices = append(unified.Choices, choice)
	unified.Usage = Usage{
		PromptTokens:     inputTokens,
		CompletionTokens: outputTokens,
		TotalTokens:      inputTokens + outputTokens,
	}
	return unified, nil
}

// listModelsAnthropic lists model IDs from the Anthropic /v1/models endpoint.
func (c *Client) listModelsAnthropic() ([]string, error) {
	base := strings.TrimRight(c.Endpoint, "/")
	var requestURL string
	if strings.HasSuffix(base, "/models") {
		requestURL = base
	} else if strings.HasSuffix(base, "/v1") {
		requestURL = base + "/models"
	} else {
		requestURL = base + "/v1/models"
	}

	req, err := http.NewRequest("GET", requestURL, nil)
	if err != nil {
		return nil, err
	}
	if c.APIKey != "" {
		req.Header.Set("x-api-key", c.APIKey)
		req.Header.Set("anthropic-version", anthropicVersion)
	}

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, errors.New("connection failed: " + err.Error())
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("endpoint returned HTTP %d: %s", resp.StatusCode, truncate(string(respBody), 200))
	}

	var modelList struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	json.Unmarshal(respBody, &modelList)
	models := []string{}
	for _, m := range modelList.Data {
		if strings.TrimSpace(m.ID) != "" {
			models = append(models, m.ID)
		}
	}
	return models, nil
}

// anthropicURL builds the Messages endpoint URL from a base URL, tolerating
// bases with or without a trailing /v1 or /messages.
func anthropicURL(endpoint string) string {
	base := strings.TrimRight(endpoint, "/")
	if strings.HasSuffix(base, "/messages") {
		return base
	}
	if strings.HasSuffix(base, "/v1") {
		return base + "/messages"
	}
	return base + "/v1/messages"
}

// toAnthropicContent converts unified message content (a plain string or an
// array of OpenAI-style content parts) into Anthropic content blocks.
func toAnthropicContent(content interface{}) interface{} {
	switch v := content.(type) {
	case string:
		return v
	case []ContentPart:
		blocks := make([]anthropicContentBlock, 0, len(v))
		for _, p := range v {
			if p.Type == "text" {
				blocks = append(blocks, anthropicContentBlock{Type: "text", Text: p.Text})
			} else if p.Type == "image_url" && p.ImageURL != nil {
				blocks = append(blocks, anthropicImageBlock(p.ImageURL.URL))
			}
		}
		return blocks
	case []interface{}:
		blocks := make([]anthropicContentBlock, 0, len(v))
		for _, raw := range v {
			m, ok := raw.(map[string]interface{})
			if !ok {
				continue
			}
			t, _ := m["type"].(string)
			if t == "text" {
				txt, _ := m["text"].(string)
				blocks = append(blocks, anthropicContentBlock{Type: "text", Text: txt})
			} else if t == "image_url" {
				if iu, ok := m["image_url"].(map[string]interface{}); ok {
					url, _ := iu["url"].(string)
					blocks = append(blocks, anthropicImageBlock(url))
				}
			}
		}
		return blocks
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

// anthropicImageBlock converts an image URL (data URI or remote) into an
// Anthropic image content block.
func anthropicImageBlock(url string) anthropicContentBlock {
	if strings.HasPrefix(url, "data:") {
		meta := url[len("data:"):]
		if comma := strings.Index(meta, ","); comma >= 0 {
			head := meta[:comma]
			data := meta[comma+1:]
			mediaType := strings.TrimSuffix(head, ";base64")
			if mediaType == "" {
				mediaType = "image/png"
			}
			return anthropicContentBlock{Type: "image", Source: &anthropicImageSource{Type: "base64", MediaType: mediaType, Data: data}}
		}
	}
	return anthropicContentBlock{Type: "image", Source: &anthropicImageSource{Type: "url", URL: url}}
}
