/*
    Terminal shell applets: full-screen programs and windows

    nano       text editor
    less/more  pager
    open       files and folders in windows of the desktop
    tput       terminal capabilities for scripts

    nano and the pager run in the browser, drawn on the xterm.js terminal
    (web/Terminal/js/nano.js and pager.js).  The applet starts one with
    c.runApp(app, payload, handler) and then answers its file requests
    until the user leaves it:

        {op: "stat",  name}                    -> {ok, exists, isDir, path}
        {op: "read",  name}                    -> {ok, exists, content, path}
        {op: "write", name, content, mode}     -> {ok, path}
                       mode: "overwrite" (default), "append", "prepend"

    Names are relative to the shell's working folder; every answer that
    failed is {ok: false, error}.  On a terminal that cannot run them (the
    plain output view, a pipe) less and more print their input like cat,
    and nano says it needs the terminal.

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet;

    // Largest file nano and the pager load: everything goes to the browser.
    var MAX_OPEN = 16 * 1024 * 1024;

    function fileOps(c, readOnly) {
        return function (req) {
            var name = req && req.name !== undefined ? String(req.name) : "";
            if (name === "") return {ok: false, error: "No file name"};
            try {
                var path = c.resolve(name);
                switch (req.op) {
                    case "stat":
                        return {ok: true, exists: c.exists(path), isDir: c.isDir(path), path: path};
                    case "read":
                        if (c.isDir(path)) return {ok: false, error: name + " is a directory"};
                        if (!c.fileExists(path)) return {ok: true, exists: false, content: "", path: path};
                        var size = c.fs.filesize(path);
                        if (size > MAX_OPEN) {
                            return {ok: false, error: name + " is too large to open here (" + U.humanSize(size) + ", the limit is " + U.humanSize(MAX_OPEN) + ")"};
                        }
                        return {ok: true, exists: true, content: c.fs.readFile(path), path: path};
                    case "write":
                        if (readOnly) return {ok: false, error: "Opened in view mode"};
                        if (c.isDir(path)) return {ok: false, error: name + " is a directory"};
                        if (!c.isDir(P.parent(path))) return {ok: false, error: "No such directory: " + P.parent(path)};
                        var text = req.content === undefined || req.content === null ? "" : String(req.content);
                        if (req.mode === "append" && c.fileExists(path)) c.fs.appendFile(path, text);
                        else if (req.mode === "prepend" && c.fileExists(path)) c.fs.writeFile(path, text + c.fs.readFile(path));
                        else c.fs.writeFile(path, text);
                        return {ok: true, path: path};
                }
                return {ok: false, error: "unknown request " + req.op};
            } catch (e) {
                return {ok: false, error: U.errText(e)};
            }
        };
    }

    function canRunApps(c) { return !!(c.tty && c.term && c.term.apps); }

    // "+LINE[,COL]" -> {line, col}
    function position(arg) {
        var m = /^\+(-?[0-9]*)(?:,(-?[0-9]*))?$/.exec(arg);
        if (!m) return null;
        return {line: m[1] === "" ? 0 : parseInt(m[1], 10), col: m[2] === undefined || m[2] === "" ? 0 : parseInt(m[2], 10)};
    }

    // ── nano ────────────────────────────────────────────────────────────────

    applet("nano", "[-lvi] [-T N] [+LINE[,COL]] [FILE]...", "edit text files (Ctrl+O save, Ctrl+X exit, Ctrl+G help)", function (c) {
        var files = [], at = null, opts = {lineNumbers: false, view: false, autoIndent: false, tabSize: 8};
        for (var k = 0; k < c.args.length; k++) {
            var a = c.args[k], pos = position(a);
            if (pos) { at = pos; continue; }
            if (a === "--") { for (k++; k < c.args.length; k++) files.push({name: c.args[k]}); break; }
            if (a === "--linenumbers") { opts.lineNumbers = true; continue; }
            if (a === "--view") { opts.view = true; continue; }
            if (a === "--autoindent") { opts.autoIndent = true; continue; }
            var tm = /^(?:-T|--tabsize=?)(.*)$/.exec(a);
            if (tm) {
                var tv = tm[1] !== "" ? tm[1] : c.args[++k];
                if (!/^[1-9][0-9]?$/.test(tv || "")) c.fail("invalid tab size: " + tv, 2);
                opts.tabSize = parseInt(tv, 10);
                continue;
            }
            if (/^-[A-Za-z]+$/.test(a)) {
                for (var j = 1; j < a.length; j++) {
                    var f = a.charAt(j);
                    if (f === "l") opts.lineNumbers = true;
                    else if (f === "v") opts.view = true;
                    else if (f === "i") opts.autoIndent = true;
                    else c.fail("invalid option -- '" + f + "'", 2);
                }
                continue;
            }
            files.push({name: a, line: at ? at.line : 0, col: at ? at.col : 0});
            at = null;
        }
        if (!canRunApps(c)) c.fail("nano needs the terminal; it cannot run in this view or with its output redirected", 1);
        for (k = 0; k < files.length; k++) {
            var path = c.resolve(files[k].name);
            if (c.isDir(path)) c.fail(files[k].name + " is a directory", 1);
        }
        return c.runApp("nano", {files: files, options: opts}, fileOps(c, opts.view));
    });

    // ── less / more ─────────────────────────────────────────────────────────

    function pager(c, more) {
        var opts = {lineNumbers: false, chop: false, ignoreCase: false, smartCase: false, raw: false,
                    quitIfOneScreen: more, quitAtEnd: more, more: more, start: 0, pattern: ""};
        var names = [];
        for (var k = 0; k < c.args.length; k++) {
            var a = c.args[k];
            if (a === "--") { names = names.concat(c.args.slice(k + 1)); break; }
            if (/^\+[0-9]+$/.test(a)) { opts.start = parseInt(a.substring(1), 10); continue; }
            if (/^\+\//.test(a)) { opts.pattern = a.substring(2); continue; }
            if (/^-[0-9]+$/.test(a) && more) continue;            // more -NUM: page size, ignored
            if (a.length > 1 && a.charAt(0) === "-") {
                for (var j = 1; j < a.length; j++) {
                    var f = a.charAt(j);
                    if (f === "N") opts.lineNumbers = true;
                    else if (f === "n") opts.lineNumbers = false;
                    else if (f === "S") opts.chop = true;
                    else if (f === "i") opts.smartCase = true;
                    else if (f === "I") opts.ignoreCase = true;
                    else if (f === "R" || f === "r") opts.raw = true;
                    else if (f === "F") opts.quitIfOneScreen = true;
                    else if (f === "E" || f === "e") opts.quitAtEnd = true;
                    else if ("XKcdflpsu".indexOf(f) >= 0) continue;  // accepted, no effect here
                    else c.fail("invalid option -- '" + f + "'", 2);
                }
                continue;
            }
            names.push(a);
        }

        var files = [];
        if (names.length === 0) {
            if (!c.stdin || c.stdin.isTerminal || c.stdin.unattached) c.fail("missing filename (\"" + c.name + " --help\" for help)", 1);
            files.push({name: "(standard input)", content: c.stdin.readAll()});
        }

        if (!canRunApps(c)) {
            // not on the terminal: print everything, like cat
            var st = 0;
            if (files.length) c.out(files[0].content);
            for (k = 0; k < names.length; k++) {
                c.checkInterrupt();
                try { c.out(U.readInput(c, names[k])); }
                catch (e) { c.warn(U.errText(e)); st = 1; }
            }
            return st;
        }

        var bad = 0;
        for (k = 0; k < names.length; k++) {
            var path = names[k] === "-" ? "" : c.resolve(names[k]);
            if (names[k] === "-") {
                files.push({name: "(standard input)", content: c.stdin && !c.stdin.isTerminal ? c.stdin.readAll() : ""});
            } else if (c.isDir(path)) {
                c.warn(names[k] + " is a directory"); bad++;
            } else if (!c.fileExists(path)) {
                c.warn(names[k] + ": No such file or directory"); bad++;
            } else {
                files.push({name: names[k]});
            }
        }
        if (files.length === 0) return 1;
        var status = c.runApp("pager", {files: files, options: opts}, fileOps(c, true));
        return bad ? 1 : status;
    }

    applet("less", "[-NSiIRFE] [+LINE] [+/PATTERN] [FILE]...", "page through text (q quits, / searches, h for help)", function (c) {
        return pager(c, false);
    });
    applet("more", "[FILE]...", "page through text one screen at a time", function (c) {
        return pager(c, true);
    });

    // ── open ────────────────────────────────────────────────────────────────

    // Each file gets a window, so "open *" must not open a whole photo album
    var MAX_WINDOWS = 20;

    var NOT_OPENED = {
        blocked: "the browser blocked the new window, allow pop-ups for this site",
        failed: "the server did not answer"
    };

    applet("open", "FILE...", "open files with their default app, folders in the File Manager", function (c) {
        var args = U.getopt(c.args, "").args, status = 0;
        if (!args.length) c.fail("missing file operand");
        if (args.length > MAX_WINDOWS) c.fail("that would be " + args.length + " windows, at most " + MAX_WINDOWS + " open at once");
        args.forEach(function (arg) {
            var path = c.resolve(arg), dir = c.isDir(path), error = "No such file or directory";
            if (dir || c.fileExists(path)) error = c.open(dir ? P.dirSlash(path) : path);
            if (!error) return;
            c.warn(arg + ": " + (NOT_OPENED[error] || error));
            status = 1;
        });
        return status;
    });

    // ── tput ────────────────────────────────────────────────────────────────

    var ESC = String.fromCharCode(27);
    var CAPS = {
        bold: "[1m", dim: "[2m", sitm: "[3m", ritm: "[23m", smul: "[4m", rmul: "[24m",
        blink: "[5m", rev: "[7m", smso: "[7m", rmso: "[27m", invis: "[8m", sgr0: "[0m",
        clear: "[H" + ESC + "[2J", home: "[H", el: "[K", el1: "[1K", ed: "[J",
        civis: "[?25l", cnorm: "[?25h", cvvis: "[?25h", smcup: "[?1049h", rmcup: "[?1049l",
        sc: "7", rc: "8", cuu1: "[A", cud1: "[B", cuf1: "[C", cub1: "[D"
    };

    function colorCode(n, base) {
        if (n < 8) return ESC + "[" + (base + n) + "m";
        if (n < 16) return ESC + "[" + (base + 60 + n - 8) + "m";
        return ESC + "[" + (base + 8) + ";5;" + n + "m";
    }

    applet("tput", "CAPNAME [ARGS]...", "terminal capabilities: cols lines colors bold setaf N sgr0 cup R C ...", function (c) {
        // the session's terminal, also inside $(...) where output is captured
        var term = c.sh.terminal();
        var cap = c.args[0];
        if (cap === undefined) c.fail("usage: tput CAPNAME [ARGS]...", 2);
        if (cap === "-T" || cap.indexOf("-T") === 0) c.fail("-T is not supported", 2);
        if (cap === "cols") { c.out((term && term.cols ? term.cols : 80) + "\n"); return 0; }
        if (cap === "lines") { c.out((term && term.rows ? term.rows : 24) + "\n"); return 0; }
        if (cap === "colors") { c.out((term && term.color ? 256 : -1) + "\n"); return 0; }
        if (cap === "longname") { c.out(term && term.color ? "xterm with 256 colors\n" : "dumb terminal\n"); return 0; }
        var known = CAPS[cap] !== undefined || cap === "setaf" || cap === "setab" || cap === "cup" ||
                    cap === "cuu" || cap === "cud" || cap === "cuf" || cap === "cub" || cap === "init" || cap === "reset";
        if (!known) c.fail("unknown terminfo capability '" + cap + "'", 4);
        // a terminal without colours has none of these
        if (!term || !term.color) return 1;
        var n = function (i) {
            var v = c.args[i];
            if (!/^[0-9]+$/.test(v || "")) c.fail(cap + ": needs a number", 2);
            return parseInt(v, 10);
        };
        var out;
        if (cap === "setaf") out = colorCode(n(1), 30);
        else if (cap === "setab") out = colorCode(n(1), 40);
        else if (cap === "cup") out = ESC + "[" + (n(1) + 1) + ";" + (n(2) + 1) + "H";
        else if (cap === "cuu" || cap === "cud" || cap === "cuf" || cap === "cub") {
            out = ESC + "[" + n(1) + {cuu: "A", cud: "B", cuf: "C", cub: "D"}[cap];
        } else if (cap === "init" || cap === "reset") out = ESC + "[0m" + ESC + "[?25h";
        else out = ESC + CAPS[cap];
        c.out(out);
        return 0;
    });

})(TermShell);
