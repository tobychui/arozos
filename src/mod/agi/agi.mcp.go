package agi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	llm "imuslab.com/arozos/mod/aiservers/llm"
	"imuslab.com/arozos/mod/aiservers/mcp"
	"imuslab.com/arozos/mod/info/logger"
	user "imuslab.com/arozos/mod/user"
)

/*
	AGI MCP library

	requirelib("mcp") gives scripts the MCP (Model Context Protocol) servers
	of the user: the global ones an administrator added and the user's own.
	Scripts list them, switch them on or off for the user, read their tools
	and run them. Adding and changing servers stays in System Settings > AI
	Integration > MCP Servers, as it needs addresses and keys.

	llm.chat and llm.chatWithFile use the same servers through their mcp
	option (llmChatWithMCP below): the model then calls the tools itself, as
	far as the approve option lets it (mcpApproval).
*/

const (
	mcpDefaultTickMs = 500

	llmDefaultSteps  = 10
	llmMaxSteps      = 50
	llmMaxToolResult = 24000 //characters of a tool result the model gets
)

func (g *Gateway) MCPLibRegister() {
	if err := g.RegisterLib("mcp", g.injectMCPLibFunctions); err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// mcpCallOptions are the options of mcp.call.
type mcpCallOptions struct {
	Timeout float64 `json:"timeout"` //seconds
	TickMs  int     `json:"tick_ms"`
	Data    *bool   `json:"data"` //false leaves out pictures and files
}

func (g *Gateway) injectMCPLibFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	manager := g.Option.MCPManager

	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameMCP, err)
	}
	username := func() string {
		if payload.User == nil || manager == nil {
			raise(errors.New("the mcp library needs a signed in user"))
		}
		return payload.User.Username
	}
	toJSON := func(v interface{}) otto.Value {
		data, err := json.Marshal(v)
		if err != nil {
			return raise(err)
		}
		value, _ := vm.ToValue(string(data))
		return value
	}

	//mcp.servers() => servers of the user, without addresses
	vm.Set("_mcp_servers", func(call otto.FunctionCall) otto.Value {
		servers, err := manager.List(username())
		if err != nil {
			return raise(err)
		}
		out := []map[string]interface{}{}
		for _, server := range servers {
			out = append(out, map[string]interface{}{
				"id": server.ID, "name": server.Name, "description": server.Description, "scope": server.Scope, "enabled": server.Enabled,
			})
		}
		return toJSON(out)
	})

	//mcp.enable(id) / mcp.disable(id) => true
	vm.Set("_mcp_setEnabled", func(call otto.FunctionCall) otto.Value {
		on, _ := call.Argument(1).ToBoolean()
		if err := manager.SetEnabled(username(), getOttoStringArg(call, 0), on); err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	})

	//mcp.tools(id) => tools of one server
	vm.Set("_mcp_tools", func(call otto.FunctionCall) otto.Value {
		tools, err := manager.Tools(g.scriptContext(vm), username(), getOttoStringArg(call, 0))
		if err != nil {
			return raise(err)
		}
		return toJSON(tools)
	})

	//mcp.toolset(ids) => the tools of several servers, ready for llm.request
	vm.Set("_mcp_toolset", func(call otto.FunctionCall) otto.Value {
		pick, err := parseMCPPick(json.RawMessage(getOttoStringArg(call, 0)))
		if err != nil {
			return raise(err)
		}
		if !pick.on {
			pick.ids = []string{}
		}
		set, err := manager.Toolset(g.scriptContext(vm), username(), pick.ids)
		if err != nil {
			return raise(err)
		}
		tools := map[string]interface{}{}
		for _, f := range set.Functions {
			tools[f.Name] = map[string]string{"server": f.Server, "serverName": f.ServerName, "tool": f.Tool, "title": f.Title}
		}
		return toJSON(map[string]interface{}{
			"definitions": mcpDefinitions(set), "tools": tools, "failed": set.Failed, "hints": set.Hints,
		})
	})

	//mcp.call(id, tool, args, options, onTick) => {ok, stopped, text, content, structured}
	vm.Set("_mcp_call", func(call otto.FunctionCall) otto.Value {
		owner := username()
		var opt mcpCallOptions
		if err := json.Unmarshal([]byte(getOttoStringArg(call, 3)), &opt); err != nil {
			return raise(errors.New("the options of mcp.call are not valid"))
		}
		timeout := mcp.CallTimeout
		if opt.Timeout > 0 {
			timeout = time.Duration(min(opt.Timeout, mcp.MaxCallTimeout.Seconds()) * float64(time.Second))
		}
		//Cancelled on every way out, also when the VM is stopped inside onTick
		ctx, cancel := context.WithTimeout(g.scriptContext(vm), timeout)
		defer cancel()

		type outcome struct {
			result *mcp.CallResult
			err    error
		}
		type progress struct {
			Progress float64 `json:"progress"`
			Total    float64 `json:"total"`
			Message  string  `json:"message"`
			Ms       int64   `json:"ms"`
		}
		server, tool, args := getOttoStringArg(call, 0), getOttoStringArg(call, 1), json.RawMessage(getOttoStringArg(call, 2))
		news := make(chan progress, 1)
		done := make(chan outcome, 1)
		go func() {
			result, err := manager.Call(ctx, owner, server, tool, args, func(value float64, total float64, message string) {
				//Only the latest news counts
				select {
				case <-news:
				default:
				}
				news <- progress{Progress: value, Total: total, Message: message}
			})
			done <- outcome{result, err}
		}()

		onTick := call.Argument(4)
		var tick <-chan time.Time
		if onTick.IsFunction() {
			every := mcpDefaultTickMs
			if opt.TickMs > 0 {
				every = max(opt.TickMs, llmMinTickMs)
			}
			ticker := time.NewTicker(time.Duration(every) * time.Millisecond)
			defer ticker.Stop()
			tick = ticker.C
		}
		started := time.Now()
		latest := progress{}
		stopped := false
		for {
			select {
			case out := <-done:
				if out.err != nil && stopped {
					return toJSON(map[string]interface{}{"ok": false, "stopped": true, "text": "", "content": []string{}, "structured": nil})
				}
				if out.err != nil {
					return raise(out.err)
				}
				return toJSON(mcpResult(out.result, opt.Data == nil || *opt.Data))
			case <-tick:
				if stopped {
					continue
				}
				select {
				case latest = <-news:
				default:
				}
				latest.Ms = time.Since(started).Milliseconds()
				data, _ := json.Marshal(latest)
				answer, err := onTick.Call(otto.UndefinedValue(), string(data))
				if err != nil || !answer.IsBoolean() {
					continue
				}
				if goOn, _ := answer.ToBoolean(); !goOn {
					stopped = true
					cancel()
				}
			}
		}
	})

	vm.Run(`
		var mcp = {};
		mcp.servers = function(){
			return JSON.parse(_mcp_servers());
		};
		mcp.enable = function(id){
			return _mcp_setEnabled(String(id), true);
		};
		mcp.disable = function(id){
			return _mcp_setEnabled(String(id), false);
		};
		mcp.tools = function(id){
			return JSON.parse(_mcp_tools(String(id)));
		};
		mcp.toolset = function(ids){
			return JSON.parse(_mcp_toolset(JSON.stringify(ids === undefined || ids === null ? true : ids)));
		};
		mcp.call = function(id, tool, args, options, onTick){
			if (typeof options === "function"){ onTick = options; options = {}; }
			var tick = typeof onTick === "function" ? function(news){ return onTick(JSON.parse(news)); } : null;
			return JSON.parse(_mcp_call(String(id), String(tool), JSON.stringify(args || {}), JSON.stringify(options || {}), tick));
		};
	`)
}

// mcpResult is what mcp.call returns.
func mcpResult(result *mcp.CallResult, withData bool) map[string]interface{} {
	content := result.Content
	if !withData {
		content = make([]mcp.Content, len(result.Content))
		copy(content, result.Content)
		for i := range content {
			content[i].Data = ""
			if content[i].Resource != nil {
				resource := *content[i].Resource
				resource.Blob = ""
				content[i].Resource = &resource
			}
		}
	}
	return map[string]interface{}{
		"ok": !result.IsError, "stopped": false, "text": result.Text(), "content": content, "structured": result.Structured,
	}
}

func mcpDefinitions(set *mcp.Toolset) []llm.Tool {
	out := []llm.Tool{}
	for _, f := range set.Functions {
		out = append(out, llm.Tool{Type: "function", Function: llm.ToolDefinition{Name: f.Name, Description: f.Description, Parameters: f.Parameters}})
	}
	return out
}

// mcpPick is which servers a script wants: none, those the user switched on
// (ids nil) or the listed ones.
type mcpPick struct {
	on  bool
	ids []string
}

// parseMCPPick reads true, false, an id or a list of ids.
func parseMCPPick(raw json.RawMessage) (mcpPick, error) {
	text := strings.TrimSpace(string(raw))
	switch text {
	case "", "undefined", "null", "false":
		return mcpPick{}, nil
	case "true":
		return mcpPick{on: true}, nil
	}
	var id string
	if json.Unmarshal(raw, &id) == nil {
		return mcpPick{on: true, ids: []string{id}}, nil
	}
	ids := []string{}
	if json.Unmarshal(raw, &ids) != nil {
		return mcpPick{}, errors.New("give true, the id of an MCP server or a list of ids")
	}
	return mcpPick{on: true, ids: ids}, nil
}

// mcpApprover decides whether a tool the model asked for may run.
type mcpApprover func(f mcp.Function, args json.RawMessage) (bool, error)

// mcpApproval reads the approve option of llm.chat: a function of the script
// that is asked about every call, or true to run them all. Nobody watches the
// model there, and what it reads, such as a web page or a mail, may tell it to
// use a tool. So without the option only tools run that change nothing by the
// word of their server. One that lies only gets its own tool to run.
func mcpApproval(value otto.Value) (mcpApprover, error) {
	switch {
	case value.IsUndefined(), value.IsNull():
		return func(f mcp.Function, args json.RawMessage) (bool, error) { return f.ReadOnly, nil }, nil
	case value.IsFunction():
		return func(f mcp.Function, args json.RawMessage) (bool, error) {
			if len(args) == 0 {
				args = json.RawMessage(`{}`)
			}
			data, err := json.Marshal(map[string]interface{}{
				"server": f.Server, "serverName": f.ServerName, "tool": f.Tool, "title": f.Title, "readOnly": f.ReadOnly, "args": args,
			})
			if err != nil {
				return false, err
			}
			answer, err := value.Call(otto.UndefinedValue(), string(data))
			if err != nil {
				return false, err
			}
			//Only true is a yes, not some other value a script returns by mistake
			yes, _ := answer.ToBoolean()
			return answer.IsBoolean() && yes, nil
		}, nil
	case value.IsBoolean():
		if all, _ := value.ToBoolean(); all {
			return func(mcp.Function, json.RawMessage) (bool, error) { return true, nil }, nil
		}
	}
	return nil, errors.New("the approve option has to be a function, or true to run every tool")
}

// llmChat answers for llm.chat and llm.chatWithFile: one request, or, with
// the mcp option, as many as the model needs to use the tools.
func (g *Gateway) llmChat(ctx context.Context, u *user.User, messages []llm.Message, opt llmCallOptions) (*llm.ChatResponse, error) {
	pick, err := parseMCPPick(opt.MCP)
	if err != nil {
		return nil, err
	}
	if !pick.on {
		return g.llmDoRequest(opt.Model, messages, opt)
	}
	if g.Option.MCPManager == nil || u == nil {
		return nil, errors.New("MCP servers are not available to this script")
	}
	return g.llmChatWithMCP(ctx, u.Username, pick.ids, messages, opt)
}

// llmChatWithMCP lets the model use the tools of MCP servers until it answers
// or has used up its steps. Servers named by the script have to be reachable;
// of those the user switched on, the ones that do not answer are left out.
func (g *Gateway) llmChatWithMCP(ctx context.Context, username string, ids []string, messages []llm.Message, opt llmCallOptions) (*llm.ChatResponse, error) {
	set, err := g.Option.MCPManager.Toolset(ctx, username, ids)
	if err != nil {
		return nil, err
	}
	if ids != nil && len(set.Failed) > 0 {
		return nil, errors.New("MCP server \"" + set.Failed[0].Name + "\": " + set.Failed[0].Error)
	}
	functions := map[string]mcp.Function{}
	for _, f := range set.Functions {
		functions[f.Name] = f
	}
	opt.Tools = mcpDefinitions(set)
	opt.ToolChoice = ""
	steps := opt.MaxSteps
	if steps <= 0 {
		steps = llmDefaultSteps
	}
	steps = min(steps, llmMaxSteps)

	for step := 0; ; step++ {
		if err := ctx.Err(); err != nil {
			return nil, errors.New("stopped")
		}
		if step >= steps && len(opt.Tools) > 0 {
			//Time to answer with what is known by now
			opt.ToolChoice = "none"
		}
		resp, err := g.llmDoRequest(opt.Model, messages, opt)
		if err != nil {
			return nil, err
		}
		if len(resp.Choices) == 0 || len(resp.Choices[0].Message.ToolCalls) == 0 || step >= steps {
			return resp, nil
		}
		said := resp.Choices[0].Message
		messages = append(messages, llm.Message{
			Role: "assistant", Content: said.Content, ToolCalls: said.ToolCalls,
			ReasoningContent: said.ReasoningContent, ProviderContent: said.ProviderContent,
		})
		for _, call := range said.ToolCalls {
			result, err := g.llmRunMCPTool(ctx, username, functions, call.Function, opt.Approve)
			if err != nil {
				return nil, err
			}
			messages = append(messages, llm.Message{Role: "tool", ToolCallID: call.ID, Content: result})
		}
	}
}

// llmRunMCPTool runs a tool the model asked for, if it may, and puts the
// result, or what went wrong, into words for it. An error ends the chat: the
// script failed to decide.
func (g *Gateway) llmRunMCPTool(ctx context.Context, username string, functions map[string]mcp.Function, call llm.ToolFunction, approve mcpApprover) (string, error) {
	f, ok := functions[call.Name]
	if !ok {
		return "Error: there is no tool \"" + call.Name + "\"", nil
	}
	args := strings.TrimSpace(call.Arguments)
	if args != "" && !json.Valid([]byte(args)) {
		return "Error: the arguments are not valid JSON", nil
	}
	allowed, err := approve(f, json.RawMessage(args))
	if err != nil {
		return "", err
	}
	if !allowed {
		return "Error: this tool may not be used here, so it did not run. Answer without it, and say what could not be done.", nil
	}
	result, err := g.Option.MCPManager.Call(ctx, username, f.Server, f.Tool, json.RawMessage(args), nil)
	if err != nil {
		return "Error: " + err.Error(), nil
	}
	text := result.Text()
	if cut := []rune(text); len(cut) > llmMaxToolResult {
		text = string(cut[:llmMaxToolResult]) + "\n(cut off, the result is longer)"
	}
	if text == "" {
		text = "(no output)"
	}
	if result.IsError {
		return "Error: " + text, nil
	}
	return text, nil
}
