/*
    Helpers for the tests of the input methods (node, no dependencies):

        node "web/JyutpingIME/tests/ime.test.js"      from src/

    test(name, fn) runs at once and prints; done() sets the exit code.
*/

var fs = require("fs");
var path = require("path");
var zlib = require("zlib");

var IME = require("../core.js");
var failed = 0, passed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (e) {
        failed++;
        console.log("FAIL " + name + "\n     " + (e && e.message ? e.message.split("\n").join("\n     ") : e));
    }
}

function done() {
    console.log(passed + " passed, " + failed + " failed");
    process.exitCode = failed > 0 ? 1 : 0;
}

//Runs a parser that yields now and then, all at once
function drain(generator) {
    var step = generator.next();
    while (!step.done) {
        step = generator.next();
    }
    return step.value;
}

//What host.js gives an input method, reading from its folder on disk.
//Promises of it settle in order, see loadModule.
function diskHost(folder) {
    return {
        fetchBytes: function (file) {
            return Promise.resolve(new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(folder, file)))));
        },
        fetchText: function (file) {
            return Promise.resolve(zlib.gunzipSync(fs.readFileSync(path.join(folder, file))).toString("utf8"));
        },
        slice: function (generator) { return Promise.resolve(drain(generator)); }
    };
}

/*
    keys("nei5 <enter>") -> key objects. Named keys go in <>, with modifiers in
    front (<shift+left>); every other character is the key that types it.
*/
var SHIFTED = "~!@#$%^&*()_+{}|:\"<>?";
var CODES = {
    " ": "Space", "`": "Backquote", "~": "Backquote", "-": "Minus", "_": "Minus", "=": "Equal", "+": "Equal",
    "[": "BracketLeft", "{": "BracketLeft", "]": "BracketRight", "}": "BracketRight", "\\": "Backslash",
    "|": "Backslash", ";": "Semicolon", ":": "Semicolon", "'": "Quote", "\"": "Quote", ",": "Comma",
    "<": "Comma", ".": "Period", ">": "Period", "/": "Slash", "?": "Slash", "!": "Digit1", "@": "Digit2",
    "#": "Digit3", "$": "Digit4", "%": "Digit5", "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0"
};
var NAMES = {
    enter: "Enter", esc: "Escape", backspace: "Backspace", "delete": "Delete", tab: "Tab", left: "ArrowLeft",
    right: "ArrowRight", up: "ArrowUp", down: "ArrowDown", pageup: "PageUp", pagedown: "PageDown", home: "Home",
    end: "End", space: " ", lt: "<", gt: ">"
};

function keyOf(char, flags) {
    var code = CODES[char] || (/[a-z]/i.test(char) ? "Key" + char.toUpperCase() : /\d/.test(char) ? "Digit" + char : "");
    return IME.normalizeKey({
        key: char, code: code,
        shiftKey: !!flags.shift || (char.length === 1 && (/[A-Z]/.test(char) || SHIFTED.indexOf(char) >= 0)),
        ctrlKey: !!flags.ctrl, altKey: !!flags.alt, metaKey: !!flags.meta
    });
}

function keys(text) {
    var out = [];
    text.replace(/<([a-z0-9+;']+)>|([\s\S])/gi, function (all, named, char) {
        var flags = {};
        if (named) {
            var parts = named.split("+");
            char = parts.pop();
            parts.forEach(function (p) { flags[p] = true; });
            char = NAMES[char] || char;
            if (/^f\d+$/.test(char)) {
                char = char.toUpperCase();
            }
        }
        out.push(keyOf(char, flags));
    });
    return out;
}

//Types into a session: what it committed, with keys it left alone typed as they are
function type(session, text) {
    var out = "";
    keys(text).forEach(function (k) {
        var action = session.key(k) || {};
        out += action.commit || "";
        if ((!action.eat || action.replay) && k.char && !k.combo) {
            out += k.char;
        }
    });
    return out;
}

function preedit(session) {
    var view = session.view();
    return view ? view.preedit.map(function (p) { return p.text; }).join("") : "";
}

module.exports = { IME: IME, test: test, done: done, drain: drain, diskHost: diskHost, keys: keys, type: type, preedit: preedit };
