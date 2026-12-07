/*
    Web Downloader - shared helpers

    Icons, number and time formatting, the backend call and translations.
    Every other script of the page uses these through the WD object.
*/

var WD = window.WD || {};
window.WD = WD;

/*
    Icons: stroked 24 x 24 glyphs drawn for this app, coloured with
    currentColor so they follow the text and the theme.
*/
WD.ICONS = {
    download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    upload: '<path d="M12 20V9M7 14l5-5 5 5M5 4h14"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    pause: '<path d="M9 5v14M15 5v14"/>',
    play: '<path d="M8 5l11 7-11 7z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    retry: '<path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
    magnet: '<path d="M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4zM6 8h4M14 8h4"/>',
    settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    more: '<circle cx="12" cy="5.5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="18.5" r="1"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>',
    file: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/>',
    video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
    archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v11h14V9M10 13h4"/>',
    doc: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 13h7M9 17h7"/>',
    disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
    app: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
    code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
    server: '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    active: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v8M8.5 12.5L12 16l3.5-3.5"/>',
    seeding: '<circle cx="12" cy="12" r="9"/><path d="M12 16.5v-8M8.5 11.5L12 8l3.5 3.5"/>',
    paused: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/>',
    failed: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16v.5"/>',
    totop: '<path d="M5 4h14M12 20V8M7 13l5-5 5 5"/>',
    tobottom: '<path d="M5 20h14M12 4v12M7 11l5 5 5-5"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
    peers: '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14a5 5 0 0 1 5 5"/>',
    broom: '<path d="M14 4l6 6M9 9l6 6M4 20l5-11 6 6z"/>',
    hdd: '<rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M5 13l2.5-8h9l2.5 8M7 16.5h.01"/>'
};

WD.icon = function (name, cls) {
    var body = WD.ICONS[name] || WD.ICONS.file;
    return '<svg class="ic' + (cls ? " " + cls : "") + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
};

// fileIcon picks a glyph from a file name's extension.
WD.fileIcon = function (name, kind) {
    var ext = String(name || "").toLowerCase().split(".").pop();
    var groups = {
        video: ["mp4", "mkv", "avi", "mov", "webm", "wmv", "flv", "m4v", "ts", "m2ts", "mpg", "mpeg"],
        music: ["mp3", "flac", "wav", "aac", "ogg", "m4a", "opus", "wma", "alac", "ape"],
        image: ["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "tif", "tiff", "heic", "avif", "psd", "raw", "dng"],
        archive: ["zip", "rar", "7z", "tar", "gz", "xz", "bz2", "zst", "tgz", "lz", "cab"],
        doc: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "txt", "md", "rtf", "epub", "csv"],
        disc: ["iso", "img", "dmg", "vhd", "vhdx", "vmdk", "qcow2"],
        app: ["exe", "msi", "apk", "deb", "rpm", "appimage", "pkg", "bin", "run"],
        code: ["js", "json", "html", "css", "go", "py", "c", "cpp", "h", "java", "sh", "xml", "yml", "yaml"]
    };
    for (var g in groups) {
        if (groups[g].indexOf(ext) >= 0) {
            return g;
        }
    }
    if (kind === "torrent") {
        return "magnet";
    }
    return "file";
};

WD.esc = function (s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
};

/*
    Translations: strings of locale/web_downloader.json, English fallback,
    with {name} placeholders.
*/
WD.T = function (key, fallback, vars) {
    var s = fallback;
    if (typeof applocale !== "undefined" && applocale && applocale.localData) {
        try {
            s = applocale.getString(key, fallback);
        } catch (e) {
            s = fallback;
        }
    }
    if (vars) {
        Object.keys(vars).forEach(function (k) {
            s = s.split("{" + k + "}").join(vars[k]);
        });
    }
    return s;
};

WD.lang = function () {
    try {
        if (typeof applocale !== "undefined" && applocale && applocale.lang) {
            return applocale.lang;
        }
    } catch (e) {}
    return navigator.language || "en-US";
};

/*
    Formatting
*/
WD.bytes = function (n, digits) {
    if (n == null || n < 0 || isNaN(n)) {
        return "?";
    }
    var units = ["B", "KB", "MB", "GB", "TB", "PB"];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    if (i === 0) {
        return Math.round(n) + " B";
    }
    var d = digits === undefined ? (n < 10 ? 2 : (n < 100 ? 1 : 0)) : digits;
    return n.toFixed(d) + " " + units[i];
};

WD.speed = function (n) {
    return WD.bytes(n || 0, (n || 0) < 1024 ? 0 : undefined) + "/s";
};

WD.duration = function (sec) {
    if (sec == null || sec < 0 || !isFinite(sec)) {
        return "";
    }
    sec = Math.round(sec);
    if (sec < 60) {
        return WD.T("time/seconds", "{n} s", { n: sec });
    }
    if (sec < 3600) {
        var m = Math.floor(sec / 60), s = sec % 60;
        return WD.T("time/minutes", "{m} min {s} s", { m: m, s: s });
    }
    if (sec < 86400) {
        var h = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60);
        return WD.T("time/hours", "{h} h {m} min", { h: h, m: mm });
    }
    var dd = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600);
    return WD.T("time/days", "{d} d {h} h", { d: dd, h: hh });
};

WD.date = function (ms) {
    if (!ms) {
        return "";
    }
    var d = new Date(ms);
    try {
        return d.toLocaleString(WD.lang(), { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch (e) {
        return d.toLocaleString();
    }
};

/*
    Backend
*/
WD.api = function (opr, args, done, fail) {
    var payload = { opr: opr, data: JSON.stringify(args || {}) };
    var onFail = function (msg) {
        if (fail) {
            fail(msg);
        } else {
            WD.toast(msg, "error");
        }
    };
    if (typeof ao_module_agirun !== "function") {
        onFail(WD.T("error/noBackend", "The ArozOS scripts could not be loaded"));
        return;
    }
    ao_module_agirun("Web Downloader/agi/api.agi", payload, function (res) {
        if (typeof res === "string") {
            try {
                res = JSON.parse(res);
            } catch (e) {
                onFail(res);
                return;
            }
        }
        if (res && typeof res === "object" && res.error) {
            onFail(res.error);
            return;
        }
        if (done) {
            done(res);
        }
    }, function (xhr) {
        var msg = WD.T("error/request", "The server did not answer");
        if (xhr && xhr.status === 401) {
            msg = WD.T("error/login", "Your session has ended. Sign in again.");
        } else if (xhr && xhr.responseText) {
            try {
                var j = JSON.parse(xhr.responseText);
                msg = j.error || j.message || msg;
            } catch (e) {
                msg = String(xhr.responseText).slice(0, 300);
            }
        }
        onFail(msg);
    }, 60000);
};

/*
    Toasts
*/
WD.toast = function (msg, type) {
    var host = document.getElementById("toasts");
    if (!host) {
        return;
    }
    var el = document.createElement("div");
    el.className = "toast " + (type || "info");
    el.innerHTML = WD.icon(type === "error" ? "alert" : (type === "ok" ? "check" : "info")) + "<span></span>";
    el.querySelector("span").textContent = msg;
    host.appendChild(el);
    setTimeout(function () {
        el.classList.add("show");
    }, 10);
    setTimeout(function () {
        el.classList.remove("show");
        setTimeout(function () {
            el.remove();
        }, 300);
    }, type === "error" ? 6000 : 3000);
};

/*
    Speed limit fields: a number and a unit, stored as bytes per second
*/
WD.rateToField = function (bytes, input, unit) {
    bytes = bytes || 0;
    if (bytes > 0 && bytes % (1024 * 1024) === 0) {
        input.value = bytes / (1024 * 1024);
        unit.value = "MB";
    } else {
        input.value = Math.round(bytes / 1024);
        unit.value = "KB";
    }
};

WD.fieldToRate = function (input, unit) {
    var n = parseFloat(input.value);
    if (!(n > 0)) {
        return 0;
    }
    return Math.round(n * (unit.value === "MB" ? 1024 * 1024 : 1024));
};

WD.inVDI = function () {
    return typeof ao_module_virtualDesktop !== "undefined" && ao_module_virtualDesktop;
};
