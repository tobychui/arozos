/*
    Agents: one conversation on the page

    A Conversation owns its part of the page, its connection and its
    messages. Several can be open, one is shown; the others go on working.

        new Conversation({session: meta | null, private, skills, mcp, messages, context, host})

    host is the app (js/app.js): {changed(conv), saved(conv, meta), terminal(conv, event)}
*/

function Conversation(o) {
    var self = this;
    this.host = o.host;
    this.id = o.session ? o.session.id : null;
    this.title = o.session ? o.session.title : "";
    this.isPrivate = !!o["private"];
    this.skills = o.skills || [];
    // ids of the MCP servers the user picked for this chat, null for those
    // that are switched on in the settings. A private chat begins without any
    this.mcp = o.mcp || (this.isPrivate ? [] : null);
    this.messages = o.messages || [];
    this.context = o.context || null;   // how full the model is: {used, size, limit} in tokens
    this.running = false;
    this.compacting = false;        // the user asked for a summary, not for an answer
    this.asking = 0;                // open approvals
    this.lines = [];                // terminal panel: what was shown
    this.prompt = "~";
    this.draft = "";
    this.files = [];
    this.tools = {};                // call id -> card
    this.scripts = {};              // run id -> running script

    this.list = el("div.messages");
    this.node = el("div.scroller", {tabindex: "-1"}, el("div.column", null, this.list));
    this.follow = true;
    this.node.addEventListener("scroll", function () {
        var n = self.node;
        self.follow = n.scrollHeight - n.scrollTop - n.clientHeight < 60;
        self.host.scrolled(self);
    });

    this.link = new AgentLink(function () {
        return {
            session: self.id, "private": self.isPrivate, skills: self.skills,
            messages: self.isPrivate ? self.messages : undefined
        };
    }, function (msg) { self.receive(msg); }, function (reason) { self.disconnected(reason); });
    this.link.keep = function () { return self.running || self.host.isShown(self); };
    this.renderAll();
}

// ── Sending ──────────────────────────────────────────────────────────────

Conversation.prototype.ask = function (text, files, from) {
    if (this.running) return;
    var options = this.host.options();
    if (from !== undefined) {
        this.messages.length = from;
        this.renderAll();
    }
    var user = {role: "user", content: text, files: files && files.length ? files : undefined, time: Date.now()};
    this.messages.push(user);
    this.addUser(user, this.messages.length - 1);
    if (!this.title) this.title = (text || files[0].name).replace(/\s+/g, " ").trim().substring(0, 70);
    this.running = true;
    this.block = null;
    this.follow = true;
    this.waitingNote();
    this.link.send({type: "send", text: text, files: files, model: options.model, effort: options.effort, mode: options.mode, mcp: this.host.servers(this), from: from});
    this.host.changed(this);
    this.scroll();
};

// Sums up the conversation now, instead of when it gets too long
Conversation.prototype.compact = function () {
    if (this.running) return false;
    var options = this.host.options();
    this.running = this.compacting = this.follow = true;
    this.waitingNote(T("Summing up the older messages"));
    this.link.send({type: "compact", model: options.model, effort: options.effort});
    this.host.changed(this);
    this.scroll();
    return true;
};

Conversation.prototype.stop = function () {
    if (!this.running) return;
    if (this.link.ready) this.link.send({type: "stop"});
    else { this.link.close(); this.finish("stopped"); }
};

Conversation.prototype.close = function () {
    this.link.close();
    for (var id in this.scripts) this.scripts[id].stop();   // conversions too
    this.node.remove();
};

// ── Receiving ────────────────────────────────────────────────────────────

Conversation.prototype.receive = function (m) {
    switch (m.type) {
    case "ready":
        this.hasTerminal = m.terminal;
        this.prompt = m.prompt || "~";
        this.host.terminal(this);
        break;
    case "step":
        this.dropDraft();
        this.waitingNote();
        break;
    case "reasoning": this.live().think(m.text); break;
    case "delta": this.live().say(m.text); break;
    case "tool-draft": this.live().tool(m); break;
    case "assistant":
        this.dropDraft();
        // the server does not keep an answer that was stopped before it began
        if (m.message.content || m.message.reasoning || m.message.tool_calls || !m.message.cancelled) this.messages.push(m.message);
        this.addAssistant(m.message, true);
        break;
    case "compacting": this.waitingNote(T("Summing up the older messages")); break;
    case "compacted":
        this.messages.splice(m.index, 0, m.message);
        this.renderAll();
        if (!this.compacting) this.waitingNote();
        break;
    case "context":
        this.context = m.context;
        this.host.context(this);
        break;
    case "tool-start": this.toolStart(m); break;
    case "approval": this.approval(m); break;
    case "tool-run":        // a command, allowed and now running
        if (this.tools[m.id]) this.printCommand(this.tools[m.id].args.command);
        break;
    case "tool-output":
        if (this.tools[m.id]) this.tools[m.id].output(m.chunks);
        this.print(m.chunks);
        break;
    case "tool-progress": if (this.tools[m.id]) this.tools[m.id].progress(m.percent); break;
    case "tool-end":
        this.messages.push(m.message);
        if (this.tools[m.id]) this.tools[m.id].end(m.message);
        if (m.prompt) this.prompt = m.prompt;
        this.host.terminal(this);
        if (/^(memory|skill)_(save|delete)$/.test(m.message.name) && m.message.ok) this.host.learned(m.message.name);
        this.waitingNote();
        break;
    case "run": this.runScript(m); break;
    case "setting": this.setting(m); break;
    case "convert": this.convert(m); break;
    case "open": this.openFile(m); break;
    case "convert-stop":
    case "run-stop": if (this.scripts[m.id]) this.scripts[m.id].stop(); break;
    case "notice": this.notice(T.apply(null, [m.text].concat(m.args || []))); break;
    case "saved":
        this.id = m.session.id;
        this.title = m.session.title;
        this.host.saved(this, m.session);
        break;
    case "state": this.messages = m.messages; break;
    case "turn-end": this.finish(m.reason, m); break;
    case "shell-output": this.print(m.chunks); break;
    case "shell-end":
        this.prompt = m.prompt;
        this.shellBusy = false;
        this.host.terminal(this);
        break;
    case "complete": this.host.completed(this, m); break;
    }
    this.scroll();
};

Conversation.prototype.disconnected = function (reason) {
    if (this.shellBusy) {
        this.shellBusy = false;
        this.print([{s: "err", t: T(reason) + "\n"}]);
    }
    if (this.running) this.finish("error", {error: reason});
};

Conversation.prototype.finish = function (reason, m) {
    this.dropDraft();
    this.running = false;
    this.asking = 0;
    for (var id in this.tools) this.tools[id].abandon();
    if (this.compacting) {
        this.compacting = false;
        this.renderAll();
        if (reason === "error" || reason === "fatal") this.notice(T(m && m.error || T("Something went wrong")));
        this.host.changed(this);
        this.scroll();
        return;
    }
    if (reason === "error" || reason === "fatal") this.problem(T(m && m.error || T("Something went wrong")));
    else if (reason === "limit") this.notice(T("Paused after %1 steps. Say \"go on\" to continue.", m.steps));
    else if (reason === "stopped") this.notice(T("Stopped"));
    if (this.block) this.block.appendChild(this.footer());
    this.host.changed(this);
    this.host.finished(this, reason);
    this.scroll();
};

// ── Drawing ──────────────────────────────────────────────────────────────

Conversation.prototype.scroll = function () {
    if (this.follow) this.node.scrollTop = this.node.scrollHeight;
};

Conversation.prototype.renderAll = function () {
    var self = this, top = this.node.scrollTop;
    clear(this.list);
    this.block = this.waiting = this.draftStep = null;
    this.tools = {};
    this.messages.forEach(function (m, i) {
        if (m.role === "summary") {
            // between two turns, or in the middle of the agent's work
            var next = self.messages[i + 1];
            if (next ? next.role === "assistant" : self.running && !self.compacting) { self.add(summaryBox(m)); return; }
            if (self.block) self.block.appendChild(self.footer(i));
            self.block = null;
            self.list.appendChild(summaryBox(m));
        } else if (m.role === "user") {
            if (self.block) self.block.appendChild(self.footer(i));
            self.addUser(m, i);
        } else if (m.role === "assistant") {
            self.addAssistant(m);
            (m.tool_calls || []).forEach(function (c) {
                var args = {};
                try { args = JSON.parse(c["function"]["arguments"] || "{}"); } catch (e) { /* shown empty */ }
                self.toolStart({id: c.id, name: c["function"].name, args: args, mcp: serverOf(self.messages, i, c.id)});
            });
        } else if (self.tools[m.tool_call_id]) {
            self.tools[m.tool_call_id].end(m);
        }
    });
    if (this.block && !this.running) this.block.appendChild(this.footer());
    for (var id in this.tools) this.tools[id].abandon();
    if (!this.follow) this.node.scrollTop = top;
};

// The MCP server whose tool the message at i calls, kept with the result
function serverOf(messages, i, id) {
    while (++i < messages.length && messages[i].role === "tool") {
        if (messages[i].tool_call_id === id) return messages[i].extra && messages[i].extra.mcp;
    }
}

function summaryBox(m) {
    return el("details.summary", null, [
        el("summary", null, [icon("compact"), el("span", null, m.before && m.after ? T("Older messages were summed up: %1 tokens became %2", formatCount(m.before), formatCount(m.after)) : T("Older messages were summed up")), icon("chevron")]),
        el("div.summary-text", null, [el("p.hint", null, T("The model sees these notes in place of everything above.")), Markdown.render(m.content)])
    ]);
}

// The agent's side of a turn: thinking, text and tool cards in order
Conversation.prototype.agentBlock = function () {
    if (!this.block) {
        this.block = el("div.agent");
        this.list.appendChild(this.block);
    }
    return this.block;
};

Conversation.prototype.add = function (node) {
    this.dropWaiting();
    this.agentBlock().appendChild(node);
    return node;
};

Conversation.prototype.waitingNote = function (text) {
    this.dropWaiting();
    this.waiting = el("div.waiting", {role: "status"}, [el("span.dots", null, [el("i"), el("i"), el("i")]), el("span", null, text || (this.link.ready || this.block ? T("Thinking") : T("Starting")))]);
    this.agentBlock().appendChild(this.waiting);
};

Conversation.prototype.dropWaiting = function () {
    if (this.waiting) this.waiting.remove();
    this.waiting = null;
};

Conversation.prototype.addUser = function (m, index) {
    var self = this;
    this.block = null;
    var bubble = el("div.bubble");
    if (m.files && m.files.length) bubble.appendChild(el("div.files", null, m.files.map(function (f) { return fileChip(f); })));
    if (m.content) {
        var text = el("div.user-text", null, m.content);
        bubble.appendChild(text);
        // a pasted log should not push the answer off the page
        if (m.content.length > 1500 || m.content.split("\n").length > 18) {
            text.classList.add("folded");
            bubble.appendChild(el("button.link", {type: "button", onclick: function () {
                this.textContent = text.classList.toggle("folded") ? T("Show all") : T("Show less");
            }}, T("Show all")));
        }
    }
    var row = el("div.user", null, [bubble, el("div.actions", null, [
        copyButton(function () { return m.content; }),
        el("button.quiet", {type: "button", title: T("Edit and ask again"), "aria-label": T("Edit and ask again"), onclick: function () { self.edit(row, m, index); }}, icon("edit"))
    ])]);
    this.list.appendChild(row);
};

Conversation.prototype.edit = function (row, m, index) {
    var self = this;
    if (this.running) return;
    var box = el("textarea", {value: m.content, "aria-label": T("Message")});
    var form = el("form.edit", {onsubmit: function (e) {
        e.preventDefault();
        if (box.value.trim() || m.files) self.ask(box.value, m.files, index);
    }}, [box, el("div.row", null, [
        el("span.hint", null, T("What follows this message is replaced.")),
        el("button.button", {type: "button", onclick: function () { form.replaceWith(row); }}, T("Cancel")),
        el("button.button.primary", {type: "submit"}, T("Ask again"))
    ])]);
    row.replaceWith(form);
    autoGrow(box);
    box.focus();
};

function thinkingBox(open) {
    var body = el("div.thinking-text"), label = el("span", null, open ? T("Thinking") : T("Thought process"));
    var node = el("details.thinking", open ? {open: true} : null, [el("summary", null, [icon("think"), label, icon("chevron")]), body]);
    return {node: node, body: body, label: label};
}

// The step that is being written right now. The finished message replaces it.
Conversation.prototype.live = function () {
    if (this.draftStep) return this.draftStep;
    var self = this, node = this.add(el("div.step")), think = null, text = null, raw = "", timer = 0, tools = {};
    function draw() {
        timer = 0;
        if (text) clear(text).appendChild(Markdown.render(raw));
        self.scroll();
    }
    this.draftStep = {
        node: node,
        think: function (t) {
            if (!think) { think = thinkingBox(true); node.appendChild(think.node); }
            think.body.appendChild(document.createTextNode(t));
            think.body.scrollTop = think.body.scrollHeight;
        },
        say: function (t) {
            if (!text) {
                if (think) { think.node.open = false; think.label.textContent = T("Thought process"); }
                text = el("div.text");
                node.appendChild(text);
            }
            raw += t;
            // drawing anew gets slower with the length, so do it less often
            if (!timer) timer = setTimeout(draw, Math.min(400, 40 + raw.length / 100));
        },
        tool: function (d) {
            var t = tools[d.index];
            if (!t) {
                t = tools[d.index] = {size: 0, name: "", note: el("span")};
                node.appendChild(el("div.waiting", null, [el("span.dots", null, [el("i"), el("i"), el("i")]), t.note]));
            }
            if (d.name) t.name = d.name;
            t.size += (d.text || "").length;
            t.note.textContent = T(TOOL_DRAFTS[t.name] || T("Preparing a tool")) + (t.size > 400 ? " " + T("(%1 characters)", formatCount(t.size)) : "");
        },
        drop: function () { clearTimeout(timer); node.remove(); }
    };
    return this.draftStep;
};

var TOOL_DRAFTS = {
    bash: "Writing a command", run_agi: "Writing a script", write_file: "Writing a file", edit_file: "Editing a file",
    skill_save: "Writing a skill", memory_save: "Writing a memory"
};

Conversation.prototype.dropDraft = function () {
    this.dropWaiting();
    if (this.draftStep) this.draftStep.drop();
    this.draftStep = null;
};

Conversation.prototype.addAssistant = function (m) {
    if (m.reasoning) {
        var t = thinkingBox(false);
        t.body.textContent = m.reasoning;
        this.add(t.node);
    }
    if (m.content && m.content.trim()) this.add(el("div.text", null, Markdown.render(m.content)));
    if (m.cut) this.notice(T("The answer was cut off at the model's length limit."));
};

Conversation.prototype.notice = function (text) { this.add(el("div.notice", null, text)); };

Conversation.prototype.problem = function (text) {
    var self = this, last = lastUser(this.messages);
    this.add(el("div.problem", {role: "alert"}, [icon("warning"), el("div", null, text), last < 0 ? null :
        el("button.button", {type: "button", onclick: function () {
            var m = self.messages[last];
            self.ask(m.content, m.files, last);
        }}, T("Try again"))]));
};

function lastUser(messages) {
    for (var i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return i;
    return -1;
}

// Below a finished turn; end is the index behind its last message
Conversation.prototype.footer = function (end) {
    var self = this, from, usage = 0, ms = 0, model = "", out = 0, texts = [];
    if (end === undefined) end = this.messages.length;
    from = lastUser(this.messages.slice(0, end));
    this.messages.slice(from + 1, end).forEach(function (m) {
        if (m.role !== "assistant") return;
        if (m.content) texts.push(m.content);
        if (m.usage) { usage += m.usage.total_tokens || 0; out += m.usage.completion_tokens || 0; }
        ms += m.ms || 0;
        model = m.model || model;
    });
    var facts = [model, ms ? formatTime(ms) : "", usage ? T("%1 tokens", formatCount(usage)) : ""].filter(Boolean).join("  ");
    return el("div.footer", null, [
        texts.length ? copyButton(function () { return texts.join("\n\n"); }) : null,
        from >= 0 ? el("button.quiet", {type: "button", title: T("Answer again"), "aria-label": T("Answer again"), onclick: function () {
            var m = self.messages[from];
            if (m) self.ask(m.content, m.files, from);
        }}, icon("retry")) : null,
        el("span", {title: out ? T("%1 tokens written", formatCount(out)) : null}, facts)
    ]);
};

// ── Tools ────────────────────────────────────────────────────────────────

Conversation.prototype.toolStart = function (m) {
    var card = new ToolCard(this, m);
    this.tools[m.id] = card;
    this.add(card.node);
};

Conversation.prototype.approval = function (m) {
    var self = this, card = this.tools[m.id];
    if (!card) return;
    this.asking++;
    card.ask(m, function (choice) {
        self.asking--;
        self.link.send({type: "approve", id: m.id, choice: choice});
        self.host.changed(self);
    });
    this.host.changed(this);
    this.host.needsUser(this);
};

// Work of this page for a tool: a script or a document
Conversation.prototype.job = function (m, job, answer) {
    var self = this;
    this.scripts[m.id] = job;
    job.promise.then(function (result) {
        delete self.scripts[m.id];
        if (self.running && self.link.ready) self.link.send({type: answer, id: m.id, result: result});
    });
};

Conversation.prototype.runScript = function (m) {
    var card = this.tools[m.tool];
    this.job(m, runAgi(m.script, m.args, function (percent) { if (card) card.progress(percent); }), "run-result");
};

Conversation.prototype.convert = function (m) { this.job(m, convertDocument(m.request), "convert-result"); };

// For the tool open_file, or "open" in the terminal
Conversation.prototype.openFile = function (m) {
    var self = this;
    ao_module_openFile(m.path, function (r) {
        if (self.link.ready) self.link.send({type: "open-result", id: m.id, result: r});
    });
};

Conversation.prototype.setting = function (m) {
    var self = this, card = this.tools[m.tool];
    settingRequest(m.request, function (secret) { if (card) card.secret(secret); }).then(function (result) {
        if (self.running && self.link.ready) self.link.send({type: "setting-result", id: m.id, result: result});
    });
};

var TOOL_LOOKS = {
    settings_docs: {icon: "book", title: function () { return T("Look up the system settings"); }},
    settings_read: {icon: "settings", title: function (a) { return T("Read the settings: %1", T(AgentSettings.area(a.action) || String(a.action || ""))); }},
    settings_change: {icon: "settings", title: function (a) { return T(AgentSettings.title(a.action) || T("Change a setting")); }},
    settings_open: {icon: "settings", title: function (a) { return T("Open the settings page %1", String(a.page || "")); }},
    web_search: {icon: "search", title: function (a) { return T("Search for %1", String(a.query || "")); }},
    convert_document: {icon: "file", title: function (a) { return T("Convert %1 to %2", base(a.path), String(extension(a.output)).toUpperCase()); }},
    skill_run: {icon: "skill", title: function (a) { return T("Run %1", (a.name || "") + (a.file ? " (" + a.file + ")" : "")); }},
    web_fetch: {icon: "globe", title: function (a) { return T("Read %1", String(a.url || "").replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "")); }},
    bash: {icon: "terminal", title: function (a) { return firstLine(a.command); }, code: true},
    read_file: {icon: "file", title: function (a) { return T("Read %1", base(a.path)); }},
    write_file: {icon: "file", title: function (a) { return T("Write %1", base(a.path)); }},
    edit_file: {icon: "edit", title: function (a) { return T("Edit %1", base(a.path)); }},
    open_file: {icon: "file", title: function (a) { return T("Open %1", base(a.path)); }},
    agi_docs: {icon: "book", title: function (a) { return a.library || a.search ? T("Look up %1", a.library || a.search) : T("Look up the AGI libraries"); }},
    run_agi: {icon: "code", title: function (a) { return a.purpose || T("Run an AGI script"); }},
    memory_save: {icon: "memory", title: function (a) { return T("Remember: %1", a.description || a.name || ""); }},
    memory_read: {icon: "memory", title: function (a) { return T("Recall %1", a.name || ""); }},
    memory_delete: {icon: "memory", title: function (a) { return T("Forget %1", a.name || ""); }},
    skill_read: {icon: "skill", title: function (a) { return T("Use the skill %1", (a.name || "") + (a.file ? " (" + a.file + ")" : "")); }},
    skill_save: {icon: "skill", title: function (a) { return T("Save the skill %1", a.name || ""); }}
};

var QUESTIONS = {
    bash: "Run this command?", run_agi: "Run this script?", write_file: "Write this file?", edit_file: "Make this change?",
    skill_save: "Save this skill?", memory_delete: "Delete this memory?", settings_change: "Change this setting?",
    web_fetch: "Read this page?", convert_document: "Write this document?", skill_run: "Run this script?"
};

var SESSION_LABELS = {
    bash: "Allow all commands here", run_agi: "Allow all scripts here", write_file: "Allow writing files here", edit_file: "Allow all edits here",
    settings_change: "Allow changes to my own settings here", convert_document: "Allow writing files here", skill_run: "Allow scripts of skills here"
};

function ToolCard(conv, m) {
    var look = m.mcp ? {icon: "plug", title: function () { return m.mcp.server + ": " + m.mcp.title; }} :
        TOOL_LOOKS[m.name] || {icon: "code", title: function () { return m.name; }};
    this.conv = conv;
    this.mcp = m.mcp || null;       // {server, title} for a tool of an MCP server
    this.name = m.name;
    this.args = m.args || {};
    this.mark = el("span.mark.busy");
    var title = look.title(this.args) || m.name;
    this.body = el("div.card-body");
    this.node = el("details.card", null, [
        el("summary", null, [icon(look.icon), el(look.code ? "code.title" : "span.title", {title: title}, title), this.mark, icon("chevron")]),
        this.body
    ]);
    this.input();
}

ToolCard.prototype.input = function () {
    var a = this.args, b = this.body;
    function path() { b.appendChild(el("div.path", null, a.path || "")); }
    if (this.mcp) { b.appendChild(argList(a)); return; }
    switch (this.name) {
    case "bash": b.appendChild(Markdown.codeBlock(String(a.command || ""), "sh")); break;
    case "run_agi": this.script(); break;
    case "write_file": path(); b.appendChild(Markdown.codeBlock(String(a.content || ""), extension(a.path))); break;
    case "edit_file":
        path();
        b.appendChild(el("pre.diff", null, diffLines(String(a.old_text || ""), "-").concat(diffLines(String(a.new_text || ""), "+"))));
        break;
    case "read_file":
    case "open_file": path(); break;
    case "convert_document": b.appendChild(argList({path: a.path, output: a.output})); break;
    case "skill_run": b.appendChild(argList(typeof a.args === "object" && a.args || {})); break;
    case "web_search":
        // these words go to another company
        b.appendChild(el("div.path", null, T("DuckDuckGo: %1", String(a.query || ""))));
        break;
    case "web_fetch":
        // the whole address, since it may carry something
        b.appendChild(/^https?:\/\//i.test(a.url) ? el("a.path", {href: a.url, target: "_blank", rel: "noopener noreferrer"}, a.url) : el("div.path", null, String(a.url || "")));
        break;
    case "settings_read":
    case "settings_change":
        var list = argList(AgentSettings.argsOf(a));
        list.insertBefore(el("dd", null, String(a.action || "")), list.firstChild);
        list.insertBefore(el("dt", null, T("Action")), list.firstChild);
        b.appendChild(list);
        break;
    case "memory_save": b.appendChild(el("div.text", null, Markdown.render(a.content || ""))); break;
    case "skill_save":
        b.appendChild(el("div.text", null, Markdown.render(a.instructions || "")));
        (Array.isArray(a.files) ? a.files : []).forEach(function (f) {
            b.appendChild(el("div.path", null, f.name || ""));
            b.appendChild(Markdown.codeBlock(String(f.content || ""), extension(f.name)));
        });
        break;
    }
};

// How far a conversion is
ToolCard.prototype.progress = function (percent) {
    if (this.done) return;
    if (!this.percent) {
        this.percent = el("span.percent");
        this.mark.before(this.percent);
    }
    this.percent.textContent = Math.floor(percent) + "%";
};

function argList(values) {
    return el("dl.args", null, Object.keys(values).reduce(function (all, k) {
        var v = values[k];
        return all.concat([el("dt", null, k), el("dd", null, typeof v === "string" ? v : Array.isArray(v) ? v.join("\n") : JSON.stringify(v))]);
    }, []));
}

// The script of run_agi can be changed and run by hand. Such a run is the
// user's own: the agent does not see its result.
ToolCard.prototype.script = function () {
    var self = this, source = String(this.args.script || ""), shown = Markdown.codeBlock(source, "js");
    var box = el("textarea.source", {value: source, spellcheck: "false", "aria-label": T("Script"), hidden: true});
    var result = el("div"), job = null;
    var run = el("button.button", {type: "button", onclick: function () {
        if (job) { job.stop(); return; }
        clear(result).appendChild(el("div.notice", null, T("Running")));
        clear(run).appendChild(document.createTextNode(T("Stop")));
        job = runAgi(box.hidden ? source : box.value);
        job.promise.then(function (r) {
            job = null;
            clear(run).appendChild(document.createTextNode(T("Run again")));
            clear(result);
            showScriptResult(result, r);
        });
    }}, T("Run again"));
    var edit = el("button.button", {type: "button", onclick: function () {
        box.hidden = !box.hidden;
        shown.hidden = !box.hidden;
        edit.textContent = box.hidden ? T("Edit") : T("Discard changes");
        if (box.hidden) box.value = source; else { box.style.height = Math.min(420, box.scrollHeight + 4) + "px"; box.focus(); }
    }}, T("Edit"));
    this.byHand = el("div.row", {hidden: true}, [edit, run]);
    this.body.appendChild(shown);
    this.body.appendChild(box);
    this.after = function () { self.byHand.hidden = false; self.body.appendChild(self.byHand); self.body.appendChild(result); };
};

function showScriptResult(into, r) {
    if (r.output) into.appendChild(el("pre.output", null, r.output));
    if (r.logs && r.logs.length) into.appendChild(el("pre.output.dim", null, r.logs.join("\n")));
    if (r.error) into.appendChild(el("pre.output.err", null, r.errorMsg));
    if (r.files && r.files.length) into.appendChild(el("div.files", null, r.files.map(function (f) { return fileChip(f); })));
    if (!into.firstChild) into.appendChild(el("div.notice", null, T("No output")));
}

ToolCard.prototype.ask = function (m, answer) {
    var self = this;
    this.node.open = true;
    this.mark.className = "mark ask";
    function button(cls, label, choice) {
        return el(cls, {type: "button", onclick: function () {
            self.question.remove();
            self.question = null;
            self.mark.className = "mark busy";
            self.node.open = self.name === "bash";
            answer(choice);
        }}, label);
    }
    this.question = el("div.question", {role: "group", "aria-label": T("Permission")}, [
        el("div", null, m.local ? T("Read this page in your own network?") : this.mcp ? T("Let %1 do this?", this.mcp.server) : T(QUESTIONS[this.name] || T("Allow this?"))),
        el("div.row", null, [
            button("button.button", T("Don't allow"), "deny"),
            m.always ? null : button("button.button", m.site ? T("Allow %1 here", m.site) : this.mcp ? T("Allow this tool here") : T(SESSION_LABELS[this.name] || T("Always allow here")), "session"),
            button("button.button.primary", T("Allow once"), "once")
        ])
    ]);
    this.body.appendChild(this.question);
};

// Output while the command runs
ToolCard.prototype.output = function (chunks) {
    if (!this.out) {
        this.out = el("pre.output");
        this.body.appendChild(this.out);
        this.node.open = true;
    }
    appendChunks(this.out, chunks, 40000);
    this.out.scrollTop = this.out.scrollHeight;
};

ToolCard.prototype.end = function (m) {
    this.done = true;
    if (this.question) this.question.remove();
    this.mark.className = "mark " + (m.ok ? "ok" : m.denied ? "denied" : "bad");
    clear(this.mark).appendChild(icon(m.ok ? "check" : "cross"));
    this.mark.title = m.ok ? T("Done") : m.denied ? T("Not allowed") : T("Failed");
    if (this.out) this.out.remove();
    if (this.percent) this.percent.remove();
    this.node.open = false;
    if (m.extra && m.extra.results && m.extra.results.length) {
        this.body.appendChild(el("ul.results", null, m.extra.results.map(function (r) {
            var safe = /^https?:\/\//i.test(r.url);
            return el("li", null, [safe ? el("a", {href: r.url, target: "_blank", rel: "noopener noreferrer"}, r.title || r.url) : r.title, el("small", null, r.url)]);
        })));
    } else if (m.content && !/^(memory_save|skill_save)$/.test(this.name)) {
        this.body.appendChild(el(m.ok || this.name === "bash" ? "pre.output" : "pre.output.err", null, m.content));
    }
    if (m.extra && m.extra.files && m.extra.files.length) {
        // files for the user are worth seeing without opening the card
        var chips = el("div.files", null, m.extra.files.map(function (f) { return fileChip(f); }));
        this.node.after(chips);
    }
    if (m.extra && m.extra.page) {
        var page = m.extra.page;
        this.node.after(el("div", null, el("button.button", {type: "button", onclick: function () { ao_module_openSetting(page.group, page.name); }}, T("Open %1", page.name))));
    }
    if (m.extra && m.extra.open) {
        // to open it again, or when the browser did not allow it
        var path = String(m.extra.open);
        this.node.after(el("div", null, el("button.button", {type: "button", onclick: function () { ao_module_openFile(path); }}, T("Open %1", base(path)))));
    }
    if (this.after) this.after();
};

// A password for the user. It is not part of the conversation: neither the
// model nor the saved chat has it.
ToolCard.prototype.secret = function (text) {
    this.node.after(el("div.secret", {role: "alert"}, [
        el("div", null, this.args && AgentSettings.argsOf(this.args).username ? T("Password of %1", AgentSettings.argsOf(this.args).username) : T("New password")),
        el("div.row", null, [el("code", null, text), copyButton(function () { return text; })]),
        el("p", null, T("Copy it now. It is shown only once, and the AI cannot see it."))
    ]));
};

// The turn ended without a result for this call
ToolCard.prototype.abandon = function () {
    if (this.done) return;
    this.done = true;
    if (this.question) this.question.remove();
    this.mark.className = "mark denied";
    clear(this.mark).appendChild(icon("cross"));
};

// ── Terminal panel ───────────────────────────────────────────────────────

Conversation.prototype.print = function (chunks) {
    var self = this;
    chunks.forEach(function (c) { self.lines.push(c); });
    if (this.lines.length > 2000) this.lines.splice(0, this.lines.length - 1500);
    this.host.terminal(this, chunks);
};

Conversation.prototype.printCommand = function (line) { this.print([{s: "cmd", p: this.prompt, t: String(line || "") + "\n"}]); };

Conversation.prototype.shell = function (line) {
    this.printCommand(line);
    if (!line.trim()) return;
    this.shellBusy = true;
    this.host.terminal(this);
    this.link.send({type: "shell", line: line});
};

function appendChunks(pre, chunks, max) {
    chunks.forEach(function (c) {
        if (c.s === "cmd") pre.appendChild(el("span.prompt", null, c.p + " $ "));
        pre.appendChild(c.s === "err" ? el("span.err", null, c.t) : c.s === "cmd" ? el("span.cmd", null, c.t) : document.createTextNode(c.t));
    });
    var size = pre.textContent.length;
    while (size > max && pre.childNodes.length > 1) {
        size -= pre.firstChild.textContent.length;
        pre.removeChild(pre.firstChild);
    }
}

// ── Small things ─────────────────────────────────────────────────────────

function base(path) { return String(path || "").replace(/\/+$/, "").split("/").pop() || String(path || T("a file")); }
function extension(path) { var m = /\.([a-z0-9]+)$/i.exec(String(path || "")); return m ? m[1].replace(/^agi$/i, "js") : ""; }
function firstLine(s) { var l = String(s || "").trim().split("\n"); return l[0] + (l.length > 1 ? " ..." : ""); }
function formatCount(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 10000 ? Math.round(n / 1000) + "k" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n); }
function formatTime(ms) { var s = Math.round(ms / 1000); return s < 60 ? T("%1 s", Math.max(1, s)) : T("%1 min %2 s", Math.floor(s / 60), s % 60); }
function formatSize(n) { return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB"; }

function diffLines(text, sign) {
    return text === "" ? [] : text.split("\n").map(function (l) { return el(sign === "+" ? "span.added" : "span.removed", null, sign + " " + l + "\n"); });
}

var IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

function mediaURL(path, download) { return "../media/" + (download ? "download/" : "") + "?file=" + encodeURIComponent(path); }

// A file of a message or an answer; remove is given for the composer
function fileChip(f, remove) {
    var gone = f.exists === false, name = f.name || base(f.path);
    var face = IMAGE.test(name) && !gone && !f.busy ? el("img", {src: mediaURL(f.path), alt: "", loading: "lazy", onerror: function () { this.replaceWith(icon("file")); }}) : icon("file");
    return el(gone ? "span.chip.gone" : "span.chip", {title: f.path}, [
        el("button.face", {type: "button", disabled: gone || f.busy, onclick: function () { showServerFile(f.path); }}, [
            face, el("span", null, name), f.busy ? el("small", null, f.busy) : gone ? el("small", null, T("missing")) : f.size ? el("small", null, formatSize(f.size)) : null
        ]),
        remove ? el("button.quiet", {type: "button", title: T("Remove"), "aria-label": T("Remove %1", name), onclick: remove}, icon("cross")) :
            gone ? null : el("a.quiet", {href: mediaURL(f.path, true), title: T("Download"), "aria-label": T("Download %1", name)}, icon("download"))
    ]);
}

function openServerPath(path) {
    if (/\/$/.test(path)) ao_module_openPath(path);
    else showServerFile(path);
}

// Shows a file in the File Manager
function showServerFile(path) {
    var cut = path.lastIndexOf("/");
    ao_module_openPath(path.substring(0, cut) || path, path.substring(cut + 1));
}

function autoGrow(box, max) {
    function fit() {
        box.style.height = "auto";
        if (!box.offsetParent) return;      // hidden, there is nothing to measure
        box.style.height = Math.min(max || 360, box.scrollHeight + 2) + "px";
    }
    box.addEventListener("input", fit);
    setTimeout(fit, 0);
    return fit;
}
