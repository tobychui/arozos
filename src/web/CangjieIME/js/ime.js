/*
    Cangjie IME and Quick IME - keys in, text out

    Letters collect as roots in the candidate window. Space, Enter or a digit
    picks; the arrows, - and = move; Shift+Enter keeps the letters; Esc drops
    them. Punctuation picks the highlighted character and becomes full width.

    Cangjie   up to five letters, and * for the ones not known
    Quick     the first and the last letter. The next letter after them picks
              the highlighted character and starts the next one

    See script/ime/README.md for the interface.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var api = global.CangjieEngine || (typeof require !== "undefined" ? require("./engine.js") : null);

    var KINDS = {
        cangjie: { letters: 5, wildcard: true, learn: false },
        quick: { letters: 2, wildcard: false, learn: true }
    };

    function Session(kind, dict, options, learned) {
        this.kind = KINDS[kind];
        this.look = dict[kind].bind(dict);
        this.learned = learned || new IME.Learned();
        this.list = new IME.CandidateList();
        this.direct = false;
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
            version: options.version === "5" ? "5" : "3",
            fullWidth: options.fullWidth !== false,
            spacePages: !!options.spacePages,
            learn: options.learn === undefined ? this.kind.learn : !!options.learn
        };
        this.refresh();
    };

    /*
        Characters picked before move up, step by step: one pick halves the
        way to the front, so a slip does not turn the list upside down.
    */
    Session.prototype.ranked = function (items) {
        var learned = this.learned;
        if (!this.options.learn || !items.some(function (item) { return learned.get(item.text) > 0; })) {
            return items;
        }
        return items.map(function (item, i) {
            return { item: item, at: (i + 1) / (1 + learned.get(item.text)) };
        }).sort(function (a, b) { return a.at - b.at; }).map(function (entry) { return entry.item; });
    };

    Session.prototype.refresh = function () {
        this.list.set(this.comp === "" ? [] : this.ranked(this.look(this.comp, this.options.version)));
    };

    Session.prototype.setComp = function (comp) {
        this.comp = comp;
        this.refresh();
    };

    Session.prototype.reset = function () {
        this.setComp("");
        this.lastDigit = false;
        this.afterLatin = false;
    };

    Session.prototype.composing = function () {
        return this.comp !== "";
    };

    //Half a code is no text: it goes when the focus moves
    Session.prototype.flush = function () {
        this.reset();
        return "";
    };

    //Shift after some letters: they were meant to be English
    Session.prototype.toggleDirect = function () {
        var text = this.comp;
        this.reset();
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
                this.setComp(k.char);
                return { eat: true };
            }
            if (k.kind === "letter") {
                //A capital, or a letter right after one (Hello), types an English word
                this.afterLatin = true;
                this.lastDigit = false;
                return {};
            }
            if (k.kind === "char" && this.options.fullWidth) {
                var full = IME.FULL_WIDTH[k.char];
                if (full && !(this.lastDigit && /[.,:]/.test(k.char))) {
                    this.lastDigit = false;
                    this.afterLatin = false;
                    return { eat: true, commit: full };
                }
            }
        }
        this.lastDigit = k.kind === "digit" && !k.combo;
        this.afterLatin = this.afterLatin && k.combo;
        return {};
    };

    Session.prototype.composingKey = function (k) {
        var list = this.list, none = list.items.length === 0;
        if (k.kind === "shift" || k.kind === "modifier" || k.combo) {
            //A shortcut goes to the page, and the letters wait
            return {};
        }
        switch (k.kind) {
            case "letter":
                return this.letter(k.char.toLowerCase());
            case "digit":
                return this.pickAction(list.indexOfDigit(Number(k.char)));
            case "space":
                //A wrong code stays to be corrected
                if (this.options.spacePages && list.items.length > IME.PAGE_SIZE) {
                    this.turnRound();
                    return { eat: true };
                }
                return this.pickAction(list.active);
            case "enter":
                return k.shift || none ? this.commitLetters() : this.pickAction(list.active);
            case "escape":
                if (list.expanded) {
                    list.expanded = false;
                } else {
                    this.setComp("");
                }
                return { eat: true };
            case "backspace":
                this.setComp(this.comp.slice(0, -1));
                return { eat: true };
            case "home":
            case "end":
            case "delete":
                //The caret moves away: the letters go, the key does its work
                this.setComp("");
                return { eat: true, replay: true };
            case "function":
            case "other":
                return {};
        }
        if (this.kind.wildcard && k.char === api.WILDCARD) {
            if (this.comp.indexOf(api.WILDCARD) < 0 && this.comp.length < this.kind.letters) {
                this.setComp(this.comp + api.WILDCARD);
            }
            return { eat: true };
        }
        if (list.key(k)) {
            return { eat: true };
        }
        if (k.kind !== "char" || none || k.char === "-" || k.char === "=") {
            return { eat: true };
        }
        //A mark picks the highlighted character and follows it
        var mark = this.options.fullWidth ? IME.FULL_WIDTH[k.char] || k.char : k.char;
        return { eat: true, commit: this.pick(list.active) + mark };
    };

    Session.prototype.letter = function (char) {
        if (this.comp.length < this.kind.letters) {
            this.setComp(this.comp + char);
            return { eat: true };
        }
        //Cangjie knows no sixth letter. After a Quick code the next one starts
        if (this.kind.wildcard || this.list.items.length === 0) {
            return { eat: true };
        }
        var text = this.pick(this.list.active);
        this.setComp(char);
        return { eat: true, commit: text };
    };

    //The next page, and after the last one the first again
    Session.prototype.turnRound = function () {
        var list = this.list, before = list.active;
        list.turnPage(1);
        var size = IME.PAGE_SIZE;
        if (Math.floor(list.active / size) === Math.floor(before / size)) {
            list.gridMove(0);
        }
    };

    Session.prototype.commitLetters = function () {
        var text = this.comp;
        this.setComp("");
        //Letters kept as typed are an English word: the next letters carry it on
        this.afterLatin = true;
        return { eat: true, commit: text };
    };

    Session.prototype.pickAction = function (index) {
        return { eat: true, commit: this.pick(index) };
    };

    Session.prototype.pick = function (index) {
        var item = this.list.items[index];
        if (!item) {
            return "";
        }
        if (this.options.learn) {
            this.learned.add(item.text);
        }
        this.setComp("");
        return item.text;
    };

    Session.prototype.view = function () {
        if (this.comp === "") {
            return null;
        }
        var view = this.list.view();
        view.preedit = [{ text: api.rootsOf(this.comp), kind: "raw" }];
        view.numbered = true;
        view.items = view.items.map(function (item) {
            return { text: item.text, note: item.code ? api.rootsOf(item.code) : "" };
        });
        return view;
    };

    //Both input methods read the same file, once in a page
    var loading = null;

    function load(host) {
        loading = loading || host.fetchText("dict/cangjie.txt.gz").then(function (text) {
            var dict = new api.Dictionary();
            return host.slice(dict.parse(text)).then(function () { return dict; });
        });
        loading.catch(function () { loading = null; });
        return loading;
    }

    var methods = global.CangjieMethods;
    if (!methods) {
        methods = {};
        Object.keys(KINDS).forEach(function (kind) {
            methods[kind] = {
                load: load,
                createSession: function (dict, options, learned) { return new Session(kind, dict, options, learned); }
            };
        });
        global.CangjieMethods = methods;
    }
    if (IME) {
        Object.keys(methods).forEach(function (kind) { IME.register(kind, methods[kind]); });
    }
    if (typeof module !== "undefined" && module.exports) {
        module.exports = methods;
    }
})(typeof window !== "undefined" ? window : globalThis);
