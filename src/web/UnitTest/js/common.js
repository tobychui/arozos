/*
    Unit Tester - shared helpers

    Translations, icons and small DOM helpers. Everything hangs off UT.
*/

var UT = {};

// T returns a string of locale/unittest.json, English fallback, with {name}
// placeholders
UT.T = function (key, fallback, vars) {
    var s = fallback;
    if (typeof applocale !== "undefined" && applocale && applocale.localData) {
        try {
            s = applocale.getString(key, fallback);
        } catch (e) {
            s = fallback;
        }
    }
    Object.keys(vars || {}).forEach(function (k) {
        s = s.split("{" + k + "}").join(vars[k]);
    });
    return s;
};

// el makes an element: el("div", "class names", child, child, ...). Children
// are nodes or text, so nothing a script answers is ever read as HTML
UT.el = function (tag, className) {
    var node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    for (var i = 2; i < arguments.length; i++) {
        var child = arguments[i];
        if (child !== null && child !== undefined && child !== "") {
            node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
        }
    }
    return node;
};

UT.button = function (className, label, icon, onclick) {
    var button = UT.el("button", className, icon ? UT.icon(icon) : null, label);
    button.type = "button";
    button.onclick = onclick;
    return button;
};

// iconButton is a button that shows only its icon
UT.iconButton = function (className, label, icon, onclick) {
    var button = UT.button(className, "", icon, onclick);
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
};

var UT_ICONS = {
    play: '<path d="M4.5 2.800v10.400L13 8z" fill="currentColor"/>',
    stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="currentColor"/>',
    check: '<path d="M3 8.500l3.3 3.300L13 5"/>',
    cross: '<path d="M4 4l8 8M12 4l-8 8"/>',
    skip: '<path d="M3.5 8h9"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.500V4A1.5 1.5 0 0 0 9 2.500H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.500h1.5"/>',
    back: '<path d="M9.5 3.500L5 8l4.5 4.5"/>',
    up: '<path d="M8 13V3M4 7l4-4 4 4"/>',
    down: '<path d="M8 3v10M4 9l4 4 4-4"/>'
};

UT.icon = function (name) {
    var box = document.createElement("div");
    box.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true">' + (UT_ICONS[name] || "") + "</svg>";
    return box.firstChild;
};

// stateIcon is the round mark in front of a test
UT.stateIcon = function (state) {
    var icons = { passed: "check", failed: "cross", skipped: "skip" };
    return UT.el("span", "state " + state, icons[state] ? UT.icon(icons[state]) : null);
};

UT.time = function (ms) {
    if (ms < 1000) {
        return UT.T("time/ms", "{n} ms", { n: Math.round(ms) });
    }
    return UT.T("time/s", "{n} s", { n: (ms / 1000).toFixed(1) });
};

UT.copy = function (text) {
    if (navigator.clipboard && window.isSecureContext) {
        return navigator.clipboard.writeText(text);
    }
    //Plain http, as most servers at home: only the old way works
    var area = UT.el("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(area);
    area.select();
    var done = document.execCommand("copy");
    area.remove();
    return done ? Promise.resolve() : Promise.reject(new Error("copy"));
};
