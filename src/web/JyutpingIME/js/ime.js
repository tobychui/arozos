/*
    Jyutping IME - keys in, text out

    The typing behaviour of the Cantonese input tool by Alan Yeung, as in
    Yueping IME: letters collect in the candidate window; Space, Enter or a
    digit picks; the arrows, - and = move; Shift+Enter keeps the letters; Esc
    drops them. Punctuation converts everything and becomes full width.
    See script/ime/README.md for the interface.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var api = global.JyutpingEngine || (typeof require !== "undefined" ? require("./engine.js") : null);

    //How much text before the composition is kept as context
    var CONTEXT_LENGTH = 8;

    function Session(engine, options, learned) {
        this.engine = engine;
        this.learned = learned || new IME.Learned();
        this.list = new IME.CandidateList();
        this.direct = false;
        this.context = "";
        //The last key typed was a digit, so . , : stay half width (3.14, 12:30)
        this.lastDigit = false;
        //The last thing typed was a Latin letter: lowercase letters carry on that word
        this.afterLatin = false;
        this.comp = "";
        this.setOptions(options);
    }

    Session.prototype.setOptions = function (options) {
        options = options || {};
        this.options = {
            scheme: options.scheme || "auto",
            fullWidth: options.fullWidth !== false,
            toneDigits: !!options.toneDigits,
            showReading: options.showReading !== false
        };
        this.refresh();
    };

    Session.prototype.convertOptions = function () {
        var learned = this.learned;
        return {
            scheme: this.options.scheme,
            context: this.context,
            learned: function (word) { return learned.get(word); }
        };
    };

    //New letters, new candidates: names typed in letters, the sentence, then words
    Session.prototype.refresh = function () {
        if (this.comp === "") {
            this.list.set([]);
            return;
        }
        var c = this.engine.convert(this.comp, this.convertOptions());
        var dict = this.engine.dict;
        this.list.set(c.names.concat(c.sentence ? [Object.assign({ sentence: true }, c.sentence)] : [], c.candidates));
        this.list.items.forEach(function (item) {
            item.reading = item.reading || dict.readingOf(item.text);
        });
    };

    Session.prototype.clear = function () {
        this.comp = "";
        this.refresh();
    };

    Session.prototype.reset = function () {
        this.clear();
        this.context = "";
        this.lastDigit = false;
        this.afterLatin = false;
    };

    Session.prototype.pushContext = function (text) {
        this.context = Array.from(this.context + text).slice(-CONTEXT_LENGTH).join("");
    };

    Session.prototype.composing = function () {
        return this.comp !== "";
    };

    //The letters end where they are, as typed. For a lost focus or mode change.
    Session.prototype.flush = function () {
        var text = this.comp;
        this.reset();
        return text;
    };

    Session.prototype.toggleDirect = function () {
        var text = this.flush();
        this.direct = !this.direct;
        return text;
    };

    Session.prototype.key = function (k) {
        if (this.direct) {
            return {};
        }
        return this.comp === "" ? this.idleKey(k) : this.composingKey(k);
    };

    Session.prototype.idleKey = function (k) {
        if (k.kind === "shift" || k.kind === "modifier") {
            return {};
        }
        if (!k.combo) {
            if (k.kind === "letter" && !k.shift && /[a-z]/.test(k.char) && !this.afterLatin) {
                this.lastDigit = false;
                this.append(k.char);
                return { eat: true };
            }
            if (k.kind === "letter") {
                //A capital, or a letter right after one (Hello), types an English word
                this.afterLatin = true;
                this.lastDigit = false;
                this.context = "";
                return {};
            }
            if (k.kind === "char" && this.options.fullWidth) {
                var full = IME.FULL_WIDTH[k.char];
                if (full && !(this.lastDigit && /[.,:]/.test(k.char))) {
                    this.lastDigit = false;
                    this.afterLatin = false;
                    this.pushContext(full);
                    return { eat: true, commit: full };
                }
            }
        }
        //Anything else goes to the page, and the text before the next word is
        //no longer known
        this.lastDigit = k.kind === "digit" && !k.combo;
        this.afterLatin = this.afterLatin && k.combo;
        this.context = "";
        return {};
    };

    Session.prototype.append = function (char) {
        this.comp += char;
        this.refresh();
    };

    Session.prototype.composingKey = function (k) {
        var list = this.list;
        if (k.kind === "shift" || k.kind === "modifier" || k.combo) {
            //A shortcut goes to the page, and the letters wait
            return {};
        }
        var none = list.items.length === 0;
        switch (k.kind) {
            case "letter":
                this.append(k.char.toLowerCase());
                return { eat: true };
            case "digit":
                //In the grid a digit always picks
                if (this.options.toneDigits && !list.expanded && /[1-6]/.test(k.char) && /[a-z]$/.test(this.comp)) {
                    this.append(k.char);
                    return { eat: true };
                }
                return this.pickAction(list.indexOfDigit(Number(k.char)));
            case "space":
                return none ? this.commitRaw(" ", false) : this.pickAction(list.active);
            case "enter":
                return k.shift || none ? this.commitRaw("", false) : this.pickAction(list.active);
            case "escape":
                if (list.expanded) {
                    list.expanded = false;
                } else {
                    this.clear();
                }
                return { eat: true };
            case "backspace":
                this.comp = this.comp.slice(0, -1);
                this.refresh();
                return { eat: true };
            case "char":
                if (k.char === "'") {
                    this.append("'");
                    return { eat: true };
                }
                break;
        }
        if (list.key(k)) {
            return { eat: true };
        }
        if (/^(left|right|up|down|tab|pageup|pagedown)$/.test(k.kind) || k.char === "-" || k.char === "=") {
            return { eat: true };
        }
        if (k.kind === "char" && IME.FULL_WIDTH[k.char]) {
            //Punctuation ends the sentence: all of it converted, then the mark
            var mark = this.options.fullWidth ? IME.FULL_WIDTH[k.char] : k.char;
            var text = this.engine.convertAll(this.comp, this.convertOptions()) + mark;
            this.clear();
            this.pushContext(text);
            return { eat: true, commit: text };
        }
        //Another key: the letters stay as typed, then the key does its work
        return this.commitRaw("", true);
    };

    Session.prototype.commitRaw = function (after, replay) {
        var text = this.comp + after;
        this.clear();
        this.context = "";
        //Letters kept as typed are an English word: the next letters carry it on
        this.afterLatin = after === "" && !replay;
        return { eat: true, commit: text, replay: replay };
    };

    Session.prototype.pickAction = function (index) {
        return { eat: true, commit: this.pick(index) };
    };

    //Picks a candidate; what it did not use of the letters stays
    Session.prototype.pick = function (index) {
        var c = this.list.items[index];
        if (!c) {
            return "";
        }
        var learned = this.learned;
        c.words.forEach(function (word) { learned.add(word); });
        this.pushContext(c.text);
        this.comp = Array.from(this.comp).slice(c.consumed).join("").replace(/^'+/, "");
        this.refresh();
        return c.text;
    };

    //The reading differs from the letters it stands for: worth pointing out
    function differs(item, typed) {
        var letters = typed.slice(0, item.consumed);
        return /\d/.test(letters) ? item.reading.replace(/ /g, "") !== letters.replace(/'/g, "") && item.fuzzy : item.fuzzy;
    }

    Session.prototype.view = function () {
        if (this.comp === "") {
            return null;
        }
        var typed = this.comp, show = this.options.showReading;
        var view = this.list.view();
        view.preedit = [{ text: typed, kind: "raw" }];
        view.numbered = true;
        view.items = view.items.map(function (item) {
            return {
                text: item.text,
                note: show ? item.reading : "",
                warn: show && differs(item, typed),
                badge: item.sentence ? "句" : ""
            };
        });
        return view;
    };

    var module_ = {
        //load({fetchText, slice}) -> Promise of what createSession needs
        load: function (host) {
            var dict = new api.Dictionary();
            return host.fetchText("dict/cantonese-dict.txt.gz").then(function (text) {
                return host.slice(dict.parse(text));
            }).then(function () {
                return host.fetchText("dict/cantonese-streets.txt.gz");
            }).then(function (text) {
                return host.slice(dict.parse(text));
            }).then(function () {
                var engine = new api.Engine(dict);
                engine.configure("auto", api.ALL_FUZZY);
                return engine;
            });
        },
        createSession: function (engine, options, learned) {
            return new Session(engine, options, learned);
        }
    };

    if (IME) {
        IME.register("jyutping", module_);
    }
    if (typeof module !== "undefined" && module.exports) {
        module.exports = module_;
    }
})(typeof window !== "undefined" ? window : globalThis);
