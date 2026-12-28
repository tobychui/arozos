/*
    Unit Tester - the page

    Groups on the left, tests in the middle, the chosen test on the right.
*/

(function () {
    var T = UT.T, el = UT.el, R = UT.runner;

    var tests = [];
    var rows = {}; //test id -> its row in the list
    var group = "all"; //"all", "suite" or "suite/group", or "console"
    var filter = ""; //a state, "" for all
    var search = "";
    var chosen = null;
    var tab = "result";
    var running = []; //tests of the current or last run
    var lastRun = null; //what R.start answered
    var stopping = false;
    var sources = {}; //script -> its text

    function $id(id) {
        return document.getElementById(id);
    }

    var SUITES = [
        { id: "agi", label: ["suite/agi", "AGI functions"], split: true },
        { id: "ao_backend", label: ["suite/backend", "ao_backend"] },
        { id: "websocket", label: ["suite/websocket", "WebSocket"] },
        { id: "errors", label: ["suite/errors", "Error reports"] }
    ];

    function suiteLabel(id) {
        var suite = SUITES.filter(function (s) { return s.id === id; })[0];
        return T(suite.label[0], suite.label[1]);
    }

    function groupLabel(test) {
        return test.suite === "agi" ? test.group : suiteLabel(test.suite);
    }

    function keyOf(test) {
        return test.suite === "agi" ? "agi/" + test.group : test.suite;
    }

    function inGroup(test) {
        return group === "all" || group === test.suite || group === keyOf(test);
    }

    function count(list, state) {
        return list.filter(function (t) { return t.state === state; }).length;
    }

    /*
        Groups
    */

    function drawSide() {
        var side = $id("side");
        var scroll = side.scrollTop, across = side.scrollLeft;
        side.textContent = "";

        function item(key, label, list) {
            var badge = null;
            if (list) {
                var failed = count(list, "failed");
                var passed = count(list, "passed");
                badge = failed > 0 ? el("span", "n failed", failed)
                    : el("span", "n" + (passed > 0 && passed + count(list, "skipped") === list.length ? " passed" : ""), list.length);
                badge.title = failed > 0 ? T("side/failed", "{n} failed", { n: failed }) : "";
            }
            var button = UT.button(key === group ? "on" : "", "", null, function () { choose(key); });
            button.appendChild(el("span", "name", label));
            if (badge) {
                button.appendChild(badge);
            }
            if (key === group) {
                button.setAttribute("aria-current", "true");
            }
            side.appendChild(button);
        }

        item("all", T("side/all", "All tests"), tests);
        side.appendChild(el("h2", "", T("suite/agi", "AGI functions")));
        var seen = {};
        tests.forEach(function (test) {
            if (test.suite === "agi" && !seen[test.group]) {
                seen[test.group] = true;
                item(keyOf(test), test.group, tests.filter(function (t) { return keyOf(t) === keyOf(test); }));
            }
        });
        side.appendChild(el("h2", "", T("side/browser", "From the browser")));
        SUITES.slice(1).forEach(function (suite) {
            item(suite.id, suiteLabel(suite.id), tests.filter(function (t) { return t.suite === suite.id; }));
        });
        side.appendChild(el("h2", "", T("side/tools", "Tools")));
        item("console", T("console/title", "WebSocket console"));
        side.scrollTop = scroll;
        side.scrollLeft = across;
    }

    function choose(key) {
        group = key;
        filter = "";
        var isConsole = key === "console";
        $id("consolePage").hidden = !isConsole;
        $id("testPage").hidden = isConsole;
        $id("detail").hidden = isConsole;
        document.body.classList.remove("reading");
        drawSide();
        if (isConsole) {
            UT.console.show();
            return;
        }
        drawList();
        drawBar();
    }

    /*
        Toolbar, counts and the line at the bottom
    */

    function shownTests() {
        return tests.filter(inGroup);
    }

    function visible(test) {
        if (!inGroup(test) || (filter && test.state !== filter)) {
            return false;
        }
        var words = search.toLowerCase().split(/\s+/);
        var text = (test.name + " " + test.desc + " " + groupLabel(test)).toLowerCase();
        return words.every(function (word) { return text.indexOf(word) >= 0; });
    }

    function drawBar() {
        var run = $id("btnRun"), failed = $id("btnFailed"), clear = $id("btnClear");
        var list = shownTests();
        run.textContent = "";
        run.disabled = R.running ? stopping : list.length === 0;
        run.className = "btn " + (R.running ? "stop" : "primary");
        run.appendChild(UT.icon(R.running ? "stop" : "play"));
        run.appendChild(document.createTextNode(R.running ? T("action/stop", "Stop")
            : group === "all" ? T("action/run_all", "Run all") : T("action/run_group", "Run group")));
        failed.textContent = T("action/run_failed", "Run failed");
        failed.disabled = R.running || count(list, "failed") === 0;
        clear.textContent = T("action/clear", "Clear");
        clear.disabled = R.running || !tests.some(function (t) { return t.state !== "idle"; });
        document.body.classList.toggle("busy", R.running);
        drawCounts(list);
        drawFoot();
    }

    function drawCounts(list) {
        var n = { passed: count(list, "passed"), failed: count(list, "failed"), skipped: count(list, "skipped") };
        var done = n.passed + n.failed + n.skipped;
        var bar = $id("progress");
        bar.setAttribute("aria-valuemax", list.length);
        bar.setAttribute("aria-valuenow", done);
        ["passed", "failed", "skipped"].forEach(function (state) {
            bar.querySelector("." + state).style.width = list.length ? n[state] / list.length * 100 + "%" : "0";
        });

        var box = $id("counts");
        box.textContent = "";
        function chip(state, amount, label) {
            var button = UT.button(state + (amount > 0 ? " some" : "") + (filter === state ? " on" : ""), "", null, function () {
                filter = filter === state ? "" : state;
                drawCounts(shownTests());
                drawList();
            });
            button.appendChild(el("b", "", amount));
            button.appendChild(document.createTextNode(" " + label));
            button.setAttribute("aria-pressed", filter === state);
            box.appendChild(button);
        }
        chip("", list.length, T("count/total", "tests"));
        chip("passed", n.passed, T("count/passed", "passed"));
        chip("failed", n.failed, T("count/failed", "failed"));
        chip("skipped", n.skipped, T("count/skipped", "skipped"));
        if (lastRun && !R.running) {
            box.appendChild(el("span", "time", UT.time(lastRun.ms)));
        }
    }

    function drawFoot() {
        var foot = $id("foot");
        foot.textContent = "";
        if (R.running) {
            var done = running.filter(function (t) { return t.result; }).length;
            foot.textContent = done === running.length ? T("foot/cleaning", "Cleaning up...")
                : T("foot/running", "{done} of {total} done", { done: done, total: running.length });
            return;
        }
        if (!lastRun) {
            foot.textContent = T("foot/idle", "Tests work in a temporary folder of their own and remove it when they are done.");
            return;
        }
        var left = lastRun.left.slice();
        running.forEach(function (test) {
            left = left.concat(test.result && test.result.left || []);
        });
        if (left.length > 0) {
            foot.appendChild(el("span", "bad", UT.icon("cross")));
            foot.appendChild(el("span", "", T("foot/left", "Could not be removed: {list}", { list: left.join(", ") })));
        } else {
            foot.appendChild(el("span", "ok", UT.icon("check")));
            foot.appendChild(el("span", "", lastRun.stopped ? T("foot/stopped", "Stopped. Everything the tests made was removed.")
                : T("foot/clean", "Everything the tests made was removed.")));
        }
        foot.appendChild(el("span", "grow"));
        var copy = UT.button("btn", T("action/report", "Copy report"), "copy", function () {
            UT.copy(report()).then(function () {
                copy.lastChild.textContent = T("action/copied", "Copied");
            }, function () {
                copy.lastChild.textContent = T("action/copy_failed", "Could not copy");
            });
        });
        foot.appendChild(copy);
    }

    // report is the last results as text, for a bug report
    function report() {
        var ran = tests.filter(function (t) { return t.result; });
        var lines = ["ArozOS Unit Tester, " + UT.version + ", " + new Date().toISOString(),
            count(ran, "passed") + " passed, " + count(ran, "failed") + " failed, " + count(ran, "skipped") + " skipped", ""];
        ran.forEach(function (test) {
            var r = test.result;
            lines.push(test.state.toUpperCase() + "  " + test.name + "  (" + Math.round(r.ms) + " ms)");
            (r.checks || []).forEach(function (c) {
                if (!c.ok) {
                    lines.push("    " + c.label, "        expected: " + c.expected, "        actual:   " + c.actual);
                }
            });
            if (r.error) {
                lines.push("    " + r.error.name + ": " + r.error.message);
            }
            if (r.reason) {
                lines.push("    " + r.reason);
            }
            (r.left || []).forEach(function (item) { lines.push("    not removed: " + item); });
        });
        return lines.join("\n");
    }

    /*
        List
    */

    function drawList() {
        var list = $id("list");
        list.textContent = "";
        rows = {};
        var heading = null;
        tests.filter(visible).forEach(function (test) {
            if (heading !== keyOf(test)) {
                heading = keyOf(test);
                list.appendChild(el("h3", "", groupLabel(test)));
            }
            list.appendChild(makeRow(test));
        });
        if (!heading) {
            list.appendChild(el("div", "empty", search ? T("empty/search", "No test matches the search")
                : filter ? T("empty/filter", "No test with this result") : T("empty/none", "There are no tests")));
        }
    }

    function makeRow(test) {
        var row = el("div", "row" + (test === chosen ? " on" : ""));
        row.tabIndex = 0;
        row.dataset.id = test.id;
        row.onclick = function () { open(test); };
        rows[test.id] = row;
        fillRow(test);
        return row;
    }

    function stateLabel(state) {
        return {
            idle: T("state/idle", "Not run"),
            waiting: T("state/waiting", "Waiting"),
            running: T("state/running", "Running"),
            passed: T("state/passed", "Passed"),
            failed: T("state/failed", "Failed"),
            skipped: T("state/skipped", "Skipped")
        }[state];
    }

    function fillRow(test) {
        var row = rows[test.id];
        if (!row) {
            return;
        }
        row.textContent = "";
        var icon = UT.stateIcon(test.state);
        icon.title = stateLabel(test.state);
        row.appendChild(icon);
        row.appendChild(el("div", "what", el("div", "name", test.name), el("div", "desc", test.desc)));
        row.setAttribute("aria-label", test.name + ", " + stateLabel(test.state));
        if (test.result) {
            row.appendChild(el("span", "took " + test.state, test.state === "skipped" ? stateLabel("skipped") : UT.time(test.result.ms)));
        }
        var play = UT.iconButton("play", T("action/run", "Run"), "play", function (e) {
            e.stopPropagation();
            open(test);
            start([test]);
        });
        play.tabIndex = -1;
        row.appendChild(play);
    }

    /*
        Details
    */

    function open(test) {
        if (chosen && rows[chosen.id]) {
            rows[chosen.id].classList.remove("on");
        }
        chosen = test;
        if (rows[test.id]) {
            rows[test.id].classList.add("on");
        }
        document.body.classList.add("reading");
        drawDetail();
    }

    var NEEDS = {
        admin: ["needs/admin", "Needs an administrator"],
        ffmpeg: ["needs/ffmpeg", "Needs ffmpeg on the server"],
        cnn: ["needs/cnn", "Needs an image recognition server"],
        mcp: ["needs/mcp", "Needs an MCP server"],
        notification: ["needs/notification", "Sends you a notification"]
    };

    function drawDetail() {
        var box = $id("detail");
        box.textContent = "";
        if (!chosen) {
            box.appendChild(el("div", "empty", T("detail/none", "Choose a test to see what it checked")));
            return;
        }
        var test = chosen;
        var play = UT.iconButton("icon", T("action/run", "Run"), "play", function () { start([test]); });
        play.disabled = R.running;
        var tabs = el("div", "tabs");
        [["result", T("detail/result", "Result")], ["source", T("detail/source", "Source")]].forEach(function (item) {
            tabs.appendChild(UT.button(tab === item[0] ? "on" : "", item[1], null, function () {
                tab = item[0];
                drawDetail();
            }));
        });
        var needs = test.needs.map(function (need) {
            return NEEDS[need] ? T(NEEDS[need][0], NEEDS[need][1]) : need;
        }).join(", ");
        box.appendChild(el("div", "head",
            el("div", "title",
                UT.iconButton("icon back", T("action/back", "Back to the list"), "back", function () {
                    document.body.classList.remove("reading");
                }),
                el("h1", "", test.name), play),
            el("p", "about", test.desc),
            needs ? el("p", "needs", needs) : null,
            tabs));
        var body = el("div", "body");
        box.appendChild(body);
        if (tab === "source") {
            drawSource(body, test);
        } else {
            drawResult(body, test);
        }
    }

    function drawResult(body, test) {
        var r = test.result;
        body.appendChild(el("div", "verdict", UT.stateIcon(test.state), stateLabel(test.state),
            r ? el("small", "", UT.time(r.ms)) : null));
        if (!r) {
            return;
        }
        var broken = (r.checks || []).filter(function (c) { return !c.ok; })[0];
        if (broken) {
            var facts = broken.expected === undefined ? null : el("dl", "",
                el("dt", "", T("detail/expected", "Expected")), el("dd", "", broken.expected),
                el("dt", "", T("detail/actual", "Actual")), el("dd", "", broken.actual));
            body.appendChild(el("div", "box failed", el("strong", "", broken.label), facts));
        }
        if (r.error) {
            var stack = r.error.stack && r.error.stack.indexOf("\n") >= 0 ? el("dl", "",
                el("dt", "", T("detail/stack", "Stack")), el("dd", "", r.error.stack)) : null;
            body.appendChild(el("div", "box failed", el("strong", "", r.error.name), r.error.message, stack));
        }
        if (r.reason) {
            body.appendChild(el("div", "box skipped", r.reason));
        }
        if (r.checks && r.checks.length > 0) {
            var checks = el("ul", "checks");
            r.checks.forEach(function (c) {
                checks.appendChild(el("li", c.ok ? "" : "failed", UT.icon(c.ok ? "check" : "cross"), el("span", "", c.label)));
            });
            body.appendChild(el("h4", "", T("detail/checks", "Checks")));
            body.appendChild(checks);
        }
        if (r.response !== undefined) {
            body.appendChild(el("h4", "", T("detail/response", "Response")));
            body.appendChild(el("pre", "text", r.response || T("detail/no_response", "The script sent nothing")));
        }
        if (r.log && r.log.length > 0) {
            body.appendChild(el("h4", "", T("detail/log", "Log")));
            body.appendChild(el("pre", "text", r.log.join("\n")));
        }
        var gone = (r.cleaned || []).length + (r.left || []).length;
        if (gone > 0) {
            var items = el("ul", "gone");
            (r.left || []).forEach(function (item) {
                items.appendChild(el("li", "failed", UT.icon("cross"), el("span", "", item)));
            });
            (r.cleaned || []).forEach(function (item) {
                items.appendChild(el("li", "", UT.icon("check"), el("span", "", item)));
            });
            body.appendChild(el("h4", "", r.left && r.left.length > 0 ? T("detail/left", "Not everything could be removed") : T("detail/cleaned", "Removed afterwards")));
            body.appendChild(items);
        }
    }

    function drawSource(body, test) {
        function show(title, text) {
            var pre = el("pre", "source");
            text.replace(/\s+$/, "").split("\n").forEach(function (line) {
                pre.appendChild(el("span", "", line.replace(/\r$/, "")));
            });
            body.appendChild(el("h4", "", title));
            body.appendChild(pre);
        }
        if (test.code) {
            //A function of suites.js: without the indentation it has there
            var indent = /\n( *)\}$/.exec(test.code);
            show("js/suites.js", indent ? test.code.split("\n" + indent[1]).join("\n") : test.code);
        }
        if (!test.source) {
            return;
        }
        if (sources[test.source] !== undefined) {
            show(test.source, sources[test.source]);
            return;
        }
        $.ajax({ url: test.source, dataType: "text", cache: false }).done(function (text) {
            sources[test.source] = text;
            if (chosen === test && tab === "source") {
                show(test.source, text);
            }
        }).fail(function () {
            body.appendChild(el("div", "empty", T("error/offline", "The server cannot be reached")));
        });
    }

    /*
        Running
    */

    function start(list) {
        if (R.running || list.length === 0) {
            return;
        }
        running = list;
        tab = "result";
        var redraw = null;
        var again = R.start(list, {
            change: function (test) {
                fillRow(test);
                if (test === chosen) {
                    drawDetail();
                }
                //Many tests end in the same moment, once is enough
                redraw = redraw || requestAnimationFrame(function () {
                    redraw = null;
                    drawSide();
                    drawBar();
                });
            }
        });
        drawBar();
        again.then(function (out) {
            lastRun = out;
            stopping = false;
            drawSide();
            drawBar();
            if (filter) {
                drawList();
            }
            var failed = list.filter(function (t) { return t.state === "failed"; })[0];
            if (failed && (!chosen || chosen.state !== "failed") && window.innerWidth > 1000) {
                open(failed);
            } else if (chosen) {
                drawDetail();
            }
        });
    }

    function clear() {
        tests.forEach(function (test) {
            test.state = "idle";
            test.result = null;
        });
        lastRun = null;
        filter = "";
        drawSide();
        drawBar();
        drawList();
        drawDetail();
    }

    /*
        Start
    */

    function listen() {
        $id("btnRun").onclick = function () {
            if (R.running) {
                stopping = true;
                R.stop();
                drawBar();
            } else {
                start(shownTests());
            }
        };
        $id("btnFailed").onclick = function () {
            start(shownTests().filter(function (t) { return t.state === "failed"; }));
        };
        $id("btnClear").onclick = clear;
        $id("search").oninput = function () {
            search = this.value.trim();
            drawList();
        };
        $id("list").onkeydown = function (e) {
            var row = e.target.closest(".row");
            if (!row) {
                return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                var all = Array.prototype.slice.call(this.querySelectorAll(".row"));
                var next = all[all.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)];
                if (next) {
                    next.focus();
                    if (window.innerWidth > 1000) {
                        open(tests[next.dataset.id]);
                    }
                }
                e.preventDefault();
            } else if (e.key === "Enter" && e.target === row) {
                open(tests[row.dataset.id]);
            }
        };
        window.addEventListener("keydown", function (e) {
            if (e.key === "Escape") {
                document.body.classList.remove("reading");
            }
        });
    }

    function theme(dark) {
        document.body.classList.toggle("dark", dark);
        document.querySelector("meta[name=theme-color]").content = dark ? "#17191c" : "#f6f7f9";
        if (typeof ao_module_setWindowTheme === "function") {
            ao_module_setWindowTheme(dark ? "dark" : "white");
        }
    }

    function load() {
        document.title = T("app/title", "Unit Tester");
        var box = $id("search");
        box.placeholder = T("search", "Search tests");
        box.setAttribute("aria-label", box.placeholder);
        drawDetail();
        drawBar();
        UT.suites.load().then(function (list) {
            //Scripts of a group belong together, in the order of the first one
            var order = [];
            list.forEach(function (t) {
                if (order.indexOf(keyOf(t)) < 0) {
                    order.push(keyOf(t));
                }
            });
            tests = [];
            order.forEach(function (key) {
                tests = tests.concat(list.filter(function (t) { return keyOf(t) === key; }));
            });
            tests.forEach(function (t, i) { t.id = i; });
            choose(group);
        }).catch(function (e) {
            var messages = { offline: T("error/offline", "The server cannot be reached") };
            $id("list").textContent = "";
            $id("list").appendChild(el("div", "empty", T("error/list", "The tests could not be loaded"), el("br"), messages[e.message] || e.message, el("br"), el("br"),
                UT.button("btn", T("action/retry", "Try again"), null, load)));
        });
    }

    $(document).ready(function () {
        ao_module_getSystemThemeColor(function (c) { theme(c === "darkTheme"); });
        ao_module_onThemeChanged(function (c) { theme(c === "dark"); });
        listen();
        applocale.init("locale/unittest.json", function () {
            applocale.translate();
            load();
        }, load);
    });
})();
