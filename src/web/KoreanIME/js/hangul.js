/*
    Korean IME - letters into syllables, Hanja and symbols

    compose()      the letters of one syllable -> the syllable, or null
    letterOf()     a key -> the letter on it, in the standard two set layout
    symbolsOf()    the symbols behind a consonant and the Hanja key
    Hanja          the dictionary: reading -> ways to write it in Hanja
*/

(function (global) {
    "use strict";

    //The two set layout (KS X 5002), consonants left and vowels right
    var LETTERS = {
        KeyQ: "ㅂ", KeyW: "ㅈ", KeyE: "ㄷ", KeyR: "ㄱ", KeyT: "ㅅ", KeyY: "ㅛ", KeyU: "ㅕ", KeyI: "ㅑ", KeyO: "ㅐ", KeyP: "ㅔ",
        KeyA: "ㅁ", KeyS: "ㄴ", KeyD: "ㅇ", KeyF: "ㄹ", KeyG: "ㅎ", KeyH: "ㅗ", KeyJ: "ㅓ", KeyK: "ㅏ", KeyL: "ㅣ",
        KeyZ: "ㅋ", KeyX: "ㅌ", KeyC: "ㅊ", KeyV: "ㅍ", KeyB: "ㅠ", KeyN: "ㅜ", KeyM: "ㅡ"
    };
    var SHIFTED = { KeyQ: "ㅃ", KeyW: "ㅉ", KeyE: "ㄸ", KeyR: "ㄲ", KeyT: "ㅆ", KeyO: "ㅒ", KeyP: "ㅖ" };

    //In the order of Unicode: a syllable is 0xAC00 + (initial * 21 + vowel) * 28 + final
    var INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
    var VOWELS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
    var FINALS = " ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ";
    //Two letters that make one
    var PAIRS = {
        "ㅗㅏ": "ㅘ", "ㅗㅐ": "ㅙ", "ㅗㅣ": "ㅚ", "ㅜㅓ": "ㅝ", "ㅜㅔ": "ㅞ", "ㅜㅣ": "ㅟ", "ㅡㅣ": "ㅢ",
        "ㄱㅅ": "ㄳ", "ㄴㅈ": "ㄵ", "ㄴㅎ": "ㄶ", "ㄹㄱ": "ㄺ", "ㄹㅁ": "ㄻ", "ㄹㅂ": "ㄼ", "ㄹㅅ": "ㄽ", "ㄹㅌ": "ㄾ",
        "ㄹㅍ": "ㄿ", "ㄹㅎ": "ㅀ", "ㅂㅅ": "ㅄ"
    };

    //By the place of the key, as Hangul is typed on every keyboard
    function letterOf(k) {
        if (k.combo || k.numpad) {
            return "";
        }
        var code = k.code || (k.kind === "letter" ? "Key" + k.char.toUpperCase() : "");
        return (k.shift && SHIFTED[code]) || LETTERS[code] || "";
    }

    function isVowel(letter) {
        return VOWELS.indexOf(letter) >= 0;
    }

    function joined(letters) {
        return letters.length > 1 ? PAIRS[letters.join("")] : letters[0];
    }

    //["ㄷ","ㅏ","ㄹ","ㄱ"] -> "닭". Null when they do not fit into one syllable.
    function compose(letters) {
        var at = 0, n = letters.length;
        if (n > 0 && !isVowel(letters[0])) {
            at = 1;
        }
        var from = at;
        while (at < n && isVowel(letters[at])) {
            at++;
        }
        var initial = from > 0 ? letters[0] : "", vowels = letters.slice(from, at), finals = letters.slice(at);
        var vowel = joined(vowels) || "", final = joined(finals) || "";
        if ((vowels.length > 0 && !vowel) || (finals.length > 0 && (!initial || !vowel || FINALS.indexOf(final || "-") < 0))) {
            return null;
        }
        if (!initial || !vowel) {
            return initial + vowel;
        }
        return String.fromCharCode(0xac00 + (INITIALS.indexOf(initial) * 21 + VOWELS.indexOf(vowel)) * 28 + Math.max(0, FINALS.indexOf(final || " ")));
    }

    /*
        The symbols of the Korean standard character set, by the consonant that
        opens them together with the Hanja key, as on Windows. Code points in
        hex, and ranges of them.
    */
    var SYMBOLS = {
        "ㄱ": "ff01 ff07 ff0c ff0e ff0f ff1a ff1b ff1f ff3e ff3f ff40 ff5c ffe3 3001 3002 b7 2025 2026 a8 3003 2015 2225 ff3c 223c b4 ff5e 2c7 2d8 2dd 2da 2d9 b8 2db a1 bf 2d0",
        "ㄴ": "ff02 ff08 ff09 ff3b ff3d ff5b ff5d 2018 2019 201c 201d 3014 3015 3008-3011",
        "ㄷ": "ff0b ff0d ff1c-ff1e b1 d7 f7 2260 2264 2265 221e 2234 2642 2640 2220 22a5 2312 2202 2207 2261 2252 226a 226b 221a 223d 221d 2235 222b 222c 2208 220b 2286 2287 2282 2283 222a 2229 2227 2228 ffe2 21d2 21d4 2200 2203 222e 2211 220f",
        "ㄹ": "ff04 ff05 ffe6 ff26 2032 2033 2103 212b ffe0 ffe1 ffe5 a4 2109 2030 20ac 3395-3397 2113 3398 33c4 33a3-33a6 3399-33a2 33ca 338d-338f 33cf 3388 3389 33c8 33a7 33a8 33b0-33b9 3380-3384 33ba-33bf 3390-3394 2126 33c0 33c1 338a-338c 33d6 33c5 33ad-33af 33db 33a9-33ac 33dd 33d0 33d3 33c3 33c9 33dc 33c6",
        "ㅁ": "ff03 ff06 ff0a ff20 a7 203b 2606 2605 25cb 25cf 25ce 25c7 25c6 25a1 25a0 25b3 25b2 25bd 25bc 2192 2190 2191 2193 2194 3013 25c1 25c0 25b7 25b6 2664 2660 2661 2665 2667 2663 2299 25c8 25a3 25d0 25d1 2592 25a4 25a5 25a8 25a7 25a6 25a9 2668 260f 260e 261c 261e b6 2020 2021 2195 2197 2199 2196 2198 266d 2669 266a 266c 327f 321c 2116 33c7 2122 33c2 33d8 2121 ae aa ba",
        "ㅂ": "2500 2502 250c 2510 2518 2514 251c 252c 2524 2534 253c 2501 2503 250f 2513 251b 2517 2523 2533 252b 253b 254b 2520 252f 2528 2537 253f 251d 2530 2525 2538 2542 2512 2511 251a 2519 2516 2515 250e 250d 251e 251f 2521 2522 2526 2527 2529 252a 252d 252e 2531 2532 2535 2536 2539 253a 253d 253e 2540 2541 2543-254a",
        "ㅅ": "3260-327b 3200-321b",
        "ㅇ": "24d0-24e9 2460-246e 249c-24b5 2474-2482",
        "ㅈ": "ff10-ff19 2170-2179 2160-2169",
        "ㅊ": "bd 2153 2154 bc be 215b-215e b9 b2 b3 2074 207f 2081-2084",
        "ㅋ": "3131-3163",
        "ㅌ": "3165-318e",
        "ㅍ": "ff21-ff3a ff41-ff5a",
        "ㅎ": "391-3a1 3a3-3a9 3b1-3c1 3c3-3c9",
        "ㄲ": "c6 d0 126 132 13f 141 d8 152 de 166 14a e6 111 f0 127 131 133 138 140 142 f8 153 df fe 167 14b 149",
        "ㄸ": "3041-3093",
        "ㅃ": "30a1-30f6",
        "ㅆ": "410-415 401 416-435 451 436-44f"
    };

    function symbolsOf(consonant) {
        var out = [];
        (SYMBOLS[consonant] || "").split(" ").filter(Boolean).forEach(function (part) {
            var ends = part.split("-").map(function (hex) { return parseInt(hex, 16); });
            for (var code = ends[0]; code <= (ends[1] || ends[0]); code++) {
                out.push(String.fromCharCode(code));
            }
        });
        return out;
    }

    /*
        The Hanja dictionary, loaded when the Hanja key is first pressed: most
        people never do. Lines of "reading, tab, hanja, tab, hanja ..." in
        order, searched as they are. A single character has its meanings
        behind it.
    */
    function Hanja(host) {
        this.host = host;
        this.data = null;
        this.promise = null;
    }

    //How many syllables the longest word has that is looked up
    Hanja.LONGEST = 12;

    Hanja.prototype.load = function () {
        var self = this;
        this.promise = this.promise || this.host.fetchText("dict/hanja.txt.gz").then(function (text) {
            self.data = text;
        }).catch(function (error) {
            //The next press tries again
            self.promise = null;
            throw error;
        });
        return this.promise;
    };

    Hanja.prototype.find = function (reading) {
        var data = this.data, low = 0, high = data.length;
        while (low < high) {
            var middle = (low + high) >> 1;
            var start = middle === 0 ? 0 : data.lastIndexOf("\n", middle - 1) + 1, end = data.indexOf("\n", middle);
            end = end < 0 ? data.length : end;
            var line = data.slice(start, end), tab = line.indexOf("\t"), word = tab < 0 ? line : line.slice(0, tab);
            if (word === reading) {
                return line.split("\t").slice(1).map(function (entry) {
                    return reading.length === 1 ? { text: entry[0], note: entry.slice(1) } : { text: entry, note: "" };
                });
            }
            if (word < reading) {
                low = end + 1;
            } else {
                high = start;
            }
        }
        return [];
    };

    //What the end of a text can be written as, the longest words first
    Hanja.prototype.endingsOf = function (text) {
        var out = [];
        for (var n = Math.min(text.length, Hanja.LONGEST); n > 0; n--) {
            var reading = text.slice(text.length - n);
            this.find(reading).forEach(function (found) {
                out.push({ text: found.text, note: found.note, reading: reading });
            });
        }
        return out;
    };

    var api = { compose: compose, letterOf: letterOf, isVowel: isVowel, symbolsOf: symbolsOf, Hanja: Hanja };
    global.KoreanHangul = api;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof window !== "undefined" ? window : globalThis);
