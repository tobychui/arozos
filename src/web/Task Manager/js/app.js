/*
    Task Manager - tabs, menus, updates and ending tasks
*/

TM.app = {};

(function () {
    var A = TM.app;
    var info = null;                              //the answer of /system/taskmgr/info
    var tab = TM.load("tab", "processes");
    var compact = TM.load("compact", false);
    var speed = TM.load("speed", "normal");       //high, normal, low, paused
    var topMost = false;
    var SPEEDS = { high: 500, normal: 1000, low: 4000 };
    var fullSize = null;                          //window size before the compact view
    var stillMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

    function byId(id) {
        return document.getElementById(id);
    }

    function view() {
        return compact ? "compact" : tab;
    }

    /*
        Notes in the footer
    */

    var noteTimer = null;

    // note shows a text for a few seconds, or until the next one when it is an
    // error or to be kept
    A.note = function (text, error, keep) {
        var e = byId("note");
        clearTimeout(noteTimer);
        TM.setText(e, text);
        e.title = text;
        e.classList.toggle("error", !!error);
        if (text && !error && !keep) {
            noteTimer = setTimeout(function () { A.note(""); }, 5000);
        }
    };

    /*
        Updates. The next request for samples is sent right after the server
        took the next one, so the graphs never run dry.
    */

    var timers = { perf: null, lists: null, info: null };
    var busy = { perf: false, lists: false };
    var offline = false;

    function answered(ok, err) {
        if (ok && offline) {
            offline = false;
            A.note("");
        } else if (!ok) {
            offline = true;
            A.note(err.message, true);
        }
    }

    function interval() {
        return SPEEDS[speed] || 0;
    }

    // asleep tells that nobody can see the window: another browser tab is in
    // front, or the desktop has minimised it
    function asleep() {
        var frame = null;
        try {
            frame = window.frameElement;
        } catch (e) { /* inside the page of another site */ }
        return document.hidden || (!!frame && frame.getClientRects().length === 0);
    }

    function later(what, f, ms) {
        clearTimeout(timers[what]);
        timers[what] = null;
        if (interval()) {
            timers[what] = setTimeout(function () {
                if (asleep()) {
                    later(what, f, 1000);
                } else {
                    f();
                }
            }, ms);
        }
    }

    function updatePerf() {
        if (busy.perf || !info.host) {
            return;
        }
        busy.perf = true;
        TM.get("perf", { since: TM.perf.seq, fast: speed === "high" }).then(function (data) {
            busy.perf = false;
            var first = !TM.perf.samples.length;
            TM.perf.receive(data);
            if (speed === "paused" && TM.perf.last()) {
                TM.time.frozen = TM.perf.last().t; //asked for with "Refresh now"
            }
            answered(true);
            if (view() === "performance") {
                TM.perf.numbers();
                if (first || !moving()) {
                    TM.perf.draw();
                }
            }
            startMoving(); //in case the window was out of sight
            var s = TM.perf.last(), wait = interval();
            if (s && speed !== "low") {
                wait = s.t + (speed === "high" ? 500 : 1000) + 60 - TM.time.server();
            }
            later("perf", updatePerf, first ? 350 : Math.min(Math.max(wait, 150), 4000));
        }).catch(function (err) {
            busy.perf = false;
            answered(false, err);
            later("perf", updatePerf, 3000);
        });
    }

    function updateLists() {
        if (busy.lists || view() === "performance") {
            return;
        }
        busy.lists = true;
        TM.get("processes").then(function (data) {
            busy.lists = false;
            TM.lists.receive(data);
            TM.lists.show(view());
            answered(true);
            if (data.hostError) {
                A.note(TM.T("error/host", "The processes of the host cannot be read") + ": " + data.hostError, true);
            }
            A.updateEnd();
            later("lists", updateLists, interval());
        }).catch(function (err) {
            busy.lists = false;
            answered(false, err);
            later("lists", updateLists, 3000);
        });
    }

    // refresh asks for everything now
    function refresh() {
        clearTimeout(timers.perf);
        clearTimeout(timers.lists);
        updatePerf();
        updateLists();
    }

    // updateInfo notices disks and adapters that come and go
    function updateInfo() {
        TM.get("info").then(function (data) {
            info = data;
            if (data.facts) {
                TM.perf.setFacts(data.facts);
                memoryTotal();
            }
        }).catch(function () { /* the other requests tell about it */ }).then(function () {
            later("info", updateInfo, 15000);
        });
    }

    function memoryTotal() {
        var s = TM.perf.last();
        TM.lists.memoryTotal = s ? s.memory.total : info.facts ? info.facts.memory.installed : 0;
    }

    function setSpeed(to) {
        speed = to;
        TM.save("speed", to);
        TM.time.freeze(to === "paused");
        delayFor();
        if (to === "paused") {
            clearTimeout(timers.perf);
            clearTimeout(timers.lists);
            A.note(TM.T("note/paused", "Updates are paused"), false, true);
        } else {
            A.note("");
            refresh();
        }
    }

    // delayFor sets how far the graphs stay behind: one sample and the time
    // it takes to get here
    function delayFor() {
        TM.time.delay = speed === "high" ? 850 : speed === "low" ? 5100 : 1400;
    }

    /*
        Moving graphs
    */

    function moving() {
        return !stillMotion.matches && speed !== "paused" && !asleep() && view() === "performance";
    }

    var frame = 0;

    function animate() {
        frame = 0;
        if (moving()) {
            TM.perf.draw();
            frame = requestAnimationFrame(animate);
        }
    }

    function startMoving() {
        if (!frame && moving()) {
            frame = requestAnimationFrame(animate);
        }
    }

    /*
        Tabs and the compact view
    */

    function showTab(name) {
        tab = name;
        TM.save("tab", name);
        arrange();
    }

    function arrange() {
        var now = view();
        document.body.classList.toggle("compact", compact);
        document.querySelectorAll("[data-page]").forEach(function (p) { p.hidden = p.dataset.page !== now; });
        document.querySelectorAll("[data-tab]").forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.tab === tab)); });
        byId("filterBox").hidden = now === "performance";
        byId("btnEnd").hidden = now === "performance";
        TM.setText(byId("moreLabel"), compact ? TM.T("action/more", "More details") : TM.T("action/fewer", "Fewer details"));
        TM.lists.show(now);
        A.updateEnd();
        if (now === "performance") {
            TM.perf.numbers();
            TM.perf.draw();
            startMoving();
        }
        if (interval()) {
            updateLists();
        } else if (now !== "performance" && !TM.lists.data) {
            updateLists();
        }
    }

    function setCompact(on) {
        compact = on;
        TM.save("compact", on);
        if (on) {
            fullSize = [window.innerWidth, window.innerHeight];
        }
        resizeWindow();
        arrange();
    }

    function resizeWindow() {
        if (typeof ao_module_virtualDesktop === "undefined" || !ao_module_virtualDesktop) {
            return;
        }
        if (compact) {
            ao_module_setWindowSize(400, 380);
        } else if (fullSize) {
            ao_module_setWindowSize(fullSize[0] + 6, fullSize[1] + 33); //with the frame and the title bar
        } else {
            ao_module_setWindowSize(820, 640);
        }
    }

    /*
        Ending scripts
    */

    A.updateEnd = function () {
        var row = TM.lists.current(view());
        var can = !!row && row.ids && row.ids.length > 0 && !row.dim;
        byId("btnEnd").disabled = !can;
        byId("btnEnd").title = row && (row.type === "host" || row.type === "hosts") ?
            TM.T("tip/host_readonly", "Processes of the host can only be looked at") : "";
    };

    // end stops the scripts of a row. The Details tab asks first, as it is
    // about single processes and easy to miss the row there.
    A.end = function (row) {
        if (!row || !row.ids || !row.ids.length || row.dim) {
            return;
        }
        if (view() !== "details" && row.type !== "user") {
            stop(row);
            return;
        }
        ssConfirm({
            title: TM.T("end/title", "Do you want to end {name}?", { name: row.name }),
            text: TM.T("end/text", "What the script was doing is cut off, and data it had not saved is lost."),
            confirmLabel: TM.T("action/end", "End task"), danger: true
        }, function () { stop(row); });
    };

    function stop(row) {
        row.ids.forEach(function (id) { TM.lists.ending[id] = true; });
        TM.lists.show(view());
        A.updateEnd();
        TM.stop(row.ids).then(function (result) {
            result.failed.forEach(function (id) { delete TM.lists.ending[id]; });
            if (result.stopped) {
                A.note(TM.T("note/ended", "Ended {name}", { name: row.name }));
            } else {
                A.note(TM.T("note/gone", "{name} had already ended", { name: row.name }));
            }
        }).catch(function (err) {
            row.ids.forEach(function (id) { delete TM.lists.ending[id]; });
            A.note(TM.T("error/end", "Cannot end {name}", { name: row.name }) + ": " + err.message, true);
        }).then(function () {
            setTimeout(function () {
                busy.lists = false;
                updateLists();
            }, 250);
        });
    }

    A.copy = function (text) {
        var done = function () { A.note(TM.T("note/copied", "Copied")); };
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).then(done, function () { });
            return;
        }
        var t = TM.make("textarea");
        t.value = text;
        t.style.cssText = "position:fixed;left:-999px";
        document.body.appendChild(t);
        t.select();
        document.execCommand("copy");
        t.remove();
        done();
    };

    /*
        Menus
    */

    A.rowMenu = function (name, row, x, y) {
        var items = [];
        if (row.children && name !== "compact") {
            items.push({
                label: row.open ? TM.T("action/collapse", "Collapse") : TM.T("action/expand", "Expand"),
                action: function () { TM.lists.tables[name].options.onOpen(row); }
            });
        }
        items.push({
            label: TM.T("action/end", "End task"), disabled: !row.ids || !row.ids.length || row.dim, hint: TM.T("key/delete", "Del"),
            action: function () { A.end(row); }
        });
        if (name !== "details" && name !== "compact" && !row.children) {
            items.push("-", {
                label: TM.T("action/details", "Go to details"),
                action: function () {
                    setFilter("");
                    showTab("details");
                    TM.lists.tables.details.reveal(row.key);
                }
            });
        }
        if (row.command) {
            items.push("-", {
                label: TM.T("action/copy_command", "Copy command line"),
                action: function () { A.copy(row.command); }
            });
        }
        TM.menu(items, x, y);
    };

    var menus = {
        file: function () {
            return [{ label: TM.T("menu/exit", "Exit"), action: function () { ao_module_close(); } }];
        },
        options: function () {
            return [
                {
                    label: TM.T("menu/topmost", "Always on top"), checked: topMost, disabled: !ao_module_virtualDesktop,
                    action: function () {
                        topMost = !topMost;
                        (topMost ? ao_module_setTopMost : ao_module_unsetTopMost)();
                    }
                },
                {
                    label: TM.T("menu/percore", "Show logical processors"), checked: TM.perf.perCore, disabled: !info.host,
                    action: function () {
                        TM.perf.perCore = !TM.perf.perCore;
                        TM.save("percore", TM.perf.perCore);
                        TM.perf.choose(TM.perf.chosen);
                    }
                }
            ];
        },
        view: function () {
            var name = view(), foldable = name === "processes" || name === "users";
            var rate = function (id, label) {
                return { label: label, radio: true, checked: speed === id, action: function () { setSpeed(id); } };
            };
            return [
                { label: TM.T("menu/refresh", "Refresh now"), hint: "F5", action: refresh },
                {
                    label: TM.T("menu/speed", "Update speed"), items: [
                        rate("high", TM.T("speed/high", "High")), rate("normal", TM.T("speed/normal", "Normal")),
                        rate("low", TM.T("speed/low", "Low")), rate("paused", TM.T("speed/paused", "Paused"))
                    ]
                },
                "-",
                {
                    label: TM.T("menu/group", "Group by type"), checked: TM.lists.grouped, disabled: name !== "processes" && name !== "details",
                    action: function () {
                        TM.lists.grouped = !TM.lists.grouped;
                        TM.save("grouped", TM.lists.grouped);
                        TM.lists.show(name);
                    }
                },
                { label: TM.T("menu/expand", "Expand all"), disabled: !foldable, action: function () { TM.lists.expandAll(name, true); } },
                { label: TM.T("menu/collapse", "Collapse all"), disabled: !foldable, action: function () { TM.lists.expandAll(name, false); } }
            ];
        }
    };

    function openMenu(button) {
        var box = button.getBoundingClientRect();
        TM.menu(menus[button.dataset.menu](), box.left, box.bottom, function () { button.classList.remove("open"); });
        button.classList.add("open");
    }

    function setFilter(text) {
        byId("filter").value = text;
        TM.lists.filter = text.trim().toLowerCase();
        TM.lists.show(view());
    }

    /*
        Start
    */

    function listen() {
        document.querySelectorAll("[data-menu]").forEach(function (b) {
            b.addEventListener("click", function () {
                if (b.classList.contains("open")) {
                    TM.closeMenu();
                } else {
                    openMenu(b);
                }
            });
            b.addEventListener("mouseenter", function () {
                if (document.querySelector("[data-menu].open") && !b.classList.contains("open")) {
                    openMenu(b);
                }
            });
        });
        document.querySelectorAll("[data-tab]").forEach(function (b) {
            b.addEventListener("click", function () { showTab(b.dataset.tab); });
        });
        byId("filter").addEventListener("input", function () { setFilter(byId("filter").value); });
        byId("btnMore").addEventListener("click", function () { setCompact(!compact); });
        byId("btnEnd").addEventListener("click", function () { A.end(TM.lists.current(view())); });
        document.addEventListener("keydown", function (e) {
            if (e.key === "F5" && !e.ctrlKey) {
                e.preventDefault();
                refresh();
            } else if (e.key === "Delete" && e.target.tagName !== "INPUT") {
                A.end(TM.lists.current(view()));
            } else if (e.key.toLowerCase() === "f" && (e.ctrlKey || e.metaKey) && view() !== "performance" && !compact) {
                e.preventDefault();
                byId("filter").select();
            } else if (e.key === "Escape" && e.target === byId("filter")) {
                setFilter("");
            }
        });
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden && interval()) {
                refresh();
                updateInfo();
                startMoving();
            }
        });
        window.addEventListener("resize", function () {
            if (view() === "performance") {
                TM.perf.draw();
            }
        });
    }

    function start() {
        TM.get("info").then(function (data) {
            info = data;
            document.querySelector("[data-tab=users]").hidden = !data.isAdmin;
            document.querySelector("[data-tab=performance]").hidden = !data.host;
            if ((tab === "users" && !data.isAdmin) || (tab === "performance" && !data.host) || !document.querySelector("[data-tab='" + tab + "']")) {
                tab = "processes";
            }
            TM.lists.build(data);
            listen();
            delayFor();
            if (data.facts) {
                TM.perf.setFacts(data.facts);
            }
            memoryTotal();
            if (compact) {
                resizeWindow();
            }
            arrange();
            if (speed === "paused") {
                speed = "normal"; //nobody wants to open an empty window
            }
            updatePerf();
            updateLists();
            later("info", updateInfo, 15000);
        }).catch(function (err) {
            A.note(err.message, true);
            setTimeout(start, 3000);
        });
    }

    function theme(dark) {
        document.body.classList.toggle("dark", dark);
        if (typeof ao_module_setWindowTheme === "function") {
            ao_module_setWindowTheme(dark ? "dark" : "white");
        }
        TM.perf.themeChanged();
    }

    $(document).ready(function () {
        ao_module_getSystemThemeColor(function (c) { theme(c === "darkTheme"); });
        ao_module_onThemeChanged(function (c) { theme(c === "dark"); });
        applocale.init("locale/taskmgr.json", function () {
            applocale.translate();
            document.title = TM.T("app/title", "Task Manager");
            start();
        }, start);
    });
})();
