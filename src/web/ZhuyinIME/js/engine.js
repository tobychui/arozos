/*
    Zhuyin IME - syllables in, sentence out

    Dictionary   the word list of McBopomofo (see dict/NOTICE.txt), compiled by
                 scripts/imedict, whose README.md describes the file
    convert()    the most likely words for a row of syllables: every word has
                 one score, and the row with the smallest sum wins
    LAYOUTS      which key types which symbol
*/

(function (global) {
    "use strict";

    var FIRST_SYLLABLE = 0x100, FIRST_DIGIT = 0x21, SCORE_DIGITS = 90;
    //What a syllable the dictionary does not know costs
    var UNKNOWN_COST = 9000;
    //A word picked before beats the best other word of its reading by this
    var LEARNED_LEAD = 25;

    function Dictionary() {
        this.lines = new Map();         //reading -> words, still as text until used
        this.syllables = new Map();     //"ㄋㄧˇ" -> the character standing for it
        this.names = [];
        this.longest = 1;
    }

    //Reads the text of a dictionary file, giving way to the page now and then
    Dictionary.prototype.parse = function* (text) {
        var at = 0, count = 0;
        while (at < text.length) {
            var end = text.indexOf("\n", at);
            if (end < 0) {
                end = text.length;
            }
            var first = text[at];
            if (first === "=") {
                this.names = text.slice(at + 1, end).split(" ");
                for (var i = 0; i < this.names.length; i++) {
                    this.syllables.set(this.names[i], String.fromCharCode(FIRST_SYLLABLE + i));
                }
            } else if (first !== "#" && end > at) {
                var tab = text.indexOf("\t", at);
                this.lines.set(text.slice(at, tab), text.slice(tab + 1, end));
                this.longest = Math.max(this.longest, tab - at);
            }
            at = end + 1;
            if (++count % 8000 === 0) {
                yield;
            }
        }
    };

    //The words of a reading, best first: {text, chars, cost}
    Dictionary.prototype.words = function (reading) {
        var found = this.lines.get(reading);
        if (typeof found !== "string") {
            return found || null;
        }
        var words = found.split("\t").map(function (word) {
            var text = word.slice(2);
            return {
                text: text,
                chars: Array.from(text),
                cost: (word.charCodeAt(0) - FIRST_DIGIT) * SCORE_DIGITS + word.charCodeAt(1) - FIRST_DIGIT
            };
        });
        this.lines.set(reading, words);
        return words;
    };

    Dictionary.prototype.nameOf = function (syllable) {
        return this.names[syllable.charCodeAt(0) - FIRST_SYLLABLE] || "";
    };

    /*
        Words of a reading with what was picked before in front. A picked word
        costs a little less than the best one, so it wins without pulling its
        neighbours apart. A single character is only preferred after the
        character it was picked after ("在" after "現").
    */
    function ranked(dict, reading, before, learned) {
        var words = dict.words(reading);
        if (!words || !learned || words.length < 2) {
            return words;
        }
        var best = words[0].cost, out = null;
        for (var i = 0; i < words.length; i++) {
            var word = words[i];
            var times = learned(word.chars.length > 1 ? word.text : before + word.text);
            if (times > 0 && (word.chars.length > 1 || before)) {
                out = out || words.slice();
                out[i] = {
                    text: word.text, chars: word.chars, learned: true,
                    cost: Math.max(0, best - LEARNED_LEAD - Math.min(times, 20))
                };
            }
        }
        if (!out) {
            return words;
        }
        return out.sort(function (a, b) { return a.cost - b.cost; });
    }

    /*
        units: [{syllable} or {mark}], fixed characters in unit.fixed.
        Gives the words: [{start, length, text, chars}]
    */
    function convert(dict, units, learned) {
        var n = units.length;
        var best = new Array(n + 1).fill(Infinity), from = new Array(n + 1);
        best[0] = 0;
        for (var i = 0; i < n; i++) {
            if (units[i].mark) {
                step(i, 1, { text: units[i].mark, chars: [units[i].mark], cost: 0 });
                continue;
            }
            var before = from[i] ? from[i].word.chars[from[i].word.chars.length - 1] : "";
            var reading = "";
            for (var len = 1; len <= dict.longest && i + len <= n && !units[i + len - 1].mark; len++) {
                reading += units[i + len - 1].syllable;
                var words = ranked(dict, reading, before, learned);
                var word = words && words.find(function (w) { return fits(w, i); });
                if (word) {
                    step(i, len, word);
                } else if (len === 1) {
                    var text = units[i].fixed || dict.nameOf(units[i].syllable);
                    step(i, 1, { text: text, chars: [text], cost: UNKNOWN_COST });
                }
            }
        }
        function fits(word, at) {
            for (var j = 0; j < word.chars.length; j++) {
                var fixed = units[at + j].fixed;
                if (fixed && fixed !== word.chars[j]) {
                    return false;
                }
            }
            return true;
        }
        function step(at, length, word) {
            var cost = best[at] + word.cost;
            if (cost < best[at + length]) {
                best[at + length] = cost;
                from[at + length] = { start: at, length: length, word: word };
            }
        }
        var path = [];
        for (var end = n; end > 0; end = from[end].start) {
            path.unshift({ start: from[end].start, length: from[end].length, text: from[end].word.text, chars: from[end].word.chars });
        }
        return path;
    }

    /*
        Symbols, in the four places of a syllable, and the layouts. A layout is
        written as the keys of a US keyboard in the order of SYMBOLS.
    */
    var SYMBOLS = "ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙㄧㄨㄩㄚㄛㄜㄝㄞㄟㄠㄡㄢㄣㄤㄥㄦˊˇˋ˙";
    var LAYOUTS = {
        standard: "1qaz2wsxedcrfv5tgbyhnujm8ik,9ol.0p;/-6347",
        eten: "bpmfdtnlvkhg7c,./j;'sexuaorwiqzy890-=2341",
        ibm: "1234567890-qwertyuiopasdfghjkl;zxcvbnm,./"
    };
    var PLACES = [21, 24, 37, 41];      //where initials, medials, finals and tones end

    //The key of a US keyboard for a KeyboardEvent.code
    var CODE_KEYS = {
        Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
        Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`"
    };

    function usKey(k) {
        var match = /^(?:Key|Digit)([A-Z0-9])$/.exec(k.code);
        return match ? match[1].toLowerCase() : CODE_KEYS[k.code] || (k.code ? "" : k.char.toLowerCase());
    }

    //{symbol, place} a key types in a layout (place 0 to 3), or null
    function symbolOf(layout, key) {
        var at = key ? (LAYOUTS[layout] || LAYOUTS.standard).indexOf(key) : -1;
        if (at < 0) {
            return null;
        }
        var place = 0;
        while (at >= PLACES[place]) {
            place++;
        }
        return { symbol: SYMBOLS[at], place: place };
    }

    var api = { Dictionary: Dictionary, convert: convert, ranked: ranked, usKey: usKey, symbolOf: symbolOf, LAYOUTS: LAYOUTS, SYMBOLS: SYMBOLS };
    global.ZhuyinEngine = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
