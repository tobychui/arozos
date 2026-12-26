/*
    Backup Center - parity sets (administrators)

    The Parity page (#parity, #parity=<set id>) shows each set: how much is
    not protected yet, its drives, what needs doing and its history. The
    New parity set wizard picks the drives, the schedule and the options;
    the rebuild wizard makes a failed drive again on a new disk or another
    drive. Buttons here carry data-pact, so app.js leaves them alone.
*/

var P = null; // the parity set wizard's state while it is open
var R = null; // the rebuild wizard's state while it is open

BC.parity = {
    found: null, // sets found on drives that are not known here
    foundAt: 0,
    sets: {} // the last answer, by id, for the dialogs
};

function pPost(act, data, done) {
    return BC.post("system/backup/parity/" + act, data).then(function (res) {
        if (done) {
            BC.toast(done);
        }
        BC.refresh();
        return res;
    }, BC.fail);
}

/*
    What things are called
*/
BC.paritySlot = function (d) {
    return d.role + d.index;
};

BC.parityRole = function (d) {
    return d.role === "parity" ? BC.T("parity/roleParity", "Parity") : BC.T("parity/roleData", "Files");
};

BC.parityDriveState = function (d) {
    var m = {
        ok: ["good", "parity/stateOK", "Working"],
        missing: ["bad", "parity/stateMissing", "Not connected"],
        "new": ["warn", "parity/stateNew", "Empty: a new disk?"],
        other: ["bad", "parity/stateOther", "Holds another backup"],
        unfinished: ["bad", "parity/stateUnfinished", "Rebuild not finished"],
        error: ["bad", "parity/stateError", "Cannot be read"]
    }[d.state] || ["bad", "parity/stateError", "Cannot be read"];
    return { level: m[0], text: BC.T(m[1], m[2]) };
};

BC.parityHealthText = function (h) {
    var m = {
        rebuildUnfinished: ["parity/hRebuild", "A rebuild has not finished"],
        driveMissing: ["parity/hMissing", "A drive is missing"],
        diskFailing: ["parity/hFailing", "A disk of the set is failing"],
        parityDamaged: ["parity/hDamaged", "Damaged files could not be repaired"],
        syncStopped: ["parity/hStopped", "A safety check stopped the last sync"],
        syncFailed: ["parity/hFailed", "The last sync failed"],
        paused: ["health/paused", "Paused"],
        neverSynced: ["parity/hNever", "Not synced yet"],
        syncOverdue: ["parity/hOverdue", "No sync for a long time"],
        syncLate: ["parity/hLate", "The sync is late"],
        diskWorn: ["parity/hWorn", "A disk of the set shows wear"],
        unprotectedFiles: ["parity/hUnprotected", "Some files could not be protected"],
        syncCanceled: ["parity/hCanceled", "The last sync was canceled"],
        synced: ["parity/hSynced", "Healthy"]
    }[h && h.code];
    return m ? BC.T(m[0], m[1]) : (h && h.reason) || "";
};

BC.parityPill = function (v) {
    if (v.task) {
        return BC.taskPill(v.task);
    }
    if (v.waiting) {
        return '<span class="pill warning">' + BC.esc(BC.T("parity/waiting", "Waiting for its drives")) + "</span>";
    }
    var level = (v.health && v.health.level) || "never";
    return '<span class="pill ' + BC.esc(level) + '">' + BC.esc(BC.parityHealthText(v.health)) + "</span>";
};

BC.parityRoles = function (v) {
    var data = 0, par = 0;
    (v.members || []).forEach(function (m) {
        if (m.role === "parity") {
            par++;
        } else {
            data++;
        }
    });
    return (data === 1 ? BC.T("parity/data1", "1 drive with files") : BC.T("parity/dataN", "{n} drives with files", { n: data })) + " · " +
        (par === 1 ? BC.T("parity/parity1", "1 parity drive") : BC.T("parity/parityN", "{n} parity drives", { n: par }));
};

// filesText is "312 files, 4.1 GB".
BC.filesText = function (n, bytes) {
    return BC.T("parity/filesSize", "{files}, {size}", {
        files: n === 1 ? BC.T("parity/file1", "1 file") : BC.T("parity/files", "{n} files", { n: BC.count(n) }),
        size: BC.bytes(bytes)
    });
};

// unprotected sums up a set's changes since its last sync, or "" when
// there are none.
BC.unprotected = function (c) {
    if (!c) {
        return "";
    }
    var n = (c.added || 0) + (c.changed || 0);
    if (!n && !c.removed) {
        return "";
    }
    var parts = [];
    if (n) {
        parts.push(BC.T("parity/notProtected", "{what} not protected yet", { what: BC.filesText(n, c.changedBytes) }));
    }
    if (c.removed) {
        parts.push(c.removed === 1 ? BC.T("parity/deleted1", "1 deleted file can come back") : BC.T("parity/deletedN", "{n} deleted files can come back", { n: BC.count(c.removed) }));
    }
    return parts.join(" · ");
};

BC.parityFinding = function (f) {
    var m = {
        massDelete: ["parity/gDelete", "{n} protected files were deleted"],
        massModify: ["parity/gModify", "{n} protected files were changed"],
        scrambled: ["guard/scrambled", "{n} files now look scrambled, as files encrypted by ransomware do"],
        bitRot: ["guard/bitRot", "{n} files changed while their date and size stayed the same, which disk damage can cause"]
    }[f.rule];
    return m ? BC.T(m[0], m[1], { n: BC.count(f.count) }) : f.message;
};

// parityTaskWhat says what a running task of a set does.
BC.parityTaskWhat = function (t) {
    var m = {
        sync: ["parity/tSync", "Syncing {name}"],
        scrub: ["parity/tScrub", "Checking {name}"],
        fix: ["parity/tFix", "Repairing {name}"],
        rebuild: ["parity/tRebuild", "Rebuilding a drive of {name}"],
        dissolve: ["parity/tDissolve", "Deleting the parity of {name}"]
    }[t.kind] || ["parity/tSync", "Syncing {name}"];
    return BC.T(m[0], m[1], { name: t.jobName });
};

/*
    Runs of a set, for the history tables and the run dialog
*/
BC.parityRunChanges = function (r) {
    var p = r.parity || {};
    var parts = [];
    switch (r.task) {
        case "sync":
            if (p.added || p.changed || p.removed) {
                parts.push(BC.T("parity/rNew", "{n} new", { n: BC.count(p.added || 0) }) + ", " + BC.T("parity/rChanged", "{n} changed", { n: BC.count(p.changed || 0) }) + ", " +
                    BC.T("parity/rRemoved", "{n} removed", { n: BC.count(p.removed || 0) }));
            } else if (r.status === "ok" || r.status === "errors") {
                parts.push(BC.T("run/noChanges", "No changes"));
            }
            break;
        case "scrub":
            parts.push(BC.T("parity/rRead", "{size} read", { size: BC.bytes(p.read) }));
            break;
        case "rebuild":
            if (p.onto) {
                parts.push(BC.T("parity/rOnto", "{drive} onto {onto}", { drive: p.drive, onto: p.onto }));
            }
            break;
    }
    if (p.repairedTotal) {
        parts.push(BC.T("run/repaired", "{n} repaired", { n: BC.count(p.repairedTotal) }));
    }
    if (p.lostTotal) {
        parts.push(BC.T("run/lost", "{n} not repaired", { n: BC.count(p.lostTotal) }));
    }
    if (p.unprotectedTotal) {
        parts.push(BC.T("parity/rUnprotected", "{n} not protected", { n: BC.count(p.unprotectedTotal) }));
    }
    if (!parts.length && (r.task === "scrub" || r.task === "fix") && r.status === "verified") {
        parts.push(BC.T("run/noDamage", "No damage found"));
    }
    return parts.join(", ");
};

BC.parityRunCounts = function (r) {
    var p = r.parity || {};
    switch (r.task) {
        case "sync":
            return [[p.files, BC.T("parity/cProtected", "Files protected")], [null, BC.T("parity/cSize", "Their size"), BC.bytes(p.bytes)],
                [p.added, BC.T("count/copied", "New")], [p.changed, BC.T("count/replaced", "Changed")], [p.removed, BC.T("count/removed", "Removed")],
                [p.repairedTotal, BC.T("count/repaired", "Repaired")]];
        case "scrub":
        case "fix":
            return [[null, BC.T("count/bytesRead", "Read"), BC.bytes(p.read)], [p.found, BC.T("parity/cFound", "Damaged blocks")],
                [p.repairedTotal, BC.T("count/repaired", "Repaired")], [p.lostTotal, BC.T("count/lost", "Not repaired")], [p.parityRepaired, BC.T("parity/cParity", "Parity blocks rewritten")]];
        case "rebuild":
            return [[p.repairedTotal, BC.T("parity/cRebuilt", "Files made again")], [null, BC.T("parity/cWritten", "Written"), BC.bytes(p.written)],
                [p.lostTotal, BC.T("count/lost", "Not repaired")], [p.parityRepaired, BC.T("parity/cParity", "Parity blocks rewritten")]];
    }
    return [];
};

BC.parityRunLists = function (r) {
    var p = r.parity || {};
    var out = "";
    var list = function (title, files, total) {
        if (!files || !files.length) {
            return;
        }
        out += '<div class="field"><div class="label">' + BC.esc(title) + '</div><div class="errlist">' + files.map(function (f) {
            return '<div><span class="mono">' + BC.esc(f.path) + '</span><span class="muted">' + BC.esc(f.drive) + "</span></div>";
        }).join("") + (total > files.length ? '<div class="muted">' + BC.esc(BC.T("run/lostMore", "and {n} more", { n: BC.count(total - files.length) })) + "</div>" : "") + "</div></div>";
    };
    if (r.task === "rebuild" && p.onto) {
        out += '<div class="note"><i class="hdd outline icon"></i><div>' + BC.esc(BC.T("parity/rebuiltOnto", "{drive} was made again on {onto}.", { drive: p.drive, onto: p.onto })) + "</div></div>";
    }
    list(BC.T("parity/lLost", "Files that could not be repaired"), p.lost, p.lostTotal);
    list(BC.T("parity/lRepaired", "Files repaired"), p.repaired, p.repairedTotal);
    list(BC.T("parity/lUnprotected", "Files not protected: they changed while they were read, or could not be read"), p.unprotected, p.unprotectedTotal);
    list(BC.T("parity/lSkipped", "Left alone: changed since the last sync"), p.skipped, p.skippedTotal);
    return out;
};

/*
    The page
*/
BC.pages.parity = function (el, id) {
    var key = "parity" + (id || "");
    var needFound = BC.parity.foundFor !== key || Date.now() - BC.parity.foundAt > 120000;
    return $.when(
        BC.get("system/backup/parity/list", { count: "true" }),
        needFound ? BC.get("system/backup/parity/drives").then(null, function () {
            return null;
        }) : null,
        id ? BC.get("system/backup/runs/list", { job: id, limit: 50 }).then(null, function () {
            return [];
        }) : null
    ).then(function (sets, drives, runs) {
        sets = sets || [];
        if (drives) {
            BC.parity.found = drives.found || [];
            BC.parity.foundAt = Date.now();
            BC.parity.foundFor = key;
        }
        BC.parity.sets = {};
        sets.forEach(function (v) {
            BC.parity.sets[v.id] = v;
        });
        var busy = sets.some(function (v) {
            return !!v.task || v.counting;
        });
        var one = id ? BC.parity.sets[id] : (sets.length === 1 ? sets[0] : null);
        if (id && !one) {
            location.hash = "#parity";
            return false;
        }
        if (one) {
            if (!id) {
                // The single set's history is needed too
                return BC.get("system/backup/runs/list", { job: one.id, limit: 50 }).then(function (rs) {
                    el.html(BC.parityDetail(one, rs || [], sets.length));
                    return busy;
                });
            }
            el.html(BC.parityDetail(one, runs || [], sets.length));
            return busy;
        }
        el.html(sets.length ? BC.paritySets(sets) : BC.parityEmpty());
        return busy;
    });
};

BC.parityFoundNote = function () {
    var found = BC.parity.found || [];
    if (!found.length) {
        return "";
    }
    return found.map(function (f) {
        return '<div class="note"><i class="search icon"></i><div><b>' + BC.esc(BC.T("parity/foundTitle", "A parity set was found: “{name}”", { name: f.label || f.id.substring(0, 8) })) + "</b><br>" +
            BC.esc(BC.T("parity/foundText", "It is on {drives}. Import it to protect these drives again, as they were set up before.", { drives: (f.drives || []).join(", ") })) +
            '<div class="row" style="margin-top:8px"><button class="btn small" data-pact="import" data-id="' + BC.esc(f.id) + '"><i class="download icon"></i>' +
            BC.esc(BC.T("parity/import", "Import")) + "</button></div></div></div>";
    }).join("");
};

BC.parityEmpty = function () {
    return '<div class="card empty"><div class="big"><i class="shield alternate icon"></i></div><h3>' +
        BC.esc(BC.T("parity/emptyTitle", "Protect your drives from a failing disk")) + "</h3><p>" +
        BC.esc(BC.T("parity/emptyText", "Pick the drives that hold files, and one or two more drives for parity. When a disk fails, its files are computed again from the others. The files stay ordinary files on each drive, and the drives may be of any size.")) +
        '</p><button class="btn primary" data-pact="new"><i class="plus icon"></i>' + BC.esc(BC.T("parity/new", "New parity set")) + "</button></div>" +
        '<div class="section">' + BC.parityFoundNote() + '<div class="note"><i class="info circle icon"></i><div>' +
        BC.esc(BC.T("parity/notBackup", "Parity is not a backup. It brings back files lost with a disk, and files deleted since the last sync, but not files a sync already saw deleted or encrypted. Keep a backup of what matters as well.")) +
        "</div></div></div>";
};

BC.paritySets = function (sets) {
    return BC.parityFoundNote() + '<div class="section-head"><h2>' + BC.esc(BC.T("parity/sets", "Parity sets")) + '</h2><button class="btn small" data-pact="new"><i class="plus icon"></i>' +
        BC.esc(BC.T("parity/new", "New parity set")) + '</button></div><div class="grid">' + sets.map(BC.parityCard).join("") + "</div>";
};

BC.parityCard = function (v) {
    var last = BC.isZero(v.state.lastSuccess) ? BC.T("parity/neverSynced", "Not synced yet") : BC.T("parity/lastSync", "Last sync {ago}", { ago: BC.ago(v.state.lastSuccess) });
    var action = v.task ?
        '<button class="btn small" data-pact="cancel" data-id="' + BC.esc(v.id) + '"><i class="stop icon"></i>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" :
        '<button class="btn small" data-pact="sync" data-id="' + BC.esc(v.id) + '"><i class="sync alternate icon"></i>' + BC.esc(BC.T("parity/syncNow", "Sync now")) + "</button>";
    var progress = "";
    if (v.task && v.task.state === "running") {
        progress = "<div>" + BC.bar(v.task.percent) + "</div>";
    }
    var un = BC.unprotected(v.state.counts);
    return '<div class="card job-card" data-open-parity="' + BC.esc(v.id) + '"><div class="top"><div class="kind-ico"><i class="shield alternate icon"></i></div>' +
        '<div style="flex:1;min-width:0"><div class="name" title="' + BC.esc(v.name) + '">' + BC.esc(v.name) + '</div><div class="sub">' + BC.esc(BC.parityRoles(v) + " · " + BC.scheduleText(v.schedule)) +
        '</div></div></div><div class="status">' + BC.parityPill(v) + "</div>" + progress +
        (un ? '<div class="sub warn-text">' + BC.esc(un) + "</div>" : "") +
        '<div class="foot"><span>' + BC.esc(last) + "</span>" + action + "</div></div>";
};

// parityFix tells what to do about a set's health, with its buttons.
BC.parityFix = function (v) {
    var h = v.health || {};
    if (h.level !== "error" && h.level !== "warning") {
        return "";
    }
    var id = BC.esc(v.id);
    var btn = function (act, icon, label, cls) {
        return '<button class="btn small' + (cls ? " " + cls : "") + '" data-pact="' + act + '" data-id="' + id + '"><i class="' + icon + ' icon"></i>' + BC.esc(label) + "</button>";
    };
    var text = "", extra = "", acts = [];
    switch (h.code) {
        case "driveMissing":
            text = BC.T("parity/fixMissing", "Connect the drive again. If its disk failed, put in a new disk, mount it, and rebuild the drive onto it. Until then nothing new is protected.");
            acts.push(btn("rebuild", "wrench", BC.T("parity/rebuild", "Rebuild a drive")));
            break;
        case "rebuildUnfinished":
            text = BC.T("parity/fixRebuild", "Run the rebuild again: it goes on where it stopped.");
            acts.push(btn("rebuild", "wrench", BC.T("parity/rebuild", "Rebuild a drive")));
            break;
        case "diskFailing":
            text = BC.T("parity/fixFailing", "Sync the set now while the disk can still be read, then replace the disk and rebuild its drive onto the new one.");
            acts.push(btn("rebuild", "exchange", BC.T("parity/replace", "Replace a drive")));
            break;
        case "parityDamaged":
            text = BC.T("parity/fixDamaged", "Press Repair to read everything and repair what can be. A file that still cannot be repaired can be copied back from a backup; or accept the files as they are now, which protects them in that state.");
            if ((v.state.damagedFiles || []).length) {
                extra = '<div class="errlist" style="margin-top:8px">' + v.state.damagedFiles.map(function (f) {
                    return '<div class="mono">' + BC.esc(f) + "</div>";
                }).join("") + "</div>";
            }
            acts.push(btn("fix", "wrench", BC.T("action/repair", "Repair")));
            acts.push(btn("acceptDamage", "check", BC.T("parity/acceptDamage", "Accept them as they are"), "danger"));
            break;
        case "syncStopped":
            var g = v.state.guard || {};
            text = BC.T("parity/fixStopped", "If you deleted or changed these files on purpose, sync anyway. If not, bring them back first: they are still protected as they were at the last sync.");
            extra = "<ul>" + (g.findings || []).map(function (f) {
                return "<li>" + BC.esc(BC.parityFinding(f)) + "</li>";
            }).join("") + "</ul>";
            var samples = [];
            (g.findings || []).forEach(function (f) {
                (f.samples || []).forEach(function (s) {
                    if (samples.length < 5) {
                        samples.push(s);
                    }
                });
            });
            if (samples.length) {
                extra += '<div class="mono muted">' + samples.map(BC.esc).join(", ") + "</div>";
            }
            acts.push(btn("changes", "list ul", BC.T("parity/seeChanges", "See the changes")));
            acts.push(btn("syncAnyway", "sync alternate", BC.T("parity/syncAnyway", "Sync anyway"), "danger"));
            break;
        case "syncFailed":
            text = BC.T("parity/fixFailed", "Open the last sync below to see why, then sync again.");
            break;
        case "syncOverdue":
        case "syncLate":
            text = BC.T("parity/fixLate", "Sync the set, and check that all its drives are connected.");
            break;
        case "diskWorn":
            text = BC.T("parity/fixWorn", "The disk still works but has started to wear out. Plan to replace it; when you do, rebuild its drive onto the new disk.");
            break;
        case "unprotectedFiles":
            text = BC.T("parity/fixUnprotected", "Some files changed while they were read, or could not be read. The next sync protects them.");
            break;
        case "syncCanceled":
            text = BC.T("parity/fixCanceled", "Sync again to protect the latest changes.");
            break;
    }
    return '<div class="section"><div class="note ' + (h.level === "error" ? "bad" : "warn") + '"><i class="info circle icon"></i><div style="flex:1;min-width:0"><b>' +
        BC.esc(BC.parityHealthText(h)) + "</b>" + (text ? "<br>" + BC.esc(text) : "") + extra +
        (acts.length ? '<div class="row" style="margin-top:10px">' + acts.join("") + "</div>" : "") + "</div></div></div>";
};

// parityChanges is the block that says what the next sync protects.
BC.parityChanges = function (v) {
    var c = v.state.counts;
    var never = BC.isZero(v.state.lastSuccess);
    var id = BC.esc(v.id);
    var counting = v.counting ? '<span class="muted"><i class="circle notch loading icon"></i>' + BC.esc(BC.T("parity/counting", "Counting changes")) + "</span>" : "";
    var head, sub = "", level = "ok", icon = "check circle";
    var n = c ? (c.added || 0) + (c.changed || 0) : 0;
    if (never) {
        level = "never";
        icon = "clock outline";
        head = BC.T("parity/nothingYet", "Nothing is protected yet");
        sub = BC.T("parity/nothingYetText", "The first sync reads every file on the drives and computes the parity, so it takes a while. Files are protected from then on.");
    } else if (!c) {
        level = "never";
        icon = "circle notch loading";
        head = BC.T("parity/counting", "Counting changes");
    } else if (n || c.removed) {
        level = "warning";
        icon = "exclamation circle";
        head = n ? BC.T("parity/notProtected", "{what} not protected yet", { what: BC.filesText(n, c.changedBytes) }) :
            (c.removed === 1 ? BC.T("parity/deleted1", "1 deleted file can come back") : BC.T("parity/deletedN", "{n} deleted files can come back", { n: BC.count(c.removed) }));
        sub = BC.T("parity/breakdown", "{added} new, {changed} changed and {removed} deleted since the last sync.", {
            added: BC.count(c.added || 0), changed: BC.count(c.changed || 0), removed: BC.count(c.removed || 0)
        }) + " " + (c.removed ? BC.T("parity/canComeBack", "Deleted files can be brought back until the next sync.") : BC.T("parity/nextSync", "The next sync protects them."));
    } else {
        head = BC.T("parity/allProtected", "Everything is protected");
        sub = BC.T("parity/allProtectedText", "No file changed since the last sync.");
    }
    var meta = [];
    if (c && !BC.isZero(c.at)) {
        meta.push(BC.T("parity/countedAt", "counted {ago}", { ago: BC.ago(c.at) }));
    }
    var acts = [];
    if (!never && c && (n || c.removed)) {
        acts.push('<button class="btn small" data-pact="changes" data-id="' + id + '"><i class="list ul icon"></i>' + BC.esc(BC.T("parity/seeThem", "See them")) + "</button>");
    }
    if (!v.task) {
        acts.push('<button class="btn small' + (n || never ? " primary" : "") + '" data-pact="sync" data-id="' + id + '"><i class="sync alternate icon"></i>' +
            BC.esc(never ? BC.T("parity/firstSync", "Run the first sync") : BC.T("parity/syncNow", "Sync now")) + "</button>");
        if (!never && !v.counting) {
            acts.push('<button class="btn small ghost" data-pact="count" data-id="' + id + '" title="' + BC.esc(BC.T("parity/countAgain", "Count again")) + '"><i class="redo icon"></i>' +
                '<span class="hide-narrow">' + BC.esc(BC.T("parity/countAgain", "Count again")) + "</span></button>");
        }
    }
    var notes = "";
    if (c && c.partial) {
        notes += '<div class="muted" style="margin-top:6px"><i class="info circle icon"></i>' + BC.esc(BC.T("parity/partial", "A drive is away or could not be read, so its changes are not counted.")) + "</div>";
    }
    return '<div class="section"><div class="card banner unprot ' + level + '"><div class="big"><i class="' + icon + ' icon"></i></div><div style="flex:1;min-width:0">' +
        "<h2>" + BC.esc(head) + "</h2><p>" + BC.esc(sub) + "</p>" + notes +
        '<div class="row" style="margin-top:10px">' + acts.join("") + (meta.length ? '<span class="muted small-text">' + BC.esc(meta.join(" · ")) + "</span>" : "") + counting + "</div></div></div></div>";
};

BC.parityDriveTile = function (v, d) {
    var st = BC.parityDriveState(d);
    var c = (v.state.counts && v.state.counts.drives) || {};
    var dc = c[BC.paritySlot(d)];
    var info = [];
    if (d.role === "parity") {
        if (v.state.counts && v.state.counts.parityBytes) {
            info.push('<div><i class="shield alternate icon"></i><span>' + BC.esc(BC.T("parity/holdsParity", "Holds {size} of parity", { size: BC.bytes(v.state.counts.parityBytes) })) + "</span></div>");
        }
    } else if (dc) {
        info.push('<div><i class="file outline icon"></i><span>' + BC.esc(BC.T("parity/protects", "Protects {what}", { what: BC.filesText(dc.files, dc.bytes) })) + "</span></div>");
        var ch = (dc.added || 0) + (dc.changed || 0) + (dc.removed || 0);
        if (ch) {
            info.push('<div class="warn"><i class="exclamation circle icon"></i><span>' + BC.esc(ch === 1 ? BC.T("parity/change1", "1 change not protected") : BC.T("parity/changeN", "{n} changes not protected", { n: BC.count(ch) })) + "</span></div>");
        }
    }
    if (d.disk) {
        info.push('<div class="' + BC.diskLevel(d.disk) + '"><i class="heartbeat icon"></i><span>' + BC.esc(BC.diskText(d.disk)) + "</span></div>");
    }
    if (d.state !== "ok" && d.detail) {
        info.push('<div class="bad"><i class="times circle icon"></i><span>' + BC.esc(d.detail) + "</span></div>");
    }
    var act = d.state === "ok" ?
        '<button class="btn small ghost" data-pact="rebuild" data-id="' + BC.esc(v.id) + '" data-slot="' + BC.esc(BC.paritySlot(d)) + '"' + (v.task ? " disabled" : "") + '><i class="exchange icon"></i>' +
        BC.esc(BC.T("parity/replaceThis", "Replace")) + "</button>" :
        '<button class="btn small primary" data-pact="rebuild" data-id="' + BC.esc(v.id) + '" data-slot="' + BC.esc(BC.paritySlot(d)) + '"' + (v.task ? " disabled" : "") + '><i class="wrench icon"></i>' +
        BC.esc(BC.T("parity/rebuildThis", "Rebuild")) + "</button>";
    return '<div class="card target pdrive-tile"><div class="top">' + BC.diskIcon(d.role === "parity" ? "backup" : "local") +
        '<div style="flex:1;min-width:0"><div class="name ellipsis" title="' + BC.esc(d.name) + '">' + BC.esc(d.name) + '</div><div class="muted mono ellipsis">' +
        BC.esc((d.drive ? d.drive + ":/ · " : "") + BC.parityRole(d)) + '</div></div><span class="pill ' + (st.level === "good" ? "ok" : st.level === "warn" ? "warning" : "error") + '">' +
        BC.esc(st.text) + "</span></div>" + (d.total > 0 ? BC.spaceBar(d) : "") + (info.length ? '<div class="info">' + info.join("") + "</div>" : "") +
        '<div class="actions">' + act + "</div></div>";
};

BC.parityDetail = function (v, runs, count) {
    $("#pageTitle").text(count > 1 ? v.name : BC.T("nav/parity", "Parity"));
    var id = BC.esc(v.id);
    var acts = [];
    if (v.task) {
        acts.push('<button class="btn" data-pact="cancel" data-id="' + id + '"><i class="stop icon"></i>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>");
    } else {
        acts.push('<button class="btn primary" data-pact="sync" data-id="' + id + '"><i class="sync alternate icon"></i>' + BC.esc(BC.T("parity/syncNow", "Sync now")) + "</button>");
        acts.push('<button class="btn" data-pact="scrub" data-id="' + id + '"' + (BC.isZero(v.state.lastSuccess) ? " disabled" : "") + '><i class="check square outline icon"></i>' +
            BC.esc(BC.T("parity/check", "Check")) + "</button>");
    }
    acts.push(v.paused ?
        '<button class="btn" data-pact="resume" data-id="' + id + '"><i class="play circle outline icon"></i>' + BC.esc(BC.T("action/resume", "Resume")) + "</button>" :
        '<button class="btn" data-pact="pause" data-id="' + id + '"><i class="pause circle outline icon"></i>' + BC.esc(BC.T("action/pause", "Pause")) + "</button>");
    acts.push('<button class="btn" data-pact="edit" data-id="' + id + '"><i class="pencil alternate icon"></i>' + BC.esc(BC.T("action/edit", "Edit")) + "</button>");
    acts.push('<button class="btn ghost danger icon-only" data-pact="remove" data-id="' + id + '" title="' + BC.esc(BC.T("action/remove", "Remove")) + '"' + (v.task ? " disabled" : "") +
        '><i class="trash alternate outline icon"></i></button>');
    var c = v.state.counts;
    var lastOf = function (t) {
        return BC.isZero(t) ? "" : " · " + BC.T("fact/lastTime", "last {ago}", { ago: BC.ago(t) });
    };
    var facts = [
        [BC.T("parity/fSyncs", "Syncs"), BC.esc(BC.scheduleText(v.schedule))],
        [BC.T("parity/fNext", "Next sync"), BC.esc(v.paused ? BC.T("health/paused", "Paused") : (BC.isZero(v.next) ? "-" : BC.date(v.next) + " (" + BC.until(v.next) + ")"))],
        [BC.T("parity/fLast", "Last sync"), BC.esc(BC.isZero(v.state.lastSuccess) ? BC.T("time/never", "never") : BC.date(v.state.lastSuccess) + " (" + BC.ago(v.state.lastSuccess) + ")")],
        [BC.T("parity/fProtected", "Protected"), BC.esc(c && c.files ? BC.filesText(c.files, c.bytes) : "-")],
        [BC.T("parity/fParity", "Parity on each parity drive"), BC.esc(c && c.parityBytes ? BC.bytes(c.parityBytes) : "-")],
        // A new set starts its check clock at creation, before any check ran
        [BC.T("parity/fCheck", "Check"), BC.esc(v.scrubDays ? BC.T("parity/checkOn", "Reads everything every {n} days, a part each day", { n: v.scrubDays }) +
            (new Date(v.state.lastScrub) - new Date(v.created) > 60000 ? lastOf(v.state.lastScrub) : "") : BC.T("wiz/checksOff", "Off"))],
        [BC.T("fact/exclude", "Left out"), BC.esc((v.exclude || []).join(", ") || BC.T("fact/nothing", "Nothing")), "wide"]
    ];
    var html = '<div class="card"><div class="detail-head"><div class="kind-ico"><i class="shield alternate icon"></i></div>' +
        '<div style="min-width:0"><h2>' + BC.esc(v.name) + '</h2><div class="row">' + BC.parityPill(v) + '<span class="muted">' + BC.esc(BC.parityRoles(v)) + "</span></div></div>" +
        '<div class="actions">' + acts.join("") + "</div></div>" +
        '<div class="facts">' + facts.map(function (f) {
            return '<div class="fact' + (f[2] ? " " + f[2] : "") + '"><span>' + BC.esc(f[0]) + "</span><b>" + f[1] + "</b></div>";
        }).join("") + "</div></div>";
    if (v.task) {
        html += '<div class="section"><div class="card">' + BC.taskRow(v.task) + "</div></div>";
    }
    html += BC.parityFix(v);
    html += BC.parityChanges(v);
    html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("parity/drives", "Drives")) + '</h2></div><div class="grid">' +
        (v.drives || []).map(function (d) {
            return BC.parityDriveTile(v, d);
        }).join("") + "</div></div>";
    if (count > 1) {
        html = '<div class="crumb-back"><a href="#parity"><i class="angle left icon"></i>' + BC.esc(BC.T("parity/allSets", "All parity sets")) + "</a></div>" + html;
    } else {
        html += '<div class="section">' + BC.parityFoundNote() + '<button class="btn small ghost" data-pact="new"><i class="plus icon"></i>' +
            BC.esc(BC.T("parity/newAnother", "Another parity set")) + "</button></div>";
    }
    html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("job/history", "History")) + '</h2></div><div class="card">' + BC.runTable(runs || [], false) + "</div></div>";
    return html;
};

// paritySection is the Overview's look at the parity sets.
BC.paritySection = function (o) {
    var sets = o.parity || [];
    if (!sets.length) {
        return "";
    }
    return '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("parity/sets", "Parity sets")) + '</h2><a class="more" href="#parity">' +
        BC.esc(BC.T("parity/open", "Open Parity")) + '</a></div><div class="card">' + sets.map(function (v) {
            var un = BC.unprotected(v.state.counts);
            var last = BC.isZero(v.state.lastSuccess) ? BC.T("parity/neverSynced", "Not synced yet") : BC.T("parity/lastSync", "Last sync {ago}", { ago: BC.ago(v.state.lastSuccess) });
            return '<div class="disk-row prow" data-open-parity="' + BC.esc(v.id) + '"><div class="kind-ico"><i class="shield alternate icon"></i></div><div class="body"><div class="line"><b>' + BC.esc(v.name) +
                "</b>" + BC.parityPill(v) + '</div><div class="muted">' + BC.esc(BC.parityRoles(v) + " · " + last) + "</div>" +
                (un ? '<div class="warn-text">' + BC.esc(un) + "</div>" : "") + "</div></div>";
        }).join("") + "</div></div>";
};

/*
    The changes dialog: what the next sync protects, and deleted files to
    bring back
*/
function parityChangesDialog(id) {
    var v = BC.parity.sets[id];
    if (!v) {
        return;
    }
    BC.openLayer('<div class="dialog narrow" id="pchanges"><div class="dialog-head"><div class="kind-ico"><i class="list ul icon"></i></div><h2>' +
        BC.esc(BC.T("parity/changesTitle", "Changes since the last sync")) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div>' +
        '<div class="dialog-body"><div class="muted"><i class="circle notch loading icon"></i>' + BC.esc(BC.T("parity/listing", "Looking at the drives")) + "</div></div></div>");
    BC.get("system/backup/parity/changes", { id: id }).then(function (ch) {
        var names = {};
        (v.drives || []).forEach(function (d) {
            if (d.role === "data") {
                names[d.index] = d.name;
            }
        });
        var tab = ch.removedTotal ? "removed" : (ch.addedTotal ? "added" : "changed");
        var draw = function () {
            var list = ch[tab] || [], total = ch[tab + "Total"] || 0;
            var seg = '<div class="seg" id="pchTabs">' + [["added", "count/copied", "New"], ["changed", "count/replaced", "Changed"], ["removed", "parity/deleted", "Deleted"]].map(function (t) {
                return '<button type="button" data-tab="' + t[0] + '" class="' + (tab === t[0] ? "on" : "") + '">' + BC.esc(BC.T(t[1], t[2])) + " " + BC.esc(BC.count(ch[t[0] + "Total"] || 0)) + "</button>";
            }).join("") + "</div>";
            var rows = list.map(function (f, i) {
                var pick = tab === "removed" ? (f.lost ? '<span class="fcheck"></span>' : '<input type="checkbox" class="fcheck" data-i="' + i + '" checked>') : '<span class="fcheck"></span>';
                return '<label class="frow pch">' + pick + '<span class="fname"><span class="mono" title="' + BC.esc(f.path) + '">' + BC.esc(f.path) + "</span><small>" +
                    BC.esc((names[f.drive] || "") + " · " + BC.bytes(f.size) + (BC.isZero(f.time) ? "" : " · " + BC.date(f.time)) + (f.lost ? " · " + BC.T("parity/noCopy", "no good copy, cannot come back") : "")) +
                    "</small></span></label>";
            }).join("");
            var body = seg + '<div class="files pch-list">' + (rows || '<div class="muted" style="padding:12px">' + BC.esc(BC.T("parity/noneHere", "None")) + "</div>") + "</div>";
            if (total > list.length) {
                body += '<div class="muted" style="margin-top:6px">' + BC.esc(BC.T("parity/moreNotListed", "and {n} more not listed", { n: BC.count(total - list.length) })) + "</div>";
            }
            if (ch.partial) {
                body += '<div class="note warn spaced"><i class="info circle icon"></i><div>' + BC.esc(BC.T("parity/partial", "A drive is away or could not be read, so its changes are not counted.")) + "</div></div>";
            }
            if (tab === "removed" && list.length) {
                body += '<div class="note spaced"><i class="undo icon"></i><div>' + BC.esc(BC.T("parity/bringBackText", "Deleted files can be brought back as they were at the last sync, into the same folder on the same drive.")) + "</div></div>";
            }
            $("#pchanges .dialog-body").html(body);
            $("#pchanges .dialog-foot").remove();
            $("#pchanges").append('<div class="dialog-foot"><div class="spacer"></div><button class="btn" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button>" +
                (tab === "removed" && list.some(function (f) { return !f.lost; }) ? '<button class="btn primary" id="pchBack"><i class="undo icon"></i>' +
                    BC.esc(BC.T("parity/bringBack", "Bring back")) + "</button>" : "") + "</div>");
        };
        draw();
        $("#pchanges").on("click", "#pchTabs [data-tab]", function () {
            tab = $(this).attr("data-tab");
            draw();
        }).on("click", "#pchBack", function () {
            var files = [];
            $("#pchanges .fcheck:checked").each(function () {
                var f = ch.removed[parseInt($(this).attr("data-i"), 10)];
                files.push({ drive: f.drive, path: f.path });
            });
            if (!files.length) {
                BC.toast(BC.T("parity/pickFiles", "Pick the files to bring back"), true);
                return;
            }
            BC.closeLayer();
            pPost("fix", { id: id, files: JSON.stringify(files) }, BC.T("parity/bringingBack", "Bringing back {n} files", { n: BC.count(files.length) }));
        });
    }, function (e) {
        BC.closeLayer();
        BC.fail(e);
    });
}

/*
    The parity set wizard: drives, schedule, review. Editing shows the
    last two.
*/
BC.parityForm = function () {
    return P && $("#pwiz").length ? { s: P.schedule, read: pRead, draw: pDraw } : { s: { days: [] }, read: function () {}, draw: function () {} };
};

function pSteps() {
    return P.edit ? [["wiz/stepWhen", "When"], ["wiz/stepReview", "Review"]] : [["parity/stepDrives", "Drives"], ["wiz/stepWhen", "When"], ["wiz/stepReview", "Review"]];
}

function pStepName() {
    return P.edit ? ["when", "review"][P.step] : ["drives", "when", "review"][P.step];
}

BC.openParityWizard = function (v) {
    P = {
        edit: !!v,
        id: v ? v.id : "",
        step: 0,
        roles: {},
        drives: null,
        schedule: scheduleState("04:00", v ? v.schedule : null),
        scrubDays: v ? v.scrubDays : 30,
        exclude: v ? (v.exclude || []) : null,
        name: v ? v.name : "",
        notify: v ? v.notify || "failures" : "failures",
        limits: { deletePercent: v && v.limits.deletePercent || 20, modifyPercent: v && v.limits.modifyPercent || 30 },
        syncNow: true,
        doubts: null,
        confirmed: false,
        checking: false,
        error: ""
    };
    BC.openLayer('<div class="dialog wizard" id="pwiz"></div>');
    pDraw();
    if (!P.edit) {
        BC.get("system/backup/parity/drives").then(function (res) {
            if (!P) {
                return;
            }
            P.drives = res.drives || [];
            if (P.exclude === null) {
                P.exclude = res.exclude || [];
            }
            pDraw();
        }, function (e) {
            if (P) {
                P.drives = [];
                P.error = String(e);
                pDraw();
            }
        });
    }
};

function pDraw() {
    var el = $("#pwiz");
    var names = pSteps();
    var steps = names.map(function (s, i) {
        var cls = i < P.step ? "done" : (i === P.step ? "on" : "");
        return '<div class="step ' + cls + '" data-pstep="' + i + '" style="' + (P.edit ? "cursor:pointer" : "") + '"><span class="n">' +
            (i < P.step ? '<i class="check icon"></i>' : i + 1) + '</span><span class="label">' + BC.esc(BC.T(s[0], s[1])) + '</span><span class="line"></span></div>';
    }).join("");
    var body = { drives: pDrives, when: pWhen, review: pReview }[pStepName()]();
    var last = P.step === names.length - 1;
    el.html('<div class="dialog-head"><div class="kind-ico"><i class="shield alternate icon"></i></div><h2>' +
        BC.esc(P.edit ? BC.T("parity/editTitle", "Edit parity set") : BC.T("parity/new", "New parity set")) +
        '</h2><button class="icon-btn" data-pwiz="close"><i class="close icon"></i></button></div>' +
        '<div class="steps">' + steps + '</div><div class="dialog-body">' + body + "</div>" +
        '<div class="dialog-foot">' +
        (P.step > 0 ? '<button class="btn" data-pwiz="back"><i class="angle left icon"></i>' + BC.esc(BC.T("wiz/back", "Back")) + "</button>" : "") +
        '<div class="spacer"></div><button class="btn ghost" data-pwiz="close">' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" data-pwiz="' + (last ? "save" : "next") + '"' + (P.checking ? " disabled" : "") + ">" +
        (last ? '<i class="check icon"></i>' + BC.esc(P.edit ? BC.T("wiz/saveEdit", "Save changes") : BC.T("parity/create", "Create parity set")) :
            BC.esc(BC.T("wiz/next", "Next")) + '<i class="angle right icon"></i>') + "</button></div>");
}

function pPicked(role) {
    return Object.keys(P.roles).filter(function (id) {
        return P.roles[id] === role;
    });
}

function pDriveName(id) {
    var d = (P.drives || []).filter(function (x) {
        return x.id === id;
    })[0];
    return d ? d.name : id;
}

function pDrives() {
    var html = '<p class="lead">' + BC.esc(BC.T("parity/drivesLead", "Pick the drives whose files the set protects, and one or two drives for parity. The files stay where they are, as ordinary files.")) + "</p>";
    if (P.drives === null) {
        return html + '<div class="muted"><i class="circle notch loading icon"></i>' + BC.esc(BC.T("parity/listing", "Looking at the drives")) + "</div>";
    }
    if (P.error && !P.drives.length) {
        return html + '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(P.error) + "</div></div>";
    }
    if (!P.drives.length) {
        return html + '<div class="note warn"><i class="hdd outline icon"></i><div>' + BC.esc(BC.T("parity/noDrives", "No drive can be used. A parity set needs drives on this server's own disks; add them in System Settings > Storage Pools.")) + "</div></div>";
    }
    // Drives already in a set go last
    var list = P.drives.filter(function (d) {
        return !d.set;
    }).concat(P.drives.filter(function (d) {
        return !!d.set;
    }));
    html += '<div class="pdrives">' + list.map(function (d) {
        var role = P.roles[d.id] || "";
        var kind = d.layout === "backup" ? BC.T("drive/backup", "Backup disk") : (d.layout === "user" ? BC.T("parity/homeFolders", "Every user's home folder") : BC.T("drive/local", "Local disk"));
        var space = d.total > 0 ? BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(d.free), total: BC.bytes(d.total) }) : BC.T("drive/spaceUnknown", "Free space unknown");
        var seg = d.set ? '<span class="muted">' + BC.esc(BC.T("parity/inSet", "In “{name}”", { name: d.set })) + "</span>" :
            '<div class="seg small">' + [["", "parity/notUsed", "Not used"], ["data", "parity/roleData", "Files"], ["parity", "parity/roleParity", "Parity"]].map(function (r) {
                return '<button type="button" data-prole="' + r[0] + '" data-drive="' + BC.esc(d.id) + '" class="' + (role === r[0] ? "on" : "") + '">' + BC.esc(BC.T(r[1], r[2])) + "</button>";
            }).join("") + "</div>";
        return '<div class="pdrive' + (d.set ? " off" : "") + (role ? " on" : "") + '">' + BC.diskIcon(d.layout === "backup" ? "backup" : "local") +
            '<div class="body"><b class="ellipsis">' + BC.esc(d.name) + '</b><small class="muted ellipsis">' + BC.esc(d.id + ":/ · " + kind + " · " + space) + "</small></div>" + seg + "</div>";
    }).join("") + "</div>";
    var data = pPicked("data").length, par = pPicked("parity").length;
    if (data || par) {
        var text;
        if (!data || !par || par > 2) {
            text = BC.T("parity/needRoles", "A set needs at least one drive with files and one or two parity drives.");
        } else {
            text = par === 1 ?
                BC.T("parity/survive1", "{n} drives in all: any one of them can fail and be made again from the others.", { n: data + par }) :
                BC.T("parity/survive2", "{n} drives in all: any two of them can fail at the same time and be made again from the others.", { n: data + par });
        }
        html += '<div class="note' + (!data || !par || par > 2 ? " warn" : "") + '"><i class="shield alternate icon"></i><div>' + BC.esc(text) + "</div></div>";
    }
    html += '<div class="hint muted">' + BC.esc(BC.T("parity/sizeHint", "Each parity drive must be at least as large as the largest drive with files. A drive set aside as a Backup disk (Storage Pools) suits parity best: nobody stores files on it by mistake.")) + "</div>";
    return html;
}

function pWhen() {
    var days = [0, 7, 14, 30, 60, 90];
    if (P.scrubDays && days.indexOf(P.scrubDays) < 0) {
        days.push(P.scrubDays);
    }
    return '<p class="lead">' + BC.esc(BC.T("parity/whenLead", "Choose when the set is synced. Only what a sync has seen is protected: the more often it runs, the less is at risk.")) + "</p>" +
        scheduleForm(P.schedule, false, BC.T("parity/manualNote", "The set is synced only when you press Sync now. New and changed files stay unprotected until then.")) +
        '<div class="field"><label for="pScrub">' + BC.esc(BC.T("parity/checkLabel", "Check everything")) + '</label><select class="input" id="pScrub" style="width:auto">' + days.map(function (n) {
            return opt(String(n), n ? BC.T("wiz/everyDays", "Every {n} days", { n: n }) : BC.T("wiz/checksOff", "Off"), String(P.scrubDays));
        }).join("") + '</select><div class="hint">' + BC.esc(BC.T("parity/checkHint", "A small part of every drive is read each day, so damage on a disk is found early and repaired from the parity.")) + "</div></div>";
}

function pDoubt(w) {
    var names = w.drives || [];
    var m = {
        sameDisk: ["parity/dSameDisk", "{all} are on the same physical disk. When it fails, they are lost together and the parity cannot bring them back."],
        parityFull: ["parity/dParityFull", "{a} has less free space than the files on {b} take, so the first sync may not fit."],
        paritySmall: ["parity/dParitySmall", "{a} is smaller than {b}. Syncs fail once that drive holds more than the parity drive can."],
        layout: ["parity/dLayout", "{a} has another layout than {b} had, so the files may not show in the same folders. Change it in Storage Pools."]
    }[w.code];
    return m ? BC.T(m[0], m[1], { a: names[0] || "", b: names.slice(1).join(", "), all: names.join(", ") }) : w.message;
}

function pReview() {
    if (!P.name) {
        P.name = BC.T("parity/defaultName", "Parity set");
    }
    var data = pPicked("data"), par = pPicked("parity");
    var html = '<div class="field"><label>' + BC.esc(BC.T("wiz/name", "Name")) + '</label><input class="input" id="pName" value="' + BC.esc(P.name) + '" maxlength="80"></div>';
    var v = P.edit ? BC.parity.sets[P.id] : null;
    var dataNames = P.edit ? (v ? v.drives.filter(function (d) { return d.role === "data"; }).map(function (d) { return d.name; }) : []) : data.map(pDriveName);
    var parNames = P.edit ? (v ? v.drives.filter(function (d) { return d.role === "parity"; }).map(function (d) { return d.name; }) : []) : par.map(pDriveName);
    html += '<div class="review"><div><span>' + BC.esc(BC.T("parity/rvData", "Protects the files on")) + "</span><b>" + BC.esc(dataNames.join(", ")) + "</b></div>" +
        "<div><span>" + BC.esc(BC.T("parity/rvParity", "Parity on")) + "</span><b>" + BC.esc(parNames.join(", ")) + "</b></div>" +
        "<div><span>" + BC.esc(BC.T("parity/fSyncs", "Syncs")) + "</span><b>" + BC.esc(BC.scheduleText(scheduleOut(P.schedule))) + "</b></div>" +
        "<div><span>" + BC.esc(BC.T("parity/fCheck", "Check")) + "</span><b>" + BC.esc(P.scrubDays ? BC.T("parity/checkOn", "Reads everything every {n} days, a part each day", { n: P.scrubDays }) : BC.T("wiz/checksOff", "Off")) + "</b></div></div>";
    if (P.checking) {
        html += '<div class="muted" style="margin-bottom:14px"><i class="circle notch loading icon"></i>' + BC.esc(BC.T("parity/checkingDrives", "Checking the drives")) + "</div>";
    }
    if (P.doubts && P.doubts.length) {
        html += '<div class="note warn"><i class="exclamation triangle icon"></i><div><b>' + BC.esc(BC.T("parity/doubts", "Before you go on")) + "</b>" +
            "<ul>" + P.doubts.map(function (w) {
                return "<li>" + BC.esc(pDoubt(w)) + "</li>";
            }).join("") + '</ul><label class="check" style="margin:6px 0 0"><input type="checkbox" id="pConfirm"' + (P.confirmed ? " checked" : "") + "><span>" +
            BC.esc(BC.T("parity/understand", "I understand, use these drives anyway")) + "</span></label></div></div>";
    }
    if (!P.edit) {
        var plain = par.filter(function (id) {
            return ((P.drives || []).filter(function (d) { return d.id === id; })[0] || {}).layout !== "backup";
        }).map(pDriveName);
        if (plain.length) {
            html += '<div class="note"><i class="hdd outline icon"></i><div>' + BC.esc(BC.T("parity/layoutHint", "Tip: give {names} the Backup disk layout in Storage Pools, so it is left out of File Manager and nobody stores files on it.", { names: plain.join(", ") })) + "</div></div>";
        }
    }
    if (P.error) {
        html += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(P.error) + "</div></div>";
    }
    html += '<details class="more"><summary>' + BC.esc(BC.T("wiz/more", "More options")) + "</summary>" +
        '<div class="field"><label for="pExclude">' + BC.esc(BC.T("fact/exclude", "Left out")) + '</label><textarea class="input" id="pExclude" rows="4">' + BC.esc((P.exclude || []).join("\n")) + "</textarea>" +
        '<div class="hint">' + BC.esc(BC.T("parity/excludeHint", "One pattern a line. Left out are files ArozOS makes again by itself and system folders that change all the time. A change takes effect at the next sync.")) + "</div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("wiz/safety", "Safety checks")) + '</label><div class="hint" style="margin-bottom:8px">' +
        BC.esc(BC.T("parity/safetyHint", "A sync stops and waits for you when many protected files were deleted or changed at once, as ransomware or a mistake would do. Until a sync goes ahead, they can all be brought back.")) + "</div>" +
        '<div class="row" style="margin-bottom:8px"><span>' + BC.esc(BC.T("parity/stopDelete", "Stop when more than")) + '</span><input class="input narrow" id="pDelPct" type="number" min="1" max="100" value="' +
        BC.esc(P.limits.deletePercent) + '"><span>' + BC.esc(BC.T("parity/pctDeleted", "% of the files were deleted")) + "</span></div>" +
        '<div class="row"><span>' + BC.esc(BC.T("parity/orMore", "or more than")) + '</span><input class="input narrow" id="pModPct" type="number" min="1" max="100" value="' +
        BC.esc(P.limits.modifyPercent) + '"><span>' + BC.esc(BC.T("parity/pctChanged", "% were changed")) + "</span></div></div>" +
        '<div class="field"><label for="pNotify">' + BC.esc(BC.T("wiz/notify", "Notify me")) + '</label><select class="input" id="pNotify" style="width:auto">' +
        opt("failures", BC.T("parity/notifyFailures", "When something fails"), P.notify) +
        opt("warnings", BC.T("wiz/notifyWarnings", "When anything goes wrong"), P.notify) +
        opt("always", BC.T("parity/notifyAlways", "After every sync"), P.notify) +
        opt("never", BC.T("wiz/notifyNever", "Never"), P.notify) + "</select>" +
        '<div class="hint">' + BC.esc(BC.T("parity/notifyHint", "Every administrator is told.")) + "</div></div></details>";
    if (!P.edit) {
        html += '<label class="check"><input type="checkbox" id="pSyncNow"' + (P.syncNow ? " checked" : "") + "><span>" + BC.esc(BC.T("parity/syncNowCheck", "Run the first sync now")) +
            "<small>" + BC.esc(BC.T("parity/firstSyncHint", "Nothing is protected before it. It reads every file, so it can take hours.")) + "</small></span></label>";
    }
    return html;
}

function pRead() {
    var v = function (id) {
        return $("#" + id).length ? $("#" + id).val() : null;
    };
    switch (pStepName()) {
        case "when":
            scheduleRead(P.schedule);
            if (v("pScrub") !== null) {
                P.scrubDays = parseInt(v("pScrub"), 10) || 0;
            }
            break;
        case "review":
            P.name = $.trim(v("pName") || "");
            if (v("pExclude") !== null) {
                P.exclude = v("pExclude").split("\n").map($.trim).filter(Boolean);
                P.limits.deletePercent = parseFloat(v("pDelPct")) || 20;
                P.limits.modifyPercent = parseFloat(v("pModPct")) || 30;
                P.notify = v("pNotify");
            }
            P.syncNow = $("#pSyncNow").is(":checked");
            P.confirmed = $("#pConfirm").is(":checked");
            break;
    }
}

function pCheck() {
    switch (pStepName()) {
        case "drives":
            var data = pPicked("data").length, par = pPicked("parity").length;
            return data >= 1 && par >= 1 && par <= 2 ? "" : BC.T("parity/needRoles", "A set needs at least one drive with files and one or two parity drives.");
        case "when":
            return scheduleCheck(P.schedule);
        case "review":
            if (!P.name) {
                return BC.T("parity/needName", "Give the set a name");
            }
            if (P.doubts && P.doubts.length && !P.confirmed) {
                return BC.T("parity/needConfirm", "Read the notes above and tick the box to go on");
            }
    }
    return "";
}

// pGo moves to a step; the Review step of a new set asks the server about
// the drives first.
function pGo(step) {
    pRead();
    if (step > P.step) {
        var err = pCheck();
        if (err) {
            BC.toast(err, true);
            return;
        }
    }
    P.error = "";
    P.step = step;
    if (!P.edit && pStepName() === "review" && P.doubts === null) {
        P.checking = true;
        BC.get("system/backup/parity/check", { data: JSON.stringify(pPicked("data")), parity: JSON.stringify(pPicked("parity")) }).then(function (res) {
            if (!P) {
                return;
            }
            P.checking = false;
            P.doubts = res.confirm || [];
            pDraw();
        }, function (e) {
            if (!P) {
                return;
            }
            P.checking = false;
            P.doubts = [];
            P.error = String(e);
            pDraw();
        });
    }
    pDraw();
}

function pSave() {
    pRead();
    var err = pCheck();
    if (err || P.error) {
        BC.toast(err || P.error, true);
        return;
    }
    var set = {
        id: P.id,
        name: P.name,
        data: pPicked("data"),
        parity: pPicked("parity"),
        schedule: scheduleOut(P.schedule),
        scrubDays: P.scrubDays,
        exclude: P.exclude || [],
        limits: P.limits,
        notify: P.notify
    };
    var btn = $("[data-pwiz=save]").addClass("disabled").prop("disabled", true);
    var label = btn.html();
    btn.html('<i class="circle notch loading icon"></i>' + BC.esc(P.edit ? BC.T("parity/saving", "Saving") : BC.T("parity/creating", "Setting up the drives")));
    var req = P.edit ? BC.post("system/backup/parity/edit", { set: JSON.stringify(set) }) :
        BC.post("system/backup/parity/create", { set: JSON.stringify(set), confirm: P.confirmed ? "true" : "false", syncNow: P.syncNow ? "true" : "false" });
    req.then(function (res) {
        if (!P) {
            return;
        }
        if (res && res.confirm) {
            P.doubts = res.confirm;
            P.confirmed = false;
            pDraw();
            return;
        }
        var id = P.edit ? P.id : res.id;
        BC.closeLayer();
        P = null;
        BC.toast(BC.T("parity/saved", "Parity set saved"));
        BC.parity.foundAt = 0;
        location.hash = "#parity=" + encodeURIComponent(id);
        BC.refresh();
    }, function (e) {
        btn.removeClass("disabled").prop("disabled", false).html(label);
        if (P) {
            P.error = String(e);
            pDraw();
        }
    });
}

$(document).on("click", "#pwiz [data-pwiz]", function () {
    if ($(this).hasClass("disabled") || $(this).prop("disabled")) {
        return;
    }
    switch ($(this).attr("data-pwiz")) {
        case "close":
            BC.closeLayer();
            P = null;
            break;
        case "back":
            pGo(P.step - 1);
            break;
        case "next":
            pGo(P.step + 1);
            break;
        case "save":
            pSave();
            break;
    }
});

$(document).on("click", "#pwiz .step", function () {
    if (P && P.edit) {
        pGo(parseInt($(this).attr("data-pstep"), 10));
    }
});

$(document).on("click", "#pwiz [data-prole]", function () {
    P.roles[$(this).attr("data-drive")] = $(this).attr("data-prole");
    P.doubts = null;
    P.confirmed = false;
    pDraw();
});

/*
    The rebuild wizard: which drive, onto which drive, review
*/
var REBUILD_STEPS = [["parity/stepWhich", "Drive"], ["parity/stepOnto", "Onto"], ["wiz/stepReview", "Review"]];

function rebuildNeed(v, d) {
    var c = v.state.counts;
    if (!c) {
        return 0;
    }
    if (d.role === "parity") {
        return c.parityBytes || 0;
    }
    var dc = (c.drives || {})[BC.paritySlot(d)];
    return dc ? dc.bytes : 0;
}

function rebuildMember() {
    return R.set.drives.filter(function (d) {
        return BC.paritySlot(d) === R.slot;
    })[0];
}

BC.openRebuild = function (id, slot) {
    var v = BC.parity.sets[id];
    if (!v) {
        return;
    }
    if (!slot) {
        var bad = v.drives.filter(function (d) {
            return d.state !== "ok";
        })[0] || v.drives.filter(function (d) {
            return d.disk && d.disk.status !== "ok";
        })[0];
        slot = bad ? BC.paritySlot(bad) : "";
    }
    R = { set: v, slot: slot, step: slot ? 1 : 0, to: "", drives: null, doubts: null, confirmed: false, error: "" };
    BC.openLayer('<div class="dialog wizard" id="rwiz"></div>');
    rDraw();
    BC.get("system/backup/parity/drives").then(function (res) {
        if (R) {
            R.drives = res.drives || [];
            rDraw();
        }
    }, function (e) {
        if (R) {
            R.drives = [];
            R.error = String(e);
            rDraw();
        }
    });
};

function rDraw() {
    var steps = REBUILD_STEPS.map(function (s, i) {
        var cls = i < R.step ? "done" : (i === R.step ? "on" : "");
        return '<div class="step ' + cls + '"><span class="n">' + (i < R.step ? '<i class="check icon"></i>' : i + 1) + '</span><span class="label">' +
            BC.esc(BC.T(s[0], s[1])) + '</span><span class="line"></span></div>';
    }).join("");
    var body = [rWhich, rOnto, rReview][R.step]();
    var last = R.step === 2;
    $("#rwiz").html('<div class="dialog-head"><div class="kind-ico"><i class="wrench icon"></i></div><h2>' + BC.esc(BC.T("parity/rebuildTitle", "Rebuild a drive")) +
        '</h2><button class="icon-btn" data-rwiz="close"><i class="close icon"></i></button></div><div class="steps">' + steps + '</div><div class="dialog-body">' + body + "</div>" +
        '<div class="dialog-foot">' + (R.step > 0 ? '<button class="btn" data-rwiz="back"><i class="angle left icon"></i>' + BC.esc(BC.T("wiz/back", "Back")) + "</button>" : "") +
        '<div class="spacer"></div><button class="btn ghost" data-rwiz="close">' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" data-rwiz="' + (last ? "go" : "next") + '">' + (last ? '<i class="wrench icon"></i>' + BC.esc(BC.T("parity/startRebuild", "Start the rebuild")) :
            BC.esc(BC.T("wiz/next", "Next")) + '<i class="angle right icon"></i>') + "</button></div>");
}

function rWhich() {
    return '<p class="lead">' + BC.esc(BC.T("parity/whichLead", "Pick the drive to make again. Its files, or its parity, are computed from the other drives of the set.")) + "</p>" +
        '<div class="choices">' + R.set.drives.map(function (d) {
            var st = BC.parityDriveState(d);
            return '<div class="choice' + (R.slot === BC.paritySlot(d) ? " on" : "") + '" data-rslot="' + BC.esc(BC.paritySlot(d)) + '">' + BC.diskIcon(d.role === "parity" ? "backup" : "local").replace('class="disk"', 'class="disk ico"') +
                "<div><b>" + BC.esc(d.name) + "</b><small>" + BC.esc(BC.parityRole(d) + " · " + st.text) + "</small></div></div>";
        }).join("") + "</div>";
}

function rCandidates() {
    var d = rebuildMember();
    var need = rebuildNeed(R.set, d);
    return (R.drives || []).filter(function (x) {
        return !x.set || (x.set === R.set.name && x.id === d.drive);
    }).filter(function (x) {
        // Another working drive of this set is never a place for it
        return !R.set.drives.some(function (m) {
            return m.drive === x.id && BC.paritySlot(m) !== R.slot;
        });
    }).map(function (x) {
        var same = x.id === d.drive;
        var off = "";
        if (same && d.state === "ok") {
            off = BC.T("parity/offWorks", "Works: replace its disk first");
        } else if (!same && x.total > 0 && need > 0 && x.free < need) {
            off = BC.T("parity/offSmall", "Too small: needs {size}", { size: BC.bytes(need) });
        }
        return { drive: x, same: same, off: off };
    });
}

function rOnto() {
    var d = rebuildMember();
    var need = rebuildNeed(R.set, d);
    var html = '<p class="lead">' + BC.esc(BC.T("parity/ontoLead", "Pick where it goes: the same drive after you put in a new disk, or another empty drive. Files come back as they were at the last sync.")) + "</p>";
    if (R.drives === null) {
        return html + '<div class="muted"><i class="circle notch loading icon"></i>' + BC.esc(BC.T("parity/listing", "Looking at the drives")) + "</div>";
    }
    var list = rCandidates();
    if (!list.length) {
        html += '<div class="note warn"><i class="hdd outline icon"></i><div>' + BC.esc(BC.T("parity/noTarget", "No drive can take it. Put in a new disk and mount it in System Settings > Storage Pools, with the old drive's id or a new one.")) + "</div></div>";
    } else {
        html += '<div class="choices">' + list.map(function (c) {
            var x = c.drive;
            var tag = c.same ? '<span class="tag">' + BC.esc(BC.T("parity/sameDrive", "Same drive")) + "</span>" : "";
            var space = x.total > 0 ? BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(x.free), total: BC.bytes(x.total) }) : BC.T("drive/spaceUnknown", "Free space unknown");
            return '<div class="choice' + (c.off ? " off" : "") + (R.to === x.id ? " on" : "") + '" data-rto="' + BC.esc(x.id) + '">' + tag +
                BC.diskIcon(x.layout === "backup" ? "backup" : "local").replace('class="disk"', 'class="disk ico"') +
                "<div><b>" + BC.esc(x.name) + '</b><small class="mono">' + BC.esc(x.id + ":/") + "</small><small>" + BC.esc(c.off || space) + "</small></div></div>";
        }).join("") + "</div>";
    }
    if (need > 0) {
        html += '<div class="hint muted">' + BC.esc(BC.T("parity/needs", "It needs about {size} of free space.", { size: BC.bytes(need) })) + "</div>";
    }
    html += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(BC.T("parity/sameIdHint", "To put a new disk in place of the old one, mount it in Storage Pools under the old drive's id: ArozOS then shows the files where they were.")) + "</div></div>";
    if (R.error) {
        html += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(R.error) + "</div></div>";
    }
    return html;
}

function rReview() {
    var d = rebuildMember();
    var need = rebuildNeed(R.set, d);
    var onto = (R.drives || []).filter(function (x) {
        return x.id === R.to;
    })[0] || { name: R.to, id: R.to };
    var c = (R.set.state.counts && R.set.state.counts.drives || {})[R.slot];
    var html = '<div class="review"><div><span>' + BC.esc(BC.T("parity/rvMake", "Makes again")) + "</span><b>" + BC.esc(d.name + " · " + BC.parityRole(d)) + "</b></div>" +
        "<div><span>" + BC.esc(BC.T("parity/rvOnto", "Onto")) + "</span><b>" + BC.esc(onto.name + " (" + onto.id + ":/)") + "</b></div>" +
        "<div><span>" + BC.esc(BC.T("parity/rvBrings", "Brings back")) + "</span><b>" + BC.esc(d.role === "data" && c ? BC.filesText(c.files, c.bytes) : (need ? BC.T("parity/holdsParity", "Holds {size} of parity", { size: BC.bytes(need) }) : "-")) +
        "</b></div><div><span>" + BC.esc(BC.T("parity/fLast", "Last sync")) + "</span><b>" + BC.esc(BC.isZero(R.set.state.lastSuccess) ? BC.T("time/never", "never") : BC.date(R.set.state.lastSuccess)) + "</b></div></div>";
    html += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(BC.T("parity/rebuildNote", "Files changed after the last sync come back as they were then. Leave the set's drives alone while it runs; it can be stopped and run again, and goes on where it stopped.")) + "</div></div>";
    if (R.doubts && R.doubts.length) {
        html += '<div class="note warn"><i class="exclamation triangle icon"></i><div><b>' + BC.esc(BC.T("parity/doubts", "Before you go on")) + "</b><ul>" + R.doubts.map(function (w) {
            return "<li>" + BC.esc(pDoubt(w)) + "</li>";
        }).join("") + '</ul><label class="check" style="margin:6px 0 0"><input type="checkbox" id="rConfirm"' + (R.confirmed ? " checked" : "") + "><span>" +
            BC.esc(BC.T("parity/understand", "I understand, use these drives anyway")) + "</span></label></div></div>";
    }
    if (R.error) {
        html += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(R.error) + "</div></div>";
    }
    return html;
}

function rGo() {
    R.confirmed = $("#rConfirm").is(":checked");
    if (R.doubts && R.doubts.length && !R.confirmed) {
        BC.toast(BC.T("parity/needConfirm", "Read the notes above and tick the box to go on"), true);
        return;
    }
    var d = rebuildMember();
    $("[data-rwiz=go]").addClass("disabled");
    BC.post("system/backup/parity/rebuild", { id: R.set.id, role: d.role, index: d.index, to: R.to, confirm: R.confirmed ? "true" : "false" }).then(function (res) {
        if (res && res.confirm) {
            R.doubts = res.confirm;
            R.confirmed = false;
            rDraw();
            return;
        }
        var id = R.set.id;
        BC.closeLayer();
        R = null;
        BC.toast(BC.T("parity/rebuilding", "The rebuild has started"));
        location.hash = "#parity=" + encodeURIComponent(id);
        BC.refresh();
    }, function (e) {
        R.error = String(e);
        rDraw();
    });
}

$(document).on("click", "#rwiz [data-rwiz]", function () {
    if ($(this).hasClass("disabled")) {
        return;
    }
    switch ($(this).attr("data-rwiz")) {
        case "close":
            BC.closeLayer();
            R = null;
            break;
        case "back":
            R.step--;
            R.error = "";
            rDraw();
            break;
        case "next":
            if (R.step === 0 && !R.slot) {
                BC.toast(BC.T("parity/pickDrive", "Pick a drive"), true);
                return;
            }
            if (R.step === 1) {
                var ok = rCandidates().some(function (c) {
                    return c.drive.id === R.to && !c.off;
                });
                if (!ok) {
                    BC.toast(BC.T("parity/pickTarget", "Pick where the drive goes"), true);
                    return;
                }
            }
            R.step++;
            R.error = "";
            rDraw();
            break;
        case "go":
            rGo();
            break;
    }
});

$(document).on("click", "#rwiz [data-rslot]", function () {
    R.slot = $(this).attr("data-rslot");
    R.to = "";
    R.doubts = null;
    rDraw();
});

$(document).on("click", "#rwiz [data-rto]", function () {
    if ($(this).hasClass("off")) {
        return;
    }
    R.to = $(this).attr("data-rto");
    R.doubts = null;
    R.confirmed = false;
    rDraw();
});

/*
    Buttons of the page
*/
$(document).on("click", "[data-pact]", function (e) {
    e.stopPropagation();
    var btn = $(this);
    if (btn.prop("disabled") || btn.hasClass("disabled")) {
        return;
    }
    var id = btn.attr("data-id");
    switch (btn.attr("data-pact")) {
        case "new":
            BC.openParityWizard();
            break;
        case "edit":
            if (BC.parity.sets[id]) {
                BC.openParityWizard(BC.parity.sets[id]);
            }
            break;
        case "sync":
            pPost("sync", { id: id }, BC.T("parity/syncStarted", "The sync has started"));
            break;
        case "syncAnyway":
            ssConfirm({
                title: BC.T("parity/syncAnywayTitle", "Sync anyway?"),
                text: BC.T("parity/syncAnywayText", "Only do this if the files were deleted or changed on purpose. After the sync, deleted files can no longer be brought back, and changed files are protected as they are now."),
                confirmLabel: BC.T("parity/syncAnyway", "Sync anyway"),
                danger: true
            }, function () {
                pPost("sync", { id: id, acceptChanges: "true" }, BC.T("parity/syncStarted", "The sync has started"));
            });
            break;
        case "acceptDamage":
            ssConfirm({
                title: BC.T("parity/acceptTitle", "Accept the damaged files?"),
                text: BC.T("parity/acceptText", "The sync protects them as they are now, damage included, so the parity can no longer bring back the good version. Copy them back from a backup first if you have one."),
                confirmLabel: BC.T("parity/acceptDamage", "Accept them as they are"),
                danger: true
            }, function () {
                pPost("sync", { id: id, acceptDamage: "true" }, BC.T("parity/syncStarted", "The sync has started"));
            });
            break;
        case "scrub":
            ssConfirm({
                title: BC.T("parity/checkTitle", "Check the whole set?"),
                text: BC.T("parity/checkText", "Every protected file and all parity is read and compared. Damage is repaired from the parity; deleted files stay deleted. This reads all the drives, so it can take hours."),
                confirmLabel: BC.T("parity/check", "Check")
            }, function () {
                pPost("scrub", { id: id }, BC.T("toast/checking", "The check has started"));
            });
            break;
        case "fix":
            ssConfirm({
                title: BC.T("parity/repairTitle", "Repair the set?"),
                text: BC.T("parity/repairText", "Everything is read, and damaged files and parity are repaired as far as possible. Deleted files stay deleted, and files changed since the last sync are left alone."),
                confirmLabel: BC.T("action/repair", "Repair")
            }, function () {
                pPost("fix", { id: id }, BC.T("toast/repairing", "The repair has started"));
            });
            break;
        case "pause":
        case "resume":
        case "cancel":
            pPost(btn.attr("data-pact"), { id: id });
            break;
        case "count":
            pPost("count", { id: id });
            break;
        case "changes":
            parityChangesDialog(id);
            break;
        case "rebuild":
            BC.openRebuild(id, btn.attr("data-slot"));
            break;
        case "import":
            BC.post("system/backup/parity/import", { id: id }).then(function (v) {
                BC.toast(BC.T("parity/imported", "Parity set imported"));
                BC.parity.foundAt = 0;
                location.hash = "#parity=" + encodeURIComponent(v.id);
                BC.refresh();
            }, BC.fail);
            break;
        case "remove":
            ssConfirm({
                title: BC.T("parity/removeTitle", "Remove this parity set?"),
                text: BC.T("parity/removeText", "Its drives are no longer protected. The files on them are not touched."),
                confirmLabel: BC.T("action/remove", "Remove"),
                danger: true,
                choices: [
                    { value: "keep", label: BC.T("parity/removeKeep", "Keep the parity on the drives"), note: BC.T("parity/removeKeepNote", "The set can be imported again later, as it was at its last sync."), checked: true },
                    { value: "wipe", label: BC.T("parity/removeWipe", "Delete the parity from the drives"), note: BC.T("parity/removeWipeNote", "Frees the space on the parity drives.") }
                ]
            }, function (choice) {
                BC.post("system/backup/parity/remove", { id: id, wipe: choice === "wipe" ? "true" : "false" }).then(function () {
                    BC.toast(choice === "wipe" ? BC.T("parity/removing", "The parity is being deleted") : BC.T("parity/removed", "Parity set removed"));
                    BC.parity.foundAt = 0;
                    location.hash = "#parity";
                    BC.refresh();
                }, BC.fail);
            });
            break;
    }
});

$(document).on("click", "[data-open-parity]", function () {
    location.hash = "#parity=" + encodeURIComponent($(this).attr("data-open-parity"));
});

$(document).on("keydown", function (e) {
    if (e.key === "Escape") {
        P = null;
        R = null;
    }
});
