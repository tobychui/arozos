---
title: llm
section: llm
order: 180
---

The `llm` library connects to the AI server (Ollama or another
OpenAI-compatible one, LM Studio, OpenAI or Anthropic) configured by an admin in **System Settings > AI Integration > AI Model**
(the settings tab and its `/system/aimodel/...` routes kept their original
"AI Model" name; only the requirelib identifier changed from `aimodel` to
`llm`). Per-model pricing and an optional token/cost quota are also defined
there. The wire-protocol logic (request building and
response parsing) lives in the standalone `mod/aiservers/llm` Go package.

## `llm.chat(prompt, options)` → string
Sends a single-turn text prompt and returns the assistant's reply.
`options` is an optional object (see Options below).

```javascript
requirelib("llm");
var reply = llm.chat("What is the capital of France?");
sendResp(reply);
```

With a system prompt and model override:

```javascript
requirelib("llm");
var reply = llm.chat("Summarise this in one sentence.", {
    system: "You are a concise summariser.",
    model:  "gpt-4o-mini"
});
sendResp(reply);
```

With the tools of MCP servers (see the [`mcp`](mcp.html) library). The model calls them on
its own until it can answer; a server named by its id has to be reachable:

```javascript
requirelib("llm");
var reply = llm.chat("Which of my tickets are open?", { mcp: true });
sendResp(reply);
```

Nobody watches the model while it works, and a text it reads may talk it into
using a tool. So only tools run that their server marks as read only
(`readOnlyHint`); the model is told that it may not use the others. Give
`approve` to decide yourself: a function that is called before every tool and
returns `true` to let it run, or `true` for all tools without a question. It
gets `{server, serverName, tool, title, readOnly, args}`; an error it throws
ends the chat.

```javascript
requirelib("llm");
var reply = llm.chat("Close the tickets that are done.", {
    mcp: "tickets",
    approve: function (call) { return call.readOnly || call.tool === "close_ticket"; }
});
sendResp(reply);
```

## `llm.chatWithFile(prompt, files, options)` → string
Like `llm.chat()` but attaches one or more virtual-path files to the message.
Images are sent as base64 vision parts; text files are inlined as labelled text.
`files` may be a single vpath string or an array.

```javascript
requirelib("llm");
var reply = llm.chatWithFile(
    "Describe what you see in this image.",
    "user:/Photos/holiday.jpg"
);
sendResp(reply);
```

## `llm.request(messages, options)` → object
Low-level call. Accepts the full OpenAI-style messages array and returns the
raw response object (including `usage` and `choices`).

```javascript
requirelib("llm");
var resp = llm.request([
    { role: "system",    content: "You are helpful." },
    { role: "user",      content: "Hi!" },
    { role: "assistant", content: "Hello! How can I help?" },
    { role: "user",      content: "Tell me a joke." }
]);
sendResp(resp.choices[0].message.content);
```

When the model exposes its chain-of-thought, `choices[0].message.reasoning_content`
carries that "thinking" text separately from the answer (`content`). It is
populated from DeepSeek's `reasoning_content`, OpenRouter's `reasoning`,
Anthropic `thinking` content blocks or OpenAI's reasoning summaries, and is an
empty string for models that do not return reasoning.

## `llm.streamRequest(messages, options, onDelta)` → object
Like `llm.request()` but streams the completion: `onDelta` is called for every
incremental chunk as the model produces it, and the fully assembled response
(same shape as `llm.request`, including `usage`) is returned when the stream
ends. Each delta is `{ content, reasoning }` — `content` is new answer text and
`reasoning` is new chain-of-thought text; either may be empty for a given chunk.

The callback runs on the script's own goroutine, so it is safe to relay chunks
straight to a browser over `websocket.send()`:

```javascript
requirelib("llm");
requirelib("websocket");
websocket.upgrade(300);

var resp = llm.streamRequest([{ role: "user", content: "Explain gravity" }], {}, function(d){
    if (d.reasoning != "") websocket.send(JSON.stringify({ type: "reasoning", content: d.reasoning }));
    if (d.content   != "") websocket.send(JSON.stringify({ type: "delta",     content: d.content }));
});
websocket.send(JSON.stringify({ type: "done", usage: resp.usage }));
```

Token usage is recorded against the metrics/quota board exactly as for a
non-streaming call.

Return `false` from the callback to stop the generation. The call then returns
what had arrived, with `finish_reason` `"cancelled"`. While the model writes a
tool call the delta also has `tool: { index, name, arguments }`, the next piece
of it.

## Tool calls and thinking levels

With the `tools` option the model may answer with `tool_calls` instead of (or
along with) text. Run them, add the reply and one `tool` message per call to the
conversation, and ask again:

```javascript
requirelib("llm");
var tools = [{ type: "function", function: {
    name: "add", description: "Add two numbers",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }
}}];
var messages = [{ role: "user", content: "What is 17 + 25? Use the tool." }];
var reply = llm.request(messages, { tools: tools, reasoning_effort: "low" }).choices[0].message;
while (reply.tool_calls) {
    messages.push(reply);
    for (var i = 0; i < reply.tool_calls.length; i++) {
        var call = reply.tool_calls[i];
        var args = JSON.parse(call.function.arguments);   // written by the model: may be invalid
        messages.push({ role: "tool", tool_call_id: call.id, content: String(args.a + args.b) });
    }
    reply = llm.request(messages, { tools: tools }).choices[0].message;
}
sendResp(reply.content);
```

Push the reply as it came: with Anthropic or OpenAI's Responses API its
`provider_content` holds the signed or encrypted thinking, which they want back
unchanged. Delete the field when you edit the conversation before it.

A thinking level the endpoint refuses is lowered or left out instead of failing;
`reasoning_ignored: true` in the response says that it was left out.

## `llm.usage()` → object
Returns accumulated token / cost metrics across all models.

```javascript
requirelib("llm");
var u = llm.usage();
sendJSONResp(u);
// { totalTokens, totalCost, totalRequests, perModel: { ... }, currency, ... }
```

## `llm.models()` → object
Returns the configured default model name and a list of models that have
pricing entries defined in System Settings.

```javascript
requirelib("llm");
var m = llm.models();
sendJSONResp(m);
// { default: "gpt-4o", models: ["gpt-4o", "gpt-4o-mini", ...] }
```

## `llm.listModels()` → object
Queries the live endpoint for available models (does not consume tokens).

```javascript
requirelib("llm");
var m = llm.listModels();
sendJSONResp(m.models);
```

## `llm.contextSize(model)` → object
Asks the AI server how many tokens a model can take in (does not consume
tokens). Without a model it is about the default one.

```javascript
requirelib("llm");
var size = llm.contextSize("claude-opus-5-6");
sendJSONResp(size);
// { tokens: 1000000, inUse: true }
```

- `tokens` is `0` when the server does not say: OpenAI does not, while
  Anthropic, LM Studio, Ollama, OpenRouter, vLLM, llama.cpp, Groq and Mistral do.
- `inUse` is `false` when this is only the size the model was made for. A server
  that runs models itself often loads them with less, which it can tell once the
  model is loaded, so ask again after the first answer.
- `error` holds the reason when the server could not be asked.

## `llm.fileParts(files)` → object[]
Converts virtual-path file(s) into OpenAI-style content parts that can be
embedded in a `messages` array for `llm.request()`.
Images become `image_url` data-URI parts; text files become `text` parts.

```javascript
requirelib("llm");
var parts = llm.fileParts(["user:/report.txt"]);
var resp  = llm.request([
    { role: "user", content: parts }
]);
sendResp(resp.choices[0].message.content);
```

## Options object

All functions that accept `options` support the following fields (all optional):

| Field | Type | Description |
|-------|------|-------------|
| `model` | string | Override the configured default model |
| `system` | string | System prompt (prepended as a `system` role message) |
| `endpoint` | string | Override the global endpoint URL |
| `apikey` | string | Override the global API key |
| `apiFormat` | string | Kind of server, see below. Left out, the configured one is used |
| `temperature` | number | Sampling temperature |
| `max_tokens` | number | Maximum tokens to generate |
| `tools` | object[] | Tools the model may call, in the OpenAI format `{type: "function", function: {name, description, parameters}}`, for every kind of server |
| `tool_choice` | string | `"auto"` (default), `"none"` or `"required"` |
| `reasoning_effort` | string | How much a thinking model thinks: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`; the model's default when left out |
| `tick_ms` | number | `llm.streamRequest` only: also call `onDelta` with an empty delta this often (50 ms or more), so a script can stop a model that has not answered yet |
| `mcp` | boolean, string or string[] | `llm.chat` and `llm.chatWithFile` only: MCP servers whose tools the model may use while it answers. `true` for those the user switched on, or ids from `mcp.servers()` |
| `max_steps` | number | With `mcp`: how often the model may use tools before it has to answer (default 10, at most 50) |
| `approve` | function or `true` | With `mcp`: which tools may run, see `llm.chat`. Left out, only those their server marks as read only |

Kinds of servers (`apiFormat`):

| Value | Server |
|-------|--------|
| `"openai"` | Anything that speaks OpenAI's Chat Completions: Ollama, llama.cpp, vLLM, OpenRouter and others (default) |
| `"lmstudio"` | LM Studio, `http://localhost:1234/v1`. Lists only models that can chat, the loaded ones first |
| `"openai-responses"` | OpenAI itself (GPT and Codex models) through its Responses API, `https://api.openai.com/v1`, with an API key. Replies are not stored there |
| `"anthropic"` | Anthropic (Claude), `https://api.anthropic.com` |

Messages, tools and replies look the same for all of them.
