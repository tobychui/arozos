/*
    Terminal: nano, the text editor behind the shell's nano command
    (backend/shell/interactive.js).  It runs in the browser on the xterm.js
    alternate screen; files are read and written through the host's
    requests, which the shell answers with filelib.

    Keys follow nano: ^O write out, ^S save, ^X exit, ^W / M-W search,
    ^\ replace, ^K cut, ^U paste, M-6 copy, M-A or ^^ mark, M-U undo, M-E
    redo, ^_ go to line, ^C position, ^R insert a file, ^Y ^V page, M-\ M-/
    first / last line, M-N line numbers, M-D word count, M-< M-> switch
    files, ^G help.  Esc works as Meta (M-) for keyboards that need it.

    A host gives: write(s), cols(), rows(), request(op, args, cb), exit(status).
*/
(function (root) {
    "use strict";

    var node = typeof module === "object" && module.exports;
    var W = node ? require("./wcwidth.js") : root.TermWidth;
    var S = node ? require("./screen.js") : root.TermScreen;
    var ESC = "\x1b";

    function rev(s) { return ESC + "[7m" + s + ESC + "[0m"; }

    // Shortcut list: [key, label] pairs shown two rows high, column by column
    var MAIN_KEYS = [
        ["^G", "Help"], ["^X", "Exit"], ["^O", "Write Out"], ["^R", "Read File"],
        ["^W", "Where Is"], ["^\\", "Replace"], ["^K", "Cut"], ["^U", "Paste"],
        ["^C", "Location"], ["^_", "Go To Line"], ["M-U", "Undo"], ["M-E", "Redo"],
        ["M-A", "Set Mark"], ["M-6", "Copy"], ["M-W", "Where Was"], ["M-N", "Line Nums"]
    ];
    var VIEW_KEYS = [
        ["^G", "Help"], ["^X", "Exit"], ["^W", "Where Is"], ["M-W", "Next"],
        ["^C", "Location"], ["^_", "Go To Line"], ["^Y", "Prev Page"], ["^V", "Next Page"]
    ];
    var CANCEL_KEYS = [["^C", "Cancel"]];
    var YESNO_KEYS = [[" Y", "Yes"], [" N", "No"], ["^C", "Cancel"]];
    var REPLACE_KEYS = [[" Y", "Yes"], [" N", "No"], [" A", "All"], ["^C", "Cancel"]];

    var HELP_TEXT = [
        "Main nano help text",
        "",
        " The nano editor is designed to be easy to use.  Commands are entered",
        " with the Control key (^) or the Meta key (M-, which is Alt or Esc).",
        " Files are opened and saved through your ArozOS file system.",
        "",
        " ^G  F1        Display this help text",
        " ^X            Close the current buffer / Exit from nano",
        " ^O            Write the current buffer to disk (M-A append, M-P prepend,",
        "               M-D toggle DOS line endings at the file name prompt)",
        " ^S            Save the current buffer without asking",
        " ^R  Insert    Insert another file into the current one",
        "",
        " ^W  F6        Search forward for a string (M-C case, M-R regexp, M-B back)",
        " M-W           Repeat the last search forward",
        " M-Q           Repeat the last search backward",
        " ^\\  M-R       Replace a string",
        "",
        " ^K  F9        Cut the current line (or the marked text)",
        " M-6  M-^      Copy the current line (or the marked text)",
        " ^U  F10       Paste the cut text at the cursor",
        " M-A  ^^       Set or unset the mark",
        "",
        " M-U           Undo the last operation",
        " M-E           Redo the last undone operation",
        "",
        " ^C            Display the position of the cursor",
        " ^_  M-G       Go to line and column number",
        " ^Y  PgUp      Go one screenful up",
        " ^V  PgDn      Go one screenful down",
        " M-\\  ^Home    Go to the first line of the file",
        " M-/  ^End     Go to the last line of the file",
        " ^A  Home      Go to the beginning of the current line",
        " ^E  End       Go to the end of the current line",
        " ^Space        Go one word forward",
        " M-Space       Go one word backward",
        "",
        " M-N  M-#      Toggle the display of line numbers",
        " M-I           Toggle automatic indentation",
        " M-D           Count the lines, words and characters",
        " M-<  M->      Switch to the previous / next file",
        " ^L            Refresh the screen",
        "",
        " Copy and paste with the terminal: select with the mouse, Ctrl+C copies",
        " a selection, Ctrl+Shift+V or Shift+Insert pastes.",
        "",
        " Press ^X to close this help."
    ];

    function Buffer(name, text) {
        this.name = name || "";
        this.exists = false;
        this.setText(text || "");
        this.y = 0;
        this.x = 0;
        this.top = 0;
        this.want = 0;          // column kept while moving up and down
        this.mark = null;
        this.undo = [];
        this.redo = [];
        this.version = 0;
        this.saved = 0;
        this.lastKind = "";
    }
    Buffer.prototype.setText = function (text) {
        this.crlf = /\r\n/.test(text) && !/[^\r]\n/.test(text.replace(/^\n/, "x\n"));
        if (this.crlf) text = text.replace(/\r\n/g, "\n");
        this.lines = text.split("\n");
    };
    // nano ends a file with a newline unless the last line is empty
    Buffer.prototype.text = function (dos) {
        var last = this.lines[this.lines.length - 1];
        var body = this.lines.join("\n") + (last === "" ? "" : "\n");
        return dos ? body.replace(/\n/g, "\r\n") : body;
    };
    Buffer.prototype.lineCount = function () {
        var n = this.lines.length;
        return this.lines[n - 1] === "" ? n - 1 : n;
    };
    Buffer.prototype.modified = function () { return this.version !== this.saved; };

    function Nano(host, msg) {
        this.host = host;
        var o = msg.options || {};
        this.view = !!o.view;
        this.lineNumbers = !!o.lineNumbers;
        this.autoIndent = !!o.autoIndent;
        this.tabSize = o.tabSize || 8;
        this.files = msg.files || [];
        this.buffers = [];
        this.cur = null;
        this.cut = "";
        this.lastCut = false;
        this.lastSearch = "";
        this.lastReplace = "";
        this.searchCase = false;
        this.searchRegex = false;
        this.prompt = null;
        this.status = "";
        this.statusKeys = 0;
        this.help = null;
        this.meta = false;
        this.highlight = null;      // {y, from, to} the match a replace asks about
        this.done = false;
        this.screen = new S(host);
    }

    Nano.prototype.start = function () {
        var self = this;
        this.host.write(ESC + "[?1049h" + ESC + "[H" + ESC + "[2J");
        if (this.files.length === 0) {
            this.buffers.push(new Buffer("", ""));
            this.switchTo(0);
            this.draw();
            return;
        }
        var i = 0;
        (function next() {
            if (i >= self.files.length) {
                self.switchTo(0, true);
                if (self.cur.loadMsg) self.say(self.cur.loadMsg);
                self.draw();
                return;
            }
            var f = self.files[i++];
            self.open(f.name, function (buf, msg) {
                buf.loadMsg = msg;
                self.place(buf, f.line, f.col);
                self.buffers.push(buf);
                next();
            });
        })();
    };

    Nano.prototype.open = function (name, cb) {
        this.host.request("read", {name: name}, function (res) {
            if (!res.ok) { cb(new Buffer(name, ""), "Error reading " + name + ": " + res.error); return; }
            var buf = new Buffer(name, res.content);
            buf.exists = res.exists;
            if (!res.exists) { cb(buf, "New File"); return; }
            var n = buf.lineCount();
            cb(buf, "Read " + n + " line" + (n === 1 ? "" : "s") + (buf.crlf ? " (Converted from DOS format)" : ""));
        });
    };

    Nano.prototype.place = function (buf, line, col) {
        var n = buf.lines.length;
        if (line < 0) line = n + line + 1;
        if (line > 0) buf.y = Math.min(line, n) - 1;
        var text = buf.lines[buf.y];
        if (col < 0) col = text.length + col + 2;
        if (col > 0) buf.x = Math.min(col - 1, text.length);
        buf.want = this.colOf(buf, buf.y, buf.x);
    };

    Nano.prototype.switchTo = function (idx, quiet) {
        if (!this.buffers.length) return;
        idx = (idx + this.buffers.length) % this.buffers.length;
        this.cur = this.buffers[idx];
        this.lastCut = false;
        if (!quiet && this.buffers.length > 1) this.say("Switched to " + (this.cur.name || "New Buffer"));
        this.screen.invalidate();
    };

    Nano.prototype.say = function (msg) { this.status = msg; this.statusKeys = 0; };

    // ── Geometry ────────────────────────────────────────────────────────

    Nano.prototype.helpRows = function () { return this.host.rows() >= 8 ? 2 : 0; };
    Nano.prototype.editRows = function () { return Math.max(this.host.rows() - 2 - this.helpRows(), 1); };
    Nano.prototype.gutter = function () {
        if (!this.lineNumbers) return 0;
        return String(this.cur.lines.length).length + 1;
    };
    Nano.prototype.textCols = function () { return Math.max(this.host.cols() - this.gutter(), 4); };

    Nano.prototype.cellsOf = function (buf, y) { return S.cells(buf.lines[y], {tabSize: this.tabSize}); };

    // Screen column of index x in line y, and the index at a column
    Nano.prototype.colOf = function (buf, y, x) {
        var cells = this.cellsOf(buf, y);
        for (var k = 0; k < cells.length; k++) if (cells[k].i >= x) return cells[k].c;
        return cells.length ? cells[cells.length - 1].c + cells[cells.length - 1].w : 0;
    };
    Nano.prototype.indexAt = function (buf, y, col) {
        var cells = this.cellsOf(buf, y);
        for (var k = 0; k < cells.length; k++) {
            if (cells[k].c + cells[k].w > col) return cells[k].i;
        }
        return buf.lines[y].length;
    };

    // nano's horizontal scrolling of the cursor line
    function pageStart(col, width) {
        if (col === 0 || col + 2 < width) return 0;
        if (width > 8) return col - 6 - (col - 6) % (width - 8);
        return col - (width - 2);
    }

    Nano.prototype.scrollIntoView = function () {
        var b = this.cur, rows = this.editRows();
        if (b.y < b.top) b.top = b.y;
        if (b.y >= b.top + rows) b.top = b.y - rows + 1;
        if (b.top < 0) b.top = 0;
    };

    // ── Drawing ─────────────────────────────────────────────────────────

    Nano.prototype.draw = function () {
        if (this.done || !this.cur) return;
        var cols = this.host.cols(), rows = this.host.rows(), out = [], cursor = null;
        if (rows < 3 || cols < 10) {
            this.screen.draw(["Window too small"], null);
            return;
        }
        out.push(this.titleRow(cols));
        if (this.help) {
            var hr = this.editRows();
            for (var h = 0; h < hr; h++) {
                var t = HELP_TEXT[this.help.top + h];
                out.push(t === undefined ? "" : S.row(S.cells(t), 0, cols));
            }
        } else {
            var b = this.cur, er = this.editRows(), gut = this.gutter(), width = this.textCols();
            this.scrollIntoView();
            var sel = this.selection();
            for (var r = 0; r < er; r++) {
                var y = b.top + r;
                if (y >= b.lines.length) { out.push(""); continue; }
                var cells = this.cellsOf(b, y), lineW = cells.length ? cells[cells.length - 1].c + cells[cells.length - 1].w : 0;
                var curCol = y === b.y ? this.colOf(b, y, b.x) : 0;
                var start = y === b.y ? pageStart(curCol, width) : 0;
                var cut = lineW - start > width;          // more to the right
                var room = cut ? width - 1 : width;
                var self = this;
                var styleOf = function (lineY) {
                    return function (cell) {
                        if (sel && self.inSelection(sel, lineY, cell.i)) return "7";
                        var hl = self.highlight;
                        if (hl && hl.y === lineY && cell.i >= hl.from && cell.i < hl.to) return "7";
                        return cell.ctrl ? "1;35" : "";
                    };
                }(y);
                var seg = S.row(cells, start, room, styleOf);
                var text = seg.text, used = seg.width;
                if (start > 0) {
                    // the first column shows "<"
                    var rest = S.row(cells, start + 1, room - 1, styleOf);
                    text = "<" + rest.text;
                    used = 1 + rest.width;
                }
                if (cut) { text += S.spaces(width - 1 - used) + ">"; used = width; }
                var num = "";
                if (gut) {
                    var label = String(y + 1);
                    num = ESC + "[2m" + S.spaces(gut - 1 - label.length) + label + ESC + "[0m ";
                }
                out.push({text: num + text, width: gut + used});
                if (y === b.y) cursor = {row: 1 + r, col: gut + curCol - start};
            }
        }
        out.push(this.statusRow(cols));
        var keys = this.keysRows(cols);
        for (var k = 0; k < keys.length; k++) out.push(keys[k]);
        if (this.prompt) cursor = this.promptCursor;
        if (this.help) cursor = null;
        this.screen.draw(out, cursor);
    };

    Nano.prototype.titleRow = function (cols) {
        var left = "  nano  ", right = "";
        var name = this.help ? "Help" : (this.cur.name || "New Buffer");
        if (!this.help && this.cur.modified()) right = "Modified  ";
        else if (!this.help && this.view) right = "View  ";
        var nameW = W.text(name), mid = Math.max(Math.floor((cols - nameW) / 2), W.text(left));
        var line = left + S.spaces(mid - W.text(left)) + name;
        var lw = W.text(line);
        if (lw + W.text(right) > cols) {
            line = S.row(S.cells(line), 0, Math.max(cols - W.text(right), 0)).text;
            lw = W.text(line);
        }
        line += S.spaces(cols - lw - W.text(right)) + right;
        return {text: rev(line), width: cols};
    };

    Nano.prototype.statusRow = function (cols) {
        this.promptCursor = null;
        if (this.prompt) {
            var p = this.prompt, label = p.label();
            if (p.choice) {
                var row = label;
                this.promptCursor = {row: this.host.rows() - 1 - this.helpRows(), col: Math.min(W.text(row), cols - 1)};
                return {text: rev(row + S.spaces(cols - W.text(row))), width: cols};
            }
            var head = label + ": ", hw = W.text(head);
            var avail = Math.max(cols - hw - 1, 1), cells = S.cells(p.text);
            var curCol = 0;
            for (var k = 0; k < cells.length; k++) if (cells[k].i < p.pos) curCol = cells[k].c + cells[k].w;
            var start = curCol >= avail ? curCol - avail + 1 : 0;
            var seg = S.row(cells, start, avail);
            this.promptCursor = {row: this.host.rows() - 1 - this.helpRows(), col: hw + curCol - start};
            return {text: rev(head + seg.text.replace(/\x1b\[0m/g, ESC + "[0m" + ESC + "[7m") + S.spaces(cols - hw - seg.width)), width: cols};
        }
        if (this.status) {
            var msg = "[ " + this.status + " ]", w = W.text(msg);
            if (w > cols) { msg = S.row(S.cells(msg), 0, cols).text; w = cols; }
            var pad = Math.floor((cols - w) / 2);
            return {text: S.spaces(pad) + rev(msg), width: pad + w};
        }
        return "";
    };

    Nano.prototype.keysRows = function (cols) {
        var n = this.helpRows();
        if (!n) return [];
        var list = this.help ? [["^X", "Close"], ["^Y", "Prev Page"], ["^V", "Next Page"]] :
                   this.prompt ? (this.prompt.keys || CANCEL_KEYS) : (this.view ? VIEW_KEYS : MAIN_KEYS);
        var perRow = Math.ceil(list.length / 2), width = Math.max(Math.floor(cols / Math.max(perRow, 1)), 1);
        var fit = Math.max(Math.floor(cols / 12), 1);
        if (perRow > fit) { perRow = fit; width = Math.floor(cols / perRow); }
        var rows = ["", ""], widths = [0, 0];
        for (var i = 0; i < list.length; i++) {
            var r = i % 2, colIdx = Math.floor(i / 2);
            if (colIdx >= perRow) break;
            var key = list[i][0], label = " " + list[i][1];
            var cellW = colIdx === perRow - 1 ? cols - widths[r] : width;
            var lab = S.row(S.cells(label), 0, Math.max(cellW - W.text(key), 0));
            rows[r] += rev(key) + lab.text + S.spaces(cellW - W.text(key) - lab.width);
            widths[r] += cellW;
        }
        return [{text: rows[0], width: widths[0]}, {text: rows[1], width: widths[1]}];
    };

    // ── Selection, undo ─────────────────────────────────────────────────

    Nano.prototype.selection = function () {
        var b = this.cur;
        if (!b.mark) return null;
        var a = b.mark, c = {y: b.y, x: b.x};
        if (a.y > c.y || (a.y === c.y && a.x > c.x)) { var t = a; a = c; c = t; }
        return {y1: a.y, x1: a.x, y2: c.y, x2: c.x};
    };
    Nano.prototype.inSelection = function (s, y, i) {
        if (y < s.y1 || y > s.y2) return false;
        if (y === s.y1 && i < s.x1) return false;
        if (y === s.y2 && i >= s.x2) return false;
        return true;
    };
    Nano.prototype.selectedText = function (s) {
        var b = this.cur;
        if (s.y1 === s.y2) return b.lines[s.y1].substring(s.x1, s.x2);
        var parts = [b.lines[s.y1].substring(s.x1)];
        for (var y = s.y1 + 1; y < s.y2; y++) parts.push(b.lines[y]);
        parts.push(b.lines[s.y2].substring(0, s.x2));
        return parts.join("\n");
    };
    Nano.prototype.removeRange = function (s) {
        var b = this.cur;
        var head = b.lines[s.y1].substring(0, s.x1), tail = b.lines[s.y2].substring(s.x2);
        b.lines.splice(s.y1, s.y2 - s.y1 + 1, head + tail);
        b.y = s.y1;
        b.x = s.x1;
    };

    // Remember the buffer before a change; typing in a row is one step
    Nano.prototype.snapshot = function (kind) {
        var b = this.cur;
        if (kind !== "other" && kind === b.lastKind) return;
        b.undo.push({lines: b.lines.slice(), y: b.y, x: b.x, version: b.version});
        if (b.undo.length > 300) b.undo.shift();
        b.redo = [];
        b.lastKind = kind;
    };
    Nano.prototype.changed = function () {
        var b = this.cur;
        b.version = ++Nano.versionSeq;
    };
    Nano.versionSeq = 1;

    Nano.prototype.undoRedo = function (redo) {
        var b = this.cur, from = redo ? b.redo : b.undo, to = redo ? b.undo : b.redo;
        if (!from.length) { this.say(redo ? "Nothing to redo" : "Nothing to undo"); return; }
        to.push({lines: b.lines.slice(), y: b.y, x: b.x, version: b.version});
        var s = from.pop();
        b.lines = s.lines;
        b.y = s.y;
        b.x = s.x;
        b.version = s.version;
        b.lastKind = "";
        b.mark = null;
        b.want = this.colOf(b, b.y, b.x);
        this.say(redo ? "Redid action" : "Undid action");
    };

    // ── Editing ─────────────────────────────────────────────────────────

    Nano.prototype.readOnly = function () {
        if (!this.view) return false;
        this.say("Key is invalid in view mode");
        return true;
    };

    Nano.prototype.insertText = function (s, kind) {
        if (this.readOnly() || s === "") return;
        var b = this.cur;
        this.snapshot(kind || "other");
        if (b.mark) b.mark = null;
        var line = b.lines[b.y], head = line.substring(0, b.x), tail = line.substring(b.x);
        var parts = s.split("\n");
        if (parts.length === 1) {
            b.lines[b.y] = head + s + tail;
            b.x += s.length;
        } else {
            var rows = [head + parts[0]];
            for (var i = 1; i < parts.length - 1; i++) rows.push(parts[i]);
            var last = parts[parts.length - 1];
            rows.push(last + tail);
            b.lines.splice.apply(b.lines, [b.y, 1].concat(rows));
            b.y += parts.length - 1;
            b.x = last.length;
        }
        b.want = this.colOf(b, b.y, b.x);
        this.changed();
    };

    Nano.prototype.newline = function () {
        if (this.readOnly()) return;
        var indent = "";
        if (this.autoIndent) indent = /^[ \t]*/.exec(this.cur.lines[this.cur.y].substring(0, this.cur.x))[0];
        this.insertText("\n" + indent, "other");
    };

    Nano.prototype.prevIndex = function (line, x) {
        if (x <= 0) return 0;
        var c = line.charCodeAt(x - 1);
        return c >= 0xDC00 && c <= 0xDFFF && x > 1 ? x - 2 : x - 1;
    };
    Nano.prototype.nextIndex = function (line, x) {
        if (x >= line.length) return line.length;
        var c = line.charCodeAt(x);
        return c >= 0xD800 && c <= 0xDBFF && x + 1 < line.length ? x + 2 : x + 1;
    };

    Nano.prototype.backspace = function () {
        if (this.readOnly()) return;
        var b = this.cur;
        if (b.mark) { this.cutText(); return; }
        if (b.x === 0 && b.y === 0) return;
        this.snapshot("delete");
        if (b.x > 0) {
            var line = b.lines[b.y], p = this.prevIndex(line, b.x);
            b.lines[b.y] = line.substring(0, p) + line.substring(b.x);
            b.x = p;
        } else {
            var prev = b.lines[b.y - 1];
            b.lines.splice(b.y - 1, 2, prev + b.lines[b.y]);
            b.y--;
            b.x = prev.length;
        }
        b.want = this.colOf(b, b.y, b.x);
        this.changed();
    };

    Nano.prototype.deleteChar = function () {
        if (this.readOnly()) return;
        var b = this.cur, line = b.lines[b.y];
        if (b.mark) { this.cutText(); return; }
        if (b.x >= line.length && b.y >= b.lines.length - 1) return;
        this.snapshot("delete");
        if (b.x < line.length) b.lines[b.y] = line.substring(0, b.x) + line.substring(this.nextIndex(line, b.x));
        else b.lines.splice(b.y, 2, line + b.lines[b.y + 1]);
        this.changed();
    };

    // ^K: the marked text, else the whole line (cuts in a row add up)
    Nano.prototype.cutText = function () {
        if (this.readOnly()) return;
        var b = this.cur, sel = this.selection();
        // a run of line cuts is one step to undo
        this.snapshot(sel || !this.lastCut ? "other" : "cut");
        b.lastKind = "cut";
        if (sel) {
            this.cut = this.selectedText(sel);
            this.removeRange(sel);
            b.mark = null;
            this.lastCut = false;
        } else {
            if (b.y === b.lines.length - 1 && b.lines[b.y] === "" && b.lines.length > 1) { b.undo.pop(); this.lastCutKeep = true; return; }
            var line = b.lines[b.y] + (b.y < b.lines.length - 1 ? "\n" : "");
            this.cut = this.lastCut ? this.cut + line : line;
            if (b.lines.length === 1) b.lines[0] = "";
            else if (b.y < b.lines.length - 1) b.lines.splice(b.y, 1);
            else b.lines[b.y] = "";
            b.x = 0;
            this.lastCutKeep = true;
        }
        b.want = this.colOf(b, b.y, b.x);
        this.changed();
    };

    Nano.prototype.copyText = function () {
        var b = this.cur, sel = this.selection();
        if (sel) {
            this.cut = this.selectedText(sel);
            b.mark = null;
            this.say("Copied " + (this.cut.split("\n").length) + " line(s)");
            return;
        }
        var line = b.lines[b.y] + (b.y < b.lines.length - 1 ? "\n" : "");
        this.cut = this.lastCut ? this.cut + line : line;
        if (b.y < b.lines.length - 1) { b.y++; b.x = 0; }
        this.lastCutKeep = true;
    };

    Nano.prototype.pasteText = function () {
        if (this.cut === "") { this.say("Cutbuffer is empty"); return; }
        this.insertText(this.cut, "other");
    };

    // ── Moving ──────────────────────────────────────────────────────────

    Nano.prototype.moveTo = function (y, x, keepWant) {
        var b = this.cur;
        b.y = Math.max(0, Math.min(y, b.lines.length - 1));
        b.x = Math.max(0, Math.min(x, b.lines[b.y].length));
        if (!keepWant) b.want = this.colOf(b, b.y, b.x);
        b.lastKind = "";
    };
    Nano.prototype.vertical = function (dy) {
        var b = this.cur, y = Math.max(0, Math.min(b.y + dy, b.lines.length - 1));
        this.moveTo(y, this.indexAt(b, y, b.want), true);
    };
    Nano.prototype.page = function (dir) {
        var b = this.cur, rows = Math.max(this.editRows() - 2, 1);
        var off = b.y - b.top;
        b.top = Math.max(0, Math.min(b.top + dir * rows, Math.max(b.lines.length - 1, 0)));
        this.moveTo(Math.min(b.top + off, b.lines.length - 1), this.indexAt(b, Math.min(b.top + off, b.lines.length - 1), b.want), true);
    };
    function isWordChar(ch) { return /[A-Za-z0-9_\u00C0-\uFFFF]/.test(ch); }
    Nano.prototype.wordRight = function () {
        var b = this.cur, line = b.lines[b.y], x = b.x;
        if (x >= line.length) { if (b.y < b.lines.length - 1) this.moveTo(b.y + 1, 0); return; }
        while (x < line.length && isWordChar(line.charAt(x))) x++;
        while (x < line.length && !isWordChar(line.charAt(x))) x++;
        this.moveTo(b.y, x);
    };
    Nano.prototype.wordLeft = function () {
        var b = this.cur, line = b.lines[b.y], x = b.x;
        if (x === 0) { if (b.y > 0) this.moveTo(b.y - 1, b.lines[b.y - 1].length); return; }
        while (x > 0 && !isWordChar(line.charAt(x - 1))) x--;
        while (x > 0 && isWordChar(line.charAt(x - 1))) x--;
        this.moveTo(b.y, x);
    };

    // ── Searching ───────────────────────────────────────────────────────

    Nano.prototype.matcher = function (pattern) {
        var flags = this.searchCase ? "g" : "gi";
        var re;
        if (this.searchRegex) {
            try { re = new RegExp(pattern, flags); } catch (e) { this.say("Bad regex \"" + pattern + "\": " + e.message); return null; }
        } else re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
        return re;
    };

    // The next match from (y, x) (inclusive when "here"), wrapping around
    Nano.prototype.findMatch = function (re, y, x, back, here) {
        var b = this.cur, n = b.lines.length, m, best;
        for (var step = 0; step <= n; step++) {
            var ly = back ? (y - step + n * 2) % n : (y + step) % n, line = b.lines[ly];
            re.lastIndex = 0;
            best = null;
            while ((m = re.exec(line)) !== null) {
                if (m[0] === "") { re.lastIndex++; if (re.lastIndex > line.length) break; continue; }
                var i = m.index;
                if (step === 0 && !back && (here ? i < x : i <= x)) continue;
                if (step === 0 && back && (here ? i > x : i >= x)) break;
                if (step === n && !back && i > x) break;
                if (step === n && back && i < x) continue;
                best = {y: ly, x: i, len: m[0].length, text: m[0], wrapped: back ? ly > y || (ly === y && step > 0) : ly < y || (ly === y && step > 0)};
                if (!back) break;
            }
            if (best) return best;
        }
        return null;
    };

    Nano.prototype.searchAgain = function (back) {
        if (this.lastSearch === "") { this.say("No current search pattern"); return; }
        var re = this.matcher(this.lastSearch);
        if (!re) return;
        var b = this.cur, m = this.findMatch(re, b.y, b.x, back, false);
        if (!m) { this.say("\"" + this.lastSearch + "\" not found"); return; }
        if (m.y === b.y && m.x === b.x) { this.say("This is the only occurrence"); return; }
        this.moveTo(m.y, m.x);
        if (m.wrapped) this.say("Search Wrapped");
    };

    Nano.prototype.searchPrompt = function (back) {
        var self = this;
        var p = this.ask(function () {
            return (self.searchCase ? "[Case Sensitive] " : "") + (self.searchRegex ? "[Regexp] " : "") +
                "Search" + (p.back ? " Backward" : "") + (self.lastSearch ? " [" + self.lastSearch + "]" : "");
        }, "", function (text) {
            if (text === null) return;
            if (text !== "") self.lastSearch = text;
            if (self.lastSearch === "") { self.say("Cancelled"); return; }
            self.searchAgain(p.back);
        }, [["^C", "Cancel"], ["M-C", "Case Sens"], ["M-R", "Reg.exp."], ["M-B", "Backwards"]]);
        p.back = !!back;
        p.extra = {
            "alt+c": function () { self.searchCase = !self.searchCase; },
            "alt+r": function () { self.searchRegex = !self.searchRegex; },
            "alt+b": function () { p.back = !p.back; },
            "up": function () { p.text = self.lastSearch; p.pos = p.text.length; }
        };
    };

    Nano.prototype.replacePrompt = function () {
        if (this.readOnly()) return;
        var self = this;
        var p = this.ask(function () {
            return (self.searchCase ? "[Case Sensitive] " : "") + (self.searchRegex ? "[Regexp] " : "") +
                "Search (to replace)" + (self.lastSearch ? " [" + self.lastSearch + "]" : "");
        }, "", function (what) {
            if (what === null) return;
            if (what !== "") self.lastSearch = what;
            if (self.lastSearch === "") { self.say("Cancelled"); return; }
            self.ask(function () { return "Replace with"; }, "", function (with_) {
                if (with_ === null) return;
                self.lastReplace = with_;
                self.replaceLoop(self.lastSearch, with_);
            });
        }, [["^C", "Cancel"], ["M-C", "Case Sens"], ["M-R", "Reg.exp."]]);
        p.extra = {
            "alt+c": function () { self.searchCase = !self.searchCase; },
            "alt+r": function () { self.searchRegex = !self.searchRegex; }
        };
    };

    Nano.prototype.replaceLoop = function (pattern, with_) {
        var self = this, b = this.cur, re = this.matcher(pattern);
        if (!re) return;
        var count = 0, all = false, startY = b.y, startX = b.x, passedEnd = false, snap = false;
        var one = this.searchRegex ? new RegExp(re.source, re.flags.replace("g", "")) : null;
        function replaceAt(m) {
            if (!snap) { self.snapshot("other"); snap = true; }
            var line = b.lines[m.y];
            var repl = one ? m.text.replace(one, with_) : with_;
            b.lines[m.y] = line.substring(0, m.x) + repl + line.substring(m.x + m.len);
            self.changed();
            count++;
            if (m.y === startY && m.x < startX) startX += repl.length - m.len;
            return repl.length;
        }
        function finish() {
            self.highlight = null;
            self.say("Replaced " + count + " occurrence" + (count === 1 ? "" : "s"));
            self.draw();
        }
        // From (fromY, fromX) on, once round the buffer back to where it began
        function step(fromY, fromX) {
            while (true) {
                var m = self.findMatch(re, fromY, fromX, false, true);
                if (!m) { finish(); return; }
                if (m.wrapped) passedEnd = true;
                if (passedEnd && (m.y > startY || (m.y === startY && m.x >= startX))) { finish(); return; }
                if (all) {
                    var len = replaceAt(m);
                    fromY = m.y;
                    fromX = m.x + Math.max(len, 1);
                    continue;
                }
                self.moveTo(m.y, m.x);
                self.highlight = {y: m.y, from: m.x, to: m.x + m.len};
                self.choose("Replace this instance?", REPLACE_KEYS, {
                    y: function () { var len = replaceAt(m); step(m.y, m.x + Math.max(len, 1)); },
                    n: function () { step(m.y, m.x + 1); },
                    a: function () { all = true; var len = replaceAt(m); step(m.y, m.x + Math.max(len, 1)); }
                }, finish);
                return;
            }
        }
        step(b.y, b.x);
    };

    // ── Prompts ─────────────────────────────────────────────────────────

    // A line typed at the bottom: done(text), or done(null) on ^C
    Nano.prototype.ask = function (label, initial, done, keys) {
        var p = {label: label, text: initial || "", pos: (initial || "").length, done: done, keys: keys || CANCEL_KEYS, extra: {}};
        this.prompt = p;
        this.status = "";
        return p;
    };

    // One key answers: handlers by lower-case letter; ^C cancels
    Nano.prototype.choose = function (label, keys, handlers, cancel) {
        this.prompt = {label: function () { return label; }, choice: handlers, cancel: cancel, keys: keys};
        this.status = "";
        this.draw();
    };

    Nano.prototype.promptKey = function (k) {
        var p = this.prompt, id = TermKeysId(k), ch = k.name === "char" ? k.ch : "";
        if (p.choice) {
            if ((k.ctrl && ch === "c") || k.name === "escape") {
                this.prompt = null;
                this.say("Cancelled");
                if (p.cancel) p.cancel();
                return;
            }
            var f = ch && !k.ctrl && !k.alt ? p.choice[ch.toLowerCase()] : null;
            if (f) { this.prompt = null; f(); }
            return;
        }
        if (p.extra[id]) { p.extra[id](); return; }
        if (k.ctrl && ch === "c") { this.prompt = null; this.say("Cancelled"); p.done(null); return; }
        if (k.name === "enter") { this.prompt = null; p.done(p.text); return; }
        var t = p.text;
        if (k.name === "char" && !k.ctrl && !k.alt) { p.text = t.substring(0, p.pos) + ch + t.substring(p.pos); p.pos += ch.length; }
        else if (k.name === "paste") { var s = k.text.split(/\r?\n/)[0]; p.text = t.substring(0, p.pos) + s + t.substring(p.pos); p.pos += s.length; }
        else if (k.name === "backspace" || (k.ctrl && ch === "h")) { var q = this.prevIndex(t, p.pos); p.text = t.substring(0, q) + t.substring(p.pos); p.pos = q; }
        else if (k.name === "delete" || (k.ctrl && ch === "d")) p.text = t.substring(0, p.pos) + t.substring(this.nextIndex(t, p.pos));
        else if (k.name === "left" || (k.ctrl && ch === "b")) p.pos = this.prevIndex(t, p.pos);
        else if (k.name === "right" || (k.ctrl && ch === "f")) p.pos = this.nextIndex(t, p.pos);
        else if (k.name === "home" || (k.ctrl && ch === "a")) p.pos = 0;
        else if (k.name === "end" || (k.ctrl && ch === "e")) p.pos = t.length;
        else if (k.ctrl && ch === "u") { p.text = t.substring(p.pos); p.pos = 0; }
        else if (k.ctrl && ch === "k") p.text = t.substring(0, p.pos);
    };

    function TermKeysId(k) {
        var p = "";
        if (k.ctrl) p += "ctrl+";
        if (k.alt) p += "alt+";
        return p + (k.name === "char" ? k.ch.toLowerCase() : k.name);
    }

    // ── Files ───────────────────────────────────────────────────────────

    Nano.prototype.write = function (name, mode, dos, then) {
        var self = this, b = this.cur;
        var lines = b.lineCount();
        this.host.request("write", {name: name, content: b.text(dos), mode: mode}, function (res) {
            if (!res.ok) { self.say("Error writing " + name + ": " + res.error); self.draw(); return; }
            if (mode === "overwrite") {
                b.name = name;
                b.exists = true;
                b.crlf = dos;
                b.saved = b.version;
            }
            self.say("Wrote " + lines + " line" + (lines === 1 ? "" : "s"));
            if (then) then(); else self.draw();
        });
    };

    Nano.prototype.writeOut = function (then) {
        if (this.view) { this.say("Key is invalid in view mode"); return; }
        var self = this, b = this.cur, mode = "overwrite", dos = b.crlf;
        var p = this.ask(function () {
            var what = mode === "append" ? "File Name to Append to" : mode === "prepend" ? "File Name to Prepend to" : "File Name to Write";
            return what + (dos ? " [DOS Format]" : "");
        }, b.name, function (name) {
            if (name === null) return;
            if (name === "") { self.say("Cancelled"); return; }
            if (mode !== "overwrite" || (name === b.name && b.exists)) { self.write(name, mode, dos, then); return; }
            self.host.request("stat", {name: name}, function (res) {
                if (res.ok && res.isDir) { self.say(name + " is a directory"); self.draw(); return; }
                if (res.ok && res.exists) {
                    self.choose("File \"" + name + "\" exists; OVERWRITE? ", YESNO_KEYS, {
                        y: function () { self.write(name, mode, dos, then); },
                        n: function () { self.say("Cancelled"); self.draw(); }
                    });
                    return;
                }
                self.write(name, mode, dos, then);
            });
        }, [["^C", "Cancel"], ["M-D", "DOS Format"], ["M-A", "Append"], ["M-P", "Prepend"]]);
        p.extra = {
            "alt+d": function () { dos = !dos; },
            "alt+a": function () { mode = mode === "append" ? "overwrite" : "append"; },
            "alt+p": function () { mode = mode === "prepend" ? "overwrite" : "prepend"; }
        };
    };

    Nano.prototype.save = function () {
        if (this.view) { this.say("Key is invalid in view mode"); return; }
        if (this.cur.name === "") { this.writeOut(); return; }
        this.write(this.cur.name, "overwrite", this.cur.crlf);
    };

    Nano.prototype.exitBuffer = function () {
        var self = this, b = this.cur;
        if (!b.modified() || this.view) { this.closeBuffer(); return; }
        this.choose("Save modified buffer? ", YESNO_KEYS, {
            // like nano, the file name is asked for (filled in) to confirm
            y: function () { self.writeOut(function () { self.closeBuffer(); }); },
            n: function () { self.closeBuffer(); }
        });
    };

    Nano.prototype.closeBuffer = function () {
        var idx = this.buffers.indexOf(this.cur);
        this.buffers.splice(idx, 1);
        if (!this.buffers.length) { this.finish(0); return; }
        this.switchTo(Math.min(idx, this.buffers.length - 1));
        this.draw();
    };

    Nano.prototype.insertFile = function () {
        if (this.readOnly()) return;
        var self = this;
        this.ask(function () { return "File to insert [from ./]"; }, "", function (name) {
            if (name === null) return;
            if (name === "") { self.say("Cancelled"); return; }
            self.host.request("read", {name: name}, function (res) {
                if (!res.ok) { self.say("Error reading " + name + ": " + res.error); self.draw(); return; }
                if (!res.exists) { self.say("\"" + name + "\" not found"); self.draw(); return; }
                var text = res.content.replace(/\r\n/g, "\n");
                var n = text.split("\n").length - (/\n$/.test(text) ? 1 : 0);
                self.insertText(text, "other");
                self.say("Read " + n + " line" + (n === 1 ? "" : "s"));
                self.draw();
            });
        });
    };

    Nano.prototype.gotoPrompt = function () {
        var self = this;
        this.ask(function () { return "Enter line number, column number"; }, "", function (text) {
            if (text === null) return;
            var m = /^\s*(-?[0-9]*)\s*(?:[,.: ]\s*(-?[0-9]+))?\s*$/.exec(text);
            if (!m || (m[1] === "" && m[2] === undefined)) { self.say("Invalid line or column number"); return; }
            var b = self.cur, line = m[1] === "" ? b.y + 1 : parseInt(m[1], 10);
            var col = m[2] === undefined ? 1 : parseInt(m[2], 10);
            self.place(b, line, col);
            b.top = Math.max(b.y - Math.floor(self.editRows() / 2), 0);
        });
    };

    Nano.prototype.location = function () {
        var b = this.cur, total = b.lineCount() || 1, chars = 0, at = 0;
        for (var y = 0; y < b.lines.length; y++) {
            if (y === b.y) at = chars + b.x;
            chars += b.lines[y].length + (y < b.lines.length - 1 ? 1 : 0);
        }
        var len = b.lines[b.y].length;
        function pct(a, n) { return Math.round(a * 100 / Math.max(n, 1)) + "%"; }
        this.say("line " + (b.y + 1) + "/" + total + " (" + pct(b.y + 1, total) + "), col " + (b.x + 1) + "/" + (len + 1) +
            " (" + pct(b.x + 1, len + 1) + "), char " + (at + 1) + "/" + (chars + 1) + " (" + pct(at + 1, chars + 1) + ")");
    };

    Nano.prototype.wordCount = function () {
        var b = this.cur, sel = this.selection(), text = sel ? this.selectedText(sel) : b.lines.join("\n");
        var words = (text.match(/\S+/g) || []).length;
        var lines = sel ? text.split("\n").length : b.lineCount();
        this.say((sel ? "In Selection: " : "") + lines + " line" + (lines === 1 ? "" : "s") + ", " + words + " word" +
            (words === 1 ? "" : "s") + ", " + text.length + " character" + (text.length === 1 ? "" : "s"));
    };

    // ── Keys ────────────────────────────────────────────────────────────

    Nano.prototype.key = function (k) {
        if (this.done || !this.cur) return;
        // Esc then a key is Meta+key
        if (this.meta && k.name !== "paste") { k = {name: k.name, ch: k.ch, ctrl: k.ctrl, alt: true, shift: k.shift}; this.meta = false; }
        else if (k.name === "escape" && !k.alt && !(this.prompt && this.prompt.choice)) { this.meta = true; return; }

        if (this.status && ++this.statusKeys > 2 && !this.prompt) this.status = "";
        // cuts in a row add up; any other key ends the run
        this.lastCutKeep = false;

        if (this.help) {
            this.helpKey(k);
        } else if (this.prompt) {
            this.promptKey(k);
        } else {
            this.editKey(k);
        }
        this.lastCut = !!this.lastCutKeep;
        this.draw();
    };

    Nano.prototype.helpKey = function (k) {
        var ch = k.name === "char" ? k.ch : "", rows = this.editRows();
        var max = Math.max(HELP_TEXT.length - rows, 0);
        if ((k.ctrl && (ch === "x" || ch === "c")) || ch === "q" || k.name === "escape") { this.help = null; this.screen.invalidate(); return; }
        if (k.name === "down" || (k.ctrl && ch === "n")) this.help.top++;
        else if (k.name === "up" || (k.ctrl && ch === "p")) this.help.top--;
        else if (k.name === "pagedown" || (k.ctrl && ch === "v") || ch === " ") this.help.top += rows;
        else if (k.name === "pageup" || (k.ctrl && ch === "y")) this.help.top -= rows;
        this.help.top = Math.max(0, Math.min(this.help.top, max));
    };

    Nano.prototype.editKey = function (k) {
        var b = this.cur, ch = k.name === "char" ? k.ch : "", ctrl = !!k.ctrl, alt = !!k.alt, name = k.name;
        var id = TermKeysId(k);

        if (name === "paste") {
            this.insertText(k.text.replace(/\r\n?/g, "\n"), "other");
            return;
        }
        if (name === "char" && !ctrl && !alt) {
            this.insertText(ch, ch === " " ? "space" : "type");
            return;
        }

        switch (id) {
            case "ctrl+x": this.exitBuffer(); return;
            case "ctrl+o": case "f3": this.writeOut(); return;
            case "ctrl+s": this.save(); return;
            case "ctrl+w": case "f6": this.searchPrompt(false); return;
            case "alt+w": this.searchAgain(false); return;
            case "alt+q": this.searchAgain(true); return;
            case "ctrl+\\": case "alt+r": case "f14": this.replacePrompt(); return;
            case "ctrl+k": case "f9": this.cutText(); return;
            case "ctrl+u": case "f10": this.pasteText(); return;
            case "alt+6": case "alt+^": this.copyText(); return;
            case "alt+a": case "ctrl+^": case "ctrl+6": case "f15":
                if (b.mark) { b.mark = null; this.say("Mark Unset"); }
                else { b.mark = {y: b.y, x: b.x}; this.say("Mark Set"); }
                return;
            case "ctrl+g": case "f1": this.help = {top: 0}; this.screen.invalidate(); return;
            case "ctrl+c": this.location(); return;
            case "ctrl+_": case "alt+g": case "ctrl+/": this.gotoPrompt(); return;
            case "ctrl+r": case "insert": case "f5": this.insertFile(); return;
            case "ctrl+y": case "pageup": case "f7": this.page(-1); return;
            case "ctrl+v": case "pagedown": case "f8": this.page(1); return;
            case "ctrl+a": case "home": this.moveTo(b.y, 0); return;
            case "ctrl+e": case "end": this.moveTo(b.y, b.lines[b.y].length); return;
            case "ctrl+p": case "up": this.vertical(-1); return;
            case "ctrl+n": case "down": this.vertical(1); return;
            case "ctrl+b": case "left":
                if (b.x > 0) this.moveTo(b.y, this.prevIndex(b.lines[b.y], b.x));
                else if (b.y > 0) this.moveTo(b.y - 1, b.lines[b.y - 1].length);
                return;
            case "ctrl+f": case "right":
                if (b.x < b.lines[b.y].length) this.moveTo(b.y, this.nextIndex(b.lines[b.y], b.x));
                else if (b.y < b.lines.length - 1) this.moveTo(b.y + 1, 0);
                return;
            case "ctrl+ ": case "ctrl+right": this.wordRight(); return;
            case "alt+ ": case "ctrl+left": this.wordLeft(); return;
            case "ctrl+home": case "alt+\\": case "alt+|": this.moveTo(0, 0); return;
            case "ctrl+end": case "alt+/": case "alt+?": this.moveTo(b.lines.length - 1, b.lines[b.lines.length - 1].length); return;
            case "alt+u": this.undoRedo(false); return;
            case "alt+e": this.undoRedo(true); return;
            case "alt+n": case "alt+#": this.lineNumbers = !this.lineNumbers; this.screen.invalidate(); return;
            case "alt+i": this.autoIndent = !this.autoIndent; this.say("Auto indent " + (this.autoIndent ? "enabled" : "disabled")); return;
            case "alt+d": this.wordCount(); return;
            case "alt+,": case "alt+<": this.switchTo(this.buffers.indexOf(b) - 1); return;
            case "alt+.": case "alt+>": this.switchTo(this.buffers.indexOf(b) + 1); return;
            case "ctrl+d": case "delete": this.deleteChar(); return;
            case "backspace": case "ctrl+h": this.backspace(); return;
            case "tab": case "ctrl+i": this.insertText("\t", "type"); return;
            case "enter": case "ctrl+m": this.newline(); return;
            case "ctrl+l": this.screen.invalidate(); return;
            case "ctrl+t": case "ctrl+j": this.say("This function is not available here"); return;
            case "ctrl+z": this.say("Suspension is not possible here"); return;
        }
    };

    Nano.prototype.resize = function () {
        if (this.done) return;
        this.screen.invalidate();
        this.host.write(ESC + "[H" + ESC + "[2J");
        this.draw();
    };

    Nano.prototype.finish = function (status) {
        if (this.done) return;
        this.done = true;
        this.host.write(ESC + "[?25h" + ESC + "[?1049l");
        this.host.exit(status);
    };

    var api = {create: function (host, msg) { return new Nano(host, msg); }, Buffer: Buffer, HELP_TEXT: HELP_TEXT, pageStart: pageStart};
    if (node) module.exports = api;
    else root.TermNano = api;
})(this);
