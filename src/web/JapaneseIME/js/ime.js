/*
    Japanese IME - keys in, text out

    Types like the Japanese input method of a Mac: letters become kana, or the
    keys type kana directly as printed on Japanese keyboards, and the
    sentence turns into kanji while typing (live conversion). Space opens the
    choices of a clause, the arrows go to the next clause and with Shift make it
    longer or shorter, Enter finishes. Tab or Down go to the suggestions.
    See script/ime/README.md for the interface.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var node = typeof require !== "undefined";
    var Kana = global.JapaneseKana || (node ? require("./kana.js") : null);
    var api = global.JapaneseEngine || (node ? require("./engine.js") : null);

    //Marks typed in Japanese, the first of each is the usual one
    var MARKS = {
        ",": "、，,", ".": "。．.", "/": "・／/…", "-": "ー－-〜—", "[": "「『（【〈《［[", "]": "」』）】〉》］]",
        "~": "〜～~", "!": "！!", "?": "？?", "(": "（(「【", ")": "）)」】", ":": "：:", ";": "；;", "{": "『｛{", "}": "』｝}",
        "<": "＜<〈《", ">": "＞>〉》", "&": "＆&", "+": "＋+", "=": "＝=≠≒", "*": "＊*×※", "\"": "”\"“", "'": "’'‘", "\\": "￥\\＼¥",
        "_": "＿_"
    };
    var ALTERNATIVES = {};
    Object.keys(MARKS).forEach(function (key) {
        Array.from(MARKS[key]).forEach(function (mark) { ALTERNATIVES[mark] = ALTERNATIVES[mark] || Array.from(MARKS[key]); });
    });
    //How many suggestions show while typing, and after how many kana
    var PREDICTIONS = 6, PREDICT_FROM = 2;

    //Keys of Japanese keyboards that switch between Japanese and English
    var TO_ENGLISH = { Lang2: true, Eisu: true };
    var TO_JAPANESE = { Lang1: true, KanaMode: true, HiraganaKatakana: true };
    var TOGGLE = { ZenkakuHankaku: true, Zenkaku: true, Hankaku: true };

    //The other ways to write a clause, with the keys for them
    var FORMS = {
        F6: "hiragana", F7: "katakana", F8: "halfKatakana", F9: "fullLatin", F10: "latin",
        KeyJ: "hiragana", KeyK: "katakana", Semicolon: "halfKatakana", KeyL: "fullLatin", Quote: "latin"
    };

    function form(units, name) {
        var text = units.map(function (u) { return u.text; }).join("");
        switch (name) {
            case "hiragana":
                return Kana.hiragana(text);
            case "katakana":
                return Kana.katakana(text);
            case "halfKatakana":
                return Kana.halfWidth(Kana.halfKatakana(text));
        }
        var latin = units.map(function (u) { return u.typed; }).join("");
        return name === "fullLatin" ? Kana.fullWidth(latin) : latin;
    }

    function Session(engine, options, learned) {
        this.engine = engine;
        this.learned = learned || new IME.Learned();
        engine.setLearned(this.learned);
        this.list = new IME.CandidateList({ vertical: true });
        this.direct = false;
        this.left = 0;              //class of the word before, for what is typed next
        this.clear();
        this.setOptions(options);
    }

    Session.prototype.setOptions = function (options) {
        options = options || {};
        this.options = {
            kana: options.input === "kana",
            live: options.live !== false,
            predictions: options.predictions !== false,
            fullWidth: options.fullWidth !== false,
            fullSpace: options.fullSpace !== false
        };
        if (!this.clauses) {
            this.refresh();
        }
    };

    Session.prototype.clear = function () {
        this.units = [];            //what was typed: {text, typed, literal}
        this.cursor = 0;
        this.pending = "";          //letters that are not a kana yet
        this.kanaView = false;      //show the kana, not the live conversion
        this.live = [];             //the live conversion, as clauses
        this.clauses = null;        //the clauses while choosing between candidates
        this.active = 0;
        this.focused = false;       //the keys are in the suggestions
        this.list.set([]);
    };

    Session.prototype.reset = function () {
        this.clear();
        this.left = 0;
    };

    Session.prototype.composing = function () {
        return this.units.length > 0 || this.pending !== "";
    };

    /*
        Typing
    */

    //After every change: the live conversion and the suggestions
    Session.prototype.refresh = function () {
        this.clauses = null;
        this.focused = false;
        this.list.set([]);
        this.live = this.options.live && !this.kanaView ? this.engine.convert(this.units, { left: this.left }) : [];
        if (this.options.predictions && this.cursor === this.units.length) {
            this.list.set(this.predictions());
        }
    };

    //Suggestions that go on from everything typed, or from its last clause
    Session.prototype.predictions = function () {
        var units = this.units, engine = this.engine, waiting = this.pending[0], out = [];
        function next(kana) {
            return Kana.romajiOf(kana)[0] === waiting;
        }
        function from(start) {
            var part = units.slice(start);
            if (part.length < PREDICT_FROM || part.some(function (u) { return api.kindOf(u) !== "kana"; })) {
                return [];
            }
            return engine.predict(part.map(function (u) { return u.text; }).join(""), PREDICTIONS, waiting ? next : null).map(function (p) {
                p.from = start;
                return p;
            });
        }
        //A capital means a word in letters: offer it as it was typed
        if (/[A-Z]/.test(units.map(function (u) { return u.typed; }).join("")) && !waiting) {
            out.push({ text: form(units, "latin"), from: 0, literal: true });
        }
        out = out.concat(from(0));
        var last = this.live[this.live.length - 1];
        if (out.length === 0 && last && last.from > 0) {
            out = from(last.from);
        }
        return out;
    };

    Session.prototype.insert = function (units) {
        var self = this;
        units.forEach(function (unit) {
            self.units.splice(self.cursor, 0, unit);
            self.cursor++;
        });
    };

    Session.prototype.finishPending = function () {
        if (this.pending !== "") {
            this.insert(Kana.finish(this.pending));
            this.pending = "";
        }
    };

    Session.prototype.typeLetter = function (letter) {
        var fed = Kana.feed(this.pending, letter);
        this.insert(fed.units);
        this.pending = fed.pending;
        if (this.cursor === this.units.length) {
            this.kanaView = false;
        }
        this.refresh();
    };

    Session.prototype.typeLiteral = function (char, typed) {
        this.finishPending();
        this.insert([{ text: char, typed: typed || char, literal: char !== "ー" }]);
        if (this.cursor === this.units.length) {
            this.kanaView = false;
        }
        this.refresh();
    };

    //A key with a kana on it. ゛ and ゜ change the kana before them.
    Session.prototype.typeKana = function (kana, k) {
        this.finishPending();
        var last = this.units[this.cursor - 1], typed = k.char.toLowerCase();
        var changed = /[゛゜]/.test(kana) && last && !last.literal ? Kana.voiced(last.text, kana) : "";
        if (changed) {
            this.units[this.cursor - 1] = { text: changed, typed: last.typed + typed };
        } else {
            this.insert([{ text: kana, typed: typed, literal: /[゛゜「」、。・]/.test(kana) }]);
        }
        if (this.cursor === this.units.length) {
            this.kanaView = false;
        }
        this.refresh();
    };

    //The mark a key types; after digits and letters the plain one (3.5, 03-12)
    Session.prototype.markOf = function (char) {
        var before = this.pending === "" ? this.units[this.cursor - 1] : null;
        var kind = before ? api.kindOf(before) : "";
        var plain = kind === "latin" || kind === "number" || (this.units.length === 0 && this.pending === "" && this.left === this.engine.numberContext());
        if (!this.options.fullWidth || (plain && /[-,.\/:_&+*'=]/.test(char))) {
            return char;
        }
        return MARKS[char] ? MARKS[char][0] : char;
    };

    //The live conversion as shown: a last clause of one kana is still kana
    Session.prototype.liveText = function () {
        var units = this.units, live = this.live;
        if (live.length === 0) {
            return units.map(function (u) { return u.text; }).join("");
        }
        return live.map(function (c, i) {
            return i === live.length - 1 && c.to - c.from === 1 ? units[c.from].text : c.text;
        }).join("");
    };

    /*
        Clauses
    */

    Session.prototype.startClauses = function () {
        this.finishPending();
        this.clauses = this.engine.convert(this.units, { left: this.left });
        this.active = 0;
        this.focused = false;
        this.list.set([]);
    };

    Session.prototype.leaveClauses = function () {
        this.clauses = null;
        this.kanaView = true;
        this.cursor = this.units.length;
        this.refresh();
    };

    Session.prototype.wordBefore = function (index) {
        var words = index > 0 ? this.clauses[index - 1].words : null;
        return words && words.length > 0 ? words[words.length - 1].right : index > 0 ? 0 : this.left;
    };

    Session.prototype.wordAfter = function (index) {
        var next = this.clauses[index + 1];
        return next && next.words.length > 0 ? next.words[0].left : 0;
    };

    //Every way to write a clause: the likeliest, then the plain forms of it
    Session.prototype.candidatesOf = function (index) {
        var clause = this.clauses[index], units = this.units.slice(clause.from, clause.to);
        var text = units.map(function (u) { return u.text; }).join("");
        var items = [], seen = new Set();
        function add(item, at) {
            if (item.text && !seen.has(item.text)) {
                seen.add(item.text);
                items.splice(at === undefined ? items.length : Math.min(at, items.length), 0, item);
            }
        }
        add({ text: clause.text, words: clause.words });
        if (units.length === 1 && ALTERNATIVES[text]) {
            ALTERNATIVES[text].forEach(function (mark) { add({ text: mark, words: [] }); });
        } else {
            this.engine.candidates(this.units, clause.from, clause.to, this.wordBefore(index), this.wordAfter(index)).forEach(function (c) { add(c); });
        }
        var digits = /^\d+/.exec(text);
        if (digits) {
            var rest = clause.text.replace(/^\d+/, "");
            [Kana.fullWidth(digits[0]), Kana.kanjiNumber(digits[0]), Number(digits[0]).toLocaleString("en-US")].forEach(function (n) {
                add({ text: n && n + rest, words: [] });
            });
        }
        if (units.some(function (u) { return api.kindOf(u) === "kana"; })) {
            add({ text: form(units, "hiragana"), words: [], note: "ひらがな" }, 7);
            add({ text: form(units, "katakana"), words: [], note: "カタカナ" }, 8);
            add({ text: form(units, "halfKatakana"), words: [], note: "半角カナ" });
        }
        add({ text: form(units, "latin"), words: [], note: "半角英字" });
        add({ text: form(units, "fullLatin"), words: [], note: "全角英字" });
        return items;
    };

    Session.prototype.openList = function () {
        this.list.set(this.candidatesOf(this.active));
    };

    //Writes the clause at the highlight
    Session.prototype.take = function (item) {
        var clause = this.clauses[this.active];
        clause.chosen = clause.chosen || item.text !== clause.text;
        clause.text = item.text;
        clause.words = item.words;
    };

    Session.prototype.step = function (by) {
        var list = this.list, n = list.items.length;
        if (n === 0) {
            this.openList();
            list.move(0);
            return;
        }
        list.move((list.active + by + n) % n);
        this.take(list.items[list.active]);
    };

    Session.prototype.moveClause = function (by) {
        this.list.set([]);
        this.active = (this.active + by + this.clauses.length) % this.clauses.length;
    };

    //Moves the end of the clause; what comes after it is converted again
    Session.prototype.resize = function (by) {
        var clause = this.clauses[this.active], to = clause.to + by, engine = this.engine;
        this.list.set([]);
        if (to <= clause.from || to > this.units.length) {
            return;
        }
        var left = this.wordBefore(this.active);
        var best = engine.ways(this.units, clause.from, to, left, 0, 1)[0];
        var changed = { from: clause.from, to: to, text: best.text, words: best.words, chosen: true };
        var right = best.words.length > 0 ? best.words[best.words.length - 1].right : 0;
        this.clauses = this.clauses.slice(0, this.active).concat([changed], engine.convert(this.units, { from: to, left: right }));
    };

    //F6 to F10 and their Ctrl keys: the clause, or all that is being typed
    Session.prototype.applyForm = function (name) {
        if (!this.clauses) {
            this.finishPending();
            this.clauses = [{ from: 0, to: this.units.length, text: "", words: [] }];
            this.active = 0;
        }
        this.list.set([]);
        var clause = this.clauses[this.active];
        this.take({ text: form(this.units.slice(clause.from, clause.to), name), words: [] });
    };

    /*
        Finishing
    */

    //Remembers the words that were chosen, not the ones that came by themselves
    Session.prototype.learn = function (clause) {
        var units = this.units, learned = this.learned, dict = this.engine.dict;
        if (!clause.chosen) {
            return;
        }
        var kana = units.slice(clause.from, clause.to);
        if (clause.words.length === 0) {
            if (kana.every(function (u) { return api.kindOf(u) === "kana"; }) && !/^[\x00-\x7f]*$/.test(clause.text)) {
                learned.add(kana.map(function (u) { return u.text; }).join("") + "|" + clause.text);
            }
            return;
        }
        clause.words.forEach(function (word) {
            if (!word.plain && (clause.words.length === 1 || dict.leftClass[word.left] === api.CONTENT)) {
                learned.add(word.reading + "|" + word.text);
            }
        });
    };

    Session.prototype.finish = function () {
        var text, words;
        if (this.clauses) {
            this.clauses.forEach(this.learn, this);
            text = this.clauses.map(function (c) { return c.text; }).join("");
            words = this.clauses[this.clauses.length - 1].words;
        } else {
            if (this.pending !== "") {
                this.finishPending();
                this.live = this.options.live && !this.kanaView ? this.engine.convert(this.units, { left: this.left }) : [];
            }
            text = this.liveText();
            words = this.live.length > 0 ? this.live[this.live.length - 1].words : [];
        }
        this.clear();
        this.left = words && words.length > 0 ? words[words.length - 1].right : 0;
        return text;
    };

    Session.prototype.flush = function () {
        var text = this.composing() ? this.finish() : "";
        this.reset();
        return text;
    };

    Session.prototype.toggleDirect = function () {
        var text = this.flush();
        this.direct = !this.direct;
        return text;
    };

    /*
        Keys
    */

    Session.prototype.key = function (k) {
        var name = TO_ENGLISH[k.code] || TO_ENGLISH[k.name] ? "english" :
            TO_JAPANESE[k.code] || TO_JAPANESE[k.name] ? "japanese" : TOGGLE[k.name] ? "toggle" : "";
        if (name) {
            var change = name === "toggle" || this.direct !== (name === "english");
            return { eat: true, commit: change ? this.toggleDirect() : "", mode: change };
        }
        if (this.direct || k.kind === "shift" || k.kind === "modifier") {
            return {};
        }
        //The digits choose while there is a list to choose from
        var picking = this.focused || (this.clauses && this.list.items.length > 0);
        var kana = this.options.kana && !(picking && k.kind === "digit") ? Kana.keyOf(k) : "";
        if (kana) {
            return this.kanaKey(kana, k);
        }
        if (!this.composing()) {
            return this.idleKey(k);
        }
        var formName = FORMS[k.kind === "function" ? k.name : k.ctrl && !k.alt && !k.meta && !k.shift ? k.code : ""];
        if (formName) {
            this.applyForm(formName);
            return { eat: true };
        }
        if (k.combo) {
            return {};
        }
        return this.clauses ? this.clauseKey(k) : this.typingKey(k);
    };

    Session.prototype.kanaKey = function (kana, k) {
        var text = this.clauses ? this.finish() : "";
        if (!this.composing() && /[「」、。・]/.test(kana)) {
            this.left = 0;
            return { eat: true, commit: text + kana };
        }
        this.typeKana(kana, k);
        return { eat: true, commit: text };
    };

    Session.prototype.idleKey = function (k) {
        if (k.combo || k.numpad) {
            this.left = 0;
            return {};
        }
        switch (k.kind) {
            case "letter":
                if (k.shift || k.caps) {
                    this.typeLiteral(k.char);
                } else {
                    this.typeLetter(k.char.toLowerCase());
                }
                return { eat: true };
            case "digit":
                this.left = this.engine.numberContext();
                return {};
            case "space":
                this.left = 0;
                //Shift gives the space of the other width
                return this.options.fullSpace !== k.shift ? { eat: true, commit: "\u3000" } : {};
            case "char":
                var mark = this.markOf(k.char);
                this.left = mark === k.char ? this.left : 0;
                return mark === k.char ? {} : { eat: true, commit: mark };
        }
        this.left = 0;
        return {};
    };

    Session.prototype.typingKey = function (k) {
        if (this.focused) {
            var action = this.suggestionKey(k);
            if (action) {
                return action;
            }
        }
        switch (k.kind) {
            case "letter":
                if (k.shift || k.caps) {
                    this.typeLiteral(k.char);
                } else {
                    this.typeLetter(k.char.toLowerCase());
                }
                return { eat: true };
            case "digit":
                this.typeLiteral(k.char);
                return { eat: true };
            case "char":
                if (k.char === "'" && this.pending === "n") {
                    this.typeLetter("'");
                } else {
                    this.typeLiteral(this.markOf(k.char), k.char);
                }
                return { eat: true };
            case "space":
                this.startClauses();
                if (this.options.live) {
                    this.openList();
                }
                return { eat: true };
            case "enter":
                return { eat: true, commit: this.finish() };
            case "escape":
                if (this.options.live && !this.kanaView && this.live.length > 0) {
                    this.kanaView = true;
                    this.refresh();
                } else {
                    this.clear();
                }
                return { eat: true };
            case "backspace":
                if (this.pending !== "") {
                    this.pending = this.pending.slice(0, -1);
                } else if (this.cursor > 0) {
                    this.units.splice(--this.cursor, 1);
                    this.retype();
                }
                this.refresh();
                return { eat: true };
            case "delete":
                if (this.pending === "" && this.cursor < this.units.length) {
                    this.units.splice(this.cursor, 1);
                    this.retype();
                    this.refresh();
                }
                return { eat: true };
            case "left":
            case "right":
                if (k.shift || (this.options.live && !this.kanaView)) {
                    //To the clauses, at the last one
                    this.startClauses();
                    this.active = this.clauses.length - 1;
                    if (k.shift) {
                        this.active = 0;
                        this.resize(k.kind === "right" ? 1 : -1);
                    }
                    return { eat: true };
                }
                return this.moveCursor(this.cursor + (k.kind === "right" ? 1 : -1));
            case "home":
                return this.moveCursor(0);
            case "end":
                return this.moveCursor(this.units.length);
            case "down":
            case "tab":
                if (this.list.items.length > 0) {
                    this.focused = true;
                } else if (k.kind === "down") {
                    this.startClauses();
                    this.openList();
                }
                return { eat: true };
            case "up":
            case "pageup":
            case "pagedown":
                return { eat: true };
        }
        //Another key: the text stays as it is, then the key does its work
        return { eat: true, commit: this.flush(), replay: true };
    };

    Session.prototype.moveCursor = function (to) {
        this.finishPending();
        this.kanaView = true;
        this.cursor = Math.max(0, Math.min(this.units.length, to));
        this.refresh();
        return { eat: true };
    };

    //A kana that lost the rest of its syllable is typed on its own again
    Session.prototype.retype = function () {
        var units = this.units;
        units.forEach(function (unit, i) {
            var next = units[i + 1];
            if (!unit.literal && (unit.typed === "" ? !units[i - 1] || units[i - 1].literal : /[aiueo]$/.test(unit.typed) && unit.typed.length > 1 && !(next && next.typed === ""))) {
                unit.typed = Kana.romajiOf(unit.text);
            }
        });
    };

    //Keys while the suggestions are open; null when the key goes on typing
    Session.prototype.suggestionKey = function (k) {
        var list = this.list;
        switch (k.kind) {
            case "digit":
                return { eat: true, commit: this.pick(list.indexOfDigit(Number(k.char))) };
            case "enter":
                return { eat: true, commit: this.pick(list.active) };
            case "space":
                list.move((list.active + 1) % list.items.length);
                return { eat: true };
            case "up":
                if (list.active === 0) {
                    this.focused = false;
                    return { eat: true };
                }
                break;
            case "escape":
                this.focused = false;
                return { eat: true };
        }
        if (k.kind !== "char" && list.key(k)) {
            return { eat: true };
        }
        this.focused = false;
        return null;
    };

    Session.prototype.clauseKey = function (k) {
        var list = this.list;
        switch (k.kind) {
            case "space":
            case "tab":
                this.step(k.shift ? -1 : 1);
                return { eat: true };
            case "down":
                this.step(1);
                return { eat: true };
            case "up":
                this.step(-1);
                return { eat: true };
            case "pageup":
            case "pagedown":
                if (list.items.length > 0) {
                    list.turnPage(k.kind === "pagedown" ? 1 : -1);
                    this.take(list.items[list.active]);
                }
                return { eat: true };
            case "left":
            case "right":
                if (k.shift) {
                    this.resize(k.kind === "right" ? 1 : -1);
                } else {
                    this.moveClause(k.kind === "right" ? 1 : -1);
                }
                return { eat: true };
            case "home":
            case "end":
                this.list.set([]);
                this.active = k.kind === "home" ? 0 : this.clauses.length - 1;
                return { eat: true };
            case "enter":
                return { eat: true, commit: this.finish() };
            case "escape":
            case "backspace":
            case "delete":
                if (list.items.length > 0 && k.kind === "escape") {
                    list.set([]);
                } else {
                    this.leaveClauses();
                }
                return { eat: true };
            case "digit":
                if (list.items.length > 0) {
                    return { eat: true, commit: this.pick(list.indexOfDigit(Number(k.char))) };
                }
                break;
        }
        //Typing on finishes the sentence and begins the next one
        var text = this.finish();
        if (/^(letter|digit|char)$/.test(k.kind)) {
            var action = this.idleKey(k);
            return { eat: true, commit: text + (action.commit || ""), replay: !action.eat };
        }
        return { eat: true, commit: text, replay: true };
    };

    Session.prototype.pick = function (index) {
        var item = this.list.items[index];
        if (!item) {
            return "";
        }
        if (!this.clauses) {
            return this.pickSuggestion(item);
        }
        this.take(item);
        this.clauses[this.active].chosen = true;
        this.list.set([]);
        if (this.clauses.length === 1) {
            return this.finish();
        }
        this.active = Math.min(this.active + 1, this.clauses.length - 1);
        return "";
    };

    Session.prototype.pickSuggestion = function (item) {
        var before = this.live.filter(function (c) { return c.to <= item.from; }).map(function (c) { return c.text; }).join("");
        if (!item.literal) {
            this.learned.add(item.reading + "|" + item.text);
        }
        this.clear();
        this.left = item.right || 0;
        return before + item.text;
    };

    Session.prototype.view = function () {
        if (!this.composing()) {
            return null;
        }
        var view = this.list.view(), self = this;
        view.inline = true;
        view.preedit = [];
        view.caret = -1;
        function push(text, kind) {
            if (text) {
                view.preedit.push({ text: text, kind: kind });
            }
        }
        if (this.clauses) {
            this.clauses.forEach(function (c, i) { push(c.text, i === self.active ? "active" : "text"); });
        } else if (this.cursor === this.units.length) {
            push(this.liveText(), "text");
            push(Kana.pendingText(this.pending), "raw");
            view.caret = view.preedit.reduce(function (sum, p) { return sum + p.text.length; }, 0);
        } else {
            var kana = this.units.map(function (u) { return u.text; });
            push(kana.slice(0, this.cursor).join(""), "text");
            push(Kana.pendingText(this.pending), "raw");
            view.caret = view.preedit.reduce(function (sum, p) { return sum + p.text.length; }, 0);
            push(kana.slice(this.cursor).join(""), "text");
        }
        //Suggestions are there to be seen, and get numbers once the keys are in them
        view.numbered = !!this.clauses || this.focused;
        view.suggestions = !this.clauses;
        if (!view.numbered) {
            view.highlight = -1;
        }
        view.items = view.items.map(function (c) { return { text: c.text, note: c.note || "" }; });
        return view;
    };

    var module_ = {
        load: function (host) {
            var dict = new api.Dictionary();
            return host.fetchBytes("dict/japanese.bin.gz").then(function (data) {
                return host.slice(dict.parse(data));
            }).then(function () { return new api.Engine(dict); });
        },
        createSession: function (engine, options, learned) {
            return new Session(engine, options, learned);
        }
    };

    if (IME) {
        IME.register("japanese", module_);
    }
    if (typeof module !== "undefined" && module.exports) {
        module.exports = module_;
    }
})(typeof window !== "undefined" ? window : globalThis);
