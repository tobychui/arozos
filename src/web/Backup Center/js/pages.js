/*
    Backup Center - pages

    Each page draws itself into #page and resolves with whether something
    runs, which decides how soon app.js asks again.
*/

BC.pages = {};

function allParam() {
    return BC.state.all ? { all: "true" } : {};
}

/*
    Pieces shared by several pages
*/
BC.jobCard = function (job) {
    var sub = [BC.kindName(job.kind), BC.scheduleText(job.schedule)];
    if (BC.state.all) {
        sub.unshift(job.owner);
    }
    var nc = (job.copies || []).length;
    if (nc) {
        sub.push(nc === 1 ? BC.T("job/copies1", "1 copy") : BC.T("job/copies", "{n} copies", { n: nc }));
    }
    var last = BC.isZero(job.state.lastSuccess) ? BC.T("job/neverBackedUp", "Not backed up yet") :
        BC.T("job/last", "Last backup {ago}", { ago: BC.ago(job.state.lastSuccess) });
    var next = "";
    if (!job.paused && !BC.isZero(job.next)) {
        next = BC.T("job/next", "next {when}", { when: BC.until(job.next) });
    }
    var progress = "";
    if (job.task && job.task.state === "running") {
        progress = '<div>' + BC.bar(job.task.percent) + '<div class="sub" style="margin-top:6px">' +
            BC.esc(BC.phaseText(job.task.phase) || BC.T("task/starting", "Starting")) +
            (job.task.percent >= 0 ? " · " + Math.floor(job.task.percent) + "%" : "") + "</div></div>";
    }
    var action = job.task ?
        '<button class="btn small" data-act="cancel" data-id="' + BC.esc(job.id) + '"><i class="stop icon"></i>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" :
        '<button class="btn small" data-act="run" data-id="' + BC.esc(job.id) + '"><i class="play icon"></i>' + BC.esc(BC.T("action/runNow", "Run now")) + "</button>";
    return '<div class="card job-card" data-open-job="' + BC.esc(job.id) + '">' +
        '<div class="top">' + BC.kindIcon(job.kind) +
        '<div style="flex:1;min-width:0"><div class="name" title="' + BC.esc(job.name) + '">' + BC.esc(job.name) + '</div><div class="sub">' + BC.esc(sub.join(" · ")) + "</div></div></div>" +
        BC.route(job.source, job.target) + '<div class="status">' + BC.jobPill(job) + "</div>" + progress +
        '<div class="foot"><span>' + BC.esc(last) + (next ? " · " + BC.esc(next) : "") + "</span>" + action + "</div></div>";
};

BC.route = function (from, to) {
    var server = BC.splitRemote(to) ? '<i class="server icon"></i>' : "";
    return '<div class="route"><span class="p" title="' + BC.esc(from) + '">' + BC.esc(from) + '</span><i class="long arrow alternate right icon"></i>' +
        '<span class="p" title="' + BC.esc(BC.placeName(to)) + '">' + server + BC.esc(BC.placeName(to)) + "</span></div>";
};

BC.findingText = function (f) {
    var map = {
        massDelete: ["guard/massDelete", "{n} files would be removed from the backup"],
        massModify: ["guard/massModify", "{n} files would be replaced in the backup"],
        scrambled: ["guard/scrambled", "{n} files now look scrambled, as files encrypted by ransomware do"],
        bitRot: ["guard/bitRot", "{n} files changed while their date and size stayed the same, which disk damage can cause"]
    };
    var m = map[f.rule];
    return m ? BC.T(m[0], m[1], { n: BC.count(f.count) }) : f.message;
};

BC.decisionCard = function (p) {
    var findings = (p.report.findings || []).map(function (f) {
        return "<li>" + BC.esc(BC.findingText(f)) + "</li>";
    }).join("");
    var samples = [], total = 0;
    (p.report.findings || []).forEach(function (f) {
        total += f.count || 0;
        (f.samples || []).forEach(function (s) {
            if (samples.length < 5) {
                samples.push(s);
            }
        });
    });
    var sampleText = samples.map(BC.esc).join(", ");
    if (total > samples.length) {
        sampleText += BC.esc(BC.T("decide/more", " and {n} more", { n: BC.count(total - samples.length) }));
    }
    var st = p.report.stats || {};
    var then = p.unattended === "apply" ? BC.T("decide/thenApply", "the backup goes ahead") : BC.T("decide/thenCancel", "the backup is stopped");
    return '<div class="card decision" data-pending="' + BC.esc(p.jobId) + '">' +
        '<i class="exclamation triangle icon big"></i><div style="flex:1;min-width:0">' +
        "<h3>" + BC.esc(BC.T("decide/title", "“{name}” is waiting for you", { name: p.jobName })) + "</h3>" +
        "<p>" + BC.esc(p.copy ? BC.T("decide/leadCopy", "The safety checks paused the copy in {to} before it changed anything:", { to: BC.placeName(p.target) }) :
            BC.T("decide/lead", "The safety checks paused this backup before it changed anything:")) + "</p>" +
        "<ul>" + findings + "</ul>" +
        (samples.length ? '<div class="samples"><span class="mono">' + sampleText + "</span></div>" : "") +
        '<p class="muted">' + BC.esc(BC.T("decide/stats", "{files} files compared: {added} new, {modified} changed, {deleted} removed.", {
            files: BC.count(st.files), added: BC.count(st.added), modified: BC.count(st.modified), deleted: BC.count(st.deleted)
        })) + " " + BC.esc(BC.T("decide/deadline", "Without an answer by {when}, {then}.", { when: BC.date(p.deadline), then: then })) + "</p>" +
        '<div class="actions">' +
        '<button class="btn primary" data-decide="cancel" data-id="' + BC.esc(p.jobId) + '"><i class="stop icon"></i>' + BC.esc(BC.T("decide/cancel", "Stop this backup")) + "</button>" +
        '<button class="btn" data-decide="skip" data-id="' + BC.esc(p.jobId) + '">' + BC.esc(BC.T("decide/skip", "Back up the rest, leave these out")) + "</button>" +
        '<button class="btn danger" data-decide="apply" data-id="' + BC.esc(p.jobId) + '">' + BC.esc(BC.T("decide/apply", "These changes are expected, go ahead")) + "</button>" +
        '<button class="btn ghost" data-review="' + BC.esc(p.jobId) + '"><i class="list ul icon"></i>' + BC.esc(BC.T("decide/review", "See everything")) + "</button>" +
        "</div></div></div>";
};

// reviewDecision shows all a safety check found before the user decides:
// every rule with its example files, which open in File Manager.
BC.reviewDecision = function (p) {
    var st = p.report.stats || {};
    var src = String(p.source || "").replace(/\/+$/, "");
    var link = function (rel) {
        var full = src + "/" + rel;
        var dir = full.substring(0, full.lastIndexOf("/"));
        return '<div><span class="mono">' + BC.esc(rel) + '</span><button class="icon-btn small" data-act="open" data-path="' + BC.esc(dir) + '" title="' +
            BC.esc(BC.T("decide/openFolder", "Open its folder")) + '"><i class="folder open outline icon"></i></button></div>';
    };
    var body = '<div class="counts">' + [[st.files, BC.T("decide/statFiles", "Files compared")], [st.added, BC.T("count/copied", "New")],
        [st.modified, BC.T("count/replaced", "Changed")], [st.deleted, BC.T("count/removed", "Removed")], [st.renamed, BC.T("count/moved", "Moved")],
        [st.scrambled, BC.T("decide/statScrambled", "Look scrambled")]].map(function (c) {
            return "<div><b>" + BC.esc(BC.count(c[0])) + "</b><span>" + BC.esc(c[1]) + "</span></div>";
        }).join("") + "</div>";
    (p.report.findings || []).forEach(function (f) {
        var rows = (f.samples || []).map(link);
        var more = (f.count || 0) - rows.length;
        body += '<div class="field"><div class="label">' + BC.esc(BC.findingText(f)) + '</div><div class="errlist review-list">' + rows.join("") +
            (more > 0 ? '<div class="muted">' + BC.esc(BC.T("run/lostMore", "and {n} more", { n: BC.count(more) })) + "</div>" : "") + "</div></div>";
    });
    var then = p.unattended === "apply" ? BC.T("decide/thenApply", "the backup goes ahead") : BC.T("decide/thenCancel", "the backup is stopped");
    body += '<div class="note"><i class="clock outline icon"></i><div>' + BC.esc(BC.T("decide/deadline", "Without an answer by {when}, {then}.", { when: BC.date(p.deadline), then: then })) +
        " " + BC.esc(BC.T("decide/reviewHint", "Open a few of these files. If they no longer open, or you did not change them, stop the backup and check this computer for ransomware.")) + "</div></div>";
    BC.openLayer('<div class="dialog narrow"><div class="dialog-head"><div class="kind-ico warn"><i class="exclamation triangle icon"></i></div><h2>' +
        BC.esc(BC.T("decide/title", "“{name}” is waiting for you", { name: p.jobName })) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div>' +
        '<div class="dialog-body">' + body + '</div><div class="dialog-foot wrap">' +
        '<button class="btn danger" data-decide="apply" data-id="' + BC.esc(p.jobId) + '">' + BC.esc(BC.T("decide/applyShort", "Go ahead")) + "</button>" +
        '<div class="spacer"></div>' +
        '<button class="btn" data-decide="skip" data-id="' + BC.esc(p.jobId) + '">' + BC.esc(BC.T("decide/skipShort", "Leave these out")) + "</button>" +
        '<button class="btn primary" data-decide="cancel" data-id="' + BC.esc(p.jobId) + '"><i class="stop icon"></i>' + BC.esc(BC.T("decide/cancel", "Stop this backup")) + "</button></div></div>");
};

// forecastText says when a backup drive fills up.
BC.forecastText = function (sp) {
    if (!sp || !sp.total) {
        return "";
    }
    if (sp.fullIn > 0) {
        if (sp.fullIn < 1.5) {
            return BC.T("space/fullDay", "Full within a day at this pace");
        }
        if (sp.fullIn < 60) {
            return BC.T("space/fullDays", "Full in about {n} days at this pace", { n: Math.round(sp.fullIn) });
        }
        if (sp.fullIn < 730) {
            return BC.T("space/fullMonths", "Full in about {n} months at this pace", { n: Math.round(sp.fullIn / 30) });
        }
        return BC.T("space/fullYears", "Years of space left at this pace");
    }
    if (sp.days < 3) {
        return BC.T("space/early", "Too early to tell when it fills up");
    }
    return BC.T("space/steady", "Not filling up");
};

// forecastLevel colours a forecast: ok, warning or error.
BC.forecastLevel = function (sp) {
    if (!sp || !sp.total) {
        return "";
    }
    if (sp.free < sp.total * 0.03 || (sp.fullIn > 0 && sp.fullIn <= 3)) {
        return "bad";
    }
    return sp.fullIn > 0 && sp.fullIn <= 14 ? "warn" : "";
};

// diskText says what SMART reports about a disk.
BC.diskText = function (d) {
    if (!d) {
        return "";
    }
    var name = d.disk || "";
    if (d.status === "failing") {
        return BC.T("disk/failing", "{disk} says it is failing", { disk: name }) + (d.detail ? ": " + d.detail : "");
    }
    if (d.status === "warning") {
        return BC.T("disk/warning", "{disk} shows signs of wear", { disk: name }) + (d.detail ? ": " + d.detail : "");
    }
    return BC.T("disk/ok", "{disk} reports no problems", { disk: name });
};

BC.diskLevel = function (d) {
    return !d ? "" : d.status === "failing" ? "bad" : d.status === "warning" ? "warn" : "good";
};

// diskSection is the Overview's look at the disks: free space and where it
// is heading, what SMART says, and drives that nothing backs up.
BC.diskSection = function (o) {
    var drives = {}, order = [], alerts = [];
    (o.jobs || []).forEach(function (j) {
        var d = j.disks || {};
        if (d.source && d.source.status !== "ok") {
            alerts.push('<div class="' + BC.diskLevel(d.source) + '"><i class="hdd outline icon"></i><span>' +
                BC.esc(BC.T("disk/sourceOf", "Files of “{name}”: {what}", { name: j.name, what: BC.diskText(d.source) })) + "</span></div>");
        }
        if (BC.splitRemote(j.target)) {
            return;
        }
        var id = BC.driveName(j.target);
        var key = (id === "user" ? j.owner + "/" : "") + id;
        if (!drives[key]) {
            drives[key] = { id: id, jobs: [] };
            order.push(key);
        }
        var e = drives[key];
        e.jobs.push(j.name);
        e.space = e.space || j.space;
        e.disk = e.disk || d.target;
    });
    var rows = order.map(function (k) {
        var e = drives[k];
        if (!e.space && !e.disk) {
            return "";
        }
        var info = [];
        if (e.space) {
            info.push('<div class="' + BC.forecastLevel(e.space) + '"><i class="chart line icon"></i><span>' + BC.esc(BC.forecastText(e.space)) + "</span></div>");
        }
        if (e.disk) {
            info.push('<div class="' + BC.diskLevel(e.disk) + '"><i class="heartbeat icon"></i><span>' + BC.esc(BC.diskText(e.disk)) + "</span></div>");
        }
        return '<div class="disk-row">' + BC.diskIcon("backup") + '<div class="body"><div class="line"><b class="mono">' + BC.esc(e.id + ":/") + '</b><span class="muted ellipsis">' +
            BC.esc(BC.T("disk/holds", "Holds {names}", { names: e.jobs.map(function (n) { return BC.T("disk/quoted", "“{name}”", { name: n }); }).join(BC.T("keep/sep", ", ")) })) + "</span></div>" +
            (e.space ? BC.spaceBar(e.space) : "") + '<div class="info">' + info.join("") + "</div></div></div>";
    }).join("");
    var unprotected = (o.unprotected || []);
    var html = "";
    if (rows || alerts.length) {
        html += '<div class="card">' + rows + (alerts.length ? '<div class="disk-row"><div class="body"><div class="info">' + alerts.join("") + "</div></div></div>" : "") + "</div>";
    }
    if (unprotected.length) {
        html += '<div class="note warn' + (html ? " spaced" : "") + '"><i class="shield alternate icon"></i><div><b>' +
            BC.esc(BC.T("disk/unprotected", "Not backed up: {names}", { names: unprotected.map(function (d) { return d.name || d.id; }).join(", ") })) + "</b><br>" +
            BC.esc(BC.T("disk/unprotectedText", "No backup reads from or writes to these drives, so their files have no second copy.")) +
            '<div class="row" style="margin-top:8px">' + unprotected.slice(0, 4).map(function (d) {
                return '<button class="btn small" data-act="newFrom" data-path="' + BC.esc(d.id + ":/") + '"><i class="plus icon"></i>' +
                    BC.esc(BC.T("disk/backUp", "Back up {name}", { name: d.name || d.id })) + "</button>";
            }).join("") + "</div></div></div>";
    }
    if (!html) {
        return "";
    }
    return '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("overview/disks", "Disks")) + '</h2><a class="more" href="#targets">' +
        BC.esc(BC.T("overview/allTargets", "All locations")) + "</a></div>" + html + "</div>";
};

BC.taskRow = function (t) {
    var whatKey = {
        verify: ["task/checkingName", "Checking {name}"],
        restore: ["task/restoringName", "Restoring from {name}"],
        repair: ["task/repairingName", "Repairing {name}"],
        scrub: ["task/scrubbingName", "Health check of {name}"],
        drill: ["task/drillingName", "Testing a restore of {name}"],
        copy: ["task/copyingName", "Copying {name}"]
    }[t.kind] || ["task/backingUp", "Backing up {name}"];
    var what = t.parity ? BC.parityTaskWhat(t) : BC.T(whatKey[0], whatKey[1], { name: t.jobName });
    var detail;
    if (t.state === "queued") {
        detail = t.parity ? BC.T("task/queuedParity", "Waiting for another task to finish") : BC.T("task/queuedLong", "Waiting for another backup to finish");
    } else if (t.state === "waiting") {
        detail = BC.T("task/waitingLong", "Waiting for your decision");
    } else {
        detail = BC.phaseText(t.phase);
        if (t.filesTotal > 0) {
            detail += " · " + BC.T("task/files", "{done} of {total} files", { done: BC.count(t.filesDone), total: BC.count(t.filesTotal) });
        }
        if (t.bytesTotal > 0) {
            detail += " · " + BC.bytes(t.bytesDone) + " / " + BC.bytes(t.bytesTotal);
        }
    }
    var pct = t.state === "running" && t.percent >= 0 ? Math.floor(t.percent) + "%" : "";
    return '<div class="task">' + BC.taskIcon(t.kind) +
        '<div class="body"><div class="line"><span class="what">' + BC.esc(what) + '</span><span class="where">' + BC.esc(detail) + '</span><span class="pct">' + pct + "</span></div>" +
        (t.state === "running" ? BC.bar(t.percent) : "") +
        (t.path && t.state === "running" ? '<div class="muted mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + BC.esc(t.path) + "</div>" : "") +
        "</div>" +
        '<button class="icon-btn" title="' + BC.esc(BC.T("action/cancel", "Cancel")) + '" ' + (t.parity ? "data-pact" : "data-act") + '="cancel" data-id="' + BC.esc(t.jobId) + '"><i class="close icon"></i></button></div>';
};

// runChanges sums up what a run did, in one short line.
BC.runChanges = function (r) {
    if (r.kind === "parity") {
        return BC.parityRunChanges(r);
    }
    if (r.task === "verify" && r.check) {
        var ch = r.check;
        var problems = (ch.damagedSnapshots || []).length + (ch.missingPacks || []).length + (ch.damagedPacks || []).length +
            (ch.damagedObjects || []).length + (ch.errors || []).length + (ch.missingBlobs ? 1 : 0);
        return problems ? (problems === 1 ? BC.T("run/problem1", "1 problem") : BC.T("run/problems", "{n} problems", { n: BC.count(problems) })) :
            BC.T("run/packsRead", "{n} parts read", { n: BC.count(ch.packsRead) });
    }
    if (r.task === "restore") {
        return BC.T("run/restored", "{n} restored", { n: BC.count((r.counts || {}).copied) });
    }
    if (r.replica) {
        var rp = r.replica;
        var did2 = [];
        if (rp.copied) {
            did2.push(BC.T("run/copied", "{n} copied", { n: BC.count(rp.copied) }));
        }
        if (rp.removed) {
            did2.push(BC.T("run/removed", "{n} removed", { n: BC.count(rp.removed) }));
        }
        if ((rp.damaged || []).length) {
            did2.push(BC.T("run/lost", "{n} not repaired", { n: BC.count(rp.damaged.length) }));
        }
        return did2.length ? did2.join(", ") : BC.T("run/noChanges", "No changes");
    }
    if (r.task === "drill") {
        var dr = r.drill;
        if (!dr) {
            return "";
        }
        var wrong = (dr.differs || 0) + (dr.failed || 0);
        return wrong ? BC.T("run/drillWrong", "{n} of {total} files differ", { n: BC.count(wrong), total: BC.count(dr.files) }) :
            BC.T("run/drillOK", "{n} files restored and compared", { n: BC.count(dr.files) });
    }
    if (r.task === "repair" || r.task === "scrub") {
        var fx = r.fix;
        if (!fx) {
            return "";
        }
        var did = [];
        if (fx.repaired || fx.restored) {
            did.push(BC.T("run/repaired", "{n} repaired", { n: BC.count((fx.repaired || 0) + (fx.restored || 0)) }));
        }
        if (fx.lost) {
            did.push(BC.T("run/lost", "{n} not repaired", { n: BC.count(fx.lost) }));
        }
        return did.length ? did.join(", ") : BC.T("run/noDamage", "No damage found");
    }
    if (r.task === "verify") {
        var v = r.verify || {};
        var bad = (v.damaged || 0) + (v.changed || 0) + (v.missing || 0);
        if (bad === 1) {
            return BC.T("run/problem1", "1 problem");
        }
        return bad ? BC.T("run/problems", "{n} problems", { n: BC.count(bad) }) : BC.T("run/checked", "{n} files checked", { n: BC.count(v.files) });
    }
    var c = r.counts || {};
    var parts = [];
    var copied = (c.copied || 0) + (c.replaced || 0) + (c.repaired || 0);
    if (copied) {
        parts.push(BC.T("run/copied", "{n} copied", { n: BC.count(copied) }));
    }
    if (c.removed) {
        parts.push(BC.T("run/removed", "{n} removed", { n: BC.count(c.removed) }));
    }
    if (c.permissions) {
        parts.push(BC.T("run/permissions", "{n} permissions updated", { n: BC.count(c.permissions) }));
    }
    if (c.failed) {
        parts.push(BC.T("run/failed", "{n} failed", { n: BC.count(c.failed) }));
    }
    if (r.forgotten) {
        parts.push(r.forgotten === 1 ? BC.T("run/forgot1", "1 old snapshot removed") : BC.T("run/forgot", "{n} old snapshots removed", { n: BC.count(r.forgotten) }));
    }
    return parts.length ? parts.join(", ") : BC.T("run/noChanges", "No changes");
};

BC.runTable = function (runs, showJob) {
    if (!runs || runs.length === 0) {
        return '<div class="empty"><div class="big"><i class="list alternate outline icon"></i></div><h3>' +
            BC.esc(BC.T("activity/emptyTitle", "Nothing here yet")) + "</h3><p>" +
            BC.esc(BC.T("activity/emptyText", "Every backup and check shows up here when it finishes.")) + "</p></div>";
    }
    var rows = runs.map(function (r) {
        var what = BC.esc(BC.taskName(r.task));
        var by = { schedule: ["run/scheduled", "scheduled"], disk: ["run/diskTriggered", "disk warning"], live: ["run/liveTriggered", "live"] }[r.trigger];
        if (by) {
            what += '<small class="muted"> · ' + BC.esc(BC.T(by[0], by[1])) + "</small>";
        }
        if (r.merged > 1) {
            what += '<small class="muted"> · ' + BC.esc(BC.T("run/merged", "{n} runs", { n: r.merged })) + "</small>";
        }
        var job = showJob ? '<td class="c-job"><div class="cell-job">' + BC.taskIcon(r.task) + "<div><b>" + BC.esc(r.jobName) + "</b>" +
            (BC.state.all && r.owner ? "<small>" + BC.esc(r.owner) + "</small>" : "") + "</div></div></td>" : "";
        return '<tr data-run="' + BC.esc(r.key) + '" data-job="' + BC.esc(r.jobId) + '">' +
            '<td class="nowrap c-when">' + BC.esc(BC.date(r.started)) + "</td>" + job +
            '<td class="c-what">' + what + '</td><td class="c-result">' + BC.statusPill(r.status) + "</td>" +
            '<td class="hide-narrow">' + BC.esc(BC.runChanges(r)) + "</td>" +
            '<td class="num hide-narrow">' + (r.kind !== "parity" && (r.task === "backup" || r.task === "restore" || r.task === "copy" || !r.task) ?
                BC.esc(BC.bytes(r.replica ? r.replica.written : (r.counts || {}).bytesCopied)) : "-") + "</td>" +
            '<td class="num hide-narrow">' + BC.esc(BC.duration(r.started, r.finished)) + "</td></tr>";
    }).join("");
    return '<table class="table runs' + (showJob ? "" : " nojob") + '"><thead><tr><th>' + BC.esc(BC.T("col/when", "When")) + "</th>" +
        (showJob ? "<th>" + BC.esc(BC.T("col/backup", "Backup")) + "</th>" : "") +
        "<th>" + BC.esc(BC.T("col/what", "What")) + "</th><th>" + BC.esc(BC.T("col/result", "Result")) + "</th>" +
        '<th class="hide-narrow">' + BC.esc(BC.T("col/changes", "Changes")) + '</th><th class="num hide-narrow">' + BC.esc(BC.T("col/copied", "Copied")) + "</th>" +
        '<th class="num hide-narrow">' + BC.esc(BC.T("col/duration", "Took")) + "</th></tr></thead><tbody>" + rows + "</tbody></table>";
};

BC.emptyJobs = function () {
    return '<div class="card empty"><div class="big"><i class="shield alternate icon"></i></div><h3>' +
        BC.esc(BC.T("empty/title", "Keep a second copy of your files")) + "</h3><p>" +
        BC.esc(BC.T("empty/text", "Pick a folder and a disk to back it up to. Backup Center copies it there on the schedule you choose, checks before it removes anything, and can verify the copy later.")) +
        '</p><button class="btn primary" data-act="new"><i class="plus icon"></i>' + BC.esc(BC.T("action/new", "New backup")) + "</button></div>";
};

/*
    Overview
*/
BC.pages.overview = function (el) {
    // The first look counts the unprotected changes of parity sets again
    var params = allParam();
    if (!BC.state.counted) {
        BC.state.counted = true;
        params.count = "true";
    }
    return BC.get("system/backup/overview", params).then(function (o) {
        BC.whoami(o);
        var jobs = o.jobs || [];
        var sets = o.parity || [];
        $("#navJobsCount").text(jobs.length || "");
        var setsBusy = sets.some(function (v) {
            return !!v.task || v.counting;
        });
        if (jobs.length === 0) {
            el.html(BC.emptyJobs() + BC.paritySection(o));
            return setsBusy;
        }
        var rank = { error: 4, warning: 3, never: 2, ok: 1, paused: 0 };
        var worst = "paused", bad = 0, lastOK = null, running = [], waiting = 0;
        jobs.forEach(function (j) {
            var lv = (j.health && j.health.level) || "never";
            if (rank[lv] > rank[worst]) {
                worst = lv;
            }
            if (lv === "error" || lv === "warning") {
                bad++;
            }
            if (!BC.isZero(j.state.lastSuccess) && (!lastOK || new Date(j.state.lastSuccess) > new Date(lastOK))) {
                lastOK = j.state.lastSuccess;
            }
            // A run waiting for a decision shows as its decision card instead
            if (j.task && j.task.state !== "waiting") {
                running.push(j.task);
            } else if (j.task) {
                waiting++;
            }
        });
        sets.forEach(function (v) {
            if (v.task) {
                running.push(v.task);
            }
        });
        // A decision to make outranks "up to date", not a real problem
        if (waiting && rank[worst] < rank.warning) {
            worst = "waiting";
        }
        var banner = {
            ok: ["check circle", "overview/ok", "Your backups are up to date", "overview/okText", "Every backup finished on time. The last one finished {ago}."],
            warning: ["exclamation circle", bad === 1 ? "overview/warning1" : "overview/warning", bad === 1 ? "1 backup needs a look" : "{n} backups need a look", "overview/warningText", "They still ran, but not everything went well. Open them to see what happened."],
            error: ["times circle", bad === 1 ? "overview/error1" : "overview/error", bad === 1 ? "1 backup has a problem" : "{n} backups have problems", "overview/errorText", "Something is not backed up as it should be. Open the backups marked in red to see why."],
            waiting: ["hand paper outline", waiting === 1 ? "overview/waiting1" : "overview/waiting", waiting === 1 ? "1 backup is waiting for you" : "{n} backups are waiting for you", "overview/waitingText", "The safety checks stopped before anything in the backup changed. Choose what to do below."],
            never: ["clock outline", "overview/never", "Your backups have not run yet", "overview/neverText", "They run on their schedule, or press Run now to start one."],
            paused: ["pause circle outline", "overview/paused", "Every backup is paused", "overview/pausedText", "Nothing is backed up until you resume them."]
        }[worst];
        var html = '<div class="card banner ' + worst + '"><div class="big"><i class="' + banner[0] + ' icon"></i></div><div>' +
            "<h2>" + BC.esc(BC.T(banner[1], banner[2], { n: worst === "waiting" ? waiting : bad })) + "</h2><p>" + BC.esc(BC.T(banner[3], banner[4], { ago: BC.ago(lastOK) })) + "</p></div>" +
            '<div class="stats"><div class="stat"><b>' + jobs.length + "</b><span>" + BC.esc(BC.T("overview/statJobs", "Backups")) + "</span></div>" +
            '<div class="stat"><b>' + running.length + "</b><span>" + BC.esc(BC.T("overview/statRunning", "Running")) + "</span></div>" +
            '<div class="stat"><b>' + BC.esc(lastOK ? BC.ago(lastOK) : "-") + "</b><span>" + BC.esc(BC.T("overview/statLast", "Last backup")) + "</span></div></div></div>";

        if (o.pending && o.pending.length) {
            html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("overview/decisions", "Waiting for you")) + "</h2></div>" +
                o.pending.map(BC.decisionCard).join("") + "</div>";
        }
        if (running.length) {
            html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("overview/running", "Running now")) + '</h2></div><div class="card">' +
                running.map(BC.taskRow).join("") + "</div></div>";
        }
        html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("overview/jobs", "Your backups")) + '</h2><a class="more" href="#jobs">' +
            BC.esc(BC.T("overview/allJobs", "All backups")) + '</a></div><div class="grid">' + jobs.slice(0, 6).map(BC.jobCard).join("") + "</div></div>";
        html += BC.paritySection(o);
        html += BC.diskSection(o);
        html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("overview/recent", "Recent activity")) + '</h2><a class="more" href="#activity">' +
            BC.esc(BC.T("overview/allActivity", "All activity")) + '</a></div><div class="card">' + BC.runTable(o.runs || [], true) + "</div></div>";
        el.html(html);
        return running.length > 0 || waiting > 0 || (o.pending || []).length > 0 || setsBusy;
    });
};

/*
    Backups
*/
BC.pages.jobs = function (el) {
    return BC.get("system/backup/jobs/list", allParam()).then(function (jobs) {
        jobs = jobs || [];
        $("#navJobsCount").text(jobs.length || "");
        if (jobs.length === 0) {
            el.html(BC.emptyJobs());
            return false;
        }
        el.html('<div class="grid">' + jobs.map(BC.jobCard).join("") + "</div>");
        return jobs.some(function (j) {
            return !!j.task;
        });
    });
};

BC.deletionText = function (job) {
    if (job.kind !== "sync") {
        return BC.T("policy/mirror", "Removed from the backup too (kept {days} days in its recycle area)", { days: job.settings.recycleDays || 30 });
    }
    var s = job.settings;
    var del = s.deletion === "follow" ? BC.T("policy/follow", "Removed from the backup too") :
        s.deletion === "keepDays" ? BC.T("policy/keepDays", "Kept in the backup for {days} days", { days: s.keepDays }) :
            BC.T("policy/keep", "Kept in the backup");
    return del;
};

BC.overwriteText = function (job) {
    if (job.kind === "sync" && job.settings.overwrite === "keepBoth") {
        return BC.T("policy/keepBoth", "The old copy stays next to the new one");
    }
    return BC.T("policy/replace", "Replaced; the old copy waits {days} days in the recycle area", { days: job.settings.recycleDays || 30 });
};

// recoveryText says how much self-repair data a backup keeps.
BC.recoveryText = function (percent) {
    return percent ? BC.T("wiz/recoveryPct", "About {n}% extra space", { n: percent }) : BC.T("wiz/recoveryOff", "Off");
};

// retentionText says which snapshots a versioned backup keeps.
BC.retentionText = function (p) {
    p = p || {};
    var parts = [];
    [["last", "keep/last", "the newest {n}"], ["hourly", "keep/hourly", "{n} hourly"], ["daily", "keep/daily", "{n} daily"], ["weekly", "keep/weekly", "{n} weekly"],
        ["monthly", "keep/monthly", "{n} monthly"], ["yearly", "keep/yearly", "{n} yearly"]].forEach(function (k) {
            if (p[k[0]]) {
                parts.push(BC.T(k[1], k[2], { n: p[k[0]] }));
            }
        });
    if (p.withinDays) {
        parts.push(BC.T("keep/within", "all from the last {n} days", { n: p.withinDays }));
    }
    return parts.length ? parts.join(BC.T("keep/sep", ", ")) : BC.T("keep/all", "every snapshot");
};

BC.pages.job = function (el, id) {
    return $.when(
        BC.get("system/backup/jobs/get", { id: id }),
        BC.get("system/backup/runs/list", { job: id, limit: 50 }),
        BC.get("system/backup/guard/pending", allParam())
    ).then(function (job, runs, pending) {
        $("#pageTitle").text(job.name);
        var versioned = job.kind === "versioned";
        var acts = [];
        if (job.task) {
            acts.push('<button class="btn" data-act="cancel" data-id="' + BC.esc(job.id) + '"><i class="stop icon"></i>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>");
        } else {
            acts.push('<button class="btn primary" data-act="run" data-id="' + BC.esc(job.id) + '"><i class="play icon"></i>' + BC.esc(BC.T("action/runNow", "Run now")) + "</button>");
            acts.push('<button class="btn" data-act="verify" data-kind="' + BC.esc(job.kind) + '" data-id="' + BC.esc(job.id) + '"><i class="check square outline icon"></i>' + BC.esc(BC.T("action/verify", "Check backup")) + "</button>");
        }
        if (versioned) {
            acts.unshift('<a class="btn" href="#restore=' + BC.esc(encodeURIComponent(job.id)) + '"><i class="undo icon"></i>' + BC.esc(BC.T("action/browse", "Restore")) + "</a>");
            if (job.versioned.encrypted) {
                acts.push('<button class="btn" data-act="keys" data-id="' + BC.esc(job.id) + '" title="' + BC.esc(BC.T("keys/title", "Encryption keys")) + '"><i class="key icon"></i></button>');
            }
        }
        if (!job.task && job.health && (job.health.code === "damaged" || job.health.code === "drillFailed")) {
            acts.push('<button class="btn" data-act="repair" data-id="' + BC.esc(job.id) + '"><i class="wrench icon"></i>' + BC.esc(BC.T("action/repair", "Repair")) + "</button>");
        }
        acts.push(job.paused ?
            '<button class="btn" data-act="resume" data-id="' + BC.esc(job.id) + '"><i class="play circle outline icon"></i>' + BC.esc(BC.T("action/resume", "Resume")) + "</button>" :
            '<button class="btn" data-act="pause" data-id="' + BC.esc(job.id) + '"><i class="pause circle outline icon"></i>' + BC.esc(BC.T("action/pause", "Pause")) + "</button>");
        acts.push('<button class="btn" data-act="edit" data-id="' + BC.esc(job.id) + '"' + (job.task ? " disabled" : "") + '><i class="pencil alternate icon"></i>' + BC.esc(BC.T("action/edit", "Edit")) + "</button>");
        acts.push('<button class="btn ghost danger icon-only" data-act="remove" data-id="' + BC.esc(job.id) + '" title="' + BC.esc(BC.T("action/remove", "Remove")) + '"' + (job.task ? " disabled" : "") + '><i class="trash alternate outline icon"></i></button>');

        var facts = [
            [BC.T("fact/source", "Backs up"), '<span class="mono">' + BC.esc(job.source) + "</span>"],
            [BC.T("fact/target", "Into"), '<span class="mono">' + BC.esc(BC.placeName(job.target)) + "</span>"],
            [BC.T("fact/schedule", "Runs"), BC.esc(BC.scheduleText(job.schedule))],
            [job.schedule.type === "live" ? BC.T("fact/nextFull", "Next full comparison") : BC.T("fact/next", "Next run"), BC.esc(job.paused ? BC.T("health/paused", "Paused") : (BC.isZero(job.next) ? (job.schedule && job.schedule.type === "connected" ? BC.T("fact/nextConnected", "When the drive is next connected") : "-") : BC.date(job.next) + " (" + BC.until(job.next) + ")"))],
            [BC.T("fact/lastSuccess", "Last backup"), BC.esc(BC.isZero(job.state.lastSuccess) ? BC.T("time/never", "never") : BC.date(job.state.lastSuccess) + " (" + BC.ago(job.state.lastSuccess) + ")")],
            [BC.T("fact/deleted", "Files deleted from the source"), BC.esc(BC.deletionText(job))],
            [BC.T("fact/changed", "Changed files"), BC.esc(BC.overwriteText(job))],
            [BC.T("fact/exclude", "Left out"), BC.esc((job.settings.exclude || []).join(", ") || BC.T("fact/nothing", "Nothing"))]
        ];
        if (versioned) {
            facts.splice(5, 3,
                [BC.T("fact/keeps", "Keeps"), BC.esc(BC.retentionText(job.versioned.retention))],
                [BC.T("fact/encryption", "Encryption"), BC.esc(job.versioned.encrypted ? BC.T("fact/encrypted", "Encrypted, AES-256") : BC.T("fact/notEncrypted", "Not encrypted"))],
                [BC.T("fact/exclude", "Left out"), BC.esc((job.versioned.exclude || []).join(", ") || BC.T("fact/nothing", "Nothing"))]);
        }
        if (job.live && !job.paused) {
            var lv = job.live;
            facts.splice(4, 0, [BC.T("fact/live", "Following changes"), lv.error ? '<span class="dot warn"></span>' + BC.esc(lv.error) :
                '<span class="dot ' + (lv.watching ? "good" : "") + '"></span>' + BC.esc(!lv.watching ? BC.T("live/starting", "Starting") :
                    lv.pending > 0 ? BC.T("live/pending", "{n} changes waiting, since {ago}", { n: BC.count(lv.pending), ago: BC.ago(lv.since) }) :
                        lv.pending < 0 ? BC.T("live/pendingAll", "Changes waiting, since {ago}", { ago: BC.ago(lv.since) }) : BC.T("live/idle", "Watching, nothing waiting"))]);
        }
        facts.push([BC.T("wiz/recovery", "Self-repair"), BC.esc(BC.recoveryText((versioned ? job.versioned : job.settings).recovery))]);
        var ck = job.checks || {};
        var lastOf = function (t) {
            return BC.isZero(t) ? "" : " · " + BC.T("fact/lastTime", "last {ago}", { ago: BC.ago(t) });
        };
        facts.push([BC.T("fact/scrub", "Health check"), BC.esc(ck.scrubDays ? BC.T("fact/scrubOn", "Reads all of it every {n} days, a part each day", { n: ck.scrubDays }) + lastOf(job.state.lastScrub) :
            BC.T("wiz/checksOff", "Off"))]);
        facts.push([BC.T("fact/drill", "Restore test"), BC.esc(ck.drillDays ? BC.T("fact/drillOn", "Every {n} days", { n: ck.drillDays }) + lastOf(job.state.lastDrill) :
            BC.T("wiz/checksOff", "Off"))]);
        if (job.space) {
            facts.push([BC.T("fact/space", "Space on the backup drive"), BC.esc(BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(job.space.free), total: BC.bytes(job.space.total) }) +
                " · " + BC.forecastText(job.space))]);
        }
        var dk = job.disks || {};
        if (dk.target) {
            facts.push([BC.T("fact/targetDisk", "Backup disk"), '<span class="dot ' + BC.diskLevel(dk.target) + '"></span>' + BC.esc(BC.diskText(dk.target))]);
        }
        if (dk.source) {
            facts.push([BC.T("fact/sourceDisk", "Disk with the files"), '<span class="dot ' + BC.diskLevel(dk.source) + '"></span>' + BC.esc(BC.diskText(dk.source))]);
        }
        if (BC.state.all || job.owner !== BC.state.me) {
            facts.unshift([BC.T("fact/owner", "Owner"), BC.esc(job.owner)]);
        }
        var html = '<div class="card"><div class="detail-head">' + BC.kindIcon(job.kind) +
            '<div style="min-width:0"><h2>' + BC.esc(job.name) + '</h2><div class="row">' + BC.jobPill(job) + '<span class="muted">' + BC.esc(BC.kindName(job.kind)) + "</span></div></div>" +
            '<div class="actions">' + acts.join("") + "</div></div>" +
            '<div class="facts">' + facts.map(function (f) {
                return '<div class="fact"><span>' + BC.esc(f[0]) + "</span><b>" + f[1] + "</b></div>";
            }).join("") + "</div></div>";
        var mine = (pending || []).filter(function (p) {
            return p.jobId === job.id;
        });
        if (mine.length) {
            html += '<div class="section">' + mine.map(BC.decisionCard).join("") + "</div>";
        }
        if (job.task) {
            html += '<div class="section"><div class="card">' + BC.taskRow(job.task) + "</div></div>";
        }
        if (job.health && (job.health.level === "error" || job.health.level === "warning") && job.health.reason) {
            var fix = {
                damaged: versioned ? BC.T("fix/damagedVersioned", "Press Repair. Damaged parts are rebuilt from the self-repair data, if this backup has it. What is still missing is stored again by the next backup while the files are here; older snapshots that need it stay damaged.") :
                    BC.T("fix/damaged", "Press Repair. Damaged files are rebuilt from the self-repair data or copied again from the original folder. What cannot be repaired is copied again by the next backup, if the file is still here."),
                suspect: BC.T("fix/suspect", "Its snapshot was kept, and the last good one pinned so it is never removed. Open Restore to compare them, and restore from the good one if files were encrypted or deleted by mistake."),
                failed: BC.T("fix/failed", "Open the last run below to see why."),
                fileErrors: BC.T("fix/fileErrors", "Open the last run below to see which files, and why."),
                stopped: BC.T("fix/stopped", "Run it again and answer the safety check, or open the last run below to see what it found."),
                drillFailed: BC.T("fix/drillFailed", "Some files did not come back as they were backed up. Open the restore test below to see which, then press Repair."),
                waitTarget: BC.T("fix/waitTarget", "Connect the backup drive. The backup starts as soon as it is there."),
                waitSource: BC.T("fix/waitSource", "Connect the drive with the files. The backup starts as soon as it is there."),
                targetFailing: BC.T("fix/targetFailing", "Replace this disk soon: make a new backup on another disk while this one can still be read. Until then, keep a second backup somewhere else."),
                targetWorn: BC.T("fix/targetWorn", "The disk still works but has started to wear out. Plan to replace it, and keep self-repair on so damage it causes can be rebuilt."),
                sourceDisk: BC.T("fix/sourceDisk", "A backup was started as soon as the disk reported it. Copy your files off this disk and replace it."),
                diskFull: BC.T("fix/diskFull", "Free some space on the backup drive, keep fewer snapshots, or move the backup to a bigger disk."),
                fillsSoon: BC.T("fix/fillsSoon", "At the pace the backups grow, the drive is full within two weeks. Free some space, keep fewer snapshots, or move the backup to a bigger disk."),
                copyWaitTarget: BC.T("fix/copyWaitTarget", "Connect the drive of the copy. The copy is brought up to date as soon as it is there."),
                copyFailed: BC.T("fix/copyFailed", "Open the last copy run below to see why. The backup itself is fine."),
                copyStopped: BC.T("fix/copyStopped", "Press Copy now and answer the safety check, or open the last copy run below to see what it found."),
                copyErrors: BC.T("fix/copyErrors", "Open the last copy run below to see what could not be copied."),
                copyLate: BC.T("fix/copyLate", "Connect the drive of the copy or press Copy now."),
                liveOff: (job.live && job.live.error ? job.live.error + " " : "") + BC.T("fix/liveOff", "The daily full comparison still backs up everything. The folder is tried again every minute.")
            }[job.health.code] || "";
            if (job.health.code === "targetFailing" && !(job.copies || []).length) {
                fix += " " + BC.T("fix/addCopy", "Add a copy below: it keeps the backup on another disk from now on.");
            }
            html += '<div class="section"><div class="note ' + (job.health.level === "error" ? "bad" : "warn") + '"><i class="info circle icon"></i><div><b>' +
                BC.esc(BC.healthText(job.health)) + "</b>" + (fix ? "<br>" + BC.esc(fix) : "") + "</div></div></div>";
        }
        html += BC.copySection(job);
        html += '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("job/history", "History")) + '</h2></div><div class="card">' +
            BC.runTable(runs || [], false) + "</div></div>";
        el.html(html);
        return !!job.task || mine.length > 0;
    });
};

/*
    Locations: where each backup lives
*/
BC.diskIcon = function (kind) {
    var file = kind === "network" ? "disk-network" : (kind === "backup" ? "disk-backup" : "disk");
    return '<img class="disk" src="img/' + file + '.svg" alt="">';
};

BC.kindLabel = function (kind) {
    return kind === "network" ? BC.T("drive/network", "Network drive") :
        kind === "backup" ? BC.T("drive/backup", "Backup disk") : BC.T("drive/local", "Local disk");
};

// spaceClass colours a disk's used-space bar: green, then amber, then red.
BC.spaceClass = function (used) {
    return "space" + (used > 95 ? " full" : (used > 85 ? " tight" : ""));
};

BC.spaceBar = function (d) {
    if (!d || d.total <= 0) {
        return '<div class="muted" style="font-size:12.5px">' + BC.esc(BC.T("drive/spaceUnknown", "Free space unknown")) + "</div>";
    }
    var used = Math.max(0, Math.min(100, (1 - d.free / d.total) * 100));
    var cls = BC.spaceClass(used);
    return '<div class="space-line"><span>' + BC.esc(BC.T("drive/free", "{free} free of {total}", { free: BC.bytes(d.free), total: BC.bytes(d.total) })) +
        "</span><span>" + Math.round(used) + "%</span></div>" + BC.bar(used, cls);
};

BC.pages.targets = function (el) {
    return $.when(BC.get("system/backup/targets/list", allParam()), BC.loadRemotes()).then(function (list, remotes) {
        list = list || [];
        if (list.length === 0) {
            el.html(BC.emptyJobs() + BC.remoteSection(remotes || []));
            return false;
        }
        var html = '<div class="note"><i class="life ring outline icon"></i><div>' +
            BC.esc(BC.T("targets/lead", "Each backup is a plain copy of your files, readable without this server. Put the arozbackup restore tool next to it, and you can check, repair and restore the backup on any computer, even if this server is gone.")) +
            "</div></div>";
        if (!BC.state.tools) {
            html += '<div class="note warn"><i class="exclamation triangle icon"></i><div>' +
                BC.esc(BC.T("targets/noTools", "This server has no copy of the restore tool, so it cannot put one on your disks. Download arozbackup from the ArozOS releases page.")) + "</div></div>";
        }
        html += '<div class="grid">' + list.map(function (t) {
            var d = t.drive;
            var rm = t.remote;
            var verified;
            if (t.verified) {
                var good = t.verified.status === "verified";
                var line = good ? BC.T("targets/checkedOK", "Checked {ago}: all good", { ago: BC.ago(t.verified.finished) }) :
                    t.verified.status === "damaged" ? BC.T("targets/checkedBad", "Checked {ago}: problems found", { ago: BC.ago(t.verified.finished) }) :
                        BC.T("targets/checkFailed", "The last check did not finish ({ago})", { ago: BC.ago(t.verified.finished) });
                verified = '<div class="' + (good ? "good" : "bad") + '"><i class="' + (good ? "check circle" : "exclamation circle") + ' icon"></i>' + BC.esc(line) + "</div>";
            } else {
                verified = '<div><i class="question circle outline icon"></i>' + BC.esc(BC.T("targets/neverChecked", "Never checked")) + "</div>";
            }
            var drilled = "";
            if (t.drilled) {
                var passed = t.drilled.status === "ok";
                drilled = '<div class="' + (passed ? "good" : "bad") + '"><i class="flask icon"></i>' + BC.esc(passed ?
                    BC.T("targets/drillOK", "Restore test {ago}: passed", { ago: BC.ago(t.drilled.finished) }) :
                    BC.T("targets/drillBad", "Restore test {ago}: failed", { ago: BC.ago(t.drilled.finished) })) + "</div>";
            }
            var health = "";
            if (t.space) {
                health += '<div class="' + BC.forecastLevel(t.space) + '"><i class="chart line icon"></i>' + BC.esc(BC.forecastText(t.space)) + "</div>";
            }
            if (t.disk) {
                health += '<div class="' + BC.diskLevel(t.disk) + '"><i class="heartbeat icon"></i>' + BC.esc(BC.diskText(t.disk)) + "</div>";
            }
            var tool = t.tools && t.tools.length ?
                '<div class="good"><i class="check circle icon"></i>' + BC.esc(BC.T("targets/toolHere", "Restore tool on this disk ({n} systems)", { n: t.tools.length })) + "</div>" :
                '<div><i class="circle outline icon"></i>' + BC.esc(BC.T("targets/toolMissing", "No restore tool on this disk")) + "</div>";
            var icon = rm ? '<div class="remote-ico"><i class="' + BC.remoteKind(rm.kind).icon + ' icon"></i></div>' : BC.diskIcon(d ? d.kind : "local");
            var title = rm ? rm.name : (d ? d.name : BC.driveName(t.target));
            var where = rm ? (rm.folder || "/") : t.target;
            var pill = rm && !t.error ? '<span class="pill idle">' + BC.esc(BC.remoteKind(rm.kind).label) + "</span>" :
                d ? '<span class="pill idle">' + BC.esc(BC.kindLabel(d.kind)) + "</span>" : '<span class="pill error">' + BC.esc(BC.T("targets/offline", "Not reachable")) + "</span>";
            var space = rm ? (rm.quota > 0 ? BC.quotaBar(rm.used, rm.quota) : '<div class="muted" style="font-size:12.5px">' + BC.esc(BC.remoteFacts(rm)) + "</div>") : BC.spaceBar(d);
            return '<div class="card target">' +
                '<div class="top">' + icon + '<div style="flex:1;min-width:0"><div class="name">' + BC.esc(title) +
                '</div><div class="muted mono ellipsis" title="' + BC.esc(where) + '">' + BC.esc(where) + "</div></div>" + pill + "</div>" +
                (t.error ? '<div class="note bad" style="margin:0"><i class="plug icon"></i><div>' + BC.esc(t.error) + "</div></div>" : space) +
                '<div class="info"><div><i class="' + BC.kindGlyph(t.kind) + ' icon"></i>' +
                BC.esc(BC.T("targets/holds", "{kind} of “{name}”", { kind: BC.kindName(t.kind), name: t.jobName })) + "</div>" + health + verified + drilled + tool + "</div>" +
                '<div class="actions">' +
                '<button class="btn small" data-act="verify" data-kind="' + BC.esc(t.kind) + '" data-id="' + BC.esc(t.jobId) + '"' + (t.error ? " disabled" : "") + '><i class="check square outline icon"></i>' + BC.esc(BC.T("action/verify", "Check backup")) + "</button>" +
                '<button class="btn small" data-act="tool" data-id="' + BC.esc(t.jobId) + '"' + (t.error || !BC.state.tools ? " disabled" : "") + '><i class="life ring outline icon"></i>' +
                BC.esc(t.tools && t.tools.length ? BC.T("action/toolAgain", "Update restore tool") : BC.T("action/tool", "Put restore tool here")) + "</button>" +
                (rm ? "" : '<button class="btn small ghost" data-act="open" data-path="' + BC.esc(t.target) + '"' + (t.error || (d && d.kind === "backup") ? " disabled" : "") + '><i class="folder open outline icon"></i>' + BC.esc(BC.T("action/open", "Open")) + "</button>") +
                "</div></div>";
        }).join("") + "</div>";
        html += BC.remoteSection(remotes || []);
        el.html(html);
        return false;
    });
};

/*
    Activity
*/
BC.pages.activity = function (el) {
    var filter = BC.state.activityFilter || "all";
    return BC.get("system/backup/runs/list", $.extend({ limit: 300 }, allParam())).then(function (runs) {
        var any = (runs || []).length > 0;
        runs = (runs || []).filter(function (r) {
            if (filter === "problems") {
                return ["errors", "stopped", "failed", "damaged", "suspect"].indexOf(r.status) >= 0;
            }
            if (filter === "checks") {
                return r.task === "verify" || r.task === "scrub" || r.task === "drill" || r.task === "repair" || r.task === "fix";
            }
            return true;
        });
        var seg = '<div class="seg" id="activityFilter">' + [["all", "activity/all", "All"], ["problems", "activity/problems", "Problems"], ["checks", "activity/checks", "Checks"]].map(function (f) {
            return '<button type="button" data-filter="' + f[0] + '" class="' + (f[0] === filter ? "on" : "") + '">' + BC.esc(BC.T(f[1], f[2])) + "</button>";
        }).join("") + "</div>";
        var clear = '<button class="btn" data-act="clearActivity"' + (any ? "" : " disabled") + '><i class="eraser icon"></i><span class="hide-narrow">' +
            BC.esc(BC.T("activity/clear", "Clear history")) + "</span></button>";
        el.html('<div class="activity-bar">' + seg + '<div class="spacer"></div>' + clear + '</div><div class="card">' + BC.runTable(runs, true) + "</div>");
        return false;
    });
};

/*
    Settings (administrators)
*/
BC.pages.settings = function (el) {
    return BC.get("system/backup/settings").then(function (s) {
        var mb = s.limit > 0 ? Math.round(s.limit / 1048576 * 10) / 10 : "";
        el.html('<div class="card" style="padding:20px 22px;max-width:640px">' +
            '<div class="field"><label for="setWorkers">' + BC.esc(BC.T("settings/workers", "Backups that run at the same time")) + "</label>" +
            '<input class="input narrow" id="setWorkers" type="number" min="1" max="8" value="' + BC.esc(s.workers) + '">' +
            '<div class="hint">' + BC.esc(BC.T("settings/workersHint", "Others wait in the queue. Backups to the same disk compete for it, so 1 or 2 is usually fastest.")) + "</div></div>" +
            '<div class="field"><label for="setLimit">' + BC.esc(BC.T("settings/limit", "Speed limit for every backup")) + "</label>" +
            '<div class="row"><input class="input narrow" id="setLimit" type="number" min="0" step="0.5" value="' + BC.esc(mb) + '" placeholder="0"><span class="muted">MB/s</span></div>' +
            '<div class="hint">' + BC.esc(BC.T("settings/limitHint", "Empty or 0 for no limit. A backup with a lower limit of its own keeps it.")) + "</div></div>" +
            '<button class="btn primary" id="saveSettings"><i class="save icon"></i>' + BC.esc(BC.T("action/save", "Save")) + "</button></div>" +
            '<div class="section"><div class="note" style="max-width:640px"><i class="hdd outline icon"></i><div>' +
            BC.esc(BC.T("settings/backupDisk", "To set a disk aside for backups, give it the Backup disk layout in System Settings > Storage Pools. Such a disk is left out of File Manager and every file server: only Backup Center writes to it, so nothing else can change or encrypt the backups on it.")) +
            "</div></div></div>" + '<div id="vaultBox"></div>');
        BC.vaultSection($("#vaultBox"));
        $("#saveSettings").on("click", function () {
            var limit = parseFloat($("#setLimit").val()) || 0;
            BC.post("system/backup/settings", {
                workers: parseInt($("#setWorkers").val(), 10) || 2,
                limit: Math.round(Math.max(0, limit) * 1048576)
            }).then(function () {
                BC.toast(BC.T("settings/saved", "Settings saved"));
            }, BC.fail);
        });
        return false;
    });
};

// lostFiles lists what a repair could not bring back.
BC.lostFiles = function (fix) {
    var out = "";
    var section = function (title, rows, more) {
        out += '<div class="field"><div class="label">' + BC.esc(title) + '</div><div class="errlist">' + rows.join("") +
            (more > 0 ? '<div class="muted">' + BC.esc(BC.T("run/lostMore", "and {n} more", { n: BC.count(more) })) + "</div>" : "") + "</div></div>";
    };
    if (fix.lost && !fix.protected) {
        out += '<div class="note"><i class="info circle icon"></i><div>' + BC.esc(BC.T("run/noRecovery", "This backup keeps no self-repair data. Turn it on under Edit, More options, so later damage can be repaired.")) + "</div></div>";
    }
    var files = fix.lostFiles || [];
    if (files.length) {
        section(BC.T("run/lostFiles", "Files that could not be repaired"), files.map(function (f) {
            return '<div><span class="mono">' + BC.esc(f.path + (f.folder ? "/" : "")) + "</span>" +
                (f.snapshot ? '<span class="muted mono">' + BC.esc(f.snapshot.substring(0, 8)) + "</span>" : "") + "</div>";
        }), fix.lost - files.length);
    }
    if ((fix.lostSnapshots || []).length) {
        section(BC.T("run/lostSnapshots", "Snapshots that can no longer be read"), fix.lostSnapshots.map(function (s) {
            return '<div class="mono">' + BC.esc(s) + "</div>";
        }), 0);
    }
    if ((fix.problems || []).length) {
        section(BC.T("run/otherProblems", "Other problems"), fix.problems.map(function (s) {
            return "<div>" + BC.esc(s) + "</div>";
        }), 0);
    }
    return out;
};

/*
    The details of one run
*/
BC.showRun = function (jobId, key) {
    BC.get("system/backup/runs/get", { job: jobId, key: key }).then(function (r) {
        var verify = r.task === "verify";
        var parity = r.kind === "parity";
        var counts;
        if (parity) {
            counts = BC.parityRunCounts(r);
        } else if (verify && r.check) {
            var ch = r.check;
            counts = [[ch.snapshots, BC.T("count/snapshots", "Snapshots")], [ch.packs, BC.T("count/packs", "Parts")], [ch.packsRead, BC.T("count/packsRead", "Parts read")],
                [null, BC.T("count/bytesRead", "Read"), BC.bytes(ch.bytesRead)]];
            [["damagedSnapshots", "count/damagedSnapshots", "Damaged snapshots"], ["missingPacks", "count/missingPacks", "Missing parts"],
                ["damagedPacks", "count/damagedPacks", "Damaged parts"], ["damagedObjects", "count/damagedObjects", "Damaged records"]].forEach(function (k) {
                    if ((ch[k[0]] || []).length) {
                        counts.push([ch[k[0]].length, BC.T(k[1], k[2])]);
                    }
                });
            if (ch.missingBlobs) {
                counts.push([ch.missingBlobs, BC.T("count/missingBlobs", "Missing pieces")]);
            }
        } else if (r.replica) {
            var rp = r.replica;
            counts = [[rp.copied, BC.T("count/copied", "New")], [rp.removed, BC.T("count/removed", "Removed")], [rp.snapshots, BC.T("count/snapshots", "Snapshots")],
                [null, BC.T("count/bytes", "Copied"), BC.bytes(rp.written)]];
            if (rp.checked) {
                counts.push([rp.checked, BC.T("count/checked", "Files checked")]);
            }
            if (rp.fixed) {
                counts.push([rp.fixed, BC.T("count/repaired", "Repaired")]);
            }
            if ((rp.damaged || []).length) {
                counts.push([rp.damaged.length, BC.T("count/damaged", "Damaged")]);
            }
        } else if (r.task === "restore") {
            var rc = r.restore || {};
            counts = [[rc.files, BC.T("count/restored", "Restored")], [rc.renamed, BC.T("count/renamed", "Kept both")], [rc.unchanged, BC.T("count/sameThere", "Already there")],
                [rc.skipped, BC.T("count/skippedThere", "Left alone")], [null, BC.T("count/bytes", "Copied"), BC.bytes(rc.bytes)]];
        } else if (r.task === "drill") {
            var dr = r.drill || {};
            counts = [[dr.files, BC.T("count/drillFiles", "Files restored")], [null, BC.T("count/bytesRead", "Read"), BC.bytes(dr.bytes)],
                [dr.matched, BC.T("count/drillMatched", "Same as the original")], [dr.intact, BC.T("count/drillIntact", "Read back intact")]];
            if (dr.differs) {
                counts.push([dr.differs, BC.T("count/drillDiffers", "Differ from the original")]);
            }
            if (dr.failed) {
                counts.push([dr.failed, BC.T("count/drillFailed", "Could not be restored")]);
            }
        } else if (r.fix && (r.task === "repair" || r.task === "scrub")) {
            var fx = r.fix || {};
            counts = [[fx.files, fx.packs ? BC.T("count/packs", "Parts") : BC.T("count/checked", "Files checked")], [null, BC.T("count/bytesRead", "Read"), BC.bytes(fx.bytes)],
                [fx.damaged, BC.T("count/damaged", "Damaged")], [fx.repaired, BC.T("count/repaired", "Repaired")]];
            if (fx.lost) {
                counts.push([fx.lost, BC.T("count/lost", "Not repaired")]);
            }
            if (fx.restored) {
                counts.push([fx.restored, BC.T("count/ownFiles", "Own files made again")]);
            }
            if (fx.changed) {
                counts.push([fx.changed, BC.T("count/changedOnDisk", "Changed on the disk")]);
            }
        } else if (r.stats) {
            var st = r.stats;
            counts = [[st.new, BC.T("count/copied", "New")], [st.changed, BC.T("count/replaced", "Changed")], [st.removed, BC.T("count/removed", "Removed")],
                [st.unchanged, BC.T("count/unchanged", "Unchanged")], [null, BC.T("count/size", "Snapshot size"), BC.bytes(st.bytes)],
                [null, BC.T("count/stored", "Newly stored"), BC.bytes(st.storedBytes)]];
            if (st.errors) {
                counts.push([st.errors, BC.T("count/failed", "Failed")]);
            }
            if (r.forgotten) {
                counts.push([r.forgotten, BC.T("count/forgotten", "Old snapshots removed")]);
            }
            if (r.prune) {
                counts.push([null, BC.T("count/freed", "Space freed"), BC.bytes(r.prune.bytesDeleted || 0)]);
            }
        } else if (verify) {
            var v = r.verify || {};
            counts = [[v.files, BC.T("count/checked", "Files checked")], [v.ok, BC.T("count/ok", "Good")], [v.damaged, BC.T("count/damaged", "Damaged")],
                [v.changed, BC.T("count/changedOnDisk", "Changed on the disk")], [v.missing, BC.T("count/missing", "Missing")]];
            if (v.marked) {
                counts.push([v.marked, BC.T("count/marked", "Marked for repair")]);
            }
        } else {
            var c = r.counts || {};
            counts = [[c.copied, BC.T("count/copied", "New")], [c.replaced, BC.T("count/replaced", "Changed")], [c.removed, BC.T("count/removed", "Removed")],
                [c.unchanged, BC.T("count/unchanged", "Unchanged")]];
            [["moved", "count/moved", "Moved"], ["repaired", "count/repaired", "Repaired"], ["keptDeleted", "count/keptDeleted", "Kept after deletion"],
                ["keptVersions", "count/keptVersions", "Old versions kept"], ["skipped", "count/skipped", "Left out"], ["failed", "count/failed", "Failed"],
                ["adopted", "count/adopted", "Already there"], ["permissions", "count/permissions", "Permissions updated"]].forEach(function (k) {
                    if (c[k[0]]) {
                        counts.push([c[k[0]], BC.T(k[1], k[2])]);
                    }
                });
            counts.push([null, BC.T("count/bytes", "Copied"), BC.bytes(c.bytesCopied)]);
        }
        var body = '<div class="row" style="margin-bottom:14px">' + BC.statusPill(r.status) + '<span class="muted">' +
            BC.esc(BC.date(r.started) + " · " + BC.duration(r.started, r.finished) + " · " + BC.triggerText(r.trigger)) + "</span></div>" +
            (parity ? '<div class="route"><span class="p" title="' + BC.esc(r.source) + '">' + BC.esc(r.source) + '</span><i class="shield alternate icon"></i><span class="p" title="' +
                BC.esc(r.target) + '">' + BC.esc(r.target) + "</span></div>" : BC.route(r.source, r.target)) + '<div style="height:14px"></div>' +
            '<div class="counts">' + counts.map(function (c) {
                return "<div><b>" + BC.esc(c[2] !== undefined ? c[2] : BC.count(c[0])) + "</b><span>" + BC.esc(c[1]) + "</span></div>";
            }).join("") + "</div>";
        if (r.error) {
            body += '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(r.error) + "</div></div>";
        }
        if (parity) {
            body += BC.parityRunLists(r);
        }
        if (r.task === "scrub" && r.fix && r.fix.share > 0 && r.fix.share < 1) {
            body += '<div class="note"><i class="heartbeat icon"></i><div>' + BC.esc(BC.T("run/scrubShare", "Read about {pct}% of the backup. Each day reads the next part, so all of it is read every {n} days.", {
                pct: Math.max(1, Math.round(r.fix.share * 100)), n: Math.round(1 / r.fix.share)
            })) + "</div></div>";
        }
        if (r.task === "drill" && r.drill) {
            if (r.drill.snapshot) {
                body += '<div class="note"><i class="archive icon"></i><div>' + BC.esc(BC.T("run/drillSnapshot", "Restored from snapshot {id}", { id: r.drill.snapshot.substring(0, 8) })) + "</div></div>";
            }
            var res = {
                match: ["good", "check circle", BC.T("drill/match", "Same as the original")],
                intact: ["good", "check circle outline", BC.T("drill/intact", "Intact (the original changed since)")],
                differs: ["bad", "times circle", BC.T("drill/differs", "Differs from the original")],
                failed: ["bad", "times circle", BC.T("drill/failed", "Could not be restored")]
            };
            body += '<div class="field"><div class="label">' + BC.esc(BC.T("run/drillFiles", "Files tested")) + '</div><div class="errlist drill-list">' +
                (r.drill.samples || []).map(function (f) {
                    var m = res[f.result] || res.failed;
                    return '<div class="' + m[0] + '"><i class="' + m[1] + ' icon"></i><span class="mono">' + BC.esc(f.path) + '</span><span class="muted">' +
                        BC.esc(BC.bytes(f.size) + " · " + m[2] + (f.error ? ": " + f.error : "")) + "</span></div>";
                }).join("") + "</div></div>";
        }
        if (r.partial) {
            body += '<div class="note"><i class="bolt icon"></i><div>' + BC.esc(r.merged > 1 ?
                BC.T("run/partialMerged", "{n} runs for changes in the folder, from {from} to {to}. Each looked only at what had changed.", { n: r.merged, from: BC.date(r.started), to: BC.date(r.finished) }) :
                BC.T("run/partial", "This run looked only at what had changed. The daily full comparison checks the rest.")) + "</div></div>";
        }
        if (r.restoreTo) {
            body += '<div class="note"><i class="map marker alternate icon"></i><div>' + BC.esc(BC.T("run/restoredTo", "Restored into {to}", { to: r.restoreTo })) + "</div></div>";
        }
        if (parity && r.guard && r.guard.findings && r.guard.findings.length) {
            body += '<div class="note warn"><i class="shield alternate icon"></i><div><b>' + BC.esc(BC.T("run/guard", "The safety checks found:")) + "</b><br>" +
                r.guard.findings.map(function (f) {
                    return BC.esc(BC.parityFinding(f));
                }).join("<br>") + "</div></div>";
        } else if (r.guard && r.guard.findings && r.guard.findings.length) {
            var d = { apply: BC.T("decision/apply", "You let it go ahead."), skip: BC.T("decision/skip", "These changes were left out."), cancel: BC.T("decision/cancel", "The backup was stopped.") }[r.decision] || "";
            if (r.status === "suspect") {
                d = BC.T("decision/suspect", "The snapshot was kept and flagged, and the last good one pinned.");
            }
            body += '<div class="note warn"><i class="shield alternate icon"></i><div><b>' + BC.esc(BC.T("run/guard", "The safety checks found:")) + "</b><br>" +
                r.guard.findings.map(function (f) {
                    return BC.esc(BC.findingText(f));
                }).join("<br>") + (d ? "<br>" + BC.esc(d) : "") + "</div></div>";
        }
        (r.warnings || []).forEach(function (w) {
            body += '<div class="note warn"><i class="info circle icon"></i><div>' + BC.esc(w) + "</div></div>";
        });
        var list = (r.errors || []).map(function (e) {
            return '<div><span class="mono">' + BC.esc(e.path) + "</span>" + BC.esc(e.message) + (e.err ? ' <span class="muted">' + BC.esc(e.err) + "</span>" : "") + "</div>";
        });
        if (verify && r.verify && r.verify.examples) {
            list = list.concat(r.verify.examples.map(function (p) {
                return '<div class="mono">' + BC.esc(p) + "</div>";
            }));
        }
        if (r.fix) {
            body += BC.lostFiles(r.fix);
        }
        if (list.length) {
            body += '<div class="field"><div class="label">' + BC.esc(BC.T("run/files", "Files that need a look")) + '</div><div class="errlist">' + list.join("") + "</div></div>";
        }
        var titleKey = {
            verify: ["run/checkOf", "Check of {name}"],
            restore: ["run/restoreOf", "Restore from {name}"],
            repair: ["run/repairOf", "Repair of {name}"],
            scrub: ["run/scrubOf", "Health check of {name}"],
            drill: ["run/drillOf", "Restore test of {name}"],
            copy: ["run/copyOf", "Copy of {name}"]
        }[r.task] || ["run/backupOf", "Backup of {name}"];
        if (parity) {
            titleKey = {
                sync: ["run/syncOf", "Sync of {name}"],
                scrub: ["run/parityCheckOf", "Check of {name}"],
                fix: ["run/repairOf", "Repair of {name}"],
                rebuild: ["run/rebuildOf", "Rebuild in {name}"],
                dissolve: ["run/dissolveOf", "Removal of {name}"]
            }[r.task] || ["run/syncOf", "Sync of {name}"];
        }
        var title = BC.T(titleKey[0], titleKey[1]).split("{name}").join(r.jobName);
        BC.openLayer('<div class="dialog narrow"><div class="dialog-head">' + BC.taskIcon(r.task) + "<h2>" + BC.esc(title) +
            '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' + body +
            '</div><div class="dialog-foot"><div class="spacer"></div><button class="btn" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button></div></div>");
    }, BC.fail);
};
