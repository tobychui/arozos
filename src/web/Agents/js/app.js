/*
    Agents: the page around the conversations

    Sidebar, composer with its pickers, the terminal panel and switching
    between conversations and views. Chats are in chat.js, the other views in
    views.js.
*/

var App = {
    user: "", admin: false, canTerminal: false,
    settings: {}, sessions: [], skills: [],
    servers: null,          // MCP servers, null when this ArozOS has none of it
    models: {fallback: "", list: [], error: ""}
};

(function () {
    var ui = {}, open = [], current = null, view = "chat", query = "";
    var picked = {model: "", effort: "", mode: "ask"};       // the composer's choices
    var MODES = {
        ask: {label: "Ask first", icon: "shield", text: "Looks around freely, asks before it changes anything"},
        auto: {label: "Auto run", icon: "play", text: "Runs commands and edits files without asking, but still asks about settings of the server"},
        chat: {label: "Chat only", icon: "chat", text: "No tools"}
    };

    // ── Start

    function start() {
        ["sidebar", "main", "chat", "stage", "view", "top", "composer", "box", "chips", "tools", "send", "side"].forEach(function (id) { ui[id] = document.getElementById(id); });
        Views.into(ui.view);
        buildSidebar();
        buildComposer();
        ui.side.appendChild(TerminalPanel.build(function () { showTerminal(false); }));
        theme();
        dropFiles();
        document.addEventListener("keydown", keys);
        window.addEventListener("beforeunload", function (e) {
            if (open.some(function (c) { return c.running || c.isPrivate && c.messages.length; })) { e.preventDefault(); e.returnValue = ""; }
        });
        api("init").then(function (r) {
            App.user = r.user;
            App.admin = r.admin;
            App.canTerminal = r.terminal;
            App.settings = r.settings;
            App.sessions = r.sessions;
            App.skills = r.skills;
            App.servers = r.servers;
            usePreferences();
            newChat(false);
            drawSessions();
            document.body.classList.remove("loading");
            loadModels();
        }).catch(function (e) {
            document.body.classList.remove("loading");
            clear(ui.stage).appendChild(el("div.hello", null, [el("h1", null, T("Agents could not start")), el("p", null, T(e.message)),
                el("div", null, el("button.button", {type: "button", onclick: function () { location.reload(); }}, T("Reload")))]));
        });
    }

    function usePreferences() {
        picked = {model: App.settings.model, effort: App.settings.effort, mode: App.settings.mode};
        drawTools();
    }

    function loadModels() {
        return api("models").then(function (r) { App.models = r.models; }, function (e) { App.models.error = e.message; }).then(function () {
            drawTools();
            if (current && !current.messages.length) drawHello();
            if (view === "settings") Views.settings();
        });
    }

    App.setSettings = function (s) { App.settings = s; if (!current || !current.messages.length) usePreferences(); };
    App.setSkills = function (k) { App.skills = k; };
    App.setServers = function (list) { App.servers = list; drawTools(); };
    App.reload = function () { return api("sessions").then(function (r) { App.sessions = r.sessions; drawSessions(); }); };

    // ── Theme: "light", "dark", or "" for the one of the desktop. Kept per browser.

    var THEME = "agents_theme", desktopDark = false;

    function remembered(key) { try { return localStorage.getItem(key) || ""; } catch (e) { return ""; } }

    function drawTheme() {
        var dark = App.theme ? App.theme === "dark" : desktopDark;
        document.body.classList.toggle("dark", dark);
        try { localStorage.setItem(THEME + "_last", dark ? "dark" : "light"); } catch (e) { /* only for the next start */ }
        drawTop();
    }

    App.theme = remembered(THEME);
    App.setTheme = function (name) {
        App.theme = name;
        try { localStorage.setItem(THEME, name); } catch (e) { /* it lasts until the page closes */ }
        drawTheme();
    };

    function theme() {
        function set(name) { desktopDark = /dark/i.test(String(name)); drawTheme(); }
        ao_module_getSystemThemeColor(set);
        ao_module_onThemeChanged(set);
        desktopDark = remembered(THEME + "_last") === "dark";       // until the server has answered
        drawTheme();
    }

    function toggleTheme() {
        App.setTheme(document.body.classList.contains("dark") ? "light" : "dark");
        if (view === "settings") Views.settings();
    }

    function keys(e) {
        if (e.key === "Escape") {
            if (menu) closeMenu();
            else if (current && current.running && view === "chat" && document.activeElement === ui.box) current.stop();
        } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "o") {
            e.preventDefault();
            newChat(false);
        } else if (e.ctrlKey && e.key === "`") {
            e.preventDefault();
            showTerminal(ui.side.hidden);
        }
    }

    // ── Sidebar

    function buildSidebar() {
        function nav(name, label, image, action) {
            var b = el("button.nav", {type: "button", onclick: action, "data-view": name}, [icon(image), el("span", null, label)]);
            return b;
        }
        ui.sidebar.setAttribute("aria-label", T("Chats"));
        ui.search = el("input", {type: "search", placeholder: T("Search chats"), "aria-label": T("Search chats"), oninput: function () { query = this.value.trim().toLowerCase(); drawSessions(); }});
        ui.sessions = el("div.sessions");
        ui.sidebar.appendChild(el("div.side-head", null, [
            el("img", {src: "img/icon.svg", alt: ""}), el("strong", null, "Agents"), el("span.grow"),
            el("button.quiet", {type: "button", title: T("Hide the sidebar"), "aria-label": T("Hide the sidebar"), onclick: function () { sidebar(false); }}, icon("sidebar"))
        ]));
        ui.sidebar.appendChild(nav("new", T("New chat"), "plus", function () { newChat(false); }));
        ui.sidebar.appendChild(nav("private", T("Private chat"), "lock", function () { newChat(true); }));
        ui.sidebar.appendChild(nav("skills", T("Skills"), "skill", function () { show("skills"); }));
        ui.sidebar.appendChild(nav("memory", T("Memory"), "memory", function () { show("memory"); }));
        ui.sidebar.appendChild(el("div.search", null, [icon("search"), ui.search]));
        ui.sidebar.appendChild(ui.sessions);
        ui.sidebar.appendChild(nav("settings", T("Settings"), "settings", function () { show("settings"); }));
        document.getElementById("shade").addEventListener("click", function () { sidebar(false); });
        if (window.innerWidth < 760) sidebar(false);
    }

    function sidebar(on) { document.body.classList.toggle("no-sidebar", !on); }

    function narrow() { return window.innerWidth < 760; }

    function groupOf(time) {
        var today = new Date();
        today.setHours(0, 0, 0, 0);
        var days = Math.floor((today - time) / 86400000);
        return time >= today ? T("Today") : days < 1 ? T("Yesterday") : days < 7 ? T("Last 7 days") : days < 30 ? T("Last 30 days") : T("Older");
    }

    function drawSessions() {
        var list = App.sessions.filter(function (s) { return !query || s.title.toLowerCase().indexOf(query) >= 0; }), last = "";
        clear(ui.sessions);
        // private chats are listed as long as they are open
        open.forEach(function (c) { if (c.isPrivate && c.messages.length && !query) row({title: c.title, conv: c}); });
        list.sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updated - a.updated; });
        list.forEach(row);
        if (!list.length && !ui.sessions.firstChild) ui.sessions.appendChild(el("p.empty", null, query ? T("No chat has this in its title.") : T("Your chats will be listed here.")));

        function row(s) {
            var conv = s.conv || find(s.id), group = s.conv ? T("Private, not saved") : s.pinned ? T("Pinned") : groupOf(s.updated);
            if (group !== last) { ui.sessions.appendChild(el("h2", null, group)); last = group; }
            var state = conv && conv.asking ? el("span.state.ask", {title: T("Waiting for your permission")}) : conv && conv.running ? el("span.state.busy", {title: T("Working")}) :
                conv && conv.news ? el("span.state.news", {title: T("Finished")}) : null;
            ui.sessions.appendChild(el(view === "chat" && conv && conv === current ? "div.session.current" : "div.session", null, [
                el("button.session-main", {type: "button", title: s.title, onclick: function () { if (conv) showChat(conv); else load(s); }},
                    [s.conv ? icon("lock") : null, el("span", null, s.title || T("Untitled"))]),
                state,
                el("button.quiet", {type: "button", title: T("More"), "aria-label": T("More for %1", s.title), "aria-haspopup": "menu", onclick: function (e) { sessionMenu(e.currentTarget, s, conv); }}, icon("more"))
            ]));
        }
    }

    function sessionMenu(anchor, s, conv) {
        function update(change) { api("update-session", Object.assign({id: s.id}, change)).then(App.reload).catch(failed); }
        openMenu(anchor, s.conv ? [
            {icon: "trash", label: T("Close and forget"), action: function () { forget(conv); }}
        ] : [
            {icon: "pin", label: s.pinned ? T("Unpin") : T("Pin"), action: function () { update({pinned: !s.pinned}); }},
            {icon: "edit", label: T("Rename"), action: function () {
                ssPrompt({title: T("Rename chat"), value: s.title, cancelLabel: T("Cancel"), confirmLabel: T("Rename")}, function (v) {
                    if (!v.trim()) return;
                    if (conv) { conv.title = v.trim(); drawTop(); }
                    update({title: v});
                });
            }},
            {icon: "trash", label: T("Delete"), action: function () {
                ssConfirm({title: T("Delete this chat?"), text: s.title, cancelLabel: T("Cancel"), confirmLabel: T("Delete"), danger: true}, function () {
                    if (conv) drop(conv);
                    api("delete-session", {id: s.id}).then(App.reload).catch(failed);
                });
            }}
        ]);
    }

    function forget(conv) {
        ssConfirm({title: T("Close this private chat?"), text: T("It was never saved, so it cannot be opened again."), cancelLabel: T("Cancel"), confirmLabel: T("Close"), danger: true}, function () { drop(conv); drawSessions(); });
    }

    function drop(conv) {
        conv.close();
        open = open.filter(function (c) { return c !== conv; });
        if (conv === current) newChat(false);
    }

    // ── Conversations

    function find(id) { return open.filter(function (c) { return !c.isPrivate && c.id === id; })[0]; }

    function newChat(priv) {
        // an empty one is used again
        var conv = open.filter(function (c) { return !c.messages.length && !c.id && c.isPrivate === priv && !c.lines.length; })[0];
        if (!conv) {
            conv = new Conversation({"private": priv, skills: [], host: host});
            open.push(conv);
        }
        if (!priv) conv.mcp = null;
        usePreferences();
        showChat(conv);
    }

    function load(s) {
        api("session", {id: s.id}).then(function (r) {
            var conv = find(s.id);
            if (!conv) {
                conv = new Conversation({session: r.session.meta, messages: r.session.body.messages, mcp: r.session.body.mcp, context: r.session.body.context, host: host});
                open.push(conv);
            }
            showChat(conv);
        }).catch(failed);
    }

    function show(name) {
        view = name;
        ui.chat.hidden = name !== "chat";
        ui.view.hidden = name === "chat";
        document.querySelectorAll(".nav").forEach(function (b) { b.classList.toggle("current", b.getAttribute("data-view") === name); });
        if (name !== "chat") Views[name]();
        if (narrow()) sidebar(false);
        drawSessions();
        drawTop();
    }

    function showChat(conv) {
        if (current) { current.draft = ui.box.value; current.node.remove(); }
        current = conv;
        conv.news = false;
        clear(ui.stage);
        document.body.classList.toggle("private", conv.isPrivate);
        ui.box.value = conv.draft;
        ui.box.placeholder = conv.isPrivate ? T("Ask in private") : T("Ask for anything");
        if (conv.messages.length) ui.stage.appendChild(conv.node); else drawHello();
        // shown before it is measured
        show("chat");
        ui.fit();
        conv.scroll();
        drawChips();
        drawSend();
        drawTools();
        TerminalPanel.show(conv);
        if (!narrow()) ui.box.focus();
    }

    var SAMPLES = [
        "Find the ten largest files in my drive and list them in a table",
        "Look at user:/Desktop and suggest how to sort it into folders",
        "Write a script that makes a zip of user:/Document with today's date"
    ];

    // The skills that come with the app have translated names; the files stay
    // in English, which is what the model reads
    App.skillText = function (skill, field) { return skill.builtin ? T(skill[field]) : skill[field]; };

    function drawHello() {
        if (!current || current.messages.length) return;
        var priv = current.isPrivate, usable = App.skills.filter(function (k) { return k.enabled; });
        var parts = [el("h1", null, priv ? T("Private chat") : T("What can I do for you, %1?", App.user))];
        if (priv) {
            parts.push(el("p", null, T("This chat is never saved. The agent cannot see your other chats or its memory, and uses only the skills and MCP servers you pick. Files it changes on your drive stay changed.")));
            if (usable.length) parts.push(el("fieldset.pick", null, [el("legend", null, T("Skills for this chat"))].concat(usable.map(function (k) {
                return el("label", null, [el("input", {type: "checkbox", checked: current.skills.indexOf(k.id) >= 0, disabled: current.link.ready, onchange: function () {
                    current.skills = current.skills.filter(function (x) { return x !== k.id; });
                    if (this.checked) current.skills.push(k.id);
                }}), el("span", null, [el("strong", null, App.skillText(k, "name")), el("small", null, App.skillText(k, "description"))])]);
            }))));
        } else if (App.canTerminal && picked.mode !== "chat") {
            parts.push(el("div.samples", null, SAMPLES.map(function (s) {
                s = T(s);
                return el("button", {type: "button", onclick: function () { ui.box.value = s; ui.fit(); ui.box.focus(); drawSend(); }}, s);
            })));
        }
        if (App.models.error && !App.models.list.length) {
            parts.push(el("div.problem", null, [icon("warning"), el("div", null, App.admin ? T("The AI server is not set up or does not answer.") : T("The AI server does not answer. Ask an administrator to check it.")),
                App.admin ? el("button.button", {type: "button", onclick: function () { ao_module_openSetting("AInteg", "AI Model"); }}, T("Set it up")) : null,
                el("button.button", {type: "button", onclick: function () { this.disabled = true; loadModels(); }}, T("Check again"))]));
        }
        clear(ui.stage).appendChild(el("div.hello", null, parts));
    }

    var host = {
        options: function () { return picked; },
        // servers that were removed since the chat was saved are left out
        servers: function (c) {
            return c.mcp && App.servers ? c.mcp.filter(function (id) { return App.servers.some(function (s) { return s.id === id; }); }) : c.mcp;
        },
        isShown: function (c) { return c === current; },
        changed: function (c) {
            if (c === current) {
                if (c.messages.length && !c.node.isConnected) { clear(ui.stage).appendChild(c.node); c.scroll(); }
                drawSend();
                drawTop();
                TerminalPanel.update(c);
            }
            drawSessions();
        },
        saved: function (c, meta) {
            App.sessions = App.sessions.filter(function (s) { return s.id !== meta.id; });
            App.sessions.push(Object.assign({}, meta));
            drawSessions();
            if (c === current) drawTop();
        },
        finished: function (c, reason) {
            if (c !== current || view !== "chat") c.news = reason !== "stopped";
            drawSessions();
        },
        needsUser: function (c) {
            if (c !== current || view !== "chat") toast(T("\"%1\" waits for your permission", c.title));
            else if (window.innerWidth <= 980 && !ui.side.hidden) showTerminal(false);      // it covers the question there
        },
        learned: function (tool) {
            if (/^skill/.test(tool)) api("skills").then(function (r) { App.skills = r.skills; });
        },
        terminal: function (c, chunks) { TerminalPanel.update(c, chunks); },
        completed: function (c, m) { TerminalPanel.completed(c, m); },
        context: function (c) { if (c === current) drawTools(); },
        scrolled: function (c) { ui.down.hidden = c !== current || c.follow; }
    };

    function drawTop() {
        var c = view === "chat" ? current : null;
        clear(ui.top);
        ui.top.appendChild(el("button.quiet.show-side", {type: "button", title: T("Show the sidebar"), "aria-label": T("Show the sidebar"), onclick: function () { sidebar(true); }}, icon("sidebar")));
        if (c) ui.top.appendChild(el("div.top-title", null, [c.isPrivate ? el("span.badge", null, [icon("lock"), T("Private")]) : null, el("span", null, c.messages.length ? c.title : "")]));
        ui.top.appendChild(el("span.grow"));
        if (c && App.canTerminal) {
            ui.top.appendChild(el(ui.side.hidden ? "button.quiet" : "button.quiet.on", {type: "button", title: T("Terminal") + " (Ctrl+`)", "aria-label": T("Terminal"), "aria-pressed": String(!ui.side.hidden),
                onclick: function () { showTerminal(ui.side.hidden); }}, icon("terminal")));
        }
        var dark = document.body.classList.contains("dark"), label = dark ? T("Light theme") : T("Dark theme");
        ui.top.appendChild(el("button.quiet", {type: "button", title: label, "aria-label": label, onclick: toggleTheme}, icon(dark ? "sun" : "moon")));
    }

    function showTerminal(on) {
        if (!App.canTerminal || view !== "chat") return;
        ui.side.hidden = !on;
        ui.side.firstElementChild.hidden = !on;
        drawTop();
        if (on) {
            TerminalPanel.show(current);
            if (!current.running) TerminalPanel.focus();
        }
    }

    // ── Composer

    function buildComposer() {
        ui.box.setAttribute("aria-label", T("Message"));
        ui.fit = autoGrow(ui.box, 240);
        ui.box.addEventListener("input", drawSend);
        ui.box.addEventListener("keydown", function (e) {
            // not while an input method is composing
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); }
        });
        ui.box.addEventListener("paste", function (e) {
            var files = [].slice.call(e.clipboardData && e.clipboardData.files || []);
            if (files.length) { e.preventDefault(); upload(files); }
        });
        ui.composer.addEventListener("submit", function (e) { e.preventDefault(); submit(); });
        ui.picker = el("input", {type: "file", multiple: true, hidden: true, onchange: function () { upload([].slice.call(this.files)); this.value = ""; }});
        ui.composer.appendChild(ui.picker);
        ui.down = el("button.to-end", {type: "button", title: T("To the end"), "aria-label": T("To the end"), hidden: true, onclick: function () { current.follow = true; current.scroll(); }}, icon("arrow"));
        ui.composer.appendChild(ui.down);
        ui.send.addEventListener("click", function (e) {
            if (current.running) { e.preventDefault(); current.stop(); }
        });
    }

    function drawTools() {
        clear(ui.tools);
        var mode = MODES[picked.mode], model = picked.model || App.models.fallback;
        function button(image, label, title, action, cls) {
            ui.tools.appendChild(el("button.pick-button" + (cls || ""), {type: "button", title: title, "aria-label": title + ": " + label, "aria-haspopup": "menu", onclick: function (e) { action(e.currentTarget); }},
                [icon(image), label ? el("span", null, label) : null]));
        }
        button("plus", "", T("Attach files"), attachMenu);
        button(mode.icon, T(mode.label), T("Permission"), function (b) {
            openMenu(b, Object.keys(MODES).map(function (k) {
                return {icon: MODES[k].icon, label: T(MODES[k].label), text: T(MODES[k].text), on: picked.mode === k, action: function () { picked.mode = k; drawTools(); drawHello(); }};
            }));
        }, picked.mode === "auto" ? ".strong" : "");
        if (App.servers && current && picked.mode !== "chat") button("plug", serverCount(), T("MCP servers"), serverMenu, ".servers");
        ui.tools.appendChild(el("span.grow"));
        if (current && current.context && current.messages.length) ui.tools.appendChild(meter(current.context));
        button("model", model ? model.replace(/^.*\//, "") : T("Default model"), T("Model"), modelMenu, ".model");
        button("think", picked.effort ? T(Views.efforts[picked.effort]) : T("Default"), T("Thinking"), function (b) {
            openMenu(b, Object.keys(Views.efforts).map(function (k) {
                return {label: T(Views.efforts[k]), on: picked.effort === k, action: function () { picked.effort = k; drawTools(); }};
            }), T("Thinking"));
        });
    }

    // ── MCP servers of the chat

    function usesServer(s) { return current.mcp ? current.mcp.indexOf(s.id) >= 0 : s.enabled; }

    function serverCount() { return String(App.servers.filter(usesServer).length || ""); }

    function openServerSettings() { ao_module_openSetting("AInteg", "MCP Servers"); }
    App.openServerSettings = openServerSettings;

    function useServer(s, on) {
        // servers that were removed meanwhile are forgotten here
        current.mcp = App.servers.filter(function (x) { return x === s ? on : usesServer(x); }).map(function (x) { return x.id; });
        var b = ui.tools.querySelector(".servers"), count = serverCount();
        if (!b) return;
        // not drawn anew, since the open menu belongs to the button
        clear(b).appendChild(icon("plug"));
        if (count) b.appendChild(el("span", null, count));
        b.setAttribute("aria-label", T("MCP servers") + ": " + count);
    }

    function serverMenu(b) {
        if (menu && menu.anchor === b) { closeMenu(); return; }
        // they may have been changed in System Settings since
        api("servers").then(function (r) { App.setServers(r.servers); }, function () { /* the known ones will do */ }).then(function () {
            b = ui.tools.querySelector(".servers");
            if (!b) return;
            var items = App.servers.map(function (s) {
                return {icon: "plug", label: s.name, text: s.description, on: usesServer(s), toggle: function (on) { useServer(s, on); }};
            });
            items.push(items.length ? {icon: "settings", label: T("Manage MCP servers"), action: openServerSettings} :
                {icon: "plus", label: T("Add an MCP server"), text: T("It gives the agent more tools, such as those of a ticket system or a smart home."), action: openServerSettings});
            openMenu(b, items, items.length > 1 ? T("MCP servers for this chat") : "", items.length > 9);
        });
    }

    // How full the model is: a ring that fills up to where the chat is summed up
    function meter(c) {
        var most = c.limit || c.size, part = Math.max(0.03, Math.min(1, c.used / most)), around = 2 * Math.PI * 7;
        var label = T("The chat takes %1 of the %2 tokens this model has room for.", formatCount(c.used), formatCount(c.size)), node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        node.setAttribute("viewBox", "0 0 18 18");
        node.setAttribute("aria-hidden", "true");
        [["rest", ""], ["used", around * part + " " + around]].forEach(function (r) {
            var ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            ring.setAttribute("class", r[0]);
            ["cx", "cy", "r"].forEach(function (a, i) { ring.setAttribute(a, i < 2 ? 9 : 7); });
            if (r[1]) ring.setAttribute("stroke-dasharray", r[1]);
            node.appendChild(ring);
        });
        return el("button.pick-button.meter" + (part > 0.85 ? ".full" : ""), {type: "button", title: label, "aria-label": label, "aria-haspopup": "menu", onclick: function (e) {
            openMenu(e.currentTarget, [
                {icon: "compact", label: T("Compact now"), text: T("The model goes on with a summary of this chat. You still see all of it."), action: function () {
                    if (!current.compact()) toast(T("Wait until the answer is finished"));
                }},
                {icon: "settings", label: T("Settings"), text: c.limit ? T("Older messages are summed up at %1 tokens.", formatCount(c.limit)) : T("Older messages are not summed up on their own."), action: function () { show("settings"); }}
            ], label);
        }}, node);
    }

    function serverDefault() { return App.models.fallback ? T("Server default (%1)", App.models.fallback) : T("Server default"); }
    App.serverDefault = serverDefault;

    function modelMenu(b) {
        var items = [{label: serverDefault(), on: !picked.model, action: function () { picked.model = ""; drawTools(); }}];
        App.models.list.forEach(function (m) {
            items.push({label: m, on: picked.model === m, action: function () { picked.model = m; drawTools(); }});
        });
        openMenu(b, items, App.models.error ? T("The AI server did not list its models") : "", items.length > 9);
    }

    function attachMenu(b) {
        openMenu(b, [
            {icon: "upload", label: T("Upload from this device"), action: function () { ui.picker.click(); }},
            {icon: "folder", label: T("Choose from ArozOS"), action: function () {
                ao_module_openFileSelector(function (files) {
                    (files || []).forEach(function (f) { attach({path: f.filepath, name: f.filename || base(f.filepath)}); });
                    drawChips();
                    drawSend();
                }, "user:/", "file", true);
            }}
        ]);
    }

    function attach(f, conv) {
        conv = conv || current;
        if (!f.path || !conv.files.some(function (x) { return x.path === f.path; })) conv.files.push(f);
    }

    function upload(files) {
        var conv = current;
        if (!files.length) return;
        var waiting = files.map(function (f) { return {name: f.name || "picture.png", busy: "0%", path: "", size: f.size, file: f}; });
        waiting.forEach(function (w) { attach(w, conv); });
        drawChips();
        drawSend();
        waiting.forEach(function (w) {
            function gone(text) {
                conv.files = conv.files.filter(function (x) { return x !== w; });
                toast(w.name + ": " + text);
                drawChips();
                drawSend();
            }
            api("upload-folder", {"private": conv.isPrivate}).then(function (r) {
                ao_module_uploadFile(w.file, r.folder, function (answer) {
                    try { answer = JSON.parse(answer); } catch (e) { /* "OK" */ }
                    if (answer && answer.error) { gone(T(answer.error)); return; }
                    w.path = r.folder + w.name;
                    w.busy = "";
                    w.file = null;
                    drawChips();
                    drawSend();
                }, function (percent) { w.busy = Math.round(percent) + "%"; drawChips(); }, function () { gone(T("the upload failed")); });
            }).catch(function (e) { gone(T(e.message)); });
        });
    }

    function dropFiles() {
        ui.main.addEventListener("dragover", function (e) {
            if (view === "chat" && e.dataTransfer && [].indexOf.call(e.dataTransfer.types, "Files") >= 0) { e.preventDefault(); ui.composer.classList.add("drop"); }
        });
        ui.main.addEventListener("dragleave", function (e) { if (!ui.main.contains(e.relatedTarget)) ui.composer.classList.remove("drop"); });
        ui.main.addEventListener("drop", function (e) {
            ui.composer.classList.remove("drop");
            if (view !== "chat" || !e.dataTransfer.files.length) return;
            e.preventDefault();
            upload([].slice.call(e.dataTransfer.files));
        });
    }

    function drawChips() {
        clear(ui.chips);
        ui.chips.hidden = !current.files.length;
        current.files.forEach(function (f) {
            ui.chips.appendChild(fileChip(f, function () {
                current.files = current.files.filter(function (x) { return x !== f; });
                drawChips();
                drawSend();
            }));
        });
    }

    function drawSend() {
        if (!current) return;
        var running = current.running, busy = current.files.some(function (f) { return f.busy; });
        clear(ui.send).appendChild(icon(running ? "stop" : "send"));
        ui.send.title = running ? T("Stop") + " (Esc)" : T("Send");
        ui.send.setAttribute("aria-label", ui.send.title);
        ui.send.disabled = !running && (busy || !(ui.box.value.trim() || current.files.length));
        ui.send.classList.toggle("stop", running);
    }

    function submit() {
        if (!current || current.running || ui.send.disabled) return;
        if (current.shellBusy) { toast(T("The terminal is still busy with your command")); return; }
        var files = current.files.map(function (f) { return {path: f.path, name: f.name}; }), text = ui.box.value;
        ui.box.value = "";
        ui.fit();
        current.files = [];
        drawChips();
        current.ask(text, files);
    }

    // ── Menus

    var menu = null;

    function closeMenu() {
        if (!menu) return;
        var m = menu;
        menu = null;
        m.node.remove();
        document.removeEventListener("pointerdown", m.outside, true);
        if (m.anchor.isConnected) m.anchor.focus();
    }

    // items: {label, text, icon, on, action}, or with toggle(on) instead of
    // action for one that is switched on and off while the menu stays open
    function openMenu(anchor, items, title, search) {
        if (menu) { var same = menu.anchor === anchor; closeMenu(); if (same) return; }
        var list = el("div.menu-items"), node = el("div.menu", {role: "menu"}, [title ? el("div.menu-title", null, title) : null]);
        items.forEach(function (it) {
            if (it.toggle) {
                list.appendChild(el("button.menu-item", {type: "button", role: "menuitemcheckbox", "aria-checked": String(!!it.on), onclick: function () {
                    it.on = !it.on;
                    this.setAttribute("aria-checked", String(it.on));
                    it.toggle(it.on);
                }}, [icon(it.icon), el("span", null, [it.label, it.text ? el("small", null, it.text) : null]), el("span.switch", {"aria-hidden": "true"}, el("i"))]));
                return;
            }
            list.appendChild(el("button.menu-item", {type: "button", role: "menuitem", onclick: function () { closeMenu(); it.action(); }}, [
                it.icon ? icon(it.icon) : null, el("span", null, [it.label, it.text ? el("small", null, it.text) : null]), it.on ? icon("check") : null
            ]));
        });
        if (search) node.appendChild(el("input", {type: "search", placeholder: T("Search"), "aria-label": T("Search"), oninput: function () {
            var q = this.value.toLowerCase();
            [].forEach.call(list.children, function (b) { b.hidden = b.textContent.toLowerCase().indexOf(q) < 0; });
        }}));
        node.appendChild(list);
        document.body.appendChild(node);
        var a = anchor.getBoundingClientRect(), w = node.offsetWidth, h = node.offsetHeight;
        node.style.left = Math.max(8, Math.min(a.left, window.innerWidth - w - 8)) + "px";
        node.style.top = (a.bottom + h + 12 < window.innerHeight ? a.bottom + 4 : Math.max(8, a.top - h - 4)) + "px";
        node.addEventListener("keydown", function (e) {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            var all = [].filter.call(list.children, function (b) { return !b.hidden; }), i = all.indexOf(document.activeElement);
            if (all.length) all[(i + (e.key === "ArrowDown" ? 1 : all.length - (i < 0 ? 0 : 1))) % all.length].focus();
        });
        menu = {node: node, anchor: anchor, outside: function (e) { if (!node.contains(e.target) && !anchor.contains(e.target)) closeMenu(); }};
        document.addEventListener("pointerdown", menu.outside, true);
        (node.querySelector("input") || list.firstChild).focus();
    }

    function failed(e) { toast(T(e.message)); }

    document.addEventListener("DOMContentLoaded", function () { loadLanguage(start); });
})();

var toastTimer = 0;
function toast(text) {
    var t = document.getElementById("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4500);
}
