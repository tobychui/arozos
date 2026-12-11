/*
    Terminal shell applets: processes and load

    uptime ps top neofetch

    They read the AGI sysinfo library: getSystemLoad(), getHostInfo() and
    getRAMUsage() answer everyone, getProcesses() only administrators (it lists every
    process of the host, with its command line).  CPU percentages are the
    use since the previous reading anyone took (the first reading of a
    while takes 0.4 s longer to measure).

    top runs in the page (web/Terminal/js/top.js) when the terminal can run
    full-screen programs, and asks the applet for readings:

        {op: "sample", commands} -> {ok, header: [lines], procs, admin, note}
            procs is null for users who are not administrators; commands
            false leaves the command lines out (they can be long)

    In a pipe, in Code Studio and with -b it prints readings like top -b.

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util, applet = U.applet, getopt = U.getopt;
    var GLOBAL = (function () { return this; })();

    function fail(msg, status) { throw new TS.ShellError(msg, status); }
    function message(e) { return e && e.message !== undefined ? String(e.message) : String(e); }

    function isAdmin() { return typeof GLOBAL.userIsAdmin === "function" && !!GLOBAL.userIsAdmin(); }

    function readLoad() {
        var l;
        try { l = U.lib("sysinfo").getSystemLoad(); } catch (e) { return null; }
        return l && typeof l === "object" ? l : null;
    }

    function readMem() {
        var r;
        try { r = U.lib("sysinfo").getRAMUsage(); } catch (e) { return null; }
        return r && r.total > 0 ? r : null;
    }

    // every process of the host; administrators only
    function readProcs() {
        if (!isAdmin()) fail("the process list is for administrators", 1);
        var list;
        try { list = U.lib("sysinfo").getProcesses(); } catch (e) { fail(message(e), 1); }
        return list || [];
    }

    // ── Formatting ──────────────────────────────────────────────────────────

    function pad(s, w) { return U.pad(s, w); }
    function padRight(s, w) { return U.pad(s, w, true); }
    function fixed(n, d) { return (Number(n) || 0).toFixed(d); }
    function clock(d) { return U.two(d.getHours()) + ":" + U.two(d.getMinutes()) + ":" + U.two(d.getSeconds()); }

    // "up 3 days,  4:05" / "up 12 min", as uptime and top show it
    function upText(sec) {
        if (!(sec > 0)) return "up ?";
        var days = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
        var s = "up ";
        if (days) s += days + (days === 1 ? " day, " : " days, ");
        return s + (h ? (days ? pad(h, 2) : String(h)) + ":" + U.two(m) : m + " min");
    }

    // "up 1 week, 2 days, 3 hours, 4 minutes" (uptime -p)
    function prettyUp(sec) {
        if (!(sec >= 0)) return "up ?";
        var parts = [], units = [[604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"]];
        for (var i = 0; i < units.length; i++) {
            var n = Math.floor(sec / units[i][0]);
            sec -= n * units[i][0];
            if (n) parts.push(n + " " + units[i][1] + (n === 1 ? "" : "s"));
        }
        return "up " + (parts.length ? parts.join(", ") : "0 minutes");
    }

    function loadText(load) {
        if (!load || !load.load || load.load.length < 3) return "";
        return "load average: " + fixed(load.load[0], 2) + ", " + fixed(load.load[1], 2) + ", " + fixed(load.load[2], 2);
    }

    function uptimeLine(load, now) {
        var la = loadText(load);
        return clock(now) + " " + upText(load ? load.uptime : 0) + (la ? ",  " + la : "");
    }

    function hasStates(procs) {
        for (var i = 0; procs && i < procs.length; i++) if (procs[i].state) return true;
        return false;
    }

    // the summary lines at the top of top
    function topHeader(load, mem, procs, now) {
        var lines = ["top - " + uptimeLine(load, now)];
        if (procs) {
            var t = "Tasks: " + pad(procs.length, 3) + " total";
            if (hasStates(procs)) {
                var n = {R: 0, S: 0, T: 0, Z: 0};
                for (var i = 0; i < procs.length; i++) {
                    var s = procs[i].state;
                    if (s === "R") n.R++;
                    else if (s === "T") n.T++;
                    else if (s === "Z") n.Z++;
                    else n.S++;
                }
                t += ", " + pad(n.R, 3) + " running, " + pad(n.S, 3) + " sleeping, " + pad(n.T, 3) + " stopped, " + pad(n.Z, 3) + " zombie";
            }
            lines.push(t);
        }
        var c = load && load.cpu;
        lines.push(c ? "%Cpu(s): " + pad(fixed(c.user, 1), 5) + " us, " + pad(fixed(c.system, 1), 5) + " sy, " +
            pad(fixed(c.idle, 1), 5) + " id, " + pad(fixed(c.iowait, 1), 5) + " wa, " + pad(fixed(c.other, 1), 5) + " other"
            : "%Cpu(s): not available");
        if (mem) {
            var mib = function (b) { return pad(fixed(b / 1048576, 1), 9); };
            lines.push("MiB Mem : " + mib(mem.total) + " total, " + mib(mem.total - mem.used) + " free, " + mib(mem.used) + " used");
        }
        return lines;
    }

    // the user name without a Windows domain, cut to width with a "+"
    function shortUser(name, width) {
        name = String(name || "?");
        var slash = name.lastIndexOf("\\");
        if (slash >= 0) name = name.substring(slash + 1);
        return width && name.length > width ? name.substring(0, width - 1) + "+" : name;
    }

    // processor time as top's TIME+ (minutes:seconds.hundredths)
    function timePlus(sec) {
        var cs = Math.floor((sec || 0) * 100), m = Math.floor(cs / 6000);
        return m + ":" + U.two(Math.floor(cs / 100) % 60) + "." + U.two(cs % 100);
    }

    // processor time as ps shows it: [days-]hh:mm:ss
    function timeHMS(sec) {
        var s = Math.floor(sec || 0), d = Math.floor(s / 86400);
        return (d ? d + "-" : "") + U.two(Math.floor(s % 86400 / 3600)) + ":" + U.two(Math.floor(s % 3600 / 60)) + ":" + U.two(s % 60);
    }

    // kibibytes as top shows them, switching to g past ten million
    function kib(bytes) {
        var k = Math.round((bytes || 0) / 1024);
        return k < 10000000 ? String(k) : fixed(k / 1048576, 1) + "g";
    }

    function commandOf(p, full) {
        if (full && p.command) return p.command;
        return p.name || (p.command ? p.command.split(" ")[0] : "?");
    }

    // ── Choosing and sorting ────────────────────────────────────────────────

    // sort keys of ps --sort and top -o, mapped to a value of a process
    var KEYS = {
        pid: function (p) { return p.pid; },
        ppid: function (p) { return p.ppid; },
        user: function (p) { return shortUser(p.user).toLowerCase(); },
        comm: function (p) { return String(p.name || "").toLowerCase(); },
        cpu: function (p) { return p.cpu; },
        mem: function (p) { return p.rss; },
        rss: function (p) { return p.rss; },
        vsz: function (p) { return p.vms; },
        time: function (p) { return p.time; },
        start: function (p) { return p.started; },
        threads: function (p) { return p.threads; }
    };
    var KEY_ALIASES = {
        "%cpu": "cpu", pcpu: "cpu", "%mem": "mem", pmem: "mem", res: "rss", virt: "vsz", vsize: "vsz",
        "time+": "time", cputime: "time", etime: "start", nlwp: "threads", thcount: "threads",
        command: "comm", cmd: "comm", args: "comm", ucomm: "comm", uid: "user", euser: "user"
    };

    function keyName(k) {
        k = String(k).toLowerCase();
        if (KEY_ALIASES[k]) k = KEY_ALIASES[k];
        return KEYS[k] ? k : null;
    }

    // "-%cpu,pid" -> [{key, desc}]; ps sorts up unless "-", top down unless "+"
    function parseSort(spec, downByDefault) {
        var out = [], parts = String(spec).split(",");
        for (var i = 0; i < parts.length; i++) {
            var s = parts[i], desc = downByDefault;
            if (s.charAt(0) === "-") { desc = true; s = s.substring(1); }
            else if (s.charAt(0) === "+") { desc = false; s = s.substring(1); }
            if (s === "") continue;
            var k = keyName(s);
            if (!k) fail("unknown sort key '" + s + "'", 2);
            out.push({key: k, desc: desc});
        }
        return out;
    }

    function sortProcs(procs, order) {
        var list = procs.slice();
        list.sort(function (a, b) {
            for (var i = 0; i < order.length; i++) {
                var f = KEYS[order[i].key], x = f(a), y = f(b);
                if (x < y) return order[i].desc ? 1 : -1;
                if (x > y) return order[i].desc ? -1 : 1;
            }
            return a.pid - b.pid;
        });
        return list;
    }

    // keep the processes of the listed users and pids (lists of strings)
    function filterProcs(procs, users, pids) {
        var out = [];
        for (var i = 0; i < procs.length; i++) {
            var p = procs[i];
            if (users && users.length) {
                var ok = false;
                for (var u = 0; u < users.length && !ok; u++) {
                    ok = shortUser(p.user).toLowerCase() === users[u].toLowerCase() || String(p.user).toLowerCase() === users[u].toLowerCase();
                }
                if (!ok) continue;
            }
            if (pids && pids.length && pids.indexOf(String(p.pid)) < 0) continue;
            out.push(p);
        }
        return out;
    }

    function listOpt(v) {
        var out = [], parts = String(v || "").split(/[,\s]+/);
        for (var i = 0; i < parts.length; i++) if (parts[i] !== "") out.push(parts[i]);
        return out;
    }

    // cut a row to the width of the terminal, unless it goes into a pipe
    function fit(c, line, wide) {
        if (wide || !c.tty || !c.term || !c.term.cols) return line;
        return U.textWidth(line) > c.term.cols ? U.cutWidth(line, c.term.cols) : line;
    }

    // ── uptime ──────────────────────────────────────────────────────────────

    applet("uptime", "[-ps]", "show how long the server has been running and its load", function (c) {
        var o = getopt(c.args, "ps");
        var load = readLoad();
        if (!load) fail("the load is not available here", 1);
        if (o.f.s) {
            if (!(load.uptime > 0)) fail("the boot time is not known", 1);
            var b = new Date(Date.now() - load.uptime * 1000);
            c.out(b.getFullYear() + "-" + U.two(b.getMonth() + 1) + "-" + U.two(b.getDate()) + " " + clock(b) + "\n");
            return 0;
        }
        c.out((o.f.p ? prettyUp(load.uptime) : " " + uptimeLine(load, new Date())) + "\n");
        return 0;
    });

    // ── ps ──────────────────────────────────────────────────────────────────

    // ps columns: header, width (negative: left aligned), value
    var PS_FIELDS = {
        pid: ["PID", 7, function (p) { return p.pid; }],
        ppid: ["PPID", 7, function (p) { return p.ppid; }],
        user: ["USER", -8, function (p) { return shortUser(p.user, 8); }],
        uid: ["UID", -8, function (p) { return shortUser(p.user, 8); }],
        comm: ["COMMAND", 0, function (p) { return commandOf(p, false); }],
        args: ["COMMAND", 0, function (p) { return commandOf(p, true); }],
        cmd: ["CMD", 0, function (p) { return commandOf(p, true); }],
        pcpu: ["%CPU", 5, function (p) { return fixed(p.cpu, 1); }],
        pmem: ["%MEM", 5, function (p) { return fixed(p.mem, 1); }],
        rss: ["RSS", 8, function (p) { return Math.round((p.rss || 0) / 1024); }],
        vsz: ["VSZ", 9, function (p) { return Math.round((p.vms || 0) / 1024); }],
        stat: ["STAT", -4, function (p) { return p.state || "?"; }],
        time: ["TIME", 11, function (p) { return timeHMS(p.time); }],
        etime: ["ELAPSED", 11, function (p) { return p.started ? timeHMS((Date.now() - p.started) / 1000) : "-"; }],
        nlwp: ["NLWP", 4, function (p) { return p.threads || "-"; }],
        start: ["START", 5, function (p) { return startText(p.started); }],
        c: ["C", 2, function (p) { return Math.min(99, Math.floor(p.cpu || 0)); }]
    };
    var PS_ALIASES = {
        "%cpu": "pcpu", "%mem": "pmem", command: "args", ucomm: "comm", vsize: "vsz", s: "stat",
        state: "stat", thcount: "nlwp", stime: "start", lstart: "start", euser: "user", rssize: "rss", cputime: "time"
    };

    function startText(ms) {
        if (!ms) return "-";
        var d = new Date(ms);
        if (Date.now() - ms < 86400000) return U.two(d.getHours()) + ":" + U.two(d.getMinutes());
        return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()] + U.two(d.getDate());
    }

    function psColumns(spec) {
        var cols = [], parts = String(spec).split(/[,\s]+/);
        for (var i = 0; i < parts.length; i++) {
            var raw = parts[i], label = null, eq = raw.indexOf("=");
            if (raw === "") continue;
            if (eq >= 0) { label = raw.substring(eq + 1); raw = raw.substring(0, eq); }
            var name = raw.toLowerCase();
            if (PS_ALIASES[name]) name = PS_ALIASES[name];
            if (!PS_FIELDS[name]) fail("unknown output format field '" + raw + "'", 2);
            var f = PS_FIELDS[name];
            cols.push({head: label === null ? f[0] : label, width: f[1], get: f[2]});
        }
        if (!cols.length) fail("no output format fields", 2);
        return cols;
    }

    function psRow(cols, values) {
        var out = [];
        for (var i = 0; i < cols.length; i++) {
            var w = cols[i].width, v = String(values[i]), last = i === cols.length - 1;
            if (w === 0) out.push(last ? v : padRight(v, 15));
            else if (w < 0) out.push(last ? v : padRight(v, -w));
            else out.push(pad(v, w));
        }
        return out.join(" ");
    }

    // BSD style words: "ps aux", "ps ax", "ps -ef"
    function psArgs(args) {
        var out = [], bsd = {};
        for (var i = 0; i < args.length; i++) {
            if (i === 0 && /^[auxwefl]+$/.test(args[i]) && args[i].charAt(0) !== "-") {
                for (var j = 0; j < args[i].length; j++) bsd[args[i].charAt(j)] = true;
                continue;
            }
            out.push(args[i]);
        }
        return {args: out, bsd: bsd};
    }

    applet("ps", "[aux] [-efw] [-o FIELDS] [-p PIDS] [-u USERS] [--sort KEYS] [--no-headers]",
        "list the processes of the server (administrators)", function (c) {
            var sortSpec = null, noHeaders = false, rest = [], k;
            for (k = 0; k < c.args.length; k++) {
                var a = c.args[k];
                if (a === "--no-headers" || a === "--no-heading") noHeaders = true;
                else if (a === "--sort") { if (++k >= c.args.length) fail("option requires an argument -- 'sort'", 2); sortSpec = c.args[k]; }
                else if (a.indexOf("--sort=") === 0) sortSpec = a.substring(7);
                else rest.push(a);
            }
            var b = psArgs(rest);
            var o = getopt(b.args, "AaefwxHlo:p:u:U:C:");
            var cols;
            if (o.v.o) cols = psColumns(o.seq.filter(function (s) { return s[0] === "o"; }).map(function (s) { return s[1]; }).join(","));
            else if (b.bsd.u) cols = psColumns("user,pid,%cpu,%mem,vsz,rss,stat,start,time,args");
            else if (o.f.f) cols = psColumns("uid,pid,ppid,c,stime,time,cmd");
            else cols = psColumns("pid,user,time,args");

            var procs = filterProcs(readProcs(), listOpt(o.v.u || o.v.U), listOpt(o.v.p));
            if (o.v.C) {
                var names = listOpt(o.v.C);
                procs = procs.filter(function (p) { return names.indexOf(p.name) >= 0; });
            }
            procs = sortProcs(procs, sortSpec ? parseSort(sortSpec, false) : [{key: "pid", desc: false}]);

            var wide = o.f.w || b.bsd.w, lines = [];
            var labelled = cols.some(function (col) { return col.head !== ""; });
            if (!noHeaders && labelled) lines.push(fit(c, psRow(cols, cols.map(function (col) { return col.head; })), wide));
            for (var i = 0; i < procs.length; i++) {
                var p = procs[i];
                lines.push(fit(c, psRow(cols, cols.map(function (col) { return col.get(p); })), wide));
            }
            c.out(lines.length ? lines.join("\n") + "\n" : "");
            return procs.length ? 0 : 1;
        });

    // ── top ─────────────────────────────────────────────────────────────────

    // top's table: header and one row per process, as the page draws them
    var TOP_HEAD_STATE = "    PID USER      %CPU  %MEM      RES S     TIME+ COMMAND";
    var TOP_HEAD = "    PID USER      %CPU  %MEM      RES     TIME+ COMMAND";

    function topRow(p, states, full) {
        return pad(p.pid, 7) + " " + padRight(shortUser(p.user, 8), 8) + " " + pad(fixed(p.cpu, 1), 5) + " " +
            pad(fixed(p.mem, 1), 5) + " " + pad(kib(p.rss), 8) + " " + (states ? padRight(p.state || "?", 1) + " " : "") +
            pad(timePlus(p.time), 9) + " " + commandOf(p, full);
    }

    function topOptions(c) {
        var o = getopt(c.args, "bcHiSd:n:u:U:p:o:w:");
        var delay = o.v.d !== undefined ? parseFloat(o.v.d) : 3;
        if (!(delay >= 0) || isNaN(delay)) fail("bad delay interval '" + o.v.d + "'", 2);
        var iterations = o.v.n !== undefined ? parseInt(o.v.n, 10) : null;
        if (o.v.n !== undefined && !(iterations > 0)) fail("bad iterations argument '" + o.v.n + "'", 2);
        var sort = o.v.o ? parseSort(o.v.o, true) : [{key: "cpu", desc: true}];
        if (o.args.length) fail("unexpected argument '" + o.args[0] + "'", 2);
        return {
            batch: !!o.f.b, delay: delay, iterations: iterations, sort: sort, command: !!o.f.c,
            idle: !o.f.i, users: listOpt(o.v.u || o.v.U), pids: listOpt(o.v.p)
        };
    }

    function topSample(opts, commands) {
        var admin = isAdmin(), procs = null, note = "";
        if (admin) {
            try { procs = readProcs(); } catch (e) { note = message(e); }
        } else {
            note = "The process list is for administrators.";
        }
        var header = topHeader(readLoad(), readMem(), procs, new Date());
        if (procs && !commands) {
            var slim = [];
            for (var i = 0; i < procs.length; i++) {
                var p = procs[i], q = {};
                for (var f in p) if (Object.prototype.hasOwnProperty.call(p, f) && f !== "command") q[f] = p[f];
                slim.push(q);
            }
            procs = slim;
        }
        return {header: header, procs: procs, admin: admin, note: note};
    }

    function topBatch(c, opts) {
        var count = opts.iterations || (c.tty && opts.batch ? 0 : 1);
        for (var n = 0; count === 0 || n < count; n++) {
            if (n > 0) {
                c.sh.sleep(Math.round(opts.delay * 1000));
                c.out("\n");
            }
            c.checkInterrupt();
            var s = topSample(opts, opts.command), lines = s.header.slice();
            lines.push("");
            if (s.procs) {
                var states = hasStates(s.procs);
                var list = sortProcs(filterProcs(s.procs, opts.users, opts.pids), opts.sort);
                if (!opts.idle) list = list.filter(function (p) { return p.cpu > 0 || p.state === "R"; });
                lines.push(states ? TOP_HEAD_STATE : TOP_HEAD);
                for (var i = 0; i < list.length; i++) lines.push(topRow(list[i], states, opts.command));
            } else {
                lines.push(s.note);
            }
            for (var j = 0; j < lines.length; j++) lines[j] = fit(c, lines[j], false);
            c.out(lines.join("\n") + "\n");
        }
        return 0;
    }

    applet("top", "[-bci] [-d SECS] [-n COUNT] [-o KEY] [-u USERS] [-p PIDS]",
        "show the server's load and busiest processes", function (c) {
            var opts = topOptions(c);
            var canDraw = c.tty && c.term && c.term.apps && c.sh.hooks.runApp;
            if (opts.batch || !canDraw) return topBatch(c, opts);
            return c.runApp("top", {options: {
                delay: opts.delay, iterations: opts.iterations, sort: opts.sort, command: opts.command,
                idle: opts.idle, users: opts.users, pids: opts.pids
            }}, function (req) {
                if (!req || req.op !== "sample") return {ok: false, error: "unknown request " + (req && req.op)};
                var s = topSample(opts, !!req.commands);
                s.ok = true;
                return s;
            });
        });

    // ── neofetch ────────────────────────────────────────────────────────────

    // An "A" for ArozOS, drawn for this shell
    var LOGO = [
        "        /\\",
        "       /  \\",
        "      / /\\ \\",
        "     / /  \\ \\",
        "    / /____\\ \\",
        "   / ________ \\",
        "  / /        \\ \\",
        " / /          \\ \\",
        "/_/            \\_\\"
    ];
    var LOGO_WIDTH = 18, LOGO_GAP = 3;

    function readHost() {
        var h;
        try { h = U.lib("sysinfo").getHostInfo(); } catch (e) { return null; }
        return h && typeof h === "object" ? h : null;
    }

    function globalNumber(name) {
        var v = GLOBAL[name];
        return typeof v === "number" && isFinite(v) ? v : null;
    }

    // the label / value rows neofetch prints, the ones it cannot read left out
    function fetchRows(c) {
        var host = readHost(), load = readLoad(), mem = readMem(), rows = [];
        var build = typeof GLOBAL.BUILD_VERSION !== "undefined" ? String(GLOBAL.BUILD_VERSION) : "";
        rows.push(["OS", "ArozOS" + (build ? " " + build : "")]);
        if (host) {
            var hostOS = host.platform || host.os || "";
            if (host.arch) hostOS += (hostOS ? " " : "") + host.arch;
            if (hostOS) rows.push(["Host", hostOS]);
            if (host.kernel) rows.push(["Kernel", host.kernel]);
        }
        if (load && load.uptime > 0) rows.push(["Uptime", prettyUp(load.uptime).replace(/^up /, "")]);
        var mods = GLOBAL.USER_MODULES;
        if (mods && typeof mods.length === "number") rows.push(["Apps", mods.length + " (WebApps you can open)"]);
        rows.push(["Shell", "ash (ArozOS Terminal)"]);
        if (c.tty && c.term && c.term.cols) rows.push(["Terminal", "xterm " + c.term.cols + "x" + (c.term.rows || "?")]);
        var cores = host && host.threads ? host.threads : (load && load.cores);
        if (host && host.cpu) rows.push(["CPU", host.cpu + (cores ? " (" + cores + ")" : "")]);
        else if (cores) rows.push(["CPU", cores + " logical processors"]);
        if (load && load.cpu) rows.push(["CPU usage", fixed(100 - load.cpu.idle, 1) + "%"]);
        if (load && load.load && load.load.length >= 3) {
            rows.push(["Load", fixed(load.load[0], 2) + ", " + fixed(load.load[1], 2) + ", " + fixed(load.load[2], 2)]);
        }
        if (mem) {
            rows.push(["Memory", Math.round(mem.used / 1048576) + "MiB / " + Math.round(mem.total / 1048576) + "MiB (" +
                Math.round(mem.used / mem.total * 100) + "%)"]);
        }
        var used = globalNumber("USERQUOTA_USED"), total = globalNumber("USERQUOTA_TOTAL");
        if (used !== null) {
            rows.push(["Storage", U.humanSize(used) + " / " + (total !== null && total >= 0 ? U.humanSize(total) : "unlimited")]);
        }
        return rows;
    }

    applet("neofetch", "[--off] [--stdout]", "show the system information beside a logo", function (c) {
        var off = false, plain = false;
        for (var i = 0; i < c.args.length; i++) {
            var a = c.args[i];
            if (a === "--off" || a === "-L") off = true;
            else if (a === "--stdout") plain = true;
            else fail("unknown option " + a + "\nusage: neofetch [--off] [--stdout]", 2);
        }
        var tty = c.tty && c.term, cols = tty && c.term.cols ? c.term.cols : 0;
        var color = !plain && tty && c.term.color !== false;
        var paint = color ? U.paint : function (code, s) { return s; };
        var rows = fetchRows(c), user = c.sh.user, hostName = c.sh.vars.HOSTNAME || "arozos";

        // info lines as [plain text, label length]
        var info = [[user + "@" + hostName, -1], [new Array(user.length + hostName.length + 2).join("-"), 0]];
        for (var r = 0; r < rows.length; r++) info.push([rows[r][0] + ": " + rows[r][1], rows[r][0].length + 1]);

        var withLogo = !off && !plain && tty && cols >= LOGO_WIDTH + LOGO_GAP + 30;
        var indent = withLogo ? LOGO_WIDTH + LOGO_GAP : 0, room = cols ? cols - indent : 0;
        function show(item) {
            var text = room > 0 ? U.cutWidth(item[0], room) : item[0];
            if (item[1] < 0) {
                var at = text.indexOf("@");
                return at < 0 ? paint("01;36", text) : paint("01;36", text.substring(0, at)) + "@" + paint("01;36", text.substring(at + 1));
            }
            if (item[1] === 0) return text;
            return paint("01;36", text.substring(0, item[1])) + text.substring(item[1]);
        }

        var lines = [];
        for (var n = 0; n < info.length; n++) lines.push(show(info[n]));
        if (color && room >= 24) {
            var dark = "", bright = "";
            for (var k = 0; k < 8; k++) {
                dark += "\x1b[4" + k + "m   ";
                bright += "\x1b[10" + k + "m   ";
            }
            lines.push("", dark + "\x1b[0m", bright + "\x1b[0m");
        }
        if (withLogo) {
            var height = Math.max(lines.length, LOGO.length);
            for (var j = 0; j < height; j++) {
                var art = j < LOGO.length ? LOGO[j] : "";
                art += new Array(LOGO_WIDTH + LOGO_GAP - art.length + 1).join(" ");
                lines[j] = paint("36", art) + (j < lines.length ? lines[j] : "");
            }
        }
        for (var m = 0; m < lines.length; m++) lines[m] = lines[m].replace(/\s+$/, "");
        c.out(lines.join("\n") + "\n");
        return 0;
    });

    TS.util.topHeader = topHeader;
    TS.util.upText = upText;

})(TermShell);
