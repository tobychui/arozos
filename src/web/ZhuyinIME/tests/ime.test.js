//node "web/ZhuyinIME/tests/ime.test.js", from src/

var assert = require("assert");
var path = require("path");
var h = require("../../script/ime/tests/harness.js");
var ime = require("../js/ime.js");
var api = require("../js/engine.js");
var test = h.test, type = h.type, preedit = h.preedit;

ime.load(h.diskHost(path.join(__dirname, ".."))).then(function (dict) {
    function session(options, learned) {
        return ime.createSession(dict, options, learned || new h.IME.Learned());
    }
    //"ㄋㄧˇ-ㄏㄠˇ" -> the keys that type it
    function keysOf(reading, layout) {
        return reading.split("-").map(function (s) {
            var keys = Array.from(s).map(function (c) { return api.LAYOUTS[layout || "standard"][api.SYMBOLS.indexOf(c)]; }).join("");
            return keys + (/[ˊˇˋ˙]$/.test(s) ? "" : " ");
        }).join("");
    }

    test("layouts have a key of their own for every symbol", function () {
        Object.keys(api.LAYOUTS).forEach(function (name) {
            var keys = api.LAYOUTS[name];
            assert.strictEqual(keys.length, api.SYMBOLS.length, name);
            assert.strictEqual(new Set(keys).size, keys.length, name);
        });
        assert.deepStrictEqual(api.symbolOf("standard", "s"), { symbol: "ㄋ", place: 0 });
        assert.deepStrictEqual(api.symbolOf("standard", "u"), { symbol: "ㄧ", place: 1 });
        assert.deepStrictEqual(api.symbolOf("standard", "-"), { symbol: "ㄦ", place: 2 });
        assert.deepStrictEqual(api.symbolOf("standard", "7"), { symbol: "˙", place: 3 });
        assert.strictEqual(api.symbolOf("standard", "["), null);
        assert.strictEqual(api.symbolOf("standard", ""), null);
    });

    //The assertions of McBopomofo's Postprocess.txt about its data
    [
        ["ㄓㄜˋ-ㄉㄟˇ-ㄕˋ-ㄕˋ-ㄘㄞˊ-ㄓ-ㄉㄠˋ", "這-得-試試-才-知道"], ["ㄧˋ-ㄎㄜ-ㄊㄤˊ-ㄍㄨㄛˇ", "一顆-糖果"],
        ["ㄧ-ㄎㄜ-ㄉㄚˋ-ㄒㄩㄝˊ", "醫科-大學"], ["ㄉㄨˊ-ㄧ-ㄎㄜ", "讀-醫科"], ["ㄧ-ㄎㄜ-ㄕㄥ", "醫科-生"],
        ["ㄧ-ㄎㄜ-ㄇㄨˋ", "一-科目"], ["ㄉㄧˋ-ㄧ-ㄎㄜ", "第一-科"], ["ㄓㄜˋ-ㄧ-ㄎㄜ", "這一-科"], ["ㄔ-ㄧ-ㄎㄜ", "吃-醫科"],
        ["ㄧ-ㄎㄜ-ㄘㄞˋ", "醫科-菜"], ["ㄔ-ㄧˋ-ㄎㄜ", "吃-一顆"], ["ㄧˋ-ㄎㄜ-ㄘㄞˋ", "一顆-菜"],
        ["ㄑㄧㄥ-ㄕㄢ-ㄧ-ㄐㄧㄡˋ-ㄗㄞˋ", "青山-依舊在"], ["ㄓㄨㄥ-ㄧ-ㄓㄨㄥ", "中一中"], ["ㄊㄞˊ-ㄓㄨㄥ-ㄧ-ㄓㄨㄥ", "台中一中"],
        ["ㄕˋ-ㄩㄥˋ-ㄏㄡˋ-ㄗㄞˋ-ㄇㄞˇ", "試用-後-在-買"], ["ㄗˋ-ㄏㄨㄟˋ-ㄓㄥˇ-ㄌㄧˇ", "字彙-整理"],
        ["ㄗㄥ-ㄑㄧㄤˊ-ㄧㄥ-ㄨㄣˊ-ㄗˋ-ㄏㄨㄟˋ", "增強-英文字-會"], ["ㄧㄡˇ-ㄕˋ-ㄓㄠˇ-ㄨㄛˇ", "有事-找-我"],
        ["ㄒㄧㄢˋ-ㄕㄤˋ-ㄕˋ-ㄐㄧˊ-ㄍㄡˋ-ㄨˋ", "線上-市集-購物"]
    ].forEach(function (check) {
        test("converts " + check[1], function () {
            var units = check[0].split("-").map(function (s) { return { syllable: dict.syllables.get(s) }; });
            assert.strictEqual(api.convert(dict, units).map(function (w) { return w.text; }).join("-"), check[1]);
        });
    });

    test("a sentence, shown while typing and committed with Enter", function () {
        var s = session();
        assert.strictEqual(type(s, "su3cl3"), "");
        assert.strictEqual(preedit(s), "你好");
        assert.strictEqual(s.view().caret, 2);
        assert.strictEqual(s.view().items.length, 0);
        type(s, "ji3");
        assert.strictEqual(type(s, "<enter>"), "你好我");
        assert.strictEqual(s.view(), null);
        assert.deepStrictEqual(s.key(h.keys("<enter>")[0]), {});
    });
    test("every layout types the same", function () {
        ["standard", "eten", "ibm"].forEach(function (layout) {
            var s = session({ layout: layout });
            type(s, keysOf("ㄐㄧㄣ-ㄊㄧㄢ-ㄊㄧㄢ-ㄑㄧˋ-ㄏㄣˇ-ㄏㄠˇ", layout));
            assert.strictEqual(preedit(s), "今天天氣很好", layout);
        });
    });
    test("symbols go to their place in any order, and are replaced", function () {
        var s = session();
        type(s, "us");
        assert.strictEqual(preedit(s), "ㄋㄧ");
        type(s, "x");
        assert.strictEqual(preedit(s), "ㄌㄧ");
        type(s, "<backspace>");
        assert.strictEqual(preedit(s), "ㄌ");
        type(s, "<esc>");
        assert.strictEqual(s.view(), null);
    });
    test("no such syllable waits to be corrected", function () {
        var s = session();
        type(s, "sj/3");
        assert.strictEqual(preedit(s), "ㄋㄨㄥˇ");
        type(s, "x3");
        assert.strictEqual(preedit(s), "壟");
    });
    test("Enter keeps symbols without a tone", function () {
        assert.strictEqual(type(session(), "c<enter>"), "ㄏ");
        assert.strictEqual(type(session(), "su3c<enter>"), "你ㄏ");
    });
    test("choosing another word", function () {
        var s = session();
        type(s, keysOf("ㄕˋ-ㄕˊ"));
        var first = preedit(s);
        type(s, "<down>");
        var view = s.view();
        assert.ok(view.vertical && view.numbered && view.items.length === 9);
        assert.strictEqual(view.items[view.highlight].text, first);
        assert.ok(view.preedit.every(function (p) { return p.kind === "active"; }));
        var at = view.items.findIndex(function (c) { return c.text !== first && c.text.length === 2; });
        var other = view.items[at].text;
        type(s, String(at + 1));
        assert.strictEqual(preedit(s), other);
        assert.strictEqual(s.view().items.length, 0);
        assert.strictEqual(type(s, "<enter>"), other);
        //Next time it comes first
        type(s, keysOf("ㄕˋ-ㄕˊ"));
        assert.strictEqual(preedit(s), other);
    });
    test("choosing at the cursor and a pick that stays while typing on", function () {
        var s = session();
        type(s, keysOf("ㄨㄛˇ-ㄕˋ-ㄒㄩㄝˊ-ㄕㄥ") + "<home><right><down>");
        var items = s.list.items;
        assert.ok(items.every(function (c) { return c.start === 1; }));
        var at = items.findIndex(function (c) { return c.text === "試"; });
        s.pick(at);
        assert.strictEqual(s.cursor, 2);
        type(s, "<end>" + keysOf("ㄇㄚ˙"));
        assert.ok(/^我試學生/.test(preedit(s)), preedit(s));
        //A single character is learned after the one in front of it only
        assert.strictEqual(s.learned.get("我試"), 1);
        assert.strictEqual(s.learned.get("試"), 0);
    });
    test("editing in the middle", function () {
        var s = session();
        type(s, "su3cl3<left>");
        assert.strictEqual(s.view().caret, 1);
        type(s, "a8");
        assert.strictEqual(preedit(s), "你ㄇㄚ好");
        assert.strictEqual(s.view().caret, 3);
        type(s, "<backspace><backspace><delete>");
        assert.strictEqual(preedit(s), "你");
        type(s, "<backspace>");
        assert.strictEqual(s.view(), null);
        assert.deepStrictEqual(s.key(h.keys("<backspace>")[0]), {});
    });
    test("punctuation", function () {
        assert.strictEqual(type(session(), "su3cl3<lt>"), "");
        assert.strictEqual(type(session(), "su3cl3<lt><enter>"), "你好，");
        assert.strictEqual(type(session(), "?![]"), "？！「」");
        assert.strictEqual(type(session({ fullWidth: false }), "?"), "?");
        var s = session();
        type(s, "`");
        assert.strictEqual(s.view().items[0].text, "，");
        assert.strictEqual(type(s, "3"), "。");
        assert.strictEqual(s.view(), null);
    });
    test("space opens the choices and turns their pages", function () {
        var s = session();
        type(s, keysOf("ㄕˋ") + " ");
        assert.strictEqual(s.view().page, 1);
        type(s, " ");
        assert.strictEqual(s.view().page, 2);
        type(s, "<left><down>");
        assert.deepStrictEqual([s.view().page, s.view().highlight], [1, 1]);
        type(s, "<esc>");
        assert.strictEqual(s.view().items.length, 0);
        assert.strictEqual(type(session(), " "), " ");
        s = session({ spacePicks: false });
        assert.strictEqual(type(s, "su3 <enter>"), "你 ");
    });
    test("English in between", function () {
        var s = session();
        assert.strictEqual(type(s, "A"), "A");
        assert.strictEqual(type(s, "su3OK<enter>"), "你OK");
        type(s, "su3");
        assert.strictEqual(s.toggleDirect(), "你");
        assert.strictEqual(type(s, "su3"), "su3");
    });
    test("shortcuts wait, other keys finish", function () {
        var s = session();
        type(s, "su3");
        assert.deepStrictEqual(s.key(h.keys("<ctrl+c>")[0]), {});
        assert.strictEqual(preedit(s), "你");
        assert.deepStrictEqual(s.key(h.keys("<f5>")[0]), { eat: true, commit: "你", replay: true });
    });
    test("a long sentence gives up its beginning", function () {
        var s = session(), out = "";
        for (var i = 0; i < 60; i++) {
            out += type(s, "su3cl3");
        }
        assert.ok(out.length > 0 && s.units.length <= 41);
        out += type(s, "<enter>");
        assert.strictEqual(out, "你好".repeat(60));
    });
    test("fast enough for every key", function () {
        var s = session(), text = keysOf("ㄐㄧㄣ-ㄊㄧㄢ-ㄊㄧㄢ-ㄑㄧˋ-ㄏㄣˇ-ㄏㄠˇ").repeat(6), start = Date.now();
        type(s, text);
        assert.ok((Date.now() - start) / text.length < 10, "took " + (Date.now() - start) + " ms");
    });
    h.done();
}).catch(function (e) {
    console.error(e);
    process.exitCode = 1;
});
