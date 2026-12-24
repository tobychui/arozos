/*
    ArozOS Drive - Input method switcher

    Typing with input methods in Drive and the apps it hosts is the work of
    script/ime/ (ArozIME.Host). Here is its button in the top bar, with the
    label of the one in use, and the menu to pick another. The button is only
    there when the user turned on an input method besides English, in System
    Settings > Desktop & Themes > Input Methods.
    The host hears of changes made there by itself.
*/

(function (global) {
    "use strict";

    var host = null;

    function keepFocus(node) {
        //The press must not take the focus out of the text field
        ["mousedown", "pointerdown"].forEach(function (type) {
            node.addEventListener(type, function (event) { event.preventDefault(); });
        });
    }

    function update() {
        var button = document.getElementById("imeBtn");
        button.hidden = !host.active();
        button.textContent = host.label();
        button.classList.toggle("word", host.label().length >= 3);
        button.title = T("ime/title", "Input method");
    }

    function openMenu() {
        var mac = /Mac|iP(hone|ad)/.test(navigator.platform);
        var items = host.methods().map(function (method) {
            return {
                label: method.label + "   " + (method.detail || method.name), checkable: true, checked: method.active,
                hint: method.detail ? method.name : "", action: function () { host.select(method.id); }
            };
        });
        items.push("-", {
            label: T("ime/preferences", "Input method settings"), icon: "cog",
            hint: ArozIME.hotkeyLabel(host.preference.hotkey, mac),
            action: function () { DriveHost.openSystemSettings("Desktop", "Input Methods"); }
        });
        keepFocus(DriveUI.menu({ anchor: document.getElementById("imeBtn"), align: "end" }, items));
    }

    function init() {
        var button = document.getElementById("imeBtn");
        host = new ArozIME.Host({
            theme: function () { return Drive.effectiveTheme(); },
            text: function (key) { return T("ime/" + key, ""); },
            onchange: update,
            onpress: function () {
                //The menu leaves the focus in the app, so a press there is no blur of Drive
                DriveUI.closeMenus(0);
            }
        });
        keepFocus(button);
        button.addEventListener("click", function () {
            if (DriveUI.menuOpen()) {
                DriveUI.closeMenus(0);
            } else {
                openMenu();
            }
        });
        host.reload();
    }

    global.DriveIME = { init: init, update: function () { if (host) { update(); } }, host: function () { return host; } };
})(window);
