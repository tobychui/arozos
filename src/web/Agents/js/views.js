/*
    Agents: skills, memory and settings
*/

var Views = (function () {
    var main;       // where a view is drawn

    function page(title, intro, actions) {
        var body = el("div.page-body");
        clear(main).appendChild(el("div.scroller", null, el("div.page", null, [
            el("div.page-head", null, [el("h1", null, title), el("span.grow")].concat(actions || [])),
            intro ? el("p.intro", null, intro) : null, body
        ])));
        return body;
    }

    function failed(e) { toast(T(e.message)); }

    function field(label, control, hint) {
        return el("label.field", null, [el("span", null, label), control, hint ? el("small", null, hint) : null]);
    }

    // ── Memory

    function memory() {
        var body = page(T("Memory"), T("What the agent remembers between conversations. It adds to this on its own, and never sees it in a private chat."), [
            el("button.button.primary", {type: "button", onclick: function () { memoryForm(null); }}, [icon("plus"), T("Add")])
        ]);
        api("memories").then(function (r) {
            if (!r.memories.length) { body.appendChild(el("p.empty", null, T("Nothing yet. Tell the agent about something it should remember, such as how you like your files named."))); return; }
            body.appendChild(el("div.list", null, r.memories.map(function (m) {
                return el("div.item", null, [
                    el("button.item-main", {type: "button", onclick: function () {
                        api("memory", {id: m.id}).then(function (r) { memoryForm(r.memory); }).catch(failed);
                    }}, [el("strong", null, m.name), el("span", null, m.description)]),
                    el("button.quiet", {type: "button", title: T("Delete"), "aria-label": T("Delete %1", m.name), onclick: function () {
                        ssConfirm({title: T("Delete this memory?"), text: m.description || m.name, cancelLabel: T("Cancel"), confirmLabel: T("Delete"), danger: true}, function () {
                            api("delete-memory", {id: m.id}).then(memory).catch(failed);
                        });
                    }}, icon("trash"))
                ]);
            })));
        }).catch(failed);
    }

    function memoryForm(m) {
        var body = page(m ? T("Edit memory") : T("New memory")), name = el("input", {type: "text", value: m ? m.name : "", required: true, maxlength: 80}),
            description = el("input", {type: "text", value: m ? m.description : "", maxlength: 400}),
            content = el("textarea", {value: m ? m.content : "", required: true, rows: 10});
        body.appendChild(form([
            field(T("Name"), name),
            field(T("Description"), description, T("One line. The agent sees this in every conversation and reads the rest when it matters.")),
            field(T("What to remember"), content)
        ], memory, function () {
            return api("save-memory", {id: m ? m.id : undefined, name: name.value, description: description.value, content: content.value}).then(memory);
        }));
        name.focus();
    }

    function form(fields, cancel, save, more) {
        var ok = el("button.button.primary", {type: "submit"}, T("Save"));
        return el("form.form", {onsubmit: function (e) {
            e.preventDefault();
            ok.disabled = true;
            save().catch(function (err) { ok.disabled = false; failed(err); });
        }}, fields.concat([el("div.row", null, [more || null, el("span.grow"), el("button.button", {type: "button", onclick: cancel}, T("Cancel")), ok])]));
    }

    // ── Skills

    function skills() {
        var body = page(T("Skills"), T("Ways of working the agent can use again: instructions, with scripts or templates if needed. Ask it to save one after a job went well, or write one yourself."), [
            el("button.button.primary", {type: "button", onclick: function () { skillForm(null); }}, [icon("plus"), T("Add")])
        ]);
        api("skills").then(function (r) {
            App.setSkills(r.skills);
            if (!r.skills.length) { body.appendChild(el("p.empty", null, T("No skills yet."))); return; }
            body.appendChild(el("div.list", null, r.skills.map(function (k) {
                return el("div.item", null, [
                    el("button.item-main", {type: "button", onclick: function () {
                        api("skill", {id: k.id}).then(function (r) { skillForm(r.skill); }).catch(failed);
                    }}, [el("strong", null, [App.skillText(k, "name"), k.builtin ? el("span.badge", null, T("Built in")) : null]), el("span", null, App.skillText(k, "description"))]),
                    toggle(k.enabled, T("Use %1 in new chats", App.skillText(k, "name")), function (on) {
                        return api("enable-skill", {id: k.id, enabled: on}).then(function (r) { App.setSkills(r.skills); });
                    })
                ]);
            })));
        }).catch(failed);
    }

    function toggle(on, label, change) {
        var box = el("input", {type: "checkbox", checked: on, "aria-label": label, onchange: function () {
            var p = change(box.checked);
            if (p) p.catch(function (e) { box.checked = !box.checked; failed(e); });
        }});
        return el("span.switch", {title: label}, [box, el("i")]);
    }

    function skillForm(k) {
        var remove = k && !k.builtin ? el("button.button.danger", {type: "button", onclick: function () {
            ssConfirm({title: T("Delete this skill?"), text: k.replaces ? T("Your version is removed. The one that comes with the app is used again.") : T("\"%1\" and its files are removed.", k.name), cancelLabel: T("Cancel"), confirmLabel: T("Delete"), danger: true}, function () {
                api("delete-skill", {id: k.id}).then(skills).catch(failed);
            });
        }}, T("Delete")) : null;
        var body = page(k ? T("Edit skill") : T("New skill"), k && k.builtin ? T("This skill comes with the app. Saving it makes a version of your own.") : ""), name = el("input", {type: "text", value: k ? k.name : "", required: true, maxlength: 80}),
            description = el("input", {type: "text", value: k ? k.description : "", required: true, maxlength: 400}),
            content = el("textarea", {value: k ? k.content : "", required: true, rows: 14}),
            files = el("div.skill-files"), removed = [];
        function addFile(f) {
            var fname = el("input", {type: "text", value: f.name, placeholder: T("File name, such as resize.agi"), "aria-label": T("File name"), required: true});
            var text = f.content === null ? null : el("textarea.source", {value: f.content, rows: 8, spellcheck: "false", "aria-label": T("Content")});
            var row = el("div.skill-file", null, [el("div.row", null, [fname, el("button.quiet", {type: "button", title: T("Remove"), "aria-label": T("Remove the file"), onclick: function () {
                if (f.stored) removed.push(f.stored);
                row.remove();
            }}, icon("trash"))]), text || el("small", null, T("This file cannot be shown here and is left as it is."))]);
            row.get = function () {
                if (!text) return null;
                if (f.stored && f.stored !== fname.value) removed.push(f.stored);
                return {name: fname.value.trim(), content: text.value};
            };
            if (!text) fname.disabled = true;
            files.appendChild(row);
        }
        (k ? k.files : []).forEach(function (f) { addFile({name: f.name, content: f.content, stored: f.name}); });
        body.appendChild(form([
            field(T("Name"), name),
            field(T("Description"), description, T("What it does and when to use it. The agent picks skills by this line.")),
            field(T("Instructions"), content, T("Markdown. Mention the files below by name.")),
            el("div.field", null, [el("span", null, T("Files")), files, el("div", null, el("button.button", {type: "button", onclick: function () { addFile({name: "", content: ""}); }}, [icon("plus"), T("Add a file")]))])
        ], skills, function () {
            var list = [].map.call(files.children, function (row) { return row.get(); }).filter(Boolean);
            removed.forEach(function (n) { if (!list.some(function (f) { return f.name === n; })) list.push({name: n, content: null}); });
            return api("save-skill", {id: k ? k.id : undefined, name: name.value, description: description.value, content: content.value, files: list}).then(skills);
        }, remove));
        name.focus();
    }

    // ── Settings

    var EFFORT_TEXT = {"": "Model's default", none: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Very high", max: "Maximum"};

    function settings() {
        var s = App.settings, body = page(T("Settings"));
        function save(change) {
            return api("save-settings", {settings: change}).then(function (r) { App.setSettings(r.settings); s = r.settings; if ("model" in change) sizes(); });
        }
        // a number that may be left out
        function amount(value, least, step, hint, change) {
            var box = el("input", {type: "number", min: least, step: step, value: value || "", placeholder: hint, onchange: function () {
                var n = parseInt(box.value, 10);
                save(change(n > 0 ? n : null)).then(function () { toast(T("Saved")); sizes(); }).catch(failed);
            }});
            return box;
        }
        function choice(key, options, get) {
            return el("select", {onchange: function () { var c = {}; c[key] = get ? get(this.value) : this.value; save(c).catch(failed); }},
                options.map(function (o) { return el("option", {value: o[0], selected: String(s[key] === null ? "" : s[key]) === String(o[0])}, o[1]); }));
        }
        // how much the chosen model takes in, and who says so
        function modelName() { return s.model || App.models.fallback; }
        var known = el("small", null, " ");
        var compactAt = amount(s.compactAt, 4000, 1000, T("Automatic"), function (n) { return {compactAt: n}; });
        var contextSize = amount(null, 1000, 1000, "", function (n) {
            var all = Object.assign({}, s.contextSizes);
            if (n) all[modelName()] = n; else delete all[modelName()];
            return {contextSizes: all};
        });
        function sizes() {
            var name = modelName();
            compactAt.value = s.compactAt || "";
            contextSize.value = s.contextSizes[name] || "";
            contextSize.disabled = !name;
            if (!name) return;
            api("context", {model: name}).then(function (r) {
                if (name !== modelName()) return;
                var n = Number(r.context.tokens).toLocaleString();
                contextSize.placeholder = String(r.context.tokens);
                known.textContent = r.context.source === "server" ? T("The AI server says %1 has room for %2 tokens. Enter a number to use another one.", name, n) :
                    r.context.source === "list" ? T("%1 has room for %2 tokens, by the list of the app. Enter a number to use another one.", name, n) :
                    T("Nobody says how much room %1 has, so %2 tokens are assumed. Enter the number if you know it.", name, n);
            }).catch(function () { /* the field works without */ });
        }
        var instructions = el("textarea", {value: s.instructions, rows: 6, maxlength: 20000, placeholder: T("For example: answer in Traditional Chinese, and keep photos in user:/Photo by year."),
            onchange: function () { save({instructions: this.value}).then(function () { toast(T("Saved")); }).catch(failed); }});
        var servers = App.servers ? el("div.form") : null;
        if (servers) {
            drawServers(servers);
            // they may have been changed in System Settings since
            api("servers").then(function (r) { App.setServers(r.servers); drawServers(servers); }).catch(function () { /* the known ones will do */ });
        }
        body.appendChild(el("div.form", null, [
            el("h2", null, T("New chats")),
            field(T("Model"), choice("model", [["", App.serverDefault()]].concat(App.models.list.map(function (m) { return [m, m]; }))),
                App.models.error ? T("The AI server did not list its models: %1", App.models.error) : ""),
            field(T("Thinking"), choice("effort", Object.keys(EFFORT_TEXT).map(function (k) { return [k, T(EFFORT_TEXT[k])]; }))),
            field(T("Permission"), choice("mode", [["ask", T("Ask before changing anything")], ["auto", T("Run everything without asking")], ["chat", T("Chat only, no tools")]])),
            el("div.field.line", null, [el("span", null, [T("Use memory"), el("small", null, T("Read and add to what is remembered between chats."))]),
                toggle(s.useMemory, T("Use memory"), function (on) { return save({useMemory: on}); })]),
            el("div.field.line", null, [el("span", null, [T("Search the web"), el("small", null, T("With DuckDuckGo, which then sees what the agent searches for."))]),
                toggle(s.webSearch, T("Search the web"), function (on) { return save({webSearch: on}); })]),
            field(T("Instructions"), instructions, T("Added to every chat, private ones too.")),
            servers,
            el("h2", null, T("Appearance")),
            field(T("Theme"), el("select", {onchange: function () { App.setTheme(this.value); }}, [["", T("Same as the desktop")], ["light", T("Light")], ["dark", T("Dark")]].map(function (o) {
                return el("option", {value: o[0], selected: App.theme === o[0]}, o[1]);
            }))),
            el("h2", null, T("Long chats")),
            el("div.field.line", null, [el("span", null, [T("Compact long chats"), el("small", null, T("Before a chat gets too long for the model, its older messages are summed up. You still see all of them."))]),
                toggle(s.autoCompact, T("Compact long chats"), function (on) { return save({autoCompact: on}); })]),
            field(T("Compact at (tokens)"), compactAt, T("Empty: at 80% of what the model has room for. Smaller is cheaper and faster, larger remembers more word for word.")),
            el("label.field", null, [el("span", null, T("Room of the model (tokens)")), contextSize, known]),
            el("h2", null, T("Limits")),
            field(T("Steps before it pauses"), el("input", {type: "number", min: 1, max: 200, value: s.maxSteps, onchange: function () {
                var box = this;
                save({maxSteps: parseInt(box.value, 10) || 40}).then(function () { box.value = s.maxSteps; }).catch(failed);
            }}), T("One step is one answer of the model, with the tools it calls.")),
            field(T("Temperature"), el("input", {type: "number", min: 0, max: 2, step: 0.1, value: s.temperature === null ? "" : s.temperature, placeholder: T("Model's default"), onchange: function () {
                save({temperature: this.value === "" ? null : Number(this.value)}).catch(failed);
            }}), T("Leave it empty unless you know the model takes it.")),
            App.admin ? el("h2", null, T("AI server")) : null,
            App.admin ? el("p", null, [T("The address, key and prices are set for the whole server."), " ", el("button.link", {type: "button", onclick: function () { ao_module_openSetting("AInteg", "AI Model"); }}, T("Open AI Model settings"))]) : null
        ].concat(oldChats())));
        sizes();
    }

    // Which MCP servers a new chat uses. The same switches are in System Settings
    function drawServers(into) {
        clear(into).appendChild(el("h2", null, T("MCP servers")));
        into.appendChild(el("p", null, [App.servers.length ? T("New chats use the servers that are on here. Each chat can choose others below its message box, and private chats begin without any.") :
            T("MCP servers give the agent more tools, such as those of a ticket system or a smart home. There are none yet."), " ",
            el("button.link", {type: "button", onclick: App.openServerSettings}, App.servers.length ? T("Manage MCP servers") : T("Add an MCP server"))]));
        App.servers.forEach(function (s) {
            into.appendChild(el("div.field.line", null, [el("span", null, [s.name, s.description ? el("small", null, s.description) : null]),
                toggle(s.enabled, s.name, function (on) {
                    return api("enable-server", {id: s.id, enabled: on}).then(function (r) { App.setServers(r.servers); });
                })]));
        });
    }

    // The AI Chat app kept its conversations in this browser
    function oldChats() {
        var old = [];
        try { old = (JSON.parse(localStorage.getItem("aichat_state_v1")) || {}).conversations || []; } catch (e) { old = []; }
        old = old.filter(function (c) { return c && c.messages && c.messages.length; });
        if (!old.length) return [];
        var b = el("button.button", {type: "button", onclick: function () {
            b.disabled = true;
            var list = old.map(function (c) {
                return {title: c.title, updated: parseInt(String(c.id).substring(0, 8), 36) || undefined,   // the id starts with the time
                    messages: c.messages.map(function (m) {
                    return {role: m.role, content: m.content, reasoning: m.reasoning, model: m.model};
                })};
            });
            api("import-sessions", {sessions: list}).then(function (r) {
                toast(r.imported === 1 ? T("1 chat was copied") : T("%1 chats were copied", r.imported));
                App.reload();
            }).catch(function (e) { b.disabled = false; failed(e); });
        }}, old.length === 1 ? T("Copy 1 chat") : T("Copy %1 chats", old.length));
        return [el("h2", null, "AI Chat"), el("p", null, T("This browser has chats from the AI Chat app. They stay there; a copy is added here.")), el("div", null, b)];
    }

    return {
        memory: memory, skills: skills, settings: settings, efforts: EFFORT_TEXT,
        into: function (node) { main = node; }
    };
})();
