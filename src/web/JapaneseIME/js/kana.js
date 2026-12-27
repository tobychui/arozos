/*
    Japanese IME - kana

    Romaji       letters to kana while typing ("k", "ky", "kyo" -> きょ)
    keyOf()      a key to the kana on it, for typing kana directly
    katakana(), halfKatakana(), fullWidth() ... the other ways to write a text
*/

(function (global) {
    "use strict";

    var SMALL = { "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o", "ゃ": "ya", "ゅ": "yu", "ょ": "yo", "ゎ": "wa", "っ": "tu" };
    var VOWELS = "aiueo";

    //What a consonant gives with a, i, u, e and o
    var ROWS = {
        "": "あ い う え お", k: "か き く け こ", s: "さ し す せ そ", t: "た ち つ て と", n: "な に ぬ ね の",
        h: "は ひ ふ へ ほ", m: "ま み む め も", y: "や い ゆ いぇ よ", r: "ら り る れ ろ", w: "わ うぃ う うぇ を",
        g: "が ぎ ぐ げ ご", z: "ざ じ ず ぜ ぞ", d: "だ ぢ づ で ど", b: "ば び ぶ べ ぼ", p: "ぱ ぴ ぷ ぺ ぽ",
        c: "か し く せ こ", f: "ふぁ ふぃ ふ ふぇ ふぉ", j: "じゃ じ じゅ じぇ じょ", q: "くぁ くぃ く くぇ くぉ",
        v: "ゔぁ ゔぃ ゔ ゔぇ ゔぉ", sh: "しゃ し しゅ しぇ しょ", ch: "ちゃ ち ちゅ ちぇ ちょ", ts: "つぁ つぃ つ つぇ つぉ",
        th: "てゃ てぃ てゅ てぇ てょ", dh: "でゃ でぃ でゅ でぇ でょ", tw: "とぁ とぃ とぅ とぇ とぉ",
        dw: "どぁ どぃ どぅ どぇ どぉ", wh: "うぁ うぃ う うぇ うぉ", kw: "くぁ くぃ くぅ くぇ くぉ",
        gw: "ぐぁ ぐぃ ぐぅ ぐぇ ぐぉ", sw: "すぁ すぃ すぅ すぇ すぉ", hw: "ふぁ ふぃ ふ ふぇ ふぉ",
        x: "ぁ ぃ ぅ ぇ ぉ", xy: "ゃ ぃ ゅ ぇ ょ"
    };
    //Consonants that take a y: kya, sya, ...
    var Y_ROWS = { k: "き", s: "し", t: "ち", c: "ち", n: "に", h: "ひ", m: "み", r: "り", g: "ぎ", z: "じ", j: "じ", d: "ぢ", b: "び", p: "ぴ", f: "ふ", v: "ゔ", q: "く" };

    var table = {}, prefixes = {}, romajiOf = {};
    (function build() {
        Object.keys(ROWS).forEach(function (consonant) {
            ROWS[consonant].split(" ").forEach(function (kana, i) { table[consonant + VOWELS[i]] = kana; });
        });
        Object.keys(Y_ROWS).forEach(function (consonant) {
            "ゃぃゅぇょ".split("").forEach(function (small, i) { table[consonant + "y" + VOWELS[i]] = Y_ROWS[consonant] + small; });
        });
        Object.assign(table, { xtu: "っ", xtsu: "っ", xwa: "ゎ", xka: "ゕ", xke: "ゖ", xn: "ん", "n'": "ん" });
        //l types small letters like x
        Object.keys(table).forEach(function (key) {
            if (key[0] === "x" && key !== "xn") {
                table["l" + key.slice(1)] = table[key];
            }
            for (var i = 1; i < key.length; i++) {
                prefixes[key.slice(0, i)] = true;
            }
        });
        Object.keys(prefixes).forEach(function (key) {
            if (key[0] === "x") {
                prefixes["l" + key.slice(1)] = true;
            }
        });
        //The usual way to type a single kana, for Latin conversions of edited text
        ["", "k", "s", "t", "n", "h", "m", "y", "r", "w", "g", "z", "d", "b", "p"].forEach(function (consonant) {
            ROWS[consonant].split(" ").forEach(function (kana, i) {
                romajiOf[kana] = romajiOf[kana] || consonant + VOWELS[i];
            });
        });
        Object.assign(romajiOf, { "ん": "n", "ゔ": "vu", "ー": "-" });
        Object.keys(SMALL).forEach(function (kana) { romajiOf[kana] = "x" + SMALL[kana]; });
    })();

    /*
        Adds a letter to what is waiting. Gives {units, pending}: the finished
        units, each one character with the letters that typed it, and the
        letters that are not a kana yet. After "nn" the second n still begins
        a syllable if a vowel follows (konnichiha), as on a Mac.
    */
    function feed(pending, letter) {
        var s = pending + letter, units = [];
        function emit(kana, typed) {
            Array.from(kana).forEach(function (c, i) { units.push({ text: c, typed: i === 0 ? typed : "" }); });
        }
        while (s !== "") {
            if (table[s]) {
                emit(table[s], s);
                s = "";
            } else if (prefixes[s] || s === "nn" || s === "tc") {
                break;
            } else if (/^nn/.test(s)) {
                //nni -> んに, nnk -> んk, nnn -> ん and an n
                emit("ん", /^nn[aiueoy]/.test(s) ? "n" : "nn");
                s = s.slice(/^nn[aiueoy]/.test(s) ? 1 : 2);
            } else if (s[0] === "n") {
                emit("ん", "n");
                s = s.slice(1);
            } else if (s.length > 1 && (s[0] === s[1] || /^tch/.test(s)) && /[a-z]/.test(s[0])) {
                emit("っ", s[0]);
                s = s.slice(1);
            } else {
                units.push({ text: s[0], typed: s[0], literal: true });
                s = s.slice(1);
            }
        }
        return { units: units, pending: s };
    }

    //What is waiting, when no more letters come: an n is ん, the rest letters
    function finish(pending) {
        if (pending === "n" || pending === "nn") {
            return [{ text: "ん", typed: pending }];
        }
        return Array.from(pending).map(function (c) { return { text: c, typed: c, literal: true }; });
    }

    //How the waiting letters look: "nn" is already the kana
    function pendingText(pending) {
        return pending === "nn" ? "ん" : pending;
    }

    /*
        Typing kana directly: the kana on the keys of Japanese keyboards
        (JIS X 6002), by the place of the key. The keys next to Backspace and
        the right Shift key are missing on others, so ー is also on the
        underscore and ろ on the key left of the 1.
    */
    var ON_KEYS = {
        Digit1: "ぬ", Digit2: "ふ", Digit3: "あぁ", Digit4: "うぅ", Digit5: "えぇ", Digit6: "おぉ", Digit7: "やゃ", Digit8: "ゆゅ",
        Digit9: "よょ", Digit0: "わを", Minus: "ほ", Equal: "へ", IntlYen: "ー",
        KeyQ: "た", KeyW: "て", KeyE: "いぃ", KeyR: "す", KeyT: "か", KeyY: "ん", KeyU: "な", KeyI: "に", KeyO: "ら", KeyP: "せ",
        BracketLeft: "゛", BracketRight: "゜「",
        KeyA: "ち", KeyS: "と", KeyD: "し", KeyF: "は", KeyG: "き", KeyH: "く", KeyJ: "ま", KeyK: "の", KeyL: "り",
        Semicolon: "れ", Quote: "け", Backslash: "む」",
        KeyZ: "つっ", KeyX: "さ", KeyC: "そ", KeyV: "ひ", KeyB: "こ", KeyN: "み", KeyM: "も", Comma: "ね、", Period: "る。",
        Slash: "め・", IntlRo: "ろ", Backquote: "ろ"
    };

    function keyOf(k) {
        var kana = ON_KEYS[k.code];
        if (!kana || !k.char || k.combo || k.numpad) {
            return "";
        }
        return k.char === "_" && k.code === "Minus" ? "ー" : (k.shift && kana[1]) || kana[0];
    }

    //か and ゛ make が, は and ゜ make ぱ. "" when they do not go together.
    function voiced(kana, mark) {
        var by = mark === "゛" ? (kana === "う" ? 0x4e : /[かきくけこさしすせそたちつてとはひふへほ]/.test(kana) ? 1 : 0) : /[はひふへほ]/.test(kana) ? 2 : 0;
        return by ? String.fromCharCode(kana.charCodeAt(0) + by) : "";
    }

    function shift(text, from, to, by) {
        return text.replace(/[\s\S]/g, function (c) {
            return c >= from && c <= to ? String.fromCharCode(c.charCodeAt(0) + by) : c;
        });
    }

    function katakana(text) {
        return shift(text, "\u3041", "\u3096", 0x60);
    }

    function hiragana(text) {
        return shift(text, "\u30a1", "\u30f6", -0x60);
    }

    var HALF = {};
    (function () {
        var full = "ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン";
        for (var i = 0; i < full.length; i++) {
            HALF[full[i]] = String.fromCharCode(0xff66 + i);
        }
        "ガギグゲゴザジズゼゾダヂヅデドバビブベボ".split("").forEach(function (c) {
            HALF[c] = HALF[String.fromCharCode(c.charCodeAt(0) - 1)] + "\uff9e";
        });
        "パピプペポ".split("").forEach(function (c) {
            HALF[c] = HALF[String.fromCharCode(c.charCodeAt(0) - 2)] + "\uff9f";
        });
        Object.assign(HALF, { "ヴ": "\uff73\uff9e", "ヮ": HALF["ワ"], "ヵ": HALF["カ"], "ヶ": HALF["ケ"], "。": "\uff61", "「": "\uff62", "」": "\uff63", "、": "\uff64", "・": "\uff65" });
    })();

    function halfKatakana(text) {
        return katakana(text).replace(/[\s\S]/g, function (c) { return HALF[c] || c; });
    }

    //Letters, digits and marks of ASCII in full width, and back
    function fullWidth(text) {
        return shift(text, "!", "~", 0xfee0).replace(/ /g, "\u3000");
    }

    function halfWidth(text) {
        return shift(text, "\uff01", "\uff5e", -0xfee0).replace(/\u3000/g, " ");
    }

    //1234 -> 千二百三十四
    function kanjiNumber(digits) {
        var numerals = "〇一二三四五六七八九", units = ["", "十", "百", "千"], groups = ["", "万", "億", "兆"];
        digits = digits.replace(/^0+(?=\d)/, "");
        if (digits === "0") {
            return "〇";
        }
        if (digits.length > 16) {
            return "";
        }
        var out = "";
        for (var g = Math.ceil(digits.length / 4) - 1; g >= 0; g--) {
            var part = digits.slice(Math.max(0, digits.length - (g + 1) * 4), digits.length - g * 4), text = "";
            for (var i = 0; i < part.length; i++) {
                var d = Number(part[i]), unit = part.length - 1 - i;
                if (d > 0) {
                    text += (d === 1 && unit > 0 && !(g > 0 && part === "1000") ? "" : numerals[d]) + units[unit];
                }
            }
            out += text ? text + groups[g] : "";
        }
        return out;
    }

    var api = {
        keyOf: keyOf, voiced: voiced, feed: feed, finish: finish, pendingText: pendingText, katakana: katakana, hiragana: hiragana,
        halfKatakana: halfKatakana, fullWidth: fullWidth, halfWidth: halfWidth, kanjiNumber: kanjiNumber,
        romajiOf: function (kana) { return romajiOf[kana] || kana; }
    };
    global.JapaneseKana = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
