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
	"net/url"
	"sort"
	"strings"
	"sync"
)

/*
	OpenAI Responses API

	OpenAI's own models, the Codex ones among them, are made for this API:
	some answer only here, and only here a model keeps its thinking between
	the tool calls of a turn. Nothing is stored at OpenAI (store: false), so
	the thinking comes back encrypted in the reply and is handed in again as
	Message.ProviderContent.
*/

type responsesTool struct {
	Type        string          `json:"type"` //always "function"
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters"`
	Strict      bool            `json:"strict"`
}

type responsesReasoning struct {
	Effort  string `json:"effort,omitempty"`
	Summary string `json:"summary,omitempty"`
}

type responsesRequest struct {
	Model           string              `json:"model"`
	Input           []interface{}       `json:"input"`
	Stream          bool                `json:"stream"`
	Store           bool                `json:"store"`
	Temperature     *float64            `json:"temperature,omitempty"`
	MaxOutputTokens *int                `json:"max_output_tokens,omitempty"`
	Reasoning       *responsesReasoning `json:"reasoning,omitempty"`
	Tools           []responsesTool     `json:"tools,omitempty"`
	ToolChoice      string              `json:"tool_choice,omitempty"`
}

// responsesPart is one part of a message to or from the model.
type responsesPart struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Refusal  string `json:"refusal,omitempty"`
	ImageURL string `json:"image_url,omitempty"`
}

// responsesItem is a message, a tool call, the result of one, or thinking.
type responsesItem struct {
	Type string `json:"type,omitempty"`

	//message; as input the content may be a string
	Role    string      `json:"role,omitempty"`
	Content interface{} `json:"content,omitempty"`

	//function_call and function_call_output
	CallID    string  `json:"call_id,omitempty"`
	Name      string  `json:"name,omitempty"`
	Arguments *string `json:"arguments,omitempty"`
	Output    *string `json:"output,omitempty"`
}

// responsesOutput is an item of a reply, as far as it matters here.
type responsesOutput struct {
	Type      string          `json:"type"`
	Phase     string          `json:"phase"`
	Content   []responsesPart `json:"content"`
	Summary   []responsesPart `json:"summary"`
	Encrypted string          `json:"encrypted_content"`
	CallID    string          `json:"call_id"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
}

type responsesError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type responsesReply struct {
	Model      string            `json:"model"`
	Status     string            `json:"status"` //"completed", "incomplete" or "failed"
	Output     []json.RawMessage `json:"output"`
	Error      *responsesError   `json:"error"`
	Incomplete *struct {
		Reason string `json:"reason"`
	} `json:"incomplete_details"`
	Usage struct {
		InputTokens  int64 `json:"input_tokens"`
		OutputTokens int64 `json:"output_tokens"`
		TotalTokens  int64 `json:"total_tokens"`
	} `json:"usage"`
}

// responsesEvent is one event of a stream.
type responsesEvent struct {
	Type        string          `json:"type"`
	Delta       string          `json:"delta"`
	OutputIndex int             `json:"output_index"`
	Index       int             `json:"summary_index"`
	Item        json.RawMessage `json:"item"`
	Response    *responsesReply `json:"response"`
	Message     string          `json:"message"`
	Error       *responsesError `json:"error"`
}

// responsesURL returns the address of the API for the address of a server.
func responsesURL(endpoint string, path string) string {
	base := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	for _, end := range []string{"/responses", "/chat/completions", "/models"} {
		base = strings.TrimSuffix(base, end)
	}
	if u, err := url.Parse(base); err == nil && u.Host != "" && strings.Trim(u.Path, "/") == "" {
		base = strings.TrimRight(base, "/") + "/v1"
	}
	return base + path
}

// ownReplyItems returns the items of a reply that came from this API, or nil
// when raw came from another one (the user switched servers in a chat).
func ownReplyItems(raw json.RawMessage) []json.RawMessage {
	var items []json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &items) != nil {
		return nil
	}
	for _, item := range items {
		if !isResponsesItem(item) {
			return nil
		}
	}
	return items
}

func isResponsesItem(raw json.RawMessage) bool {
	var item responsesOutput
	return json.Unmarshal(raw, &item) == nil && (item.Type == "reasoning" || item.Type == "message" || item.Type == "function_call")
}

// contentText returns message content as text.
func contentText(content interface{}) string {
	if s, ok := content.(string); ok {
		return s
	}
	if content == nil {
		return ""
	}
	b, _ := json.Marshal(content)
	return string(b)
}

// toResponsesContent converts the parts of a multimodal message.
func toResponsesContent(content interface{}) interface{} {
	if s, ok := content.(string); ok {
		return s
	}
	var parts []ContentPart
	b, _ := json.Marshal(content)
	if json.Unmarshal(b, &parts) != nil {
		return contentText(content)
	}
	out := []responsesPart{}
	for _, p := range parts {
		if p.ImageURL != nil {
			out = append(out, responsesPart{Type: "input_image", ImageURL: p.ImageURL.URL})
		} else {
			out = append(out, responsesPart{Type: "input_text", Text: p.Text})
		}
	}
	return out
}

// toResponsesInput converts the conversation.
func toResponsesInput(messages []Message) []interface{} {
	out := []interface{}{}
	for _, m := range messages {
		switch m.Role {
		case "system":
			out = append(out, responsesItem{Role: "developer", Content: contentText(m.Content)})
		case "tool":
			text := contentText(m.Content)
			out = append(out, responsesItem{Type: "function_call_output", CallID: m.ToolCallID, Output: &text})
		case "assistant":
			if items := ownReplyItems(m.ProviderContent); len(items) > 0 {
				for _, item := range items {
					out = append(out, item)
				}
				continue
			}
			if text := contentText(m.Content); strings.TrimSpace(text) != "" {
				out = append(out, responsesItem{Role: "assistant", Content: text})
			}
			for _, call := range m.ToolCalls {
				arguments := call.Function.Arguments
				out = append(out, responsesItem{Type: "function_call", CallID: call.ID, Name: call.Function.Name, Arguments: &arguments})
			}
		default:
			out = append(out, responsesItem{Role: "user", Content: toResponsesContent(m.Content)})
		}
	}
	return out
}

// noSummary remembers the models (by endpoint) that refused to summarise their
// thinking: those that do not think, and all of them for an organisation that
// OpenAI has not verified.
var noSummary sync.Map

func (c *Client) summaryKey(model string) string { return c.Endpoint + "\n" + c.APIKey + "\n" + model }

// responsesSend posts a request. The answer has a good status; its body is the
// caller's to close.
func (c *Client) responsesSend(ctx context.Context, messages []Message, opt ChatOptions, stream bool) (*http.Response, error) {
	body := responsesRequest{
		Model:       opt.Model,
		Input:       toResponsesInput(messages),
		Stream:      stream,
		Temperature: opt.Temperature,
	}
	if opt.MaxTokens != nil && *opt.MaxTokens > 0 {
		most := *opt.MaxTokens
		if most < 16 {
			most = 16 //the least the API takes
		}
		body.MaxOutputTokens = &most
	}
	for _, t := range opt.Tools {
		schema := t.Function.Parameters
		if len(schema) == 0 {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		body.Tools = append(body.Tools, responsesTool{Type: "function", Name: t.Function.Name, Description: t.Function.Description, Parameters: schema})
	}
	if len(opt.Tools) > 0 && opt.ToolChoice != "auto" {
		body.ToolChoice = opt.ToolChoice
	}

	key := c.summaryKey(opt.Model)
	_, plain := noSummary.Load(key)
	for {
		reasoning := responsesReasoning{Effort: opt.ReasoningEffort}
		if !plain {
			reasoning.Summary = "auto"
		}
		body.Reasoning = nil
		if reasoning != (responsesReasoning{}) {
			body.Reasoning = &reasoning
		}
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, "POST", responsesURL(c.Endpoint, "/responses"), bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		if stream {
			req.Header.Set("Accept", "text/event-stream")
		}
		req.Header.Set("User-Agent", "arozos-llm-client/1.0")
		if c.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.APIKey)
		}
		resp, err := c.httpClient().Do(req)
		if err != nil {
			return nil, errors.New("request to AI endpoint failed: " + err.Error())
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return resp, nil
		}
		answer, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		msg := openaiErrorMessage(answer)
		if !plain && resp.StatusCode >= 400 && resp.StatusCode < 500 && summaryRefused(msg) {
			plain = true
			noSummary.Store(key, true)
			continue
		}
		if msg != "" {
			return nil, &apiError{resp.StatusCode, "AI endpoint error: " + msg}
		}
		return nil, &apiError{resp.StatusCode, fmt.Sprintf("AI endpoint returned HTTP %d: %s", resp.StatusCode, truncate(string(answer), 300))}
	}
}

func summaryRefused(msg string) bool {
	msg = strings.ToLower(msg)
	return strings.Contains(msg, "summar")
}

// responsesResult puts the reply together from its items.
func responsesResult(reply *responsesReply, items []json.RawMessage) *ChatResponse {
	choice := Choice{FinishReason: "stop"}
	choice.Message.Role = "assistant"
	var text, thinking strings.Builder
	paragraph := func(b *strings.Builder, s string) {
		if b.Len() > 0 && s != "" {
			b.WriteString("\n\n")
		}
		b.WriteString(s)
	}
	own := []json.RawMessage{}
	keep := false
	for _, raw := range items {
		var item responsesOutput
		if json.Unmarshal(raw, &item) != nil {
			continue
		}
		switch item.Type {
		case "message":
			for _, p := range item.Content {
				text.WriteString(p.Text + p.Refusal)
			}
			keep = keep || item.Phase != ""
		case "reasoning":
			parts := item.Summary
			if len(parts) == 0 {
				parts = item.Content //models that show all of their thinking
			}
			for _, p := range parts {
				paragraph(&thinking, p.Text)
			}
			if item.Encrypted == "" {
				continue //nothing is stored, so this could not be found again
			}
			keep = true
		case "function_call":
			choice.Message.ToolCalls = append(choice.Message.ToolCalls, ToolCall{ID: item.CallID, Function: ToolFunction{Name: item.Name, Arguments: item.Arguments}})
			keep = true
		default:
			continue
		}
		own = append(own, raw)
	}
	choice.Message.Content = text.String()
	choice.Message.ReasoningContent = thinking.String()

	if reply.Status == "incomplete" {
		//a cut off tool call must not run
		choice.Message.ToolCalls = nil
		choice.FinishReason = "length"
		if reply.Incomplete != nil && reply.Incomplete.Reason == "content_filter" {
			choice.FinishReason = "content_filter"
		}
	} else {
		if choice.Message.ToolCalls = finishToolCalls(choice.Message.ToolCalls); len(choice.Message.ToolCalls) > 0 {
			choice.FinishReason = "tool_calls"
		}
		if keep {
			choice.Message.ProviderContent, _ = json.Marshal(own)
		}
	}
	return &ChatResponse{
		Model:   reply.Model,
		Choices: []Choice{choice},
		Usage:   Usage{PromptTokens: reply.Usage.InputTokens, CompletionTokens: reply.Usage.OutputTokens, TotalTokens: reply.Usage.TotalTokens},
	}
}

func responsesFailure(e *responsesError, fallback string) error {
	if e != nil && e.Message != "" {
		return errors.New("AI endpoint error: " + e.Message)
	}
	return errors.New("AI endpoint error: " + fallback)
}

// chatResponses performs a call of the Responses API.
func (c *Client) chatResponses(messages []Message, opt ChatOptions) (*ChatResponse, error) {
	resp, err := c.responsesSend(context.Background(), messages, opt, false)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	reply := &responsesReply{}
	if err := json.Unmarshal(body, reply); err != nil {
		return nil, fmt.Errorf("unexpected response (HTTP %d): %s", resp.StatusCode, truncate(string(body), 300))
	}
	if reply.Status == "failed" || (reply.Error != nil && reply.Error.Message != "") {
		return nil, responsesFailure(reply.Error, "the answer failed")
	}
	return responsesResult(reply, reply.Output), nil
}

// chatResponsesStream is chatResponses with cb called for each piece.
func (c *Client) chatResponsesStream(ctx context.Context, messages []Message, opt ChatOptions, cb StreamCallback) (*ChatResponse, error) {
	resp, err := c.responsesSend(ctx, messages, opt, true)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	emit := func(d StreamDelta) {
		if cb != nil {
			cb(d)
		}
	}
	var text, thinking strings.Builder
	think := func(s string) {
		thinking.WriteString(s)
		emit(StreamDelta{Reasoning: s})
	}
	items := map[int]json.RawMessage{} //finished items by their position
	calls := map[int]int{}             //position of a tool call -> its number
	var last *responsesReply

	reader := bufio.NewReader(resp.Body)
	for last == nil {
		line, readErr := reader.ReadString('\n')
		if data := strings.TrimRight(line, "\r\n"); strings.HasPrefix(data, "data:") {
			var ev responsesEvent
			if json.Unmarshal([]byte(data[len("data:"):]), &ev) == nil {
				switch ev.Type {
				case "response.output_text.delta", "response.refusal.delta":
					text.WriteString(ev.Delta)
					emit(StreamDelta{Content: ev.Delta})
				case "response.reasoning_summary_part.added":
					if thinking.Len() > 0 {
						think("\n\n")
					}
				case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
					think(ev.Delta)
				case "response.output_item.added":
					var item responsesOutput
					if json.Unmarshal(ev.Item, &item) == nil && item.Type == "function_call" {
						calls[ev.OutputIndex] = len(calls)
						emit(StreamDelta{Tool: &ToolDelta{Index: calls[ev.OutputIndex], Name: item.Name}})
					}
				case "response.function_call_arguments.delta":
					emit(StreamDelta{Tool: &ToolDelta{Index: calls[ev.OutputIndex], Arguments: ev.Delta}})
				case "response.output_item.done":
					items[ev.OutputIndex] = ev.Item
				case "response.completed", "response.incomplete":
					if ev.Response != nil {
						last = ev.Response
					}
				case "response.failed":
					if ev.Response != nil {
						return nil, responsesFailure(ev.Response.Error, "the answer failed")
					}
					return nil, responsesFailure(nil, "the answer failed")
				case "error":
					return nil, responsesFailure(ev.Error, ev.Message)
				}
			}
		}
		if readErr != nil {
			break
		}
	}

	if last == nil {
		if ctx.Err() == nil {
			return nil, errors.New("the AI server ended the connection before its answer was complete")
		}
		out := &ChatResponse{Model: opt.Model, Choices: []Choice{{FinishReason: FinishCancelled}}}
		out.Choices[0].Message.Role = "assistant"
		out.Choices[0].Message.Content = text.String()
		out.Choices[0].Message.ReasoningContent = thinking.String()
		return out, nil
	}
	finished := last.Output
	if len(items) > 0 {
		at := []int{}
		for i := range items {
			at = append(at, i)
		}
		sort.Ints(at)
		finished = nil
		for _, i := range at {
			finished = append(finished, items[i])
		}
	}
	return responsesResult(last, finished), nil
}

// notForChat are parts of the names of OpenAI models for other things.
var notForChat = []string{"embedding", "tts", "whisper", "image", "audio", "realtime", "transcribe", "moderation", "sora", "dall-e", "babbage", "davinci"}

// listModelsResponses lists the models that can chat, the newest first.
func (c *Client) listModelsResponses() ([]string, error) {
	var list struct {
		Data []struct {
			ID      string `json:"id"`
			Created int64  `json:"created"`
		} `json:"data"`
	}
	if err := c.getJSON(responsesURL(c.Endpoint, "/models"), &list); err != nil {
		return nil, err
	}
	sort.SliceStable(list.Data, func(a, b int) bool { return list.Data[a].Created > list.Data[b].Created })
	all, chat := []string{}, []string{}
	for _, m := range list.Data {
		if strings.TrimSpace(m.ID) == "" {
			continue
		}
		all = append(all, m.ID)
		other := false
		for _, part := range notForChat {
			other = other || strings.Contains(strings.ToLower(m.ID), part)
		}
		if !other {
			chat = append(chat, m.ID)
		}
	}
	if len(chat) == 0 {
		return all, nil
	}
	return chat, nil
}
