/*
    Backup Center - Restore

    The Restore page (#restore, #restore=<job id>) browses the snapshots of
    versioned backups: a timeline on the left, the files of the picked
    snapshot on the right, search across every snapshot, the versions of
    one file, and what changed between two snapshots. Restores are queued
    in the Backup Center and show on the Overview while they run.

    Also here: importing a backup made elsewhere (disaster recovery), and
    the keys of encrypted backups (passphrase, recovery kit).

    The page keeps its state in BC.R and is not redrawn on a timer, so a
    selection is never lost under the user's hands.
*/

BC.R = {
    jobs: null,
    job: "",
    snaps: null,
    encrypted: false,
    snap: "",
    path: "",
    nodes: null,
    sel: {},
    removed: false,
    guard: {},
    query: "",
    results: null,
    error: ""
};

function rJob() {
    return (BC.R.jobs || []).filter(function (j) {
        return j.id === BC.R.job;
    })[0];
}

function rSnap() {
    return (BC.R.snaps || []).filter(function (s) {
        return s.id === BC.R.snap;
    })[0];
}

// pinText says why a snapshot is pinned, in the user's language when the
// reason is one the server writes.
function pinText(s) {
    var r = s.reason || "";
    if (r.indexOf("kept because the next run found") === 0) {
        return BC.T("restore/pinnedAuto", "Pinned when the snapshot after it was flagged");
    }
    if (r.indexOf("Pinned by ") === 0) {
        return BC.T("restore/pinnedBy", "Pinned by {user}", { user: r.substring(10) });
    }
    return r || BC.T("restore/pinned", "Pinned");
}

// flagText lists what the safety checks found in a snapshot: from its run
// record when there is one, else the server's own words.
function flagText(s) {
    var f = BC.R.guard[s.id];
    if (f && f.length) {
        return f.map(BC.findingText).join(BC.T("keep/sep", ", "));
    }
    return (s.findings || []).join("; ") || BC.T("restore/suspect", "Flagged by a safety check");
}

function joinPath(dir, name) {
    return dir ? dir + "/" + name : name;
}

function nodeIcon(n) {
    return n.type === "dir" ? "folder" : "file outline";
}

BC.pages.restore = function (el, id) {
    return BC.get("system/backup/jobs/list", allParam()).then(function (jobs) {
        var R = BC.R;
        R.jobs = (jobs || []).filter(function (j) {
            return j.kind === "versioned";
        });
        if (R.jobs.length === 0) {
            el.html('<div class="card empty"><div class="big"><i class="undo icon"></i></div><h3>' +
                BC.esc(BC.T("restore/emptyTitle", "No snapshots to restore from yet")) + "</h3><p>" +
                BC.esc(BC.T("restore/emptyText", "A versioned backup keeps snapshots of a folder: you can go back to any of them, file by file. Make one, or import a backup from a disk.")) + "</p>" +
                '<div class="row" style="justify-content:center"><button class="btn primary" data-act="new"><i class="plus icon"></i>' + BC.esc(BC.T("action/new", "New backup")) + "</button>" +
                '<button class="btn" data-ract="import"><i class="download icon"></i>' + BC.esc(BC.T("import/action", "Import a backup")) + "</button></div></div>");
            return false;
        }
        var want = id || R.job;
        if (!R.jobs.some(function (j) { return j.id === want; })) {
            want = R.jobs[0].id;
        }
        if (want !== R.job) {
            R.job = want;
            R.snaps = null;
            R.snap = "";
            R.path = "";
            R.sel = {};
            R.results = null;
            R.query = "";
        }
        drawRestore(el);
        return loadSnapshots().then(function () {
            return false;
        });
    });
};

function drawRestore(el) {
    var R = BC.R;
    el = el || $("#page");
    var job = rJob();
    var options = R.jobs.map(function (j) {
        return '<option value="' + BC.esc(j.id) + '"' + (j.id === R.job ? " selected" : "") + ">" + BC.esc(j.name + (BC.state.all ? " (" + j.owner + ")" : "")) + "</option>";
    }).join("");
    $("#pageTitle").text(BC.T("nav/restore", "Restore"));
    el.html('<div class="restore">' +
        '<div class="restore-bar">' +
        '<select class="input rjob" id="rJob">' + options + "</select>" +
        '<div class="rsearch"><i class="search icon"></i><input class="input" id="rSearch" placeholder="' + BC.esc(BC.T("restore/search", "Find a file in every snapshot")) + '" value="' + BC.esc(R.query) + '"></div>' +
        '<div class="spacer"></div>' +
        '<button class="btn" data-ract="import"><i class="download icon"></i><span class="hide-narrow">' + BC.esc(BC.T("import/action", "Import a backup")) + "</span></button>" +
        "</div>" +
        (job && job.health && job.health.level === "error" && job.health.code === "failed" && job.versioned && job.versioned.encrypted ?
            '<div class="note warn"><i class="key icon"></i><div>' + BC.esc(BC.T("keys/maybeNeeded", "If the last run failed because the passphrase could not be used, enter it again on the backup's page.")) + "</div></div>" : "") +
        '<div class="restore-cols"><div class="card timeline" id="rTimeline"></div><div class="card browser" id="rBrowser"></div></div></div>');
    drawTimeline();
    drawBrowser();
}

function loadSnapshots() {
    var R = BC.R;
    var job = R.job;
    BC.get("system/backup/runs/list", { job: job, limit: 200 }).then(function (runs) {
        if (job !== R.job) {
            return;
        }
        R.guard = {};
        (runs || []).forEach(function (r) {
            if (r.snapshot && r.guard && r.guard.findings) {
                R.guard[r.snapshot] = r.guard.findings;
            }
        });
        if (rSnap() && rSnap().suspect && !R.results) {
            drawBrowser();
        }
    });
    return BC.get("system/backup/snapshots/list", { job: job, removed: R.removed ? "true" : "false" }).then(function (res) {
        if (job !== R.job) {
            return;
        }
        R.error = "";
        R.snaps = res.snapshots || [];
        R.encrypted = !!res.encrypted;
        var live = R.snaps.filter(function (s) { return !s.removed; });
        if (!rSnap()) {
            R.snap = live.length ? live[0].id : (R.snaps.length ? R.snaps[0].id : "");
            R.path = "";
            R.sel = {};
        }
        drawTimeline();
        return loadFolder();
    }, function (err) {
        R.error = String(err);
        R.snaps = [];
        drawTimeline();
        drawBrowser();
    });
}

function drawTimeline() {
    var R = BC.R;
    var el = $("#rTimeline");
    if (!el.length) {
        return;
    }
    if (R.snaps === null) {
        el.html('<div class="empty"><i class="circle notch loading icon"></i></div>');
        return;
    }
    if (R.error) {
        el.html('<div class="note bad" style="margin:12px"><i class="times circle icon"></i><div>' + BC.esc(R.error) + "</div></div>");
        return;
    }
    // The removed toggle stays in reach even when every snapshot was removed
    var html = '<div class="tl-head"><span>' + BC.esc(BC.T("restore/snapshots", "{n} snapshots", { n: BC.count(R.snaps.filter(function (s) { return !s.removed; }).length) })) + "</span>" +
        '<label class="check inline"><input type="checkbox" id="rRemoved"' + (R.removed ? " checked" : "") + "><span>" + BC.esc(BC.T("restore/showRemoved", "Show removed")) + "</span></label></div>";
    if (R.snaps.length === 0) {
        el.html(html + '<div class="empty"><div class="big"><i class="clock outline icon"></i></div><p>' +
            BC.esc(BC.T("restore/noSnapshots", "This backup has no snapshots yet. They appear here after its first run.")) + "</p></div>");
        return;
    }
    var day = "";
    R.snaps.forEach(function (s) {
        var d = new Date(s.time);
        var dayText = d.toLocaleDateString(BC.lang(), { weekday: "short", year: "numeric", month: "short", day: "numeric" });
        if (dayText !== day) {
            day = dayText;
            html += '<div class="tl-day">' + BC.esc(dayText) + "</div>";
        }
        var flags = "";
        if (s.pinned) {
            flags += '<i class="thumbtack icon" title="' + BC.esc(pinText(s)) + '"></i>';
        }
        if (s.suspect) {
            flags += '<i class="exclamation triangle icon warn" title="' + BC.esc(BC.T("restore/suspect", "Flagged by a safety check")) + '"></i>';
        }
        html += '<div class="tl-item' + (s.id === R.snap ? " on" : "") + (s.removed ? " removed" : "") + '" data-snap="' + BC.esc(s.id) + '">' +
            '<div class="tl-time">' + BC.esc(d.toLocaleTimeString(BC.lang(), { hour: "2-digit", minute: "2-digit" })) + "</div>" +
            '<div class="tl-sub">' + BC.esc(s.removed ? BC.T("restore/removedTag", "Removed") :
                BC.T("restore/snapStats", "{files} files, {size}", { files: BC.count(s.stats.files), size: BC.bytes(s.stats.bytes) })) + "</div>" +
            '<div class="tl-flags">' + flags + "</div></div>";
    });
    el.html(html);
}

function loadFolder() {
    var R = BC.R;
    if (!R.snap) {
        R.nodes = [];
        drawBrowser();
        return $.Deferred().resolve().promise();
    }
    R.nodes = null;
    drawBrowser();
    var want = R.job + "|" + R.snap + "|" + R.path;
    return BC.get("system/backup/snapshots/tree", { job: R.job, snapshot: R.snap, path: R.path }).then(function (res) {
        if (want !== R.job + "|" + R.snap + "|" + R.path) {
            return;
        }
        R.nodes = (res.nodes || []).sort(function (a, b) {
            if ((a.type === "dir") !== (b.type === "dir")) {
                return a.type === "dir" ? -1 : 1;
            }
            return a.name.localeCompare(b.name, BC.lang(), { numeric: true, sensitivity: "base" });
        });
        drawBrowser();
    }, function (err) {
        R.nodes = [];
        R.folderError = String(err);
        drawBrowser();
        R.folderError = "";
    });
}

function selectedPaths() {
    return Object.keys(BC.R.sel).filter(function (k) {
        return BC.R.sel[k];
    });
}

function drawBrowser() {
    var R = BC.R;
    var el = $("#rBrowser");
    if (!el.length) {
        return;
    }
    if (R.results) {
        drawResults(el);
        return;
    }
    var s = rSnap();
    if (!s) {
        el.html(R.snaps && R.snaps.length === 0 ? "" : '<div class="empty"><i class="circle notch loading icon"></i></div>');
        return;
    }
    var head = '<div class="br-head"><div style="flex:1;min-width:0"><h3>' + BC.esc(BC.date(s.time)) + "</h3>" +
        '<div class="muted">' + BC.esc(BC.T("restore/snapLine", "{files} files, {size} · from {source}", {
            files: BC.count(s.stats.files), size: BC.bytes(s.stats.bytes), source: s.source || "-"
        })) + "</div>" +
        '</div><div class="br-acts">';
    if (s.removed) {
        head += '<button class="btn small" data-ract="unforget"><i class="undo icon"></i>' + BC.esc(BC.T("restore/unforget", "Bring back")) + "</button>";
    } else {
        head += '<button class="btn small" data-ract="diff" title="' + BC.esc(BC.T("restore/diffHint", "What changed since the snapshot before")) + '"><i class="exchange icon"></i><span class="hide-narrow">' + BC.esc(BC.T("restore/diff", "Changes")) + "</span></button>" +
            '<button class="btn small" data-ract="' + (s.pinned ? "unpin" : "pin") + '" title="' + BC.esc(s.pinned ? BC.T("restore/unpinHint", "Let the retention rules remove it again") : BC.T("restore/pinHint", "Keep it whatever the retention rules say")) + '"><i class="thumbtack icon"></i><span class="hide-narrow">' +
            BC.esc(s.pinned ? BC.T("restore/unpin", "Unpin") : BC.T("restore/pin", "Pin")) + "</span></button>" +
            '<button class="btn small ghost danger" data-ract="forget" title="' + BC.esc(BC.T("restore/forget", "Remove snapshot")) + '"' + (s.pinned ? " disabled" : "") + '><i class="trash alternate outline icon"></i></button>';
    }
    head += "</div></div>";
    if (s.suspect) {
        head += '<div class="note warn br-note"><i class="exclamation triangle icon"></i><div>' +
            BC.esc(BC.T("restore/suspectText", "A safety check flagged this snapshot: {what}. Older snapshots are safe to restore from.", {
                what: flagText(s)
            })) + "</div></div>";
    } else if (s.pinned) {
        head += '<div class="note br-note"><i class="thumbtack icon"></i><div>' + BC.esc(pinText(s)) + "</div></div>";
    }

    var crumbs = '<div class="crumbs"><a data-rpath="">' + BC.esc(BC.T("restore/top", "Top")) + "</a>";
    var acc = "";
    R.path.split("/").filter(Boolean).forEach(function (part) {
        acc = joinPath(acc, part);
        crumbs += '<i class="angle right icon"></i><a data-rpath="' + BC.esc(acc) + '">' + BC.esc(part) + "</a>";
    });
    crumbs += "</div>";

    var list;
    if (R.nodes === null) {
        list = '<div class="empty"><i class="circle notch loading icon"></i></div>';
    } else if (R.folderError) {
        list = '<div class="note bad" style="margin:12px 0"><i class="times circle icon"></i><div>' + BC.esc(R.folderError) + "</div></div>";
    } else if (R.nodes.length === 0) {
        list = '<div class="empty"><p>' + BC.esc(BC.T("restore/emptyFolder", "This folder was empty.")) + "</p></div>";
    } else {
        var all = R.nodes.length > 0 && R.nodes.every(function (n) { return R.sel[n.path]; });
        list = '<div class="files"><div class="frow fhead"><label class="fcheck"><input type="checkbox" id="rAll"' + (all ? " checked" : "") + '></label>' +
            '<span class="fname">' + BC.esc(BC.T("col/name", "Name")) + '</span><span class="fdate hide-narrow">' + BC.esc(BC.T("col/modified", "Modified")) +
            '</span><span class="fsize">' + BC.esc(BC.T("col/size", "Size")) + '</span><span class="facts-col"></span></div>' +
            R.nodes.map(function (n) {
                return '<div class="frow' + (R.sel[n.path] ? " on" : "") + '" data-node="' + BC.esc(n.path) + '" data-type="' + BC.esc(n.type) + '">' +
                    '<label class="fcheck"><input type="checkbox"' + (R.sel[n.path] ? " checked" : "") + "></label>" +
                    '<span class="fname"><i class="' + nodeIcon(n) + ' icon"></i><span>' + BC.esc(n.name) + "</span></span>" +
                    '<span class="fdate hide-narrow">' + BC.esc(BC.date(n.mtime)) + "</span>" +
                    '<span class="fsize">' + (n.type === "dir" ? "" : BC.esc(BC.bytes(n.size))) + "</span>" +
                    '<span class="facts-col">' +
                    (n.type === "file" ? '<button class="icon-btn" data-ract="versions" data-path="' + BC.esc(n.path) + '" title="' + BC.esc(BC.T("restore/versions", "Versions")) + '"><i class="history icon"></i></button>' : "") +
                    '<button class="icon-btn" data-ract="download" data-path="' + BC.esc(n.path) + '" title="' + BC.esc(n.type === "dir" ? BC.T("restore/downloadZip", "Download as zip") : BC.T("restore/download", "Download")) + '"><i class="download icon"></i></button>' +
                    "</span></div>";
            }).join("") + "</div>";
    }
    var sel = selectedPaths();
    var bar = '<div class="br-foot"><span class="muted">' + BC.esc(sel.length ? BC.T("restore/selected", "{n} selected", { n: BC.count(sel.length) }) :
        BC.T("restore/pickHint", "Pick files and folders to restore, or restore this whole folder.")) + "</span><div class=\"spacer\"></div>" +
        (s.removed ? "" : '<button class="btn primary" data-ract="restore"><i class="undo icon"></i>' + BC.esc(sel.length ? BC.T("restore/restoreSel", "Restore") :
            (R.path ? BC.T("restore/restoreFolder", "Restore this folder") : BC.T("restore/restoreAll", "Restore everything"))) + "</button>") + "</div>";
    el.html(head + crumbs + list + bar);
}

function drawResults(el) {
    var R = BC.R;
    var head = '<div class="br-head"><div style="flex:1;min-width:0"><h3>' + BC.esc(BC.T("restore/resultsFor", "Files named like “{q}”", { q: R.query })) + "</h3>" +
        '<div class="muted">' + BC.esc(R.results === "loading" ? BC.T("restore/searching", "Searching every snapshot...") :
            BC.T("restore/found", "{n} found", { n: BC.count(R.results.length) }) + (R.more ? " · " + BC.T("restore/more", "showing the first ones") : "")) + "</div></div>" +
        '<div class="br-acts"><button class="btn small" data-ract="clearSearch"><i class="close icon"></i>' + BC.esc(BC.T("restore/clear", "Clear")) + "</button></div></div>";
    if (R.results === "loading") {
        el.html(head + '<div class="empty"><i class="circle notch loading icon"></i></div>');
        return;
    }
    if (R.results.length === 0) {
        el.html(head + '<div class="empty"><p>' + BC.esc(BC.T("restore/noResults", "No snapshot holds a file with that name.")) + "</p></div>");
        return;
    }
    el.html(head + '<div class="files">' + R.results.map(function (h, i) {
        var dir = h.path.lastIndexOf("/") > 0 ? h.path.substring(0, h.path.lastIndexOf("/")) : "";
        return '<div class="frow result" data-hit="' + i + '"><span class="fname"><i class="' + nodeIcon(h) + ' icon"></i><span>' + BC.esc(h.name) +
            '<small class="mono">' + BC.esc(dir || "/") + "</small></span></span>" +
            '<span class="fdate">' + BC.esc(BC.date(h.time)) + "</span>" +
            '<span class="fsize">' + (h.type === "dir" ? "" : BC.esc(BC.bytes(h.size))) + "</span></div>";
    }).join("") + "</div>");
}

/*
    Events of the page
*/
$(document).on("change", "#rJob", function () {
    location.hash = "#restore=" + encodeURIComponent($(this).val());
});

$(document).on("change", "#rRemoved", function () {
    BC.R.removed = this.checked;
    BC.R.snaps = null;
    drawTimeline();
    loadSnapshots();
});

$(document).on("click", "#rTimeline [data-snap]", function () {
    var R = BC.R;
    var id = $(this).attr("data-snap");
    if (id === R.snap && !R.results) {
        return;
    }
    R.snap = id;
    R.sel = {};
    R.results = null;
    $("#rTimeline .tl-item").removeClass("on");
    $(this).addClass("on");
    loadFolder();
});

$(document).on("click", "#rBrowser [data-rpath]", function () {
    BC.R.path = $(this).attr("data-rpath");
    BC.R.sel = {};
    loadFolder();
});

$(document).on("click", "#rBrowser .frow[data-node]", function (e) {
    var R = BC.R;
    var p = $(this).attr("data-node");
    if ($(e.target).closest(".fcheck").length) {
        R.sel[p] = $(this).find(".fcheck input").is(":checked");
        $(this).toggleClass("on", R.sel[p]);
        drawFootOnly();
        return;
    }
    if ($(this).attr("data-type") === "dir") {
        R.path = p;
        R.sel = {};
        loadFolder();
        return;
    }
    R.sel[p] = !R.sel[p];
    drawBrowser();
});

$(document).on("change", "#rAll", function () {
    var on = this.checked;
    (BC.R.nodes || []).forEach(function (n) {
        BC.R.sel[n.path] = on;
    });
    drawBrowser();
});

function drawFootOnly() {
    // The checkbox already shows the change; redraw for the counts
    var top = $("#rBrowser .files").scrollTop();
    drawBrowser();
    $("#rBrowser .files").scrollTop(top);
}

$(document).on("keydown", "#rSearch", function (e) {
    if (e.key !== "Enter") {
        return;
    }
    var R = BC.R;
    var q = $.trim($(this).val());
    R.query = q;
    if (!q) {
        R.results = null;
        drawBrowser();
        return;
    }
    R.results = "loading";
    drawBrowser();
    BC.get("system/backup/snapshots/search", { job: R.job, q: q }).then(function (res) {
        if (R.query !== q) {
            return;
        }
        R.results = (res.results || []).sort(function (a, b) {
            return new Date(b.time) - new Date(a.time);
        });
        R.more = !!res.more;
        drawBrowser();
    }, function (err) {
        R.results = null;
        drawBrowser();
        BC.fail(err);
    });
});

$(document).on("click", "#rBrowser [data-hit]", function () {
    var R = BC.R;
    var h = R.results[parseInt($(this).attr("data-hit"), 10)];
    R.results = null;
    R.snap = h.snapshot;
    R.path = h.path.lastIndexOf("/") > 0 ? h.path.substring(0, h.path.lastIndexOf("/")) : "";
    R.sel = {};
    R.sel[h.path] = true;
    drawTimeline();
    var item = $('#rTimeline [data-snap="' + h.snapshot + '"]');
    if (item.length) {
        item[0].scrollIntoView({ block: "nearest" });
    }
    loadFolder();
});

$(document).on("click", "[data-ract]", function (e) {
    e.stopPropagation();
    var btn = $(this);
    if (btn.prop("disabled") || btn.hasClass("disabled")) {
        return;
    }
    var R = BC.R;
    var s = rSnap();
    switch (btn.attr("data-ract")) {
        case "import":
            BC.openImport();
            break;
        case "clearSearch":
            R.results = null;
            R.query = "";
            $("#rSearch").val("");
            drawBrowser();
            break;
        case "download":
            window.open(BC.root + "system/backup/snapshots/download?" + $.param({ job: R.job, snapshot: R.snap, path: btn.attr("data-path") }));
            break;
        case "versions":
            showVersions(btn.attr("data-path"));
            break;
        case "restore":
            openRestoreDialog();
            break;
        case "diff":
            showDiff();
            break;
        case "pin":
        case "unpin":
        case "unforget":
            snapChange(btn.attr("data-ract"), s.id);
            break;
        case "forget":
            ssConfirm({
                title: BC.T("restore/forgetTitle", "Remove this snapshot?"),
                text: BC.T("restore/forgetText", "It stays in the removed list for 7 days and can be brought back until then. After that, the space only it used is freed."),
                confirmLabel: BC.T("action/remove", "Remove"),
                danger: true
            }, function () {
                snapChange("forget", s.id);
            });
            break;
    }
});

function snapChange(what, id) {
    BC.post("system/backup/snapshots/" + what, { job: BC.R.job, snapshot: id }).then(function () {
        if (what === "forget" && !BC.R.removed) {
            BC.R.snap = "";
        }
        loadSnapshots();
    }, BC.fail);
}

/*
    Restore dialog
*/
function openRestoreDialog() {
    var R = BC.R;
    var job = rJob();
    var s = rSnap();
    var sel = selectedPaths();
    var paths = sel.length ? sel : (R.path ? [R.path] : []);
    var base = R.path;
    if (!sel.length && R.path) {
        // Restoring the folder itself: it lands by its name in its parent
        base = R.path.lastIndexOf("/") > 0 ? R.path.substring(0, R.path.lastIndexOf("/")) : "";
    }
    var original = (job.source.replace(/\/+$/, "") + (base ? "/" + base : "")).replace(/:$/, ":/");
    if (!/:\//.test(original)) {
        original += "/";
    }
    // The server's own settings are never written over the running server
    var system = job.source === "system:/";
    var what = paths.length === 0 ? BC.T("restore/whatAll", "Everything in this snapshot") :
        paths.length === 1 ? paths[0] : BC.T("restore/whatMany", "{n} items", { n: BC.count(paths.length) });
    var dlg = BC.openLayer('<div class="dialog narrow" id="restoreDlg"><div class="dialog-head"><div class="kind-ico"><i class="undo icon"></i></div><h2>' +
        BC.esc(BC.T("restore/title", "Restore")) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<div class="review"><div><span>' + BC.esc(BC.T("restore/what", "What")) + '</span><b class="mono">' + BC.esc(what) + "</b></div>" +
        '<div><span>' + BC.esc(BC.T("restore/from", "From")) + "</span><b>" + BC.esc(BC.date(s.time)) + "</b></div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("restore/where", "Restore to")) + "</label>" +
        (system ? '<div class="note"><i class="server icon"></i><div>' + BC.esc(BC.T("restore/systemNote", "Settings and accounts are restored into a folder, never over the running server. To bring a server back, stop it and copy them into its system folder, or restore them there with the arozbackup tool.")) + "</div></div>" :
            '<div class="choices two" id="rWhere">' +
            '<div class="choice on" data-where="original"><i class="map marker alternate icon ico"></i><div><b>' + BC.esc(BC.T("restore/original", "Where it was")) + '</b><small class="mono">' + BC.esc(original) + "</small></div></div>" +
            '<div class="choice" data-where="other"><i class="folder open outline icon ico"></i><div><b>' + BC.esc(BC.T("restore/other", "Another folder")) + "</b><small>" + BC.esc(BC.T("restore/otherHint", "Leave the current files alone")) + "</small></div></div></div>") +
        '<div class="path-pick" id="rOtherRow"' + (system ? "" : " hidden") + '><input class="input" id="rOther" placeholder="user:/Restored"><button class="btn" id="rBrowse"><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("restore/conflict", "When a file is already there")) + "</label>" +
        '<label class="check"><input type="radio" name="rConflict" value="keepBoth" checked><span>' + BC.esc(BC.T("restore/keepBoth", "Keep both")) + "<small>" + BC.esc(BC.T("restore/keepBothHint", "The restored file gets the snapshot's date in its name.")) + "</small></span></label>" +
        '<label class="check"><input type="radio" name="rConflict" value="skip"><span>' + BC.esc(BC.T("restore/skip", "Keep the current file")) + "</span></label>" +
        '<label class="check"><input type="radio" name="rConflict" value="overwrite"><span>' + BC.esc(BC.T("restore/overwrite", "Replace it with the backed up one")) + "</span></label></div>" +
        '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" id="rGo"><i class="undo icon"></i>' + BC.esc(BC.T("restore/start", "Restore")) + "</button></div></div>");
    var where = system ? "other" : "original";
    dlg.on("click", "[data-where]", function () {
        where = $(this).attr("data-where");
        dlg.find("[data-where]").removeClass("on");
        $(this).addClass("on");
        $("#rOtherRow").prop("hidden", where !== "other");
        if (where === "other") {
            $("#rOther").trigger("focus");
        }
    });
    $("#rBrowse").on("click", function () {
        pickFolder($("#rOther").val() || "user:/", function (p) {
            $("#rOther").val(p);
        });
    });
    $("#rGo").on("click", function () {
        var to = where === "other" ? $.trim($("#rOther").val()) : original;
        if (!/^[^\/:]+:\//.test(to)) {
            BC.toast(BC.T("restore/needFolder", "Pick the folder to restore into"), true);
            return;
        }
        var go = $(this).addClass("disabled");
        BC.post("system/backup/snapshots/restore", {
            job: R.job,
            snapshot: s.id,
            paths: JSON.stringify(paths),
            base: base,
            to: to,
            conflict: $("input[name=rConflict]:checked").val()
        }).then(function () {
            BC.closeLayer();
            R.sel = {};
            drawBrowser();
            BC.toast(BC.T("restore/started", "Restoring. It shows on the Overview until it is done."));
        }, function (err) {
            go.removeClass("disabled");
            BC.fail(err);
        });
    });
}

/*
    Versions of one file, and what changed between two snapshots
*/
function showVersions(p) {
    var R = BC.R;
    BC.get("system/backup/snapshots/versions", { job: R.job, path: p }).then(function (list) {
        var rows = (list || []).map(function (v, i) {
            return '<div class="frow"><span class="fname"><i class="file outline icon"></i><span>' + BC.esc(BC.date(v.time)) +
                (i === 0 ? ' <span class="muted">' + BC.esc(BC.T("restore/newest", "(newest)")) + "</span>" : "") +
                "<small>" + BC.esc(v.count > 1 ? BC.T("restore/inSnapshots", "In {n} snapshots since {first}", { n: v.count, first: BC.date(v.first) }) :
                    BC.T("restore/inOne", "In 1 snapshot")) + "</small></span></span>" +
                '<span class="fsize">' + BC.esc(BC.bytes(v.size)) + "</span>" +
                '<span class="facts-col"><button class="icon-btn" data-vgo="' + BC.esc(v.snapshot) + '" title="' + BC.esc(BC.T("restore/openSnap", "Open this snapshot")) + '"><i class="folder open outline icon"></i></button>' +
                '<a class="icon-btn" href="' + BC.esc(BC.root + "system/backup/snapshots/download?" + $.param({ job: R.job, snapshot: v.snapshot, path: p })) + '" target="_blank" title="' +
                BC.esc(BC.T("restore/download", "Download")) + '"><i class="download icon"></i></a></span></div>';
        }).join("");
        var dlg = BC.openLayer('<div class="dialog narrow"><div class="dialog-head"><div class="kind-ico"><i class="history icon"></i></div><h2>' +
            BC.esc(p.substring(p.lastIndexOf("/") + 1)) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
            '<p class="lead">' + BC.esc(BC.T("restore/versionsLead", "Every different version of this file the snapshots hold, newest first.")) + "</p>" +
            '<div class="files">' + (rows || '<div class="empty"><p>' + BC.esc(BC.T("restore/noVersions", "No snapshot holds this file.")) + "</p></div>") + "</div>" +
            '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button></div></div>");
        dlg.on("click", "[data-vgo]", function () {
            R.snap = $(this).attr("data-vgo");
            R.path = p.lastIndexOf("/") > 0 ? p.substring(0, p.lastIndexOf("/")) : "";
            R.sel = {};
            R.sel[p] = true;
            BC.closeLayer();
            drawTimeline();
            loadFolder();
        });
    }, BC.fail);
}

function showDiff() {
    var R = BC.R;
    var live = (R.snaps || []).filter(function (s) { return !s.removed; });
    var i = -1;
    live.forEach(function (s, k) {
        if (s.id === R.snap) {
            i = k;
        }
    });
    // The list is newest first: the one before is the next one
    var prev = live[i + 1];
    if (!prev) {
        BC.toast(BC.T("restore/noPrevious", "This is the first snapshot: there is nothing before it to compare with."));
        return;
    }
    var cur = live[i];
    BC.get("system/backup/snapshots/diff", { job: R.job, a: prev.id, b: cur.id }).then(function (res) {
        var c = res.counts || {};
        var kinds = { added: ["plus", "restore/added", "Added"], removed: ["minus", "restore/removedFile", "Removed"], modified: ["pencil alternate", "restore/modified", "Changed"] };
        var rows = (res.changes || []).map(function (ch) {
            var k = kinds[ch.kind] || ["circle", "", ch.kind];
            var n = ch.new || ch.old || {};
            return '<div class="frow diff ' + BC.esc(ch.kind) + '"><span class="fname"><i class="' + k[0] + ' icon"></i><span class="mono">' + BC.esc(ch.path) + "</span></span>" +
                '<span class="fsize">' + (ch.type === "dir" ? "" : BC.esc(BC.bytes(n.size))) + "</span></div>";
        }).join("");
        var total = (c.added || 0) + (c.removed || 0) + (c.modified || 0);
        BC.openLayer('<div class="dialog narrow"><div class="dialog-head"><div class="kind-ico"><i class="exchange icon"></i></div><h2>' +
            BC.esc(BC.T("restore/diffTitle", "Changes since {when}", { when: BC.date(prev.time) })) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
            '<div class="counts"><div><b>' + BC.count(c.added || 0) + "</b><span>" + BC.esc(BC.T("restore/added", "Added")) + "</span></div>" +
            "<div><b>" + BC.count(c.modified || 0) + "</b><span>" + BC.esc(BC.T("restore/modified", "Changed")) + "</span></div>" +
            "<div><b>" + BC.count(c.removed || 0) + "</b><span>" + BC.esc(BC.T("restore/removedFile", "Removed")) + "</span></div></div>" +
            (total ? '<div class="files">' + rows + "</div>" : '<div class="empty"><p>' + BC.esc(BC.T("restore/noChanges", "Nothing changed between these snapshots.")) + "</p></div>") +
            (total > (res.changes || []).length ? '<p class="muted">' + BC.esc(BC.T("restore/diffMore", "Showing the first {n}.", { n: BC.count((res.changes || []).length) })) + "</p>" : "") +
            '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button></div></div>");
    }, BC.fail);
}

/*
    Recovery kit: shown once, when an encrypted backup is made or a new kit
    is asked for. The dialog stays until the user says the kit is saved.
*/
BC.showKit = function (kit, name, done) {
    var dlg = BC.openLayer('<div class="dialog narrow" id="kitDlg"><div class="dialog-head"><div class="kind-ico"><i class="key icon"></i></div><h2>' +
        BC.esc(BC.T("kit/title", "Save your recovery kit")) + "</h2></div><div class=\"dialog-body\">" +
        '<div class="note warn"><i class="exclamation triangle icon"></i><div>' + BC.esc(BC.T("kit/lead", "This backup is encrypted. Without its passphrase or this recovery kit, nobody can read it, not even an administrator. Keep the kit somewhere other than this server: printed, or on another device.")) + "</div></div>" +
        '<textarea class="input mono kit" readonly>' + BC.esc(kit) + "</textarea>" +
        '<div class="row"><button class="btn" id="kitDownload"><i class="download icon"></i>' + BC.esc(BC.T("kit/download", "Download")) + "</button>" +
        '<button class="btn" id="kitCopy"><i class="copy outline icon"></i>' + BC.esc(BC.T("kit/copy", "Copy")) + "</button></div>" +
        '<label class="check" style="margin-top:14px"><input type="checkbox" id="kitSaved"><span>' + BC.esc(BC.T("kit/saved", "I saved the recovery kit")) + "</span></label>" +
        '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn primary disabled" id="kitDone">' + BC.esc(BC.T("kit/done", "Done")) + "</button></div></div>");
    $("#kitDownload").on("click", function () {
        var blob = new Blob([kit], { type: "text/plain" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "Recovery kit - " + String(name || "backup").replace(/[\\\/:*?"<>|]/g, "_") + ".txt";
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
            URL.revokeObjectURL(a.href);
            a.remove();
        }, 1000);
    });
    $("#kitCopy").on("click", function () {
        var ta = dlg.find("textarea")[0];
        ta.select();
        try {
            document.execCommand("copy");
            BC.toast(BC.T("kit/copied", "Copied"));
        } catch (e) {}
    });
    $("#kitSaved").on("change", function () {
        $("#kitDone").toggleClass("disabled", !this.checked);
    });
    $("#kitDone").on("click", function () {
        if ($(this).hasClass("disabled")) {
            return;
        }
        BC.closeLayer();
        if (done) {
            done();
        }
    });
};

/*
    Keys of an encrypted backup
*/
BC.openKeys = function (job) {
    var dlg = BC.openLayer('<div class="dialog narrow" id="keysDlg"><div class="dialog-head"><div class="kind-ico"><i class="key icon"></i></div><h2>' +
        BC.esc(BC.T("keys/title", "Encryption keys")) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<p class="lead">' + BC.esc(BC.T("keys/lead", "The server keeps the passphrase sealed so scheduled backups can run. These change what opens the backup.")) + "</p>" +
        '<div class="keyopt"><div><b>' + BC.esc(BC.T("keys/passTitle", "Change the passphrase")) + "</b><small>" + BC.esc(BC.T("keys/passText", "The old passphrase stops working. Your recovery kit keeps working.")) + "</small></div>" +
        '<button class="btn" data-key="passphrase">' + BC.esc(BC.T("keys/change", "Change")) + "</button></div>" +
        '<div class="keyopt"><div><b>' + BC.esc(BC.T("keys/kitTitle", "Make a new recovery kit")) + "</b><small>" + BC.esc(BC.T("keys/kitText", "The old kit stops working. Use this if it was lost or someone else may have seen it.")) + "</small></div>" +
        '<button class="btn" data-key="kit">' + BC.esc(BC.T("keys/make", "Make")) + "</button></div>" +
        '<div class="keyopt"><div><b>' + BC.esc(BC.T("keys/setTitle", "Enter the passphrase again")) + "</b><small>" + BC.esc(BC.T("keys/setText", "When runs fail because the server can no longer open the backup, for example after it was moved to a new server.")) + "</small></div>" +
        '<button class="btn" data-key="set">' + BC.esc(BC.T("keys/enter", "Enter")) + "</button></div>" +
        '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button></div></div>");
    dlg.on("click", "[data-key]", function () {
        var what = $(this).attr("data-key");
        if (what === "kit") {
            ssConfirm({
                title: BC.T("keys/kitConfirm", "Make a new recovery kit?"),
                text: BC.T("keys/kitText", "The old kit stops working. Use this if it was lost or someone else may have seen it."),
                confirmLabel: BC.T("keys/make", "Make")
            }, function () {
                BC.post("system/backup/keys/kit", { job: job.id }).then(function (res) {
                    BC.showKit(res.kit, job.name);
                }, BC.fail);
            });
            return;
        }
        secretDialog(what, job);
    });
};

function secretDialog(what, job) {
    var change = what === "passphrase";
    BC.openLayer('<div class="dialog narrow"><div class="dialog-head"><div class="kind-ico"><i class="key icon"></i></div><h2>' +
        BC.esc(change ? BC.T("keys/passTitle", "Change the passphrase") : BC.T("keys/setTitle", "Enter the passphrase again")) +
        '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<div class="field"><label>' + BC.esc(change ? BC.T("keys/new", "New passphrase") : BC.T("keys/passphrase", "Passphrase")) + '</label><input class="input" type="password" id="kPass" autocomplete="new-password"></div>' +
        (change ? '<div class="field"><label>' + BC.esc(BC.T("keys/again", "The same again")) + '</label><input class="input" type="password" id="kPass2" autocomplete="new-password"></div>' :
            '<div class="field"><label>' + BC.esc(BC.T("keys/orKit", "Or paste the recovery kit")) + '</label><textarea class="input mono" id="kKit" rows="4"></textarea></div>') +
        '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" id="kGo">' + BC.esc(BC.T("action/save", "Save")) + "</button></div></div>");
    $("#kPass").trigger("focus");
    $("#kGo").on("click", function () {
        var pass = $("#kPass").val();
        if (change) {
            if (pass.length < 8) {
                BC.toast(BC.T("keys/short", "Use at least 8 characters"), true);
                return;
            }
            if (pass !== $("#kPass2").val()) {
                BC.toast(BC.T("keys/mismatch", "The two passphrases differ"), true);
                return;
            }
        }
        var go = $(this).addClass("disabled");
        BC.post("system/backup/keys/" + (change ? "passphrase" : "set"), { job: job.id, passphrase: pass, kit: change ? "" : $("#kKit").val() }).then(function () {
            BC.closeLayer();
            BC.toast(change ? BC.T("keys/changed", "Passphrase changed") : BC.T("keys/saved", "Saved. The next run can open the backup."));
            BC.refresh();
        }, function (err) {
            go.removeClass("disabled");
            BC.fail(err);
        });
    });
}

/*
    Import: add a backup made earlier, by this server or another one, as a
    paused job, so its snapshots can be browsed and restored.
*/
BC.openImport = function () {
    var st = { path: "", info: null, latest: null, pass: "", kit: "" };
    var draw = function (err) {
        var body = '<p class="lead">' + BC.esc(BC.T("import/lead", "Pick the folder a versioned backup was made into, for example on a disk moved from another server. It is added as a paused backup: browse and restore its snapshots, and resume it to keep backing up into it.")) + "</p>" +
            '<div class="field"><label>' + BC.esc(BC.T("import/folder", "Backup folder")) + '</label><div class="path-pick"><input class="input" id="iPath" value="' + BC.esc(st.path) + '" placeholder="usb:/Backups/Photos">' +
            '<button class="btn" id="iBrowse"><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div>" +
            '<div class="hint">' + BC.esc(BC.T("import/folderHint", "The folder that holds the .arozbackup folder.")) + "</div></div>";
        var info = st.info;
        if (info && info.encrypted && !info.unlocked) {
            body += '<div class="note"><i class="lock icon"></i><div>' + BC.esc(BC.T("import/locked", "This backup is encrypted. Enter its passphrase or paste its recovery kit.")) + "</div></div>" +
                '<div class="field"><label>' + BC.esc(BC.T("keys/passphrase", "Passphrase")) + '</label><input class="input" type="password" id="iPass" value="' + BC.esc(st.pass) + '"></div>' +
                '<div class="field"><label>' + BC.esc(BC.T("keys/orKit", "Or paste the recovery kit")) + '</label><textarea class="input mono" id="iKit" rows="3">' + BC.esc(st.kit) + "</textarea></div>";
        }
        if (info && (info.unlocked || !info.encrypted)) {
            var l = st.latest;
            body += '<div class="review">' +
                "<div><span>" + BC.esc(BC.T("import/snapshots", "Snapshots")) + "</span><b>" + BC.count(info.snapshots) + "</b></div>" +
                "<div><span>" + BC.esc(BC.T("import/latest", "Newest")) + "</span><b>" + BC.esc(l ? BC.date(l.time) : "-") + "</b></div>" +
                "<div><span>" + BC.esc(BC.T("import/encrypted", "Encrypted")) + "</span><b>" + BC.esc(info.encrypted ? BC.T("common/yes", "Yes") : BC.T("common/no", "No")) + "</b></div>" +
                "<div><span>" + BC.esc(BC.T("import/madeBy", "Made by")) + "</span><b>" + BC.esc(info.createdBy || "-") + "</b></div></div>";
            if (info.used) {
                body += '<div class="note warn"><i class="info circle icon"></i><div>' + BC.esc(info.usedBy ? BC.T("import/used", "The backup “{name}” on this server already uses this folder.", { name: info.usedBy }) : BC.T("import/usedOther", "A backup of another user already uses this folder.")) + "</div></div>";
            } else {
                body += '<div class="field"><label>' + BC.esc(BC.T("wiz/name", "Name")) + '</label><input class="input" id="iName" maxlength="80" value="' +
                    BC.esc((l && l.label) || folderName(st.path)) + '"></div>' +
                    '<div class="field"><label>' + BC.esc(BC.T("import/source", "Folder it backs up")) + '</label><div class="path-pick"><input class="input" id="iSource" value="' + BC.esc((l && l.source) || "user:/") + '">' +
                    '<button class="btn" id="iBrowseSrc"><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div>" +
                    '<div class="hint">' + BC.esc(BC.T("import/sourceHint", "Where new snapshots are taken from once you resume it, and where restores go back to.")) + "</div></div>";
            }
        }
        if (err) {
            body += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(err) + "</div></div>";
        }
        var ready = info && (info.unlocked || !info.encrypted) && !info.used;
        BC.openLayer('<div class="dialog narrow" id="importDlg"><div class="dialog-head"><div class="kind-ico"><i class="download icon"></i></div><h2>' +
            BC.esc(BC.T("import/title", "Import a backup")) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' + body +
            '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
            (ready ? '<button class="btn primary" id="iAdd"><i class="plus icon"></i>' + BC.esc(BC.T("import/add", "Add backup")) + "</button>" :
                '<button class="btn primary" id="iLook">' + BC.esc(BC.T("import/look", "Look")) + "</button>") + "</div></div>");
        $("#iBrowse").on("click", function () {
            pickFolder($("#iPath").val() || "user:/", function (p) {
                $("#iPath").val(p);
            });
        });
        $("#iBrowseSrc").on("click", function () {
            pickFolder($("#iSource").val() || "user:/", function (p) {
                $("#iSource").val(p);
            });
        });
        $("#iPath").on("change", function () {
            st.path = $.trim($(this).val());
            st.info = null;
            draw();
        });
        $("#iLook").on("click", look);
        $("#iAdd").on("click", add);
    };
    var look = function () {
        st.path = $.trim($("#iPath").val());
        st.pass = $("#iPass").val() || "";
        st.kit = $("#iKit").val() || "";
        if (!/^[^\/:]+:\//.test(st.path)) {
            BC.toast(BC.T("import/needFolder", "Pick the backup folder"), true);
            return;
        }
        $("#iLook").addClass("disabled");
        BC.post("system/backup/import/inspect", { path: st.path, passphrase: st.pass, kit: st.kit }).then(function (res) {
            st.info = res.backup;
            st.latest = res.latest || null;
            draw();
        }, function (err) {
            draw(String(err));
        });
    };
    var add = function () {
        var name = $.trim($("#iName").val());
        var source = $.trim($("#iSource").val());
        if (!name || !/^[^\/:]+:\//.test(source)) {
            BC.toast(BC.T("import/needSource", "Give it a name and the folder it backs up"), true);
            return;
        }
        var job = {
            name: name,
            kind: "versioned",
            source: source,
            target: st.path,
            schedule: { type: "daily", at: "02:00" },
            versioned: { retention: { last: 24, daily: 7, weekly: 4, monthly: 12, yearly: 3 }, encrypted: !!st.info.encrypted, rehashDays: 90 },
            limits: { deletePercent: 20, modifyPercent: 30 },
            unattended: "cancel",
            notify: "failures",
            passphrase: st.pass,
            recoveryKit: st.kit,
            paused: true,
            useNonEmpty: true
        };
        $("#iAdd").addClass("disabled");
        BC.post("system/backup/jobs/add", { job: JSON.stringify(job), runNow: "false" }).then(function (v) {
            BC.closeLayer();
            BC.toast(BC.T("import/added", "Added, paused. Resume it to keep backing up into it."));
            location.hash = "#restore=" + encodeURIComponent(v.id);
            BC.refresh();
        }, function (err) {
            draw(String(err));
        });
    };
    draw();
};
