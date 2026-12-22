/*
    common.js

    Helpers shared by the VM Manager window and its VM screen window: API
    calls (changing calls fetch a CSRF token first), translation, theme,
    toasts and number formatting. All URLs are relative so the app keeps
    working when ArozOS is reverse proxied under a sub-path.
*/
var VMC = (function () {
    var API = "../system/vm/";

    function absURL(rel) {
        var a = document.createElement("a");
        a.href = rel;
        return a.href;
    }

    // The backend answers errors as {"error": "..."} with status 200.
    function unwrap(data) {
        if (data && typeof data === "object" && !Array.isArray(data) && typeof data.error === "string") {
            throw new Error(data.error);
        }
        return data;
    }

    function ajaxError(xhr) {
        if (xhr && xhr.status === 0) {
            return new Error(t("err/offline", "The server cannot be reached."));
        }
        return new Error(t("err/http", "The request failed ({code}).", { code: xhr ? xhr.status : "?" }));
    }

    function get(endpoint, params) {
        return new Promise(function (resolve, reject) {
            $.ajax({ url: API + endpoint, data: params || {}, dataType: "json", cache: false })
                .done(function (d) { try { resolve(unwrap(d)); } catch (e) { reject(e); } })
                .fail(function (xhr) { reject(ajaxError(xhr)); });
        });
    }

    function csrf() {
        return new Promise(function (resolve, reject) {
            $.ajax({ url: "../system/csrf/new", dataType: "json", cache: false })
                .done(function (tok) { resolve(tok); })
                .fail(function (xhr) { reject(ajaxError(xhr)); });
        });
    }

    // post sends a changing request with a fresh CSRF token.
    function post(endpoint, data) {
        return csrf().then(function (tok) {
            return new Promise(function (resolve, reject) {
                var body = $.extend({}, data || {}, { csrft: tok });
                $.ajax({ url: API + endpoint, method: "POST", data: body, dataType: "json" })
                    .done(function (d) { try { resolve(unwrap(d)); } catch (e) { reject(e); } })
                    .fail(function (xhr) { reject(ajaxError(xhr)); });
            });
        });
    }

    function esc(s) {
        return String(s == null ? "" : s)
            .replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }

    // t returns a localized string (English fallback) with {name} placeholders filled.
    function t(key, fallback, vars) {
        var s = (typeof applocale !== "undefined" && applocale && applocale.localData) ? applocale.getString(key, fallback) : fallback;
        if (vars) {
            Object.keys(vars).forEach(function (k) { s = s.split("{" + k + "}").join(vars[k]); });
        }
        return s;
    }

    function initLocale(start) {
        if (typeof applocale === "undefined" || !applocale) { start(); return; }
        applocale.init("locale/vmmanager.json", function () { applocale.translate(); start(); }, start);
    }

    function applyTheme() {
        try {
            if (typeof ao_module_getSystemThemeColor === "function") {
                ao_module_getSystemThemeColor(function (c) {
                    document.body.classList.toggle("dark", c !== "whiteTheme");
                });
            }
        } catch (e) { }
    }

    function toast(msg, kind) {
        var el = document.getElementById("vm-toast");
        if (!el) return;
        el.textContent = msg;
        el.className = "show " + (kind || "");
        clearTimeout(el._timer);
        el._timer = setTimeout(function () { el.className = ""; }, kind === "err" ? 6000 : 3200);
    }

    function fmtBytes(n) {
        if (!n || n < 0) return "0 B";
        var u = ["B", "KB", "MB", "GB", "TB"];
        var i = 0;
        while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
        return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)) + " " + u[i];
    }

    function fmtMiB(mib) {
        if (mib >= 1024) {
            var g = mib / 1024;
            return (g % 1 === 0 ? g : g.toFixed(1)) + " GB";
        }
        return mib + " MB";
    }

    function fmtRate(bps) {
        return fmtBytes(bps) + "/s";
    }

    function fmtDuration(sec) {
        sec = Math.max(0, Math.floor(sec || 0));
        var d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
        var pad = function (x) { return (x < 10 ? "0" : "") + x; };
        return (d > 0 ? d + t("fmt/days", "d") + " " : "") + h + ":" + pad(m) + ":" + pad(s);
    }

    // OS badges: initials on a colour, deliberately not the vendors' logos.
    var OS_BADGES = {
        windows11: ["W11", "#2b6cb0"], windows10: ["W10", "#3b82c4"],
        ubuntu: ["U", "#d9531e"], debian: ["D", "#b3123b"], fedora: ["F", "#3c6eb4"],
        linux: ["L", "#3a3a3c"], other: ["?", "#8e8e93"]
    };

    function osBadge(osType, size) {
        var b = OS_BADGES[osType] || OS_BADGES.other;
        return '<span class="os-badge' + (size ? " " + size : "") + '" style="background:' + b[1] + '">' + b[0] + "</span>";
    }

    // State to label and colour class.
    function stateInfo(state) {
        var map = {
            "off": [t("state/off", "Powered off"), "gray"],
            "starting": [t("state/starting", "Starting"), "blue"],
            "running": [t("state/running", "Running"), "green"],
            "paused": [t("state/paused", "Paused"), "amber"],
            "shutting-down": [t("state/shuttingDown", "Shutting down"), "amber"],
            "io-error": [t("state/ioError", "Paused: disk error"), "red"],
            "crashed": [t("state/crashed", "Stopped unexpectedly"), "red"]
        };
        return map[state] || [state, "gray"];
    }

    function isActive(state) {
        return state === "running" || state === "paused" || state === "shutting-down" || state === "io-error";
    }

    // pickFile opens the ArozOS file selector (one file, these extensions) and
    // calls back with its virtual path and name.
    function pickFile(exts, memoryKey, cb) {
        window.vmPickedFile = function (files) {
            if (files && files.length) cb(files[0].filepath, files[0].filename);
        };
        ao_module_openFileSelector(window.vmPickedFile, "user:/", "file", false, {
            filter: exts, fnameOverride: "vmPickedFile", path_memory_key: memoryKey
        });
    }

    // pickFolder opens the ArozOS file selector for one folder.
    function pickFolder(memoryKey, cb) {
        window.vmPickedFolder = function (files) {
            if (files && files.length) cb(files[0].filepath, files[0].filename);
        };
        ao_module_openFileSelector(window.vmPickedFolder, "user:/", "folder", false, {
            fnameOverride: "vmPickedFolder", path_memory_key: memoryKey
        });
    }

    // Disc references: driver discs are vmdrivers:/<name>.iso.
    var DRIVERS = "vmdrivers:/";
    function discName(vpath) {
        if (!vpath) return "";
        if (vpath.indexOf(DRIVERS) === 0) return t("disc/driver", "Driver disc: {name}", { name: vpath.substring(DRIVERS.length) });
        return String(vpath).split("/").pop();
    }

    function param(name) {
        var m = new RegExp("[?&]" + name + "=([^&#]*)").exec(window.location.search);
        return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : "";
    }

    return {
        api: API, get: get, post: post, csrf: csrf,
        wsURL: function (endpoint) { return absURL(API + endpoint).replace(/^http/, "ws"); },
        url: function (endpoint) { return API + endpoint; },
        esc: esc, t: t, initLocale: initLocale, applyTheme: applyTheme, toast: toast,
        fmtBytes: fmtBytes, fmtMiB: fmtMiB, fmtRate: fmtRate, fmtDuration: fmtDuration,
        osBadge: osBadge, stateInfo: stateInfo, isActive: isActive, param: param,
        pickFile: pickFile, pickFolder: pickFolder, discName: discName, DRIVERS: DRIVERS,
        IMAGE_EXTS: ["qcow2", "img", "raw", "vmdk", "vdi", "vhdx", "vhd"],
        PACKAGE_EXTS: ["arozvm", "ova"]
    };
})();
