/*
    Terminal: key decoder

    Turns the bytes xterm.js sends for the keyboard (its onData events)
    into key events:

        {name: "char", ch: "a"}                 a printable character
        {name: "char", ch: "c", ctrl: true}     Ctrl+C (control characters)
        {name: "char", ch: "x", alt: true}      Alt+X (sent as ESC x)
        {name: "up" | "down" | "left" | "right" | "home" | "end" |
               "pageup" | "pagedown" | "insert" | "delete" |
               "enter" | "tab" | "backspace" | "escape" | "f1".."f12",
         ctrl, alt, shift}
        {name: "paste", text}                   a bracketed paste

    TermKeys.decode(data) returns the list; TermKeys.label(key) gives a
    short text such as "^C" or "M-x" for messages.
*/
(function (root) {
    "use strict";

    var ESC = "\x1b";

    var TILDE = {1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end",
                 11: "f1", 12: "f2", 13: "f3", 14: "f4", 15: "f5", 17: "f6", 18: "f7", 19: "f8",
                 20: "f9", 21: "f10", 23: "f11", 24: "f12"};
    var FINAL = {A: "up", B: "down", C: "right", D: "left", H: "home", F: "end",
                 P: "f1", Q: "f2", R: "f3", S: "f4", Z: "tab"};

    function withMods(name, mod) {
        var k = {name: name};
        if (mod > 1) {
            mod -= 1;
            if (mod & 1) k.shift = true;
            if (mod & 2) k.alt = true;
            if (mod & 4) k.ctrl = true;
        }
        return k;
    }

    // A control character as a key
    function control(code) {
        if (code === 13) return {name: "enter"};
        if (code === 9) return {name: "tab"};
        if (code === 127) return {name: "backspace"};
        if (code === 8) return {name: "backspace", ctrl: true};
        if (code === 0) return {name: "char", ch: " ", ctrl: true};
        if (code === 27) return {name: "escape"};
        if (code >= 1 && code <= 26) return {name: "char", ch: String.fromCharCode(code + 96), ctrl: true};
        // 28-31: Ctrl+\ Ctrl+] Ctrl+^ Ctrl+_
        return {name: "char", ch: String.fromCharCode(code + 64), ctrl: true};
    }

    function decode(data) {
        var keys = [], i = 0, n = data.length;
        while (i < n) {
            var ch = data.charAt(i), code = data.charCodeAt(i);

            // bracketed paste
            if (data.substring(i, i + 6) === ESC + "[200~") {
                var end = data.indexOf(ESC + "[201~", i + 6);
                keys.push({name: "paste", text: data.substring(i + 6, end < 0 ? n : end)});
                i = end < 0 ? n : end + 6;
                continue;
            }

            if (ch === ESC) {
                var next = data.charAt(i + 1);
                if (i + 1 >= n) { keys.push({name: "escape"}); i++; continue; }
                if (next === "[") {
                    // CSI: parameters, then a final byte
                    var j = i + 2;
                    while (j < n && /[0-?]/.test(data.charAt(j))) j++;
                    while (j < n && /[ -\/]/.test(data.charAt(j))) j++;
                    if (j >= n) { keys.push({name: "escape"}); i++; continue; }
                    var params = data.substring(i + 2, j).split(";"), fin = data.charAt(j);
                    var mod = params.length > 1 ? parseInt(params[1], 10) || 1 : 1;
                    if (fin === "~" && TILDE[parseInt(params[0], 10)]) {
                        keys.push(withMods(TILDE[parseInt(params[0], 10)], mod));
                    } else if (FINAL[fin]) {
                        var key = withMods(FINAL[fin], mod);
                        if (fin === "Z") key.shift = true;           // Shift+Tab
                        keys.push(key);
                    } else {
                        keys.push({name: "unknown", seq: data.substring(i, j + 1)});
                    }
                    i = j + 1;
                    continue;
                }
                if (next === "O" && i + 2 < n) {
                    var f = data.charAt(i + 2);
                    keys.push(FINAL[f] ? {name: FINAL[f]} : {name: "unknown", seq: data.substring(i, i + 3)});
                    i += 3;
                    continue;
                }
                if (next === ESC) { keys.push({name: "escape"}); i++; continue; }
                // Alt+key: ESC then the key
                var wide = /[\uD800-\uDBFF]/.test(next) ? 3 : 2;
                var k2 = decode(data.substring(i + 1, i + wide))[0] || {name: "escape"};
                k2.alt = true;
                keys.push(k2);
                i += wide;
                continue;
            }

            if (code < 32 || code === 127) { keys.push(control(code)); i++; continue; }

            // a printable character, keeping surrogate pairs together
            if (code >= 0xD800 && code <= 0xDBFF && i + 1 < n) {
                keys.push({name: "char", ch: data.substring(i, i + 2)});
                i += 2;
                continue;
            }
            keys.push({name: "char", ch: ch});
            i++;
        }
        return keys;
    }

    function label(k) {
        var base = k.name === "char" ? k.ch : k.name;
        if (k.name === "char" && k.ctrl) base = "^" + k.ch.toUpperCase();
        return (k.alt ? "M-" : "") + base;
    }

    // "ctrl+x", "alt+n", "up", "ctrl+home", "char:a" ... for key maps
    function id(k) {
        var p = "";
        if (k.ctrl) p += "ctrl+";
        if (k.alt) p += "alt+";
        if (k.shift && k.name !== "char") p += "shift+";
        return p + (k.name === "char" ? k.ch.toLowerCase() : k.name);
    }

    var api = {decode: decode, label: label, id: id};
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.TermKeys = api;
})(this);
