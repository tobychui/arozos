/*
    ArozOS input methods - core

    What every input method shares and the host needs to talk to it, without
    touching the page, so it also runs in the tests (node):

        ArozIME.register(id, module)   an input method announces itself
        ArozIME.normalizeKey(event)    a keyboard event as a plain key
        ArozIME.CandidateList          paging, grid and highlight
        ArozIME.Learned                words picked before, with a limit
        ArozIME.Hotkey                 parsing and matching the switch hotkey
        ArozIME.FULL_WIDTH             punctuation of Chinese modes

    See README.md in this folder for what an input method has to provide.
*/

(function (global) {
    "use strict";

    var modules = {};

    /*
        Keys

        {kind, char, code, shift, combo, ctrl, alt, meta, numpad, caps}
        kind   letter | digit | char | space | enter | escape | backspace |
               delete | tab | left | right | up | down | pageup | pagedown |
               home | end | function | shift | modifier | other
        char   what the key types, "" when nothing
        code   the physical key (KeyA, Digit1, ...), "" when unknown
        combo  Ctrl, Alt or Meta is held: a shortcut, not typing
        caps   Caps Lock is on
    */
    var KEY_KINDS = {
        "Enter": "enter", "Escape": "escape", "Esc": "escape", "Backspace": "backspace",
        "Delete": "delete", "Tab": "tab", "ArrowLeft": "left", "ArrowRight": "right",
        "ArrowUp": "up", "ArrowDown": "down", "PageUp": "pageup", "PageDown": "pagedown",
        "Home": "home", "End": "end", "Shift": "shift", "Control": "modifier",
        "Alt": "modifier", "Meta": "modifier", "AltGraph": "modifier", "CapsLock": "modifier",
        "Fn": "modifier", "OS": "modifier"
    };

    function normalizeKey(event) {
        var name = event.key || "";
        var code = event.code || "";
        var key = {
            kind: "other", char: "", code: code, name: name,
            shift: !!event.shiftKey, ctrl: !!event.ctrlKey, alt: !!event.altKey, meta: !!event.metaKey,
            combo: !!(event.ctrlKey || event.altKey || event.metaKey),
            numpad: /^Numpad/.test(code),
            caps: !!(event.getModifierState && event.getModifierState("CapsLock"))
        };
        if (KEY_KINDS[name]) {
            key.kind = KEY_KINDS[name];
        } else if (/^F\d{1,2}$/.test(name)) {
            key.kind = "function";
        } else if (name === " " || name === "Spacebar") {
            key.kind = "space";
            key.char = " ";
        } else if (name.length === 1) {
            key.char = name;
            if (/^[a-zA-Z]$/.test(name)) {
                key.kind = "letter";
            } else if (/^[0-9]$/.test(name)) {
                key.kind = "digit";
            } else {
                key.kind = "char";
            }
        }
        return key;
    }

    /*
        CandidateList: which candidate is highlighted and which are shown.

        Two shapes. A row (9 across, numbered) opens into a grid of rows with
        Down; a column (vertical) lists 9 one under another. Both page.
    */
    var PAGE_SIZE = 9;
    var GRID_ROWS = 8;

    function CandidateList(options) {
        options = options || {};
        this.vertical = !!options.vertical;
        this.items = [];
        this.reset();
    }

    CandidateList.prototype.reset = function () {
        this.active = 0;
        this.expanded = false;
        this.top = 0;
    };

    //New candidates: back to the first one, in a single page
    CandidateList.prototype.set = function (items) {
        this.items = items || [];
        this.reset();
    };

    CandidateList.prototype.move = function (to) {
        if (this.items.length > 0) {
            this.active = Math.min(this.items.length - 1, Math.max(0, to));
        }
    };

    //Highlight a candidate, scrolling the grid to its row
    CandidateList.prototype.gridMove = function (to) {
        this.move(to);
        var row = Math.floor(this.active / PAGE_SIZE);
        if (row < this.top) {
            this.top = row;
        } else if (row >= this.top + GRID_ROWS) {
            this.top = row - GRID_ROWS + 1;
        }
    };

    CandidateList.prototype.lastRow = function () {
        return Math.max(0, Math.floor((this.items.length - 1) / PAGE_SIZE));
    };

    CandidateList.prototype.gridPage = function (dir) {
        var row = Math.min(this.lastRow(), Math.max(0, Math.floor(this.active / PAGE_SIZE) + dir * GRID_ROWS));
        this.top = Math.min(Math.max(0, this.lastRow() - GRID_ROWS + 1), Math.max(0, this.top + dir * GRID_ROWS));
        this.gridMove(Math.min(this.items.length - 1, row * PAGE_SIZE + this.active % PAGE_SIZE));
    };

    CandidateList.prototype.expand = function (top) {
        this.expanded = true;
        this.top = top;
    };

    CandidateList.prototype.setExpanded = function (expanded) {
        if (this.vertical || this.items.length === 0 || expanded === this.expanded) {
            return;
        }
        this.expanded = expanded;
        this.top = Math.floor(this.active / PAGE_SIZE);
    };

    //Turn a page (a screenful of rows in the grid)
    CandidateList.prototype.turnPage = function (dir) {
        if (this.expanded) {
            this.gridPage(dir);
        } else {
            this.move(Math.floor(this.active / PAGE_SIZE) * PAGE_SIZE + dir * PAGE_SIZE);
        }
    };

    //The candidate digit d (1-9) stands for, or -1
    CandidateList.prototype.indexOfDigit = function (d) {
        var index = Math.floor(this.active / PAGE_SIZE) * PAGE_SIZE + d - 1;
        return d >= 1 && d <= PAGE_SIZE && index < this.items.length ? index : -1;
    };

    /*
        The keys that move the highlight: arrows, Tab, page keys and - =.
        Returns true when the key was one of them.
    */
    CandidateList.prototype.key = function (k) {
        var n = this.items.length;
        if (n === 0) {
            return false;
        }
        var a = this.active, row = Math.floor(a / PAGE_SIZE);
        switch (k.kind) {
            case "tab":
                this[this.expanded ? "gridMove" : "move"](a + (k.shift ? -1 : 1));
                return true;
            case "pageup":
                this.turnPage(-1);
                return true;
            case "pagedown":
                this.turnPage(1);
                return true;
            case "char":
                if (k.char === "-" || k.char === "=") {
                    this.turnPage(k.char === "=" ? 1 : -1);
                    return true;
                }
                return false;
            case "left":
            case "right":
                if (this.vertical) {
                    this.turnPage(k.kind === "right" ? 1 : -1);
                } else if (k.kind === "left") {
                    this[this.expanded ? "gridMove" : "move"](a - 1);
                } else if (this.expanded) {
                    this.gridMove(a + 1);
                } else if (a % PAGE_SIZE === PAGE_SIZE - 1 && a + 1 < n) {
                    //Past the end of the row, the window opens into rows
                    this.expand(row);
                    this.gridMove(a + 1);
                } else {
                    this.move(a + 1);
                }
                return true;
            case "up":
            case "down":
                if (this.vertical) {
                    //Round and round, as lists of this shape do
                    this.active = (a + (k.kind === "down" ? 1 : n - 1)) % n;
                } else if (k.kind === "down") {
                    if (row < this.lastRow()) {
                        if (!this.expanded) {
                            this.expand(row);
                        }
                        this.gridMove(Math.min(a + PAGE_SIZE, n - 1));
                    }
                } else if (row === 0) {
                    //Up from the first row closes the grid
                    this.expanded = false;
                } else {
                    if (!this.expanded) {
                        this.expand(row - 1);
                    }
                    this.gridMove(a - PAGE_SIZE);
                }
                return true;
        }
        return false;
    };

    //What the window shows of the list
    CandidateList.prototype.view = function () {
        var n = this.items.length;
        var row = Math.floor(this.active / PAGE_SIZE);
        var view = {
            items: [], offset: 0, highlight: -1, vertical: this.vertical, expanded: false,
            columns: PAGE_SIZE, page: row + 1, pages: Math.max(1, Math.ceil(n / PAGE_SIZE)),
            total: n
        };
        if (n === 0) {
            return view;
        }
        var start = row * PAGE_SIZE, end = Math.min(n, start + PAGE_SIZE);
        if (this.expanded) {
            var top = Math.min(Math.max(this.top, row - GRID_ROWS + 1), row);
            start = top * PAGE_SIZE;
            end = Math.min(n, (top + GRID_ROWS) * PAGE_SIZE);
            view.expanded = true;
        }
        view.items = this.items.slice(start, end);
        view.offset = start;
        view.highlight = this.active - start;
        return view;
    };

    /*
        Learned: words picked before and how often, the most picked ones kept.
        Kept per user on the server, see host.js.
    */
    function Learned(data, limit) {
        this.limit = limit || 3000;
        this.version = 0;
        this.dirty = false;
        this.load(data);
    }

    Learned.prototype.load = function (data) {
        this.words = new Map();
        var self = this;
        Object.keys(data || {}).forEach(function (word) {
            var times = Number(data[word]);
            if (times > 0 && isFinite(times)) {
                self.words.set(word, times);
            }
        });
        this.version++;
    };

    Learned.prototype.get = function (word) {
        return this.words.get(word) || 0;
    };

    Learned.prototype.add = function (word) {
        if (!word) {
            return;
        }
        this.words.set(word, this.get(word) + 1);
        if (this.words.size > this.limit) {
            //Drop a tenth at once, so a full list is not sorted at every word
            var entries = Array.from(this.words.entries());
            entries.sort(function (a, b) { return b[1] - a[1] || (a[0] < b[0] ? -1 : 1); });
            this.words = new Map(entries.slice(0, Math.floor(this.limit * 0.9)));
            this.words.set(word, this.words.get(word) || 1);
        }
        this.version++;
        this.dirty = true;
    };

    Learned.prototype.toJSON = function () {
        var out = {};
        this.words.forEach(function (times, word) {
            out[word] = times;
        });
        return out;
    };

    /*
        Hotkey: "Ctrl+Space", "Alt+Shift+KeyK" or only modifiers
        ("Ctrl+Shift"), which work when they are let go with no other key
        pressed in between. The key is a KeyboardEvent.code, so it is the same
        key on every keyboard layout.
    */
    var MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"];

    function parseHotkey(text) {
        var hotkey = { Ctrl: false, Alt: false, Shift: false, Meta: false, code: "" };
        var parts = String(text || "").split("+");
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i].trim();
            if (MODIFIERS.indexOf(part) >= 0) {
                hotkey[part] = true;
            } else if (/^[A-Za-z][A-Za-z0-9]*$/.test(part) && hotkey.code === "") {
                hotkey.code = part;
            } else {
                return null;
            }
        }
        var held = MODIFIERS.filter(function (m) { return hotkey[m]; });
        if (hotkey.code === "") {
            return held.length >= 2 ? hotkey : null;
        }
        //A bare key, or one with Shift only, would make it impossible to type it
        var typing = /^(Key|Digit|Numpad|Space$|Enter$|Backspace$|Tab$|Escape$|Arrow|Minus$|Equal$|Bracket|Semicolon$|Quote$|Comma$|Period$|Slash$|Backslash$|Backquote$)/;
        if (typing.test(hotkey.code) && !hotkey.Ctrl && !hotkey.Alt && !hotkey.Meta) {
            return null;
        }
        return hotkey;
    }

    function hotkeyText(hotkey) {
        if (!hotkey) {
            return "";
        }
        var parts = MODIFIERS.filter(function (m) { return hotkey[m]; });
        if (hotkey.code) {
            parts.push(hotkey.code);
        }
        return parts.join("+");
    }

    //A hotkey as people read it: "Ctrl + Space", "Alt + K"
    var KEY_NAMES = {
        Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";",
        Quote: "'", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", ArrowLeft: "Left",
        ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down"
    };

    function hotkeyLabel(text, mac) {
        var hotkey = parseHotkey(text);
        if (!hotkey) {
            return "";
        }
        var parts = MODIFIERS.filter(function (m) { return hotkey[m]; }).map(function (m) {
            if (mac) {
                return { Ctrl: "Control", Alt: "Option", Shift: "Shift", Meta: "Command" }[m];
            }
            return m === "Meta" ? "Win" : m;
        });
        if (hotkey.code) {
            parts.push(KEY_NAMES[hotkey.code] || hotkey.code.replace(/^(Key|Digit)/, "").replace(/^Numpad/, "Num "));
        }
        return parts.join(" + ");
    }

    //Watches key events for the hotkey. down() / up() say whether it fired.
    function HotkeyWatcher(text) {
        this.set(text);
    }

    HotkeyWatcher.prototype.set = function (text) {
        this.hotkey = parseHotkey(text);
        this.armed = false;
    };

    function modifiersMatch(hotkey, event) {
        return hotkey.Ctrl === !!event.ctrlKey && hotkey.Alt === !!event.altKey &&
            hotkey.Shift === !!event.shiftKey && hotkey.Meta === !!event.metaKey;
    }

    HotkeyWatcher.prototype.down = function (event) {
        var h = this.hotkey;
        if (!h) {
            return false;
        }
        if (h.code) {
            return !event.repeat && event.code === h.code && modifiersMatch(h, event);
        }
        var isModifier = /^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(event.code || event.key || "") ||
            /^(Control|Alt|Shift|Meta)$/.test(event.key || "");
        this.armed = isModifier && modifiersMatch(h, event);
        return false;
    };

    HotkeyWatcher.prototype.up = function () {
        var fired = this.armed;
        this.armed = false;
        return fired;
    };

    HotkeyWatcher.prototype.cancel = function () {
        this.armed = false;
    };

    //Punctuation typed in Chinese mode, and the full width mark it becomes
    var FULL_WIDTH = {
        ",": "，", ".": "。", "?": "？", "!": "！", ":": "：", ";": "；",
        "(": "（", ")": "）", "[": "「", "]": "」", "{": "『", "}": "』",
        "<": "《", ">": "》", "~": "～", "\\": "、"
    };

    var ArozIME = global.ArozIME || {};
    ArozIME.PAGE_SIZE = PAGE_SIZE;
    ArozIME.GRID_ROWS = GRID_ROWS;
    ArozIME.FULL_WIDTH = FULL_WIDTH;
    ArozIME.normalizeKey = normalizeKey;
    ArozIME.CandidateList = CandidateList;
    ArozIME.Learned = Learned;
    ArozIME.HotkeyWatcher = HotkeyWatcher;
    ArozIME.parseHotkey = parseHotkey;
    ArozIME.hotkeyText = hotkeyText;
    ArozIME.hotkeyLabel = hotkeyLabel;
    /*
        Tells every other open page of this browser that the settings are new,
        and which input method (id) has to forget its learned words. The host
        hears of it through the storage event.
    */
    ArozIME.CHANGED = "arozos-ime-changed";
    ArozIME.settingsChanged = function (forget) {
        try {
            localStorage.setItem(ArozIME.CHANGED, JSON.stringify({ ts: Date.now(), forget: forget || "" }));
        } catch (e) {
            //Without storage the other pages see them after a reload
        }
    };
    ArozIME.register = function (id, module) {
        modules[id] = module;
    };
    ArozIME.module = function (id) {
        return modules[id] || null;
    };
    global.ArozIME = ArozIME;

    if (typeof module !== "undefined" && module.exports) {
        module.exports = ArozIME;
    }
})(typeof window !== "undefined" ? window : globalThis);
