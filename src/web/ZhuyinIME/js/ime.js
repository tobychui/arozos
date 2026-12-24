/*
    Zhuyin IME - keys in, text out

    Types like the Zhuyin input method of Windows: symbols make a syllable, a
    tone key (or Space for the first tone) ends it, and the syllables turn
    into the likeliest sentence while typing. The arrows move in it, Down or
    Space open the choices for the word at the cursor, Enter finishes.
    See script/ime/README.md for the interface.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var api = global.ZhuyinEngine || (typeof require !== "undefined" ? require("./engine.js") : null);

    //A sentence longer than this gives its first words to the page on its own
    var LONGEST = 40, KEEP = 24;

    //What Shift and the keys without a symbol type; the first is the usual one
    var MARKS = {
        "<": "，〈《︿︽", ">": "。．〉》﹀︾", "?": "？", "!": "！", ":": "：", "\"": "；", "'": "、",
        "[": "「『《〔｛〈【〖", "]": "」』》〕｝〉】〗", "{": "『《〔｛〈【〖", "}": "』》〕｝〉】〗",
        "(": "（", ")": "）", "~": "～", "@": "＠", "#": "＃", "$": "＄", "%": "％", "^": ["……", "︿"], "&": "＆",
        "*": "＊×", "+": "＋", "=": "＝≠≒", "_": ["——", "…", "－", "＿"], "|": "｜", "\\": "＼／、", "-": "－—", ",": "，", ".": "。",
        ";": "；", "/": "／"
    };
    //More symbols, opened with the key left of 1
    var SYMBOL_LIST = "，、。．；：？！…—～「」『』（）《》〈〉【】〔〕｛｝※§〃○●◎△▽▲▼☆★◇◆□■→←↑↓℃±×÷≠≒≦≧∞√㊣①②③④⑤⑥⑦⑧⑨⑩";

    function choicesOf(key) {
        return MARKS[key] ? Array.from(MARKS[key]) : null;
    }

    function Session(dict, options, learned) {
        this.dict = dict;
        this.learned = learned || new IME.Learned();
        this.list = new IME.CandidateList({ vertical: true });
        this.direct = false;
        this.clear();
        this.setOptions(options);
    }

    Session.prototype.setOptions = function (options) {
        options = options || {};
        this.options = {
            layout: api.LAYOUTS[options.layout] ? options.layout : "standard",
            fullWidth: options.fullWidth !== false,
            spacePicks: options.spacePicks !== false
        };
    };

    Session.prototype.clear = function () {
        this.units = [];                    //{syllable, fixed} or {mark, choices}
        this.path = [];                     //the words they make
        this.cursor = 0;
        this.reading = ["", "", "", ""];    //initial, medial, final and tone being typed
        this.list.set([]);
    };

    Session.prototype.reset = Session.prototype.clear;

    Session.prototype.composing = function () {
        return this.units.length > 0 || this.reading.join("") !== "";
    };

    Session.prototype.refresh = function () {
        var learned = this.learned;
        this.path = api.convert(this.dict, this.units, function (word) { return learned.get(word); });
        this.list.set([]);
    };

    Session.prototype.text = function () {
        return this.path.map(function (w) { return w.text; }).join("");
    };

    //Everything as it stands, a syllable without its tone as symbols
    Session.prototype.flush = function () {
        this.insertReading();
        var text = this.text();
        this.clear();
        return text;
    };

    Session.prototype.toggleDirect = function () {
        var text = this.flush();
        this.direct = !this.direct;
        return text;
    };

    Session.prototype.insert = function (unit) {
        this.units.splice(this.cursor, 0, unit);
        this.cursor++;
        this.refresh();
    };

    Session.prototype.insertReading = function () {
        var self = this, symbols = this.reading.join("");
        this.reading = ["", "", "", ""];
        Array.from(symbols).forEach(function (symbol) { self.insert({ mark: symbol }); });
    };

    //A long sentence gives up its first words, unless they are being edited
    Session.prototype.overflow = function () {
        var out = "";
        while (this.units.length > KEEP && this.path.length > 1 && this.cursor === this.units.length) {
            var word = this.path.shift();
            out += word.text;
            this.units.splice(0, word.length);
            this.cursor -= word.length;
            this.path.forEach(function (w) { w.start -= word.length; });
        }
        return out;
    };

    Session.prototype.key = function (k) {
        if (this.direct || k.kind === "shift" || k.kind === "modifier" || k.combo) {
            return {};
        }
        if (this.list.items.length > 0) {
            var picked = this.listKey(k);
            if (picked) {
                return picked;
            }
        }
        var action = this.typingKey(k);
        if (action.eat && !action.commit && this.units.length > LONGEST) {
            action.commit = this.overflow();
        }
        return action;
    };

    //Keys while the choices are open; null when the key closes them and types
    Session.prototype.listKey = function (k) {
        switch (k.kind) {
            case "digit":
                return this.pickAction(this.list.indexOfDigit(Number(k.char)));
            case "enter":
                return this.pickAction(this.list.active);
            case "space":
                if (this.list.view().page === this.list.view().pages) {
                    this.list.move(0);
                } else {
                    this.list.turnPage(1);
                }
                return { eat: true };
            case "escape":
            case "backspace":
                this.list.set([]);
                return { eat: true };
        }
        //- and = are symbols of some layouts, so only the other keys turn pages
        if (k.kind !== "char" && this.list.key(k)) {
            return { eat: true };
        }
        this.list.set([]);
        return null;
    };

    Session.prototype.typingKey = function (k) {
        var pending = this.reading.join("") !== "";
        var composing = this.composing();
        switch (k.kind) {
            case "space":
                if (pending) {
                    this.finishSyllable("");
                    return { eat: true };
                }
                if (!composing) {
                    return {};
                }
                if (this.options.spacePicks) {
                    this.openChoices();
                } else {
                    this.insert({ mark: " " });
                }
                return { eat: true };
            case "enter":
                return composing ? { eat: true, commit: this.flush() } : {};
            case "escape":
                if (!composing) {
                    return {};
                }
                if (pending) {
                    this.reading = ["", "", "", ""];
                } else {
                    this.clear();
                }
                return { eat: true };
            case "backspace":
                return this.erase(pending, composing);
            case "delete":
                if (composing && !pending && this.cursor < this.units.length) {
                    this.units.splice(this.cursor, 1);
                    this.refresh();
                }
                return composing ? { eat: true } : {};
            case "left":
            case "right":
            case "home":
            case "end":
                if (composing && !pending) {
                    var to = { left: this.cursor - 1, right: this.cursor + 1, home: 0, end: this.units.length }[k.kind];
                    this.cursor = Math.max(0, Math.min(this.units.length, to));
                }
                return composing ? { eat: true } : {};
            case "down":
            case "up":
                if (composing && !pending) {
                    this.openChoices();
                }
                return composing ? { eat: true } : {};
            case "tab":
            case "pageup":
            case "pagedown":
                return composing ? { eat: true } : {};
            case "letter":
            case "digit":
            case "char":
                return this.symbolKey(k, composing);
        }
        //Another key: the sentence stays as it is, then the key does its work
        return composing ? { eat: true, commit: this.flush(), replay: true } : {};
    };

    Session.prototype.erase = function (pending, composing) {
        if (pending) {
            for (var i = 3; i >= 0; i--) {
                if (this.reading[i]) {
                    this.reading[i] = "";
                    break;
                }
            }
        } else if (this.cursor > 0) {
            this.cursor--;
            this.units.splice(this.cursor, 1);
            this.refresh();
        }
        return composing ? { eat: true } : {};
    };

    Session.prototype.symbolKey = function (k, composing) {
        var key = api.usKey(k);
        //Capitals and the number pad are typed as they are
        if (k.numpad || k.caps || (k.kind === "letter" && k.shift)) {
            if (!composing) {
                return {};
            }
            this.insertReading();
            this.insert({ mark: k.char });
            return { eat: true };
        }
        var symbol = k.shift ? null : api.symbolOf(this.options.layout, key);
        if (symbol) {
            if (symbol.place === 3) {
                if (this.reading.join("") !== "") {
                    this.finishSyllable(symbol.symbol);
                }
            } else {
                this.reading[symbol.place] = symbol.symbol;
                this.reading[3] = "";
            }
            return { eat: true };
        }
        if (k.char === "`") {
            return this.symbolMenu();
        }
        var choices = this.options.fullWidth ? choicesOf(k.char) : null;
        if (choices || composing) {
            this.insertReading();
            this.insert(choices ? { mark: choices[0], choices: choices } : { mark: k.char });
            //A mark on its own needs no Enter
            return composing ? { eat: true } : { eat: true, commit: this.flush() };
        }
        return {};
    };

    //Ends the syllable if there is such a one, else leaves it to be corrected
    Session.prototype.finishSyllable = function (tone) {
        var name = this.reading.slice(0, 3).join("") + tone;
        var syllable = this.dict.syllables.get(name);
        if (syllable && this.dict.words(syllable)) {
            this.reading = ["", "", "", ""];
            this.insert({ syllable: syllable });
        } else {
            this.reading[3] = tone;
        }
    };

    Session.prototype.symbolMenu = function () {
        this.insertReading();
        this.insert({ mark: "…", choices: Array.from(SYMBOL_LIST) });
        this.openChoices();
        return { eat: true };
    };

    /*
        The words that could stand at the cursor: those that start there, or at
        the end of the sentence those that end there, longest first.
    */
    Session.prototype.openChoices = function () {
        var n = this.units.length, atEnd = this.cursor === n;
        var anchor = atEnd ? n - 1 : this.cursor;
        if (n === 0) {
            return;
        }
        if (this.units[anchor].mark) {
            var choices = this.units[anchor].choices || [this.units[anchor].mark];
            this.list.set(choices.map(function (c) { return { text: c, start: anchor, length: 1 }; }));
            this.showCurrent(anchor);
            return;
        }
        var first = anchor, last = anchor;
        while (atEnd && first > 0 && !this.units[first - 1].mark) {
            first--;
        }
        while (!atEnd && last < n - 1 && !this.units[last + 1].mark) {
            last++;
        }
        var self = this, items = [], learned = function (word) { return self.learned.get(word); };
        var text = this.path.map(function (w) { return w.chars; }).reduce(function (a, b) { return a.concat(b); }, []);
        for (var len = Math.min(last - first + 1, this.dict.longest); len > 0; len--) {
            var start = atEnd ? n - len : anchor;
            var reading = this.units.slice(start, start + len).map(function (u) { return u.syllable; }).join("");
            (api.ranked(this.dict, reading, start > 0 ? text[start - 1] : "", learned) || []).forEach(function (word) {
                items.push({ text: word.text, chars: word.chars, start: start, length: len });
            });
        }
        this.list.set(items);
        this.showCurrent(anchor);
    };

    //Highlights the word that is there now
    Session.prototype.showCurrent = function (anchor) {
        var now = this.path.find(function (w) { return w.start <= anchor && anchor < w.start + w.length; });
        var at = this.list.items.findIndex(function (c) { return now && c.start === now.start && c.length === now.length && c.text === now.text; });
        if (at > 0) {
            this.list.move(at);
        }
    };

    Session.prototype.pickAction = function (index) {
        return { eat: true, commit: this.pick(index) };
    };

    Session.prototype.pick = function (index) {
        var c = this.list.items[index];
        if (!c) {
            return "";
        }
        if (!c.chars) {
            this.units[c.start].mark = c.text;
        } else {
            var before = c.start > 0 ? this.text0(c.start - 1) : "";
            for (var i = 0; i < c.length; i++) {
                this.units[c.start + i].fixed = c.chars[i];
            }
            if (c.length > 1) {
                this.learned.add(c.text);
            } else if (before) {
                this.learned.add(before + c.text);
            }
        }
        this.cursor = c.start + c.length;
        this.refresh();
        //A mark opened from an empty line needs no Enter
        return this.units.length === 1 && !c.chars ? this.flush() : "";
    };

    //The character at a place of the sentence
    Session.prototype.text0 = function (at) {
        var word = this.path.find(function (w) { return w.start <= at && at < w.start + w.length; });
        return word ? word.chars[at - word.start] || "" : "";
    };

    Session.prototype.view = function () {
        if (!this.composing()) {
            return null;
        }
        var view = this.list.view(), self = this, cursor = this.cursor, reading = this.reading.join("");
        var open = this.list.items[this.list.active];
        view.inline = true;
        view.preedit = [];
        view.caret = 0;
        function push(text, kind) {
            if (text) {
                view.preedit.push({ text: text, kind: kind });
            }
        }
        this.path.forEach(function (word) {
            var active = open && open.start < word.start + word.length && word.start < open.start + open.length;
            var kind = active ? "active" : "text";
            var split = cursor - word.start;
            if (split > 0 && split < word.length) {
                //The cursor is inside this word
                push(word.chars.slice(0, split).join(""), kind);
                mark();
                push(word.chars.slice(split).join(""), kind);
            } else {
                if (split === 0) {
                    mark();
                }
                push(word.text, kind);
            }
        });
        if (cursor === this.units.length) {
            mark();
        }
        function mark() {
            push(reading, "raw");
            view.caret = view.preedit.reduce(function (sum, p) { return sum + p.text.length; }, 0);
        }
        view.numbered = true;
        view.items = view.items.map(function (c) {
            return { text: c.text, note: "" };
        });
        return view;
    };

    var module_ = {
        load: function (host) {
            var dict = new api.Dictionary();
            return host.fetchText("dict/zhuyin.txt.gz").then(function (text) {
                return host.slice(dict.parse(text));
            }).then(function () { return dict; });
        },
        createSession: function (dict, options, learned) {
            return new Session(dict, options, learned);
        }
    };

    if (IME) {
        IME.register("zhuyin", module_);
    }
    if (typeof module !== "undefined" && module.exports) {
        module.exports = module_;
    }
})(typeof window !== "undefined" ? window : globalThis);
