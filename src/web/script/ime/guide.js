/*
    The page of an input method: explains its keys and has a field to try it,
    with a host of its own that knows only this input method. The app's
    index.html holds the texts, ime.json the rest. When ime.json lists several,
    the body of each page names its own: data-method="quick", and the texts of
    that page: data-locale="locale/quick.json".
*/

(function () {
    "use strict";

    var folder = decodeURIComponent(location.pathname.split("/").slice(-2)[0]);
    var page = document.body.dataset;
    var dark = window.matchMedia("(prefers-color-scheme: dark)");

    //Inside the desktop or Drive the page follows their theme
    function theme() {
        try {
            var outside = parent.document;
            if (parent !== window) {
                return outside.body.classList.contains("darkTheme") || outside.documentElement.dataset.theme === "dark" ? "dark" : "light";
            }
        } catch (e) {
            //Shown by a page of another origin
        }
        return dark.matches ? "dark" : "light";
    }

    document.documentElement.dataset.theme = theme();

    var host = new ArozIME.Host({
        theme: theme, text: function (key) { return applocale.getString("host/" + key, ""); }
    });
    var field = document.getElementById("try");

    fetch("ime.json").then(function (r) { return r.json(); }).then(function (methods) {
        var method = [].concat(methods).filter(function (m) { return !page.method || m.id === page.method; })[0];
        method.folder = folder;
        return fetch(ArozIME.root + "system/ime/config", { credentials: "same-origin" }).then(function (r) { return r.json(); }).catch(function () {
            return {};
        }).then(function (config) {
            var options = config.preference ? config.preference.options : {};
            host.configure({ methods: [method], preference: { enabled: [method.id], hotkey: "Ctrl+Space", options: options } });
            field.focus();
            host.select(method.id);
        });
    });

    document.getElementById("settings").addEventListener("click", function () {
        ao_module_openSetting("Desktop", "Input Methods");
    });
    applocale.init(page.locale || "locale/ime.json", function () { applocale.translate(); });
})();
