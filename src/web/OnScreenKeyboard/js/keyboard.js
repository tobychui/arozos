/*
    On Screen Keyboard - layouts and user interface

    Draws the compact and full layouts, keeps the modifier state and hands
    every key press to onscreenkeyboard.js, which types it into the focused
    text field.
*/

(function () {
    var COMPACT_SIZE = [780, 330];
    var FULL_SIZE = [1080, 380];
    var LAYOUT_STORE_KEY = "arozos_osk_layout";
    var REPEAT_DELAY = 420;
    var REPEAT_INTERVAL = 55;

    var ICONS = {
        backspace: '<path d="M9 6h11v12H9l-6-6z"/><path d="M12 9.5l5 5M17 9.5l-5 5"/>',
        enter: '<path d="M19 6v6H6"/><path d="M10 8l-4 4 4 4"/>',
        shift: '<path d="M12 4l8 8h-4v7H8v-7H4z"/>',
        caps: '<path d="M12 4l8 8h-4v4H8v-4H4z"/><path d="M8 20h8"/>',
        tab: '<path d="M4 12h13"/><path d="M13 8l4 4-4 4"/><path d="M20 6v12"/>',
        left: '<path d="M19 12H5"/><path d="M11 6l-6 6 6 6"/>',
        right: '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
        up: '<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>',
        down: '<path d="M12 5v14"/><path d="M6 13l6 6 6-6"/>'
    };

    //Printable keys of a US keyboard: [normal, shifted, code, keyCode]
    var PRINTABLE = [
        ["`", "~", "Backquote", 192], ["1", "!", "Digit1", 49], ["2", "@", "Digit2", 50],
        ["3", "#", "Digit3", 51], ["4", "$", "Digit4", 52], ["5", "%", "Digit5", 53],
        ["6", "^", "Digit6", 54], ["7", "&", "Digit7", 55], ["8", "*", "Digit8", 56],
        ["9", "(", "Digit9", 57], ["0", ")", "Digit0", 48], ["-", "_", "Minus", 189],
        ["=", "+", "Equal", 187], ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221],
        ["\\", "|", "Backslash", 220], [";", ":", "Semicolon", 186], ["'", "\"", "Quote", 222],
        [",", "<", "Comma", 188], [".", ">", "Period", 190], ["/", "?", "Slash", 191]
    ];

    var KEYS = {};

    function defineKey(id, spec) {
        KEYS[id] = spec;
    }

    PRINTABLE.forEach(function (p) {
        defineKey(p[0], { key: p[0], shiftKey: p[1], code: p[2], keyCode: p[3], printable: true, dual: true });
        //The shifted character as a key of its own, for the symbols page
        defineKey(p[1], { key: p[1], code: p[2], keyCode: p[3], printable: true, withShift: true });
    });
    "abcdefghijklmnopqrstuvwxyz".split("").forEach(function (c) {
        var upper = c.toUpperCase();
        defineKey(c, { key: c, shiftKey: upper, code: "Key" + upper, keyCode: upper.charCodeAt(0), printable: true, letter: true });
    });

    function special(id, key, keyCode, label, extra) {
        var spec = { key: key, code: key, keyCode: keyCode, label: label, special: true };
        for (var name in extra) {
            spec[name] = extra[name];
        }
        defineKey(id, spec);
    }

    special("backspace", "Backspace", 8, "Backspace", { icon: "backspace", repeat: true });
    special("tab", "Tab", 9, "Tab", { icon: "tab", repeat: true });
    special("enter", "Enter", 13, "Enter", { icon: "enter", accent: true, repeat: true });
    special("esc", "Escape", 27, "Esc");
    special("pageup", "PageUp", 33, "PgUp", { repeat: true });
    special("pagedown", "PageDown", 34, "PgDn", { repeat: true });
    special("end", "End", 35, "End");
    special("home", "Home", 36, "Home");
    special("left", "ArrowLeft", 37, "Left arrow", { icon: "left", repeat: true });
    special("up", "ArrowUp", 38, "Up arrow", { icon: "up", repeat: true });
    special("right", "ArrowRight", 39, "Right arrow", { icon: "right", repeat: true });
    special("down", "ArrowDown", 40, "Down arrow", { icon: "down", repeat: true });
    special("insert", "Insert", 45, "Ins");
    special("delete", "Delete", 46, "Del", { repeat: true });
    special("prtsc", "PrintScreen", 44, "PrtSc");
    special("scrlk", "ScrollLock", 145, "ScrLk");
    special("pause", "Pause", 19, "Pause");
    for (var f = 1; f <= 12; f++) {
        special("f" + f, "F" + f, 111 + f, "F" + f);
    }
    defineKey("space", { key: " ", code: "Space", keyCode: 32, label: "Space", printable: true, blank: true });
    defineKey("shift", { modifier: "shift", code: "ShiftLeft", label: "Shift", icon: "shift", special: true });
    defineKey("ctrl", { modifier: "ctrl", code: "ControlLeft", label: "Ctrl", special: true });
    defineKey("alt", { modifier: "alt", code: "AltLeft", label: "Alt", special: true });
    defineKey("caps", { code: "CapsLock", label: "Caps Lock", icon: "caps", special: true, toggle: "caps" });
    defineKey("symbols", { label: "?123", special: true, toggle: "symbols" });

    /*
        Layouts: rows of "id" or ["id", width in key units]. A null id is
        an empty space of that width.
    */
    function chars(list) {
        return list.split(" ");
    }

    var COMPACT_LETTERS = [
        chars("1 2 3 4 5 6 7 8 9 0").concat([["backspace", 2]]),
        ["tab"].concat(chars("q w e r t y u i o p"), ["delete"]),
        [["caps", 1.5]].concat(chars("a s d f g h j k l"), [["enter", 1.5]]),
        [["shift", 2]].concat(chars("z x c v b n m , . ?")),
        [["symbols", 2], ["space", 7], ["left", 1.5], ["right", 1.5]]
    ];

    var COMPACT_SYMBOLS = [
        COMPACT_LETTERS[0],
        ["tab"].concat(chars("! @ # $ % ^ & * ( )"), ["delete"]),
        [["\\", 1.5]].concat(chars("- _ = + [ ] { } |"), [["enter", 1.5]]),
        [["~", 2]].concat(chars("` ; : ' \" < > / , ?")),
        COMPACT_LETTERS[4]
    ];

    //Rows of the full layout: [main block (15 units), navigation block (3 units)]
    var FULL = [
        [["esc", [null, 1], "f1", "f2", "f3", "f4", [null, 0.5], "f5", "f6", "f7", "f8", [null, 0.5], "f9", "f10", "f11", "f12"],
            ["prtsc", "scrlk", "pause"]],
        [chars("` 1 2 3 4 5 6 7 8 9 0 - =").concat([["backspace", 2]]),
            ["insert", "home", "pageup"]],
        [[["tab", 1.5]].concat(chars("q w e r t y u i o p [ ]"), [["\\", 1.5]]),
            ["delete", "end", "pagedown"]],
        [[["caps", 1.75]].concat(chars("a s d f g h j k l ; '"), [["enter", 2.25]]),
            [[null, 3]]],
        [[["shift", 2.25]].concat(chars("z x c v b n m , . /"), [["shift", 2.75]]),
            [[null, 1], "up", [null, 1]]],
        [[["ctrl", 1.5], ["alt", 1.5], ["space", 9], ["alt", 1.5], ["ctrl", 1.5]],
            ["left", "down", "right"]]
    ];

    var state = {
        layout: "compact",
        symbols: false,
        caps: false,
        mods: { shift: false, ctrl: false, alt: false }
    };

    var keysElement = document.getElementById("oskKeys");

    function createCell(entry) {
        var id = Array.isArray(entry) ? entry[0] : entry;
        var width = Array.isArray(entry) ? entry[1] : 1;
        var cell = document.createElement(id === null ? "div" : "button");
        cell.style.gridColumn = "span " + Math.round(width * 4);
        if (id !== null) {
            var spec = KEYS[id];
            cell.type = "button";
            cell.className = "osk-key" + (spec.special ? " special" : "") + (spec.accent ? " accent" : "");
            cell.setAttribute("data-id", id);
        }
        return cell;
    }

    function render() {
        keysElement.innerHTML = "";
        keysElement.className = "osk-keys " + state.layout;
        if (state.layout == "full") {
            FULL.forEach(function (row) {
                row[0].forEach(function (entry) { keysElement.appendChild(createCell(entry)); });
                keysElement.appendChild(document.createElement("div"));
                row[1].forEach(function (entry) { keysElement.appendChild(createCell(entry)); });
            });
        } else {
            (state.symbols ? COMPACT_SYMBOLS : COMPACT_LETTERS).forEach(function (row) {
                row.forEach(function (entry) { keysElement.appendChild(createCell(entry)); });
            });
        }
        updateLabels();
    }

    //The character a printable key types with the current Shift / Caps Lock
    function typedCharacter(spec) {
        var upper = spec.letter ? state.mods.shift !== state.caps : state.mods.shift;
        return upper && spec.shiftKey ? spec.shiftKey : spec.key;
    }

    function updateLabels() {
        var buttons = keysElement.querySelectorAll("button");
        for (var i = 0; i < buttons.length; i++) {
            var button = buttons[i];
            var id = button.getAttribute("data-id");
            var spec = KEYS[id];
            var active = (spec.modifier && state.mods[spec.modifier]) ||
                (id == "caps" && state.caps) ||
                (id == "symbols" && state.symbols) ||
                (id == "insert" && OskInput.isOverwrite());
            button.classList.toggle("active", !!active);
            button.textContent = "";

            if (spec.icon) {
                button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[spec.icon] + "</svg>";
                button.setAttribute("aria-label", spec.label);
                button.title = spec.label;
            } else if (spec.blank) {
                button.setAttribute("aria-label", spec.label);
            } else if (spec.dual && state.layout == "full") {
                //Both characters, with the one that will be typed standing out
                var shifted = state.mods.shift;
                var alt = document.createElement("span");
                var main = document.createElement("span");
                alt.className = "alt";
                alt.textContent = shifted ? spec.key : spec.shiftKey;
                main.textContent = shifted ? spec.shiftKey : spec.key;
                button.appendChild(alt);
                button.appendChild(main);
            } else if (spec.printable) {
                button.textContent = typedCharacter(spec);
            } else {
                button.textContent = id == "symbols" && state.symbols ? "ABC" : spec.label;
            }
        }
    }

    function press(id) {
        var spec = KEYS[id];
        if (spec.modifier) {
            state.mods[spec.modifier] = !state.mods[spec.modifier];
            updateLabels();
            return;
        }
        if (spec.toggle == "caps") {
            state.caps = !state.caps;
            updateLabels();
            return;
        }
        if (spec.toggle == "symbols") {
            state.symbols = !state.symbols;
            render();
            return;
        }

        var character = spec.printable ? typedCharacter(spec) : "";
        var sent = OskInput.send({
            key: spec.printable ? character : spec.key,
            code: spec.code,
            keyCode: spec.keyCode,
            text: state.mods.ctrl || state.mods.alt ? "" : character,
            shift: state.mods.shift || !!spec.withShift,
            ctrl: state.mods.ctrl,
            alt: state.mods.alt
        });
        showStatus(sent ? "" : "Tap a text box first, then type here");

        //Shift, Ctrl and Alt are released after the next key
        state.mods.shift = state.mods.ctrl = state.mods.alt = false;
        updateLabels();
    }

    /* Pointer handling, with auto repeat while a key is held */
    var held = null;
    var typing = false;     //True while a key press is being delivered

    /*
        Typing moves the focus to the text field, so this window may get a
        blur event in the middle of a press. That one must not end the hold.
    */
    function type(id) {
        typing = true;
        try {
            press(id);
        } finally {
            typing = false;
        }
    }

    function release() {
        if (held == null) {
            return;
        }
        clearTimeout(held.delay);
        clearInterval(held.interval);
        held.button.classList.remove("pressed");
        held = null;
    }

    keysElement.addEventListener("pointerdown", function (event) {
        var button = event.target.closest("button");
        if (button == null || event.button > 0) {
            return;
        }
        release();
        var id = button.getAttribute("data-id");
        var current = held = { button: button, pointer: event.pointerId };
        button.classList.add("pressed");
        type(id);
        //Never start a timer for a key that was released meanwhile: nothing could stop it
        if (held === current && (KEYS[id].repeat || KEYS[id].printable)) {
            current.delay = setTimeout(function () {
                current.interval = setInterval(function () { type(id); }, REPEAT_INTERVAL);
            }, REPEAT_DELAY);
        }
    });

    ["pointerup", "pointercancel"].forEach(function (type) {
        window.addEventListener(type, release);
    });
    keysElement.addEventListener("pointerout", function (event) {
        if (held != null && event.pointerId == held.pointer && !held.button.contains(event.relatedTarget)) {
            release();
        }
    });
    window.addEventListener("blur", function () {
        if (!typing) {
            release();
        }
    });
    //The button came up somewhere this window did not hear about it
    keysElement.addEventListener("pointermove", function (event) {
        if (held != null && event.pointerId == held.pointer && event.buttons === 0) {
            release();
        }
    });

    //Keys pressed with Tab + Enter / Space on a physical keyboard
    keysElement.addEventListener("click", function (event) {
        var button = event.target.closest("button");
        if (button != null && event.detail === 0) {
            press(button.getAttribute("data-id"));
        }
    });

    //Do not take the focus away from the text field being typed into
    document.getElementById("osk").addEventListener("mousedown", function (event) {
        if (event.target.id != "oskPreview") {
            event.preventDefault();
        }
    });
    document.addEventListener("contextmenu", function (event) {
        event.preventDefault();
    });

    function showStatus(message) {
        document.getElementById("oskStatus").textContent = message;
    }

    /* Layout switch, which also resizes the float window */
    function resizeWindow() {
        if (!ao_module_virtualDesktop || typeof parent.getFloatWindowByID != "function") {
            return;
        }
        var floatWindow = parent.getFloatWindowByID(ao_module_windowID);
        if (floatWindow == undefined) {
            return;
        }
        var size = state.layout == "full" ? FULL_SIZE : COMPACT_SIZE;
        var width = Math.min(size[0], parent.innerWidth);
        var height = Math.min(size[1], parent.innerHeight);
        var offset = floatWindow.offset();

        //Keep the bottom edge and the middle where they are, on screen
        var left = offset.left + (floatWindow.outerWidth() - width) / 2;
        var top = offset.top + floatWindow.outerHeight() - height;
        ao_module_setWindowSize(width, height);
        floatWindow.css({
            left: Math.round(Math.max(0, Math.min(left, parent.innerWidth - width))),
            top: Math.round(Math.max(0, Math.min(top, parent.innerHeight - height)))
        });
    }

    function setLayout(layout) {
        state.layout = layout == "full" ? "full" : "compact";
        state.symbols = false;
        state.mods.ctrl = state.mods.alt = false;
        var buttons = document.querySelectorAll(".osk-switch button");
        for (var i = 0; i < buttons.length; i++) {
            var selected = buttons[i].getAttribute("data-layout") == state.layout;
            buttons[i].classList.toggle("selected", selected);
            buttons[i].setAttribute("aria-pressed", selected ? "true" : "false");
        }
        render();
        resizeWindow();
    }

    document.querySelector(".osk-switch").addEventListener("click", function (event) {
        var button = event.target.closest("button");
        if (button == null) {
            return;
        }
        var layout = button.getAttribute("data-layout");
        try {
            localStorage.setItem(LAYOUT_STORE_KEY, layout);
        } catch (e) { }
        setLayout(layout);
    });

    /* Follow the desktop's light / dark theme */
    function setTheme(theme) {
        document.body.setAttribute("data-theme", theme);
        ao_module_setWindowTheme(theme == "light" ? "white" : "dark");
    }

    ao_module_onThemeChanged(setTheme);
    ao_module_getSystemThemeColor(function (preference) {
        setTheme(preference == "darkTheme" ? "dark" : "light");
    });

    /* Start up */
    var savedLayout = "compact";
    try {
        savedLayout = localStorage.getItem(LAYOUT_STORE_KEY) || "compact";
    } catch (e) { }

    if (ao_module_virtualDesktop) {
        ao_module_setFixedWindowSize();
        ao_module_setWindowTitle("On-Screen Keyboard");
        //Pin the window to the top layer
        ao_module_setTopMost();
        if (!OskInput.connect()) {
            showStatus("This view or ArozOS version does not support typing from this keyboard");
        }
    } else {
        document.getElementById("oskPreview").hidden = false;
        document.getElementById("oskPreview").focus();
    }
    setLayout(savedLayout);
})();
