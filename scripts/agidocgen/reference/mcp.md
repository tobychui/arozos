---
title: mcp
section: mcp
order: 185
---

The MCP (Model Context Protocol) servers of the user, whose tools an AI model
or a script can call. There are two kinds: global servers, which an
administrator adds for everybody, and private ones, which a user adds for
themselves. Both are set up in **System Settings > AI Integration > MCP
Servers**, as that needs addresses and keys; a script never sees either.

Every call acts as the user running the script. A failure throws `MCPError`;
scripts without a user, such as `init.agi`, cannot use the library.

To let a model use the tools with one call, use the `mcp` option of
[`llm.chat`](llm.html). The functions here are for scripts that show or pick
the servers, or run the conversation with the model themselves.

## `mcp.servers()` → array

The servers the user can use: `id`, `name`, `description`, `scope` (`"global"`
or `"private"`) and `enabled`, which is what the user switched on. A script
may still use a server that is switched off when the user picks it there.

```javascript
requirelib("mcp");
var on = mcp.servers().filter(function (s) { return s.enabled; });
sendJSONResp(on);
```

## `mcp.enable(id)` / `mcp.disable(id)` → `true`

Switches a server on or off for the user, as the switch in System Settings
does. It changes nothing for other users.

## `mcp.tools(id)` → array

The tools of one server: `name`, `title`, `description`, `inputSchema` (JSON
Schema of the arguments) and `annotations`. All of it is written by the
server, so do not take a hint like `readOnlyHint` for a promise.

## `mcp.call(id, tool, args, options, onTick)` → object

Runs a tool and waits for the result:

| Field | Type | Description |
|-------|------|-------------|
| `ok` | boolean | `false` when the tool reports an error, which is then in `text` |
| `text` | string | The result in words: its texts, and a note for each picture or file |
| `content` | object[] | The parts as the server sent them: `{type: "text", text}`, `{type: "image", mimeType, data}` (base64) and others |
| `structured` | any | The result as data, when the tool gives one, else `null` |
| `stopped` | boolean | `true` when `onTick` ended the call |

Options: `timeout` in seconds (default 120, at most 3600), `data: false` to
leave out the pictures and files, and `tick_ms`, how often `onTick` runs
(default 500). `onTick({progress, total, message, ms})` gets the progress the
server reports and the time that passed; it ends the call by returning `false`.

```javascript
requirelib("mcp");
var r = mcp.call("docs", "search", { query: "backup" }, { timeout: 60 });
sendResp(r.ok ? r.text : "It did not work: " + r.text);
```

## `mcp.toolset(ids)` → object

The tools of several servers in one list, ready for `llm.request`. `ids` is an
id or a list of them; without it, the servers the user switched on.

| Field | Type | Description |
|-------|------|-------------|
| `definitions` | object[] | The tools for the `tools` option of `llm.request`. The names are unique, `<server id>__<tool>` |
| `tools` | object | What is behind each of these names: `{server, serverName, tool, title}` |
| `failed` | object[] | Servers that did not answer: `{server, name, code, error}`. They do not keep the others from being used |
| `hints` | object[] | What servers say about how to use them: `{server, name, instructions}` |

```javascript
requirelib("llm");
requirelib("mcp");
var set = mcp.toolset();
var messages = [{ role: "user", content: "What is new in the docs?" }];
for (var step = 0; step < 10; step++) {
    var reply = llm.request(messages, { tools: set.definitions }).choices[0].message;
    if (!reply.tool_calls) break;
    messages.push(reply);
    reply.tool_calls.forEach(function (call) {
        var it = set.tools[call.function.name];
        var r = mcp.call(it.server, it.tool, JSON.parse(call.function.arguments || "{}"));
        messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
    });
}
sendResp(reply.content);
```
