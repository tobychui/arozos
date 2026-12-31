/*
    Tests of the Terminal page's own code (js/): the key decoder, the line
    editor, nano, the pager and the page itself (terminal.js, with a stand-in
    for the session), drawn on a small terminal emulator.

        node src/web/Terminal/tests/run.js
*/
"use strict";

var assert = require("assert");
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var js = function (f) { return require(path.join(__dirname, "..", "js", f)); };
var W = js("wcwidth.js"), K = js("keys.js"), LineEditor = js("lineedit.js"), TermScreen = js("screen.js");
var Nano = js("nano.js"), Pager = js("pager.js"), Top = js("top.js");

var ESC = "\x1b";

// ── A small terminal: enough of xterm for the code under test ─────────

function FakeTerm(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.main = this.blank();
    this.altGrid = null;
    this.grid = this.main;
    this.cx = 0;
    this.cy = 0;
    this.writes = [];
    var self = this;
    this.buffer = {active: {get cursorX() { return self.cx; }, get cursorY() { return self.cy; }}};
}
FakeTerm.prototype.blank = function () {
    var g = [];
    for (var r = 0; r < this.rows; r++) g.push(this.blankRow());
    return g;
};
FakeTerm.prototype.blankRow = function () {
    var row = [];
    for (var c = 0; c < this.cols; c++) row.push(" ");
    return row;
};
FakeTerm.prototype.lineFeed = function () {
    if (this.cy < this.rows - 1) this.cy++;
    else { this.grid.shift(); this.grid.push(this.blankRow()); }
};
FakeTerm.prototype.write = function (data, cb) {
    this.writes.push(data);
    var i = 0, n = data.length;
    while (i < n) {
        var ch = data.charAt(i);
        if (ch === ESC) {
            var m = /^\x1b\[(\??)([0-9;]*)([A-Za-z@])/.exec(data.substring(i, i + 32));
            if (!m) { i += 2; continue; }
            i += m[0].length;
            var priv = m[1] === "?", args = m[2] === "" ? [] : m[2].split(";").map(Number), f = m[3];
            var a = args[0] || 0;
            if (priv) {
                if (args[0] === 1049) {
                    if (f === "h") { this.saved = [this.cx, this.cy]; this.altGrid = this.blank(); this.grid = this.altGrid; this.cx = 0; this.cy = 0; }
                    else if (this.grid !== this.main) { this.grid = this.main; this.cx = this.saved[0]; this.cy = this.saved[1]; }
                }
                continue;
            }
            if (this.cx >= this.cols && "ABCDHJK".indexOf(f) >= 0) this.cx = this.cols - 1;
            if (f === "A") this.cy = Math.max(this.cy - (a || 1), 0);
            else if (f === "B") this.cy = Math.min(this.cy + (a || 1), this.rows - 1);
            else if (f === "C") this.cx = Math.min(this.cx + (a || 1), this.cols - 1);
            else if (f === "D") this.cx = Math.max(this.cx - (a || 1), 0);
            else if (f === "H") { this.cy = Math.max((args[0] || 1) - 1, 0); this.cx = Math.max((args[1] || 1) - 1, 0); }
            else if (f === "J") {
                if (a === 0) {
                    for (var c = this.cx; c < this.cols; c++) this.grid[this.cy][c] = " ";
                    for (var r = this.cy + 1; r < this.rows; r++) this.grid[r] = this.blankRow();
                } else { for (var r2 = 0; r2 < this.rows; r2++) this.grid[r2] = this.blankRow(); }
            } else if (f === "K") {
                for (var c2 = this.cx; c2 < this.cols; c2++) this.grid[this.cy][c2] = " ";
            }
            continue;
        }
        if (ch === "\r") { this.cx = 0; i++; continue; }
        if (ch === "\n") { this.cx = 0; this.lineFeed(); i++; continue; }
        if (ch === "\x07") { i++; continue; }
        var cp = data.codePointAt(i), len = cp > 0xFFFF ? 2 : 1, w = W.char(cp);
        var text = data.substring(i, i + len);
        i += len;
        if (w === 0) continue;
        if (this.cx >= this.cols || (w === 2 && this.cx + 2 > this.cols)) { this.cx = 0; this.lineFeed(); }
        this.grid[this.cy][this.cx] = text;
        if (w === 2) this.grid[this.cy][this.cx + 1] = "";
        this.cx += w;
    }
    if (cb) cb();
};
FakeTerm.prototype.row = function (r) { return this.grid[r].join("").replace(/\s+$/, ""); };
FakeTerm.prototype.screen = function () {
    var out = [];
    for (var r = 0; r < this.rows; r++) out.push(this.row(r));
    while (out.length && out[out.length - 1] === "") out.pop();
    return out.join("\n");
};

function keys(s) { return K.decode(s); }
function typeInto(target, s) { keys(s).forEach(function (k) { (target.feed || target.key).call(target, k); }); }

var tests = [];
function test(name, fn) { tests.push({name: name, fn: fn}); }

// ── Widths and keys ────────────────────────────────────────────────────

test("character widths", function () {
    assert.strictEqual(W.text("abc"), 3);
    assert.strictEqual(W.text("漢字"), 4);
    assert.strictEqual(W.text("é"), 1);
    assert.strictEqual(W.text(ESC + "[01;34mdir" + ESC + "[0m"), 3);
    assert.strictEqual(W.char(0x20000), 2);
});

test("key decoding", function () {
    var k = keys("a" + ESC + "[A" + ESC + "[1;5C" + "\x03" + ESC + "x" + "\x7f" + "\r" + ESC + "[3~" + ESC + "OH" + "\x1f" + "\x00");
    assert.deepStrictEqual(k.map(K.id), ["a", "up", "ctrl+right", "ctrl+c", "alt+x", "backspace", "enter", "delete", "home", "ctrl+_", "ctrl+ "]);
    assert.deepStrictEqual(keys(ESC + "[200~two\nlines" + ESC + "[201~x"), [{name: "paste", text: "two\nlines"}, {name: "char", ch: "x"}]);
    assert.deepStrictEqual(keys(ESC), [{name: "escape"}]);
    assert.strictEqual(keys("𠀀")[0].ch, "𠀀");
    assert.strictEqual(K.id(keys(ESC + "[5;3~")[0]), "alt+pageup");
    assert.strictEqual(K.id(keys(ESC + "[Z")[0]), "shift+tab");
});

// ── Line editor ────────────────────────────────────────────────────────

function editor(cols, opts, before) {
    var t = new FakeTerm(cols, 6), ed = new LineEditor(t), got = {};
    if (before) t.write(before);
    opts = opts || {};
    opts.onSubmit = function (s) { got.submit = s; };
    opts.onInterrupt = function (s) { got.interrupt = s; };
    opts.onEof = opts.onEof === null ? null : function () { got.eof = true; };
    ed.start(opts);
    return {t: t, ed: ed, got: got};
}

test("editing in the middle of a line", function () {
    var e = editor(30, {prompt: "$ "});
    typeInto(e.ed, "hello" + ESC + "[D" + ESC + "[DX");
    assert.strictEqual(e.ed.text, "helXlo");
    assert.strictEqual(e.t.row(0), "$ helXlo");
    assert.strictEqual(e.t.cx, 6);
    typeInto(e.ed, "\x01\x0b");               // Ctrl+A, Ctrl+K
    assert.strictEqual(e.t.row(0), "$");
    typeInto(e.ed, "\x19\x19\r");             // Ctrl+Y twice
    assert.strictEqual(e.got.submit, "helXlohelXlo");
    assert.strictEqual(e.t.cy, 1);
});

test("a prompt printed by the command stays", function () {
    var e = editor(30, {prompt: ""}, "Name? ");
    typeInto(e.ed, "bob\x08\x7fx");
    assert.strictEqual(e.t.row(0), "Name? bx");
    typeInto(e.ed, "\r");
    assert.strictEqual(e.got.submit, "bx");
});

test("long lines wrap and redraw", function () {
    var e = editor(10, {prompt: "$ "});
    typeInto(e.ed, "abcdefgh");                // fills the row exactly
    assert.strictEqual(e.t.row(0), "$ abcdefgh");
    assert.deepStrictEqual([e.t.cy, e.t.cx], [1, 0]);
    typeInto(e.ed, "ijklmnopqrst");
    assert.strictEqual(e.t.row(1), "ijklmnopqr");
    assert.strictEqual(e.t.row(2), "st");
    typeInto(e.ed, "\x01");
    assert.deepStrictEqual([e.t.cy, e.t.cx], [0, 2]);
    typeInto(e.ed, "\x0b");
    assert.strictEqual(e.t.screen(), "$");
});

test("wide characters", function () {
    var e = editor(9, {prompt: "$ "});
    typeInto(e.ed, "ab漢字漢");     // $ ab + 2 wide: the third does not fit
    assert.strictEqual(e.t.row(0), "$ ab漢字");
    assert.strictEqual(e.t.row(1), "漢");
    assert.deepStrictEqual([e.t.cy, e.t.cx], [1, 2]);
    typeInto(e.ed, ESC + "[D");
    assert.deepStrictEqual([e.t.cy, e.t.cx], [1, 0]);
    typeInto(e.ed, ESC + "[D");
    assert.deepStrictEqual([e.t.cy, e.t.cx], [0, 6]);
});

test("history and search", function () {
    var e = editor(40, {prompt: "> ", history: ["ls -l", "cat notes.txt", "echo hi"]});
    typeInto(e.ed, "draft" + ESC + "[A" + ESC + "[A");
    assert.strictEqual(e.ed.text, "cat notes.txt");
    typeInto(e.ed, ESC + "[B" + ESC + "[B");
    assert.strictEqual(e.ed.text, "draft");
    typeInto(e.ed, "\x12ls");
    assert.strictEqual(e.t.row(0), "(reverse-i-search)`ls': ls -l");
    typeInto(e.ed, "\x07");                    // Ctrl+G gives the draft back
    assert.strictEqual(e.ed.text, "draft");
    typeInto(e.ed, "\x12not" + ESC + "[C");
    assert.strictEqual(e.ed.text, "cat notes.txt");
    assert.strictEqual(e.t.row(0), "> cat notes.txt");
});

test("words, transpose, Ctrl+C and Ctrl+D", function () {
    var e = editor(40, {prompt: "$ "});
    typeInto(e.ed, "one two-three" + ESC + "b" + ESC + "\x7f");
    assert.strictEqual(e.ed.text, "one three");
    typeInto(e.ed, "\x17");                    // Ctrl+W
    assert.strictEqual(e.ed.text, "three");
    typeInto(e.ed, "\x05ab\x14");              // Ctrl+E, Ctrl+T
    assert.strictEqual(e.ed.text, "threeba");
    typeInto(e.ed, "\x08\x03");                // Ctrl+Backspace deletes one character
    assert.strictEqual(e.got.interrupt, "threeb");
    assert.strictEqual(e.t.row(0), "$ threeb^C");
    var f = editor(40, {prompt: "$ "});
    typeInto(f.ed, "\x04");
    assert.strictEqual(f.got.eof, true);
});

test("hidden input", function () {
    var e = editor(40, {prompt: "Password: ", secret: true});
    typeInto(e.ed, "hunter2");
    assert.strictEqual(e.t.row(0), "Password:");
    typeInto(e.ed, "\r");
    assert.strictEqual(e.got.submit, "hunter2");
    assert.strictEqual(e.t.cy, 0, "Enter is not echoed either");
});

test("completion", function () {
    var asked = [];
    var e = editor(40, {prompt: "$ ", complete: function (before, cb) {
        asked.push(before);
        if (/cat n$/.test(before)) cb(["notes.txt", "news.md"], "n");
        else if (/cat no$/.test(before)) cb(["notes.txt"], "no");
        else cb(["My Documents/"], "My");
    }});
    typeInto(e.ed, "cat n\t");
    assert.strictEqual(e.ed.text, "cat ne".replace("ne", "n"));
    typeInto(e.ed, "\t");                      // the second Tab lists them
    assert.strictEqual(e.t.row(1), "notes.txt  news.md");
    assert.strictEqual(e.t.row(2), "$ cat n");
    typeInto(e.ed, "o\t");
    assert.strictEqual(e.ed.text, "cat notes.txt ");
    typeInto(e.ed, "\x15cd My\t");
    assert.strictEqual(e.ed.text, "cd \"My Documents/");
    typeInto(e.ed, "\x15cat no\t");
    assert.strictEqual(e.ed.text, "cat notes.txt ");
});

test("columns", function () {
    assert.deepStrictEqual(LineEditor.columnize(["a", "bb", "ccc", "d"], 9), ["a   ccc", "bb  d"]);
    assert.deepStrictEqual(LineEditor.columnize(["one"], 2), ["one"]);
});

// ── nano ───────────────────────────────────────────────────────────────

function nanoHost(cols, rows, files) {
    var t = new FakeTerm(cols, rows), h = {t: t, writes: [], exited: null, disk: files};
    h.host = {
        write: function (s) { t.write(s); },
        cols: function () { return t.cols; },
        rows: function () { return t.rows; },
        request: function (op, args, cb) {
            var name = args.name;
            if (op === "read") {
                if (name === "dir") cb({ok: false, error: "dir is a directory"});
                else if (h.disk[name] === undefined) cb({ok: true, exists: false, content: ""});
                else cb({ok: true, exists: true, content: h.disk[name]});
            } else if (op === "stat") cb({ok: true, exists: h.disk[name] !== undefined, isDir: name === "dir"});
            else if (op === "write") {
                h.writes.push(args);
                var old = h.disk[name] || "";
                h.disk[name] = args.mode === "append" ? old + args.content : args.mode === "prepend" ? args.content + old : args.content;
                cb({ok: true});
            }
        },
        exit: function (st) { h.exited = st; }
    };
    return h;
}

function openNano(cols, rows, disk, files, options) {
    var h = nanoHost(cols, rows, disk);
    h.app = Nano.create(h.host, {files: files, options: options || {}});
    h.app.start();
    h.type = function (s) { typeInto(h.app, s); };
    return h;
}

test("nano opens, edits and saves", function () {
    var h = openNano(40, 12, {"a.txt": "one\ntwo\n"}, [{name: "a.txt"}]);
    assert.ok(/nano/.test(h.t.row(0)) && /a\.txt/.test(h.t.row(0)), h.t.row(0));
    assert.strictEqual(h.t.row(1), "one");
    assert.strictEqual(h.t.row(2), "two");
    assert.ok(/\[ Read 2 lines \]/.test(h.t.row(9)), h.t.row(9));
    assert.ok(/\^G Help/.test(h.t.row(10)) && /\^X Exit/.test(h.t.row(11)), h.t.screen());
    h.type("X");
    assert.strictEqual(h.t.row(1), "Xone");
    assert.ok(/Modified/.test(h.t.row(0)));
    assert.deepStrictEqual([h.t.cy, h.t.cx], [1, 1]);
    h.type("\x0f");                            // ^O
    assert.ok(/File Name to Write: a\.txt/.test(h.t.row(9)), h.t.row(9));
    h.type("\r");
    assert.strictEqual(h.disk["a.txt"], "Xone\ntwo\n");
    assert.ok(/Wrote 2 lines/.test(h.t.row(9)), h.t.row(9));
    assert.ok(!/Modified/.test(h.t.row(0)));
    h.type("\x18");                            // ^X
    assert.strictEqual(h.exited, 0);
    assert.strictEqual(h.t.grid, h.t.main);
});

test("nano cut, paste, undo", function () {
    var h = openNano(40, 12, {"a.txt": "1\n2\n3\n"}, [{name: "a.txt"}]);
    h.type("\x0b\x0b");                        // two cuts add up
    assert.strictEqual(h.t.row(1), "3");
    h.type(ESC + "[B\x15");                    // down to the empty last line, paste
    assert.deepStrictEqual([h.t.row(1), h.t.row(2), h.t.row(3)], ["3", "1", "2"]);
    h.type(ESC + "u");
    assert.deepStrictEqual([h.t.row(1), h.t.row(2)], ["3", ""]);
    h.type(ESC + "u");
    assert.deepStrictEqual([h.t.row(1), h.t.row(2), h.t.row(3)], ["1", "2", "3"]);
    assert.ok(!/Modified/.test(h.t.row(0)), "back to the saved text");
    h.type(ESC + "e");
    assert.strictEqual(h.t.row(1), "3");
});

test("nano mark and copy", function () {
    var h = openNano(40, 12, {"a.txt": "hello world\n"}, [{name: "a.txt"}]);
    h.type(ESC + "a" + ESC + "[C" + ESC + "[C" + ESC + "[C" + ESC + "[C" + ESC + "[C" + ESC + "6" + "\x05\x15");
    assert.strictEqual(h.t.row(1), "hello worldhello");
});

test("nano search and replace", function () {
    var h = openNano(40, 12, {"a.txt": "cat\ndog\ncat dog\n"}, [{name: "a.txt"}]);
    h.type("\x17dog\r");
    assert.deepStrictEqual([h.t.cy, h.t.cx], [2, 0]);
    h.type(ESC + "w");
    assert.deepStrictEqual([h.t.cy, h.t.cx], [3, 4]);
    h.type(ESC + "w");
    assert.ok(/Search Wrapped/.test(h.t.row(9)), h.t.row(9));
    h.type("\x17nothing\r");
    assert.ok(/"nothing" not found/.test(h.t.row(9)), h.t.row(9));
    h.type(ESC + "\\");                        // to the top
    h.type("\x1ccat\rcow\r");
    assert.ok(/Replace this instance\?/.test(h.t.row(9)), h.t.row(9));
    h.type("n");
    h.type("y");
    assert.strictEqual(h.t.row(3), "cow dog");
    assert.ok(/Replaced 1 occurrence/.test(h.t.row(9)), h.t.row(9));
    h.type(ESC + "\\\x1co\r0\ra");
    assert.deepStrictEqual([h.t.row(1), h.t.row(2), h.t.row(3)], ["cat", "d0g", "c0w d0g"]);
    assert.ok(/Replaced 3 occurrences/.test(h.t.row(9)), h.t.row(9));
});

test("nano exit asks to save; new and DOS files", function () {
    var h = openNano(60, 12, {"w.txt":"a\r\nb\r\n"}, [{name: "w.txt"}, {name: "new.txt"}]);
    assert.ok(/Converted from DOS format/.test(h.t.row(9)), h.t.row(9));
    h.type("Z\x18");
    assert.ok(/Save modified buffer\?/.test(h.t.row(9)), h.t.row(9));
    h.type("y");
    assert.ok(/File Name to Write \[DOS Format\]: w\.txt/.test(h.t.row(9)), h.t.row(9));
    h.type("\r");
    assert.strictEqual(h.disk["w.txt"], "Za\r\nb\r\n");
    assert.ok(/new\.txt/.test(h.t.row(0)), "the next file opens");
    h.type("fresh\x18y");
    assert.ok(/File Name to Write: new\.txt/.test(h.t.row(9)), h.t.row(9));
    h.type("\r");
    assert.strictEqual(h.disk["new.txt"], "fresh\n");
    assert.strictEqual(h.exited, 0);
});

test("nano write to another existing name asks", function () {
    var h = openNano(40, 12, {"a.txt": "x\n", "b.txt": "old\n"}, [{name: "a.txt"}]);
    h.type("\x0f\x15b.txt\r");
    assert.ok(/OVERWRITE/.test(h.t.row(9)), h.t.row(9));
    h.type("n");
    assert.strictEqual(h.disk["b.txt"], "old\n");
    h.type("\x0f\x15b.txt" + ESC + "a\r");     // M-A: append
    assert.strictEqual(h.disk["b.txt"], "old\nx\n");
});

test("nano long lines, line numbers, go to line", function () {
    var long = new Array(61).join("0123456789".substring(0, 1)) + "END";
    var h = openNano(30, 10, {"a.txt": "short\n" + long + "\n"}, [{name: "a.txt"}], {lineNumbers: true});
    assert.strictEqual(h.t.row(1), "1 short");
    assert.strictEqual(h.t.row(2).length, 30);
    assert.strictEqual(h.t.row(2).charAt(29), ">");
    h.type("\x1f2,63\r");                      // ^_ line 2 column 63
    assert.ok(/^2 </.test(h.t.row(2)), h.t.row(2));
    assert.ok(/END/.test(h.t.row(2)), h.t.row(2));
    h.type(ESC + "n");
    assert.strictEqual(h.t.row(1), "short");
    h.type("\x03");
    assert.ok(/line 2\/2/.test(h.t.row(7)), h.t.row(7));
});

test("nano view mode and errors", function () {
    var h = openNano(40, 12, {"a.txt": "x\n"}, [{name: "a.txt"}], {view: true});
    h.type("q");
    assert.ok(/invalid in view mode/.test(h.t.row(9)), h.t.row(9));
    assert.strictEqual(h.t.row(1), "x");
    h.type("\x18");
    assert.strictEqual(h.exited, 0);
    var e = openNano(40, 12, {}, [{name: "dir"}]);
    assert.ok(/Error reading dir/.test(e.t.row(9)), e.t.row(9));
});

test("nano help and resize", function () {
    var h = openNano(60, 14, {"a.txt": "x\n"}, [{name: "a.txt"}]);
    h.type("\x07");
    assert.ok(/Main nano help text/.test(h.t.row(1)), h.t.row(1));
    h.type("\x18");
    assert.strictEqual(h.t.row(1), "x");
    h.t.cols = 30;
    h.t.rows = 8;
    h.t.grid = h.t.altGrid = h.t.blank();
    h.app.resize();
    assert.strictEqual(h.t.row(1), "x");
    assert.ok(/\^G/.test(h.t.row(6)), h.t.screen());
});

// ── Pager ──────────────────────────────────────────────────────────────

function numbers(n) {
    var out = [];
    for (var i = 1; i <= n; i++) out.push("line " + i);
    return out.join("\n") + "\n";
}

function openPager(cols, rows, files, options, disk) {
    var h = nanoHost(cols, rows, disk || {});
    h.app = Pager.create(h.host, {files: files, options: options || {}});
    h.app.start();
    h.type = function (s) { typeInto(h.app, s); };
    return h;
}

test("less pages, searches and quits", function () {
    var h = openPager(40, 10, [{name: "n.txt"}], {}, {"n.txt": numbers(100)});
    assert.strictEqual(h.t.grid, h.t.altGrid);
    assert.strictEqual(h.t.row(0), "line 1");
    assert.strictEqual(h.t.row(8), "line 9");
    assert.ok(/n\.txt/.test(h.t.row(9)));
    h.type(" ");
    assert.strictEqual(h.t.row(0), "line 10");
    assert.strictEqual(h.t.row(9), ":");
    h.type("G");
    assert.strictEqual(h.t.row(8), "line 100");
    assert.strictEqual(h.t.row(9), "(END)");
    h.type("g/line 5\r");
    assert.strictEqual(h.t.row(0), "line 5");
    h.type("n");
    assert.strictEqual(h.t.row(0), "line 50");
    h.type("20g");
    assert.strictEqual(h.t.row(0), "line 20");
    h.type("-N");
    assert.strictEqual(h.t.row(0), "     20 line 20");
    h.type("q");
    assert.strictEqual(h.exited, 0);
    assert.strictEqual(h.t.grid, h.t.main);
});

test("less wraps and chops long lines", function () {
    var long = new Array(26).join("ab");       // 50 characters
    var h = openPager(20, 6, [{name: "(standard input)", content: long + "\nend\n"}], {});
    assert.deepStrictEqual([h.t.row(0), h.t.row(1), h.t.row(2), h.t.row(3)], [long.substring(0, 20), long.substring(20, 40), long.substring(40), "end"]);
    h.type("-S");
    assert.deepStrictEqual([h.t.row(0), h.t.row(1)], [long.substring(0, 20), "end"]);
    h.type(ESC + "[C");
    assert.strictEqual(h.t.row(0), long.substring(10, 30));
});

test("less -R keeps colours, without it shows escapes", function () {
    var text = ESC + "[31mred" + ESC + "[0m plain\n";
    var h = openPager(30, 5, [{name: "-", content: text}], {raw: true});
    assert.strictEqual(h.t.row(0), "red plain");
    var g = openPager(30, 5, [{name: "-", content: text}], {});
    assert.strictEqual(g.t.row(0), "^[[31mred^[[0m plain");
});

test("less -F prints a short text straight away", function () {
    var h = openPager(40, 10, [{name: "-", content: "a\nb\n"}], {quitIfOneScreen: true});
    assert.strictEqual(h.exited, 0);
    assert.strictEqual(h.t.screen(), "a\nb");
    assert.strictEqual(h.t.grid, h.t.main);
});

test("more prints page by page", function () {
    var h = openPager(40, 6, [{name: "n.txt"}], {more: true, quitAtEnd: true, quitIfOneScreen: true}, {"n.txt": numbers(12)});
    assert.strictEqual(h.t.grid, h.t.main);
    assert.strictEqual(h.t.row(4), "line 5");
    assert.ok(/--More--\(42%\)/.test(h.t.row(5)), h.t.row(5));
    h.type("\r");
    assert.ok(/line 6/.test(h.t.screen()));
    h.type(" ");
    assert.ok(/line 11/.test(h.t.screen()));
    assert.strictEqual(h.exited, null);
    h.type(" ");
    assert.strictEqual(h.exited, 0);
    assert.ok(/line 12$/.test(h.t.screen()), h.t.screen());
});

test("pager help and file switching", function () {
    var h = openPager(60, 8, [{name: "a"}, {name: "b"}], {}, {a: "A\n", b: "B\n"});
    assert.strictEqual(h.t.row(0), "A");
    h.type(":n");
    assert.strictEqual(h.t.row(0), "B");
    h.type(":p");
    assert.strictEqual(h.t.row(0), "A");
    h.type("h");
    assert.ok(/SUMMARY OF PAGER COMMANDS/.test(h.t.row(0)));
    h.type("q");
    assert.strictEqual(h.t.row(0), "A");
    assert.strictEqual(h.exited, null);
});

// ── top ────────────────────────────────────────────────────────────────

function topHost(cols, rows, readings) {
    var t = new FakeTerm(cols, rows), h = {t: t, asked: [], exited: null, timers: [], cancelled: 0};
    h.host = {
        write: function (s) { t.write(s); },
        cols: function () { return t.cols; },
        rows: function () { return t.rows; },
        request: function (op, args, cb) {
            h.asked.push({op: op, commands: args.commands});
            var next = readings.length > 1 ? readings.shift() : readings[0];
            cb(next);
        },
        later: function (fn, ms) {
            var timer = {fn: fn, ms: ms, live: true};
            h.timers.push(timer);
            return function () { timer.live = false; h.cancelled++; };
        },
        exit: function (st) { h.exited = st; }
    };
    h.tick = function () {
        var live = h.timers.filter(function (x) { return x.live; });
        assert.strictEqual(live.length, 1, "one refresh is waiting");
        live[0].live = false;
        live[0].fn();
    };
    return h;
}

function proc(pid, user, cpu, rss, state, name, command) {
    return {pid: pid, user: user, cpu: cpu, mem: rss / 1000, rss: rss * 1024, time: pid, state: state, name: name, command: command};
}

var TOP_READING = {ok: true, admin: true, header: ["top - 10:00:00 up 1 day,  2:03", "Tasks:   3 total", "%Cpu(s): ...", "MiB Mem : ..."],
    procs: [proc(1, "root", 0, 300, "S", "init", "init splash"), proc(42, "WORKGROUP\\toby", 12.5, 100, "R", "arozos", "./arozos -port 8080"),
        proc(7, "root", 0.5, 200, "S", "sshd", "sshd -D")]};

function openTop(cols, rows, readings, options) {
    var h = topHost(cols, rows, readings);
    h.app = Top.create(h.host, {options: options || {}});
    h.app.start();
    h.type = function (s) { typeInto(h.app, s); };
    return h;
}

test("top draws a reading and refreshes", function () {
    var h = openTop(60, 10, [TOP_READING]);
    assert.strictEqual(h.t.grid, h.t.altGrid);
    assert.strictEqual(h.t.row(0), "top - 10:00:00 up 1 day,  2:03");
    assert.strictEqual(h.t.row(5), "    PID USER      %CPU  %MEM      RES S     TIME+ COMMAND");
    assert.strictEqual(h.t.row(6), "     42 toby      12.5   0.1      100 R   0:42.00 arozos");
    assert.strictEqual(h.t.row(7), "      7 root       0.5   0.2      200 S   0:07.00 sshd");
    assert.deepStrictEqual(h.asked, [{op: "sample", commands: false}]);
    assert.strictEqual(h.timers[0].ms, 3000);
    h.tick();
    assert.strictEqual(h.asked.length, 2);
    h.type("q");
    assert.strictEqual(h.exited, 0);
    assert.strictEqual(h.t.grid, h.t.main);
    assert.strictEqual(h.timers.filter(function (x) { return x.live; }).length, 0, "the next refresh is cancelled");
});

test("top sorts, filters and scrolls", function () {
    var h = openTop(60, 8, [TOP_READING]);
    h.type("N");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "1");
    h.type("R");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "42");
    h.type("M");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "1", "most memory first");
    h.type("<");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "42", "%CPU is left of %MEM");
    // two process rows fit: scroll down one
    h.type(ESC + "[B");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "7");
    h.type("i");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "42", "idle ones hidden");
    assert.strictEqual(h.t.row(7).trim().split(/\s+/)[0], "7");
    h.type("i");
    h.type("u");
    assert.strictEqual(h.t.row(4), "Which user (blank for all)");
    h.type("toby\r");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "42");
    assert.strictEqual(h.t.row(7), "");
    h.type("uWORKGROUP\\toby\r");
    assert.strictEqual(h.t.row(6).trim().split(/\s+/)[0], "42", "the full name matches too");
    h.type("u\r");
    assert.strictEqual(h.t.row(7).trim().split(/\s+/)[0], "7");
});

test("top command lines, delay and help", function () {
    var h = openTop(40, 10, [TOP_READING]);
    assert.strictEqual(h.t.row(6), "     42 toby      12.5   0.1      100 R", "rows are cut to the width");
    h.type("c");
    assert.deepStrictEqual(h.asked[1], {op: "sample", commands: true});
    assert.strictEqual(h.cancelled, 1, "the waiting refresh made way");
    h.type("d0.1\r");
    assert.ok(/shortest delay/.test(h.t.row(4)), h.t.row(4));
    assert.strictEqual(h.timers[h.timers.length - 1].ms, 500);
    h.type("dx\r");
    assert.strictEqual(h.t.row(4), "Unacceptable floating point");
    h.type("k");
    assert.ok(/cannot be stopped/.test(h.t.row(4)));
    h.type("h");
    assert.strictEqual(h.t.row(0), "Help for top");
    h.type("x");
    assert.ok(/^top - /.test(h.t.row(0)));
    h.type("\x03");
    assert.strictEqual(h.exited, 0);
});

test("top for users who are not administrators, and -n", function () {
    var h = openTop(60, 10, [{ok: true, admin: false, header: ["top - 10:00:00 up 5 min", "%Cpu(s): ..."], procs: null,
        note: "The process list is for administrators."}], {iterations: 2, delay: 1});
    assert.strictEqual(h.t.row(3), "The process list is for administrators.");
    assert.strictEqual(h.timers[0].ms, 1000);
    assert.strictEqual(h.exited, null);
    h.tick();
    assert.strictEqual(h.exited, 0, "-n 2 leaves after the second reading");
});

test("top shows a failed reading and keeps going", function () {
    var h = openTop(60, 10, [{ok: false, error: "the sysinfo library is not available"}, TOP_READING]);
    assert.strictEqual(h.t.row(1), "the sysinfo library is not available");
    h.tick();
    assert.strictEqual(h.t.row(0), "top - 10:00:00 up 1 day,  2:03");
});

// ── The page ───────────────────────────────────────────────────────────

// Loads terminal.js as index.html does, opened with input (what the address
// carries).  sent holds what it sends, say() answers for the session.
function openPage(input) {
    var p = {sent: [], opened: [], closed: 0, sockets: [], banner: {style: {display: "none"}}};
    var element = {style: {}, className: "", textContent: ""};
    function PageTerm() {
        FakeTerm.call(this, 110, 40);
        p.t = this;
    }
    PageTerm.prototype = Object.create(FakeTerm.prototype);
    ["loadAddon", "open", "attachCustomKeyEventHandler", "onResize", "focus"].forEach(function (f) { PageTerm.prototype[f] = function () {}; });
    PageTerm.prototype.onData = function (fn) { p.type = fn; };
    PageTerm.prototype.reset = function () { this.grid = this.main = this.blank(); this.cx = this.cy = 0; };
    function Socket() { this.readyState = 1; p.sockets.push(this); }
    Socket.OPEN = 1;
    Socket.prototype.send = function (s) { p.sent.push(JSON.parse(s)); };
    Socket.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose(); };
    var box = {
        Terminal: PageTerm, FitAddon: {FitAddon: function () { this.fit = function () {}; }}, WebSocket: Socket,
        TermKeys: K, LineEditor: LineEditor, TermWidth: W, navigator: {}, location: {protocol: "http:", host: "h"},
        document: {getElementById: function (id) { return id === "pendingBanner" ? p.banner : element; }, addEventListener: function () {}},
        addEventListener: function () {}, setInterval: function () {}, clearTimeout: function () {},
        setTimeout: function (fn, ms) { if (ms === 150) fn(); },
        ao_module_loadInputFiles: function () { return input === undefined ? null : input; },
        ao_module_agirun: function (script, data, done) { done("1 + 1"); },
        ao_module_close: function () { p.closed++; },
        ao_module_openFile: function (file, done) { p.opened.push(file); done({app: "X", error: p.openError || ""}); }
    };
    box.window = box;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "js", "terminal.js"), "utf8"), box);
    p.page = box.TerminalPage;
    p.say = function () {
        for (var i = 0; i < arguments.length; i++) p.sockets[p.sockets.length - 1].onmessage({data: JSON.stringify(arguments[i])});
    };
    // code lines sent since the last call
    p.ran = function () {
        var out = p.sent.filter(function (m) { return m.type === "exec"; }).map(function (m) { return m.code; });
        p.sent = [];
        return out;
    };
    // the session's answers
    p.enterShell = function () { p.say({type: "shellmode", active: true, prompt: "~$ "}, {type: "result", output: "", error: false, logs: []}); };
    p.leaveShell = function () { p.say({type: "shellmode", active: false}, {type: "result", chunks: [], status: 0, logs: [], shellPrompt: ""}); };
    p.prompt = function () { var rows = p.t.screen().split("\n"); return rows[rows.length - 1]; };
    p.page.init();
    p.say({type: "ready", user: "alice", build: "test"});
    return p;
}

test("the page starts in the shell, and exit twice closes the window", function () {
    var p = openPage();
    assert.deepStrictEqual(p.ran(), ["bash()"]);
    p.type("ls");       // typed before the shell is there
    p.enterShell();
    assert.strictEqual(p.prompt(), "~$ ls");
    p.type("\r");
    assert.deepStrictEqual(p.ran(), ["ls"]);
    p.say({type: "result", chunks: [], status: 0, logs: [], shellPrompt: "~$ "});
    p.type("exit\r");
    assert.deepStrictEqual(p.ran(), ["exit"]);
    assert.strictEqual(p.closed, 0);
    p.leaveShell();
    assert.strictEqual(p.prompt(), ">");
    p.type("1 + 1\r");
    assert.deepStrictEqual(p.ran(), ["1 + 1"]);
    p.say({type: "result", output: "2", error: false, logs: []});
    p.type("exit()\r");
    assert.strictEqual(p.closed, 1);
    assert.strictEqual(p.sockets[0].readyState, 3, "the session ends too");
});

test("only exit itself closes the window", function () {
    ["exit", "exit()", " exit( 0 ) ; "].forEach(function (s) {
        var p = openPage(); p.enterShell(); p.type("exit\r"); p.leaveShell(); p.type(s + "\r");
        assert.strictEqual(p.closed, 1, s);
    });
    ["exit2", "exits()", "if (x) exit()", "exit() + 1"].forEach(function (s) {
        var p = openPage(); p.enterShell(); p.type("exit\r"); p.leaveShell(); p.ran(); p.type(s + "\r");
        assert.strictEqual(p.closed, 0, s);
        assert.deepStrictEqual(p.ran(), [s]);
    });
});

test("the shell starts in the folder of the address", function () {
    var p = openPage({cwd: "user:/It's here/"});
    assert.deepStrictEqual(p.ran(), ["bash()"]);
    p.enterShell();
    assert.deepStrictEqual(p.ran(), ["cd 'user:/It'\\''s here/'"]);
    p.say({type: "result", chunks: [], status: 0, logs: [], shellPrompt: "~/It's here$ "});
    assert.strictEqual(p.prompt(), "~/It's here$");
    assert.deepStrictEqual(p.ran(), []);
    p.type("exit\r"); p.leaveShell(); p.type("bash()\r"); p.ran();
    p.enterShell();
    assert.deepStrictEqual(p.ran(), [], "bash() later goes back to where the shell was");
    p.page.reconnect();
    p.say({type: "ready", user: "alice"});
    p.enterShell();
    assert.deepStrictEqual(p.ran(), ["bash()", "cd 'user:/It'\\''s here/'"]);
});

test("scripts for the console open there, shell scripts in the shell", function () {
    var p = openPage([{filepath: "user:/a.agi", filename: "a.agi"}]);
    assert.deepStrictEqual(p.ran(), []);
    assert.strictEqual(p.prompt(), ">");
    p.type("\r");
    assert.deepStrictEqual(p.ran(), ["1 + 1"]);
    p = openPage([{filepath: "user:/b/a.sh", filename: "a.sh"}]);
    assert.deepStrictEqual(p.ran(), ["bash()"]);
    p.enterShell();
    assert.strictEqual(p.prompt(), "Run a.sh here? [y/N]");
    p.type("y\r");
    assert.deepStrictEqual(p.ran(), ["cd 'user:/b' && sh 'a.sh'"]);
});

test("examples and names of the docs panel go to the console", function () {
    var p = openPage(); p.enterShell(); p.ran();
    p.page.runCode("var a = 1;\na + 1", "var a = 1; ...");
    assert.deepStrictEqual(p.ran(), ["exit"]);
    p.leaveShell();
    assert.deepStrictEqual(p.ran(), ["var a = 1;\na + 1"]);
    p.say({type: "result", output: "2", error: false, logs: []});
    p.page.insertText("filelib.readFile(path)");
    assert.strictEqual(p.prompt(), "> filelib.readFile(path)");
    assert.deepStrictEqual(p.ran(), []);
});

test("without a shell the page stays in the console", function () {
    var p = openPage({cwd: "user:/Music/"}); p.ran();
    p.say({type: "result", output: "Error: no shell", error: true, logs: []});
    assert.ok(p.t.screen().indexOf("Error: no shell") > 0);
    assert.strictEqual(p.prompt(), ">");
    assert.deepStrictEqual(p.ran(), []);
});

test("open shows a file on the desktop and tells the session", function () {
    var p = openPage();
    assert.strictEqual(p.sent[0].open, true, "hello says that it can");
    p.enterShell();
    p.type("open 'a b.mp3'\r");
    p.sent = [];
    p.say({type: "open", id: 4, path: "user:/a b.mp3"});
    p.openError = "blocked";
    p.say({type: "open", id: 5, path: "user:/dir/"});
    assert.deepStrictEqual(p.opened, ["user:/a b.mp3", "user:/dir/"]);
    assert.deepStrictEqual(p.sent, [{type: "opened", id: 4, error: ""}, {type: "opened", id: 5, error: "blocked"}]);
});

// ── opening files (ao_module.js) ───────────────────────────────────────

// ao_module_openFile on the desktop (or not), where the server answers with
// info about the default app
function openWith(file, info, options) {
    var o = options || {}, r = {fw: [], tabs: []}, src = fs.readFileSync(path.join(__dirname, "..", "..", "script", "ao_module.js"), "utf8");
    function part(name) {
        var from = src.indexOf("function " + name + "(");
        return src.substring(from, src.indexOf("\n}\n", from) + 3);
    }
    var box = {
        ao_module_virtualDesktop: !o.tab, ao_root: "../",
        parent: {newFloatWindow: function (w) { r.fw.push(w); }},
        open: function (url) { r.tabs.push(url); return o.blocked ? null : {}; },
        $: {ajax: function (q) { r.asked = q.url + " " + q.data.ext; if (info) q.success(info); else q.error(); }}
    };
    box.window = box;
    vm.runInNewContext(part("ao_module_openPath") + part("ao_module_openFile"), box);
    box.ao_module_openFile(file, function (result) { r.result = JSON.parse(JSON.stringify(result)); });
    r.url = r.fw.length ? r.fw[0].url : r.tabs[0];
    if (r.url) r.files = decodeURIComponent(r.url.replace(/^[^#]*#/, ""));
    return r;
}

test("a file opens in its default app", function () {
    var info = {Name: "Music", StartDir: "M/index.html", IconPath: "M/i.png", SupportFW: true, LaunchFWDir: "M/fw.html", InitFWSize: [1, 2],
        SupportEmb: true, LaunchEmb: "M/embedded.html", InitEmbSize: null};
    var name = "50% #1 it's.MP3", file = JSON.stringify([{filepath: "user:/a/" + name, filename: name}]);
    var r = openWith("user:/a/" + name, info);
    assert.strictEqual(r.asked, "../system/modules/getDefault .MP3");
    assert.strictEqual(r.fw[0].url.indexOf("M/embedded.html#"), 0);
    assert.strictEqual(r.files, file);
    assert.deepStrictEqual([r.fw[0].width, r.fw[0].height, r.fw[0].appicon, r.fw[0].title], [1, 2, "M/i.png", "Music"]);
    assert.deepStrictEqual(r.result, {app: "Music", error: ""});
    r = openWith("user:/a/" + name, {Name: "Old", StartDir: "O/index.html", IconPath: "", SupportFW: false, SupportEmb: false}, {tab: true});
    assert.strictEqual(r.tabs[0].indexOf("../O/index.html#"), 0);
    assert.strictEqual(r.files, file);
    assert.deepStrictEqual(r.result, {app: "Old", error: ""});
});

test("a file of a type without an app opens the chooser", function () {
    var r = openWith("user:/a.xyz", {error: "none"});
    assert.strictEqual(r.fw[0].url.indexOf("SystemAO/file_system/defaultOpener.html#"), 0);
    assert.strictEqual(r.files, JSON.stringify({filepath: "user:/a.xyz", filename: "a.xyz"}));
    assert.deepStrictEqual(r.result, {app: "", error: ""});
});

test("a folder opens in the File Manager", function () {
    var r = openWith("user:/My Music/", null);
    assert.strictEqual(r.files, "user:/My Music");
    assert.strictEqual(r.asked, undefined);
    assert.deepStrictEqual(r.result, {app: "File Manager", error: ""});
});

test("a window that did not open is reported", function () {
    assert.strictEqual(openWith("user:/a.mp3", {Name: "M", StartDir: "M/"}, {tab: true, blocked: true}).result.error, "blocked");
    assert.strictEqual(openWith("user:/dir/", null, {tab: true, blocked: true}).result.error, "blocked");
    assert.strictEqual(openWith("user:/dir/", null, {tab: true}).result.error, "");
    assert.strictEqual(openWith("user:/a.mp3", null).result.error, "failed");
});

// ── run ────────────────────────────────────────────────────────────────

var failed = 0;
tests.forEach(function (t) {
    try {
        t.fn();
        console.log("ok    " + t.name);
    } catch (e) {
        failed++;
        console.log("FAIL  " + t.name + "\n      " + String(e && e.stack || e).split("\n").slice(0, 4).join("\n      "));
    }
});
console.log(failed ? failed + " of " + tests.length + " failed" : "all " + tests.length + " passed");
process.exit(failed ? 1 : 0);
