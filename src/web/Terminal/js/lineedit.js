/*
    Terminal: line editor

    A readline-like editor drawn on an xterm.js terminal, for the shell
    prompt, the AGI REPL and lines commands read from the keyboard.

        var ed = new LineEditor(term);
        ed.start({
            prompt: "$ ",              may hold ANSI colours
            secret: false,             hide what is typed (passwords)
            history: [],               older lines, oldest first (not changed)
            initial: "",               text to start with
            complete: fn(before, cb),  Tab: cb(candidates, partial)
            onSubmit: fn(text),        Enter
            onInterrupt: fn(text),     Ctrl+C
            onEof: fn()                Ctrl+D on an empty line (null: ignored)
        });
        ed.feed(key)                   a key from TermKeys.decode
        ed.resize()                    after the terminal changed size

    The editor starts at the cursor's current column, so a prompt printed
    by a command ("Name? ") stays in front of it.  Keys: arrows, Home/End,
    Ctrl+A/E/B/F, Alt+B/F, Ctrl+Left/Right, Backspace/Delete, Ctrl+K/U/W/Y,
    Alt+D, Alt+Backspace, Ctrl+T, Ctrl+L, Up/Down and Ctrl+P/N for
    history, Ctrl+R to search it, Tab to complete.
*/
(function (root) {
    "use strict";

    var W = root.TermWidth || (typeof require === "function" ? require("./wcwidth.js") : null);
    var ESC = "\x1b";

    // Control characters are shown as ^X; newlines stay newlines.
    function visible(s) {
        return s.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, function (c) {
            var code = c.charCodeAt(0);
            return "^" + (code === 127 ? "?" : String.fromCharCode(code + 64));
        });
    }

    // Where the cursor ends up after printing text from {row, col}: a full
    // row leaves it waiting at the right edge, which counts as the start
    // of the next row only once more text comes (normalise() decides).
    function advance(pos, text, cols) {
        var row = pos.row, col = pos.col, list = W.codePoints(W.strip(text));
        for (var i = 0; i < list.length; i++) {
            if (list[i].ch === "\n") { row++; col = 0; continue; }
            var w = W.char(list[i].cp);
            if (w === 0) continue;
            if (col >= cols) { row++; col = 0; }
            if (w === 2 && col + 2 > cols) { row++; col = 0; }
            col += w;
        }
        return {row: row, col: col};
    }
    function normalise(pos, cols) {
        return pos.col >= cols ? {row: pos.row + 1, col: 0, wrapped: true} : pos;
    }

    // Items in columns, top to bottom, like ls
    function columnize(items, width) {
        var n = items.length, i, widths = [], best = null;
        if (!n) return [];
        var maxW = 1;
        for (i = 0; i < n; i++) { widths.push(W.text(items[i])); if (widths[i] > maxW) maxW = widths[i]; }
        for (var cols = Math.min(n, Math.floor(width / 3) + 1); cols > 1 && !best; cols--) {
            var rows = Math.ceil(n / cols), used = Math.ceil(n / rows), colw = [], total = 0;
            for (var c = 0; c < used; c++) {
                var w = 0;
                for (var r = 0; r < rows; r++) { i = c * rows + r; if (i < n && widths[i] > w) w = widths[i]; }
                colw.push(w);
                total += w + (c < used - 1 ? 2 : 0);
            }
            if (total <= width) best = {rows: rows, colw: colw};
        }
        if (!best) best = {rows: n, colw: [maxW]};
        var lines = [];
        for (var row = 0; row < best.rows; row++) {
            var line = "";
            for (var c2 = 0; c2 < best.colw.length; c2++) {
                i = c2 * best.rows + row;
                if (i >= n) break;
                line += items[i];
                if ((c2 + 1) * best.rows + row < n && c2 < best.colw.length - 1) {
                    line += new Array(best.colw[c2] - widths[i] + 3).join(" ");
                }
            }
            lines.push(line);
        }
        return lines;
    }

    function isWordChar(ch) { return /[A-Za-z0-9_\u00C0-\uFFFF]/.test(ch); }

    function LineEditor(term) {
        this.term = term;
        this.active = false;
        this.killed = "";
    }

    LineEditor.prototype.start = function (opts) {
        this.opts = opts || {};
        this.prompt = this.opts.prompt || "";
        this.secret = !!this.opts.secret;
        this.text = this.opts.initial || "";
        this.pos = this.text.length;
        this.history = this.opts.history || [];
        this.histIdx = this.history.length;
        this.histEdits = {};
        this.search = null;
        this.lastKey = "";
        this.lastTab = null;
        this.startCol = this.term.buffer.active.cursorX;
        if (this.startCol >= this.term.cols) this.startCol = 0;
        this.cursorRow = 0;
        this.active = true;
        this.render();
    };

    LineEditor.prototype.stop = function () { this.active = false; };

    // Takes the prompt and the text off the screen, so something can be
    // printed where they were; show() draws them again after it.
    LineEditor.prototype.hide = function () {
        var out = "";
        if (this.cursorRow > 0) out += ESC + "[" + this.cursorRow + "A";
        out += "\r";
        if (this.startCol > 0) out += ESC + "[" + this.startCol + "C";
        this.cursorRow = 0;
        this.term.write(out + ESC + "[J");
    };
    LineEditor.prototype.show = function () {
        this.startCol = this.term.buffer.active.cursorX;
        if (this.startCol >= this.term.cols) this.startCol = 0;
        this.cursorRow = 0;
        this.render();
    };

    // Replaces the text, the cursor at pos (default: the end)
    LineEditor.prototype.setText = function (text, pos) {
        this.text = text;
        this.pos = pos === undefined ? text.length : Math.max(0, Math.min(pos, text.length));
        this.histIdx = this.history.length;
        this.render();
    };

    LineEditor.prototype.shown = function () {
        if (this.search) {
            var s = this.search;
            return {
                prompt: "(" + (s.failed ? "failed " : "") + "reverse-i-search)`" + s.query + "': ",
                text: visible(s.match), cursor: visible(s.match.substring(0, s.at)).length
            };
        }
        if (this.secret) return {prompt: this.prompt, text: "", cursor: 0};
        return {prompt: this.prompt, text: visible(this.text), cursor: visible(this.text.substring(0, this.pos)).length};
    };

    // Draws the prompt and the text again and puts the cursor in place.
    // atEnd leaves the cursor after the text (before a line ends).
    LineEditor.prototype.render = function (atEnd) {
        var cols = this.term.cols, view = this.shown(), out = "";
        // back to where the prompt starts, then clear everything after it
        if (this.cursorRow > 0) out += ESC + "[" + this.cursorRow + "A";
        out += "\r";
        if (this.startCol > 0) out += ESC + "[" + this.startCol + "C";
        out += ESC + "[J" + view.prompt + view.text.replace(/\n/g, "\r\n");
        var start = {row: 0, col: this.startCol};
        var end = advance(start, view.prompt + view.text, cols);
        if (end.col >= cols) { out += "\r\n"; end = {row: end.row + 1, col: 0}; }
        var at = atEnd ? end : normalise(advance(start, view.prompt + view.text.substring(0, view.cursor), cols), cols);
        // on a wide character that did not fit, the cursor is where it went
        if (!atEnd && view.cursor < view.text.length) {
            var next = W.codePoints(view.text.substring(view.cursor, view.cursor + 2))[0];
            if (next && W.char(next.cp) === 2 && at.col + 2 > cols) at = {row: at.row + 1, col: 0};
        }
        if (end.row > at.row) out += ESC + "[" + (end.row - at.row) + "A";
        out += "\r";
        if (at.col > 0) out += ESC + "[" + at.col + "C";
        this.cursorRow = at.row;
        this.term.write(out);
    };

    LineEditor.prototype.resize = function () {
        if (!this.active) return;
        // the terminal reflowed the lines: work out where the cursor is now
        var cols = this.term.cols, view = this.shown();
        if (this.startCol >= cols) this.startCol = this.startCol % cols;
        this.cursorRow = normalise(advance({row: 0, col: this.startCol}, view.prompt + view.text.substring(0, view.cursor), cols), cols).row;
        this.render();
    };

    // Ends the line: cursor after the text, then suffix and a newline.
    LineEditor.prototype.finish = function (suffix, stay) {
        this.render(true);
        this.term.write((suffix || "") + (stay ? "" : "\r\n"));
        this.active = false;
        this.cursorRow = 0;
    };

    LineEditor.prototype.insert = function (s) {
        this.text = this.text.substring(0, this.pos) + s + this.text.substring(this.pos);
        this.pos += s.length;
    };

    // index of the character boundary before / after pos
    LineEditor.prototype.prevIndex = function (p) {
        if (p <= 0) return 0;
        var c = this.text.charCodeAt(p - 1);
        return c >= 0xDC00 && c <= 0xDFFF && p > 1 ? p - 2 : p - 1;
    };
    LineEditor.prototype.nextIndex = function (p) {
        if (p >= this.text.length) return this.text.length;
        var c = this.text.charCodeAt(p);
        return c >= 0xD800 && c <= 0xDBFF && p + 1 < this.text.length ? p + 2 : p + 1;
    };
    LineEditor.prototype.wordLeft = function (p) {
        while (p > 0 && !isWordChar(this.text.charAt(p - 1))) p--;
        while (p > 0 && isWordChar(this.text.charAt(p - 1))) p--;
        return p;
    };
    LineEditor.prototype.wordRight = function (p) {
        var n = this.text.length;
        while (p < n && !isWordChar(this.text.charAt(p))) p++;
        while (p < n && isWordChar(this.text.charAt(p))) p++;
        return p;
    };

    LineEditor.prototype.kill = function (from, to, prepend) {
        if (to <= from) return;
        var piece = this.text.substring(from, to);
        if (this.lastKey === "kill") this.killed = prepend ? piece + this.killed : this.killed + piece;
        else this.killed = piece;
        this.text = this.text.substring(0, from) + this.text.substring(to);
        this.pos = from;
        this.thisKey = "kill";
    };

    LineEditor.prototype.historyMove = function (to) {
        if (to < 0 || to > this.history.length || to === this.histIdx) return;
        this.histEdits[this.histIdx] = this.text;
        this.histIdx = to;
        var t = this.histEdits[to];
        this.text = t !== undefined ? t : (to === this.history.length ? "" : this.history[to]);
        this.pos = this.text.length;
    };

    // ── Ctrl+R ──────────────────────────────────────────────────────────

    LineEditor.prototype.searchFrom = function (from) {
        var s = this.search;
        for (var i = from; i >= 0; i--) {
            var at = s.query === "" ? -1 : this.history[i].lastIndexOf(s.query);
            if (at >= 0) { s.idx = i; s.match = this.history[i]; s.at = at; s.failed = false; return; }
        }
        s.failed = s.query !== "";
    };

    LineEditor.prototype.searchKey = function (k) {
        var s = this.search;
        if (k.name === "char" && !k.ctrl && !k.alt) {
            s.query += k.ch;
            this.searchFrom(s.failed ? -1 : Math.min(s.idx, this.history.length - 1));
            if (s.failed) this.searchFrom(this.history.length - 1);
            return true;
        }
        if (k.name === "paste") { s.query += k.text; this.searchFrom(this.history.length - 1); return true; }
        if (k.name === "backspace") {
            s.query = s.query.substring(0, s.query.length - 1);
            s.match = ""; s.at = 0;
            this.searchFrom(this.history.length - 1);
            return true;
        }
        if (k.name === "char" && k.ctrl && k.ch === "r") { this.searchFrom(Math.min(s.idx, this.history.length) - 1); return true; }
        if ((k.name === "char" && k.ctrl && (k.ch === "g" || k.ch === "c")) || k.name === "escape") {
            this.text = s.saved; this.pos = s.savedPos; this.search = null;
            return true;
        }
        // any other key takes the match and is then handled as usual
        if (s.match !== "") {
            this.histEdits[this.histIdx] = this.text;
            this.histIdx = s.idx;
            this.text = s.match;
            this.pos = s.at;
        }
        this.search = null;
        return false;
    };

    // ── Tab ─────────────────────────────────────────────────────────────

    LineEditor.prototype.complete = function () {
        var self = this, before = this.text.substring(0, this.pos), after = this.text.substring(this.pos);
        var again = this.lastTab === before;
        this.opts.complete(before, function (candidates, partial) {
            if (!self.active || self.text.substring(0, self.pos) !== before) return;
            if (!candidates || !candidates.length) { self.term.write("\x07"); return; }
            var common = candidates[0];
            for (var i = 1; i < candidates.length; i++) {
                while (candidates[i].indexOf(common) !== 0) common = common.substring(0, common.length - 1);
            }
            // names with spaces are quoted so the shell takes them as one word
            // (left open after a folder, like bash, so the path can go on)
            var closed = candidates.length === 1 && !/[\/:]$/.test(common);
            var quoted = /[\s'"]/.test(common) ? "\"" + common.replace(/(["\\$`])/g, "\\$1") + (closed ? "\"" : "") : common;
            var head = before;
            if (partial !== "") {
                var idx = before.lastIndexOf(partial);
                if (idx >= 0) {
                    var startAt = idx;
                    if (quoted !== common && idx > 0 && /["']/.test(before.charAt(idx - 1))) startAt = idx - 1;
                    head = before.substring(0, startAt);
                }
            }
            var next = head + quoted;
            if (candidates.length === 1 && !/[\/:]$/.test(common)) next += " ";
            var extended = next !== before;
            if (extended) {
                self.text = next + after;
                self.pos = next.length;
            }
            if (candidates.length > 1 && (!extended || again)) {
                self.render(true);
                var lines = columnize(candidates, self.term.cols);
                self.term.write("\r\n" + lines.join("\r\n") + "\r\n");
                self.startCol = 0;
                self.cursorRow = 0;
            }
            self.lastTab = self.text.substring(0, self.pos);
            self.render();
        });
    };

    // ── Keys ────────────────────────────────────────────────────────────

    LineEditor.prototype.feed = function (k) {
        if (!this.active) return;
        var o = this.opts, n = this.text.length, wasTab = k.name === "tab";
        this.thisKey = "";

        if (this.search && this.searchKey(k)) { this.lastKey = ""; this.render(); return; }

        var name = k.name, ctrl = !!k.ctrl, alt = !!k.alt;
        var ch = name === "char" ? k.ch : "";

        if (name === "enter" || (ctrl && (ch === "j" || ch === "m"))) {
            var text = this.text;
            // hidden input does not echo the newline either, like a terminal
            this.finish("", this.secret);
            if (o.onSubmit) o.onSubmit(text);
            return;
        }
        if (ctrl && ch === "c") {
            var t = this.text;
            this.finish(ESC + "[0m^C");
            if (o.onInterrupt) o.onInterrupt(t);
            return;
        }
        if (ctrl && ch === "d") {
            if (n === 0) {
                if (o.onEof) { this.finish(""); o.onEof(); }
                return;
            }
            this.text = this.text.substring(0, this.pos) + this.text.substring(this.nextIndex(this.pos));
        } else if (name === "tab" && !alt && !ctrl) {
            if (o.complete && !this.secret) { this.complete(); this.lastKey = ""; return; }
            this.insert("\t");
        } else if (name === "paste") {
            this.insert(k.text.replace(/\r\n?/g, "\n"));
        } else if (name === "char" && !ctrl && !alt) {
            this.insert(ch);
        } else if (name === "left" && (ctrl || alt) || (alt && ch === "b")) {
            this.pos = this.wordLeft(this.pos);
        } else if (name === "right" && (ctrl || alt) || (alt && ch === "f")) {
            this.pos = this.wordRight(this.pos);
        } else if (name === "left" || (ctrl && ch === "b")) {
            this.pos = this.prevIndex(this.pos);
        } else if (name === "right" || (ctrl && ch === "f")) {
            this.pos = this.nextIndex(this.pos);
        } else if (name === "home" || (ctrl && ch === "a")) {
            this.pos = 0;
        } else if (name === "end" || (ctrl && ch === "e")) {
            this.pos = n;
        } else if (name === "up" || (ctrl && ch === "p")) {
            this.historyMove(this.histIdx - 1);
        } else if (name === "down" || (ctrl && ch === "n")) {
            this.historyMove(this.histIdx + 1);
        } else if (name === "backspace" && alt || (ctrl && ch === "w")) {
            // Ctrl+W: back to white space; Alt+Backspace: back a word
            var from = this.pos;
            if (ctrl && ch === "w") {
                while (from > 0 && /\s/.test(this.text.charAt(from - 1))) from--;
                while (from > 0 && !/\s/.test(this.text.charAt(from - 1))) from--;
            } else from = this.wordLeft(this.pos);
            this.kill(from, this.pos, true);
        } else if (name === "backspace" || (ctrl && ch === "h")) {
            var p = this.prevIndex(this.pos);
            this.text = this.text.substring(0, p) + this.text.substring(this.pos);
            this.pos = p;
        } else if (name === "delete") {
            this.text = this.text.substring(0, this.pos) + this.text.substring(this.nextIndex(this.pos));
        } else if (ctrl && ch === "k") {
            this.kill(this.pos, n, false);
        } else if (ctrl && ch === "u") {
            this.kill(0, this.pos, true);
        } else if (alt && ch === "d") {
            this.kill(this.pos, this.wordRight(this.pos), false);
        } else if (ctrl && ch === "y") {
            this.insert(this.killed);
        } else if (ctrl && ch === "t") {
            if (this.pos > 0 && n > 1) {
                var at = this.pos === n ? this.prevIndex(n) : this.pos;
                var a = this.prevIndex(at), b = this.nextIndex(at);
                this.text = this.text.substring(0, a) + this.text.substring(at, b) + this.text.substring(a, at) + this.text.substring(b);
                this.pos = b;
            }
        } else if (ctrl && ch === "l") {
            this.term.write(ESC + "[H" + ESC + "[2J");
            this.startCol = 0;
            this.cursorRow = 0;
        } else if (ctrl && ch === "r" && !this.secret) {
            this.search = {query: "", match: "", at: 0, idx: this.history.length, failed: false,
                           saved: this.text, savedPos: this.pos};
        } else {
            return;     // a key the editor has no use for
        }
        this.lastKey = this.thisKey;
        if (!wasTab) this.lastTab = null;
        this.render();
    };

    LineEditor.columnize = columnize;
    LineEditor.visible = visible;
    LineEditor.advance = advance;

    if (typeof module === "object" && module.exports) module.exports = LineEditor;
    else root.LineEditor = LineEditor;
})(this);
