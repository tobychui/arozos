/*
    Terminal: top, drawn in the page (backend/shell/procs.js serves it)

    Every few seconds it asks the applet for a reading, {op: "sample",
    commands}, and draws the summary lines the server formatted above a
    table of processes it sorts and filters itself.  Users who are not
    administrators get the summary and a note instead of the table.

    Keys: q Ctrl+C quit; Space Enter refresh; P M N T sort by CPU, memory,
    PID, time; < > sort by the next column; R reverse; c command lines;
    i idle processes; d s delay; u user; Up Down PgUp PgDn Home End
    scroll; h ? help; Ctrl+L redraw; k only says that processes cannot be
    stopped from here.

    A host gives: write(s), cols(), rows(), request(op, args, cb),
    exit(status), and optionally later(fn, ms) -> cancel function.
*/
(function (root) {
    "use strict";

    var node = typeof module === "object" && module.exports;
    var W = node ? require("./wcwidth.js") : root.TermWidth;
    var S = node ? require("./screen.js") : root.TermScreen;
    var ESC = "\x1b";
    var MIN_DELAY = 0.5;

    // ── Formatting, as procs.js prints it ────────────────────────────────

    function pad(s, w) { s = String(s); while (s.length < w) s = " " + s; return s; }
    function padRight(s, w) { s = String(s); while (s.length < w) s += " "; return s; }
    function two(n) { return n < 10 ? "0" + n : String(n); }
    function fixed(n, d) { return (Number(n) || 0).toFixed(d); }

    function shortUser(name, width) {
        name = String(name || "?");
        var slash = name.lastIndexOf("\\");
        if (slash >= 0) name = name.substring(slash + 1);
        return width && name.length > width ? name.substring(0, width - 1) + "+" : name;
    }

    function timePlus(sec) {
        var cs = Math.floor((sec || 0) * 100), m = Math.floor(cs / 6000);
        return m + ":" + two(Math.floor(cs / 100) % 60) + "." + two(cs % 100);
    }

    function kib(bytes) {
        var k = Math.round((bytes || 0) / 1024);
        return k < 10000000 ? String(k) : fixed(k / 1048576, 1) + "g";
    }

    function commandOf(p, full) {
        if (full && p.command) return p.command;
        return p.name || (p.command ? p.command.split(" ")[0] : "?");
    }

    // the table's columns, in order; sort keys match procs.js
    var COLUMNS = [
        {key: "pid", head: "    PID", get: function (p) { return pad(p.pid, 7); }},
        {key: "user", head: "USER    ", get: function (p) { return padRight(shortUser(p.user, 8), 8); }},
        {key: "cpu", head: " %CPU", get: function (p) { return pad(fixed(p.cpu, 1), 5); }},
        {key: "mem", head: " %MEM", get: function (p) { return pad(fixed(p.mem, 1), 5); }},
        {key: "rss", head: "     RES", get: function (p) { return pad(kib(p.rss), 8); }},
        {key: "state", head: "S", get: function (p) { return padRight(p.state || "?", 1); }},
        {key: "time", head: "    TIME+", get: function (p) { return pad(timePlus(p.time), 9); }},
        {key: "comm", head: "COMMAND", get: null}
    ];
    var SORT_ORDER = ["pid", "user", "cpu", "mem", "rss", "time", "comm"];

    var KEYS = {
        pid: function (p) { return p.pid; },
        ppid: function (p) { return p.ppid; },
        user: function (p) { return shortUser(p.user).toLowerCase(); },
        comm: function (p) { return String(p.name || "").toLowerCase(); },
        cpu: function (p) { return p.cpu; },
        mem: function (p) { return p.rss; },
        rss: function (p) { return p.rss; },
        vsz: function (p) { return p.vms; },
        time: function (p) { return p.time; },
        start: function (p) { return p.started; },
        threads: function (p) { return p.threads; }
    };

    var HELP = [
        "Help for top",
        "",
        "  Space Enter        refresh now",
        "  d s                change the delay between readings",
        "  P M N T            sort by CPU, memory, PID, time",
        "  < >                sort by the column to the left or right",
        "  R                  reverse the order",
        "  c                  show command lines or names",
        "  i                  hide or show idle processes",
        "  u                  show one user's processes (blank: all)",
        "  Up Down PgUp PgDn  scroll",
        "  Home End           first or last process",
        "  Ctrl+L             redraw",
        "  q Ctrl+C           quit",
        "",
        "Processes cannot be stopped from here.",
        "",
        "Press any key to go back."
    ];

    function Top(host, msg) {
        var o = (msg && msg.options) || {};
        this.host = host;
        this.delay = typeof o.delay === "number" && !isNaN(o.delay) ? Math.max(o.delay, MIN_DELAY) : 3;
        this.sort = o.sort && o.sort.length && KEYS[o.sort[0].key] ? {key: o.sort[0].key, desc: !!o.sort[0].desc} : {key: "cpu", desc: true};
        this.command = !!o.command;
        this.idle = o.idle !== false;
        this.users = o.users || [];
        this.pids = o.pids || [];
        this.iterations = o.iterations > 0 ? o.iterations : 0;
        this.readings = 0;
        this.data = null;
        this.scroll = 0;
        this.prompt = null;      // {label, text, apply(text)}
        this.message = "";
        this.help = false;
        this.done = false;
        this.busy = false;
        this.again = false;      // refresh once the reading under way is in
        this.cancel = null;
        this.screen = new S(host);
    }

    Top.prototype.later = function (fn, ms) {
        if (this.host.later) return this.host.later(fn, ms);
        var id = setTimeout(fn, ms);
        return function () { clearTimeout(id); };
    };

    Top.prototype.start = function () {
        this.host.write(ESC + "[?1049h" + ESC + "[H" + ESC + "[2J");
        this.screen.invalidate();
        this.draw();
        this.refresh();
    };

    Top.prototype.refresh = function () {
        if (this.done) return;
        if (this.busy) { this.again = true; return; }
        if (this.cancel) { this.cancel(); this.cancel = null; }
        var self = this;
        this.busy = true;
        this.host.request("sample", {commands: this.command}, function (res) {
            self.busy = false;
            if (self.done) return;
            if (!res || !res.ok) self.message = (res && res.error) || "No reading";
            else { self.data = res; self.readings++; }
            self.draw();
            if (self.iterations && self.readings >= self.iterations) { self.finish(0); return; }
            if (self.again) { self.again = false; self.refresh(); return; }
            self.cancel = self.later(function () { self.cancel = null; self.refresh(); }, Math.round(self.delay * 1000));
        });
    };

    // ── The table ───────────────────────────────────────────────────────

    Top.prototype.hasStates = function () {
        var p = this.data && this.data.procs;
        for (var i = 0; p && i < p.length; i++) if (p[i].state) return true;
        return false;
    };

    Top.prototype.list = function () {
        var procs = (this.data && this.data.procs) || [], out = [], self = this;
        for (var i = 0; i < procs.length; i++) {
            var p = procs[i];
            if (!this.idle && !(p.cpu > 0 || p.state === "R")) continue;
            if (this.pids.length && this.pids.indexOf(String(p.pid)) < 0) continue;
            if (this.users.length) {
                var ok = false;
                for (var u = 0; u < this.users.length && !ok; u++) {
                    var want = this.users[u].toLowerCase();
                    ok = shortUser(p.user).toLowerCase() === want || String(p.user).toLowerCase() === want;
                }
                if (!ok) continue;
            }
            out.push(p);
        }
        var f = KEYS[this.sort.key], desc = this.sort.desc;
        out.sort(function (a, b) {
            var x = f(a), y = f(b);
            if (x < y) return desc ? 1 : -1;
            if (x > y) return desc ? -1 : 1;
            return a.pid - b.pid;
        });
        self.shown = out.length;
        return out;
    };

    Top.prototype.columns = function () {
        var states = this.hasStates();
        return COLUMNS.filter(function (c) { return states || c.key !== "state"; });
    };

    Top.prototype.headRow = function (cols) {
        var self = this, parts = this.columns().map(function (c) {
            return c.key === self.sort.key ? ESC + "[1m" + c.head + ESC + "[22m" : c.head;
        });
        var text = parts.join(" "), plain = this.columns().map(function (c) { return c.head; }).join(" ");
        var width = W.text(plain);
        if (width > cols) return {text: ESC + "[7m" + S.row(S.cells(plain), 0, cols).text + ESC + "[0m", width: cols};
        return {text: ESC + "[7m" + text + S.spaces(cols - width) + ESC + "[0m", width: cols};
    };

    Top.prototype.procRow = function (p, cols) {
        var self = this, parts = this.columns().map(function (c) { return c.get ? c.get(p) : commandOf(p, self.command); });
        var seg = S.row(S.cells(parts.join(" ")), 0, cols);
        if (p.state === "R") return {text: ESC + "[1m" + seg.text + ESC + "[0m", width: seg.width};
        return seg;
    };

    Top.prototype.tableRows = function () { return Math.max(this.host.rows() - this.headerLines().length - 2, 1); };

    Top.prototype.headerLines = function () { return this.data ? this.data.header || [] : ["top - reading..."]; };

    Top.prototype.clampScroll = function () {
        var max = Math.max((this.shown || 0) - this.tableRows(), 0);
        if (this.scroll > max) this.scroll = max;
        if (this.scroll < 0) this.scroll = 0;
    };

    Top.prototype.draw = function () {
        if (this.done) return;
        var cols = this.host.cols(), total = this.host.rows(), rows = [], i;
        if (this.help) {
            for (i = 0; i < total; i++) rows.push(i < HELP.length ? S.row(S.cells(HELP[i]), 0, cols) : "");
            this.screen.draw(rows, null);
            return;
        }
        var header = this.headerLines();
        for (i = 0; i < header.length && rows.length < total; i++) rows.push(S.row(S.cells(header[i]), 0, cols));
        var cursor = null;
        if (this.prompt) {
            var line = this.prompt.label + this.prompt.text;
            rows.push(S.row(S.cells(line), 0, cols));
            cursor = {row: rows.length - 1, col: Math.min(W.text(line), cols - 1)};
        } else if (this.message) {
            rows.push({text: ESC + "[1m" + S.row(S.cells(this.message), 0, cols).text + ESC + "[0m", width: Math.min(W.text(this.message), cols)});
        } else rows.push("");
        if (this.data && this.data.procs) {
            if (rows.length < total) rows.push(this.headRow(cols));
            var list = this.list();
            this.clampScroll();
            for (i = this.scroll; i < list.length && rows.length < total; i++) rows.push(this.procRow(list[i], cols));
        } else if (this.data && this.data.note && rows.length < total) {
            rows.push(S.row(S.cells(this.data.note), 0, cols));
        }
        while (rows.length < total) rows.push("");
        this.screen.draw(rows.slice(0, total), cursor);
    };

    // ── Keys ────────────────────────────────────────────────────────────

    Top.prototype.ask = function (label, apply) {
        this.prompt = {label: label, text: "", apply: apply};
        this.draw();
    };

    Top.prototype.setSort = function (key, desc) {
        if (this.sort.key === key) this.sort.desc = !this.sort.desc;
        else this.sort = {key: key, desc: desc};
        this.scroll = 0;
    };

    Top.prototype.key = function (k) {
        if (this.done) return;
        var ch = k.name === "char" ? k.ch : "", ctrl = !!k.ctrl, alt = !!k.alt, self = this;
        this.message = "";

        if (this.prompt) {
            var pr = this.prompt;
            if (k.name === "enter") { this.prompt = null; pr.apply(pr.text.replace(/^\s+|\s+$/g, "")); }
            else if (k.name === "escape" || (ctrl && (ch === "c" || ch === "g"))) this.prompt = null;
            else if (k.name === "backspace") pr.text = pr.text.substring(0, pr.text.length - 1);
            else if (k.name === "paste") pr.text += k.text.split(/\r?\n/)[0];
            else if (ch && !ctrl && !alt) pr.text += ch;
            this.draw();
            return;
        }
        if (this.help) { this.help = false; this.draw(); return; }

        if ((ch === "q" && !ctrl) || (ctrl && ch === "c")) { this.finish(0); return; }
        var page = this.tableRows();
        if (ctrl && ch === "l") this.screen.invalidate();
        else if (k.name === "enter" || ch === " ") { this.refresh(); }
        else if (ch === "h" || ch === "?") this.help = true;
        else if (ch === "P") this.setSort("cpu", true);
        else if (ch === "M") this.setSort("mem", true);
        else if (ch === "N") this.setSort("pid", false);
        else if (ch === "T") this.setSort("time", true);
        else if (ch === "R") this.sort.desc = !this.sort.desc;
        else if (ch === "<" || ch === ">") {
            var at = SORT_ORDER.indexOf(this.sort.key), next = at < 0 ? 2 : at + (ch === "<" ? -1 : 1);
            if (next >= 0 && next < SORT_ORDER.length) this.sort.key = SORT_ORDER[next];
        } else if (ch === "c") {
            this.command = !this.command;
            this.refresh();
        } else if (ch === "i") {
            this.idle = !this.idle;
            this.scroll = 0;
        } else if (ch === "d" || ch === "s") {
            this.ask("Change delay from " + this.delay.toFixed(1) + " to ", function (t) {
                if (t === "") return;
                var v = parseFloat(t);
                if (isNaN(v) || v < 0) { self.message = "Unacceptable floating point"; return; }
                self.delay = Math.max(v, MIN_DELAY);
                if (v < MIN_DELAY) self.message = "The shortest delay is " + MIN_DELAY + " seconds";
                self.refresh();
            });
            return;
        } else if (ch === "u" || ch === "U") {
            this.ask("Which user (blank for all) ", function (t) {
                self.users = t === "" ? [] : [t];
                self.scroll = 0;
            });
            return;
        } else if (ch === "k") this.message = "Processes cannot be stopped from here";
        else if (k.name === "down") this.scroll++;
        else if (k.name === "up") this.scroll--;
        else if (k.name === "pagedown") this.scroll += page;
        else if (k.name === "pageup") this.scroll -= page;
        else if (k.name === "home") this.scroll = 0;
        else if (k.name === "end") this.scroll = this.shown || 0;
        else if (k.name !== "escape" && (ch || k.name)) this.message = "Unknown command - try 'h' for help";
        this.clampScroll();
        this.draw();
    };

    Top.prototype.resize = function () {
        if (this.done) return;
        this.screen.invalidate();
        this.clampScroll();
        this.draw();
    };

    Top.prototype.finish = function (status) {
        if (this.done) return;
        this.done = true;
        if (this.cancel) { this.cancel(); this.cancel = null; }
        this.host.write(ESC + "[?1049l" + ESC + "[?25h");
        this.host.exit(status);
    };

    var api = {create: function (host, msg) { return new Top(host, msg); }, HELP: HELP};
    if (node) module.exports = api;
    else root.TermTop = api;
})(this);
