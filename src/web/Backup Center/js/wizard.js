/*
    Backup Center - the New backup wizard

    Five steps: what to back up, where to, how (mirror, sync or versioned),
    when, and a review with the name, the safety checks and notifications.
    Editing a backup opens the same wizard on its review step, every step
    clickable. A versioned backup that is encrypted gets its passphrase
    here; the recovery kit the server makes is shown once, after saving.
*/

var W = null; // the wizard's state while it is open

var STEP_NAMES = [
    ["wiz/stepSource", "What"],
    ["wiz/stepTarget", "Where"],
    ["wiz/stepMode", "How"],
    ["wiz/stepWhen", "When"],
    ["wiz/stepReview", "Review"]
];

var QUICK_SOURCES = [
    ["user:/", "folder open", "wiz/allFiles", "All my files"],
    ["user:/Desktop", "desktop", "wiz/desktop", "Desktop"],
    ["user:/Document", "file alternate outline", "wiz/documents", "Documents"],
    ["user:/Photo", "image outline", "wiz/photos", "Photos"]
];

// SYSTEM_SOURCE is the server's own settings and accounts, which only
// administrators back up, always as an encrypted versioned backup.
var SYSTEM_SOURCE = "system:/";

function isSystemSource() {
    return W.source === SYSTEM_SOURCE;
}

function wizDefaults() {
    return {
        edit: false,
        id: "",
        step: 0,
        source: "",
        target: "",
        targetDrive: "",
        targetRemote: "",
        kind: "mirror",
        settings: { deletion: "keep", keepDays: 30, overwrite: "replace", recycleDays: 30, rehashDays: 0, readBack: false, recovery: 0, exclude: [] },
        versioned: { retention: { last: 24, hourly: 0, daily: 7, weekly: 4, monthly: 12, yearly: 3, withinDays: 0 }, encrypted: false, rehashDays: 90, recovery: 10, exclude: [] },
        passphrase: "",
        passphrase2: "",
        origTarget: "",
        schedule: scheduleState("02:00"),
        name: "",
        notify: "failures",
        unattended: "cancel",
        limits: { deletePercent: 20, modifyPercent: 30 },
        limitMB: "",
        runNow: true,
        useNonEmpty: false,
        nonEmpty: false,
        drives: null,
        checks: { scrubDays: 30, drillDays: 30 },
        checksTouched: false,
        error: ""
    };
}

// BC.openWizard opens the wizard, for a new backup or to edit job; preset
// may name the source of a new one.
BC.openWizard = function (job, preset) {
    W = wizDefaults();
    if (!job && preset && preset.source) {
        W.source = preset.source;
        W.step = 1;
    }
    if (job) {
        W.edit = true;
        W.id = job.id;
        W.step = 4;
        W.source = job.source;
        W.target = job.target;
        W.targetDrive = BC.driveName(job.target);
        var rm = BC.splitRemote(job.target);
        if (rm) {
            W.targetRemote = rm.id;
            W.targetDrive = "";
        }
        W.kind = job.kind;
        W.settings = $.extend(W.settings, job.settings);
        W.settings.exclude = job.settings.exclude || [];
        W.settings.recovery = job.settings.recovery || 0;
        W.origTarget = job.target;
        if (job.kind === "versioned" && job.versioned) {
            W.versioned = {
                retention: $.extend({ last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0, withinDays: 0 }, job.versioned.retention || {}),
                encrypted: !!job.versioned.encrypted,
                rehashDays: job.versioned.rehashDays || 0,
                recovery: job.versioned.recovery || 0,
                exclude: job.versioned.exclude || []
            };
        }
        W.schedule = scheduleState("02:00", job.schedule || { type: "manual" });
        W.name = job.name;
        W.notify = job.notify || "failures";
        W.unattended = job.unattended || "cancel";
        W.limits = { deletePercent: job.limits.deletePercent || 20, modifyPercent: job.limits.modifyPercent || 30 };
        W.limitMB = job.limit > 0 ? Math.round(job.limit / 1048576 * 10) / 10 : "";
        W.useNonEmpty = !!job.useNonEmpty;
        W.runNow = false;
        W.checks = { scrubDays: (job.checks || {}).scrubDays || 0, drillDays: (job.checks || {}).drillDays || 0 };
        W.checksTouched = true;
    }
    BC.openLayer('<div class="dialog wizard" id="wizard"></div>');
    wizDraw();
    $.when(BC.get("system/backup/drives"), BC.loadRemotes()).then(function (drives) {
        W.drives = drives || [];
        if (W.step === 1) {
            wizDraw();
        }
    }, function (err) {
        W.drives = [];
        W.error = String(err);
    });
};

function wizDraw() {
    var el = $("#wizard");
    var steps = STEP_NAMES.map(function (s, i) {
        var cls = i < W.step ? "done" : (i === W.step ? "on" : "");
        return '<div class="step ' + cls + '" data-step="' + i + '" style="' + (W.edit ? "cursor:pointer" : "") + '"><span class="n">' +
            (i < W.step ? '<i class="check icon"></i>' : i + 1) + '</span><span class="label">' + BC.esc(BC.T(s[0], s[1])) + '</span><span class="line"></span></div>';
    }).join("");
    var body = [wizSource, wizTarget, wizMode, wizWhen, wizReview][W.step]();
    var last = W.step === 4;
    el.html('<div class="dialog-head"><div class="kind-ico"><i class="' + (W.edit ? "pencil alternate" : "plus") + ' icon"></i></div><h2>' +
        BC.esc(W.edit ? BC.T("wiz/editTitle", "Edit backup") : BC.T("wiz/title", "New backup")) +
        '</h2><button class="icon-btn" data-wiz="close"><i class="close icon"></i></button></div>' +
        '<div class="steps">' + steps + '</div><div class="dialog-body">' + body + "</div>" +
        '<div class="dialog-foot">' +
        (W.step > 0 ? '<button class="btn" data-wiz="back"><i class="angle left icon"></i>' + BC.esc(BC.T("wiz/back", "Back")) + "</button>" : "") +
        '<div class="spacer"></div><button class="btn ghost" data-wiz="close">' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" data-wiz="' + (last ? "save" : "next") + '">' +
        (last ? '<i class="check icon"></i>' + BC.esc(W.edit ? BC.T("wiz/saveEdit", "Save changes") : BC.T("wiz/create", "Create backup")) :
            BC.esc(BC.T("wiz/next", "Next")) + '<i class="angle right icon"></i>') + "</button></div>");
}

/*
    Steps
*/
function folderName(vpath) {
    if (vpath === SYSTEM_SOURCE) {
        return BC.T("wiz/serverName", "Server settings");
    }
    var p = String(vpath || "").replace(/\/+$/, "");
    var name = p.substring(p.lastIndexOf("/") + 1);
    if (name === "" || /:$/.test(name)) {
        name = BC.driveName(p);
        return name === "user" ? BC.T("wiz/myFiles", "My files") : name;
    }
    return name;
}

function wizSource() {
    var sources = QUICK_SOURCES.slice();
    if (BC.state.isAdmin) {
        sources.push([SYSTEM_SOURCE, "server", "wiz/system", "Server settings and accounts"]);
    }
    var quick = sources.map(function (q) {
        return '<div class="choice' + (W.source === q[0] ? " on" : "") + '" data-source="' + BC.esc(q[0]) + '"><i class="' + q[1] + ' icon ico"></i><div><b>' +
            BC.esc(BC.T(q[2], q[3])) + '</b><small class="mono">' + BC.esc(q[0]) + "</small></div></div>";
    }).join("");
    return '<p class="lead">' + BC.esc(BC.T("wiz/sourceLead", "Pick the folder to back up. Everything inside it is copied, sub folders included.")) + "</p>" +
        '<div class="choices">' + quick + "</div>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/sourceFolder", "Folder")) + '</label><div class="path-pick">' +
        '<input class="input" id="wizSource" value="' + BC.esc(W.source) + '" placeholder="user:/Document">' +
        '<button class="btn" data-wiz="browseSource"><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/sourceHint", "Any folder you can open in File Manager, on any of your drives.")) + "</div></div>";
}

function driveOK(d) {
    if (!d.writable) {
        return BC.T("wiz/driveReadOnly", "You cannot write to this drive");
    }
    return "";
}

// targetKeepsTimes: mirror and sync backups need a place that keeps file
// dates; versioned backups do not.
function targetKeepsTimes() {
    if (W.targetRemote) {
        var r = BC.remoteById(W.targetRemote);
        return !r || r.keepsTimes;
    }
    var d = (W.drives || []).filter(function (x) {
        return x.id === W.targetDrive;
    })[0];
    return !d || d.keepsTimes;
}

// remoteChoices lists the servers in the Where step.
function remoteChoices() {
    var list = BC.state.remotes || [];
    var html = '<div class="choice-head">' + BC.esc(BC.T("remote/title", "Backup servers")) + '</div><div class="choices">' + list.map(function (r) {
        var k = BC.remoteKind(r.kind);
        return '<div class="choice' + (W.targetRemote === r.id ? " on" : "") + '" data-remote="' + BC.esc(r.id) + '"><i class="' + k.icon + ' icon ico"></i><div style="flex:1;min-width:0"><b>' +
            BC.esc(r.name) + "</b><small>" + BC.esc(BC.remoteFacts(r)) + "</small>" +
            (!r.mine && r.quota > 0 ? '<div class="meter">' + BC.bar(r.used / r.quota * 100, BC.spaceClass(r.used / r.quota * 100)) + "</div>" : "") + "</div>" +
            (r.shared && !r.mine ? '<span class="tag">' + BC.esc(BC.T("remote/sharedTag", "Shared")) + "</span>" : "") + "</div>";
    }).join("") +
        '<div class="choice add" data-wiz="addRemote"><i class="plus icon ico"></i><div><b>' + BC.esc(BC.T("remote/add", "Add server")) + "</b><small>" +
        BC.esc(BC.T("remote/addHint", "SFTP, SMB, FTP, WebDAV or S3")) + "</small></div></div></div>";
    return html;
}

function wizTarget() {
    var html = '<p class="lead">' + BC.esc(BC.T("wiz/targetLead", "Pick the disk to keep the copy on. A different physical disk keeps your files safe when this one fails.")) + "</p>";
    if (W.drives === null) {
        return html + '<div class="empty"><i class="circle notch loading icon"></i></div>';
    }
    var sourceDrive = BC.driveName(W.source);
    var cards = W.drives.filter(function (d) {
        return d.id !== sourceDrive || d.kind === "backup";
    }).map(function (d) {
        var why = driveOK(d);
        var space = d.total > 0 ? BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(d.free), total: BC.bytes(d.total) }) : BC.kindLabel(d.kind);
        if (!d.keepsTimes) {
            space += " · " + BC.T("remote/versionedOnly", "Versioned backups only");
        }
        return '<div class="choice' + (W.targetDrive === d.id ? " on" : "") + (why ? " off" : "") + '" data-drive="' + BC.esc(d.id) + '" title="' + BC.esc(why) + '">' +
            BC.diskIcon(d.kind).replace('class="disk"', 'class="ico"') + '<div style="flex:1;min-width:0"><b>' + BC.esc(d.name) + "</b><small>" +
            BC.esc(why || space) + "</small>" + (d.total > 0 && !why ? '<div class="meter">' + BC.bar((1 - d.free / d.total) * 100, BC.spaceClass((1 - d.free / d.total) * 100)) + "</div>" : "") + "</div>" +
            (d.kind === "backup" ? '<span class="tag">' + BC.esc(BC.T("wiz/recommended", "Best")) + "</span>" : "") + "</div>";
    }).join("");
    html += '<div class="choices">' + (cards || '<div class="muted">' + BC.esc(BC.T("wiz/noDrives", "There is no other drive you can write to.")) + "</div>") + "</div>";
    html += remoteChoices();
    var drive = W.drives.filter(function (d) {
        return d.id === W.targetDrive;
    })[0];
    if (W.error) {
        html += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(W.error) + "</div></div>";
    }
    if (W.targetRemote) {
        var rs = BC.splitRemote(W.target);
        var server = BC.remoteById(W.targetRemote);
        html += '<div class="field"><label>' + BC.esc(BC.T("remote/targetFolder", "Folder on that server")) + "</label>" +
            '<input class="input" id="wizRemoteFolder" value="' + BC.esc(rs ? rs.folder : "") + '" placeholder="' + BC.esc(folderName(W.source)) + '">' +
            '<div class="hint">' + BC.esc(server && !server.mine ? BC.T("remote/targetHintShared", "Inside your own folder on the shared server. It is made for you.") :
                BC.T("remote/targetHint", "Inside the server's backup folder. It is made for you.")) + "</div></div>";
        if (server && !server.keepsTimes) {
            html += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(BC.T("remote/versionedNote", "This server keeps no file dates, so it holds versioned backups only.")) + "</div></div>";
        }
        return html;
    }
    html += '<div class="field"><label>' + BC.esc(BC.T("wiz/targetFolder", "Folder on that disk")) + '</label><div class="path-pick">' +
        '<input class="input" id="wizTarget" value="' + BC.esc(W.target) + '" placeholder="' + BC.esc((W.targetDrive || "usb") + ":/Backups") + '">' +
        '<button class="btn" data-wiz="browseTarget"' + (!drive || drive.kind === "backup" ? " disabled" : "") + '><i class="folder open outline icon"></i>' + BC.esc(BC.T("wiz/browse", "Browse")) + "</button></div>" +
        '<div class="hint">' + BC.esc(drive && drive.kind === "backup" ?
            BC.T("wiz/targetHintBackup", "A backup disk is not shown in File Manager. The folder is made for you, under your own name on the disk.") :
            BC.T("wiz/targetHint", "An empty folder, or one that does not exist yet: it is made for you.")) + "</div></div>";
    if (drive && drive.kind === "network") {
        html += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(BC.T("wiz/networkNote", "Backups to a network drive run only while it is connected; a run that cannot reach it fails and is tried again at the next scheduled time.")) + "</div></div>";
    }
    return html;
}

// targetIsVault: the backup goes to a vault on another server, which
// takes encrypted versioned backups only.
function targetIsVault() {
    var r = W.targetRemote ? BC.remoteById(W.targetRemote) : null;
    return !!(r && r.kind === "vault");
}

function wizMode() {
    var s = W.settings;
    var keeps = targetKeepsTimes();
    if (!keeps && W.kind !== "versioned" && !W.edit) {
        W.kind = "versioned";
    }
    if ((isSystemSource() || targetIsVault()) && !W.edit) {
        W.kind = "versioned";
        W.versioned.encrypted = true;
    }
    var noCopy = (W.edit && W.kind === "versioned") || !keeps || isSystemSource();
    var noCopyWhy = !keeps ? ' title="' + BC.esc(BC.T("remote/versionedNote", "This server keeps no file dates, so it holds versioned backups only.")) + '"' : "";
    var html = '<p class="lead">' + BC.esc(BC.T("wiz/modeLead", "Decide what happens in the backup when you delete or change files.")) + "</p>" +
        '<div class="choices three">' +
        '<div class="choice' + (W.kind === "mirror" ? " on" : "") + (noCopy ? " off" : "") + '" data-kind="mirror"' + noCopyWhy + '><i class="clone outline icon ico"></i><div><b>' + BC.esc(BC.T("kind/mirror", "Mirror")) + "</b><small>" +
        BC.esc(BC.T("wiz/mirrorText", "An exact copy. What you delete or change here is deleted or changed in the backup too, after a stay in its recycle area.")) + "</small></div></div>" +
        '<div class="choice' + (W.kind === "sync" ? " on" : "") + (noCopy ? " off" : "") + '" data-kind="sync"' + noCopyWhy + '><i class="sync alternate icon ico"></i><div><b>' + BC.esc(BC.T("kind/sync", "Sync")) + "</b><small>" +
        BC.esc(BC.T("wiz/syncText", "Adds and updates files but keeps what you delete. Good for photo archives and for files you clear off this disk.")) + "</small></div></div>" +
        '<div class="choice' + (W.kind === "versioned" ? " on" : "") + (W.edit && W.kind !== "versioned" ? " off" : "") + '" data-kind="versioned"><i class="archive icon ico"></i><div><b>' + BC.esc(BC.T("kind/versioned", "Versioned")) + "</b><small>" +
        BC.esc(BC.T("wiz/versionedText", "Keeps snapshots you can go back to, file by file, stored compactly and optionally encrypted. Protects against ransomware and mistakes.")) + "</small></div>" +
        '<span class="tag">' + BC.esc(BC.T("wiz/safest", "Safest")) + "</span></div></div>";
    if (targetIsVault()) {
        html += '<div class="note"><i class="lock icon"></i><div>' + BC.esc(BC.T("remote/vaultEncrypted", "Only encrypted versioned backups go to a vault, so the other server's administrator cannot read them.")) + "</div></div>";
    } else if (isSystemSource()) {
        html += '<div class="note"><i class="lock icon"></i><div>' + BC.esc(BC.T("wiz/systemNote", "The server's settings and accounts hold password hashes and the keys of its drives and backups, so they are only kept as an encrypted versioned backup. Caches, logs and the files every release brings are left out.")) + "</div></div>";
    } else if (!keeps) {
        html += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(W.targetRemote ? BC.T("remote/versionedNote", "This server keeps no file dates, so it holds versioned backups only.") :
            BC.T("wiz/driveVersionedOnly", "This drive keeps no file dates, so it holds versioned backups only.")) + "</div></div>";
    }
    if (W.kind === "versioned") {
        return html + wizVersioned();
    }
    if (W.kind === "sync") {
        html += '<div class="field"><label>' + BC.esc(BC.T("wiz/deletedLabel", "When a file is deleted here")) + '</label><div class="row">' +
            '<select class="input" id="wizDeletion" style="width:auto">' +
            opt("keep", BC.T("wiz/delKeep", "Keep it in the backup"), s.deletion) +
            opt("keepDays", BC.T("wiz/delKeepDays", "Keep it in the backup for a while"), s.deletion) +
            opt("follow", BC.T("wiz/delFollow", "Delete it from the backup too"), s.deletion) + "</select>" +
            (s.deletion === "keepDays" ? '<input class="input narrow" id="wizKeepDays" type="number" min="1" max="3650" value="' + BC.esc(s.keepDays || 30) + '"><span class="muted">' +
                BC.esc(BC.T("wiz/days", "days")) + "</span>" : "") + "</div></div>" +
            '<div class="field"><label>' + BC.esc(BC.T("wiz/changedLabel", "When a file changes")) + "</label>" +
            '<select class="input" id="wizOverwrite" style="width:auto">' +
            opt("replace", BC.T("wiz/owReplace", "Replace the copy in the backup"), s.overwrite) +
            opt("keepBoth", BC.T("wiz/owKeepBoth", "Keep the old copy next to the new one"), s.overwrite) + "</select></div>";
    }
    html += '<div class="field"><label>' + BC.esc(BC.T("wiz/recycleLabel", "Recycle area")) + '</label><div class="row">' +
        '<input class="input narrow" id="wizRecycle" type="number" min="0" max="3650" value="' + BC.esc(s.recycleDays) + '"><span class="muted">' + BC.esc(BC.T("wiz/days", "days")) + "</span></div>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/recycleHint", "Files the backup removes or replaces wait this long before they are gone, so a mistake can be undone. 0 removes them right away.")) + "</div></div>";
    html += '<details class="more"' + ((s.exclude || []).length || s.readBack || s.rehashDays || s.recovery || W.limitMB ? " open" : "") + "><summary>" + BC.esc(BC.T("wiz/more", "More options")) + "</summary>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/exclude", "Leave out")) + '</label><textarea class="input" id="wizExclude" placeholder="*.tmp&#10;node_modules/&#10;Thumbs.db">' +
        BC.esc((s.exclude || []).join("\n")) + "</textarea>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/excludeHint", "One pattern a line. A name ending in / matches folders; * matches any characters.")) + "</div></div>" +
        wizRecovery(s.recovery) +
        '<label class="check"><input type="checkbox" id="wizReadBack"' + (s.readBack ? " checked" : "") + "><span>" + BC.esc(BC.T("wiz/readBack", "Read every copied file back")) +
        "<small>" + BC.esc(BC.T("wiz/readBackHint", "Slower, but catches a disk that writes wrong data.")) + "</small></span></label>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/rehash", "Check unchanged files again every")) + '</label><div class="row"><input class="input narrow" id="wizRehash" type="number" min="0" max="3650" value="' +
        BC.esc(s.rehashDays || "") + '" placeholder="0"><span class="muted">' + BC.esc(BC.T("wiz/days", "days")) + "</span></div>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/rehashHint", "Reads files whose date and size did not change, to find silent damage. Empty for never.")) + "</div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/limit", "Speed limit")) + '</label><div class="row"><input class="input narrow" id="wizLimit" type="number" min="0" step="0.5" value="' +
        BC.esc(W.limitMB) + '" placeholder="0"><span class="muted">MB/s</span></div></div></details>';
    return html;
}

// wizVersioned is the rest of the How step for a versioned backup.
function wizVersioned() {
    var v = W.versioned;
    var r = v.retention;
    var num = function (key, label) {
        return '<label class="keep"><input class="input narrow" type="number" min="0" max="100000" data-keep="' + key + '" value="' + BC.esc(r[key] || "") + '" placeholder="0"><span>' + BC.esc(label) + "</span></label>";
    };
    var html = '<div class="field"><label>' + BC.esc(BC.T("wiz/keepLabel", "Snapshots to keep")) + "</label>" +
        '<div class="keeps">' + num("last", BC.T("wiz/keepLast", "newest")) + num("hourly", BC.T("wiz/keepHourly", "hourly")) + num("daily", BC.T("wiz/keepDaily", "daily")) +
        num("weekly", BC.T("wiz/keepWeekly", "weekly")) + num("monthly", BC.T("wiz/keepMonthly", "monthly")) + num("yearly", BC.T("wiz/keepYearly", "yearly")) + "</div>" +
        '<div class="row" style="margin-top:8px"><span class="muted">' + BC.esc(BC.T("wiz/keepWithin", "and every snapshot from the last")) + '</span><input class="input narrow" type="number" min="0" max="36500" data-keep="withinDays" value="' +
        BC.esc(r.withinDays || "") + '" placeholder="0"><span class="muted">' + BC.esc(BC.T("wiz/days", "days")) + "</span></div>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/keepHint", "\"7 daily\" keeps the last snapshot of each of the last 7 days that have one. Snapshots matching no rule are removed after each run; all zero keeps every snapshot. Pinned snapshots are always kept.")) + "</div></div>";
    if (W.edit && !(W.target !== W.origTarget)) {
        html += '<div class="note"><i class="' + (v.encrypted ? "lock" : "lock open") + ' icon"></i><div>' + BC.esc(v.encrypted ?
            BC.T("wiz/isEncrypted", "This backup is encrypted. Change its passphrase or recovery kit on the backup's page.") :
            BC.T("wiz/notEncrypted", "This backup is not encrypted. Encryption is chosen when a backup is made.")) + "</div></div>";
    } else {
        html += '<label class="check"><input type="checkbox" id="wizEncrypt"' + (v.encrypted ? " checked" : "") + (W.edit || isSystemSource() || targetIsVault() ? " disabled" : "") + "><span>" + BC.esc(BC.T("wiz/encrypt", "Encrypt the backup")) +
            "<small>" + BC.esc(BC.T("wiz/encryptHint", "Nobody can read it without the passphrase or the recovery kit, which you download next. Use it for disks that leave the house or other people can reach.")) + "</small></span></label>";
        if (v.encrypted) {
            html += '<div class="field" style="margin-left:26px"><label>' + BC.esc(BC.T("keys/passphrase", "Passphrase")) + '</label><input class="input" type="password" id="wizPass" autocomplete="new-password" value="' + BC.esc(W.passphrase) + '">' +
                '<label style="margin-top:10px">' + BC.esc(BC.T("keys/again", "The same again")) + '</label><input class="input" type="password" id="wizPass2" autocomplete="new-password" value="' + BC.esc(W.passphrase2) + '">' +
                '<div class="hint">' + BC.esc(BC.T("wiz/passHint", "At least 8 characters. When the folder already holds an encrypted backup, enter its passphrase to keep using it.")) + "</div></div>";
        }
    }
    html += '<details class="more"' + ((v.exclude || []).length || W.limitMB ? " open" : "") + "><summary>" + BC.esc(BC.T("wiz/more", "More options")) + "</summary>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/exclude", "Leave out")) + '</label><textarea class="input" id="wizExclude" placeholder="*.tmp&#10;node_modules/&#10;Thumbs.db">' +
        BC.esc((v.exclude || []).join("\n")) + "</textarea>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/excludeHint", "One pattern a line. A name ending in / matches folders; * matches any characters.")) + "</div></div>" +
        wizRecovery(v.recovery) +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/rehash", "Check unchanged files again every")) + '</label><div class="row"><input class="input narrow" id="wizRehash" type="number" min="0" max="3650" value="' +
        BC.esc(v.rehashDays || "") + '" placeholder="0"><span class="muted">' + BC.esc(BC.T("wiz/days", "days")) + "</span></div>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/rehashHint", "Reads files whose date and size did not change, to find silent damage. Empty for never.")) + "</div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/limit", "Speed limit")) + '</label><div class="row"><input class="input narrow" id="wizLimit" type="number" min="0" step="0.5" value="' +
        BC.esc(W.limitMB) + '" placeholder="0"><span class="muted">MB/s</span></div></div></details>';
    return html;
}

// wizRecovery is the self-repair choice, which every kind of backup has.
function wizRecovery(percent) {
    var choices = [0, 5, 10, 20];
    if (choices.indexOf(percent) < 0) {
        choices.push(percent);
    }
    return '<div class="field"><label>' + BC.esc(BC.T("wiz/recovery", "Self-repair")) + '</label><select class="input" id="wizRecovery" style="width:auto">' +
        choices.map(function (n) {
            return opt(String(n), BC.recoveryText(n), String(percent));
        }).join("") + "</select>" +
        '<div class="hint">' + BC.esc(BC.T("wiz/recoveryHint", "Stores extra data with the backup, so files that a failing disk has damaged can be rebuilt, even when the original is gone.")) + "</div></div>";
}

function opt(value, label, current) {
    return '<option value="' + BC.esc(value) + '"' + (value === current ? " selected" : "") + ">" + BC.esc(label) + "</option>";
}

function wizWhen() {
    var s = W.schedule;
    var live = W.kind !== "versioned" && !isSystemSource();
    if ((W.targetRemote && s.type === "connected") || (!live && s.type === "live")) {
        s.type = "daily";
    }
    return '<p class="lead">' + BC.esc(BC.T("wiz/whenLead", "Choose when the backup runs. You can always start it by hand as well.")) + "</p>" +
        scheduleForm(s, !W.targetRemote, BC.T("wiz/manualNote", "The backup runs only when you press Run now. Easy to forget: a schedule is safer."), false, live) + wizChecks();
}

/*
    The schedule form, shared with the parity set wizard (parity.js)
*/

// scheduleForm draws a schedule; connected offers "When connected", after
// "After each backup" (copies.js), live "As files change" (mirror and sync
// backups), and manualNote explains what "By hand" means here.
function scheduleForm(s, connected, manualNote, after, live) {
    var types = [["manual", "wiz/schedManual", "By hand"], ["interval", "wiz/schedInterval", "Repeating"], ["daily", "wiz/schedDaily", "Daily"],
        ["weekly", "wiz/schedWeekly", "Weekly"], ["cron", "wiz/schedCron", "Advanced"]];
    if (after) {
        // A copy follows its backup; repeating and cron add nothing there.
        types = [["after", "sched/after", "After each backup"], types[2], types[3], types[0]];
    }
    if (connected) {
        types.push(["connected", "wiz/schedConnected", "When connected"]);
    }
    if (live) {
        types.push(["live", "wiz/schedLive", "As files change"]);
    }
    var html = '<div class="field"><div class="seg" id="wizSched">' + types.map(function (t) {
            return '<button type="button" data-sched="' + t[0] + '" class="' + (s.type === t[0] ? "on" : "") + '">' + BC.esc(BC.T(t[1], t[2])) + "</button>";
        }).join("") + "</div></div>";
    switch (s.type) {
        case "interval":
            var n = s.everyUnit === 60 ? Math.max(1, Math.round(s.every / 60)) : s.every;
            html += '<div class="field"><label>' + BC.esc(BC.T("wiz/every", "Every")) + '</label><div class="row"><input class="input narrow" id="wizEvery" type="number" min="1" value="' + BC.esc(n) + '">' +
                '<select class="input" id="wizEveryUnit" style="width:auto">' + opt("1", BC.T("wiz/minutes", "minutes"), String(s.everyUnit)) + opt("60", BC.T("wiz/hours", "hours"), String(s.everyUnit)) +
                "</select></div>" + '<div class="hint">' + BC.esc(BC.T("wiz/everyHint", "From 5 minutes to 7 days.")) + "</div></div>";
            break;
        case "daily":
            html += '<div class="field"><label>' + BC.esc(BC.T("wiz/at", "At")) + '</label><input class="input narrow" id="wizAt" type="time" value="' + BC.esc(s.at) + '"></div>';
            break;
        case "weekly":
            html += '<div class="field"><label>' + BC.esc(BC.T("wiz/on", "On")) + '</label><div class="days">' + [1, 2, 3, 4, 5, 6, 0].map(function (d) {
                return '<button type="button" data-day="' + d + '" class="' + (s.days.indexOf(d) >= 0 ? "on" : "") + '">' + BC.esc(BC.dayName(d)) + "</button>";
            }).join("") + "</div></div>" +
                '<div class="field"><label>' + BC.esc(BC.T("wiz/at", "At")) + '</label><input class="input narrow" id="wizAt" type="time" value="' + BC.esc(s.at) + '"></div>';
            break;
        case "cron":
            html += '<div class="field"><label>' + BC.esc(BC.T("wiz/cron", "Cron expression")) + '</label><input class="input mono" id="wizCron" value="' + BC.esc(s.cron) + '" style="max-width:280px">' +
                '<div class="hint">' + BC.esc(BC.T("wiz/cronHint", "Minute, hour, day of month, month, day of week. 0 2 * * 1-5 runs at 02:00 on weekdays.")) + "</div></div>";
            break;
        case "connected":
            html += '<div class="note"><i class="usb icon"></i><div>' + BC.esc(BC.T("wiz/connectedNote", "The backup runs when its drive appears, such as a USB disk being plugged in. Another disk under the same name does not start it: only the one that holds this backup.")) + "</div></div>" +
                '<div class="field"><label>' + BC.esc(BC.T("wiz/connectedEvery", "While it stays connected, also run every")) + '</label><div class="row"><input class="input narrow" id="wizConnEvery" type="number" min="0" max="168" value="' +
                BC.esc(s.connHours || "") + '" placeholder="0"><span class="muted">' + BC.esc(BC.T("wiz/hours", "hours")) + "</span></div>" +
                '<div class="hint">' + BC.esc(BC.T("wiz/connectedEveryHint", "Empty runs it once each time the drive is connected.")) + "</div></div>";
            break;
        case "live":
            html += '<div class="note"><i class="bolt icon"></i><div>' + BC.esc(BC.T("wiz/liveNote", "Files are backed up about a minute after they change, and only what changed is looked at. The folder must be on a disk of this server.")) + "</div></div>" +
                '<div class="field"><label>' + BC.esc(BC.T("wiz/liveFull", "Also compare the whole folder every day at")) + '</label><input class="input narrow" id="wizAt" type="time" value="' + BC.esc(s.at) + '">' +
                '<div class="hint">' + BC.esc(BC.T("wiz/liveFullHint", "Catches anything the change notifications missed, such as changes made while the server was off.")) + "</div></div>";
            break;
        case "after":
            html += '<div class="note"><i class="clone outline icon"></i><div>' + BC.esc(BC.T("copy/afterNote", "The copy is brought up to date as soon as a backup finishes. If its drive is not there then, it waits for the drive.")) + "</div></div>";
            break;
        default:
            html += '<div class="note"><i class="hand point up outline icon"></i><div>' + BC.esc(manualNote) + "</div></div>";
    }
    if (s.type === "interval" || s.type === "cron") {
        var w = s.window || { from: "22:00", to: "06:00" };
        html += '<label class="check"><input type="checkbox" id="wizWindowOn"' + (s.window ? " checked" : "") + "><span>" + BC.esc(BC.T("wiz/window", "Only run between certain hours")) + "</span></label>" +
            (s.window ? '<div class="row" style="margin:-2px 0 16px 26px"><input class="input narrow" id="wizFrom" type="time" value="' + BC.esc(w.from) + '"><span class="muted">' +
                BC.esc(BC.T("wiz/and", "and")) + '</span><input class="input narrow" id="wizTo" type="time" value="' + BC.esc(w.to) + '"></div>' : "");
    }
    return html;
}

// wizChecks is the health check part of the When step. A new backup to a
// server reads nothing back on its own, since a server may charge for it.
function wizChecks() {
    if (!W.edit && !W.checksTouched) {
        W.checks.scrubDays = W.targetRemote ? 0 : 30;
    }
    var days = function (id, value, choices) {
        if (value && choices.indexOf(value) < 0) {
            choices.push(value);
        }
        return '<select class="input" id="' + id + '" style="width:auto">' + choices.map(function (n) {
            return opt(String(n), n ? BC.T("wiz/everyDays", "Every {n} days", { n: n }) : BC.T("wiz/checksOff", "Off"), String(value));
        }).join("") + "</select>";
    };
    return '<div class="field"><label>' + BC.esc(BC.T("wiz/checks", "Health checks")) + '</label><div class="checks-grid">' +
        '<div><div class="row">' + '<i class="heartbeat icon"></i><b>' + BC.esc(BC.T("wiz/scrub", "Read the whole backup")) + "</b></div>" + days("wizScrub", W.checks.scrubDays, [0, 7, 14, 30, 60, 90]) +
        '<div class="hint">' + BC.esc(BC.T("wiz/scrubHint", "A small part is read each day, so damage on the disk is found early and repaired from the self-repair data or the original.")) + "</div></div>" +
        '<div><div class="row">' + '<i class="flask icon"></i><b>' + BC.esc(BC.T("wiz/drill", "Test a restore")) + "</b></div>" + days("wizDrill", W.checks.drillDays, [0, 7, 14, 30, 60, 90]) +
        '<div class="hint">' + BC.esc(BC.T("wiz/drillHint", "A few files are restored to a scratch folder and compared with the originals, to prove the backup can be read back.")) + "</div></div>" +
        "</div></div>";
}

function wizReview() {
    if (!W.name) {
        W.name = BC.T("wiz/defaultName", "{folder} backup", { folder: folderName(W.source) });
    }
    var html = '<div class="field"><label>' + BC.esc(BC.T("wiz/name", "Name")) + '</label><input class="input" id="wizName" value="' + BC.esc(W.name) + '" maxlength="80"></div>' +
        '<div class="review">' +
        '<div><span>' + BC.esc(BC.T("fact/source", "Backs up")) + '</span><b class="mono">' + BC.esc(W.source) + "</b></div>" +
        '<div><span>' + BC.esc(BC.T("fact/target", "Into")) + '</span><b class="mono">' + BC.esc(BC.placeName(W.target)) + "</b></div>" +
        '<div><span>' + BC.esc(BC.T("wiz/kind", "Kind")) + "</span><b>" + BC.esc(BC.kindName(W.kind)) + " · " + BC.esc(W.kind === "versioned" ?
            BC.T("wiz/keeps", "keeps {what}", { what: BC.retentionText(W.versioned.retention) }) + (W.versioned.encrypted ? " · " + BC.T("fact/encrypted", "Encrypted, AES-256") : "") :
            BC.deletionText({ kind: W.kind, settings: W.settings })) + "</b></div>" +
        '<div><span>' + BC.esc(BC.T("fact/schedule", "Runs")) + "</span><b>" + BC.esc(BC.scheduleText(wizSchedule())) + "</b></div>" +
        '<div><span>' + BC.esc(BC.T("wiz/checks", "Health checks")) + "</span><b>" + BC.esc(checksText()) + "</b></div></div>";
    if (W.nonEmpty) {
        html += '<div class="note bad"><i class="exclamation triangle icon"></i><div>' + BC.esc(BC.T("wiz/nonEmpty", "The backup folder already has files in it.")) +
            '<label class="check" style="margin:8px 0 0"><input type="checkbox" id="wizUseNonEmpty"' + (W.useNonEmpty ? " checked" : "") + "><span>" +
            BC.esc(BC.T("wiz/useNonEmpty", "Use it anyway")) + "<small>" +
            BC.esc(W.kind === "mirror" ? BC.T("wiz/useNonEmptyMirror", "Files there that are not in the source are moved to the recycle area at the first run.") :
                W.kind === "versioned" ? BC.T("wiz/useNonEmptyVersioned", "The snapshots are kept in a .arozbackup folder next to the files already there, which are left alone.") :
                BC.T("wiz/useNonEmptySync", "Files already there are left alone.")) + "</small></span></label></div></div>";
    } else if (W.error) {
        html += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(W.error) + "</div></div>";
    }
    html += '<div class="field"><label>' + BC.esc(BC.T("wiz/safety", "Safety checks")) + "</label>" +
        '<div class="hint" style="margin-bottom:8px">' + BC.esc(W.kind === "versioned" ?
            BC.T("wiz/safetyHintVersioned", "Each run looks for signs of trouble: mass deletion, ransomware, disk damage. Its snapshot is still kept, but flagged, and the last good snapshot is pinned so it is never removed.") :
            BC.T("wiz/safetyHint", "Before a run changes the backup, it looks for signs of trouble: mass deletion, ransomware, disk damage. When it finds some, it stops and asks you.")) + "</div>" +
        '<div class="row" style="margin-bottom:8px"><span>' + BC.esc(W.kind === "versioned" ? BC.T("wiz/flagDelete", "Flag the snapshot when a run removes more than") :
            BC.T("wiz/askDelete", "Ask me when a run would remove more than")) + '</span><input class="input narrow" id="wizDelPct" type="number" min="1" max="100" value="' +
        BC.esc(W.limits.deletePercent) + '"><span>%</span></div>' +
        '<div class="row" style="margin-bottom:8px"><span>' + BC.esc(BC.T("wiz/askModify", "or replace more than")) + '</span><input class="input narrow" id="wizModPct" type="number" min="1" max="100" value="' +
        BC.esc(W.limits.modifyPercent) + '"><span>' + BC.esc(W.kind === "versioned" ? BC.T("wiz/ofFilesFlag", "% of the files") : BC.T("wiz/ofFiles", "% of the files")) + "</span></div>" +
        (W.kind === "versioned" ? "</div>" :
            '<div class="row"><span>' + BC.esc(BC.T("wiz/noAnswer", "Without an answer within a day")) + '</span><select class="input" id="wizUnattended" style="width:auto">' +
            opt("cancel", BC.T("wiz/unCancel", "stop that run"), W.unattended) + opt("apply", BC.T("wiz/unApply", "go ahead"), W.unattended) + "</select></div></div>") +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/notify", "Notify me")) + '</label><select class="input" id="wizNotify" style="width:auto">' +
        opt("failures", BC.T("wiz/notifyFailures", "When a backup fails"), W.notify) +
        opt("warnings", BC.T("wiz/notifyWarnings", "When anything goes wrong"), W.notify) +
        opt("always", BC.T("wiz/notifyAlways", "After every backup"), W.notify) +
        opt("never", BC.T("wiz/notifyNever", "Never"), W.notify) + "</select></div>";
    if (!W.edit) {
        html += '<label class="check"><input type="checkbox" id="wizRunNow"' + (W.runNow ? " checked" : "") + "><span>" + BC.esc(BC.T("wiz/runNow", "Run the first backup now")) + "</span></label>";
    }
    return html;
}

// scheduleRead copies the form into s.
function scheduleRead(s) {
    var v = function (id) {
        return $("#" + id).length ? $("#" + id).val() : null;
    };
    if (s.type === "interval" && v("wizEvery") !== null) {
        s.everyUnit = parseInt(v("wizEveryUnit"), 10) || 60;
        s.every = (parseInt(v("wizEvery"), 10) || 1) * s.everyUnit;
    }
    if (v("wizAt") !== null) {
        s.at = v("wizAt") || "02:00";
    }
    if (v("wizCron") !== null) {
        s.cron = $.trim(v("wizCron"));
    }
    if (v("wizConnEvery") !== null) {
        s.connHours = Math.max(0, parseInt(v("wizConnEvery"), 10) || 0);
    }
    if (v("wizFrom") !== null) {
        s.window = { from: v("wizFrom") || "22:00", to: v("wizTo") || "06:00" };
    }
}

// scheduleCheck says what is wrong with a schedule, or "".
function scheduleCheck(s) {
    if (s.type === "interval" && (s.every < 5 || s.every > 10080)) {
        return BC.T("wiz/badEvery", "Pick between 5 minutes and 7 days");
    }
    if (s.type === "weekly" && s.days.length === 0) {
        return BC.T("wiz/needDays", "Pick at least one day");
    }
    if (s.type === "cron" && s.cron.split(/\s+/).length !== 5) {
        return BC.T("wiz/badCron", "A cron expression has five fields");
    }
    if (s.type === "connected" && s.connHours > 168) {
        return BC.T("wiz/badEvery", "Pick between 5 minutes and 7 days");
    }
    return "";
}

// scheduleState is the form's state: the defaults, with a saved schedule on
// top.
function scheduleState(at, saved) {
    var s = { type: "daily", at: at, days: [1, 2, 3, 4, 5], every: 60, everyUnit: 60, cron: "0 2 * * *", window: null, connHours: 0 };
    if (!saved) {
        return s;
    }
    var days = s.days;
    s = $.extend(s, saved, { window: saved.window || null });
    if (s.type === "interval") {
        s.everyUnit = s.every % 60 === 0 ? 60 : 1;
    }
    if (s.type === "connected") {
        s.connHours = Math.round((s.every || 0) / 60);
        s.every = 60;
    }
    if (!s.days || s.days.length === 0) {
        s.days = days;
    }
    return s;
}

// scheduleOwner is the open wizard with a schedule form in it.
function scheduleOwner() {
    return W ? { s: W.schedule, read: wizRead, draw: wizDraw } : (BC.copyForm && BC.copyForm()) || BC.parityForm();
}

/*
    Reading the form
*/
function wizSchedule() {
    return scheduleOut(W.schedule);
}

// scheduleOut is the schedule as the server takes it.
function scheduleOut(s) {
    var out = { type: s.type };
    if (s.type === "interval") {
        out.every = s.every;
    } else if (s.type === "daily" || s.type === "live") {
        out.at = s.at;
    } else if (s.type === "weekly") {
        out.at = s.at;
        out.days = s.days.slice().sort();
    } else if (s.type === "cron") {
        out.cron = s.cron;
    } else if (s.type === "connected" && s.connHours > 0) {
        out.every = s.connHours * 60;
    }
    if ((s.type === "interval" || s.type === "cron") && s.window) {
        out.window = s.window;
    }
    return out;
}

// wizRead copies the inputs of the current step into W.
function wizRead() {
    var v = function (id) {
        return $("#" + id).length ? $("#" + id).val() : null;
    };
    switch (W.step) {
        case 0:
            W.source = $.trim(v("wizSource"));
            break;
        case 1:
            if (W.targetRemote) {
                var folder = $.trim(v("wizRemoteFolder") || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
                W.target = "remote:/" + W.targetRemote + (folder ? "/" + folder : "");
            } else {
                W.target = $.trim(v("wizTarget") || "");
            }
            break;
        case 2:
            if (W.kind === "versioned") {
                $("#wizard [data-keep]").each(function () {
                    W.versioned.retention[$(this).attr("data-keep")] = Math.max(0, parseInt($(this).val(), 10) || 0);
                });
                if ($("#wizEncrypt").length) {
                    W.versioned.encrypted = $("#wizEncrypt").is(":checked");
                }
                if (v("wizPass") !== null) {
                    W.passphrase = v("wizPass");
                    W.passphrase2 = v("wizPass2");
                }
                W.versioned.exclude = (v("wizExclude") || "").split("\n").map($.trim).filter(Boolean);
                W.versioned.rehashDays = Math.max(0, parseInt(v("wizRehash"), 10) || 0);
                W.versioned.recovery = parseInt(v("wizRecovery"), 10) || 0;
                W.limitMB = v("wizLimit") || "";
                break;
            }
            if (v("wizDeletion") !== null) {
                W.settings.deletion = v("wizDeletion");
                W.settings.overwrite = v("wizOverwrite");
            }
            if (v("wizKeepDays") !== null) {
                W.settings.keepDays = parseInt(v("wizKeepDays"), 10) || 30;
            }
            W.settings.recycleDays = Math.max(0, parseInt(v("wizRecycle"), 10) || 0);
            W.settings.exclude = (v("wizExclude") || "").split("\n").map($.trim).filter(Boolean);
            W.settings.readBack = $("#wizReadBack").is(":checked");
            W.settings.rehashDays = Math.max(0, parseInt(v("wizRehash"), 10) || 0);
            W.settings.recovery = parseInt(v("wizRecovery"), 10) || 0;
            W.limitMB = v("wizLimit") || "";
            break;
        case 3:
            scheduleRead(W.schedule);
            if (v("wizScrub") !== null) {
                var scrub = parseInt(v("wizScrub"), 10) || 0, drill = parseInt(v("wizDrill"), 10) || 0;
                if (scrub !== W.checks.scrubDays || drill !== W.checks.drillDays) {
                    W.checksTouched = true;
                }
                W.checks = { scrubDays: scrub, drillDays: drill };
            }
            break;
        case 4:
            W.name = $.trim(v("wizName"));
            W.limits.deletePercent = parseFloat(v("wizDelPct")) || 20;
            W.limits.modifyPercent = parseFloat(v("wizModPct")) || 30;
            W.unattended = v("wizUnattended") || W.unattended;
            W.notify = v("wizNotify");
            W.runNow = $("#wizRunNow").is(":checked");
            if ($("#wizUseNonEmpty").length) {
                W.useNonEmpty = $("#wizUseNonEmpty").is(":checked");
            }
            break;
    }
}

// wizCheck says what is missing on the current step, or "".
function wizCheck() {
    switch (W.step) {
        case 0:
            return /^[^\/:]+:\//.test(W.source) ? "" : BC.T("wiz/needSource", "Pick a folder to back up");
        case 1:
            if (!/^[^\/:]+:\//.test(W.target)) {
                return BC.T("wiz/needTarget", "Pick where the backup goes");
            }
            if (W.targetRemote) {
                return /(^|\/)\.\.(\/|$)/.test(W.target) ? BC.T("remote/badFolder", "The folder name cannot contain ..") : "";
            }
            var a = W.source.replace(/\/+$/, "").toLowerCase() + "/", b = W.target.replace(/\/+$/, "").toLowerCase() + "/";
            if (a.indexOf(b) === 0 || b.indexOf(a) === 0) {
                return BC.T("wiz/overlap", "The backup cannot go inside the folder it backs up, or the other way round");
            }
            return "";
        case 2:
            if (W.kind === "versioned" && W.versioned.encrypted && $("#wizPass").length) {
                if (W.passphrase.length < 8) {
                    return BC.T("keys/short", "Use at least 8 characters");
                }
                if (W.passphrase !== W.passphrase2) {
                    return BC.T("keys/mismatch", "The two passphrases differ");
                }
            }
            return "";
        case 3:
            return scheduleCheck(W.schedule);
        case 4:
            return W.name ? "" : BC.T("wiz/needName", "Give the backup a name");
    }
    return "";
}

// checksText sums up the health checks for the Review step.
function checksText() {
    var c = W.checks, parts = [];
    if (c.scrubDays) {
        parts.push(BC.T("wiz/scrubShort", "whole backup read every {n} days", { n: c.scrubDays }));
    }
    if (c.drillDays) {
        parts.push(BC.T("wiz/drillShort", "restore tested every {n} days", { n: c.drillDays }));
    }
    return parts.length ? parts.join(BC.T("keep/sep", ", ")) : BC.T("wiz/checksOff", "Off");
}

function wizGo(step) {
    wizRead();
    if (step > W.step) {
        var err = wizCheck();
        if (err) {
            BC.toast(err, true);
            return;
        }
    }
    W.error = "";
    W.step = step;
    wizDraw();
}

function wizSave() {
    wizRead();
    var err = wizCheck();
    if (err) {
        BC.toast(err, true);
        return;
    }
    var settings = {
        deletion: W.kind === "sync" ? W.settings.deletion : "follow",
        keepDays: W.kind === "sync" && W.settings.deletion === "keepDays" ? W.settings.keepDays : 0,
        overwrite: W.kind === "sync" ? W.settings.overwrite : "replace",
        recycleDays: W.settings.recycleDays,
        rehashDays: W.settings.rehashDays,
        readBack: W.settings.readBack,
        recovery: W.settings.recovery,
        exclude: W.settings.exclude
    };
    var job = {
        id: W.id,
        name: W.name,
        kind: W.kind,
        source: W.source,
        target: W.target,
        schedule: wizSchedule(),
        settings: settings,
        limits: W.limits,
        unattended: W.unattended,
        notify: W.notify,
        limit: Math.round((parseFloat(W.limitMB) || 0) * 1048576),
        useNonEmpty: W.useNonEmpty,
        checks: W.checks
    };
    if (W.kind === "versioned") {
        job.versioned = W.versioned;
        job.passphrase = W.versioned.encrypted ? W.passphrase : "";
    }
    var btn = $("[data-wiz=save]").addClass("disabled");
    BC.post(W.edit ? "system/backup/jobs/edit" : "system/backup/jobs/add", { job: JSON.stringify(job), runNow: !W.edit && W.runNow ? "true" : "false" })
        .then(function (v) {
            BC.closeLayer();
            W = null;
            var open = function () {
                BC.toast(BC.T("wiz/saved", "Backup saved"));
                location.hash = "#job=" + encodeURIComponent(v.id);
                BC.refresh();
            };
            if (v.recoveryKit) {
                BC.showKit(v.recoveryKit, v.name, open);
                return;
            }
            open();
        }, function (e) {
            btn.removeClass("disabled");
            e = String(e);
            W.nonEmpty = e.indexOf("already has files") >= 0;
            W.error = W.nonEmpty ? "" : e;
            wizDraw();
        });
}

/*
    Events
*/
$(document).on("click", "#wizard [data-wiz]", function () {
    if ($(this).hasClass("disabled") || $(this).prop("disabled")) {
        return;
    }
    switch ($(this).attr("data-wiz")) {
        case "close":
            BC.closeLayer();
            W = null;
            break;
        case "back":
            wizGo(W.step - 1);
            break;
        case "next":
            wizGo(W.step + 1);
            break;
        case "save":
            wizSave();
            break;
        case "browseSource":
            pickFolder(W.source || "user:/", function (path) {
                $("#wizSource").val(path);
                W.source = path;
                $("#wizard [data-source]").removeClass("on");
            });
            break;
        case "browseTarget":
            pickFolder(W.target || (W.targetDrive + ":/"), function (path) {
                $("#wizTarget").val(path);
                W.target = path;
            });
            break;
        case "addRemote":
            wizRead();
            BC.openRemote(null, function (v) {
                if (W && v && v.id) {
                    selectRemote(v.id);
                }
            });
            break;
    }
});

function pickFolder(root, done) {
    if (typeof ao_module_openFileSelector !== "function") {
        return;
    }
    ao_module_openFileSelector(function (files) {
        if (files && files.length) {
            done(files[0].filepath);
        }
    }, root, "folder", false, { path_memory_key: "backup" });
}

$(document).on("click", "#wizard .step", function () {
    if (W && W.edit) {
        wizGo(parseInt($(this).attr("data-step"), 10));
    }
});

$(document).on("click", "#wizard [data-source]", function () {
    W.source = $(this).attr("data-source");
    $("#wizSource").val(W.source);
    $("#wizard [data-source]").removeClass("on");
    $(this).addClass("on");
});

$(document).on("click", "#wizard [data-drive]", function () {
    if ($(this).hasClass("off")) {
        return;
    }
    var id = $(this).attr("data-drive");
    wizRead();
    var keep = W.target && !W.targetRemote && BC.driveName(W.target) === id;
    W.targetDrive = id;
    W.targetRemote = "";
    if (!keep) {
        W.target = id + ":/Backups/" + folderName(W.source).replace(/[\\\/:*?"<>|]/g, "_");
    }
    wizDraw();
});

// selectRemote picks a server as the Where step's target.
function selectRemote(id) {
    var keep = W.targetRemote === id && W.target;
    W.targetRemote = id;
    W.targetDrive = "";
    if (!keep) {
        W.target = "remote:/" + id + "/" + folderName(W.source).replace(/[\\\/:*?"<>|]/g, "_");
    }
    wizDraw();
}

$(document).on("click", "#wizard [data-remote]", function () {
    wizRead();
    selectRemote($(this).attr("data-remote"));
});

$(document).on("click", "#wizard [data-kind]", function () {
    if ($(this).hasClass("off")) {
        return;
    }
    wizRead();
    W.kind = $(this).attr("data-kind");
    wizDraw();
});

$(document).on("change", "#wizDeletion, #wizEncrypt", function () {
    wizRead();
    wizDraw();
});

$(document).on("change", "#wizWindowOn", function () {
    var o = scheduleOwner();
    o.read();
    o.s.window = this.checked ? { from: "22:00", to: "06:00" } : null;
    o.draw();
});

$(document).on("click", "#wizSched [data-sched]", function () {
    var o = scheduleOwner();
    o.read();
    o.s.type = $(this).attr("data-sched");
    o.draw();
});

$(document).on("click", "#layer .days [data-day]", function () {
    var days = scheduleOwner().s.days;
    var d = parseInt($(this).attr("data-day"), 10);
    var i = days.indexOf(d);
    if (i >= 0) {
        days.splice(i, 1);
    } else {
        days.push(d);
    }
    $(this).toggleClass("on", i < 0);
});
