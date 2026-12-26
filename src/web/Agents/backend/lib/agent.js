/*
    Agents: one conversation

    AgentCore.serve(io, env) runs a conversation over a message connection
    until it is closed: it asks the model, runs the tools the model calls,
    feeds the results back and repeats until the model has its answer.

    io    {send(object), read(ms), available(), isClosed()}, the connection
    env   {llm, fs, store, start, user, admin, terminal, connectTerminal(options),
           readDocs(), readPage(url, options), request(options), guard(folders)}

    Messages from the browser (after the first, see agent.agi)
        {type: "send", text, files, model, effort, mode, from}
                      from: replace the conversation from this message on
        {type: "stop"}
        {type: "approve", id, choice: "once"|"session"|"deny"}
        {type: "run-result", id, result}      a script finished (run.agi)
        {type: "setting-result", id, result}  the answer to a "setting" request
        {type: "convert-result", id, result}  the answer to a "convert" request
        {type: "shell", line}                 the user types in the terminal
        {type: "complete", line}              Tab in the terminal
        {type: "ping"}

    Messages to the browser
        ready, step, reasoning, delta, tool-draft, assistant, tool-start, tool-run,
        tool-output, tool-end, approval, run, run-stop, setting, convert, convert-stop,
        notice, saved, state, turn-end, shell-output, shell-end, complete, pong

    Stored messages (session.body.messages)
        {role: "user", content, files: [{path, name}], time}
        {role: "assistant", content, reasoning, tool_calls, provider_content,
         model, asked (the model in the request), usage, ms, time}
        {role: "tool", tool_call_id, name, content, ok, extra}
*/

var AgentCore = (function () {
    var MAX_CONTEXT = 300000;       // characters of the conversation sent along
    var MAX_ATTACHED = 60000;       // characters of an attached text file
    var STOPPED = "Stopped by the user.";

    function Stop() { this.agentStop = true; this.message = STOPPED; }

    function serve(io, env) {
        var start = env.start, store = env.store, llm = env.llm;
        var priv = start["private"] === true;
        var settings = store.settings();
        var fs = env.fs;
        var queue = [], stopped = false, closed = false;
        var allowed = {};           // tools and web sites the user allowed for the conversation
        var noTools = {};           // models whose server refuses tools
        var keepProvider = true;
        var outputTo = null, outBuf = [], outSize = 0, outTime = 0;
        var session, saved = false, terminal = null, tools, settingTools, web, search = null, calling = "", skills, prompt, turnMode = settings.mode;

        // ── Connection

        function send(o) { if (!closed && io.send(JSON.stringify(o)) === false) closed = true; }

        function parse(raw) { try { return JSON.parse(raw); } catch (e) { return null; } }

        // Looks at what arrived while something is running. true = stop.
        function poll() {
            if (io.isClosed()) closed = true;
            while (!closed && io.available() > 0) {
                var raw = io.read(10);
                if (raw === false) closed = true;
                if (raw === false || raw === null) break;
                var msg = parse(raw);
                if (!msg) continue;
                if (msg.type === "stop") stopped = true;
                else if (msg.type === "ping") send({type: "pong"});
                else queue.push(msg);
            }
            return stopped || closed;
        }

        // Waits for a message pick() accepts; the others stay for later.
        function waitFor(pick) {
            var kept = [], found = null;
            while (!found) {
                var msg = queue.length ? queue.shift() : null;
                if (!msg) {
                    var raw = io.read(30000);
                    if (raw === false || io.isClosed()) { closed = true; throw new Stop(); }
                    if (raw === null) continue;
                    msg = parse(raw);
                    if (!msg) continue;
                    if (msg.type === "ping") { send({type: "pong"}); continue; }
                    if (msg.type === "stop") { stopped = true; queue = kept.concat(queue); throw new Stop(); }
                }
                if (pick(msg)) found = msg; else kept.push(msg);
            }
            queue = kept.concat(queue);
            return found;
        }

        // ── Setup

        function open() {
            session = {
                meta: {id: store.newSessionId(), title: "", created: Date.now(), updated: Date.now(), model: ""},
                body: {messages: []}
            };
            if (priv) {
                // a private conversation lives in the browser, which hands it
                // back after the connection was lost
                if (Array.isArray(start.messages)) {
                    session.body.messages = start.messages.filter(function (m) { return m && /^(user|assistant|tool)$/.test(m.role); });
                }
            } else if (start.session) {
                session = store.loadSession(start.session);
                saved = true;
            }

            skills = store.skills().filter(function (s) {
                if (s.scripts && !env.terminal) return false;
                return priv ? (start.skills || []).indexOf(s.id) >= 0 : s.enabled;
            });
            var guard = null;
            if (priv) {
                guard = env.guard(skills.map(function (s) { return store.root + "skills/" + s.id + "/"; }));
                fs = env.fs;
            }

            if (env.terminal) {
                terminal = env.connectTerminal({
                    cwd: session.body.cwd,
                    onOutput: takeOutput,
                    interrupted: function () {
                        if (outBuf.length && Date.now() - outTime > 250) flushOutput();
                        return poll();
                    }
                });
            }
            tools = AgentTools.create({
                fs: fs, store: store, readDocs: env.readDocs, runScript: runScript, convert: convert,
                privateSession: priv, guard: guard, skills: skills, terminal: !!terminal, canRun: !!terminal && !priv,
                useMemory: !priv && settings.useMemory,
                resolve: function (p) { return terminal ? terminal.resolve(p) : absolute(p); }
            });
            settingTools = AgentSettings.create({admin: env.admin === true, readOnly: priv, request: askBrowser});
            web = AgentWeb.create({readPage: env.readPage, admin: env.admin === true});
            if (settings.webSearch) search = AgentSearch.create({request: env.request, now: Date.now, wait: delay});
            prompt = AgentPrompt.build({
                user: env.user, admin: env.admin === true, date: new Date().toDateString(), terminal: !!terminal, privateSession: priv, search: !!search,
                memories: !priv && settings.useMemory ? store.memories() : null,
                skills: skills, instructions: settings.instructions
            });
            send({
                type: "ready", session: priv ? null : session.meta, "private": priv,
                terminal: !!terminal, prompt: shellPrompt(),
                skills: skills.map(function (s) { return {id: s.id, name: s.name}; })
            });
        }

        function absolute(p) {
            if (/^[^\/:]+:/.test(p)) return p;
            return "user:/" + p.replace(/^(~|\.)?\/+/, "");
        }

        function shellPrompt() { return terminal ? terminal.displayCwd() : ""; }

        function save() {
            session.meta.updated = Date.now();
            if (terminal) session.body.cwd = terminal.cwd();
            if (priv) {
                send({type: "state", messages: session.body.messages});
                return;
            }
            if (saved) {
                // it may have been renamed or deleted in the list meanwhile
                var now = store.sessionMeta(session.meta.id);
                if (!now) return;
                if (now.renamed) { session.meta.title = now.title; session.meta.renamed = true; }
                session.meta.pinned = now.pinned;
            }
            store.saveSession(session);
            saved = true;
            send({type: "saved", session: session.meta});
        }

        // ── Terminal output, sent on every quarter second

        function takeOutput(stream, text) {
            var last = outBuf.length ? outBuf[outBuf.length - 1] : null;
            if (last && last.s === stream) last.t += text; else outBuf.push({s: stream, t: text});
            outSize += text.length;
            if (outSize > 8192 || Date.now() - outTime > 250) flushOutput();
        }

        function flushOutput() {
            if (outBuf.length && outputTo) {
                outputTo.chunks = outBuf;
                send(outputTo);
            }
            outBuf = [];
            outSize = 0;
            outTime = Date.now();
        }

        // ── What the model gets to see

        var images = {};            // path -> content parts, read once

        function attachment(f) {
            if (!images[f.path]) {
                var parts;
                try {
                    parts = llm.fileParts([f.path]);
                    parts.forEach(function (p) {
                        if (p.type === "text" && p.text.length > MAX_ATTACHED) {
                            p.text = p.text.substring(0, MAX_ATTACHED) + "\n[cut short, the rest is in " + f.path + "]";
                        }
                    });
                } catch (e) {
                    parts = [{type: "text", text: "[Its content cannot be shown here" + (/not found/.test(AgentStore.errText(e)) ? ": the file does not exist any more" : "; use tools to work with it") + "]"}];
                }
                images[f.path] = [{type: "text", text: "[Attached: " + f.path + "]"}].concat(parts);
            }
            return images[f.path];
        }

        function buildMessages(model) {
            var list = session.body.messages, out = [{role: "system", content: prompt}], size = 0, i;
            var lastUser = 0;
            for (i = 0; i < list.length; i++) if (list[i].role === "user") lastUser = i;

            // Old tool results go first when the conversation gets too long
            var drop = {};
            for (i = 0; i < list.length; i++) size += String(list[i].content || "").length;
            for (i = 0; i < lastUser && size > MAX_CONTEXT; i++) {
                if (list[i].role === "tool" && list[i].content.length > 200) { drop[i] = true; size -= list[i].content.length; }
            }

            for (i = 0; i < list.length; i++) {
                var m = list[i];
                if (m.role === "user") {
                    var content = m.content;
                    if (m.files && m.files.length) {
                        content = content ? [{type: "text", text: content}] : [];
                        m.files.forEach(function (f) { content = content.concat(attachment(f)); });
                    }
                    out.push({role: "user", content: content});
                } else if (m.role === "assistant") {
                    var a = {role: "assistant", content: m.content || ""};
                    if (m.tool_calls) a.tool_calls = m.tool_calls;
                    // thinking belongs to the work in progress, not to the history
                    if (m.reasoning && i > lastUser) a.reasoning_content = m.reasoning;
                    if (m.provider_content && keepProvider && m.asked === model) a.provider_content = m.provider_content;
                    if (a.content || a.tool_calls || a.provider_content) out.push(a);
                } else {
                    out.push({role: "tool", tool_call_id: m.tool_call_id, content: drop[i] ? "[old output left out]" : m.content || "[no output]"});
                }
            }
            return out;
        }

        // ── Asking the model

        function ask(req) {
            var model = req.model || settings.model || "", options = {tick_ms: 200};
            if (model) options.model = model;
            if (req.effort) options.reasoning_effort = req.effort;
            if (settings.temperature !== null) options.temperature = settings.temperature;

            for (var attempt = 0; ; attempt++) {
                delete options.tools;
                delete options.tool_choice;
                var used = session.body.messages.some(function (m) { return m.tool_calls; });
                if (!noTools[model] && (turnMode !== "chat" || used)) {
                    options.tools = (terminal ? terminal.tools : []).concat(tools.definitions, search ? [search.definition] : [], [web.definition], settingTools.definitions);
                    if (turnMode === "chat") options.tool_choice = "none";
                }
                var began = Date.now();
                send({type: "step"});
                try {
                    var res = llm.streamRequest(buildMessages(model), options, function (d) {
                        if (d.reasoning) send({type: "reasoning", text: d.reasoning});
                        if (d.content) send({type: "delta", text: d.content});
                        if (d.tool) send({type: "tool-draft", index: d.tool.index, name: d.tool.name, text: d.tool["arguments"]});
                        return !poll();
                    });
                    return answer(res, model, Date.now() - began, req.effort);
                } catch (e) {
                    var text = AgentStore.errText(e);
                    if (attempt < 3 && options.tools && /tools?\b.{0,40}\bnot (be )?support|not support.{0,40}\btools?\b|does not support function/i.test(text)) {
                        noTools[model] = true;
                        send({type: "notice", text: "This model cannot use tools, so it can only chat."});
                        continue;
                    }
                    if (attempt < 3 && keepProvider && /signature|bound to|thinking.{0,60}(block|modif)|encrypted.content|of type .reasoning/i.test(text)) {
                        keepProvider = false;
                        continue;
                    }
                    throw e;
                }
            }
        }

        function answer(res, model, ms, effort) {
            var choice = res.choices && res.choices[0] ? res.choices[0] : {}, m = choice.message || {};
            var out = {
                role: "assistant", content: typeof m.content === "string" ? m.content : "",
                model: res.model || model, asked: model, usage: res.usage || null, ms: ms, time: Date.now()
            };
            session.meta.model = out.model;
            if (m.reasoning_content) out.reasoning = m.reasoning_content;
            if (choice.finish_reason === "cancelled" || stopped || closed) {
                // half a tool call is of no use
                out.cancelled = true;
            } else {
                if (m.provider_content) out.provider_content = m.provider_content;
                if (m.tool_calls && m.tool_calls.length) out.tool_calls = m.tool_calls;
                if (choice.finish_reason === "length" && !out.tool_calls) out.cut = true;
            }
            if (res.reasoning_ignored && effort) send({type: "notice", text: "This model does not have the chosen thinking level, so its own default was used."});
            return out;
        }

        // ── Running tools

        function parseArgs(call) {
            var raw = call["function"]["arguments"];
            if (raw === undefined || raw === null || raw === "") return {};
            if (typeof raw === "object") return raw;
            var v = JSON.parse(raw);
            if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
            return v;
        }

        // Did a search of this conversation list this very address? Then the
        // model did not make it up, so it carries nothing away.
        function searched(url) {
            function bare(u) { return String(u).replace(/#.*$/, "").replace(/\/$/, ""); }
            return session.body.messages.some(function (m) {
                return m.role === "tool" && m.name === "web_search" && m.extra && Array.isArray(m.extra.results) &&
                    m.extra.results.some(function (r) { return bare(r.url) === bare(url); });
            });
        }

        // A site the user wrote about may be read, others are asked about;
        // see lib/web.js
        function approvedSite(id, args) {
            var s = AgentWeb.site(args.url), key = "web_fetch " + s.host;
            if (allowed[key] || (!s.local && searched(s.url))) return true;
            if (!s.local && (turnMode === "auto" || AgentWeb.named(s.host, session.body.messages.map(function (m) { return m.role === "user" ? m.content : ""; })))) return true;
            send({type: "approval", id: id, tool: "web_fetch", reason: s.host, args: args, site: s.host, local: s.local, always: false});
            var msg = waitFor(function (m) { return m.type === "approve" && m.id === id; });
            if (msg.choice === "session") allowed[key] = true;
            return msg.choice === "session" || msg.choice === "once";
        }

        function approved(id, name, args) {
            if (name === "web_fetch") return approvedSite(id, args);
            // settings of the server are asked about every time, see lib/settings.js
            var always = name === "settings_change" && AgentSettings.always(args.action);
            if (!always && (turnMode === "auto" || allowed[name])) return true;
            var why = AgentApproval.reason(name, args, terminal ? terminal.shell() : null);
            if (!why) return true;
            send({type: "approval", id: id, tool: name, reason: why, args: args, always: always});
            var msg = waitFor(function (m) { return m.type === "approve" && m.id === id; });
            if (msg.choice === "session" && !always) allowed[name] = true;
            return msg.choice === "session" || msg.choice === "once";
        }

        // Scripts run in a VM of their own, which the browser starts: it can
        // be stopped, and what a script does to its globals stays there.
        function runScript(script, purpose, args) {
            var id = store.newSessionId();
            send({type: "run", id: id, tool: calling, script: script, args: args || {}, purpose: AgentStore.line(purpose, 200)});
            try {
                return waitFor(function (m) { return m.type === "run-result" && m.id === id; }).result || {error: true, errorMsg: "no answer"};
            } catch (e) {
                send({type: "run-stop", id: id});
                throw e;
            }
        }

        // The settings tools: the browser has the session of the user
        function askBrowser(request) {
            var id = store.newSessionId();
            send({type: "setting", id: id, tool: calling, request: request});
            return waitFor(function (m) { return m.type === "setting-result" && m.id === id; }).result;
        }

        // Documents: the Office suite in the browser does it, see lib/convert.js
        function convert(request) {
            var id = store.newSessionId();
            send({type: "convert", id: id, request: request});
            try {
                return waitFor(function (m) { return m.type === "convert-result" && m.id === id; }).result;
            } catch (e) {
                send({type: "convert-stop", id: id});
                throw e;
            }
        }

        function runTool(call) {
            var name = call["function"].name, args, r;
            try { args = parseArgs(call); }
            catch (e) {
                call["function"]["arguments"] = "{}";       // some servers refuse a history with broken JSON
                send({type: "tool-start", id: call.id, name: name, args: {}});
                return {text: "Error: the arguments are not a valid JSON object", ok: false};
            }
            send({type: "tool-start", id: call.id, name: name, args: args});
            var isShell = terminal && terminal.has(name), isSetting = settingTools.has(name);
            var online = name === "web_fetch" ? web : name === "web_search" ? search : null;
            if (!isShell && !isSetting && !online && !tools.has(name)) return {text: "Error: there is no tool named " + name, ok: false};
            // no question about something that cannot work
            var wrong = isShell ? "" : online ? online.check(args) : isSetting ? settingTools.check(name, args) : tools.check(name, args);
            if (wrong) return {text: "Error: " + wrong, ok: false};
            if (!approved(call.id, name, args)) return {text: "The user did not allow this. Ask what to do instead, or go on without it.", ok: false, denied: true};
            calling = call.id;
            if (isSetting) return settingTools.call(name, args);
            if (online) return online.call(args);
            if (!isShell) return tools.call(name, args);
            send({type: "tool-run", id: call.id});
            outputTo = {type: "tool-output", id: call.id};
            outTime = Date.now();
            try {
                var s = terminal.call(name, args);
                flushOutput();
                return {text: s.text, ok: s.ok, extra: s.data ? {exitCode: s.data.exitCode, cwd: s.data.cwd} : null};
            } finally {
                outputTo = null;
                outBuf = [];
            }
        }

        function runTools(calls) {
            calls.forEach(function (call) {
                var r;
                if (stopped || closed) {
                    r = {text: STOPPED, ok: false};
                } else {
                    try { r = runTool(call); }
                    catch (e) {
                        if (e && e.agentStop) r = {text: STOPPED, ok: false};
                        else r = {text: "Error: " + AgentStore.errText(e), ok: false};
                    }
                }
                var m = {role: "tool", tool_call_id: call.id, name: call["function"].name, content: r.text, ok: !!r.ok};
                if (r.extra) m.extra = r.extra;
                if (r.denied) m.denied = true;
                session.body.messages.push(m);
                send({type: "tool-end", id: call.id, message: m, prompt: shellPrompt()});
            });
        }

        // ── A turn: from the user's message to the final answer

        function turn(req) {
            var messages = session.body.messages, reason = "done", error = "", usage = {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0};
            stopped = false;
            turnMode = req.mode === "auto" || req.mode === "chat" ? req.mode : "ask";
            if (typeof req.from === "number" && req.from >= 0 && req.from < messages.length && messages[req.from].role === "user") {
                messages.length = Math.floor(req.from);
            }
            var user = {role: "user", content: String(req.text || ""), time: Date.now()};
            if (Array.isArray(req.files) && req.files.length) {
                user.files = req.files.slice(0, 20).map(function (f) { return {path: String(f.path), name: String(f.name || f.path)}; });
            }
            if (!user.content.trim() && !user.files) return;
            messages.push(user);
            if (!session.meta.title) {
                session.meta.title = AgentStore.line(user.content || user.files[0].name, 70);
            }
            try {
                save();
                for (var step = 1; ; step++) {
                    var m = ask(req);
                    if (m.usage) {
                        for (var k in usage) usage[k] += m.usage[k] || 0;
                    }
                    if (m.content || m.reasoning || m.tool_calls || !m.cancelled) messages.push(m);
                    send({type: "assistant", message: m});
                    if (m.tool_calls) runTools(m.tool_calls);
                    save();
                    if (stopped || closed) { reason = "stopped"; break; }
                    if (!m.tool_calls) break;
                    if (step >= settings.maxSteps) { reason = "limit"; break; }
                }
            } catch (e) {
                if (e && e.agentStop) reason = "stopped";
                else { reason = "error"; error = AgentStore.errText(e); }
                if (priv) send({type: "state", messages: messages});
            }
            stopped = false;
            send({type: "turn-end", reason: reason, error: error, usage: usage, count: messages.length, steps: settings.maxSteps});
        }

        // ── The terminal panel

        function shellLine(line) {
            if (!terminal) return;
            stopped = false;
            outputTo = {type: "shell-output"};
            outTime = Date.now();
            var status = 1;
            try {
                var r = terminal.call("bash", {command: line, timeout: 600});
                if (r.data) status = r.data.exitCode;
                else takeOutput("err", r.text + "\n");
            } catch (e) {
                takeOutput("err", AgentStore.errText(e) + "\n");
            }
            flushOutput();
            outputTo = null;
            stopped = false;
            send({type: "shell-end", status: status, prompt: shellPrompt()});
        }

        function complete(line) {
            var r = {candidates: [], partial: ""};
            try { if (terminal) r = terminal.shell().complete(String(line || "")); } catch (e) { /* nothing to offer */ }
            send({type: "complete", candidates: r.candidates, partial: r.partial});
        }

        // ── Main loop

        try { open(); }
        catch (e) {
            send({type: "turn-end", reason: "fatal", error: AgentStore.errText(e)});
            return;
        }
        while (!closed && !io.isClosed()) {
            var msg = queue.length ? queue.shift() : null;
            if (!msg) {
                var raw = io.read(60000);
                if (raw === false) break;
                if (raw === null) continue;
                msg = parse(raw);
                if (!msg) continue;
            }
            if (msg.type === "ping") send({type: "pong"});
            else if (msg.type === "send") turn(msg);
            else if (msg.type === "shell" && typeof msg.line === "string") shellLine(msg.line);
            else if (msg.type === "complete") complete(msg.line);
        }
    }

    return {serve: serve};
})();
