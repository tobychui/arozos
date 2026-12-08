/*
    Terminal: the pager behind less and more (backend/shell/interactive.js)

    less draws on the alternate screen; more prints page by page on the
    normal screen, so what was read stays in the scrollback, and ends at
    the end of the text.  less -F (and more) print a text that fits on one
    screen straight away.

    less keys: q quit; Space f PgDn / b PgUp page; j Enter Down / k Up
    line; d / u half page; g < Home / G > End (with a count: that line);
    /pattern ?pattern search, n N again; Left Right scroll sideways with
    -S; -N -S -i (typed) toggle line numbers, chopping, case; :n :p next /
    previous file; = file details; h help; r redraw.

    A host gives: write(s), cols(), rows(), request(op, args, cb), exit(status).
*/
(function (root) {
    "use strict";

    var node = typeof module === "object" && module.exports;
    var W = node ? require("./wcwidth.js") : root.TermWidth;
    var S = node ? require("./screen.js") : root.TermScreen;
    var ESC = "\x1b";

    var HELP = [
        "                   SUMMARY OF PAGER COMMANDS",
        "",
        "  Commands marked with * may be preceded by a number, N.",
        "",
        "  h  H                 Display this help.",
        "  q  :q  Q  ZZ         Exit.",
        "",
        "                           MOVING",
        "",
        "  e  ^E  j  ^N  CR  *  Forward  one line   (or N lines).",
        "  y  ^Y  k  ^K  ^P  *  Backward one line   (or N lines).",
        "  f  ^F  ^V  SPACE  *  Forward  one window (or N lines).",
        "  b  ^B  ESC-v      *  Backward one window (or N lines).",
        "  d  ^D             *  Forward  one half-window.",
        "  u  ^U             *  Backward one half-window.",
        "  RightArrow           Right one half screen width (with -S).",
        "  LeftArrow            Left  one half screen width (with -S).",
        "  g  <  ESC-<       *  Go to first line in file (or line N).",
        "  G  >  ESC->       *  Go to last line in file (or line N).",
        "  r  ^R  ^L            Repaint screen.",
        "",
        "                          SEARCHING",
        "",
        "  /pattern          *  Search forward for (N-th) matching line.",
        "  ?pattern          *  Search backward for (N-th) matching line.",
        "  n                 *  Repeat previous search (for N-th occurrence).",
        "  N                 *  Repeat previous search in reverse direction.",
        "",
        "                        CHANGING FILES",
        "",
        "  :n                *  Examine the (N-th) next file from the command line.",
        "  :p                *  Examine the (N-th) previous file from the command line.",
        "  :x                *  Examine the first (or N-th) file from the command line.",
        "  =  ^G  :f            Print current file name.",
        "",
        "                           OPTIONS",
        "",
        "  -N                   Toggle line numbers.",
        "  -S                   Toggle chopping of long lines.",
        "  -i                   Toggle ignoring case in searches.",
        "",
        "  Press q to leave this help."
    ];

    function splitText(text) {
        var lines = String(text).split("\n");
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].charAt(lines[i].length - 1) === "\r") lines[i] = lines[i].substring(0, lines[i].length - 1);
        }
        return lines;
    }

    function Pager(host, msg) {
        this.host = host;
        this.opts = msg.options || {};
        this.files = msg.files || [];
        this.fileIdx = 0;
        this.lines = [];
        this.top = {line: 0, sub: 0};
        this.cache = {};
        this.cacheKey = "";
        this.count = "";
        this.pending = "";       // first key of a two key command (":", "-", "Z", ESC)
        this.prompt = null;      // {kind: "/" or "?", text}
        this.message = "";
        this.pattern = null;     // {source, re, back}
        this.hscroll = 0;
        this.showName = true;
        this.saved = null;       // where to go back to from the help
        this.done = false;
        this.screen = new S(host);
    }

    Pager.prototype.start = function () {
        var self = this;
        this.load(0, function () {
            var single = self.files.length === 1;
            if (single && (self.opts.quitIfOneScreen || self.opts.more) && self.fitsOneScreen()) {
                self.printAll();
                self.finish(0);
                return;
            }
            if (self.opts.more) { self.moreStart(); return; }
            self.host.write(ESC + "[?1049h" + ESC + "[H" + ESC + "[2J");
            self.altScreen = true;
            self.screen.invalidate();
            if (self.opts.start > 0) self.top = {line: Math.min(self.opts.start - 1, Math.max(self.lines.length - 1, 0)), sub: 0};
            if (self.opts.pattern) self.setPattern(self.opts.pattern, false, true);
            self.clampTop();
            self.draw();
        });
    };

    Pager.prototype.load = function (idx, cb) {
        var self = this, f = this.files[idx];
        this.fileIdx = idx;
        this.cache = {};
        this.top = {line: 0, sub: 0};
        this.hscroll = 0;
        this.showName = true;
        if (f.content !== undefined) { this.lines = splitText(f.content); cb(); return; }
        this.lines = [];
        this.host.request("read", {name: f.name}, function (res) {
            if (!res.ok) { self.message = res.error || "cannot read " + f.name; f.content = ""; }
            else f.content = res.content;
            self.lines = splitText(f.content);
            cb();
        });
    };

    // ── Layout ──────────────────────────────────────────────────────────

    Pager.prototype.gutter = function () { return this.opts.lineNumbers ? 8 : 0; };
    Pager.prototype.textWidth = function () { return Math.max(this.host.cols() - this.gutter(), 4); };
    Pager.prototype.pageRows = function () { return Math.max(this.host.rows() - 1, 1); };

    // The screen rows of a line: [{from, to}] in columns of its cells
    Pager.prototype.layout = function (li) {
        var key = this.textWidth() + "|" + !!this.opts.chop + "|" + !!this.opts.raw;
        if (key !== this.cacheKey) { this.cache = {}; this.cacheKey = key; }
        var hit = this.cache[li];
        if (hit) return hit;
        var cells = S.cells(this.lines[li] || "", {raw: this.opts.raw}), rows = [], width = this.textWidth();
        if (this.opts.chop || cells.length === 0) {
            rows.push(0);
        } else {
            var start = 0, used = 0;
            rows.push(0);
            for (var k = 0; k < cells.length; k++) {
                if (used + cells[k].w > width && used > 0) { start = cells[k].c; rows.push(start); used = 0; }
                used += cells[k].w;
            }
        }
        hit = {cells: cells, rows: rows};
        this.cache[li] = hit;
        return hit;
    };

    Pager.prototype.forward = function (pos, n) {
        var p = {line: pos.line, sub: pos.sub}, moved = 0;
        while (moved < n) {
            if (p.sub + 1 < this.layout(p.line).rows.length) p.sub++;
            else if (p.line + 1 < this.lines.length) { p.line++; p.sub = 0; }
            else break;
            moved++;
        }
        return p;
    };
    Pager.prototype.backward = function (pos, n) {
        var p = {line: pos.line, sub: pos.sub}, moved = 0;
        while (moved < n) {
            if (p.sub > 0) p.sub--;
            else if (p.line > 0) { p.line--; p.sub = this.layout(p.line).rows.length - 1; }
            else break;
            moved++;
        }
        return p;
    };
    Pager.prototype.lastPos = function () {
        var li = Math.max(this.lines.length - 1, 0);
        return {line: li, sub: this.layout(li).rows.length - 1};
    };
    Pager.prototype.maxTop = function () { return this.backward(this.lastPos(), this.pageRows() - 1); };
    Pager.prototype.before = function (a, b) { return a.line < b.line || (a.line === b.line && a.sub < b.sub); };
    Pager.prototype.clampTop = function () {
        var max = this.maxTop();
        if (this.before(max, this.top)) this.top = max;
    };
    Pager.prototype.atEnd = function () { return !this.before(this.top, this.maxTop()); };

    Pager.prototype.fitsOneScreen = function () {
        var rows = 0, limit = this.pageRows();
        for (var i = 0; i < this.lines.length; i++) {
            rows += this.layout(i).rows.length;
            if (rows > limit) return false;
        }
        return true;
    };

    // ── Drawing ─────────────────────────────────────────────────────────

    Pager.prototype.matchRanges = function (li) {
        if (!this.pattern) return null;
        var text = S.plain(this.lines[li], this.opts.raw), re = this.pattern.reAll, out = [], m;
        re.lastIndex = 0;
        while ((m = re.exec(text)) !== null) {
            if (m[0] === "") { re.lastIndex++; continue; }
            out.push([m.index, m.index + m[0].length]);
            if (out.length > 200) break;
        }
        return out.length ? out : null;
    };

    Pager.prototype.draw = function () {
        if (this.done) return;
        var rows = [], cols = this.host.cols(), n = this.pageRows(), p = {line: this.top.line, sub: this.top.sub};
        var width = this.textWidth(), gut = this.gutter(), more = true;
        for (var r = 0; r < n; r++) {
            if (!more || this.lines.length === 0) { rows.push(ESC + "[1m~" + ESC + "[0m"); continue; }
            var lay = this.layout(p.line), ranges = this.matchRanges(p.line);
            var from = this.opts.chop ? this.hscroll : lay.rows[p.sub];
            var to = p.sub + 1 < lay.rows.length ? lay.rows[p.sub + 1] : Infinity;
            var cells = lay.cells;
            if (!this.opts.chop && to !== Infinity) {
                cells = cells.filter(function (c) { return c.c < to; });
            }
            var seg = S.row(cells, from, width, ranges ? function (cell) {
                for (var k = 0; k < ranges.length; k++) if (cell.p >= ranges[k][0] && cell.p < ranges[k][1]) return "7";
                return "";
            } : null);
            var prefix = "";
            if (gut) {
                var num = p.sub === 0 ? String(p.line + 1) : "";
                prefix = S.spaces(gut - 1 - num.length) + num + " ";
            }
            rows.push({text: prefix + seg.text, width: gut + seg.width});
            var nx = this.forward(p, 1);
            if (nx.line === p.line && nx.sub === p.sub) more = false;
            p = nx;
        }
        rows.push(this.statusRow(cols));
        var cursorCol = Math.min(W.text(rows[rows.length - 1].text || rows[rows.length - 1]), cols - 1);
        this.screen.draw(rows, {row: n, col: cursorCol});
    };

    Pager.prototype.statusRow = function (cols) {
        var rev = function (s) { return ESC + "[7m" + s + ESC + "[0m"; };
        if (this.prompt) return this.prompt.kind + this.prompt.text;
        if (this.pending === ":" || this.pending === "-") return this.pending;
        if (this.message) { var m = this.message; this.message = ""; return rev(m); }
        var name = this.files[this.fileIdx] ? this.files[this.fileIdx].name : "";
        if (this.saved) return rev("HELP -- " + (this.atEnd() ? "END -- " : "") + "Press q when done");
        if (this.atEnd()) {
            var next = this.fileIdx + 1 < this.files.length ? " - Next: " + this.files[this.fileIdx + 1].name : "";
            return rev("(END)" + next);
        }
        if (this.showName && name) {
            return rev(name + (this.files.length > 1 ? " (file " + (this.fileIdx + 1) + " of " + this.files.length + ")" : ""));
        }
        return ":";
    };

    // ── Searching ───────────────────────────────────────────────────────

    Pager.prototype.setPattern = function (source, back, jump) {
        var flags = this.opts.ignoreCase || (this.opts.smartCase && source === source.toLowerCase()) ? "i" : "";
        var re, reAll;
        try { re = new RegExp(source, flags); reAll = new RegExp(source, flags + "g"); }
        catch (e) {
            var lit = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            re = new RegExp(lit, flags);
            reAll = new RegExp(lit, flags + "g");
        }
        this.pattern = {source: source, re: re, reAll: reAll, back: back};
        if (jump) this.find(back, 1, true);
    };

    Pager.prototype.find = function (back, times, fromTop) {
        if (!this.pattern) { this.message = "No previous regular expression"; return; }
        var li = fromTop && !back ? this.top.line : this.top.line + (back ? -1 : 1), found = -1;
        for (var t = 0; t < times; t++) {
            found = -1;
            for (var i = li; i >= 0 && i < this.lines.length; i += back ? -1 : 1) {
                if (this.pattern.re.test(S.plain(this.lines[i], this.opts.raw))) { found = i; break; }
            }
            if (found < 0) break;
            li = found + (back ? -1 : 1);
        }
        if (found < 0) { this.message = "Pattern not found"; return; }
        this.top = {line: found, sub: 0};
        this.showName = false;
        this.clampTop();
    };

    // ── Keys ────────────────────────────────────────────────────────────

    Pager.prototype.takeCount = function (def) {
        var n = this.count === "" ? def : parseInt(this.count, 10);
        this.count = "";
        return n > 0 ? n : def;
    };

    Pager.prototype.move = function (n) {
        if (n > 0 && this.opts.quitAtEnd && this.atEnd()) { this.quitOrNext(); return; }
        this.top = n > 0 ? this.forward(this.top, n) : this.backward(this.top, -n);
        this.clampTop();
        if (n !== 0) this.showName = false;
    };

    Pager.prototype.quitOrNext = function () {
        if (this.opts.quitAtEnd && this.fileIdx + 1 < this.files.length) { this.switchFile(this.fileIdx + 1); return; }
        this.finish(0);
    };

    Pager.prototype.switchFile = function (idx) {
        var self = this;
        if (idx < 0 || idx >= this.files.length) {
            this.message = idx < 0 ? "No previous file" : "No next file";
            this.draw();
            return;
        }
        this.load(idx, function () { self.screen.invalidate(); self.draw(); });
    };

    Pager.prototype.showHelp = function () {
        if (this.saved) return;
        this.saved = {lines: this.lines, top: this.top, cache: this.cache, pattern: this.pattern, chop: this.opts.chop};
        this.lines = HELP;
        this.cache = {};
        this.top = {line: 0, sub: 0};
        this.pattern = null;
    };
    Pager.prototype.closeHelp = function () {
        var s = this.saved;
        this.lines = s.lines;
        this.top = s.top;
        this.cache = {};
        this.cacheKey = "";
        this.pattern = s.pattern;
        this.saved = null;
    };

    Pager.prototype.toggle = function (letter) {
        var o = this.opts;
        if (letter === "N") { o.lineNumbers = !o.lineNumbers; this.message = o.lineNumbers ? "Line numbers" : "No line numbers"; }
        else if (letter === "S") { o.chop = !o.chop; this.hscroll = 0; this.message = o.chop ? "Chop long lines" : "Fold long lines"; }
        else if (letter === "i" || letter === "I") {
            o.ignoreCase = !o.ignoreCase;
            o.smartCase = false;
            this.message = o.ignoreCase ? "Ignore case in searches" : "Case is significant in searches";
            if (this.pattern) this.setPattern(this.pattern.source, this.pattern.back, false);
        } else if (letter === "R" || letter === "r") { o.raw = !o.raw; this.message = o.raw ? "Show colours" : "Show control characters"; }
        else this.message = "There is no -" + letter + " option";
        this.top.sub = 0;
        this.clampTop();
    };

    Pager.prototype.info = function () {
        var name = this.saved ? "HELP" : (this.files[this.fileIdx] ? this.files[this.fileIdx].name : "");
        var last = this.forward(this.top, this.pageRows() - 1);
        var total = this.lines.length;
        var pct = total ? Math.round((last.line + 1) * 100 / total) : 100;
        this.message = name + (this.files.length > 1 ? " (file " + (this.fileIdx + 1) + " of " + this.files.length + ")" : "") +
            " lines " + (this.top.line + 1) + "-" + (last.line + 1) + "/" + total + " " + pct + "%";
    };

    Pager.prototype.key = function (k) {
        if (this.done) return;
        if (this.opts.more && this.moreMode) { this.moreKey(k); return; }
        var ch = k.name === "char" ? k.ch : "", ctrl = !!k.ctrl, alt = !!k.alt, half = Math.max(Math.floor(this.pageRows() / 2), 1);

        if (this.prompt) {
            var pr = this.prompt;
            if (k.name === "enter") {
                this.prompt = null;
                if (pr.text !== "") this.setPattern(pr.text, pr.kind === "?", false);
                else if (this.pattern) this.pattern.back = pr.kind === "?";
                if (this.pattern) this.find(this.pattern.back, this.takeCount(1), false);
            } else if (k.name === "escape" || (ctrl && (ch === "c" || ch === "g"))) {
                this.prompt = null;
                this.count = "";
            } else if (k.name === "backspace") {
                if (pr.text === "") this.prompt = null;
                else pr.text = pr.text.substring(0, pr.text.length - 1);
            } else if (k.name === "paste") pr.text += k.text.split(/\r?\n/)[0];
            else if (ch && !ctrl && !alt) pr.text += ch;
            this.draw();
            return;
        }

        if (this.pending) {
            var first = this.pending;
            this.pending = "";
            if (first === ":") {
                if (ch === "q" || ch === "Q") { this.finish(0); return; }
                if (ch === "n") { this.switchFile(this.fileIdx + this.takeCount(1)); return; }
                if (ch === "p") { this.switchFile(this.fileIdx - this.takeCount(1)); return; }
                if (ch === "x") { this.switchFile(this.takeCount(1) - 1); return; }
                if (ch === "f") this.info();
            } else if (first === "-") {
                if (ch) this.toggle(ch);
            } else if (first === "Z") {
                if (ch === "Z") { this.finish(0); return; }
            }
            this.draw();
            return;
        }

        if (ch && !ctrl && !alt && /[0-9]/.test(ch)) { this.count += ch; return; }

        if (this.saved && (ch === "q" || ch === "Q" || (ctrl && ch === "c"))) { this.closeHelp(); this.draw(); return; }

        if (ch === "q" || ch === "Q" || (ctrl && ch === "c")) { this.finish(0); return; }
        if (ch === ":" || ch === "-" || ch === "Z") { this.pending = ch; this.draw(); return; }
        if (ch === "/" || ch === "?") { this.prompt = {kind: ch, text: ""}; this.draw(); return; }

        if (k.name === "down" || k.name === "enter" || (!ctrl && !alt && (ch === "j" || ch === "e")) || (ctrl && (ch === "n" || ch === "e" || ch === "j"))) {
            this.move(this.takeCount(1));
        } else if (k.name === "up" || (!ctrl && !alt && (ch === "k" || ch === "y")) || (ctrl && (ch === "p" || ch === "y" || ch === "k"))) {
            this.move(-this.takeCount(1));
        } else if (k.name === "pagedown" || (!ctrl && !alt && (ch === " " || ch === "f")) || (ctrl && (ch === "f" || ch === "v"))) {
            this.move(this.takeCount(this.pageRows()));
        } else if (k.name === "pageup" || (!ctrl && !alt && ch === "b") || (ctrl && ch === "b") || (alt && ch === "v")) {
            this.move(-this.takeCount(this.pageRows()));
        } else if ((!ctrl && !alt && ch === "d") || (ctrl && ch === "d")) {
            this.move(this.takeCount(half));
        } else if ((!ctrl && !alt && ch === "u") || (ctrl && ch === "u")) {
            this.move(-this.takeCount(half));
        } else if (k.name === "home" || (!ctrl && (ch === "g" || ch === "<"))) {
            var gl = this.takeCount(1);
            this.top = {line: Math.min(gl - 1, Math.max(this.lines.length - 1, 0)), sub: 0};
            this.clampTop();
            this.showName = false;
        } else if (k.name === "end" || (!ctrl && (ch === "G" || ch === ">"))) {
            if (this.count !== "") {
                this.top = {line: Math.min(this.takeCount(1) - 1, Math.max(this.lines.length - 1, 0)), sub: 0};
            } else this.top = this.maxTop();
            this.clampTop();
            this.showName = false;
        } else if (k.name === "right" && this.opts.chop) {
            this.hscroll += Math.max(Math.floor(this.textWidth() / 2), 1);
        } else if (k.name === "left" && this.opts.chop) {
            this.hscroll = Math.max(this.hscroll - Math.max(Math.floor(this.textWidth() / 2), 1), 0);
        } else if (!ctrl && !alt && (ch === "n" || ch === "N")) {
            if (this.pattern) this.find(ch === "N" ? !this.pattern.back : this.pattern.back, this.takeCount(1), false);
            else this.message = "No previous regular expression";
        } else if ((!ctrl && (ch === "=")) || (ctrl && ch === "g")) {
            this.info();
        } else if (!ctrl && !alt && (ch === "h" || ch === "H")) {
            this.showHelp();
        } else if ((!ctrl && ch === "r") || (ctrl && (ch === "l" || ch === "r"))) {
            this.screen.invalidate();
        } else if (k.name === "escape") {
            return;
        }
        this.count = "";
        this.draw();
    };

    Pager.prototype.resize = function () {
        if (this.done) return;
        this.cache = {};
        this.cacheKey = "";
        if (this.opts.more && this.moreMode) return;
        this.screen.invalidate();
        this.clampTop();
        this.draw();
    };

    // ── more ────────────────────────────────────────────────────────────

    Pager.prototype.printAll = function () {
        var text = this.lines.join("\n");
        this.host.write((this.opts.raw ? text : text.replace(/\x1b/g, "^[")) + (this.lines.length ? "\n" : ""));
    };

    Pager.prototype.moreStart = function () {
        this.moreMode = true;
        this.nextLine = 0;
        this.moreHeader();
        this.morePrint(this.pageRows() - (this.files.length > 1 ? 3 : 0));
    };

    Pager.prototype.moreHeader = function () {
        if (this.files.length > 1) {
            this.host.write("::::::::::::::\n" + this.files[this.fileIdx].name + "\n::::::::::::::\n");
        }
    };

    // Prints the next lines filling about rows screen rows, then the prompt.
    Pager.prototype.morePrint = function (rows) {
        var cols = this.host.cols(), out = [], used = 0;
        while (this.nextLine < this.lines.length && used < rows) {
            var line = this.lines[this.nextLine++];
            used += Math.max(Math.ceil(W.text(line.replace(/\t/g, "        ")) / cols), 1);
            out.push(line);
        }
        if (out.length) this.host.write(out.join("\n") + "\n");
        if (this.nextLine >= this.lines.length) {
            if (this.fileIdx + 1 < this.files.length) {
                this.host.write(ESC + "[7m--More--(Next file: " + this.files[this.fileIdx + 1].name + ")" + ESC + "[0m");
                this.moreNextFile = true;
                return;
            }
            this.finish(0);
            return;
        }
        var pct = Math.round(this.nextLine * 100 / Math.max(this.lines.length, 1));
        this.host.write(ESC + "[7m--More--(" + pct + "%)" + ESC + "[0m");
    };

    Pager.prototype.moreKey = function (k) {
        var ch = k.name === "char" ? k.ch : "", ctrl = !!k.ctrl, self = this;
        if (this.prompt) {
            if (k.name === "enter") {
                var text = this.prompt.text;
                this.prompt = null;
                this.host.write("\r" + ESC + "[K");
                if (text !== "") this.setPattern(text, false, false);
                var found = -1;
                for (var i = this.nextLine; this.pattern && i < this.lines.length; i++) {
                    if (this.pattern.re.test(S.plain(this.lines[i], this.opts.raw))) { found = i; break; }
                }
                if (found < 0) { this.host.write(ESC + "[7mPattern not found" + ESC + "[0m"); return; }
                if (found > this.nextLine) this.host.write("...skipping\n");
                this.nextLine = Math.max(found - 2, this.nextLine);
                this.morePrint(this.pageRows() - 1);
                return;
            }
            if (k.name === "escape" || (ctrl && ch === "c")) { this.prompt = null; this.host.write("\r" + ESC + "[K"); this.morePrint(0); return; }
            if (k.name === "backspace") {
                if (this.prompt.text === "") { this.prompt = null; this.host.write("\r" + ESC + "[K"); this.morePrint(0); return; }
                this.prompt.text = this.prompt.text.substring(0, this.prompt.text.length - 1);
            } else if (ch && !ctrl) this.prompt.text += ch;
            this.host.write("\r" + ESC + "[K/" + this.prompt.text);
            return;
        }
        if (ch === "q" || ch === "Q" || (ctrl && ch === "c")) {
            this.host.write("\r" + ESC + "[K");
            this.finish(0);
            return;
        }
        if (ch === "/") { this.prompt = {kind: "/", text: ""}; this.host.write("\r" + ESC + "[K/"); return; }
        var rows = 0;
        if (k.name === "enter" || k.name === "down" || ch === "j") rows = 1;
        else if (ch === " " || ch === "f" || k.name === "pagedown" || (ctrl && ch === "f")) rows = this.pageRows();
        else if (ch === "d" || (ctrl && ch === "d")) rows = Math.max(Math.floor(this.pageRows() / 2), 1);
        else if (ch === "=") {
            this.host.write("\r" + ESC + "[K" + ESC + "[7m" + this.nextLine + ESC + "[0m");
            return;
        } else return;
        this.host.write("\r" + ESC + "[K");
        if (this.moreNextFile) {
            this.moreNextFile = false;
            this.load(this.fileIdx + 1, function () {
                self.nextLine = 0;
                self.moreHeader();
                self.morePrint(self.pageRows() - 3);
            });
            return;
        }
        this.morePrint(rows);
    };

    // ── Leaving ─────────────────────────────────────────────────────────

    Pager.prototype.finish = function (status) {
        if (this.done) return;
        this.done = true;
        if (this.altScreen) this.host.write(ESC + "[?1049l");
        this.host.exit(status);
    };

    var api = {create: function (host, msg) { return new Pager(host, msg); }, splitText: splitText, HELP: HELP};
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.TermPager = api;
})(this);
