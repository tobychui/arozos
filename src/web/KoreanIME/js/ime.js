/*
    Korean IME - keys in, text out

    Letters become syllables while typing, and a syllable goes into the text as
    soon as the next one begins. There is nothing to choose, except after the
    Hanja key: the word in front of the caret in Hanja, or symbols after a
    single consonant. See script/ime/README.md for the interface.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var node = typeof require !== "undefined";
    var api = global.KoreanHangul || (node ? require("./hangul.js") : null);

    //Keys of Korean keyboards. Without them the right Alt and the right Ctrl
    //key are in their place.
    var KEYS = { Lang1: "mode", HangulMode: "mode", Lang2: "hanja", HanjaMode: "hanja" };
    var RIGHT_KEYS = { AltRight: "mode", ControlRight: "hanja" };

    function Session(hanja, options, learned) {
        this.hanja = hanja;
        this.learned = learned || new IME.Learned();
        this.words = new IME.CandidateList({ vertical: true });
        this.symbols = new IME.CandidateList();
        this.list = this.words;
        this.direct = false;
        this.clear();
        this.setOptions(options);
    }

    Session.prototype.setOptions = function (options) {
        options = options || {};
        this.form = /^(both|reading)$/.test(options.hanjaForm) ? options.hanjaForm : "hanja";
        this.taps = options.rightKeys === false ? {} : RIGHT_KEYS;
    };

    Session.prototype.clear = function () {
        this.typed = [];            //the letters of the syllable being typed
        this.choice = null;         //{word, inText}: Hanja or symbols to choose from, inText: the field can be changed
        this.list.set([]);
    };

    Session.prototype.reset = Session.prototype.clear;

    Session.prototype.composing = function () {
        return this.typed.length > 0 || this.choice !== null;
    };

    //Ends the syllable and returns it
    Session.prototype.flush = function () {
        var text = api.compose(this.typed);
        this.clear();
        return text;
    };

    Session.prototype.toggleDirect = function () {
        var text = this.flush();
        this.direct = !this.direct;
        return text;
    };

    //Adds a letter and returns what it finished
    Session.prototype.add = function (letter) {
        var letters = this.typed.concat(letter), last = this.typed[this.typed.length - 1];
        if (api.compose(letters) !== null) {
            this.typed = letters;
            return "";
        }
        //A vowel takes the consonant before it into its own syllable: 달 + ㄱ + ㅣ is 달기
        var moved = api.isVowel(letter) && this.typed.length > 1 && !api.isVowel(last) ? [last] : [];
        var text = api.compose(this.typed.slice(0, this.typed.length - moved.length));
        this.typed = moved.concat(letter);
        return text;
    };

    Session.prototype.key = function (k) {
        var special = k.kind === "tap" ? this.taps[k.code] : KEYS[k.code] || KEYS[k.name];
        if (special === "mode") {
            return { eat: true, commit: this.toggleDirect(), mode: true };
        }
        if (this.direct || (!special && (k.kind === "shift" || k.kind === "modifier" || k.kind === "tap"))) {
            return {};
        }
        if (special || (k.name === "F9" && !k.combo && !k.shift)) {
            var text = this.choice ? this.closeList() : this.openList(k);
            return text === null ? { eat: !!special } : { eat: true, commit: text };
        }
        if (this.choice) {
            var action = this.choiceKey(k);
            if (action) {
                return action;
            }
            this.closeList();
        }
        var letter = api.letterOf(k);
        if (letter) {
            return { eat: true, commit: this.add(letter) };
        }
        if (this.typed.length === 0) {
            return {};
        }
        if (k.kind === "backspace" && !k.combo) {
            this.typed.pop();
            return { eat: true };
        }
        //Everything else ends the syllable and then does its work
        return { eat: true, commit: this.flush(), replay: true };
    };

    /*
        Hanja and symbols
    */

    //Returns what to insert, or null when there is nothing to choose.
    //k.before() is the text in front of the caret, or null when it cannot be replaced.
    Session.prototype.openList = function (k) {
        var syllable = api.compose(this.typed), self = this;
        var symbols = this.typed.length === 1 ? api.symbolsOf(syllable) : [];
        if (symbols.length > 0) {
            this.choice = { word: syllable };
            this.list = this.symbols;
            this.list.set(symbols.map(function (symbol) { return { text: symbol, note: "", reading: "" }; }));
            this.list.setExpanded(true);
            return "";
        }
        if (syllable && !/[가-힣]/.test(syllable)) {
            return null;
        }
        var before = k.before ? k.before() : null;
        var word = /[가-힣]*$/.exec(before || "")[0] + syllable;
        if (!word) {
            return null;
        }
        //In the text before it is replaced, so that undo brings it back
        var text = before === null ? "" : syllable;
        if (text) {
            this.typed = [];
        }
        var choice = this.choice = { word: word, inText: before !== null };
        this.list = this.words;
        if (this.hanja.data !== null) {
            this.fillList();
            return text;
        }
        this.hanja.load().then(function () {
            if (self.choice === choice) {
                self.fillList();
            }
        }, function (error) {
            console.error("[IME] korean", error);
            if (self.choice === choice) {
                self.closeList();
            }
        }).then(function () {
            if (self.hanja.host.refresh) {
                self.hanja.host.refresh();
            }
        });
        return text;
    };

    //Words picked before come first, among those just as long
    Session.prototype.fillList = function () {
        var learned = this.learned;
        function times(item) {
            return learned.get(item.reading + "|" + item.text);
        }
        var items = this.hanja.endingsOf(this.choice.word);
        items.sort(function (a, b) { return b.reading.length - a.reading.length || times(b) - times(a); });
        this.list.set(items);
        if (items.length === 0) {
            this.closeList();
        }
    };

    Session.prototype.closeList = function () {
        this.choice = null;
        this.list.set([]);
        return "";
    };

    Session.prototype.choiceKey = function (k) {
        if (k.combo) {
            return null;
        }
        switch (k.kind) {
            case "digit":
                return this.take(this.list.indexOfDigit(Number(k.char)));
            case "enter":
            case "space":
                return this.take(this.list.active);
            case "escape":
            case "backspace":
                this.closeList();
                return { eat: true };
        }
        return this.list.key(k) ? { eat: true } : null;
    };

    Session.prototype.take = function (index) {
        var item = this.list.items[index];
        if (!item) {
            return { eat: true };
        }
        var action = { eat: true, commit: item.text }, reading = item.reading;
        if (reading) {
            this.learned.add(reading + "|" + item.text);
            if (this.form !== "hanja") {
                action.commit = this.form === "both" ? item.text + "(" + reading + ")" : reading + "(" + item.text + ")";
            }
            if (this.choice.inText) {
                action.replace = reading;
            }
        }
        this.clear();
        return action;
    };

    Session.prototype.pick = function (index) {
        return this.choice ? this.take(index) : "";
    };

    Session.prototype.view = function () {
        if (!this.composing()) {
            return null;
        }
        var view = this.list.view(), syllable = api.compose(this.typed);
        //The syllable is drawn in the text; a word that is there already, over the list
        view.inline = syllable !== "";
        view.preedit = [{ text: syllable || this.choice.word, kind: this.choice && syllable ? "active" : "text" }];
        view.caret = this.choice ? -1 : syllable.length;
        view.numbered = this.choice !== null;
        view.items = view.items.map(function (item) {
            return { text: item.text, note: item.note || (item.reading && item.reading.length > 1 ? item.reading : "") };
        });
        return view;
    };

    var module_ = {
        load: function (host) {
            return Promise.resolve(new api.Hanja(host));
        },
        createSession: function (hanja, options, learned) {
            return new Session(hanja, options, learned);
        }
    };

    if (IME) {
        IME.register("korean", module_);
    }
    if (typeof module !== "undefined" && module.exports) {
        module.exports = module_;
    }
})(typeof window !== "undefined" ? window : globalThis);
