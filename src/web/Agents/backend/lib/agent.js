/*
    Agents: one conversation

    AgentCore.serve(io, env) runs a conversation over a message connection
    until it is closed: it asks the model, runs the tools the model calls,
    feeds the results back and repeats until the model has its answer.

    io    {send(object), read(ms), available(), isClosed()}, the connection
    env   {llm, mcp, fs, store, start, user, admin, terminal, connectTerminal(options),
           readDocs(), readPage(url, options), request(options), guard(folders)}

    Messages from the browser (after the first, see agent.agi)
        {type: "send", text, files, model, effort, mode, mcp, from}
                      mcp: ids of the MCP servers to use, null for those the
                      user switched on in the settings (none in a private chat)
                      from: replace the conversation from this message on
        {type: "stop"}
        {type: "compact", model, effort}      sum up the conversation now
        {type: "approve", id, choice: "once"|"session"|"deny"}
        {type: "run-result", id, result}      a script finished (run.agi)
        {type: "setting-result", id, result}  the answer to a "setting" request
        {type: "convert-result", id, result}  the answer to a "convert" request
        {type: "open-result", id, result}     the answer to an "open" request:
                      {app, error}, see ao_module_openFile
        {type: "shell", line}                 the user types in the terminal
        {type: "complete", line}              Tab in the terminal
        {type: "ping"}

    Messages to the browser
        ready, step, reasoning, delta, tool-draft, assistant, tool-start, tool-run,
        tool-output, tool-progress, tool-end, approval, run, run-stop, setting, convert, convert-stop,
        open (path: a file, or a folder with "/" at its end), notice, saved, state, turn-end, shell-output, shell-end, complete, pong,
        compacting, compacted (index and message of a summary), context (how full
        the model is: used, size, limit in tokens)

    Stored messages (session.body.messages)
        {role: "user", content, files: [{path, name}], time}
        {role: "assistant", content, reasoning, tool_calls, provider_content,
         model, asked (the model in the request), usage, ms, time}
        {role: "tool", tool_call_id, name, content, ok, extra}
                 extra.mcp: {server, title} of a tool of an MCP server
        {role: "summary", ...}   stands for all messages before it, see compact.js
    session.body.mcp is the user's choice of MCP servers, when there is one
*/

var AgentCore = (function () {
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
        var servers = AgentServers.create(env.mcp);
        var outputTo = null, outBuf = [], outSize = 0, outTime = 0;
        var session, saved = false, terminal = null, tools, settingTools, web, search = null, calling = "", skills, base, prompt, turnMode = settings.mode;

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
                    session.body.messages = start.messages.filter(function (m) { return m && /^(user|assistant|tool|summary)$/.test(m.role); });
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
                    },
                    open: function (path) {
                        try { return openFile(path).error || ""; }
                        catch (e) {
                            if (e && e.agentStop) return "";    // the shell asks interrupted() next
                            throw e;
                        }
                    }
                });
            }
            tools = AgentTools.create({
                fs: fs, store: store, readDocs: env.readDocs, runScript: runScript, convert: convert, openFile: openFile,
                privateSession: priv, guard: guard, skills: skills, terminal: !!terminal, canRun: !!terminal && !priv,
                useMemory: !priv && settings.useMemory,
                resolve: function (p) { return terminal ? terminal.resolve(p) : absolute(p); }
            });
            settingTools = AgentSettings.create({admin: env.admin === true, readOnly: priv, request: askBrowser});
            web = AgentWeb.create({readPage: env.readPage, admin: env.admin === true});
            if (settings.webSearch) search = AgentSearch.create({request: env.request, now: Date.now, wait: delay});
            base = prompt = AgentPrompt.build({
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

        // A stored message as it is sent, or null
        function wire(m, model, current) {
            if (m.role === "summary") return {role: "user", content: AgentCompact.frame(m)};
            if (m.role === "user") {
                var content = m.content;
                if (m.files && m.files.length) {
                    content = content ? [{type: "text", text: content}] : [];
                    m.files.forEach(function (f) { content = content.concat(attachment(f)); });
                }
                return {role: "user", content: content};
            }
            if (m.role === "tool") return {role: "tool", tool_call_id: m.tool_call_id, content: m.content || "[no output]"};
            var a = {role: "assistant", content: m.content || ""};
            if (m.tool_calls) a.tool_calls = m.tool_calls;
            // thinking belongs to the work in progress, not to the history
            if (m.reasoning && current) a.reasoning_content = m.reasoning;
            if (m.provider_content && keepProvider && m.asked === model) a.provider_content = m.provider_content;
            return a.content || a.tool_calls || a.provider_content ? a : null;
        }

        function buildMessages(model) {
            var list = session.body.messages, out = [{role: "system", content: prompt}], now = measure(model), i;

            // Without a summary, old results of tools go when it gets too long
            var drop = {}, over = now.conversation < AgentCompact.LEAST ? 0 : now.total - Math.floor(contextOf(model).tokens * 0.95);
            for (i = now.from; i < now.lastUser && over > 0; i++) {
                if (list[i].role === "tool" && now.weights[i] > 60) { drop[i] = true; over -= now.weights[i]; }
            }

            for (i = now.from; i < list.length; i++) {
                var m = wire(list[i], model, i > now.lastUser), before = out[out.length - 1];
                if (!m) continue;
                if (drop[i]) m.content = "[old output left out]";
                if (m.role === "user" && before.role === "user") {
                    // the summary and what the user wrote next: many models want turns to alternate
                    before.content = Array.isArray(m.content) ? [{type: "text", text: before.content}].concat(m.content) : before.content + "\n\n" + m.content;
                    continue;
                }
                out.push(m);
            }
            return out;
        }

        // ── Long conversations, see lib/compact.js

        var sizes = {};             // model -> what it takes in: {tokens, source, tries, learned}
        var fallback = null, overhead = 0, cramped = false;

        function nameOf(model) {
            if (model) return model;
            if (fallback === null) fallback = llm.models()["default"] || "";
            return fallback;
        }

        function modelOf(req) { return req.model || settings.model || ""; }

        function contextOf(model) {
            var name = nameOf(model), s = sizes[name];
            if (settings.contextSizes[name] && !(s && s.learned)) return {tokens: settings.contextSizes[name], source: "settings"};
            // a server knows the size in use only after it has loaded the model
            if (!s || s.tries > 0) {
                var said = AgentContexts.ask(llm, name);
                s = sizes[name] = {tokens: said.tokens, source: said.source, tries: said.inUse ? 0 : s ? s.tries - 1 : 2};
            }
            return s;
        }

        function toolList() {
            return (terminal ? terminal.tools : []).concat(tools.definitions, search ? [search.definition] : [], [web.definition], settingTools.definitions, servers.definitions);
        }

        // How large the next request is, in tokens. The server counted the
        // last one; what came after it is estimated.
        function measure(model) {
            var list = session.body.messages, from = Math.max(0, AgentCompact.lastSummary(list)), weights = [], i;
            var lastUser = 0, counted = 0, conversation = 0, after = 0;
            for (i = 0; i < list.length; i++) if (list[i].role === "user") lastUser = i;
            for (i = 0; i < list.length; i++) {
                var m = i < from ? null : wire(list[i], model, i > lastUser);
                weights[i] = m ? AgentCompact.weigh(m) : 0;
                conversation += weights[i];
            }
            // counts from before a summary are about a longer conversation
            var fresh = list.length && list[from].role === "summary" ? from + 1 + list[from].kept : 0;
            for (i = list.length - 1; i >= fresh && !counted; i--) {
                if (list[i].role === "assistant" && list[i].usage && list[i].usage.total_tokens > 0 && !list[i].cancelled) counted = list[i].usage.total_tokens;
                else after += weights[i];
            }
            if (!overhead) overhead = AgentCompact.tokens(prompt) + (turnMode === "chat" ? 0 : AgentCompact.tokens(JSON.stringify(toolList())));
            var guess = overhead + conversation;
            return {
                from: from, lastUser: lastUser, weights: weights, conversation: conversation,
                // some servers count only what they had not seen before
                total: counted ? Math.max(counted + after, Math.floor(guess * 0.6)) : guess
            };
        }

        function sumUp(req, old, notes, limit) {
            var model = modelOf(req), room = Math.max(1000, Math.floor(contextOf(model).tokens / 2));
            var options = {tick_ms: 200, reasoning_effort: req.effort === "none" ? "none" : "low"};
            if (model) options.model = model;
            var words = Math.max(150, Math.min(1500, Math.floor(limit / 10))), most = Math.floor(limit / 5);
            for (var attempt = 0; ; attempt++) {
                try {
                    var text = notes;
                    AgentCompact.pieces(old, room).forEach(function (piece) {
                        var res = llm.streamRequest(AgentCompact.question(text, piece, words), options, function () { return !poll(); });
                        if (stopped || closed) throw new Stop();
                        var m = res.choices && res.choices[0] && res.choices[0].message || {}, said = String(m.content || "").trim();
                        if (!said) throw new Error("The model wrote no summary");
                        var n = AgentCompact.tokens(said);
                        text = n > most ? AgentCompact.clip(said, Math.floor(said.length * most / n)) : said;
                    });
                    return text;
                } catch (e) {
                    if (e && e.agentStop || attempt >= 2 || !AgentCompact.tooLong(AgentStore.errText(e))) throw e;
                    room = Math.floor(room / 2);
                }
            }
        }

        // Puts a summary before the message with the index at
        function compact(req, at, before, limit) {
            var list = session.body.messages, last = AgentCompact.lastSummary(list), began = Date.now();
            send({type: "compacting"});
            var m = {role: "summary", content: sumUp(req, list.slice(last + 1, at), last < 0 ? "" : list[last].content, limit), kept: list.length - at};
            var request = AgentCompact.request(list, at);
            if (request) m.request = request;
            m.model = nameOf(modelOf(req));
            list.splice(at, 0, m);
            m.before = before;
            m.after = measure(modelOf(req)).total;
            m.time = Date.now();
            m.ms = m.time - began;
            send({type: "compacted", index: at, message: m});
            save();
        }

        function makeRoom(req) {
            var model = modelOf(req), now = measure(model);
            if (!settings.autoCompact || now.conversation < AgentCompact.LEAST) return;
            var limit = AgentCompact.limit(settings, contextOf(model).tokens);
            if (now.total < limit) return;
            var at = AgentCompact.cut(session.body.messages, now.weights, Math.floor(limit * AgentCompact.KEEP));
            if (at >= 0) compact(req, at, now.total, limit);
        }

        // The server found the request too long: its size was not known, or wrong
        function makeMoreRoom(req, error) {
            var model = modelOf(req), now = measure(model), size = contextOf(model).tokens, said = AgentCompact.named(error);
            size = said >= 1000 && said < size ? said : Math.floor(Math.min(size, now.total) * 0.8);
            sizes[nameOf(model)] = {tokens: size, source: "server", tries: 0, learned: true};
            var limit = AgentCompact.limit(settings, size);
            var at = AgentCompact.cut(session.body.messages, now.weights, Math.floor(limit * 0.15), 500);
            if (at < 0) return false;
            compact(req, at, now.total, limit);
            return true;
        }

        function tellSize(req) {
            var model = modelOf(req), now = measure(model), context = contextOf(model);
            session.body.context = {used: now.total, size: context.tokens, limit: settings.autoCompact ? AgentCompact.limit(settings, context.tokens) : 0};
            send({type: "context", context: session.body.context});
            if (!cramped && context.source === "server" && overhead > context.tokens * 0.7) {
                cramped = true;
                send({type: "notice", text: "The AI server gives this model room for %1 tokens. The agent's instructions and tools alone need about %2, so it forgets what was said. Give it more there, such as 16384.", args: [context.tokens, overhead]});
                var theirs = servers.definitions.length && turnMode !== "chat" ? AgentCompact.tokens(JSON.stringify(servers.definitions)) : 0;
                if (theirs > overhead * 0.2) send({type: "notice", text: "The tools of the MCP servers need about %1 of these tokens. Switching off the servers this conversation does not need also helps.", args: [theirs]});
            }
        }

        function compactNow(req) {
            var reason = "compacted", error = "", list = session.body.messages;
            stopped = false;
            refresh();
            try {
                if (list.length - AgentCompact.lastSummary(list) - 1 < 2) throw new Error("There is nothing to sum up yet");
                var model = modelOf(req);
                compact(req, list.length, measure(model).total, AgentCompact.limit(settings, contextOf(model).tokens));
                tellSize(req);
                save();
            } catch (e) {
                if (e && e.agentStop) reason = "stopped";
                else { reason = "error"; error = AgentStore.errText(e); }
            }
            stopped = false;
            send({type: "turn-end", reason: reason, error: error, count: list.length});
        }

        // These may be changed while the conversation is open
        function refresh() {
            var now = store.settings();
            settings.autoCompact = now.autoCompact;
            settings.compactAt = now.compactAt;
            settings.contextSizes = now.contextSizes;
        }

        // ── Asking the model

        function ask(req) {
            var model = modelOf(req), options = {tick_ms: 200}, shortened = false;
            if (model) options.model = model;
            if (req.effort) options.reasoning_effort = req.effort;
            if (settings.temperature !== null) options.temperature = settings.temperature;

            for (var attempt = 0; ; attempt++) {
                delete options.tools;
                delete options.tool_choice;
                var used = session.body.messages.some(function (m) { return m.tool_calls; });
                if (!noTools[model] && (turnMode !== "chat" || used)) {
                    options.tools = toolList();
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
                    if (!shortened && settings.autoCompact && AgentCompact.tooLong(text)) {
                        shortened = true;
                        if (makeMoreRoom(req, text)) continue;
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

        // The servers the user wants for this message. Their lists of tools are
        // remembered for a while, so this costs nothing most of the time.
        function useServers(req) {
            var ids = AgentServers.ids(req.mcp);
            if (turnMode === "chat") ids = [];
            servers.use(ids || (priv ? [] : null)).forEach(function (f) {
                if (f.code === "auth") send({type: "notice", text: "The MCP server %1 did not accept the key, so its tools are missing.", args: [f.name]});
                else send({type: "notice", text: "The MCP server %1 cannot be used right now, so its tools are missing. %2", args: [f.name, f.error]});
            });
            prompt = base + servers.prompt();
            if (poll()) throw new Stop();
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

        // A window on the user's desktop, for open_file and "open" in the shell
        function openFile(path) {
            var id = store.newSessionId();
            send({type: "open", id: id, path: path});
            return waitFor(function (m) { return m.type === "open-result" && m.id === id; }).result || {};
        }

        function callServer(id, name, args) {
            var shown = -1;
            var r = servers.call(name, args, function (p) {
                var percent = p.total > 0 ? Math.min(100, Math.floor(100 * p.progress / p.total)) : -1;
                if (percent > shown) {
                    shown = percent;
                    send({type: "tool-progress", id: id, percent: percent});
                }
                return !poll();
            });
            if (r.stopped) throw new Stop();
            return r;
        }

        function runTool(call) {
            var name = call["function"].name, args, r;
            try { args = parseArgs(call); }
            catch (e) {
                call["function"]["arguments"] = "{}";       // some servers refuse a history with broken JSON
                send({type: "tool-start", id: call.id, name: name, args: {}});
                return {text: "Error: the arguments are not a valid JSON object", ok: false};
            }
            var remote = servers.look(name);
            send({type: "tool-start", id: call.id, name: name, args: args, mcp: remote || undefined});
            var isShell = terminal && terminal.has(name), isSetting = settingTools.has(name);
            var online = name === "web_fetch" ? web : name === "web_search" ? search : null;
            if (!isShell && !isSetting && !online && !remote && !tools.has(name)) return {text: "Error: there is no tool named " + name, ok: false};
            // no question about something that cannot work
            var wrong = isShell || remote ? "" : online ? online.check(args) : isSetting ? settingTools.check(name, args) : tools.check(name, args);
            if (wrong) return {text: "Error: " + wrong, ok: false};
            if (!approved(call.id, name, args)) return {text: "The user did not allow this. Ask what to do instead, or go on without it.", ok: false, denied: true};
            calling = call.id;
            if (isSetting) return settingTools.call(name, args);
            if (online) return online.call(args);
            if (remote) return callServer(call.id, name, args);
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
                var remote = servers.look(m.name);
                if (remote) m.extra = {mcp: remote};
                if (r.denied) m.denied = true;
                session.body.messages.push(m);
                send({type: "tool-end", id: call.id, message: m, prompt: shellPrompt()});
            });
        }

        // ── A turn: from the user's message to the final answer

        function turn(req) {
            var messages = session.body.messages, reason = "done", error = "", full = false, usage = {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0};
            stopped = false;
            turnMode = req.mode === "auto" || req.mode === "chat" ? req.mode : "ask";
            overhead = 0;
            refresh();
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
            session.body.mcp = AgentServers.ids(req.mcp) || undefined;
            try {
                save();
                useServers(req);
                for (var step = 1; ; step++) {
                    if (!full) {
                        try { makeRoom(req); }
                        catch (e) {
                            if (e && e.agentStop) throw e;
                            full = true;        // once is enough for a turn
                            send({type: "notice", text: "The older messages could not be summed up. Old results of tools are left out instead."});
                        }
                    }
                    var m = ask(req);
                    if (m.usage) {
                        for (var k in usage) usage[k] += m.usage[k] || 0;
                    }
                    if (m.content || m.reasoning || m.tool_calls || !m.cancelled) messages.push(m);
                    send({type: "assistant", message: m});
                    if (m.tool_calls) runTools(m.tool_calls);
                    if (!closed) tellSize(req);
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
            else if (msg.type === "compact") compactNow(msg);
            else if (msg.type === "shell" && typeof msg.line === "string") shellLine(msg.line);
            else if (msg.type === "complete") complete(msg.line);
        }
    }

    return {serve: serve};
})();
