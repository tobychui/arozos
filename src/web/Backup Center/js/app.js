/*
    Backup Center - routing, actions and start-up

    The page follows location.hash: #overview, #jobs, #job=<id>, #restore,
    #restore=<id>, #targets, #activity and (administrators) #parity,
    #parity=<set id> and #settings. The
    shown page is drawn again every 2 seconds while a backup runs and every
    15 seconds otherwise, except Settings and Restore, which the user works
    in.
*/

BC.state = {
    all: false,
    isAdmin: false,
    tools: false,
    me: "",
    activityFilter: "all"
};

var PAGE_TITLES = {
    overview: ["nav/overview", "Overview"],
    jobs: ["nav/jobs", "Backups"],
    job: ["nav/jobs", "Backups"],
    restore: ["nav/restore", "Restore"],
    targets: ["nav/targets", "Locations"],
    activity: ["nav/activity", "Activity"],
    parity: ["nav/parity", "Parity"],
    settings: ["nav/settings", "Settings"]
};

function route() {
    var h = decodeURIComponent((location.hash || "").replace(/^#/, ""));
    if (h.indexOf("job=") === 0) {
        return { page: "job", id: h.substring(4) };
    }
    if (h.indexOf("restore=") === 0) {
        return { page: "restore", id: h.substring(8) };
    }
    if (h.indexOf("parity=") === 0) {
        return { page: "parity", id: h.substring(7) };
    }
    return { page: PAGE_TITLES[h] && h !== "job" ? h : "overview" };
}

// whoami takes who the user is from an overview answer.
BC.whoami = function (o) {
    BC.state.me = o.me || "";
    BC.state.isAdmin = !!o.isAdmin;
    BC.state.tools = !!o.tools;
    $("#navSettings, #navParity, #scopeToggle").prop("hidden", !BC.state.isAdmin);
};

var refreshTimer = null;
var drawing = false;

// refresh draws the current page again and plans the next refresh.
BC.refresh = function () {
    clearTimeout(refreshTimer);
    if (drawing) {
        return;
    }
    var r = route();
    $("#nav a").removeClass("active");
    $('#nav a[data-page="' + (r.page === "job" ? "jobs" : r.page) + '"]').addClass("active");
    if (r.page !== "job" && !(r.page === "parity" && r.id)) {
        $("#pageTitle").text(BC.T(PAGE_TITLES[r.page][0], PAGE_TITLES[r.page][1]));
    }
    var el = $("#page");
    if (el.attr("data-page") !== r.page + (r.id || "")) {
        el.attr("data-page", r.page + (r.id || "")).scrollTop(0);
    }
    drawing = true;
    BC.pages[r.page](el, r.id).then(function (busy) {
        drawing = false;
        // Settings are a form and Restore a browser: never drawn again
        // under the user's hands
        if (r.page !== "settings" && r.page !== "restore") {
            refreshTimer = setTimeout(BC.refresh, busy ? 2000 : 15000);
        }
    }, function (err) {
        drawing = false;
        el.html('<div class="card empty"><div class="big"><i class="exclamation triangle icon"></i></div><h3>' +
            BC.esc(BC.T("error/title", "This page could not be loaded")) + "</h3><p>" + BC.esc(err) + "</p>" +
            '<button class="btn" data-act="reload"><i class="redo icon"></i>' + BC.esc(BC.T("action/retry", "Try again")) + "</button></div>");
        refreshTimer = setTimeout(BC.refresh, 15000);
    });
};

/*
    Actions on a job: buttons carry data-act and data-id
*/
function jobAction(act, id, extra, done) {
    BC.post("system/backup/jobs/" + act, $.extend({ id: id }, extra || {})).then(function () {
        if (done) {
            BC.toast(done);
        }
        BC.refresh();
    }, BC.fail);
}

// drillChoice is the restore test in the Check dialog.
function drillChoice() {
    return { value: "drill", label: BC.T("verify/drill", "Test a restore"), note: BC.T("verify/drillNote", "Restores a few files to a scratch folder and compares them with the originals. Takes a minute or two.") };
}

function onAction(btn) {
    var act = btn.attr("data-act");
    var id = btn.attr("data-id");
    switch (act) {
        case "new":
            BC.openWizard();
            break;
        case "newFrom":
            BC.openWizard(null, { source: btn.attr("data-path") });
            break;
        case "reload":
            BC.refresh();
            break;
        case "run":
            jobAction("run", id, null, BC.T("toast/started", "The backup has started"));
            break;
        case "cancel":
            jobAction("cancel", id);
            break;
        case "pause":
        case "resume":
            jobAction(act, id);
            break;
        case "verify":
            if (btn.attr("data-kind") === "versioned") {
                ssConfirm({
                    title: BC.T("verify/title", "Check this backup?"),
                    text: BC.T("verify/textVersioned", "Every snapshot and the index are checked. Reading the stored data as well finds damage on the disk."),
                    confirmLabel: BC.T("verify/go", "Check"),
                    choices: [
                        { value: "sample", label: BC.T("verify/sample", "Read a tenth of the stored data"), note: BC.T("verify/sampleNote", "Quick. A different tenth each time."), checked: true },
                        { value: "all", label: BC.T("verify/all", "Read all of it"), note: BC.T("verify/allNote", "Reads the whole backup, so it can take a while.") },
                        { value: "repair", label: BC.T("verify/repair", "Read all of it and repair the damage"), note: BC.T("verify/repairNoteVersioned", "Damaged parts are rebuilt from the self-repair data, if this backup has it.") },
                        drillChoice()
                    ]
                }, function (choice) {
                    if (choice === "repair") {
                        jobAction("repair", id, null, BC.T("toast/repairing", "The repair has started"));
                        return;
                    }
                    if (choice === "drill") {
                        jobAction("drill", id, null, BC.T("toast/drilling", "The restore test has started"));
                        return;
                    }
                    jobAction("verify", id, { repair: choice === "all" ? "true" : "false" }, BC.T("toast/checking", "The check has started"));
                });
                break;
            }
            ssConfirm({
                title: BC.T("verify/title", "Check this backup?"),
                text: BC.T("verify/text", "Every file in the backup is read and compared with what was written. This reads the whole backup, so it can take a while."),
                confirmLabel: BC.T("verify/go", "Check"),
                choices: [
                    { value: "check", label: BC.T("verify/only", "Only report what is wrong"), checked: true },
                    { value: "repair", label: BC.T("verify/repair", "Read all of it and repair the damage"), note: BC.T("verify/repairNote", "Damaged files are rebuilt from the self-repair data or copied again from the original folder.") },
                    drillChoice()
                ]
            }, function (choice) {
                if (choice === "repair") {
                    jobAction("repair", id, null, BC.T("toast/repairing", "The repair has started"));
                    return;
                }
                if (choice === "drill") {
                    jobAction("drill", id, null, BC.T("toast/drilling", "The restore test has started"));
                    return;
                }
                jobAction("verify", id, { repair: "false" }, BC.T("toast/checking", "The check has started"));
            });
            break;
        case "edit":
            BC.get("system/backup/jobs/get", { id: id }).then(BC.openWizard, BC.fail);
            break;
        case "keys":
            BC.get("system/backup/jobs/get", { id: id }).then(BC.openKeys, BC.fail);
            break;
        case "repair":
            ssConfirm({
                title: BC.T("repair/title", "Repair this backup?"),
                text: BC.T("repair/text", "The whole backup is read, and what is damaged is repaired as far as possible. Nothing that is still good is changed. This can take a while."),
                confirmLabel: BC.T("action/repair", "Repair")
            }, function () {
                jobAction("repair", id, null, BC.T("toast/repairing", "The repair has started"));
            });
            break;
        case "remove":
            ssConfirm({
                title: BC.T("remove/title", "Remove this backup?"),
                text: BC.T("remove/text", "It stops running and its history is cleared. The files already backed up stay on the disk."),
                confirmLabel: BC.T("action/remove", "Remove"),
                danger: true
            }, function () {
                BC.post("system/backup/jobs/remove", { id: id }).then(function () {
                    location.hash = "#jobs";
                    BC.toast(BC.T("toast/removed", "Backup removed"));
                }, BC.fail);
            });
            break;
        case "tool":
            btn.addClass("disabled").find("i").attr("class", "circle notch loading icon");
            BC.post("system/backup/targets/tool", { id: id }).then(function (files) {
                BC.toast(BC.T("toast/tool", "The restore tool is on the disk ({n} systems)", { n: (files || []).length }));
                BC.refresh();
            }, function (e) {
                BC.fail(e);
                BC.refresh();
            });
            break;
        case "open":
            if (typeof ao_module_openPath === "function") {
                ao_module_openPath(btn.attr("data-path"));
            }
            break;
    }
}

$(document).on("click", "[data-act]", function (e) {
    e.stopPropagation();
    var btn = $(this);
    if (btn.prop("disabled") || btn.hasClass("disabled")) {
        return;
    }
    onAction(btn);
});

$(document).on("click", "[data-open-job]", function () {
    location.hash = "#job=" + encodeURIComponent($(this).attr("data-open-job"));
});

$(document).on("click", "tr[data-run]", function () {
    BC.showRun($(this).attr("data-job"), $(this).attr("data-run"));
});

$(document).on("click", "[data-review]", function () {
    var id = $(this).attr("data-review");
    BC.get("system/backup/guard/pending", allParam()).then(function (list) {
        var p = (list || []).filter(function (x) {
            return x.jobId === id;
        })[0];
        if (p) {
            BC.reviewDecision(p);
        } else {
            BC.refresh();
        }
    }, BC.fail);
});

$(document).on("click", "[data-decide]", function () {
    var btn = $(this);
    var d = btn.attr("data-decide");
    var send = function () {
        if (btn.closest("#layer").length) {
            BC.closeLayer();
        }
        BC.post("system/backup/guard/decide", { id: btn.attr("data-id"), decision: d }).then(BC.refresh, BC.fail);
    };
    if (d === "apply") {
        ssConfirm({
            title: BC.T("decide/applyTitle", "Go ahead with these changes?"),
            text: BC.T("decide/applyText", "Only do this if you removed or changed these files on purpose. If they were encrypted or deleted by mistake, the backup would then hold the damaged files too."),
            confirmLabel: BC.T("decide/applyGo", "Go ahead"),
            danger: true
        }, send);
        return;
    }
    send();
});

$(document).on("click", "[data-act=clearActivity]", function () {
    var everyone = !!BC.state.all;
    ssConfirm({
        title: BC.T("activity/clearTitle", "Clear the activity history?"),
        text: everyone ?
            BC.T("activity/clearAllText", "Every finished run of every user is removed from this list. Backups, their snapshots and how each backup is doing stay as they are.") :
            BC.T("activity/clearText", "Every finished run of your backups is removed from this list. Backups, their snapshots and how each backup is doing stay as they are."),
        confirmLabel: BC.T("activity/clearConfirm", "Clear"),
        danger: true
    }, function () {
        BC.post("system/backup/runs/clear", allParam()).then(function (res) {
            BC.toast(BC.T("activity/cleared", "{n} runs cleared", { n: BC.count(res.cleared || 0) }));
            BC.refresh();
        }, BC.fail);
    });
});

$(document).on("click", "#activityFilter [data-filter]", function () {
    BC.state.activityFilter = $(this).attr("data-filter");
    BC.refresh();
});

$(document).on("click", "#layer [data-close]", function () {
    BC.closeLayer();
});

$(document).on("keydown", function (e) {
    // The recovery kit stays until the user says it is saved
    if (e.key === "Escape" && !$("#layer").prop("hidden") && !$("#kitDlg").length) {
        BC.closeLayer();
        W = null;
    }
});

/*
    Start-up
*/
function applyTheme() {
    if (typeof ao_module_getSystemThemeColor === "function") {
        try {
            ao_module_getSystemThemeColor(function (c) {
                document.body.classList.toggle("dark", c !== "whiteTheme");
            });
        } catch (e) {}
    }
    if (typeof ao_module_onThemeChanged === "function") {
        ao_module_onThemeChanged(function (theme) {
            document.body.classList.toggle("dark", theme === "dark");
        });
    }
}

function start() {
    $("#btnNew, #btnNewMobile").on("click", function () {
        BC.openWizard();
    });
    $("#btnNewMobile").attr("title", BC.T("action/new", "New backup"));
    $("#btnMenu").attr("title", BC.T("action/menu", "Menu"));
    $("#btnMenu").on("click", function () {
        $("#app").toggleClass("menu-open");
    });
    $("#scrim, #nav a").on("click", function () {
        $("#app").removeClass("menu-open");
    });
    $("#scopeAll").on("change", function () {
        BC.state.all = this.checked;
        BC.refresh();
    });
    $(window).on("hashchange", BC.refresh);
    // Who the user is decides what the other pages show; the Overview
    // learns it again on every refresh
    $.when(BC.get("system/backup/overview"), BC.loadRemotes()).always(function (o) {
        if (o && typeof o === "object") {
            BC.whoami(o);
        }
        BC.refresh();
    });
}

$(function () {
    applyTheme();
    if (typeof applocale === "undefined" || !applocale) {
        start();
        return;
    }
    applocale.init("locale/backup_center.json", function () {
        applocale.translate();
        start();
    }, start);
});
