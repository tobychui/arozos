/*
    Terminal: the page

    One xterm.js terminal for both the shell and the AGI console (the
    JavaScript REPL).  It starts in the shell; "exit" leads to the console,
    where bash() goes back and "exit" closes the window.  Opened with .agi
    or .js files it starts in the console, which runs them.  The address
    may name the folder to start in: #{"cwd": "user:/Music/"}, URL encoded.

    The session runs in backend/session.agi over a WebSocket; its protocol
    is described there.  This page says "hello" so the shell knows it is
    talking to an ANSI terminal, edits lines itself (lineedit.js), answers
    "input" requests of commands that read the keyboard, and runs the
    full-screen apps (nano.js, pager.js, top.js) when the shell starts one.
    The command "open" has it open files in their app, on the desktop.

    Needs: xterm.js and its fit addon, wcwidth.js, keys.js, lineedit.js,
    screen.js, pager.js, nano.js, top.js, and ao_module.js for loading files.
*/
(function () {
    "use strict";

    var ESC = "\x1b";
    var COLORS = {ok: "32", err: "91", log: "33", sys: "94", file: "38;5;173", dim: "90", "in": ""};

    // What closes the window when typed at the console.  Other code that
    // calls exit() only ends the session, so its output can still be read.
    var EXIT_LINE = /^exit\s*(\([^()]*\))?\s*;?$/;

    var term, fit, ed, ws = null;
    var st = {
        ready: false,
        shell: false,
        // the shell is being started for a new session
        autoShell: false,
        // folder the shell starts in ("" for the home folder)
        startDir: "",
        // what to do at the console's next prompt, see atConsole
        onConsole: null,
        busy: false,
        prompt: "$ ",
        pendingCode: null,
        pendingFiles: [],
        // shell scripts opened with the page: {vpath, ask}
        scripts: [],
        typeahead: [],
        app: null,
        histories: {repl: [], shell: []},
        completeCb: null
    };
    var reqId = 0, pendingReqs = {};

    function paint(code, s) { return code ? ESC + "[" + code + "m" + s + ESC + "[0m" : s; }

    // ── Writing ─────────────────────────────────────────────────────────

    // Runs fn once everything written so far is on the screen (xterm
    // parses writes later, so the cursor position is only right then).
    function afterWrite(fn) { term.write("", fn); }

    // Prints text, keeping a line being edited below it.
    function print(text) {
        if (ed.active) {
            var mid = ed.startCol > 0;
            ed.hide();
            term.write((mid ? "\r\n" : "") + text, function () { if (ed.active) ed.show(); });
            return;
        }
        term.write(text);
    }

    // A whole line of the page's own (banners, REPL results)
    function line(type, text) {
        print(paint(COLORS[type] || "", String(text).replace(/\r?\n/g, "\r\n")) + "\r\n");
    }

    function writeChunks(chunks) {
        var out = "";
        (chunks || []).forEach(function (c) {
            var t = String(c.t).replace(/\r?\n/g, "\r\n");
            out += c.s === "err" ? ESC + "[91m" + t + ESC + "[0m" : t;
        });
        if (out) term.write(out);
    }

    // ── Prompt ──────────────────────────────────────────────────────────

    function history() { return st.shell ? st.histories.shell : st.histories.repl; }

    function remember(list, text) {
        if (/\S/.test(text) && list[list.length - 1] !== text) {
            list.push(text);
            if (list.length > 500) list.shift();
        }
    }

    function startPrompt() {
        if (!st.ready || st.app) return;
        afterWrite(function () {
            if (ed.active || st.busy || st.app) return;
            // a prompt always starts on a line of its own
            if (term.buffer.active.cursorX !== 0) term.write("\r\n");
            afterWrite(function () {
                if (ed.active || st.busy || st.app) return;
                if (st.scripts.length) { nextScript(); return; }
                ed.start({
                    prompt: st.shell ? st.prompt : paint("32", "> "),
                    history: history(),
                    complete: st.shell ? complete : null,
                    onSubmit: submit,
                    onInterrupt: function () {
                        st.typeahead = [];
                        if (st.shell) { st.busy = true; send({type: "interrupt"}); }
                        else startPrompt();
                    },
                    onEof: st.shell ? function () { submit("exit"); } : null
                });
                if (st.onConsole && !st.shell) {
                    var fn = st.onConsole;
                    st.onConsole = null;
                    fn();
                }
                feedTypeahead();
            });
        });
    }

    // A line a command reads from the keyboard ("input")
    function startInput(msg) {
        afterWrite(function () {
            var key = msg.history || "input";
            if (!st.histories[key]) st.histories[key] = [];
            ed.start({
                prompt: msg.prompt || "",
                secret: !!msg.secret,
                history: st.histories[key],
                onSubmit: function (text) {
                    if (!msg.secret) remember(st.histories[key], text);
                    send({type: "input", text: text});
                },
                onInterrupt: function () { st.typeahead = []; send({type: "interrupt"}); },
                onEof: function () { send({type: "eof"}); }
            });
            feedTypeahead();
        });
    }

    function feedTypeahead() {
        while (st.typeahead.length && ed.active && !st.app) ed.feed(st.typeahead.shift());
    }

    function complete(before, cb) {
        st.completeCb = cb;
        send({type: "complete", line: before});
    }

    function submit(text) {
        remember(history(), text);
        if (!st.shell) {
            if (text.trim() === "" && st.pendingCode !== null) {
                var code = st.pendingCode;
                cancelPending();
                line("sys", "# Running loaded file...");
                exec(code);
                return;
            }
            var cmd = text.trim();
            if (cmd === "") { startPrompt(); return; }
            if (st.pendingCode !== null) cancelPending();
            if (cmd === ".help") { showHelp(); startPrompt(); return; }
            if (cmd === ".clear") { clearScreen(); return; }
            if (cmd === ".reset") { reconnect(); return; }
            if (cmd === ".history") { showHistory(); startPrompt(); return; }
            if (cmd === ".docs") { toggleDocs(); startPrompt(); return; }
            if (EXIT_LINE.test(cmd)) { closeWindow(); return; }
        }
        exec(text);
    }

    function exec(code) {
        if (!st.ready) { line("err", "x Session not ready. Click Reconnect."); return; }
        st.busy = true;
        send({type: "exec", code: code});
    }

    // ── Server messages ─────────────────────────────────────────────────

    function handle(msg) {
        switch (msg.type) {
            case "ready":
                st.ready = true;
                setConn("connected", "Connected - " + msg.user);
                send({type: "hello", term: "xterm", cols: term.cols, rows: term.rows, open: true});
                line("sys", "# ArozOS Terminal " + (msg.build || "") + "  |  user: " + msg.user);
                if (!st.pendingFiles.length) {
                    st.autoShell = true;
                    exec("bash()");
                    return;
                }
                // .agi and .js files run in the console
                consoleIntro();
                term.write("\r\n");
                st.pendingFiles.forEach(loadFile);
                st.pendingFiles = [];
                startPrompt();
                return;
            case "shellmode":
                st.shell = !!msg.active;
                if (st.shell) {
                    st.prompt = msg.prompt || "$ ";
                    line("sys", "# The shell, on your virtual file system.  Type 'help' for commands, 'exit' for the AGI console.");
                    if (st.autoShell) term.write("\r\n");
                } else {
                    consoleIntro();
                }
                return;
            case "clear":
                clearScreen(true);
                return;
            case "complete":
                if (st.completeCb) { var cb = st.completeCb; st.completeCb = null; cb(msg.candidates || [], msg.partial || ""); }
                return;
            case "output":
                writeChunks(msg.chunks);
                return;
            case "result":
                if (msg.shellPrompt) st.prompt = msg.shellPrompt;
                if (msg.logs && msg.logs.length) msg.logs.forEach(function (l) { line("log", ". " + l); });
                if (msg.chunks) {
                    writeChunks(msg.chunks);
                } else if (st.shell) {
                    if (msg.output) line(msg.error ? "err" : "ok", msg.output);
                } else if (msg.error) {
                    line("err", "x " + msg.output);
                } else if (msg.output !== "" && msg.output !== undefined) {
                    line("ok", String(msg.output).split("\n").map(function (l, i) { return (i === 0 ? "<- " : "   ") + l; }).join("\n"));
                } else {
                    line("dim", "<- undefined");
                }
                var started = st.autoShell && st.shell;
                st.autoShell = false;
                st.busy = false;
                if (started && st.startDir) exec("cd " + shQuote(st.startDir));
                else startPrompt();
                return;
            case "input":
                startInput(msg);
                return;
            case "app":
                startApp(msg);
                return;
            case "app-res":
                var fn = pendingReqs[msg.id];
                delete pendingReqs[msg.id];
                if (fn) fn(msg);
                return;
            case "open":
                ao_module_openFile(msg.path, function (r) { send({type: "opened", id: msg.id, error: r.error}); });
                return;
        }
    }

    // ── Full-screen apps ────────────────────────────────────────────────

    // Ctrl+W (nano's search) closes a browser tab and cannot be caught:
    // while an app runs, leaving the page asks first.
    function guardUnload(on) {
        window.onbeforeunload = on ? function (e) { e.preventDefault(); e.returnValue = ""; return ""; } : null;
    }

    function startApp(msg) {
        var factory = {nano: window.TermNano, pager: window.TermPager, top: window.TermTop}[msg.app] || null;
        if (!factory) { send({type: "app-exit", status: 127}); return; }
        var host = {
            write: function (s) { term.write(s); },
            cols: function () { return term.cols; },
            rows: function () { return term.rows; },
            request: function (op, args, cb) {
                var id = ++reqId, m = {type: "app-req", id: id, op: op};
                for (var k in args) if (Object.prototype.hasOwnProperty.call(args, k)) m[k] = args[k];
                pendingReqs[id] = cb;
                send(m);
            },
            later: function (fn, ms) {
                var id = setTimeout(fn, ms);
                return function () { clearTimeout(id); };
            },
            exit: function (status) {
                st.app = null;
                guardUnload(false);
                pendingReqs = {};
                send({type: "app-exit", status: status || 0});
                term.focus();
            }
        };
        var app = factory.create(host, msg);
        st.app = app;
        if (msg.app === "nano") guardUnload(true);
        afterWrite(function () { if (st.app === app) app.start(); });
    }

    // ── Keys ────────────────────────────────────────────────────────────

    function onData(data) {
        var keys = TermKeys.decode(data);
        for (var i = 0; i < keys.length; i++) route(keys[i]);
    }

    function route(k) {
        if (st.app) { st.app.key(k); return; }
        if (ed.active) { ed.feed(k); return; }
        // nothing is reading the keyboard: Ctrl+C stops the command, the
        // rest waits for the next prompt
        if (k.name === "char" && k.ctrl && k.ch === "c") {
            st.typeahead = [];
            if (st.shell && st.busy) send({type: "interrupt"});
            return;
        }
        if (st.typeahead.length < 4096) st.typeahead.push(k);
    }

    // Copy and paste: Ctrl+C copies a selection (else it is ^C),
    // Ctrl+Shift+C / Ctrl+Shift+V and Shift+Insert copy and paste, and
    // Ctrl+V pastes everywhere but in an app, where it is a key.
    function keyFilter(e) {
        if (e.type !== "keydown") return true;
        var key = (e.key || "").toLowerCase();
        if (e.ctrlKey && !e.altKey && key === "c" && (e.shiftKey || term.hasSelection())) {
            if (term.hasSelection()) copyText(term.getSelection());
            term.clearSelection();
            e.preventDefault();
            return false;
        }
        if (e.ctrlKey && e.shiftKey && !e.altKey && key === "v") return false;   // the browser pastes
        if (e.ctrlKey && !e.shiftKey && !e.altKey && key === "v" && !st.app) return false;
        // xterm maps Ctrl+letter from keyCode, which some synthetic and
        // remote-desktop key events leave at 0
        if (e.ctrlKey && !e.altKey && !e.metaKey && !e.keyCode && /^[a-z]$/.test(key)) {
            onData(String.fromCharCode(key.charCodeAt(0) - 96));
            e.preventDefault();
            return false;
        }
        if (e.shiftKey && key === "insert") {
            if (navigator.clipboard && navigator.clipboard.readText) {
                navigator.clipboard.readText().then(function (t) { if (t) term.paste(t); }, function () {});
                e.preventDefault();
            }
            return false;
        }
        return true;
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); });
        } else legacyCopy(text);
    }
    function legacyCopy(text) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand("copy"); } catch (e) { /* nothing more to try */ }
        document.body.removeChild(ta);
        term.focus();
    }

    // ── Connection ──────────────────────────────────────────────────────

    function send(obj) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    }

    function connect() {
        setConn("connecting", "Connecting...");
        var proto = location.protocol === "https:" ? "wss://" : "ws://";
        ws = new WebSocket(proto + location.host + "/system/ajgi/interface?script=Terminal/backend/session.agi");
        ws.onmessage = function (e) {
            var msg;
            try { msg = JSON.parse(e.data); } catch (_) { return; }
            handle(msg);
        };
        ws.onclose = function () {
            var was = st.ready;
            st.ready = false;
            st.busy = false;
            if (st.app) { term.write(ESC + "[?25h" + ESC + "[?1049l"); st.app = null; pendingReqs = {}; guardUnload(false); }
            if (ed.active) { ed.finish(""); }
            setConn("error", "Disconnected");
            if (was || ws) line("sys", "# Session closed.  Click Reconnect to start a new one.");
            ws = null;
        };
        ws.onerror = function () { setConn("error", "Connection error"); };
    }

    function reconnect() {
        if (ws) { var old = ws; ws = null; old.onclose = null; old.close(); }
        st.ready = false;
        st.busy = false;
        st.shell = false;
        st.autoShell = false;
        st.onConsole = null;
        st.app = null;
        st.typeahead = [];
        ed.stop();
        cancelPending();
        term.reset();
        term.write(ESC + "[?2004h");
        setTimeout(connect, 150);
    }

    // Ends the session and closes the window
    function closeWindow() {
        if (ws) { var old = ws; ws = null; old.onclose = null; old.close(); }
        st.ready = false;
        cancelPending();
        setConn("error", "Disconnected");
        ao_module_close();
    }

    setInterval(function () { send({type: "ping"}); }, 30000);

    // ── Page commands ───────────────────────────────────────────────────

    function clearScreen(fromServer) {
        if (ed.active) ed.hide();
        term.write(ESC + "[H" + ESC + "[2J" + ESC + "[3J", function () {
            if (ed.active) ed.show();
            else if (!fromServer) startPrompt();
        });
    }

    function consoleIntro() {
        line("sys", "# The AGI console runs JavaScript on the server, with all AGI globals and requirelib().");
        line("sys", "# Type .help for commands, bash() for the shell, exit() to close the window.");
    }

    // Runs fn at the prompt of the AGI console, leaving the shell for it.
    // Not while something else reads the keyboard or a line is half typed.
    function atConsole(fn) {
        if (!ed.active || st.app) return;
        if (!st.shell) { fn(); return; }
        if (st.busy || st.scripts.length || st.prompt === "> ") return;
        st.onConsole = fn;
        ed.setText("exit");
        ed.finish("");
        exec("exit");
    }

    function showHelp() {
        (st.shell ? [
            "# -- Shell ---------------------------------------------------",
            "#  help           list the commands, help NAME explains one",
            "#  exit           go to the AGI console, exit there closes the window",
            "#  open FILE      open a file with its default app, or a folder",
            "#  clear          clear the screen (also Ctrl+L)",
            "# ",
            "# -- Keys ----------------------------------------------------",
            "#  Up / Down      history, Ctrl+R searches it",
            "#  Tab            complete names",
            "#  Ctrl+C         stop the running command, or copy a selection",
            "#  Ctrl+Shift+V   paste (also Ctrl+V and Shift+Insert)",
            "#  Ctrl+A / E     start / end of line, Ctrl+K / U / W cut, Ctrl+Y paste it"
        ] : [
            "# -- Commands ------------------------------------------------",
            "#  .help     show this help",
            "#  .clear    clear the screen (also Ctrl+L)",
            "#  .reset    reconnect / new session",
            "#  .history  show command history",
            "#  .docs     toggle the API reference panel",
            "#  exit()    close the window",
            "# ",
            "# -- Keys ----------------------------------------------------",
            "#  Enter          run (or run a loaded file)",
            "#  Up / Down      history, Ctrl+R searches it",
            "#  Ctrl+C         stop the running command, or copy a selection",
            "#  Ctrl+Shift+V   paste (also Ctrl+V and Shift+Insert)",
            "#  Ctrl+A / E     start / end of line, Ctrl+K / U / W cut, Ctrl+Y paste it",
            "#  Escape         cancel a loaded file",
            "# ",
            "# -- Tips ----------------------------------------------------",
            "#  var x = 10; x * 2      variables persist",
            "#  requirelib(\"filelib\")  then use filelib.*",
            "#  sendResp() / echo()    output is captured",
            "#  Open .agi files from the file manager to load them here;",
            "#  .ash shell scripts run in the shell (.sh ones ask first).",
            "#  bash()                 the shell: ls | grep x, nano, less, loops, ...",
            "#  bash(\"ls | wc -l\")     run one shell line, get its output"
        ]).forEach(function (l) { line("sys", l); });
    }

    function showHistory() {
        var h = st.histories.repl;
        if (!h.length) { line("sys", "# (no history yet)"); return; }
        h.forEach(function (c, i) { line("sys", "# " + (i + 1) + "  " + c); });
    }

    function loadFile(vpath) {
        ao_module_agirun("Terminal/backend/readfile.agi", {path: vpath}, function (content) {
            if (typeof content === "string" && content.indexOf("__ERROR__") === 0) {
                line("err", "x " + content.replace("__ERROR__", ""));
                return;
            }
            var codeLines = String(content).split("\n"), preview = Math.min(codeLines.length, 20);
            var filename = vpath.split("/").pop();
            line("file", "# Loaded: " + filename + "  (" + codeLines.length + " line" + (codeLines.length !== 1 ? "s" : "") + ")");
            line("dim", "# " + new Array(49).join("-"));
            for (var i = 0; i < preview; i++) {
                var n = String(i + 1);
                while (n.length < 3) n = " " + n;
                line("file", n + "  " + codeLines[i]);
            }
            if (codeLines.length > preview) line("dim", "     ... and " + (codeLines.length - preview) + " more lines");
            line("dim", "# " + new Array(49).join("-"));
            st.pendingCode = content;
            document.getElementById("pendingBanner").style.display = "block";
            fitSoon();
            term.focus();
        }, function () { line("err", "x Failed to read: " + vpath); });
    }

    // ── Shell scripts opened with the page ──────────────────────────────
    //
    // .ash (ArozOS shell) scripts run in the shell straight away; .sh
    // scripts were written for Linux shells, which run programs this shell
    // does not have, so the user is asked first.  Each runs from its own
    // folder: cd there, then sh, typed on the prompt as if by the user.

    function shQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

    function scriptCommand(vpath) {
        var slash = vpath.lastIndexOf("/");
        var dir = vpath.substring(0, slash), name = vpath.substring(slash + 1);
        if (dir === "" || dir.charAt(dir.length - 1) === ":") dir += "/";
        return "cd " + shQuote(dir) + " && sh " + shQuote(name);
    }

    // what the user would have typed, shown on its prompt, then run
    function typeLine(text) {
        term.write((st.shell ? st.prompt : paint("32", "> ")) + text + "\r\n");
        submit(text);
    }

    function nextScript() {
        var job = st.scripts[0], name = job.vpath.split("/").pop();
        if (job.ask) {
            if (/\.ash$/i.test(name))
                line("sys", "# " + name + " is an ArozOS shell script.  It will run in the shell once confirmed.");
            else {
                line("sys", "# " + name + " is a Linux shell script.  The ArozOS shell runs most sh syntax and its own");
                line("sys", "# commands (ls, grep, sed, awk, ...), but not the programs of a Linux system.");
            }
            ed.start({
                prompt: "Run " + name + " here? [y/N] ",
                history: [],
                onSubmit: function (text) {
                    if (/^\s*y(es)?\s*$/i.test(text)) job.ask = false;
                    else { st.scripts.shift(); line("sys", "# " + name + " was not run."); }
                    startPrompt();
                },
                onInterrupt: function () { st.scripts.shift(); startPrompt(); },
                onEof: function () { st.scripts.shift(); startPrompt(); }
            });
            return;
        }
        if (!st.shell) {
            if (job.entering) {
                st.scripts.shift();
                line("err", "x The shell did not start; " + name + " was not run.");
                startPrompt();
                return;
            }
            job.entering = true;
            typeLine("bash()");
            return;
        }
        st.scripts.shift();
        typeLine(scriptCommand(job.vpath));
    }

    function cancelPending() {
        st.pendingCode = null;
        var b = document.getElementById("pendingBanner");
        if (b && b.style.display !== "none") { b.style.display = "none"; fitSoon(); }
    }

    // Text from the docs panel goes into the line of the console
    function insertText(sig) {
        var pos;
        if (/\)$/.test(sig) && sig.lastIndexOf("(") >= 0) pos = sig.lastIndexOf("(") + 1;
        atConsole(function () { ed.setText(sig, pos); });
        term.focus();
    }

    function toggleDocs() {
        var open = window.TerminalDocs && window.TerminalDocs.toggle();
        fitSoon();
        term.focus();
        return open;
    }

    function setConn(state, label) {
        document.getElementById("connDot").className = "conn-dot " + state;
        document.getElementById("connLabel").textContent = label;
    }

    // ── Layout ──────────────────────────────────────────────────────────

    var fitTimer = null;
    function fitSoon() {
        clearTimeout(fitTimer);
        fitTimer = setTimeout(function () {
            try { fit.fit(); } catch (e) { /* hidden: nothing to measure */ }
        }, 30);
    }

    function init() {
        term = new Terminal({
            fontFamily: "'Cascadia Code', Consolas, 'Courier New', monospace",
            fontSize: 13,
            lineHeight: 1.15,
            cursorBlink: true,
            convertEol: true,
            scrollback: 5000,
            macOptionIsMeta: true,
            theme: {
                background: "#1e1e1e", foreground: "#d4d4d4", cursor: "#d4d4d4", selectionBackground: "#264f78",
                black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510",
                blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5",
                brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543",
                brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff"
            }
        });
        fit = new FitAddon.FitAddon();
        term.loadAddon(fit);
        term.open(document.getElementById("terminal"));
        term.attachCustomKeyEventHandler(keyFilter);
        term.onData(onData);
        term.onResize(function (size) {
            send({type: "resize", cols: size.cols, rows: size.rows});
            if (st.app) st.app.resize();
            else if (ed.active) ed.resize();
        });
        ed = new LineEditor(term);
        // bracketed paste: pasted text arrives in one piece
        term.write(ESC + "[?2004h");
        fit.fit();
        window.addEventListener("resize", fitSoon);
        if (window.ResizeObserver) new ResizeObserver(fitSoon).observe(document.getElementById("terminal"));
        term.focus();

        var list = ao_module_loadInputFiles();
        if (list && typeof list.cwd === "string") st.startDir = list.cwd;
        if (Array.isArray(list)) {
            // the file manager passes {filepath, filename}; plain paths are kept too
            list.forEach(function (item) {
                var vpath = String(item && typeof item === "object" ? item.filepath || "" : item).trim();
                if (vpath && /\.(agi|js)$/i.test(vpath)) st.pendingFiles.push(vpath);
                else if (vpath && /\.(ash|sh)$/i.test(vpath)) st.scripts.push({vpath: vpath, ask: true});
            });
        }
        // Escape (with nothing typed) drops a loaded file
        document.addEventListener("keydown", function (e) {
            if (e.key === "Escape" && st.pendingCode !== null && ed.active && ed.text === "") cancelPending();
        }, true);
        connect();
    }

    window.TerminalPage = {
        init: init,
        insertText: insertText,
        // the docs panel's examples, shown on the prompt by their first line
        runCode: function (code, label) {
            atConsole(function () {
                ed.setText(label || "");
                ed.finish("");
                remember(st.histories.repl, code);
                exec(code);
            });
            term.focus();
        },
        clear: function () { clearScreen(false); term.focus(); },
        reconnect: reconnect,
        help: function () { showHelp(); term.focus(); },
        toggleDocs: toggleDocs,
        focus: function () { if (term) term.focus(); }
    };
})();
