/*
    Backup Center - shared helpers

    Translations, the backend calls, formatting and the small pieces every
    page uses. Everything hangs off the BC object.
*/

var BC = window.BC || {};
window.BC = BC;

/*
    Translations: strings of locale/backup_center.json, English fallback,
    with {name} placeholders.
*/
BC.T = function (key, fallback, vars) {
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

BC.lang = function () {
    try {
        if (typeof applocale !== "undefined" && applocale && applocale.lang) {
            return applocale.lang;
        }
    } catch (e) {}
    return navigator.language || "en-US";
};

BC.esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
};

/*
    Backend
*/
BC.root = "../";

// get resolves with the answer; an {error} answer rejects with its text.
BC.get = function (path, params) {
    var d = $.Deferred();
    $.ajax({ url: BC.root + path, method: "GET", data: params || {}, dataType: "json", cache: false })
        .done(function (data) {
            if (data && data.error !== undefined) {
                d.reject(data.error);
            } else {
                d.resolve(data);
            }
        })
        .fail(function (xhr) {
            d.reject(xhr && xhr.status === 0 ? BC.T("error/offline", "The server cannot be reached") : BC.T("error/request", "The request failed"));
        });
    return d.promise();
};

// post fetches a fresh CSRF token for every change, as the server asks.
BC.post = function (path, data) {
    var d = $.Deferred();
    $.ajax({ url: BC.root + "system/csrf/new", method: "GET", cache: false })
        .done(function (token) {
            var body = $.extend({}, data || {}, { csrft: String(token).replace(/"/g, "").trim() });
            $.ajax({ url: BC.root + path, method: "POST", data: body, dataType: "json" })
                .done(function (res) {
                    if (res && res.error !== undefined) {
                        d.reject(res.error);
                    } else {
                        d.resolve(res);
                    }
                })
                .fail(function () {
                    d.reject(BC.T("error/request", "The request failed"));
                });
        })
        .fail(function () {
            d.reject(BC.T("error/offline", "The server cannot be reached"));
        });
    return d.promise();
};

/*
    Formatting
*/
BC.bytes = function (n, digits) {
    n = Number(n) || 0;
    if (n < 0) {
        return "-";
    }
    var units = ["B", "KB", "MB", "GB", "TB", "PB"];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return (i === 0 ? n : n.toFixed(digits === undefined ? 1 : digits)) + " " + units[i];
};

BC.count = function (n) {
    try {
        return Number(n || 0).toLocaleString(BC.lang());
    } catch (e) {
        return String(n || 0);
    }
};

BC.isZero = function (t) {
    return !t || String(t).indexOf("0001-01-01") === 0;
};

BC.date = function (t) {
    if (BC.isZero(t)) {
        return "-";
    }
    var d = new Date(t);
    try {
        return d.toLocaleString(BC.lang(), { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch (e) {
        return d.toLocaleString();
    }
};

// span turns seconds into "3 days", "5 hours" and the like.
BC.span = function (sec) {
    sec = Math.max(0, Math.round(sec));
    var units = [
        [86400, "time/days", "{n} days", "time/day", "1 day"],
        [3600, "time/hours", "{n} hours", "time/hour", "1 hour"],
        [60, "time/minutes", "{n} minutes", "time/minute", "1 minute"]
    ];
    for (var i = 0; i < units.length; i++) {
        var n = Math.floor(sec / units[i][0]);
        if (n >= 1) {
            return n === 1 ? BC.T(units[i][3], units[i][4]) : BC.T(units[i][1], units[i][2], { n: n });
        }
    }
    return BC.T("time/seconds", "{n} seconds", { n: sec });
};

// ago describes a past time: "just now", "5 minutes ago".
BC.ago = function (t) {
    if (BC.isZero(t)) {
        return BC.T("time/never", "never");
    }
    var sec = (Date.now() - new Date(t).getTime()) / 1000;
    if (sec < 60) {
        return BC.T("time/justNow", "just now");
    }
    return BC.T("time/ago", "{span} ago", { span: BC.span(sec) });
};

// until describes a future time: "in 5 minutes", or "now" when it passed.
BC.until = function (t) {
    if (BC.isZero(t)) {
        return "-";
    }
    var sec = (new Date(t).getTime() - Date.now()) / 1000;
    if (sec < 60) {
        return BC.T("time/soon", "within a minute");
    }
    return BC.T("time/in", "in {span}", { span: BC.span(sec) });
};

BC.duration = function (a, b) {
    if (BC.isZero(a) || BC.isZero(b)) {
        return "-";
    }
    var sec = (new Date(b).getTime() - new Date(a).getTime()) / 1000;
    if (sec < 60) {
        return BC.T("time/secondsShort", "{n} s", { n: Math.max(0, Math.round(sec)) });
    }
    var m = Math.floor(sec / 60), s = Math.round(sec % 60);
    if (m < 60) {
        return BC.T("time/minSec", "{m} min {s} s", { m: m, s: s });
    }
    return BC.T("time/hourMin", "{h} h {m} min", { h: Math.floor(m / 60), m: m % 60 });
};

/*
    What things are called
*/
BC.kindName = function (kind) {
    return kind === "sync" ? BC.T("kind/sync", "Sync") : kind === "versioned" ? BC.T("kind/versioned", "Versioned") : BC.T("kind/mirror", "Mirror");
};

BC.kindGlyph = function (kind) {
    return kind === "sync" ? "sync alternate" : kind === "versioned" ? "archive" : "clone outline";
};

BC.kindIcon = function (kind, extra) {
    return '<div class="kind-ico ' + BC.esc(kind || "mirror") + (extra ? " " + extra : "") + '"><i class="' + BC.kindGlyph(kind) + ' icon"></i></div>';
};

// taskIcon is the icon of a run: backup, check, restore, repair, health
// check or restore test.
BC.taskIcon = function (task) {
    var glyph = {
        verify: "check square outline", restore: "undo", repair: "wrench", scrub: "heartbeat", drill: "flask", copy: "clone outline",
        sync: "shield alternate", fix: "wrench", rebuild: "hdd outline", dissolve: "trash alternate outline"
    }[task] || "history";
    var check = task === "verify" || task === "scrub" || task === "drill";
    return '<div class="kind-ico' + (check ? " check" : "") + '"><i class="' + glyph + ' icon"></i></div>';
};

// taskName names a kind of run, for tables.
BC.taskName = function (task) {
    var m = {
        verify: ["run/check", "Check"],
        restore: ["run/restore", "Restore"],
        repair: ["run/repair", "Repair"],
        scrub: ["run/scrub", "Health check"],
        drill: ["run/drill", "Restore test"],
        copy: ["run/copy", "Copy"],
        sync: ["run/sync", "Sync"],
        fix: ["run/repair", "Repair"],
        rebuild: ["run/rebuild", "Rebuild"],
        dissolve: ["run/dissolve", "Removal"]
    }[task] || ["run/backup", "Backup"];
    return BC.T(m[0], m[1]);
};

// triggerText says what started a run.
BC.triggerText = function (trigger) {
    var m = {
        schedule: ["run/byschedule", "Started by its schedule"],
        connected: ["run/byconnected", "Started when its drive was connected"],
        live: ["run/bylive", "Started by changes in the folder"],
        disk: ["run/bydisk", "Started because a disk reported a problem"]
    }[trigger] || ["run/bymanual", "Started by hand"];
    return BC.T(m[0], m[1]);
};

BC.healthText = function (h) {
    var map = {
        ok: ["health/ok", "Up to date"],
        never: ["health/never", "Has not run yet"],
        paused: ["health/paused", "Paused"],
        failed: ["health/failed", "The last run failed"],
        stopped: ["health/stopped", "Stopped by a safety check"],
        damaged: ["health/damaged", "Damaged files found"],
        noSuccess: ["health/noSuccess", "No run has finished yet"],
        overdue: ["health/overdue", "No backup for a long time"],
        late: ["health/late", "The backup is late"],
        fileErrors: ["health/fileErrors", "Some files were not copied"],
        canceled: ["health/canceled", "The last run was canceled"],
        suspect: ["health/suspect", "A safety check flagged the last snapshot"],
        drillFailed: ["health/drillFailed", "A restore test failed"],
        waitTarget: ["health/waitTarget", "Waiting for the backup drive"],
        waitSource: ["health/waitSource", "Waiting for the drive with the files"],
        targetFailing: ["health/targetFailing", "The backup disk is failing"],
        targetWorn: ["health/targetWorn", "The backup disk shows wear"],
        sourceDisk: ["health/sourceDisk", "The disk with the files reports a problem"],
        diskFull: ["health/diskFull", "The backup drive is almost full"],
        fillsSoon: ["health/fillsSoon", "The backup drive fills up soon"],
        copyWaitTarget: ["health/copyWaitTarget", "A copy waits for its drive"],
        copyFailed: ["health/copyFailed", "A copy of the backup failed"],
        copyStopped: ["health/copyStopped", "A safety check stopped a copy"],
        copyErrors: ["health/copyErrors", "A copy finished with problems"],
        copyLate: ["health/copyLate", "A copy is out of date"],
        liveOff: ["health/liveOff", "Changes are not followed"]
    };
    var m = map[h && h.code] || ["", (h && h.reason) || ""];
    return m[0] ? BC.T(m[0], m[1]) : m[1];
};

// pill shows a job's state: its task when one runs, else its health.
BC.jobPill = function (job) {
    if (job.task) {
        return BC.taskPill(job.task);
    }
    var level = (job.health && job.health.level) || "never";
    return '<span class="pill ' + BC.esc(level) + '">' + BC.esc(BC.healthText(job.health)) + "</span>";
};

BC.taskPill = function (t) {
    var running = {
        verify: ["task/checking", "Checking"],
        restore: ["task/restoring", "Restoring"],
        repair: ["task/repairing", "Repairing"],
        scrub: ["task/checking", "Checking"],
        drill: ["task/drilling", "Testing a restore"],
        copy: ["task/copying", "Copying"],
        sync: ["task/syncing", "Syncing"],
        fix: ["task/repairing", "Repairing"],
        rebuild: ["task/rebuilding", "Rebuilding"],
        dissolve: ["task/removing", "Removing"]
    }[t.kind] || ["task/running", "Backing up"];
    var map = {
        queued: ["idle", "task/queued", "Queued"],
        running: ["running", running[0], running[1]],
        waiting: ["warning", "task/waiting", "Needs you"],
        canceling: ["idle", "task/canceling", "Stopping"]
    };
    var m = map[t.state] || map.running;
    return '<span class="pill ' + m[0] + '">' + BC.esc(BC.T(m[1], m[2])) + "</span>";
};

BC.statusInfo = function (status) {
    var map = {
        ok: ["ok", "status/ok", "Finished"],
        errors: ["warning", "status/errors", "Finished with problems"],
        stopped: ["error", "status/stopped", "Stopped by a safety check"],
        failed: ["error", "status/failed", "Failed"],
        canceled: ["idle", "status/canceled", "Canceled"],
        verified: ["ok", "status/verified", "Checked: all good"],
        damaged: ["error", "status/damaged", "Checked: problems found"],
        suspect: ["warning", "status/suspect", "Kept, but flagged"],
        dryRun: ["idle", "status/dryRun", "Trial run"]
    };
    var m = map[status] || ["idle", "", status];
    return { level: m[0], text: m[1] ? BC.T(m[1], m[2]) : m[2] };
};

BC.statusPill = function (status) {
    var s = BC.statusInfo(status);
    return '<span class="pill ' + s.level + '">' + BC.esc(s.text) + "</span>";
};

BC.phaseText = function (phase) {
    var map = {
        scan: ["phase/scan", "Looking for changes"],
        plan: ["phase/plan", "Planning"],
        guard: ["phase/guard", "Running safety checks"],
        apply: ["phase/apply", "Copying"],
        parity: ["phase/parity", "Computing parity"],
        verify: ["phase/verify", "Checking"],
        commit: ["phase/commit", "Finishing"],
        repair: ["phase/repair", "Repairing"],
        protect: ["phase/protect", "Storing self-repair data"]
    };
    var m = map[phase];
    return m ? BC.T(m[0], m[1]) : "";
};

var DAY_KEYS = [["day/sun", "Sun"], ["day/mon", "Mon"], ["day/tue", "Tue"], ["day/wed", "Wed"], ["day/thu", "Thu"], ["day/fri", "Fri"], ["day/sat", "Sat"]];

BC.dayName = function (d) {
    return BC.T(DAY_KEYS[d][0], DAY_KEYS[d][1]);
};

BC.scheduleText = function (s) {
    if (!s) {
        return "";
    }
    var text;
    switch (s.type) {
        case "interval":
            text = s.every % 60 === 0 ?
                (s.every === 60 ? BC.T("sched/everyHour", "Every hour") : BC.T("sched/everyHours", "Every {n} hours", { n: s.every / 60 })) :
                BC.T("sched/everyMinutes", "Every {n} minutes", { n: s.every });
            break;
        case "daily":
            text = BC.T("sched/daily", "Every day at {at}", { at: s.at });
            break;
        case "weekly":
            var days = (s.days || []).slice().sort().map(BC.dayName).join(", ");
            text = BC.T("sched/weekly", "{days} at {at}", { days: days, at: s.at });
            break;
        case "cron":
            text = BC.T("sched/cron", "Cron: {expr}", { expr: s.cron });
            break;
        case "after":
            return BC.T("sched/after", "After each backup");
        case "live":
            return BC.T("sched/live", "As files change, all of it daily at {at}", { at: s.at });
        case "connected":
            text = BC.T("sched/connected", "When the drive is connected");
            if (s.every > 0) {
                text += BC.T("sched/connectedEvery", ", then every {n} hours", { n: Math.round(s.every / 60) });
            }
            return text;
        default:
            return BC.T("sched/manual", "Only when you run it");
    }
    if (s.window) {
        text += BC.T("sched/window", ", between {from} and {to}", { from: s.window.from, to: s.window.to });
    }
    return text;
};

BC.driveName = function (vpath) {
    var p = String(vpath || "");
    var i = p.indexOf(":/");
    return i > 0 ? p.substring(0, i) : p;
};

/*
    Small UI pieces
*/
BC.toast = function (text, bad) {
    var el = $("#toast");
    el.text(text).toggleClass("bad", !!bad).prop("hidden", false);
    clearTimeout(BC._toastTimer);
    BC._toastTimer = setTimeout(function () {
        el.prop("hidden", true);
    }, bad ? 5200 : 2800);
};

BC.fail = function (err) {
    BC.toast(String(err || BC.T("error/request", "The request failed")), true);
};

BC.bar = function (percent, cls) {
    var known = percent !== null && percent !== undefined && percent >= 0;
    var w = known ? Math.max(0, Math.min(100, percent)) : 30;
    return '<div class="bar' + (known ? "" : " indeterminate") + (cls ? " " + cls : "") + '"><div class="fill" style="width:' + w + '%"></div></div>';
};

// openLayer shows a dialog; closeLayer removes it.
BC.openLayer = function (html) {
    var layer = $("#layer");
    layer.html(html).prop("hidden", false);
    return layer.children().first();
};

BC.closeLayer = function () {
    $("#layer").prop("hidden", true).empty();
};
