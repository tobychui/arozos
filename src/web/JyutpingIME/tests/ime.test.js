//node "web/JyutpingIME/tests/ime.test.js", from src/

var assert = require("assert");
var path = require("path");
var h = require("../../script/ime/tests/harness.js");
var ime = require("../js/ime.js");
var test = h.test, type = h.type;

ime.load(h.diskHost(path.join(__dirname, ".."))).then(function (engine) {
    function session(options) {
        return ime.createSession(engine, options, new h.IME.Learned());
    }
    function texts(s, n) {
        return s.list.items.slice(0, n).map(function (c) { return c.text; }).join(" ");
    }

    //Results of the Go port of the engine (Yueping IME), which gives the same
    //as the original one on its 607 test inputs
    test("engine gives the reference results", function () {
        require("./reference.json").forEach(function (ref) {
            var c = engine.convert(ref.input, { context: ref.context });
            assert.strictEqual(c.names.map(function (n) { return n.text; }).join(" "), ref.names, ref.input + " names");
            assert.strictEqual(c.sentence ? c.sentence.text : "", ref.sentence, ref.input + " sentence");
            assert.strictEqual(c.candidates.slice(0, 9).map(function (x) {
                return x.text + "/" + x.reading + "/" + x.consumed + (x.fuzzy ? "~" : "");
            }).join(" | "), ref.candidates, ref.input);
        });
    });
    test("space picks the first candidate", function () {
        var s = session();
        assert.strictEqual(type(s, "neihou "), "你好");
        assert.strictEqual(s.composing(), false);
    });
    test("a pick leaves the rest of the letters", function () {
        var s = session();
        type(s, "neihou");
        var at = s.list.items.findIndex(function (c) { return c.text === "你"; });
        assert.ok(at > 0 && at < 9);
        assert.strictEqual(type(s, String(at + 1)), "你");
        assert.strictEqual(s.comp, "hou");
        assert.strictEqual(type(s, " "), "好");
    });
    test("pages, arrows and the grid", function () {
        var s = session();
        type(s, "syuyapfaat=");
        assert.strictEqual(s.view().page, 2);
        type(s, "<left>");
        assert.deepStrictEqual([s.view().page, s.view().highlight], [1, 8]);
        type(s, "<pageup><down>");
        var v = s.view(), all = s.list.items;
        assert.deepStrictEqual([v.expanded, v.offset, v.items.length, v.highlight, v.page], [true, 0, 72, 9 + 0, 2]);
        assert.strictEqual(type(s, "3"), all[11].text, "a digit picks in the row of the highlight");
        assert.ok(!s.view() || !s.view().expanded);
        s.reset();
        type(s, "syuyapfaat<right><right><right><right><right><right><right><right>");
        assert.deepStrictEqual([s.view().expanded, s.view().highlight], [false, 8]);
        type(s, "<right>");
        assert.deepStrictEqual([s.view().expanded, s.list.active], [true, 9]);
        type(s, "<left><up>");
        assert.deepStrictEqual([s.view().expanded, s.view().page, s.view().highlight], [false, 1, 8]);
        type(s, "<tab>");
        assert.deepStrictEqual([s.view().expanded, s.view().page], [false, 2]);
    });
    test("escape, backspace and shift+enter", function () {
        var s = session();
        assert.strictEqual(type(s, "nei<esc>"), "");
        assert.strictEqual(s.composing(), false);
        type(s, "ng<backspace><backspace>");
        assert.strictEqual(s.composing(), false);
        assert.strictEqual(type(s, "neihou<shift+enter>"), "neihou");
    });
    test("punctuation converts everything and is full width", function () {
        var s = session();
        assert.strictEqual(type(s, "ngohaihoenggongjan,"), "我係香港人，");
        assert.strictEqual(type(s, "?"), "？");
        assert.strictEqual(type(s, "3.14"), "3.14");
        assert.strictEqual(type(session({ fullWidth: false }), "neihou,"), "你好,");
    });
    test("English words and shortcuts pass", function () {
        var s = session();
        assert.strictEqual(type(s, "Hello neihou "), "Hello 你好");
        type(s, "nei");
        assert.deepStrictEqual(s.key(h.keys("<ctrl+v>")[0]), {});
        assert.strictEqual(s.comp, "nei");
        assert.deepStrictEqual(s.key(h.keys("<end>")[0]), { eat: true, commit: "nei", replay: true });
    });
    test("tone digits", function () {
        var s = session({ toneDigits: true });
        assert.strictEqual(type(s, "nei5hou2 "), "你好");
        assert.strictEqual(type(s, "si1"), "");
        assert.notStrictEqual(type(s, "1"), "");
    });
    test("English mode", function () {
        var s = session();
        type(s, "nei");
        assert.strictEqual(s.toggleDirect(), "nei");
        assert.strictEqual(type(s, "abc"), "abc");
        s.toggleDirect();
        assert.strictEqual(type(s, "neihou "), "你好");
    });
    test("picked words come first", function () {
        var s = session();
        for (var i = 0; i < 10; i++) {
            type(s, "lei");
            var at = s.list.items.findIndex(function (c) { return c.text === "嚟"; });
            s.pick(at);
            s.reset();
        }
        assert.ok(s.learned.dirty);
        type(s, "lei");
        assert.strictEqual(texts(s, 1), "嚟");
    });
    test("nothing to convert", function () {
        ["", "123", "'", "，"].forEach(function (input) {
            assert.deepStrictEqual(engine.convert(input), { names: [], sentence: null, candidates: [] }, input);
        });
    });
    h.done();
}).catch(function (e) {
    console.error(e);
    process.exitCode = 1;
});
