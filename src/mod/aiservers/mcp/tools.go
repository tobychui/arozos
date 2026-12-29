package mcp

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
)

const (
	maxTools           = 200
	maxToolPages       = 50
	maxToolName        = 128
	maxToolTitle       = 200
	maxToolDescription = 4000
	maxToolSchema      = 64 << 10
	maxHeaderParam     = 4096
)

// Tool is a tool a server offers.
type Tool struct {
	Name        string          `json:"name"`
	Title       string          `json:"title,omitempty"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Annotations json.RawMessage `json:"annotations,omitempty"` //hints of the server, not to be trusted
}

// ReadOnly reports whether the server says that the tool changes nothing. It
// is the word of the server, which nobody checked.
func (t *Tool) ReadOnly() bool {
	var hints struct {
		ReadOnlyHint bool `json:"readOnlyHint"`
	}
	return json.Unmarshal(t.Annotations, &hints) == nil && hints.ReadOnlyHint
}

// Content is one part of what a tool returned.
type Content struct {
	Type        string           `json:"type"` //"text", "image", "audio", "resource_link" or "resource"
	Text        string           `json:"text,omitempty"`
	Data        string           `json:"data,omitempty"` //base64
	MimeType    string           `json:"mimeType,omitempty"`
	URI         string           `json:"uri,omitempty"`
	Name        string           `json:"name,omitempty"`
	Description string           `json:"description,omitempty"`
	Resource    *ResourceContent `json:"resource,omitempty"`
}

// ResourceContent is a file or document inside a result.
type ResourceContent struct {
	URI      string `json:"uri,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Text     string `json:"text,omitempty"`
	Blob     string `json:"blob,omitempty"` //base64
}

// CallResult is what a tool returned.
type CallResult struct {
	Content    []Content       `json:"content"`
	Structured json.RawMessage `json:"structuredContent,omitempty"`
	IsError    bool            `json:"isError"`
}

// Text puts the result into words, for a model or a person: the texts one
// after another and a note in place of everything else.
func (r *CallResult) Text() string {
	var parts []string
	for _, part := range r.Content {
		switch part.Type {
		case "text":
			parts = append(parts, part.Text)
		case "resource_link":
			parts = append(parts, strings.TrimSpace("["+firstOf(part.Name, "link")+"] "+part.URI+"\n"+part.Description))
		case "resource":
			if part.Resource == nil {
				continue
			}
			if part.Resource.Text != "" {
				parts = append(parts, strings.TrimSpace(part.Resource.URI+"\n"+part.Resource.Text))
			} else {
				parts = append(parts, "[file "+strings.TrimSpace(part.Resource.URI+" "+part.Resource.MimeType)+"]")
			}
		default:
			parts = append(parts, "["+strings.TrimSpace(firstOf(part.Type, "unknown")+" "+part.MimeType)+"]")
		}
	}
	if len(parts) == 0 && len(r.Structured) > 0 {
		return string(r.Structured)
	}
	return strings.Join(parts, "\n\n")
}

func firstOf(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// ListTools returns the tools of the server, and how many were left out
// because they are not valid, too large or too many.
func (c *Client) ListTools(ctx context.Context) ([]Tool, int, error) {
	tools := []Tool{}
	params := map[string][]headerParam{}
	skipped := 0
	seen := map[string]bool{}
	cursor := ""
	for page := 0; page < maxToolPages; page++ {
		request := map[string]interface{}{}
		if cursor != "" {
			request["cursor"] = cursor
		}
		raw, err := c.request(ctx, "tools/list", request, nil)
		var rpc *RPCError
		if errors.As(err, &rpc) && rpc.Code == codeMethodNotFound {
			break //A server without tools
		}
		if err != nil {
			return nil, 0, err
		}
		var result struct {
			Tools      []json.RawMessage `json:"tools"`
			NextCursor string            `json:"nextCursor"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return nil, 0, &FormatError{Reason: "the list of tools cannot be read"}
		}
		modern := c.state().modern
		for _, rawTool := range result.Tools {
			tool, headers, ok := readTool(rawTool, modern)
			if !ok || seen[tool.Name] || len(tools) >= maxTools {
				skipped++
				continue
			}
			seen[tool.Name] = true
			tools = append(tools, tool)
			if len(headers) > 0 {
				params[tool.Name] = headers
			}
		}
		if result.NextCursor == "" || result.NextCursor == cursor || len(tools) >= maxTools {
			break
		}
		cursor = result.NextCursor
	}
	c.mu.Lock()
	c.headerParams = params
	c.mu.Unlock()
	return tools, skipped, nil
}

func readTool(raw json.RawMessage, modern bool) (Tool, []headerParam, bool) {
	var tool Tool
	if json.Unmarshal(raw, &tool) != nil {
		return tool, nil, false
	}
	if tool.Name == "" || len(tool.Name) > maxToolName || len(tool.InputSchema) > maxToolSchema {
		return tool, nil, false
	}
	if tool.Title == "" {
		var hints struct {
			Title string `json:"title"`
		}
		json.Unmarshal(tool.Annotations, &hints)
		tool.Title = hints.Title
	}
	tool.Title = clip(tool.Title, maxToolTitle)
	tool.Description = clip(strings.TrimSpace(tool.Description), maxToolDescription)
	if len(tool.Annotations) > 4096 || !isObject(tool.Annotations) {
		tool.Annotations = nil
	}

	var schema map[string]interface{}
	if len(tool.InputSchema) == 0 || json.Unmarshal(tool.InputSchema, &schema) != nil || schema == nil {
		tool.InputSchema = json.RawMessage(`{"type":"object","properties":{}}`)
		return tool, nil, true
	}
	if !modern {
		return tool, nil, true
	}
	headers, ok := findHeaderParams(schema)
	return tool, headers, ok
}

func isObject(raw json.RawMessage) bool {
	raw = bytes.TrimSpace(raw)
	return len(raw) > 0 && raw[0] == '{'
}

// CallTool runs a tool. args is a JSON object, or empty for none. A tool that
// fails reports it in the result (IsError); an error is a call that did not
// come through.
func (c *Client) CallTool(ctx context.Context, name string, args json.RawMessage, onProgress ProgressFunc) (*CallResult, error) {
	if len(bytes.TrimSpace(args)) == 0 || string(bytes.TrimSpace(args)) == "null" {
		args = json.RawMessage(`{}`)
	}
	if !isObject(args) || !json.Valid(args) {
		return nil, inputError("The arguments of a tool have to be an object")
	}
	raw, err := c.request(ctx, "tools/call", map[string]interface{}{"name": name, "arguments": args}, onProgress)
	if err != nil {
		return nil, err
	}
	var result CallResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, &FormatError{Reason: "the result of the tool cannot be read"}
	}
	if result.Content == nil {
		result.Content = []Content{}
	}
	if string(result.Structured) == "null" {
		result.Structured = nil
	}
	return &result, nil
}

// headerParam is an argument that is repeated in a header, so that proxies in
// front of the server can route by it (x-mcp-header in the schema).
type headerParam struct {
	header string
	path   []string
	kind   string
}

// findHeaderParams collects the x-mcp-header marks of a schema. A tool with a
// mark that breaks the rules of the protocol must not be used (ok false).
func findHeaderParams(schema map[string]interface{}) (found []headerParam, ok bool) {
	names := map[string]bool{}
	ok = true
	var walk func(node interface{}, path []string, reachable bool)
	walk = func(node interface{}, path []string, reachable bool) {
		if list, isList := node.([]interface{}); isList {
			for _, item := range list {
				walk(item, nil, false)
			}
			return
		}
		object, isMap := node.(map[string]interface{})
		if !isMap {
			return
		}
		if mark, marked := object["x-mcp-header"]; marked {
			name, _ := mark.(string)
			kind, _ := object["type"].(string)
			key := http.CanonicalHeaderKey(name)
			if !reachable || len(path) == 0 || !validHeaderName(name) || names[key] ||
				(kind != "string" && kind != "integer" && kind != "boolean") {
				ok = false
				return
			}
			names[key] = true
			found = append(found, headerParam{header: "Mcp-Param-" + name, path: path, kind: kind})
		}
		for key, value := range object {
			switch key {
			case "properties", "patternProperties", "$defs", "definitions", "dependentSchemas":
				children, _ := value.(map[string]interface{})
				for child, sub := range children {
					next := append(append([]string{}, path...), child)
					walk(sub, next, reachable && key == "properties")
				}
			case "default", "const", "enum", "examples", "x-mcp-header":
				//Values, not schemas
			default:
				walk(value, nil, false)
			}
		}
	}
	walk(schema, nil, true)
	return found, ok
}

// paramHeaders builds the headers that repeat arguments of a call.
func (c *Client) paramHeaders(tool string, args json.RawMessage) map[string]string {
	c.mu.RLock()
	params := c.headerParams[tool]
	c.mu.RUnlock()
	if len(params) == 0 {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(args))
	decoder.UseNumber()
	var root interface{}
	if decoder.Decode(&root) != nil {
		return nil
	}
	out := map[string]string{}
	for _, param := range params {
		value := root
		for _, key := range param.path {
			object, _ := value.(map[string]interface{})
			value = object[key]
		}
		if text, ok := headerText(value, param.kind); ok && len(text) <= maxHeaderParam {
			out[param.header] = encodeHeaderValue(text)
		}
	}
	return out
}

func headerText(value interface{}, kind string) (string, bool) {
	switch v := value.(type) {
	case string:
		return v, kind == "string"
	case bool:
		return strconv.FormatBool(v), kind == "boolean"
	case json.Number:
		if kind != "integer" {
			return "", false
		}
		if n, err := v.Int64(); err == nil {
			return strconv.FormatInt(n, 10), true
		}
		if f, err := v.Float64(); err == nil && f == math.Trunc(f) && math.Abs(f) < 1<<53 {
			return strconv.FormatFloat(f, 'f', 0, 64), true
		}
	}
	return "", false
}

// encodeHeaderValue writes a value the way the protocol asks for: as it is,
// or as =?base64?...?= when a header cannot hold it.
func encodeHeaderValue(value string) string {
	if validHeaderValue(value) && strings.TrimSpace(value) == value &&
		!(strings.HasPrefix(value, "=?base64?") && strings.HasSuffix(value, "?=")) {
		return value
	}
	return "=?base64?" + base64.StdEncoding.EncodeToString([]byte(value)) + "?="
}

// validHeaderName checks for an HTTP token.
func validHeaderName(name string) bool {
	if name == "" || len(name) > 100 {
		return false
	}
	for i := 0; i < len(name); i++ {
		b := name[i]
		if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", b) >= 0) {
			return false
		}
	}
	return true
}
