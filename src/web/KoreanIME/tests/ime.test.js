//node "web/KoreanIME/tests/ime.test.js", from src/

var assert = require("assert");
var fs = require("fs");
var path = require("path");
var h = require("../../script/ime/tests/harness.js");
var api = require("../js/hangul.js");
var ime = require("../js/ime.js");
var test = h.test, type = h.type, preedit = h.preedit;
var folder = path.join(__dirname, "..");

//The keys that type a text, from the letters on them
var KEYS = {};
"qwertyuiopasdfghjklzxcvbnm".split("").forEach(function (c) {
    [c.toUpperCase(), c].forEach(function (char) {
        KEYS[api.letterOf(h.keys(char)[0])] = char;
    });
});
var SPLIT = { "ㅘ": "ㅗㅏ", "ㅙ": "ㅗㅐ", "ㅚ": "ㅗㅣ", "ㅝ": "ㅜㅓ", "ㅞ": "ㅜㅔ", "ㅟ": "ㅜㅣ", "ㅢ": "ㅡㅣ" };
function keysFor(text) {
    return Array.from(text).map(function (c) {
        if (!/[가-힣]/.test(c)) {
            return c;
        }
        //Unicode takes a syllable apart into its letters, also the finals of two
        return Array.from(c.normalize("NFD")).map(function (part) {
            var code = part.charCodeAt(0);
            var letter = code < 0x1161 ? "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"[code - 0x1100] :
                code < 0x11a8 ? String.fromCharCode(0x314f + code - 0x1161) :
                    ["ㄱ", "ㄲ", "ㄱㅅ", "ㄴ", "ㄴㅈ", "ㄴㅎ", "ㄷ", "ㄹ", "ㄹㄱ", "ㄹㅁ", "ㄹㅂ", "ㄹㅅ", "ㄹㅌ", "ㄹㅍ", "ㄹㅎ", "ㅁ", "ㅂ", "ㅂㅅ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"][code - 0x11a8];
            return Array.from(SPLIT[letter] || letter).map(function (l) { return KEYS[l]; }).join("");
        }).join("");
    }).join("");
}

function session(options, learned) {
    return ime.createSession(new api.Hanja(h.diskHost(folder)), options, learned);
}
function named(code, name) {
    return h.IME.normalizeKey({ key: name || "", code: code });
}
function tap(code) {
    return { kind: "tap", code: code, name: "", char: "" };
}

test("words everybody types", function () {
    [["gksrmf", "한글"], ["dkssudgktpdy", "안녕하세요"], ["rkatkgkqslek", "감사합니다"], ["eogksalsrnr", "대한민국"], ["zjavbxj", "컴퓨터"],
        ["ekfr", "닭"], ["ekfrdl", "닭이"], ["dhodlfRk", "왜일까"], ["dnpqtkdlxm", "웹사이트"], ["rhksfl", "관리"], ["dmltk", "의사"], ["dlfrek", "읽다"],
        ["djqtek", "없다"], ["Rkc", "깣"], ["dOrl", "얘기"], ["dPQjgkek", "예뻐하다"]].forEach(function (c) {
        assert.strictEqual(type(session(), c[0] + " "), c[1] + " ", c[0]);
    });
});

test("every syllable there is", function () {
    var s = session(), wrong = [], text = "";
    for (var code = 0xac00; code <= 0xd7a3; code++) {
        text = String.fromCharCode(code);
        type(s, keysFor(text));
        if (preedit(s) !== text || s.flush() !== text) {
            wrong.push(text);
        }
    }
    assert.strictEqual(wrong.join(""), "");
});

test("every two syllables in a row that share a consonant", function () {
    //각 + 아 needs ㅇ, but 가 + 가 types the same keys as 각 + ㅏ
    ["가가", "각아", "달기", "닭이", "앉아", "안자", "있어", "이써", "값이", "갑시", "꺾어", "꺼꺼", "아빠", "앞빵", "밟히", "발피", "삶은", "살믄"].forEach(function (word) {
        assert.strictEqual(type(session(), keysFor(word) + "."), word + ".", word);
    });
});

test("a longer text", function () {
    var text = "모든 국민은 인간으로서의 존엄과 가치를 가지며, 행복을 추구할 권리를 가진다. 꽃잎이 흩날리는 봄날, 할머니께서 끓여 주신 된장찌개!";
    assert.strictEqual(type(session(), keysFor(text)), text);
});

test("a syllable is finished by the next one", function () {
    var s = session();
    assert.strictEqual(type(s, "gks"), "");
    assert.strictEqual(preedit(s), "한");
    assert.strictEqual(type(s, "r"), "한");
    assert.strictEqual(preedit(s), "ㄱ");
    assert.strictEqual(type(s, "mf"), "");
    assert.strictEqual(preedit(s), "글");
    var view = s.view();
    assert.ok(view.inline && view.items.length === 0 && view.caret === 1 && !view.numbered);
    //A final goes on to the next syllable
    assert.strictEqual(type(s, "l"), "그");
    assert.strictEqual(preedit(s), "리");
});

test("letters on their own", function () {
    assert.strictEqual(type(session(), "zzz "), "ㅋㅋㅋ ");
    assert.strictEqual(type(session(), "bb "), "ㅠㅠ ");
    assert.strictEqual(type(session(), "rt "), "ㄱㅅ ");
    assert.strictEqual(type(session(), "hk "), "ㅘ ");
    assert.strictEqual(type(session(), "kr "), "ㅏㄱ ");
    assert.strictEqual(type(session(), "QQkd "), "ㅃ빵 ");
});

test("Backspace takes a letter at a time, then what is in the text", function () {
    var s = session(), f = h.field(s);
    f.press("rkqtdhkfr");
    assert.strictEqual(f.value + preedit(s), "값왉");
    ["값왈", "값와", "값오", "값ㅇ", "값", ""].forEach(function (left) {
        f.press("<backspace>");
        assert.strictEqual(f.value + preedit(s), left);
    });
    assert.ok(!s.composing());
});

test("Shift only matters where a letter has another one", function () {
    assert.strictEqual(type(session(), "GKSRMF "), type(session(), "gksRmf "));
    //Caps Lock changes nothing
    var s = session(), k = h.IME.normalizeKey({ key: "R", code: "KeyR", getModifierState: function () { return true; } });
    s.key(k);
    assert.strictEqual(preedit(s), "ㄱ");
});

test("the place of a key counts, not the letter of the layout", function () {
    var s = session();
    //A French keyboard has an a where others have a q
    s.key(h.IME.normalizeKey({ key: "a", code: "KeyQ" }));
    assert.strictEqual(preedit(s), "ㅂ");
    s.reset();
    s.key(h.IME.normalizeKey({ key: "k", code: "" }));
    assert.strictEqual(preedit(s), "ㅏ");
});

test("other keys end the syllable and do their work", function () {
    var s = session(), f = h.field(s);
    assert.strictEqual(f.press("rk, sk!<enter>ek1"), "가, 나!\n다1");
    type(s, "rk");
    ["<left>", "<home>", "<tab>", "<esc>", "<delete>", "<ctrl+c>", "<f5>"].forEach(function (key) {
        type(s, "rk");
        assert.deepStrictEqual(s.key(h.keys(key)[0]), { eat: true, commit: "가", replay: true }, key);
        assert.deepStrictEqual(s.key(h.keys(key)[0]), {}, key);
    });
    type(s, "rk");
    assert.deepStrictEqual(s.key(named("ShiftLeft", "Shift")), {});
    assert.deepStrictEqual(s.key(named("ControlLeft", "Control")), {});
    assert.strictEqual(preedit(s), "가");
    assert.strictEqual(s.flush(), "가");
});

test("between Hangul and English", function () {
    [named("Lang1"), named("", "HangulMode"), tap("AltRight")].forEach(function (key) {
        var s = session();
        type(s, "gksrmf");
        assert.deepStrictEqual(s.key(key), { eat: true, commit: "글", mode: true });
        assert.ok(s.direct);
        assert.strictEqual(type(s, "English"), "English");
        assert.deepStrictEqual(s.key(h.keys("<f9>")[0]), {});
        assert.deepStrictEqual(s.key(key), { eat: true, commit: "", mode: true });
        assert.strictEqual(type(s, "gks "), "한 ");
    });
    var s = session({ rightKeys: false });
    assert.ok(!s.taps.AltRight && session().taps.AltRight && session().taps.ControlRight);
});

test("symbols", function () {
    ["ㄱ", "ㄴ", "ㄷ", "ㄹ", "ㅁ", "ㅂ", "ㅅ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ", "ㄲ", "ㄸ", "ㅃ", "ㅆ"].forEach(function (letter) {
        var symbols = api.symbolsOf(letter);
        assert.ok(symbols.length > 10, letter);
        assert.strictEqual(new Set(symbols).size, symbols.length, letter);
    });
    assert.deepStrictEqual(api.symbolsOf("ㅉ"), []);
    var s = session(), f = h.field(s, "가격 ");
    f.press("a<f9>");
    var view = s.view();
    assert.ok(view.inline && view.numbered && view.expanded && view.preedit[0].kind === "active");
    assert.strictEqual(view.items[4].text, "§");
    assert.strictEqual(f.press("<down>"), "가격 ");
    assert.strictEqual(f.press("1"), "가격 " + api.symbolsOf("ㅁ")[9]);
    assert.ok(!s.composing());
    f.press("a<f9><esc>");
    assert.strictEqual(preedit(s), "ㅁ");
    //A consonant without symbols, or a vowel: nothing happens
    f.press("<backspace>W<f9>");
    assert.strictEqual(s.view().items.length, 0);
    f.press("<backspace>k<f9>");
    assert.strictEqual(s.view().items.length, 0);
});

var shared = new api.Hanja(h.diskHost(folder));
shared.load().then(function () {
    function ready(options, learned) {
        return ime.createSession(shared, options, learned);
    }
    function items(s) {
        return s.list.items.map(function (item) { return item.text; });
    }

    test("the dictionary", function () {
        function first(reading) { return (shared.find(reading)[0] || {}).text; }
        [["한국", "韓國"], ["학교", "學校"], ["경제", "經濟"], ["대한민국", "大韓民國"], ["미국", "美國"], ["역사", "歷史"], ["이유", "理由"], ["김", "金"], ["이", "二"]].forEach(function (c) {
            assert.strictEqual(first(c[0]), c[1], c[0]);
        });
        assert.deepStrictEqual(shared.find("한").slice(0, 2), [{ text: "韓", note: "나라 이름 한, 한나라 한" }, { text: "漢", note: "한수 한" }]);
        ["없는말", "", "가가가가", "힣", "a", "#"].forEach(function (word) { assert.deepStrictEqual(shared.find(word), [], word); });
    });

    test("every reading can be found", function () {
        var lines = shared.data.split("\n").filter(function (line) { return line && line[0] !== "#"; });
        assert.ok(lines.length > 180000);
        for (var i = 0; i < lines.length; i += i < 50 || i > lines.length - 50 ? 1 : 97) {
            var parts = lines[i].split("\t"), found = shared.find(parts[0]);
            assert.strictEqual(found.length, parts.length - 1, parts[0]);
            found.forEach(function (f) { assert.strictEqual(f.text.length, parts[0].length, lines[i]); });
        }
    });

    test("the word before the caret, with its last syllable still being typed", function () {
        var s = ready(), f = h.field(s, "우리 ");
        f.press("eogksalsrnr");
        assert.strictEqual(f.value, "우리 대한민");
        //All of it is in the text now, for undo to bring back
        assert.strictEqual(f.press("<f9>"), "우리 대한민국");
        assert.strictEqual(items(s)[0], "大韓民國");
        assert.ok(items(s).indexOf("民國") > 0 && items(s).indexOf("國") > items(s).indexOf("民國"));
        var view = s.view();
        assert.ok(!view.inline && view.numbered && view.vertical);
        assert.strictEqual(view.preedit[0].text, "대한민국");
        assert.strictEqual(view.items[0].note, "대한민국");
        assert.deepStrictEqual(f.key(h.keys("<enter>")[0]), { eat: true, commit: "大韓民國", replace: "대한민국" });
        assert.strictEqual(f.value, "우리 大韓民國");
        assert.ok(!s.composing());
        //Only its end
        f = h.field(s = ready(), "");
        f.press("eogksalsrnr<f9>");
        assert.strictEqual(f.pick(items(s).indexOf("國")), "대한민國");
    });

    test("a word that is in the text already", function () {
        var s = ready(), f = h.field(s, "좋은 학교");
        f.key(named("Lang2"));
        assert.ok(s.composing() && !s.view().inline);
        assert.strictEqual(preedit(s), "학교");
        assert.strictEqual(f.press("1"), "좋은 學校");
        assert.strictEqual(f.press(" rk "), "좋은 學校 가 ");
        //In the middle of a text
        f = h.field(s = ready(), "학교에서");
        f.press("<left><left>");
        f.key(tap("ControlRight"));
        assert.strictEqual(f.press("<space>"), "學校에서");
        assert.strictEqual(f.caret, 2);
    });

    test("nothing to convert", function () {
        var s = ready();
        [["", "<f9>"], ["abc", "<f9>"], ["한 ", "<f9>"]].forEach(function (c) {
            var f = h.field(s, c[0]);
            assert.ok(!f.press(c[1]).includes("undefined"));
            assert.ok(!s.composing(), c[0]);
        });
        //F9 is for the app then, the key made for it is not
        assert.ok(!s.key(h.keys("<f9>")[0]).eat);
        assert.ok(s.key(named("Lang2")).eat);
        //A field that cannot be read: the syllable being typed
        type(s, "gksrnr");
        assert.deepStrictEqual(s.key(h.keys("<f9>")[0]), { eat: true, commit: "" });
        assert.ok(s.view().inline);
        assert.strictEqual(items(s)[0], "國");
        assert.deepStrictEqual(s.key(h.keys("1")[0]), { eat: true, commit: "國" });
    });

    test("leaving the list", function () {
        ["<esc>", "<backspace>", "<f9>"].forEach(function (key) {
            var s = ready(), f = h.field(s);
            f.press("gkrry<f9>" + key);
            assert.strictEqual(f.value + preedit(s), "학교", key);
            assert.ok(!s.composing());
            assert.strictEqual(f.press("dp "), "학교에 ");
        });
        var s = ready(), f = h.field(s);
        assert.strictEqual(f.press("gkrry<f9>dptj "), "학교에서 ");
        assert.strictEqual(f.press("gkrry<f9>"), "학교에서 학교");
        assert.strictEqual(s.flush(), "");
        f = h.field(s, "학교");
        f.press("<f9>");
        assert.strictEqual(s.flush(), "");
        assert.ok(!s.composing());
        //The text changed meanwhile: it stays as it is
        f.press("<f9>");
        f.value = "다른글";
        f.caret = 3;
        assert.strictEqual(f.press("1"), "다른글");
    });

    test("moving in the list", function () {
        var s = ready(), f = h.field(s, "사기");
        f.press("<f9>");
        var all = items(s);
        assert.ok(all.length > 9);
        f.press("<down>");
        assert.strictEqual(s.view().highlight, 1);
        f.press("<pagedown>");
        assert.strictEqual(s.view().page, 2);
        assert.strictEqual(f.press("2"), all[10]);
        f = h.field(s = ready(), "한자");
        f.press("<f9>");
        //The ninth is for the last syllable alone, and the first one stays
        var ninth = s.list.items[8];
        assert.strictEqual(ninth.reading, "자");
        assert.strictEqual(f.press("9"), "한" + ninth.text);
    });

    test("picked words come first, and can keep their reading", function () {
        var learned = new h.IME.Learned(), s = ready({}, learned), f = h.field(s, "사기");
        f.press("<f9>");
        var third = items(s)[2];
        f.press("3");
        assert.strictEqual(learned.get("사기|" + third), 1);
        f = h.field(s, "사기");
        f.press("<f9>");
        assert.strictEqual(items(s)[0], third);
        [["both", "學校(학교)"], ["reading", "학교(學校)"], ["hanja", "學校"], ["nonsense", "學校"]].forEach(function (c) {
            assert.strictEqual(h.field(ready({ hanjaForm: c[0] }), "학교").press("<f9><enter>"), c[1], c[0]);
        });
    });

    test("fast enough", function () {
        var start = Date.now();
        for (var i = 0; i < 200; i++) {
            shared.endingsOf("없는말이여기있습니다대한민국");
        }
        assert.ok((Date.now() - start) / 200 < 5);
    });

    test("the page and its texts", function () {
        var html = fs.readFileSync(path.join(folder, "index.html"), "utf8");
        var texts = JSON.parse(fs.readFileSync(path.join(folder, "locale", "ime.json"), "utf8")).keys;
        assert.deepStrictEqual(Object.keys(texts).sort(), ["en-us", "ja-jp", "ko-kr", "zh-cn", "zh-hk", "zh-tw"]);
        html.match(/locale="([^"]+)"/g).forEach(function (found) {
            Object.keys(texts).forEach(function (language) {
                assert.ok(texts[language].strings[found.slice(8, -1)], found + " in " + language);
            });
        });
        //The keyboard on the page is the one that types
        html.replace(/<span><b>(.)<\/b>([A-Z])<\/span>/g, function (all, letter, key) {
            assert.strictEqual(api.letterOf(h.keys(key.toLowerCase())[0]), letter, key);
        });
    });

    test("the options on the settings page", function () {
        var manifest = JSON.parse(fs.readFileSync(path.join(folder, "ime.json"), "utf8"));
        manifest.options.forEach(function (option) {
            [option.label, option.desc].concat((option.choices || []).map(function (c) { return c.label; })).filter(Boolean).forEach(function (texts) {
                assert.strictEqual(Object.keys(texts).length, 6, option.id);
                assert.ok(!/Japan|日文|日本|일본/.test(JSON.stringify(texts)), option.id);
            });
        });
        //As the host does: every default is what the session starts with
        var s = session(manifest.options.reduce(function (o, option) { o[option.id] = option.default; return o; }, {}));
        assert.ok(s.taps.AltRight && s.form === "hanja");
    });

    //The list comes when the dictionary has been loaded, if it is still wanted
    var refreshed = 0, disk = h.diskHost(folder);
    disk.refresh = function () { refreshed++; };
    var late = ime.createSession(new api.Hanja(disk), {}), gone = ime.createSession(new api.Hanja(disk), {}), text = h.field(late, "학교");
    text.press("<f9>");
    h.field(gone, "학교").press("<f9><esc>");
    var waiting = late.composing() && late.view().items.length === 0;
    var broken = ime.createSession(new api.Hanja({ fetchText: function () { return Promise.reject(new Error("offline, as the test wants it")); } }), {});
    var error = console.error, said = 0;
    console.error = function () { said++; };
    h.field(broken, "학교").press("<f9>");
    return new Promise(function (resolve) { setTimeout(resolve, 300); }).then(function () {
        console.error = error;
        test("the dictionary loads at the first press", function () {
            assert.ok(waiting);
            assert.strictEqual(refreshed, 2);
            assert.strictEqual(text.press("1"), "學校");
            assert.ok(!gone.composing());
            assert.ok(!broken.composing() && said === 1);
        });
        h.done();
    });
}).catch(function (e) {
    console.log(e);
    process.exitCode = 1;
});
