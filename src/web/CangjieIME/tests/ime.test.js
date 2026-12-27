//node "web/CangjieIME/tests/ime.test.js", from src/

var assert = require("assert");
var fs = require("fs");
var path = require("path");
var h = require("../../script/ime/tests/harness.js");
var methods = require("../js/ime.js");
var api = require("../js/engine.js");
var test = h.test, type = h.type, preedit = h.preedit;
var folder = path.join(__dirname, "..");

methods.cangjie.load(h.diskHost(folder)).then(function (dict) {
    function cangjie(options, learned) {
        return methods.cangjie.createSession(dict, options, learned || new h.IME.Learned());
    }
    function quick(options, learned) {
        return methods.quick.createSession(dict, options, learned || new h.IME.Learned());
    }
    function shown(session) {
        var view = session.view();
        return view ? view.items.map(function (item) { return item.text; }).join("") : "";
    }
    function first(code, version) {
        return (dict.cangjie(code, version)[0] || {}).text;
    }

    test("both input methods load the dictionary once", function () {
        assert.strictEqual(methods.quick.load({}), methods.cangjie.load({}));
    });

    test("codes read as roots", function () {
        assert.strictEqual(api.ROOTS.length, 26);
        assert.strictEqual(api.rootsOf("hqi"), "竹手戈");
        assert.strictEqual(api.rootsOf("o*r"), "人*口");
    });

    //Codes every book has
    ("我hqi 你onf 的hapi 是amyo 香hda 港etcu 倉oiar 頡grmbc 速ydl 成ihs 輸jjomn 入oh 法egi 臺grbg 台ir 裡lwg 為iknf " +
        "說yrcru 身hxh 骨bbb 佢oss 咗rkm 喺rohf 𨋢jjyt 𠝹wlln").split(" ").forEach(function (check) {
        var char = Array.from(check)[0], code = check.slice(char.length);
        test(char + " is " + code, function () {
            assert.strictEqual(first(code, "3"), char);
            assert.strictEqual(first(code, "5"), char);
            assert.strictEqual(type(cangjie(), code + " "), char);
        });
    });

    test("the generations differ", function () {
        assert.ok(dict.cangjie("hi", "3").some(function (i) { return i.text === "鬼"; }));
        assert.ok(!dict.cangjie("hi", "5").some(function (i) { return i.text === "鬼"; }));
        assert.strictEqual(first("hui", "5"), "鬼");
        assert.strictEqual(type(cangjie({ version: "3" }), "mwyl "), "面");
        assert.strictEqual(type(cangjie({ version: "5" }), "mwsl "), "面");
        assert.strictEqual(type(cangjie({ version: "nonsense" }), "mwyl "), "面");
    });

    test("codes only Windows has are there too", function () {
        [["qhxm", "捏"], ["qfbq", "撐"], ["hgi", "丟"], ["hkr", "吞"], ["yhhhh", "彥"], ["yhhqm", "產"]].forEach(function (c) {
            assert.strictEqual(first(c[0], "3"), c[1], c[0]);
        });
        assert.strictEqual(first("ykmhm", "3"), "產");
    });

    test("candidates while typing, one picked by its number", function () {
        var s = cangjie();
        assert.strictEqual(type(s, "a"), "");
        assert.strictEqual(preedit(s), "日");
        assert.strictEqual(shown(s), "日曰");
        assert.ok(s.view().numbered && !s.view().inline);
        assert.strictEqual(type(s, "2"), "曰");
        assert.strictEqual(s.view(), null);
        assert.ok(!s.composing());
    });

    test("Cangjie: a wrong code stays, and there is no sixth letter", function () {
        var s = cangjie();
        assert.strictEqual(type(s, "qqqqq "), "");
        assert.strictEqual(preedit(s), "手手手手手");
        assert.strictEqual(type(s, "a1,"), "");
        assert.strictEqual(preedit(s), "手手手手手");
        assert.strictEqual(type(s, "<backspace><backspace>"), "");
        assert.strictEqual(preedit(s), "手手手");
        type(s, "<esc>");
        assert.ok(!s.composing());
    });

    test("Cangjie: a wildcard shows the whole codes", function () {
        var s = cangjie();
        type(s, "h*i");
        assert.strictEqual(preedit(s), "竹*戈");
        var items = s.view().items;
        assert.strictEqual(items[0].text, "的");
        assert.strictEqual(items[0].note, "竹日心戈");
        assert.strictEqual(type(s, "*"), "");
        assert.strictEqual(preedit(s), "竹*戈");
        assert.strictEqual(type(s, " "), "的");
        assert.strictEqual(type(s, "*"), "*");
        assert.ok(dict.cangjie("h*", "3").length > 100);
        assert.deepStrictEqual(dict.cangjie("*", "3"), []);
    });

    test("Quick: the first and the last letter", function () {
        assert.strictEqual(type(quick(), "hi "), "的");
        assert.strictEqual(type(quick(), "a "), "日");
        var list = dict.quick("hi", "3").map(function (i) { return i.text; });
        ["我", "的", "鬼"].forEach(function (c) { assert.ok(list.indexOf(c) >= 0, c); });
        assert.strictEqual(new Set(list).size, list.length);
        assert.ok(list.indexOf("我") < list.indexOf("么"));
    });

    test("Quick: characters written in Hong Kong are not at the end", function () {
        [["rm", "咗"], ["os", "佢"], ["rf", "喺"], ["rd", "哋"], ["rn", "嘢"], ["rq", "咩"], ["rr", "嗰"], ["ru", "嘅"], ["ri", "啲"]].forEach(function (c) {
            var at = dict.quick(c[0], "3").findIndex(function (i) { return i.text === c[1]; });
            assert.ok(at >= 0 && at < 9, c[1] + " is at " + at);
        });
    });

    test("Quick: the third letter picks and goes on", function () {
        var s = quick();
        assert.strictEqual(type(s, "hio"), "的");
        assert.strictEqual(preedit(s), "人");
        assert.strictEqual(type(s, "f1"), dict.quick("of", "3")[0].text);
        //Nothing to pick: the letter is no part of anything
        type(s, "zz");
        assert.strictEqual(shown(s), "");
        assert.strictEqual(type(s, "a"), "");
        assert.strictEqual(preedit(s), "重重");
    });

    test("Quick: Space turns the page when asked to", function () {
        var s = quick({ spacePages: true });
        type(s, "hi");
        var pages = s.view().pages, one = shown(s);
        assert.ok(pages > 2);
        assert.strictEqual(type(s, " "), "");
        assert.strictEqual(s.view().page, 2);
        assert.notStrictEqual(shown(s), one);
        for (var i = 1; i < pages; i++) {
            assert.strictEqual(type(s, " "), "");
        }
        assert.strictEqual(s.view().page, 1);
        assert.strictEqual(shown(s), one);
        assert.strictEqual(type(s, "1"), "的");
        //One page is no page to turn
        assert.strictEqual(type(s, "a "), "日");
    });

    test("picked characters move up step by step, unless turned off", function () {
        var learned = new h.IME.Learned(), s = quick({}, learned);
        var before = dict.quick("hi", "3")[8].text;
        function place() { return s.list.items.findIndex(function (i) { return i.text === before; }); }
        type(s, "hi9hi");
        assert.strictEqual(learned.get(before), 1);
        assert.ok(place() > 0 && place() < 8, "at " + place());
        for (var i = 0; i < 12; i++) {
            type(s, String(place() + 1) + "hi");
        }
        assert.strictEqual(place(), 0);
        s.setOptions({ learn: false });
        assert.strictEqual(place(), 8);
        //Cangjie is typed blind: nothing moves until the user wants it
        var c = cangjie({}, new h.IME.Learned());
        type(c, "a2a2a2a");
        assert.strictEqual(shown(c), "日曰");
        assert.ok(!c.learned.dirty);
        c.setOptions({ learn: true });
        type(c, "2a2a");
        assert.strictEqual(shown(c), "曰日");
    });

    test("punctuation picks the character and becomes full width", function () {
        assert.strictEqual(type(cangjie(), "onf,"), "你，");
        assert.strictEqual(type(cangjie({ fullWidth: false }), "onf,"), "你,");
        assert.strictEqual(type(cangjie(), "onf/"), "你/");
        assert.strictEqual(type(cangjie(), ".?"), "。？");
        assert.strictEqual(type(cangjie({ fullWidth: false }), ".?"), ".?");
        assert.strictEqual(type(cangjie(), "3.14,12:30"), "3.14,12:30");
        //- and = turn pages
        var s = quick();
        type(s, "hi=");
        assert.strictEqual(s.view().page, 2);
        type(s, "-");
        assert.strictEqual(s.view().page, 1);
    });

    test("English words in between", function () {
        assert.strictEqual(type(cangjie(), "Hello onf "), "Hello 你");
        assert.strictEqual(type(cangjie(), "ok<shift+enter>"), "ok");
        assert.strictEqual(type(cangjie(), "qqqqq<enter>x onf "), "qqqqqx 你");
        var s = cangjie();
        type(s, "ok");
        assert.strictEqual(s.toggleDirect(), "ok");
        assert.ok(s.direct && !s.composing());
        assert.strictEqual(type(s, "onf, "), "onf, ");
        assert.strictEqual(s.toggleDirect(), "");
        assert.strictEqual(type(s, "onf "), "你");
    });

    test("half a code is dropped when the focus moves", function () {
        var s = cangjie();
        type(s, "on");
        assert.strictEqual(s.flush(), "");
        assert.ok(!s.composing());
        type(s, "on");
        var action = s.key(h.keys("<home>")[0]);
        assert.ok(action.eat && action.replay && !action.commit);
        assert.ok(!s.composing());
    });

    test("shortcuts and other keys pass while typing", function () {
        var s = cangjie();
        type(s, "on");
        ["<ctrl+c>", "<f5>", "<alt+a>"].forEach(function (key) {
            assert.deepStrictEqual(s.key(h.keys(key)[0]), {}, key);
        });
        assert.strictEqual(preedit(s), "人弓");
        assert.deepStrictEqual(cangjie().key(h.keys("<enter>")[0]), {});
    });

    test("the arrows and the grid", function () {
        var s = quick();
        type(s, "hi<down>");
        assert.ok(s.view().expanded);
        assert.strictEqual(s.view().highlight, 9);
        type(s, "<esc>");
        assert.ok(s.composing() && !s.view().expanded);
        assert.strictEqual(s.pick(1), dict.quick("hi", "3")[1].text);
        assert.strictEqual(s.pick(1), "");
    });

    test("every character of both tables can be typed", function () {
        ["3", "5"].forEach(function (version) {
            var count = 0;
            dict.table(version).codes.forEach(function (characters, code) {
                assert.ok(/^[a-z]{1,5}$/.test(code), code);
                assert.ok(characters.length > 0, code);
                count += Array.from(characters).length;
            });
            assert.ok(count > 30000, version + ": " + count);
        });
    });

    test("the pages and their texts", function () {
        var list = JSON.parse(fs.readFileSync(path.join(folder, "ime.json"), "utf8"));
        [["index.html", "cangjie"], ["quick.html", "quick"]].forEach(function (entry, i) {
            var html = fs.readFileSync(path.join(folder, entry[0]), "utf8");
            assert.strictEqual(list[i].id, entry[1]);
            assert.ok(html.indexOf('data-method="' + entry[1] + '"') > 0);
            var texts = JSON.parse(fs.readFileSync(path.join(folder, "locale", entry[1] + ".json"), "utf8")).keys;
            assert.deepStrictEqual(Object.keys(texts).sort(), ["en-us", "ja-jp", "ko-kr", "zh-cn", "zh-hk", "zh-tw"]);
            (html.match(/locale="([^"]+)"/g) || []).forEach(function (found) {
                var key = found.slice(8, -1);
                if (key.indexOf("locale/") === 0) {
                    return;
                }
                Object.keys(texts).forEach(function (language) {
                    assert.ok(texts[language].strings[key], entry[0] + ": " + key + " in " + language);
                });
            });
        });
    });

    h.done();
}).catch(function (e) {
    console.log(e);
    process.exitCode = 1;
});
