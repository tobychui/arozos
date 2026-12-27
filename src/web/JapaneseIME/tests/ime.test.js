//node "web/JapaneseIME/tests/ime.test.js", from src/

var assert = require("assert");
var path = require("path");
var h = require("../../script/ime/tests/harness.js");
var Kana = require("../js/kana.js");
var api = require("../js/engine.js");
var ime = require("../js/ime.js");
var test = h.test, type = h.type, preedit = h.preedit;

function kana(letters) {
    var pending = "", out = "";
    letters.split("").forEach(function (c) {
        var fed = Kana.feed(pending, c);
        out += fed.units.map(function (u) { return u.text; }).join("");
        pending = fed.pending;
    });
    return out + Kana.finish(pending).map(function (u) { return u.text; }).join("");
}

test("romaji", function () {
    var checks = {
        konnichiha: "こんにちは", konnnichiha: "こんにちは", kitte: "きって", matchi: "まっち", "kin'en": "きんえん", kinnen: "きんねん",
        shinbun: "しんぶん", sya: "しゃ", sha: "しゃ", cha: "ちゃ", jya: "じゃ", ja: "じゃ", thi: "てぃ", dhu: "でゅ", fa: "ふぁ",
        vaiorin: "ゔぁいおりん", xtu: "っ", ltsu: "っ", xyo: "ょ", la: "ぁ", wo: "を", nn: "ん", xn: "ん", twu: "とぅ", tsa: "つぁ",
        gyunyuu: "ぎゅにゅう", honnya: "ほんにゃ", hon: "ほん", kw: "kw", tc: "tc", q: "q"
    };
    Object.keys(checks).forEach(function (letters) { assert.strictEqual(kana(letters), checks[letters], letters); });
});
test("other ways to write", function () {
    assert.strictEqual(Kana.katakana("ゔぁいおりんー"), "ヴァイオリンー");
    assert.strictEqual(Kana.hiragana("カタカナー"), "かたかなー");
    assert.strictEqual(Kana.halfKatakana("がっこうぱん。"), "ｶﾞｯｺｳﾊﾟﾝ｡");
    assert.strictEqual(Kana.fullWidth("Ab 1~"), "Ａｂ　１～");
    assert.strictEqual(Kana.halfWidth("Ａｂ　１～"), "Ab 1~");
    var numbers = { "0": "〇", "7": "七", "10": "十", "15": "十五", "110": "百十", "1234": "千二百三十四", "10000": "一万", "12345678": "千二百三十四万五千六百七十八", "100000000": "一億", "007": "七", "10010": "一万十" };
    Object.keys(numbers).forEach(function (n) { assert.strictEqual(Kana.kanjiNumber(n), numbers[n], n); });
});

ime.load(h.diskHost(path.join(__dirname, ".."))).then(function (engine) {
    function session(options) {
        return ime.createSession(engine, options, new h.IME.Learned());
    }

    test("sentences", function () {
        var checks = {
            "kyouhaiitenkidesune.": "今日はいい天気ですね。", "watashihagakuseidesu.": "私は学生です。",
            "toukyoudaigakudebenkyoushiteimasu.": "東京大学で勉強しています。", "arigatougozaimasu": "ありがとうございます",
            "konnichiha,ogenkidesuka?": "こんにちは、お元気ですか？", "konopasokonhaugokimasen.": "このパソコンは動きません。",
            "fairuwohozonshitekudasai.": "ファイルを保存してください。", "eigawomiruyoriongakuwokikuhougasukida.": "映画を見るより音楽を聞くほうが好きだ。",
            "shinkansendekyoutoniikitai.": "新幹線で京都に行きたい。", "karehaisshoukenmeihashitta.": "彼は一生懸命走った。"
        };
        Object.keys(checks).forEach(function (keys) {
            assert.strictEqual(type(session(), keys + "<enter>"), checks[keys], keys);
        });
    });
    test("live conversion while typing", function () {
        var s = session();
        type(s, "k");
        assert.strictEqual(preedit(s), "k");
        type(s, "i");
        assert.strictEqual(preedit(s), "き", "one kana stays kana");
        type(s, "nounoyoru");
        assert.strictEqual(preedit(s), "昨日の夜");
        assert.strictEqual(s.view().caret, 4);
        type(s, "<esc>");
        assert.strictEqual(preedit(s), "きのうのよる");
        type(s, "<esc>");
        assert.strictEqual(s.view(), null);
    });
    test("without live conversion Space converts", function () {
        var s = session({ live: false });
        type(s, "kanji");
        assert.strictEqual(preedit(s), "かんじ");
        assert.strictEqual(type(s, "<enter>"), "かんじ");
        type(s, "kanji ");
        var first = preedit(s);
        assert.notStrictEqual(first, "かんじ");
        assert.strictEqual(s.view().items.length, 0);
        type(s, " ");
        assert.ok(s.view().items.length > 1 && s.view().numbered);
        type(s, " ");
        assert.notStrictEqual(preedit(s), first);
    });
    test("choosing and learning", function () {
        var s = session();
        type(s, "hashi");
        var first = preedit(s);
        type(s, " ");
        var view = s.view();
        assert.strictEqual(view.items[view.highlight].text, first);
        var at = view.items.findIndex(function (c) { return c.text === "端"; });
        assert.ok(at > 0, "端 is on the first page");
        assert.strictEqual(type(s, String(at + 1)), "端");
        type(s, "hashi");
        assert.strictEqual(preedit(s), "端");
        type(s, "ha");
        assert.strictEqual(preedit(s), "端は");
        assert.strictEqual(s.learned.get("はし|端"), 1);
    });
    test("plain forms", function () {
        var s = session();
        type(s, "arozu ");
        var texts = s.view().items.map(function (c) { return c.text; });
        assert.ok(texts.indexOf("アロズ") >= 0 && texts.indexOf("あろず") >= 0, texts.join(" "));
        s.reset();
        [["<f6>", "てすと"], ["<f7>", "テスト"], ["<f8>", "ﾃｽﾄ"], ["<f9>", "ｔｅｓｕｔｏ"], ["<f10>", "tesuto"], ["<ctrl+k>", "テスト"], ["<ctrl+j>", "てすと"]].forEach(function (c) {
            type(s, "tesuto" + c[0]);
            assert.strictEqual(preedit(s), c[1], c[0]);
            assert.strictEqual(type(s, "<enter>"), c[1], c[0]);
        });
    });
    test("clauses", function () {
        var s = session();
        type(s, "watashihagakuseidesu<left>");
        var view = s.view();
        assert.deepStrictEqual(view.preedit, [{ text: "私は", kind: "text" }, { text: "学生です", kind: "active" }]);
        type(s, "<left>");
        assert.strictEqual(s.active, 0);
        type(s, "<shift+left>");
        assert.strictEqual(s.view().preedit[0].text, "私");
        type(s, "<shift+right>");
        assert.strictEqual(s.view().preedit[0].text, "私は");
        type(s, "<right> ");
        assert.ok(s.view().items.length > 1);
        type(s, "<esc>");
        assert.strictEqual(s.view().items.length, 0);
        type(s, "<esc>");
        assert.strictEqual(preedit(s), "わたしはがくせいです");
        type(s, "<left><left><backspace>");
        assert.strictEqual(preedit(s), "わたしはがくせです");
    });
    test("resizing never loses anything", function () {
        var s = session();
        type(s, "kyouhaiitenkidesune<shift+right>");
        for (var i = 0; i < 40; i++) {
            type(s, ["<shift+left>", "<shift+right>", "<right>", "<shift+right>"][i % 4]);
            assert.strictEqual(s.clauses[0].from, 0);
            s.clauses.forEach(function (c, at) {
                assert.ok(c.to > c.from && (at === 0 || s.clauses[at - 1].to === c.from));
            });
            assert.strictEqual(s.clauses[s.clauses.length - 1].to, s.units.length);
        }
    });
    test("typing on after choosing finishes the sentence", function () {
        var s = session();
        type(s, "nihon ");
        var out = type(s, "g");
        assert.strictEqual(out, "日本");
        type(s, "a");
        assert.strictEqual(preedit(s), "が");
        s.reset();
        type(s, "nihon ");
        assert.strictEqual(type(s, "."), "日本。");
    });
    test("suggestions", function () {
        var s = session();
        type(s, "arigato");
        var view = s.view();
        assert.strictEqual(view.highlight, -1);
        assert.ok(view.suggestions && !view.numbered);
        assert.ok(view.items.some(function (c) { return c.text === "ありがとうございます"; }), JSON.stringify(view.items));
        type(s, "<tab>");
        view = s.view();
        assert.deepStrictEqual([view.highlight, view.numbered], [0, true]);
        var at = view.items.findIndex(function (c) { return c.text === "ありがとうございます"; });
        assert.strictEqual(type(s, String(at + 1)), "ありがとうございます");
        //A suggestion for the last clause keeps the ones before
        type(s, "kyouhatoukyo");
        view = s.view();
        assert.ok(view.items.length > 0 && /^東京/.test(view.items[0].text), JSON.stringify(view.items));
        assert.ok(/^今日は東京/.test(type(s, "<tab><enter>")));
        assert.strictEqual(session({ predictions: false }).view(), null);
        s = session({ predictions: false });
        type(s, "arigato");
        assert.strictEqual(s.view().items.length, 0);
    });
    test("letters and digits", function () {
        var s = session();
        assert.strictEqual(type(s, "3nin<enter>"), "3人");
        assert.strictEqual(type(s, "kyouha3jini<enter>").replace("今日は", ""), "3時に");
        assert.strictEqual(type(s, "12.5"), "12.5");
        s.reset();
        assert.strictEqual(type(s, "AtoB<enter>"), "AとB");
        s.reset();
        type(s, "Hello");
        assert.strictEqual(s.view().items[0].text, "Hello");
        assert.strictEqual(type(s, "<tab><enter>"), "Hello");
        s.reset();
        type(s, "a12kai <right> ");
        var texts = s.list.items.map(function (c) { return c.text; });
        ["12回", "１２回", "十二回"].forEach(function (text) { assert.ok(texts.indexOf(text) >= 0, texts.join(" ")); });
    });
    test("spaces and marks on their own", function () {
        assert.strictEqual(type(session(), " "), "\u3000");
        assert.strictEqual(type(session({ fullSpace: false }), " "), " ");
        assert.strictEqual(type(session(), ",.[]!?"), "、。「」！？");
        assert.strictEqual(type(session({ fullWidth: false }), ",."), ",.");
        var s = session();
        type(s, "a, ");
        type(s, "<right> ");
        assert.ok(s.list.items.some(function (c) { return c.text === "，"; }));
    });
    test("backspace takes a kana, or a letter that is not one yet", function () {
        var s = session({ live: false });
        type(s, "kyok<backspace>");
        assert.strictEqual(preedit(s), "きょ");
        type(s, "<backspace>");
        assert.strictEqual(preedit(s), "き");
        type(s, "<f10>");
        assert.strictEqual(preedit(s), "ki");
        type(s, "<backspace><backspace>");
        assert.strictEqual(s.view(), null);
        assert.deepStrictEqual(s.key(h.keys("<backspace>")[0]), {});
    });
    test("English mode and the keys of a Japanese keyboard", function () {
        var s = session(), lang = function (code) { return h.IME.normalizeKey({ key: "", code: code }); };
        type(s, "nihon");
        assert.deepStrictEqual(s.key(lang("Lang2")), { eat: true, commit: "日本", mode: true });
        assert.strictEqual(type(s, "nihon"), "nihon");
        assert.deepStrictEqual(s.key(lang("Lang2")), { eat: true, commit: "", mode: false });
        assert.strictEqual(s.key(lang("Lang1")).mode, true);
        type(s, "ni");
        assert.strictEqual(preedit(s), "に");
    });
    test("typing kana directly", function () {
        var kana = { input: "kana", live: false, predictions: false };
        function typed(keys, options) {
            var s = session(options || kana);
            type(s, keys);
            return preedit(s);
        }
        //The words of the kana printed on the keys
        assert.strictEqual(typed("1234567890-="), "ぬふあうえおやゆよわほへ");
        assert.strictEqual(typed("qwertyuiopasdfghjkl;'"), "たていすかんなにらせちとしはきくまのりれけ");
        assert.strictEqual(typed("zxcvbnm,./\\`"), "つさそひこみもねるめむろ");
        assert.strictEqual(typed("#$%^&*()Z_"), "ぁぅぇぉゃゅょをっー");
        assert.strictEqual(typed("a[t[2]4[r["), "ぢがぷゔず");
        assert.strictEqual(typed("[y["), "゛ん゛");
        assert.strictEqual(typed("t[["), "が゛");
        assert.strictEqual(typed("tQ"), "かた");
        //The keys only Japanese keyboards have
        var s = session(kana);
        [["IntlYen", "¥"], ["IntlRo", "ろ"]].forEach(function (k) { s.key(h.IME.normalizeKey({ key: k[1], code: k[0] })); });
        s.key(h.IME.normalizeKey({ key: "=", code: "Minus", shiftKey: true }));
        assert.strictEqual(preedit(s), "ーろほ");
        assert.strictEqual(s.key(h.IME.normalizeKey({ key: "ZenkakuHankaku", code: "Backquote" })).mode, true);
        assert.strictEqual(type(s, "abc"), "abc");
        //が is one kana for Backspace
        s = session(kana);
        type(s, "nt[<backspace>");
        assert.strictEqual(preedit(s), "み");
    });
    test("typing kana converts like romaji", function () {
        var s = session({ input: "kana" });
        //きょうはいいてんきですね
        type(s, "g(4feewygw[r,");
        assert.strictEqual(preedit(s), "今日はいい天気ですね");
        assert.strictEqual(type(s, "<enter>"), "今日はいい天気ですね");
        assert.strictEqual(type(s, ">"), "。");
        assert.strictEqual(type(s, "}g(4|"), "「");
        assert.strictEqual(preedit(s), "今日」");
        s.reset();
        //With the list open the digits choose, a kana begins the next sentence
        type(s, "g(4 ");
        var second = s.view().items[1].text;
        assert.strictEqual(type(s, "2"), second);
        type(s, "g(4 ");
        assert.ok(type(s, "3").length === 0 || !s.composing());
        s.reset();
        type(s, "g(4 ");
        assert.ok(type(s, "f").length > 0);
        assert.strictEqual(preedit(s), "は");
        //Digits of the number pad stay digits, and the option changes at once
        s.reset();
        assert.deepStrictEqual(s.key(h.IME.normalizeKey({ key: "1", code: "Numpad1" })), {});
        s.setOptions({ input: "romaji" });
        type(s, "ka");
        assert.strictEqual(preedit(s), "か");
        assert.strictEqual(type(s, "<f10>"), "");
        assert.strictEqual(preedit(s), "ka");
    });
    test("shortcuts wait, other keys finish", function () {
        var s = session();
        type(s, "nihon");
        assert.deepStrictEqual(s.key(h.keys("<ctrl+c>")[0]), {});
        assert.deepStrictEqual(s.key(h.keys("<f5>")[0]), { eat: true, commit: "日本", replay: true });
    });
    test("fast enough for every key", function () {
        var s = session(), text = "kyouhaiitenkidesukaraeigawomini ikimashou".replace(/ /g, "").repeat(4), start = Date.now(), worst = 0;
        h.keys(text).forEach(function (k) {
            var t = Date.now();
            s.key(k);
            worst = Math.max(worst, Date.now() - t);
        });
        var average = (Date.now() - start) / text.length;
        assert.ok(average < 12 && worst < 80, average + " ms, at worst " + worst + " ms");
    });
    h.done();
}).catch(function (e) {
    console.error(e);
    process.exitCode = 1;
});
