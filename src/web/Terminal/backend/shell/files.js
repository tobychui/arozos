/*
    Terminal shell applets: file trees

    find du stat tree df

    Include after shell.js and applets.js (uses TermShell.util).  Trees are
    listed with filelib.walk, so hidden files take part like in a real shell.
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet, getopt = U.getopt;

    function fail(msg, status) { throw new TS.ShellError(msg, status); }

    // What a path argument is shown as when something under it is printed.
    function joinShown(start, rel) {
        if (rel === "") return start;
        return /\/$/.test(start) ? start + rel : start + "/" + rel;
    }

    // Lazy facts about one entry, so find only asks the server what it needs.
    function Entry(c, path, shown, rel, depth) {
        this.c = c;
        this.path = path;
        this.shown = shown;
        this.rel = rel;
        this.depth = depth;
        this.name = rel === "" ? shown.replace(/\/+$/, "").split("/").pop() || shown : rel.substring(rel.lastIndexOf("/") + 1);
        this._dir = undefined;
        this._size = undefined;
        this._mtime = undefined;
    }
    Entry.prototype.isDir = function () {
        if (this._dir === undefined) this._dir = !!this.c.isDir(this.path);
        return this._dir;
    };
    Entry.prototype.size = function () {
        if (this._size === undefined) {
            try { this._size = this.isDir() ? 0 : Number(this.c.fs.filesize(this.path)); } catch (e) { this._size = 0; }
        }
        return this._size;
    };
    Entry.prototype.mtime = function () {
        if (this._mtime === undefined) {
            try { this._mtime = Number(this.c.fs.mtime(this.path, true)); } catch (e) { this._mtime = 0; }
        }
        return this._mtime;
    };
    Entry.prototype.isEmpty = function () {
        if (!this.isDir()) return this.size() === 0;
        return this.c.fs.readdir(P.dirSlash(this.path), "default", true).length === 0;
    };

    // Entries under a start path, parents first, with depth.
    function walkEntries(c, start, path) {
        var out = [new Entry(c, path, start, "", 0)];
        if (!c.isDir(path)) return out;
        var rels = U.walkTree(c, path);
        for (var i = 0; i < rels.length; i++) {
            var rel = rels[i];
            out.push(new Entry(c, P.join(path, rel), joinShown(start, rel), rel, rel.split("/").length));
        }
        return out;
    }

    // Order for listing a folder after everything in it: compare path
    // segments, and put the longer path first when one contains the other.
    function postOrder(a, b) {
        var sa = a.rel === "" ? [] : a.rel.split("/"), sb = b.rel === "" ? [] : b.rel.split("/");
        for (var i = 0; i < sa.length && i < sb.length; i++) {
            if (sa[i] !== sb[i]) return sa[i] < sb[i] ? -1 : 1;
        }
        return sb.length - sa.length;
    }

    // ── find ────────────────────────────────────────────────────────────────

    // Compare n against a find number: +N more than, -N less than, N exactly.
    function numTest(spec, what) {
        var m = /^([+-]?)([0-9]+)$/.exec(spec);
        if (!m) fail("invalid argument '" + spec + "' to " + what);
        var n = parseInt(m[2], 10), sign = m[1];
        return function (v) { return sign === "+" ? v > n : (sign === "-" ? v < n : v === n); };
    }

    function FindParser(c, args) {
        this.c = c;
        this.a = args;
        this.i = 0;
        this.hasAction = false;
        this.maxdepth = Infinity;
        this.mindepth = 0;
        this.depthFirst = false;
        this.execs = [];
        this.now = Math.floor(Date.now() / 1000);
    }
    FindParser.prototype.peek = function () { return this.a[this.i]; };
    FindParser.prototype.take = function (what) {
        if (this.i >= this.a.length) fail("missing argument to '" + what + "'");
        return this.a[this.i++];
    };
    FindParser.prototype.parseOr = function () {
        var l = this.parseAnd();
        while (this.peek() === "-o" || this.peek() === "-or") {
            this.i++;
            var r = this.parseAnd(), left = l;
            l = (function (x, y) { return function (e) { return x(e) || y(e); }; })(left, r);
        }
        return l;
    };
    FindParser.prototype.parseAnd = function () {
        var l = this.parseNot();
        while (this.i < this.a.length && this.peek() !== "-o" && this.peek() !== "-or" && this.peek() !== ")" && this.peek() !== ",") {
            if (this.peek() === "-a" || this.peek() === "-and") this.i++;
            var r = this.parseNot(), left = l;
            l = (function (x, y) { return function (e) { return x(e) && y(e); }; })(left, r);
        }
        return l;
    };
    FindParser.prototype.parseNot = function () {
        if (this.peek() === "!" || this.peek() === "-not") {
            this.i++;
            var inner = this.parseNot();
            return function (e) { return !inner(e); };
        }
        return this.parsePrimary();
    };
    FindParser.prototype.parsePrimary = function () {
        var self = this, c = this.c, tok = this.take("expression"), arg, re, test;
        switch (tok) {
            case "(":
                var inner = this.parseOr();
                if (this.peek() !== ")") fail("invalid expression; missing ')'");
                this.i++;
                return inner;
            case "-name": case "-iname":
                arg = this.take(tok);
                re = TS.globToRegExp(arg, true, tok === "-iname" ? "i" : "");
                return function (e) { return re.test(e.name); };
            case "-path": case "-ipath": case "-wholename":
                arg = this.take(tok);
                re = TS.globToRegExp(arg, true, tok === "-ipath" ? "i" : "");
                return function (e) { return re.test(e.shown); };
            case "-regex": case "-iregex":
                arg = this.take(tok);
                try { re = new RegExp("^(?:" + arg + ")$", tok === "-iregex" ? "i" : ""); }
                catch (err) { fail("invalid regular expression '" + arg + "'"); }
                return function (e) { return re.test(e.shown); };
            case "-type":
                arg = this.take(tok);
                if (arg !== "f" && arg !== "d") fail("unknown argument to -type: " + arg + " (only f and d exist here)");
                return function (e) { return arg === "d" ? e.isDir() : !e.isDir(); };
            case "-size":
                arg = this.take(tok);
                var sm = /^([+-]?[0-9]+)([cwbkMG]?)$/.exec(arg);
                if (!sm) fail("invalid -size argument '" + arg + "'");
                var unit = {c: 1, w: 2, b: 512, "": 512, k: 1024, M: 1048576, G: 1073741824}[sm[2]];
                test = numTest(sm[1], "-size");
                return function (e) { return !e.isDir() && test(Math.ceil(e.size() / unit)); };
            case "-mtime": case "-mmin":
                arg = this.take(tok);
                test = numTest(arg, tok);
                var per = tok === "-mtime" ? 86400 : 60;
                return function (e) { return test(Math.floor((self.now - e.mtime()) / per)); };
            case "-newer":
                arg = this.take(tok);
                var ref = c.resolve(arg);
                if (!c.exists(ref)) fail("'" + arg + "': No such file or directory");
                var refTime = Number(c.fs.mtime(ref, true));
                return function (e) { return e.mtime() > refTime; };
            case "-empty": return function (e) { return e.isEmpty(); };
            case "-true": return function () { return true; };
            case "-false": return function () { return false; };
            case "-maxdepth": case "-mindepth":
                arg = this.take(tok);
                if (!/^[0-9]+$/.test(arg)) fail("invalid argument '" + arg + "' to " + tok);
                if (tok === "-maxdepth") this.maxdepth = parseInt(arg, 10);
                else this.mindepth = parseInt(arg, 10);
                return function () { return true; };
            case "-depth": this.depthFirst = true; return function () { return true; };
            case "-prune":
                return function (e) { if (e.isDir()) self.pruned.push(e.rel); return true; };
            case "-print": case "-print0":
                this.hasAction = true;
                var end = tok === "-print" ? "\n" : String.fromCharCode(0);
                return function (e) { self.out(e.shown + end); return true; };
            case "-delete":
                this.hasAction = true;
                this.depthFirst = true;
                return function (e) {
                    if (e.rel === "" && (e.shown === "." || e.shown === "..")) return true;
                    if (P.isDriveRoot(e.path)) { self.warn("cannot delete '" + e.shown + "': refusing to remove a drive root"); return false; }
                    try { c.fs.deleteFile(e.path); }
                    catch (err) { self.warn("cannot delete '" + e.shown + "': " + U.errText(err)); self.status = 1; return false; }
                    return true;
                };
            case "-exec": case "-execdir":
                this.hasAction = true;
                var cmd = [], batch = false;
                while (true) {
                    if (this.i >= this.a.length) fail("missing argument to '" + tok + "'");
                    var w = this.a[this.i++];
                    if (w === ";") break;
                    if (w === "+" && cmd.length && cmd[cmd.length - 1] === "{}") { batch = true; break; }
                    cmd.push(w);
                }
                if (!cmd.length) fail("missing argument to '" + tok + "'");
                if (batch) {
                    var job = {cmd: cmd.slice(0, cmd.length - 1), items: []};
                    this.execs.push(job);
                    return function (e) { job.items.push(e.shown); return true; };
                }
                return function (e) {
                    var argv = cmd.map(function (s) { return s.split("{}").join(e.shown); });
                    return self.run(argv) === 0;
                };
        }
        if (tok.charAt(0) === "-") fail("unknown predicate '" + tok + "'");
        fail("paths must precede expression: '" + tok + "'");
    };

    applet("find", "[PATH]... [EXPRESSION]", "search for files: -name -type -size -mtime -exec -delete ...", function (c) {
        var args = c.args, k = 0, starts = [];
        while (k < args.length && args[k].charAt(0) !== "-" && args[k] !== "(" && args[k] !== "!") starts.push(args[k++]);
        if (!starts.length) starts.push(".");
        var fp = new FindParser(c, args.slice(k));
        fp.status = 0;
        fp.pruned = [];
        fp.out = c.out;
        fp.warn = function (msg) { c.err("find: " + msg + "\n"); };
        var io = {stdin: new TS.Reader(""), out: c.out, err: c.err, tty: c.tty};
        fp.run = function (argv) { return c.sh.invoke(argv, io); };
        var expr = fp.a.length ? fp.parseOr() : function () { return true; };
        if (fp.i < fp.a.length) fail("unexpected '" + fp.a[fp.i] + "'");
        if (!fp.hasAction) {
            var test = expr;
            expr = function (e) { if (test(e)) c.out(e.shown + "\n"); return true; };
        }
        for (var s = 0; s < starts.length; s++) {
            var path = c.resolve(starts[s]);
            if (!c.exists(path)) { fp.warn("'" + starts[s] + "': No such file or directory"); fp.status = 1; continue; }
            var list = walkEntries(c, starts[s], path);
            if (fp.depthFirst) {
                // children before their folder; keep siblings in order
                list.sort(postOrder);
            }
            fp.pruned = [];
            for (var i = 0; i < list.length; i++) {
                if (i % 200 === 0) c.checkInterrupt();
                var e = list[i];
                if (e.depth > fp.maxdepth || e.depth < fp.mindepth) continue;
                var skip = false;
                for (var q = 0; q < fp.pruned.length; q++) {
                    if (e.rel.indexOf(fp.pruned[q] + "/") === 0) { skip = true; break; }
                }
                if (skip) continue;
                expr(e);
            }
        }
        for (var j = 0; j < fp.execs.length; j++) {
            var job = fp.execs[j];
            if (job.items.length && fp.run(job.cmd.concat(job.items)) !== 0) fp.status = 1;
        }
        return fp.status;
    });

    // ── du ──────────────────────────────────────────────────────────────────

    applet("du", "[-abchs] [-d N] [PATH]...", "estimate space used by files and folders", function (c) {
        var o = getopt(c.args, "abchskd:"), f = o.f;
        var maxDepth = o.v.d !== undefined ? U.countArg(c, o.v.d, "depth") : Infinity;
        if (f.s) maxDepth = 0;
        function show(bytes) {
            if (f.h) return U.humanSize(bytes);
            if (f.b) return String(bytes);
            return String(Math.ceil(bytes / 1024));
        }
        var targets = o.args.length ? o.args : ["."], total = 0, st = 0;
        for (var t = 0; t < targets.length; t++) {
            var path = c.resolve(targets[t]);
            if (!c.exists(path)) { c.warn("cannot access '" + targets[t] + "': No such file or directory"); st = 1; continue; }
            var list = walkEntries(c, targets[t], path), sums = Object.create(null), i;
            // add every file to each folder above it
            for (i = 0; i < list.length; i++) {
                if (i % 200 === 0) c.checkInterrupt();
                var e = list[i];
                if (e.isDir()) { if (!(e.rel in sums)) sums[e.rel] = 0; continue; }
                var size = e.size(), rel = e.rel;
                sums[rel] = size;
                while (rel !== "") {
                    var cut = rel.lastIndexOf("/");
                    rel = cut < 0 ? "" : rel.substring(0, cut);
                    sums[rel] = (sums[rel] || 0) + size;
                }
            }
            // print folders after their contents
            list.sort(postOrder);
            for (i = 0; i < list.length; i++) {
                var en = list[i];
                if (en.depth > maxDepth) continue;
                if (!en.isDir() && !f.a && en.rel !== "") continue;
                c.out(show(sums[en.rel]) + "\t" + en.shown + "\n");
            }
            total += sums[""];
        }
        if (f.c) c.out(show(total) + "\ttotal\n");
        return st;
    });

    // ── stat ────────────────────────────────────────────────────────────────

    function fullDate(sec) {
        var d = new Date(sec * 1000), off = -d.getTimezoneOffset(), sign = off < 0 ? "-" : "+";
        off = Math.abs(off);
        return d.getFullYear() + "-" + U.two(d.getMonth() + 1) + "-" + U.two(d.getDate()) + " " +
            U.two(d.getHours()) + ":" + U.two(d.getMinutes()) + ":" + U.two(d.getSeconds()) + " " +
            sign + U.two(Math.floor(off / 60)) + U.two(off % 60);
    }

    applet("stat", "[-c FORMAT] FILE...", "show file details (-c: %n %s %F %y %Y %N)", function (c) {
        var o = getopt(c.args, "c:t"), st = 0;
        if (!o.args.length) fail("missing operand");
        for (var i = 0; i < o.args.length; i++) {
            var path = c.resolve(o.args[i]);
            if (!c.exists(path)) { c.warn("cannot stat '" + o.args[i] + "': No such file or directory"); st = 1; continue; }
            var e = new Entry(c, path, o.args[i], "", 0);
            var type = e.isDir() ? "directory" : (e.size() === 0 ? "regular empty file" : "regular file");
            if (o.v.c !== undefined) {
                c.out(o.v.c.replace(/%([nsFyYNa%])/g, function (m, k) {
                    switch (k) {
                        case "n": return e.shown;
                        case "N": return "'" + e.shown + "'";
                        case "s": return String(e.size());
                        case "F": return type;
                        case "y": return fullDate(e.mtime());
                        case "Y": return String(e.mtime());
                        case "a": return path;
                        case "%": return "%";
                    }
                }) + "\n");
                continue;
            }
            c.out("  File: " + e.shown + "\n" +
                "  Path: " + path + "\n" +
                "  Size: " + U.pad(e.size(), 12, true) + "Type: " + type + "\n" +
                "Modify: " + fullDate(e.mtime()) + "\n");
        }
        return st;
    });

    // ── tree ────────────────────────────────────────────────────────────────

    applet("tree", "[-adf] [-L LEVEL] [PATH]...", "list folders as a tree", function (c) {
        var o = getopt(c.args, "adfL:"), f = o.f;
        var level = o.v.L !== undefined ? U.countArg(c, o.v.L, "levels") : Infinity;
        if (level < 1) fail("invalid level, must be greater than 0");
        var targets = o.args.length ? o.args : ["."], dirs = 0, files = 0, st = 0;
        for (var t = 0; t < targets.length; t++) {
            var path = c.resolve(targets[t]);
            if (!c.isDir(path)) { c.out(targets[t] + " [error opening dir]\n"); st = 2; continue; }
            var rels = U.walkTree(c, path), kids = {"": []}, i;
            for (i = 0; i < rels.length; i++) {
                var rel = rels[i], cut = rel.lastIndexOf("/"), parent = cut < 0 ? "" : rel.substring(0, cut);
                var name = rel.substring(cut + 1);
                if (!f.a && (name.charAt(0) === "." || /(^|\/)\./.test(parent))) continue;
                if (!kids[parent]) continue;
                var isDir = c.isDir(P.join(path, rel));
                if (isDir) kids[rel] = [];
                if (f.d && !isDir) continue;
                kids[parent].push({rel: rel, name: name, dir: isDir});
            }
            c.out(targets[t] + "\n");
            var lines = [];
            (function draw(rel, prefix, depth) {
                var list = kids[rel] || [];
                list.sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : (a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0); });
                for (var j = 0; j < list.length; j++) {
                    var last = j === list.length - 1, en = list[j];
                    lines.push(prefix + (last ? "└── " : "├── ") + (f.f ? joinShown(targets[t], en.rel) : en.name));
                    if (en.dir) dirs++; else files++;
                    if (en.dir && depth < level) draw(en.rel, prefix + (last ? "    " : "│   "), depth + 1);
                }
            })("", "", 1);
            if (lines.length) c.out(lines.join("\n") + "\n");
        }
        c.out("\n" + dirs + (dirs === 1 ? " directory" : " directories") + (f.d ? "" : ", " + files + (files === 1 ? " file" : " files")) + "\n");
        return st;
    });

    // ── df ──────────────────────────────────────────────────────────────────

    applet("df", "[-h]", "show free space of the server disks and your storage quota", function (c) {
        var o = getopt(c.args, "hkT"), human = o.f.h;
        function show(bytes) { return human ? U.humanSize(bytes) : String(Math.ceil(bytes / 1024)); }
        var disks = [];
        try { disks = U.lib("sysinfo").getDiskInfo() || []; } catch (e) { disks = []; }
        var rows = [["Filesystem", human ? "Size" : "1K-blocks", "Used", "Available", "Use%", "Mounted on"]];
        for (var i = 0; i < disks.length; i++) {
            var d = disks[i];
            var pct = d.Volume > 0 ? Math.ceil(d.Used / d.Volume * 100) + "%" : "-";
            rows.push([d.Device || "-", show(d.Volume), show(d.Used), show(d.Available), pct, d.MountPoint || "-"]);
        }
        var widths = [];
        for (var r = 0; r < rows.length; r++) {
            for (var k = 0; k < rows[r].length; k++) widths[k] = Math.max(widths[k] || 0, String(rows[r][k]).length);
        }
        if (rows.length > 1) {
            for (r = 0; r < rows.length; r++) {
                var cells = [];
                for (k = 0; k < rows[r].length; k++) {
                    var left = k === 0 || k === rows[r].length - 1;
                    cells.push(k === rows[r].length - 1 ? rows[r][k] : U.pad(rows[r][k], widths[k], left));
                }
                c.out(cells.join(" ") + "\n");
            }
        }
        var G = (function () { return this; })();
        if (typeof G.USERQUOTA_TOTAL !== "undefined") {
            var total = Number(G.USERQUOTA_TOTAL), used = Number(G.USERQUOTA_USED);
            if (rows.length > 1) c.out("\n");
            if (total < 0) c.out("Storage quota of " + c.sh.user + ": " + show(used) + " used, unlimited\n");
            else c.out("Storage quota of " + c.sh.user + ": " + show(used) + " used of " + show(total) + " (" +
                (total > 0 ? Math.round(used / total * 100) : 0) + "%)\n");
        } else if (rows.length === 1) {
            c.warn("no disk information available");
            return 1;
        }
        return 0;
    });

})(TermShell);
