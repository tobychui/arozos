/*
    Task Manager - the Processes, Users, Details and compact lists

    All four show the same answer of /system/taskmgr/processes: the AGI scripts
    that run now and, for administrators, the processes of the host. Scripts can
    be ended here, host processes are only shown.

    Most scripts end within milliseconds, so Processes and Details also show the
    last run of those that ended a few seconds ago, greyed out.
*/

TM.lists = {
    data: null,       //the last answer
    logical: 1,
    memoryTotal: 0,
    filter: "",
    open: {},         //keys of opened parents
    grouped: TM.load("grouped", true),
    ending: {},       //execIDs that were just asked to stop
    tables: {}
};

(function () {
    var L = TM.lists;

    /*
        Rows
    */

    function kindName(kind) {
        switch (kind) {
            case "app": return TM.T("kind/app", "WebApp script");
            case "api": return TM.T("kind/api", "API request");
            case "serverless": return TM.T("kind/serverless", "Serverless");
            case "scheduled": return TM.T("kind/scheduled", "Scheduled task");
            case "job": return TM.T("kind/job", "Cluster job");
        }
        return kind;
    }

    function scriptRow(s) {
        var name = s.scriptFile;
        if (!name || name === "." || name.charAt(0) === "<") {
            name = TM.T("script/unnamed", "Script sent with a request");
        }
        var stopping = s.stopping || !!L.ending[s.execID];
        return {
            key: "s:" + s.execID, type: "script", name: name, icon: s.appIcon ? "../" + s.appIcon : "img/script.svg",
            app: s.app, ids: [s.execID], pid: s.id, user: s.username, kind: kindName(s.kind), cpu: s.cpu, cpuTime: s.cpuTime,
            memory: -1, threads: -1, handles: -1, started: s.startTime * 1000, status: stopping ? "stopping" : "running", dim: stopping,
            command: (s.app ? s.app + "/" : "") + s.scriptFile
        };
    }

    function finishedRow(s) {
        return Object.assign(scriptRow(s), {
            key: "f:" + [s.app, s.scriptFile, s.username, s.kind].join("\n"), ids: [], cpu: -1, started: Infinity, ran: s.duration || 0,
            status: "finished", dim: true
        });
    }

    function hostRow(p) {
        return {
            key: "p:" + p.pid + ":" + p.started, type: "host", name: p.description || p.name, file: p.name, icon: "img/process.svg",
            pid: p.pid, user: p.user, kind: TM.T("kind/host", "Host process"), cpu: p.cpu, cpuTime: p.cpuTime, memory: p.memory,
            threads: p.threads, handles: p.handles || -1, started: p.started, self: p.self,
            status: p.suspended ? "suspended" : p.state === "Z" ? "zombie" : "running", command: p.command || ""
        };
    }

    // parentRow adds up its children
    function parentRow(key, name, icon, children, type) {
        var row = {
            key: key, type: type, name: name, icon: icon, children: children, ids: [], cpu: -1, cpuTime: -1, memory: -1,
            open: L.open[key] === undefined ? type === "app" : L.open[key], //the scripts of an app are few and what one looks for
            threads: -1, handles: -1, pid: "", user: "", kind: "", started: Infinity, status: "", command: ""
        };
        var users = {};
        children.forEach(function (c) {
            row.ids = row.ids.concat(c.ids || []);
            ["cpu", "cpuTime", "memory", "threads", "handles"].forEach(function (f) {
                if (c[f] >= 0) {
                    row[f] = Math.max(row[f], 0) + c[f];
                }
            });
            row.started = Math.min(row.started, c.started);
            users[c.user] = true;
        });
        users = Object.keys(users);
        row.user = users.length === 1 ? users[0] : "";
        row.count = children.length;
        row.dim = children.every(function (c) { return c.dim; });
        if (row.dim) {
            row.status = children.every(function (c) { return c.status === "finished"; }) ? "finished" : "stopping";
        }
        return row;
    }

    function matches(row) {
        if (!L.filter) {
            return true;
        }
        var text = [row.name, row.file, row.app, row.user, row.pid, row.command].join("\n").toLowerCase();
        return text.indexOf(L.filter) >= 0;
    }

    function rows(list, make) {
        return (list || []).map(make).filter(matches);
    }

    // scriptRows returns the running scripts, followed by those that have just
    // ended and do not run again already
    function scriptRows() {
        var same = function (s) { return [s.app, s.scriptFile, s.username, s.kind].join("\n"); };
        var running = {};
        L.data.scripts.forEach(function (s) { running[same(s)] = true; });
        return rows(L.data.scripts, scriptRow).concat(rows((L.data.finished || []).filter(function (s) { return !running[same(s)]; }), finishedRow));
    }

    /*
        Columns
    */

    function statusText(row) {
        switch (row.status) {
            case "stopping": return TM.T("status/stopping", "Stopping");
            case "suspended": return TM.T("status/suspended", "Suspended");
            case "zombie": return TM.T("status/zombie", "Zombie");
            case "running": return TM.T("status/running", "Running");
            case "finished": return TM.T("status/finished", "Finished");
        }
        return "";
    }

    function heat(share) {
        var steps = [0.1, 1, 5, 15, 35, 60];
        for (var i = 0; i < steps.length; i++) {
            if (share < steps[i]) {
                return i;
            }
        }
        return steps.length;
    }

    function cpuText(v) {
        return v < 0 ? "–" : TM.number(v, v < 0.05 ? 0 : 1) + "%";
    }

    function duration(row) {
        if (row.ran !== undefined) {
            return row.ran < 1000 ? TM.number(row.ran) + " ms" : TM.number(row.ran / 1000, 1) + " s";
        }
        if (!isFinite(row.started) || row.started <= 0) {
            return "–";
        }
        return TM.clock((L.data.now - row.started) / 1000);
    }

    // column returns a column by its ID. brief is for lists where the usual
    // state of a row needs no words.
    function column(id, brief) {
        switch (id) {
            case "name": return {
                id: id, label: TM.T("col/name", "Name"), width: 280, value: function (r) { return r.name; },
                text: function (r) { return r.name + (r.children ? " (" + r.count + ")" : ""); },
                title: function (r) { return r.command || r.name; }
            };
            case "status": return {
                id: id, label: TM.T("col/status", "Status"), width: 84,
                text: function (r) { return brief && r.status === "running" ? "" : statusText(r); }
            };
            case "user": return {
                id: id, label: TM.T("col/user", "User name"), width: 120, title: function (r) { return r.user; },
                text: function (r) { return r.user.slice(r.user.lastIndexOf("\\") + 1); } //without the name of the computer
            };
            case "kind": return { id: id, label: TM.T("col/kind", "Type"), width: 110, text: function (r) { return r.kind; } };
            case "pid": return { id: id, label: "PID", width: 62, text: function (r) { return String(r.pid); }, value: function (r) { return Number(r.pid); } };
            case "cpu": return {
                id: id, label: "CPU", width: 74, number: true, value: function (r) { return r.cpu; },
                text: function (r) { return cpuText(r.cpu); }, heat: function (r) { return r.cpu < 0 ? "" : heat(r.cpu); },
                title: function (r) { return r.status === "finished" ? "" : r.cpu < 0 ? TM.T("tip/cpu_unknown", "The use of the processor by single scripts cannot be measured on this system") : cpuText(r.cpu); }
            };
            case "cpuTime": return {
                id: id, label: TM.T("col/cputime", "CPU time"), width: 84, number: true, value: function (r) { return r.cpuTime; },
                text: function (r) { return r.cpuTime < 0 ? "–" : TM.clock(r.cpuTime); }
            };
            case "memory": return {
                id: id, label: TM.T("col/memory", "Memory"), width: 92, number: true, value: function (r) { return r.memory; },
                text: function (r) { return r.memory < 0 ? "–" : TM.number(r.memory / 1048576, 1) + " MB"; },
                heat: function (r) { return r.memory < 0 ? "" : heat(L.memoryTotal ? r.memory / L.memoryTotal * 100 : 0); },
                title: function (r) {
                    return r.memory < 0 ? TM.T("tip/shared_memory", "Scripts run inside the ArozOS process and share its memory") : TM.bytes(r.memory);
                }
            };
            case "threads": return {
                id: id, label: TM.T("col/threads", "Threads"), width: 70, number: true, value: function (r) { return r.threads; },
                text: function (r) { return r.threads < 0 ? "–" : TM.number(r.threads); }
            };
            case "handles": return {
                id: id, label: TM.T("col/handles", "Handles"), width: 74, number: true, value: function (r) { return r.handles; },
                text: function (r) { return r.handles < 0 ? "–" : TM.number(r.handles); }
            };
            case "elapsed": return {
                id: id, label: TM.T("col/elapsed", "Running for"), width: 92, number: true,
                value: function (r) { return r.ran !== undefined ? r.ran : isFinite(r.started) ? L.data.now - r.started : 0; }, text: duration,
                title: function (r) { return r.started > 0 && isFinite(r.started) ? new Date(r.started).toLocaleString(TM.lang()) : ""; }
            };
            case "command": return { id: id, label: TM.T("col/command", "Command line"), width: 340, text: function (r) { return r.command; } };
        }
    }

    // withTotals puts the use of the whole host above the CPU and memory columns
    function withTotals(columns) {
        columns.forEach(function (c) {
            if (c.id !== "cpu" && c.id !== "memory") {
                return;
            }
            c.total = function () {
                var s = TM.perf.last();
                if (!s) {
                    return { text: "", heat: "" };
                }
                var v = c.id === "cpu" ? s.cpu : s.memory.used / Math.max(s.memory.total, 1) * 100;
                return { text: TM.percent(v), heat: v >= 80 ? 6 : v >= 50 ? 3 : 0 };
            };
        });
        return columns;
    }

    /*
        The lists
    */

    function table(name, box, columns, sort) {
        L.tables[name] = new TM.Table(document.getElementById(box), {
            name: name, columns: columns, sort: sort,
            onSelect: function () { TM.app.updateEnd(); },
            onOpen: function (row) {
                L.open[row.key] = !row.open;
                L.show(name);
            },
            onMenu: function (row, x, y) { TM.app.rowMenu(name, row, x, y); },
            onChange: function () { L.show(name); }
        });
    }

    L.build = function (info) {
        var admin = info.isAdmin, host = info.host;
        L.logical = info.facts ? info.facts.cpu.logical || 1 : 1;
        var col = function (ids, brief) {
            return ids.filter(Boolean).map(function (id) { return column(id, brief); });
        };
        var main = col(["name", "status", admin && "user", "cpu", admin && host && "memory", "elapsed"], true);
        table("processes", "processTable", host ? withTotals(main) : main, { id: "name", down: false });
        table("details", "detailTable", col(["name", "pid", "status", admin && "user", "kind", "cpu", "cpuTime", admin && host && "memory",
            admin && host && "threads", admin && info.hostOS === "windows" && "handles", "elapsed", admin && "command"]), { id: "name", down: false });
        if (admin) {
            var users = col(["name", "status", "cpu", host && "memory", "elapsed"], true);
            table("users", "userTable", host ? withTotals(users) : users, { id: "name", down: false });
        }
    };

    function group(out, key, name, count) {
        out.push({ key: key, group: true, name: name + " (" + count + ")" });
    }

    // groupScripts writes the heading of the AGI scripts, which is always
    // there, with the number of those that run and what the list is about
    // when there is nothing below it
    function groupScripts(out, key, name, scripts) {
        group(out, key, name, scripts.filter(function (r) { return r.status !== "finished"; }).length);
        if (!scripts.length) {
            out.push({
                key: key + ":none", group: true, hint: true, name: L.filter ? TM.T("empty/filter", "No script matches the filter") :
                    TM.T("empty/agi", "No AGI script is running right now. Scripts are listed while they run and for a few seconds after they end.")
            });
        }
    }

    // spread writes parents with their children below them when open. While
    // filtering everything found is in view.
    function spread(t, out, list) {
        list.sort(t.compare.bind(t)).forEach(function (row) {
            if (L.filter && row.children) {
                row.open = true;
            }
            out.push(row);
            if (row.children && row.open) {
                row.children.sort(t.compare.bind(t)).forEach(function (c) {
                    c.level = 1;
                    out.push(c);
                });
            }
        });
    }

    function gather(list, keyOf) {
        var map = new Map();
        list.forEach(function (r) {
            var k = keyOf(r);
            if (!map.has(k)) {
                map.set(k, []);
            }
            map.get(k).push(r);
        });
        return map;
    }

    function byApp(scripts) {
        var apps = [];
        gather(scripts.filter(function (r) { return r.app; }), function (r) { return r.app; }).forEach(function (list, app) {
            apps.push(parentRow("a:" + app, app, list[0].icon, list, "app"));
        });
        apps.forEach(function (a) {
            a.children.forEach(function (c) { c.icon = "img/script.svg"; });
        });
        return apps;
    }

    function byProgram(processes) {
        var out = [];
        gather(processes, function (r) { return r.file + "\n" + r.name; }).forEach(function (list, key) {
            out.push(list.length === 1 ? list[0] : parentRow("h:" + key, list[0].name, "img/process.svg", list, "hosts"));
        });
        return out;
    }

    var show = {
        processes: function (t) {
            var scripts = scriptRows(), hosts = rows(L.data.host, hostRow), out = [];
            var apps = byApp(scripts), loose = scripts.filter(function (r) { return !r.app; }), programs = byProgram(hosts);
            if (!L.grouped) {
                spread(t, out, apps.concat(loose, programs));
            } else {
                groupScripts(out, "g:agi", TM.T("group/agi", "AGI processes"), scripts);
                spread(t, out, apps.concat(loose));
                if (programs.length) {
                    group(out, "g:host", TM.T("group/host", "Host processes"), programs.length);
                    spread(t, out, programs);
                }
            }
            t.show(out, L.grouped || L.data.host ? "" : TM.T("empty/scripts", "None of your apps is running a script right now"));
        },
        details: function (t) {
            var scripts = scriptRows(), out = [], hosts = rows(L.data.host, function (p) {
                var r = hostRow(p);
                r.name = r.file;
                return r;
            });
            if (!L.grouped) {
                out = scripts.concat(hosts).sort(t.compare.bind(t));
            } else {
                groupScripts(out, "g:agi", TM.T("group/agi", "AGI processes"), scripts);
                spread(t, out, scripts);
                if (hosts.length) {
                    group(out, "g:host", TM.T("group/host", "Host processes"), hosts.length);
                    spread(t, out, hosts);
                }
            }
            t.show(out, L.grouped ? "" : TM.T("empty/scripts", "None of your apps is running a script right now"));
        },
        users: function (t) {
            var out = [];
            var people = function (list, prefix) {
                var result = [];
                gather(list, function (r) { return r.user || TM.T("user/unknown", "Unknown user"); }).forEach(function (own, name) {
                    result.push(parentRow(prefix + name, name, "img/user.svg", own, "user"));
                });
                return result;
            };
            var users = people(rows(L.data.scripts, scriptRow), "u:"), accounts = people(rows(L.data.host, hostRow), "o:");
            group(out, "g:users", TM.T("group/users", "ArozOS users"), users.length);
            if (!users.length) {
                out.push({ key: "g:users:none", group: true, hint: true, name: TM.T("empty/users", "Nobody is running a script right now") });
            }
            spread(t, out, users);
            if (accounts.length) {
                group(out, "g:accounts", TM.T("group/accounts", "Accounts of the host"), accounts.length);
            }
            spread(t, out, accounts);
            t.show(out, "");
        }
    };

    L.show = function (name) {
        if (!L.data) {
            return;
        }
        if (name === "compact") {
            L.showCompact();
        } else if (L.tables[name]) {
            show[name](L.tables[name]);
        }
    };

    L.expandAll = function (name, on) {
        var t = L.tables[name];
        t.rows.forEach(function (r) {
            if (r.children) {
                L.open[r.key] = on;
            }
        });
        L.show(name);
    };

    /*
        The compact list: names of the apps with running scripts, no numbers
    */

    L.compact = { selected: null, rows: [] };

    L.showCompact = function () {
        var box = document.getElementById("compactList"), c = L.compact;
        var scripts = (L.data ? L.data.scripts : []).map(scriptRow);
        c.rows = byApp(scripts).concat(scripts.filter(function (r) { return !r.app; }));
        c.rows.sort(function (a, b) { return TM.collator.compare(a.name, b.name) || (a.key < b.key ? -1 : 1); });
        if (c.selected && !c.rows.some(function (r) { return r.key === c.selected; })) {
            c.selected = null;
        }
        box.textContent = "";
        c.rows.forEach(function (row) {
            var item = TM.make("div", { class: "item" + (row.key === c.selected ? " selected" : "") + (row.dim ? " dim" : ""), role: "option" }, [
                TM.make("img", { src: row.icon, alt: "" }),
                TM.make("span", { text: row.name + (row.dim ? " (" + statusText(row) + ")" : "") })
            ]);
            item.addEventListener("mousedown", function () {
                c.selected = row.key;
                L.showCompact();
            });
            item.addEventListener("contextmenu", function (e) {
                TM.app.rowMenu("compact", row, e.clientX, e.clientY);
            });
            box.appendChild(item);
        });
        if (!c.rows.length) {
            box.appendChild(TM.make("p", { text: TM.T("empty/compact", "No apps are running a script") }));
        }
        TM.app.updateEnd();
    };

    L.current = function (name) {
        if (name === "compact") {
            return L.compact.rows.find(function (r) { return r.key === L.compact.selected; }) || null;
        }
        return L.tables[name] ? L.tables[name].current() : null;
    };

    // receive takes over an answer of the server
    L.receive = function (data) {
        var running = {};
        data.scripts.forEach(function (s) { running[s.execID] = true; });
        Object.keys(L.ending).forEach(function (id) {
            if (!running[id]) {
                delete L.ending[id];
            }
        });
        L.data = data;
    };
})();
