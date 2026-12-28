package mcp

/*
	http.go

	The endpoints behind System Settings > AI Integration > MCP Servers. Who
	may do what is decided by the Manager; the router only makes sure somebody
	is signed in.
*/

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"

	"imuslab.com/arozos/mod/info/logger"
)

const maxRequestBody = 256 << 10

// UserFunc returns the name of the user who sent a request.
type UserFunc func(w http.ResponseWriter, r *http.Request) (string, error)

type toolSummary struct {
	Name        string `json:"name"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
}

// HandleList answers with the servers of the user and what they may do.
func (m *Manager) HandleList(user UserFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		username, err := user(w, r)
		if err != nil {
			reply(w, nil, &Error{Code: CodeDenied, Message: "User not logged in"})
			return
		}
		servers, err := m.List(username)
		reply(w, map[string]interface{}{"servers": servers, "admin": m.isAdmin(username)}, err)
	}
}

// HandleSave adds or changes a server (a ServerInput).
func (m *Manager) HandleSave(user UserFunc) http.HandlerFunc {
	return handlePost(user, func(ctx context.Context, username string, input ServerInput) (interface{}, error) {
		server, err := m.Save(username, input)
		if err == nil && server.Scope == ScopeGlobal {
			logger.PrintAndLog("MCP", username+" saved the global server \""+server.Name+"\"", nil)
		}
		return server, err
	})
}

// HandleRemove removes a server ({"id"}).
func (m *Manager) HandleRemove(user UserFunc) http.HandlerFunc {
	return handlePost(user, func(ctx context.Context, username string, input ServerInput) (interface{}, error) {
		if err := m.Remove(username, input.ID); err != nil {
			return nil, err
		}
		logger.PrintAndLog("MCP", username+" removed the server \""+clip(input.ID, 40)+"\"", nil)
		return true, nil
	})
}

// HandleTest signs on to a server and lists its tools: a saved one ({"id"})
// or one that is being entered (a ServerInput).
func (m *Manager) HandleTest(user UserFunc) http.HandlerFunc {
	return handlePost(user, func(ctx context.Context, username string, input ServerInput) (interface{}, error) {
		result, err := m.Test(ctx, username, input)
		if err != nil {
			return nil, err
		}
		tools := []toolSummary{}
		for _, tool := range result.Tools {
			tools = append(tools, toolSummary{Name: tool.Name, Title: tool.Title, Description: clip(tool.Description, 400)})
		}
		return map[string]interface{}{
			"server": result.Server, "protocol": result.Protocol, "tools": tools, "skipped": result.Skipped, "ms": result.Milliseconds,
		}, nil
	})
}

// HandleEnable switches a server on or off for the user ({"id", "enabled"}).
func (m *Manager) HandleEnable(user UserFunc) http.HandlerFunc {
	return handlePost(user, func(ctx context.Context, username string, input struct {
		ID      string `json:"id"`
		Enabled bool   `json:"enabled"`
	}) (interface{}, error) {
		return true, m.SetEnabled(username, input.ID, input.Enabled)
	})
}

// handlePost reads the JSON body of a request. The content type is required:
// a form on another website cannot send it.
func handlePost[T any](user UserFunc, do func(ctx context.Context, username string, input T) (interface{}, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if r.Method != http.MethodPost || kind != "application/json" {
			reply(w, nil, inputError("Send the settings as JSON"))
			return
		}
		username, err := user(w, r)
		if err != nil {
			reply(w, nil, &Error{Code: CodeDenied, Message: "User not logged in"})
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBody+1))
		var input T
		if err != nil || len(body) > maxRequestBody || json.Unmarshal(body, &input) != nil {
			reply(w, nil, inputError("The settings cannot be read"))
			return
		}
		result, err := do(r.Context(), username, input)
		reply(w, result, err)
	}
}

func reply(w http.ResponseWriter, result interface{}, err error) {
	if err != nil {
		failure := describe(err)
		result = map[string]string{"error": failure.Message, "code": failure.Code}
	}
	body, err := json.Marshal(result)
	if err != nil {
		body = []byte(`{"error":"The answer cannot be written","code":"internal"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(body)
}
