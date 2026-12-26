/*
    Backup Center - copies of a backup

    A backup may be kept in up to three more places: another drive, a USB
    disk or a backup server. A copy of a versioned backup is the same
    repository, opened with the same passphrase; a copy of a mirror or sync
    backup holds the same files. A repair of the backup takes what it lost
    from a copy.
*/

var MAX_COPIES = 3;

// copyHealthText says how a copy is doing.
BC.copyHealthText = function (h) {
    var m = {
        ok: ["copy/ok", "Up to date"],
        never: ["copy/never", "Not made yet"],
        paused: ["health/paused", "Paused"],
        waitTarget: ["copy/waitTarget", "Waiting for its drive"],
        copyFailed: ["copy/failed", "The last copy failed"],
        stopped: ["copy/stopped", "Stopped by a safety check"],
        copyErrors: ["copy/errors", "Some files were not copied"],
        copyLate: ["copy/late", "Out of date"]
    }[h && h.code] || ["", (h && h.reason) || ""];
    return m[0] ? BC.T(m[0], m[1]) : m[1];
};

BC.copyPill = function (cv, job) {
    if (job.task && job.task.copy === cv.id) {
        return BC.taskPill(job.task);
    }
    var level = (cv.health && cv.health.level) || "never";
    return '<span class="pill ' + BC.esc(level) + '">' + BC.esc(BC.copyHealthText(cv.health)) + "</span>";
};

// copyPlaceIcon is a drive or a server icon for a copy's folder.
function copyPlaceIcon(target) {
    if (String(target).indexOf("remote:/") === 0) {
        var rs = BC.splitRemote(target);
        var r = rs && BC.remoteById(rs.id);
        return '<div class="remote-ico"><i class="' + (r ? BC.remoteKind(r.kind).icon : "server") + ' icon"></i></div>';
    }
    return '<div class="remote-ico"><i class="hdd outline icon"></i></div>';
}

// copyTitle names a copy on its card: the folder, or the server for a
// copy on its root, with the whole place under it.
function copyTitle(target) {
    var s = BC.splitRemote(target);
    var path = s ? s.folder : String(target || "").replace(/^[^:]*:\/?/, "");
    var name = path.replace(/\/+$/, "").split("/").pop();
    if (!name) {
        name = s ? BC.placeName(target) : BC.driveName(target) + ":/";
    }
    return { name: name, place: BC.placeName(target) };
}

// copySection is the Copies part of a backup's page.
BC.copySection = function (job) {
    var copies = job.copies || [];
    var busy = !!job.task;
    var html = '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("copy/title", "Copies")) + "</h2>" +
        (copies.length < MAX_COPIES ? '<button class="btn small" data-cact="add" data-job="' + BC.esc(job.id) + '"><i class="plus icon"></i>' +
            BC.esc(BC.T("copy/add", "Add a copy")) + "</button>" : "") + "</div>";
    if (!copies.length) {
        return html + '<div class="note"><i class="clone outline icon"></i><div>' + BC.esc(BC.T("copy/none",
            "Keep this backup in a second place too: a USB disk, another drive or a backup server. When a disk fails or this server is lost, the copy still has everything, and a repair of the backup takes what it lost from the copy.")) +
            "</div></div></div>";
    }
    html += '<div class="grid">' + copies.map(function (cv) {
        var st = cv.state || {};
        var last = BC.isZero(st.lastSuccess) ? BC.T("copy/notYet", "Not copied yet") :
            BC.T("copy/lastCopied", "Copied {ago}", { ago: BC.ago(st.lastSuccess) });
        // The schedule is under the name; a timed one also says when.
        var next = "";
        if (!cv.paused && !job.paused && !BC.isZero(cv.next)) {
            next = BC.T("copy/next", "Next {when}", { when: BC.date(cv.next) });
        }
        var ids = ' data-job="' + BC.esc(job.id) + '" data-copy="' + BC.esc(cv.id) + '"';
        var running = busy && job.task.copy === cv.id;
        var title = copyTitle(cv.target);
        return '<div class="card target remote-card copy-card">' +
            '<div class="top">' + copyPlaceIcon(cv.target) + '<div style="flex:1;min-width:0"><div class="name ellipsis" title="' + BC.esc(title.name) + '">' +
            BC.esc(title.name) + '</div><div class="muted mono ellipsis" title="' + BC.esc(title.place) + '">' + BC.esc(title.place) + "</div></div>" + BC.copyPill(cv, job) + "</div>" +
            '<div class="info"><div><i class="calendar alternate outline icon"></i>' + BC.esc(BC.scheduleText(cv.schedule)) + "</div>" +
            '<div><i class="history icon"></i>' + BC.esc(last) + "</div>" +
            (next ? '<div><i class="clock outline icon"></i>' + BC.esc(next) + "</div>" : "") +
            (cv.limit > 0 ? '<div><i class="tachometer alternate icon"></i>' + BC.esc(BC.T("remote/limitFact", "{n} MB/s at most", { n: Math.round(cv.limit / 1048576 * 10) / 10 })) + "</div>" : "") +
            "</div>" +
            '<div class="actions">' +
            (running ? '<button class="btn small" data-act="cancel" data-id="' + BC.esc(job.id) + '"><i class="stop icon"></i>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" :
                '<button class="btn small" data-cact="run"' + ids + (busy ? " disabled" : "") + '><i class="play icon"></i>' + BC.esc(BC.T("copy/runNow", "Copy now")) + "</button>" +
                '<button class="btn small" data-cact="check"' + ids + (busy ? " disabled" : "") + '><i class="check square outline icon"></i>' + BC.esc(BC.T("copy/check", "Check")) + "</button>") +
            '<button class="btn small" data-cact="edit"' + ids + (busy ? " disabled" : "") + '><i class="pencil alternate icon"></i>' + BC.esc(BC.T("action/edit", "Edit")) + "</button>" +
            '<button class="btn small ghost icon-only" data-cact="remove"' + ids + ' title="' + BC.esc(BC.T("action/remove", "Remove")) + '"><i class="trash alternate outline icon"></i></button>' +
            "</div></div>";
    }).join("") + "</div></div>";
    return html;
};

/*
    The add / edit dialog
*/
var C = null;

// copyForm lets the shared schedule form (wizard.js) work in this dialog.
BC.copyForm = function () {
    return C && $("#cdlg").length ? { s: C.schedule, read: cRead, draw: cDraw } : null;
};

BC.openCopy = function (job, cv) {
    var keepsTimes = job.kind === "versioned" ? null : true;
    var target = cv ? cv.target : "";
    var rs = BC.splitRemote(target);
    C = {
        job: job,
        id: cv ? cv.id : "",
        edit: !!cv,
        target: target,
        drive: rs ? "" : BC.driveName(target),
        remote: rs ? rs.id : "",
        schedule: scheduleState("03:00", cv ? cv.schedule : { type: "after" }),
        limitMB: cv && cv.limit > 0 ? Math.round(cv.limit / 1048576 * 10) / 10 : "",
        paused: cv ? !!cv.paused : false,
        runNow: true,
        needTimes: keepsTimes,
        drives: null,
        saving: false,
        error: ""
    };
    BC.openLayer('<div class="dialog narrow" id="cdlg"></div>');
    cDraw();
    $.when(BC.get("system/backup/drives"), BC.loadRemotes()).then(function (drives) {
        if (!C) {
            return;
        }
        C.drives = drives || [];
        cDraw();
    }, function (e) {
        if (C) {
            C.drives = [];
            C.error = String(e);
            cDraw();
        }
    });
};

// cOff says why a drive or server cannot hold this copy, or "".
function cOffDrive(d) {
    if (!d.writable) {
        return BC.T("wiz/driveReadOnly", "You cannot write to this drive");
    }
    if (d.id === BC.driveName(C.job.target) && d.kind !== "backup") {
        return BC.T("copy/sameDrive", "The backup is on this drive already");
    }
    if (C.needTimes && !d.keepsTimes) {
        return BC.T("remote/versionedOnly", "Versioned backups only");
    }
    return "";
}

function cOffRemote(r) {
    if (C.needTimes && !r.keepsTimes) {
        return BC.T("remote/versionedOnly", "Versioned backups only");
    }
    if (r.kind === "vault" && !(C.job.versioned && C.job.versioned.encrypted)) {
        return BC.T("remote/encryptedOnly", "Encrypted backups only");
    }
    var rs = BC.splitRemote(C.job.target);
    if (rs && rs.id === r.id) {
        return BC.T("copy/sameServer", "The backup is on this server already");
    }
    return "";
}

function cDraw() {
    var el = $("#cdlg");
    if (!C || !el.length) {
        return;
    }
    var body = '<p class="lead">' + BC.esc(BC.T("copy/lead", "Pick where to keep the copy. Best is a disk that is not in this server, or a server somewhere else.")) + "</p>";
    if (C.drives === null) {
        body += '<div class="empty"><i class="circle notch loading icon"></i></div>';
    } else {
        var cards = C.drives.filter(function (d) {
            return d.id !== BC.driveName(C.job.source) || d.kind === "backup";
        }).map(function (d) {
            var why = cOffDrive(d);
            var space = d.total > 0 ? BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(d.free), total: BC.bytes(d.total) }) : BC.kindLabel(d.kind);
            return '<div class="choice' + (C.drive === d.id ? " on" : "") + (why ? " off" : "") + '" data-cdrive="' + BC.esc(d.id) + '" title="' + BC.esc(why) + '">' +
                BC.diskIcon(d.kind).replace('class="disk"', 'class="ico"') + '<div style="flex:1;min-width:0"><b>' + BC.esc(d.name) + "</b><small>" +
                BC.esc(why || space) + "</small></div>" +
                (d.kind === "backup" && !why ? '<span class="tag">' + BC.esc(BC.T("wiz/recommended", "Best")) + "</span>" : "") + "</div>";
        }).join("");
        var servers = (BC.state.remotes || []).map(function (r) {
            var why = cOffRemote(r);
            return '<div class="choice' + (C.remote === r.id ? " on" : "") + (why ? " off" : "") + '" data-cremote="' + BC.esc(r.id) + '" title="' + BC.esc(why) + '">' +
                '<i class="' + BC.remoteKind(r.kind).icon + ' icon ico"></i><div style="flex:1;min-width:0"><b>' + BC.esc(r.name) + "</b><small>" +
                BC.esc(why || BC.remoteFacts(r)) + "</small></div></div>";
        }).join("");
        body += '<div class="choices">' + (cards || '<div class="muted">' + BC.esc(BC.T("wiz/noDrives", "There is no other drive you can write to.")) + "</div>") + "</div>";
        if (servers) {
            body += '<div class="choice-head">' + BC.esc(BC.T("remote/title", "Backup servers")) + '</div><div class="choices">' + servers + "</div>";
        }
        if (C.remote) {
            var crs = BC.splitRemote(C.target);
            body += '<div class="field"><label>' + BC.esc(BC.T("remote/targetFolder", "Folder on that server")) + "</label>" +
                '<input class="input" id="cFolder" value="' + BC.esc(crs ? crs.folder : "") + '" placeholder="' + BC.esc(copyFolderName()) + '">' +
                '<div class="hint">' + BC.esc(BC.T("copy/folderHint", "An empty folder, or one that does not exist yet: it is made for you.")) + "</div></div>";
        } else if (C.drive) {
            var drive = C.drives.filter(function (d) {
                return d.id === C.drive;
            })[0];
            body += '<div class="field"><label>' + BC.esc(BC.T("wiz/targetFolder", "Folder on that disk")) + '</label><div class="path-pick">' +
                '<input class="input" id="cTarget" value="' + BC.esc(C.target) + '">' +
                '<button class="btn" data-cdlg="browse"' + (!drive || drive.kind === "backup" ? " disabled" : "") + '><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div>" +
                '<div class="hint">' + BC.esc(drive && drive.kind === "backup" ?
                    BC.T("wiz/targetHintBackup", "A backup disk is not shown in File Manager. The folder is made for you, under your own name on the disk.") :
                    BC.T("copy/folderHint", "An empty folder, or one that does not exist yet: it is made for you.")) + "</div></div>";
        }
    }
    if (C.remote && C.schedule.type === "connected") {
        C.schedule.type = "after";
    }
    body += '<div class="field"><label>' + BC.esc(BC.T("copy/when", "Bring it up to date")) + "</label></div>" +
        scheduleForm(C.schedule, !C.remote, BC.T("copy/manualNote", "The copy is brought up to date only when you press Copy now."), true);
    body += '<details class="more"' + (C.limitMB ? " open" : "") + "><summary>" + BC.esc(BC.T("wiz/more", "More options")) + "</summary>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/limit", "Speed limit")) + '</label><div class="row"><input class="input narrow" id="cLimit" type="number" min="0" step="0.5" value="' +
        BC.esc(C.limitMB) + '" placeholder="0"><span class="muted">MB/s</span></div></div>' +
        (C.edit ? '<label class="check"><input type="checkbox" id="cPaused"' + (C.paused ? " checked" : "") + "><span>" + BC.esc(BC.T("copy/paused", "Pause this copy")) + "</span></label>" : "") +
        "</details>";
    if (C.job.kind === "versioned") {
        body += '<div class="note"><i class="key icon"></i><div>' + BC.esc(BC.T("copy/sameKey", "The copy holds the same snapshots, encrypted the same way: your passphrase and recovery kit open it too, and the restore tool restores from it on its own.")) + "</div></div>";
    }
    if (!C.edit) {
        body += '<label class="check"><input type="checkbox" id="cRunNow"' + (C.runNow ? " checked" : "") + "><span>" + BC.esc(BC.T("copy/runFirst", "Make the copy now")) + "</span></label>";
    }
    if (C.error) {
        body += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(C.error) + "</div></div>";
    }
    el.html('<div class="dialog-head"><div class="kind-ico"><i class="clone outline icon"></i></div><h2>' +
        BC.esc(C.edit ? BC.T("copy/editTitle", "Edit copy") : BC.T("copy/addTitle", "Add a copy of {name}", { name: C.job.name })) +
        '</h2><button class="icon-btn" data-cdlg="close"><i class="close icon"></i></button></div>' +
        '<div class="dialog-body">' + body + "</div>" +
        '<div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-cdlg="close">' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" data-cdlg="save"' + (C.saving || (!C.drive && !C.remote) ? " disabled" : "") + ">" +
        (C.saving ? '<i class="circle notch loading icon"></i>' : '<i class="check icon"></i>') +
        BC.esc(C.edit ? BC.T("action/save", "Save") : BC.T("copy/addGo", "Add copy")) + "</button></div>");
}

// copyFolderName is the default folder name of a copy.
function copyFolderName() {
    var src = String(C.job.target).replace(/\/+$/, "");
    var name = src.substring(src.lastIndexOf("/") + 1) || C.job.name;
    return name.replace(/[\\\/:*?"<>|]/g, "_");
}

// cRead copies the inputs into C.
function cRead() {
    if (!C) {
        return;
    }
    if (C.remote && $("#cFolder").length) {
        var folder = $.trim($("#cFolder").val() || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        C.target = "remote:/" + C.remote + "/" + (folder || copyFolderName());
    } else if ($("#cTarget").length) {
        C.target = $.trim($("#cTarget").val() || "");
    }
    if ($("#cLimit").length) {
        C.limitMB = $("#cLimit").val();
    }
    if ($("#cPaused").length) {
        C.paused = $("#cPaused").prop("checked");
    }
    if ($("#cRunNow").length) {
        C.runNow = $("#cRunNow").prop("checked");
    }
    scheduleRead(C.schedule);
}

function cSave() {
    cRead();
    var bad = scheduleCheck(C.schedule);
    if (!C.target || C.target.indexOf(":/") < 0) {
        bad = BC.T("copy/needFolder", "Pick the folder for the copy");
    }
    if (bad) {
        C.error = bad;
        cDraw();
        return;
    }
    var copy = {
        id: C.id,
        target: C.target,
        schedule: scheduleOut(C.schedule),
        limit: Math.round((parseFloat(C.limitMB) || 0) * 1048576),
        paused: C.paused
    };
    C.saving = true;
    C.error = "";
    cDraw();
    BC.post("system/backup/copies/" + (C.edit ? "edit" : "add"), {
        job: C.job.id,
        copy: JSON.stringify(copy),
        runNow: C.runNow && !C.edit ? "true" : "false"
    }).then(function () {
        var added = !C.edit;
        BC.closeLayer();
        C = null;
        BC.toast(added ? BC.T("copy/added", "Copy added") : BC.T("copy/saved", "Copy saved"));
        BC.refresh();
    }, function (e) {
        if (!C) {
            return;
        }
        C.saving = false;
        C.error = String(e);
        cDraw();
    });
}

$(document).on("click", "#cdlg [data-cdrive]", function () {
    if ($(this).hasClass("off")) {
        return;
    }
    cRead();
    var id = $(this).attr("data-cdrive");
    var keep = C.drive === id && C.target && !C.remote;
    C.drive = id;
    C.remote = "";
    if (!keep) {
        C.target = id + ":/Backups/" + copyFolderName() + " (" + BC.T("copy/folderSuffix", "copy") + ")";
    }
    cDraw();
});

$(document).on("click", "#cdlg [data-cremote]", function () {
    if ($(this).hasClass("off")) {
        return;
    }
    cRead();
    var id = $(this).attr("data-cremote");
    var keep = C.remote === id && C.target;
    C.remote = id;
    C.drive = "";
    if (!keep) {
        C.target = "remote:/" + id + "/" + copyFolderName();
    }
    cDraw();
});

$(document).on("click", "#cdlg [data-cdlg]", function () {
    if ($(this).prop("disabled")) {
        return;
    }
    switch ($(this).attr("data-cdlg")) {
        case "close":
            BC.closeLayer();
            C = null;
            break;
        case "save":
            cSave();
            break;
        case "browse":
            cRead();
            pickFolder(C.target || (C.drive + ":/"), function (path) {
                if (C) {
                    C.target = path;
                    $("#cTarget").val(path);
                }
            });
            break;
    }
});

/*
    Actions on a copy: buttons carry data-cact, data-job and data-copy
*/
function copyOf(job, id) {
    return (job.copies || []).filter(function (c) {
        return c.id === id;
    })[0];
}

$(document).on("click", "[data-cact]", function (e) {
    e.stopPropagation();
    var btn = $(this);
    if (btn.prop("disabled")) {
        return;
    }
    var jobId = btn.attr("data-job");
    var copyId = btn.attr("data-copy");
    var act = btn.attr("data-cact");
    var run = function (check) {
        BC.post("system/backup/copies/run", { job: jobId, copy: copyId, check: check ? "true" : "false" }).then(function () {
            BC.toast(check ? BC.T("toast/checking", "The check has started") : BC.T("copy/started", "The copy has started"));
            BC.refresh();
        }, BC.fail);
    };
    switch (act) {
        case "run":
            run(false);
            break;
        case "check":
            ssConfirm({
                title: BC.T("copy/checkTitle", "Check this copy?"),
                text: BC.T("copy/checkText", "The copy is brought up to date, and all of it is read and compared with the backup. What is damaged is copied again. This reads the whole copy, so it can take a while."),
                confirmLabel: BC.T("verify/go", "Check")
            }, function () {
                run(true);
            });
            break;
        case "add":
        case "edit":
            BC.get("system/backup/jobs/get", { id: jobId }).then(function (job) {
                BC.openCopy(job, act === "edit" ? copyOf(job, copyId) : null);
            }, BC.fail);
            break;
        case "remove":
            ssConfirm({
                title: BC.T("copy/removeTitle", "Remove this copy?"),
                text: BC.T("copy/removeText", "It is no longer brought up to date. The files already copied stay where they are."),
                confirmLabel: BC.T("action/remove", "Remove"),
                danger: true
            }, function () {
                BC.post("system/backup/copies/remove", { job: jobId, copy: copyId }).then(function () {
                    BC.toast(BC.T("copy/removed", "Copy removed"));
                    BC.refresh();
                }, BC.fail);
            });
            break;
    }
});
