/*
    Terminal shell applets: text processing

    sed sort uniq cut tr nl rev seq paste xargs diff cmp expr basename
    dirname realpath base64 xxd hexdump md5sum sha256sum printenv

    Include after shell.js and applets.js (uses TermShell.util).  Text moves
    through the shell as strings, so binary data survives only where an
    applet reads or writes the file itself (base64 -o, xxd, *sum).
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet, getopt = U.getopt;

    function fail(msg, status) { throw new TS.ShellError(msg, status); }

    // Every line of the inputs, as one list (cat-like).
    function allLines(c, names) {
        var lines = [], hadNl = true;
        var st = U.eachInput(c, names, function (name, text) {
            var sl = U.splitLines(text);
            for (var i = 0; i < sl.lines.length; i++) lines.push(sl.lines[i]);
            hadNl = sl.hadNl || sl.lines.length === 0;
        });
        return {lines: lines, status: st, hadNl: hadNl};
    }

    function outLines(c, lines) {
        if (lines.length) c.out(lines.join("\n") + "\n");
    }

    // Decode the backslash escapes used in tr sets and xargs -d.
    function escapeAt(s, i) {
        var nx = s.charAt(i + 1), map = {n: "\n", t: "\t", r: "\r", f: "\f", v: "\v", a: "\u0007", b: "\b", "\\": "\\"};
        if (has(map, nx)) return {ch: map[nx], len: 2};
        var oct = /^[0-7]{1,3}/.exec(s.substring(i + 1));
        if (oct) return {ch: String.fromCharCode(parseInt(oct[0], 8)), len: 1 + oct[0].length};
        if (nx === "") return {ch: "\\", len: 1};
        return {ch: nx, len: 2};
    }
    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

    // ── sed ─────────────────────────────────────────────────────────────────

    function SedParser(text, ere) {
        this.s = text;
        this.i = 0;
        this.ere = ere;
    }
    SedParser.prototype.peek = function () { return this.s.charAt(this.i); };
    SedParser.prototype.skipWs = function () { while (/[ \t]/.test(this.peek()) && this.i < this.s.length) this.i++; };
    SedParser.prototype.toRegex = function (src, flags) {
        if (src === "") return null;
        try {
            return new RegExp(this.ere ? src : U.basicToExtended(src), flags || "");
        } catch (e) {
            fail("invalid regular expression '" + src + "': " + U.errText(e));
        }
    };
    // Text up to an unescaped delimiter; \delim becomes delim, \n a newline.
    SedParser.prototype.delimited = function (delim, keepEscapes) {
        var out = [];
        while (this.i < this.s.length) {
            var ch = this.s.charAt(this.i);
            if (ch === "\\" && this.i + 1 < this.s.length) {
                var nx = this.s.charAt(this.i + 1);
                if (nx === delim) out.push(delim);
                else if (nx === "n" && !keepEscapes) out.push("\n");
                else out.push("\\" + nx);
                this.i += 2;
                continue;
            }
            if (ch === delim) { this.i++; return out.join(""); }
            out.push(ch);
            this.i++;
        }
        fail("unterminated `s' command");
    };
    SedParser.prototype.address = function () {
        var ch = this.peek(), m;
        if (ch === "$") { this.i++; return {last: true}; }
        m = /^([0-9]+)~([0-9]+)/.exec(this.s.substring(this.i));
        if (m) { this.i += m[0].length; return {first: parseInt(m[1], 10), step: parseInt(m[2], 10)}; }
        m = /^[0-9]+/.exec(this.s.substring(this.i));
        if (m) { this.i += m[0].length; return {line: parseInt(m[0], 10)}; }
        if (ch === "/" || ch === "\\") {
            var delim = "/";
            if (ch === "\\") { this.i++; delim = this.peek(); }
            this.i++;
            var src = this.delimited(delim, false);
            var flags = "";
            if (this.peek() === "I") { flags = "i"; this.i++; }
            return {re: this.toRegex(src, flags), src: src};
        }
        return null;
    };
    SedParser.prototype.text = function () {
        // a text, a\ text, a\<newline>text: up to the end of the line
        this.skipWs();
        if (this.peek() === "\\") {
            this.i++;
            if (this.peek() === "\n") this.i++;
            else this.skipWs();
        }
        var out = [];
        while (this.i < this.s.length && this.peek() !== "\n") {
            if (this.peek() === "\\" && this.i + 1 < this.s.length) {
                out.push(this.s.charAt(this.i + 1) === "n" ? "\n" : this.s.charAt(this.i + 1));
                this.i += 2;
                continue;
            }
            out.push(this.peek());
            this.i++;
        }
        return out.join("");
    };
    SedParser.prototype.label = function () {
        this.skipWs();
        var m = /^[^;\n}]*/.exec(this.s.substring(this.i));
        this.i += m[0].length;
        return m[0].replace(/\s+$/, "");
    };
    SedParser.prototype.parse = function (closing) {
        var cmds = [];
        while (true) {
            while (this.i < this.s.length && /[\s;]/.test(this.peek())) this.i++;
            if (this.i >= this.s.length) {
                if (closing) fail("unmatched `{'");
                return cmds;
            }
            if (this.peek() === "#") {
                while (this.i < this.s.length && this.peek() !== "\n") this.i++;
                continue;
            }
            if (this.peek() === "}") {
                if (!closing) fail("unexpected `}'");
                this.i++;
                return cmds;
            }
            var cmd = {a1: this.address(), a2: null, neg: false};
            if (cmd.a1 && this.peek() === ",") {
                this.i++;
                cmd.a2 = this.address();
                if (!cmd.a2) fail("unexpected `,'");
            }
            this.skipWs();
            if (this.peek() === "!") { cmd.neg = true; this.i++; this.skipWs(); }
            var op = this.peek();
            this.i++;
            cmd.op = op;
            switch (op) {
                case "{": cmd.body = this.parse(true); break;
                case "s":
                    var delim = this.peek();
                    if (delim === "" || delim === "\n" || delim === "\\") fail("unterminated `s' command");
                    this.i++;
                    var src = this.delimited(delim, false);
                    cmd.rep = this.delimited(delim, true);
                    cmd.global = false;
                    cmd.nth = 1;
                    cmd.print = false;
                    var flags = "";
                    while (this.i < this.s.length) {
                        var f = this.peek();
                        if (f === "g") cmd.global = true;
                        else if (f === "p") cmd.print = true;
                        else if (f === "i" || f === "I") flags = "i";
                        else if (/[0-9]/.test(f)) {
                            var num = /^[0-9]+/.exec(this.s.substring(this.i))[0];
                            cmd.nth = parseInt(num, 10);
                            this.i += num.length - 1;
                        } else break;
                        this.i++;
                    }
                    cmd.src = src;
                    cmd.flags = flags;
                    cmd.re = this.toRegex(src, flags);
                    break;
                case "y":
                    var yd = this.peek();
                    this.i++;
                    var from = this.delimited(yd, false), to = this.delimited(yd, false);
                    if (from.length !== to.length) fail("strings for `y' command are different lengths");
                    cmd.from = from;
                    cmd.to = to;
                    break;
                case "a": case "i": case "c":
                    cmd.text = this.text();
                    break;
                case "q": case "Q":
                    this.skipWs();
                    var qm = /^[0-9]+/.exec(this.s.substring(this.i));
                    cmd.code = qm ? parseInt(qm[0], 10) : 0;
                    if (qm) this.i += qm[0].length;
                    break;
                case "b": case "t": case "T": case ":":
                    cmd.label = this.label();
                    if (op === ":" && cmd.label === "") fail("\":\" lacks a label");
                    break;
                case "d": case "D": case "p": case "P": case "n": case "N": case "=":
                case "h": case "H": case "g": case "G": case "x": case "l":
                    break;
                default:
                    fail("unknown command: `" + op + "'");
            }
            cmds.push(cmd);
        }
    };

    // Replacement text for one match: & and \1..\9.
    function sedReplacement(rep, m) {
        var out = [];
        for (var i = 0; i < rep.length; i++) {
            var ch = rep.charAt(i);
            if (ch === "&") { out.push(m[0]); continue; }
            if (ch === "\\" && i + 1 < rep.length) {
                var nx = rep.charAt(++i);
                if (/[0-9]/.test(nx)) out.push(m[parseInt(nx, 10)] === undefined ? "" : m[parseInt(nx, 10)]);
                else if (nx === "n") out.push("\n");
                else if (nx === "t") out.push("\t");
                else out.push(nx);
                continue;
            }
            out.push(ch);
        }
        return out.join("");
    }

    function sedSubstitute(cmd, space, lastRe) {
        var re = cmd.re || lastRe;
        if (!re) fail("no previous regular expression");
        var g = new RegExp(re.source, "g" + (re.ignoreCase ? "i" : "") + (re.multiline ? "m" : ""));
        var count = 0, changed = false;
        var result = space.replace(g, function () {
            var m = Array.prototype.slice.call(arguments, 0, arguments.length - 2);
            count++;
            if (count < cmd.nth || (!cmd.global && count > cmd.nth)) return m[0];
            changed = true;
            return sedReplacement(cmd.rep, m);
        });
        return {text: result, changed: changed, re: re};
    }

    function runSed(c, cmds, lines, opts, emit) {
        var hold = "", appendQueue = [], lastRe = null, quit = null, n = lines.length;
        var labels = {};
        (function index(list) {
            for (var i = 0; i < list.length; i++) {
                if (list[i].op === ":") labels[list[i].label] = true;
                if (list[i].body) index(list[i].body);
            }
        })(cmds);
        var li = 0, space, lineNo = 0, autoprint = !opts.quiet;

        function matchAddr(a, isLast) {
            if (a.last) return isLast;
            if (a.line !== undefined) return lineNo === a.line;
            if (a.step !== undefined) return a.step <= 0 ? lineNo === a.first : lineNo >= a.first && (lineNo - a.first) % a.step === 0;
            var re = a.re || lastRe;
            if (!re) fail("no previous regular expression");
            if (a.re) lastRe = a.re;
            return re.test(space);
        }
        function selected(cmd) {
            var isLast = li >= n, ok;
            if (!cmd.a1) ok = true;
            else if (!cmd.a2) ok = matchAddr(cmd.a1, isLast);
            else if (cmd.active) {
                ok = true;
                if (cmd.a2.line !== undefined) { if (lineNo >= cmd.a2.line) cmd.active = false; }
                else if (matchAddr(cmd.a2, isLast)) cmd.active = false;
            } else if (matchAddr(cmd.a1, isLast)) {
                ok = true;
                cmd.active = true;
                if (cmd.a2.line !== undefined && cmd.a2.line <= lineNo) cmd.active = false;
            } else ok = false;
            return cmd.neg ? !ok : ok;
        }

        // Runs a command list; returns "next" (end of cycle), "delete", "quit" or null.
        function exec(list) {
            for (var k = 0; k < list.length; k++) {
                var cmd = list[k];
                if (!selected(cmd)) continue;
                switch (cmd.op) {
                    case "{":
                        var r = exec(cmd.body);
                        if (r) return r;
                        break;
                    case "s":
                        var res = sedSubstitute(cmd, space, lastRe);
                        lastRe = res.re;
                        if (res.changed) {
                            space = res.text;
                            subst = true;
                            if (cmd.print) emit(space + "\n");
                        }
                        break;
                    case "y":
                        var out = [];
                        for (var j = 0; j < space.length; j++) {
                            var pos = cmd.from.indexOf(space.charAt(j));
                            out.push(pos >= 0 ? cmd.to.charAt(pos) : space.charAt(j));
                        }
                        space = out.join("");
                        break;
                    case "d": return "delete";
                    case "D":
                        var nl = space.indexOf("\n");
                        if (nl < 0) return "delete";
                        space = space.substring(nl + 1);
                        restart = true;
                        return "delete";
                    case "p": emit(space + "\n"); break;
                    case "P": emit(space.split("\n")[0] + "\n"); break;
                    case "l": emit(JSON.stringify(space).slice(1, -1) + "$\n"); break;
                    case "=": emit(lineNo + "\n"); break;
                    case "a": appendQueue.push(cmd.text + "\n"); break;
                    case "i": emit(cmd.text + "\n"); break;
                    case "c":
                        if (!cmd.a2 || !cmd.active) emit(cmd.text + "\n");
                        return "delete";
                    case "q": quit = cmd.code; return "quit";
                    case "Q": quit = cmd.code; return "quitnow";
                    case "h": hold = space; break;
                    case "H": hold = hold + "\n" + space; break;
                    case "g": space = hold; break;
                    case "G": space = space + "\n" + hold; break;
                    case "x": var t = space; space = hold; hold = t; break;
                    case "n":
                        if (li >= n) { return "quit"; }
                        if (autoprint) emit(space + "\n");
                        flushAppends();
                        space = lines[li++];
                        lineNo++;
                        break;
                    case "N":
                        if (li >= n) return "quit";
                        flushAppends();
                        space = space + "\n" + lines[li++];
                        lineNo++;
                        break;
                    case "b": case "t": case "T":
                        var jump = cmd.op === "b" || (cmd.op === "t" ? subst : !subst);
                        if (cmd.op !== "b") subst = false;
                        if (jump) {
                            if (cmd.label === "") return "next";
                            if (!has(labels, cmd.label)) fail("can't find label for jump to `" + cmd.label + "'");
                            throw {sedJump: cmd.label};
                        }
                        break;
                }
            }
            return null;
        }
        function flushAppends() {
            for (var q = 0; q < appendQueue.length; q++) emit(appendQueue[q]);
            appendQueue = [];
        }
        // A jump restarts the script from the label; labels sit at the top level.
        function runFrom(label) {
            var start = 0;
            if (label !== null) {
                for (var s = 0; s < cmds.length; s++) if (cmds[s].op === ":" && cmds[s].label === label) start = s + 1;
            }
            return exec(cmds.slice(start));
        }

        var subst = false, restart = false;
        while (li < n || restart) {
            if (!restart) {
                space = lines[li++];
                lineNo++;
            }
            restart = false;
            subst = false;
            if (lineNo % 200 === 0) c.checkInterrupt();
            var result, label = null, jumps = 0;
            while (true) {
                try {
                    result = runFrom(label);
                    break;
                } catch (e) {
                    if (e && e.sedJump !== undefined) {
                        label = e.sedJump;
                        if (++jumps > 100000) fail("too many jumps");
                        continue;
                    }
                    throw e;
                }
            }
            if (result === "quitnow") return quit;
            if (result !== "delete" && autoprint) emit(space + "\n");
            flushAppends();
            if (result === "quit") return quit === null ? 0 : quit;
        }
        return 0;
    }

    applet("sed", "[-nEri] [-e SCRIPT | -f FILE]... [SCRIPT] [FILE]...", "stream editor: s///, d, p, a, i, c, y, ranges", function (c) {
        var o = getopt(c.args, "nErsie:f:z"), scripts = [], k;
        for (k = 0; k < o.seq.length; k++) {
            scripts.push(o.seq[k][0] === "e" ? o.seq[k][1] : U.readInput(c, o.seq[k][1]).replace(/\n$/, ""));
        }
        var files = o.args.slice(0);
        if (scripts.length === 0) {
            if (!files.length) fail("usage: sed [-nEri] SCRIPT [FILE]...", 1);
            scripts.push(files.shift());
        }
        var cmds = new SedParser(scripts.join("\n"), o.f.E || o.f.r).parse(false);
        var st = 0, code = 0;
        if (o.f.i) {
            if (!files.length) fail("no input files");
            for (k = 0; k < files.length; k++) {
                var text;
                try { text = U.readInput(c, files[k]); } catch (e) { c.warn(U.errText(e)); st = 1; continue; }
                var sl = U.splitLines(text), out = [];
                resetSed(cmds);
                code = runSed(c, cmds, sl.lines, {quiet: o.f.n}, function (s) { out.push(s); });
                var result = out.join("");
                if (!sl.hadNl && result.charAt(result.length - 1) === "\n") result = result.substring(0, result.length - 1);
                U.writeText(c, files[k], result, false);
            }
            return st || code;
        }
        var input = allLines(c, files);
        var buf = [];
        code = runSed(c, cmds, input.lines, {quiet: o.f.n}, function (s) { buf.push(s); });
        var all = buf.join("");
        if (!input.hadNl && all.charAt(all.length - 1) === "\n") all = all.substring(0, all.length - 1);
        c.out(all);
        return input.status || code;
    });

    // Range state starts over for every file of sed -i.
    function resetSed(list) {
        for (var i = 0; i < list.length; i++) {
            list[i].active = false;
            if (list[i].body) resetSed(list[i].body);
        }
    }

    // ── sort ────────────────────────────────────────────────────────────────

    function humanValue(s) {
        var m = /^\s*([-+]?[0-9]*\.?[0-9]+)\s*([KMGTPE]?)/i.exec(s);
        if (!m) return 0;
        var mult = {"": 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18};
        return parseFloat(m[1]) * mult[m[2].toUpperCase()];
    }
    function numericValue(s) {
        var m = /^\s*[-+]?([0-9]+\.?[0-9]*|\.[0-9]+)/.exec(s);
        return m ? parseFloat(m[0]) : 0;
    }
    function versionCompare(a, b) {
        var ra = a.match(/[0-9]+|[^0-9]+/g) || [], rb = b.match(/[0-9]+|[^0-9]+/g) || [];
        for (var i = 0; i < ra.length && i < rb.length; i++) {
            var x = ra[i], y = rb[i];
            if (/^[0-9]/.test(x) && /^[0-9]/.test(y)) {
                var d = parseInt(x, 10) - parseInt(y, 10);
                if (d !== 0) return d < 0 ? -1 : 1;
            } else if (x !== y) return x < y ? -1 : 1;
        }
        return ra.length - rb.length;
    }

    function compareBy(flags) {
        return function (a, b) {
            var r;
            if (flags.n) { r = numericValue(a) - numericValue(b); r = r < 0 ? -1 : (r > 0 ? 1 : 0); }
            else if (flags.h) { r = humanValue(a) - humanValue(b); r = r < 0 ? -1 : (r > 0 ? 1 : 0); }
            else if (flags.V) r = versionCompare(a, b);
            else {
                if (flags.f) { a = a.toLowerCase(); b = b.toLowerCase(); }
                if (flags.b) { a = a.replace(/^\s+/, ""); b = b.replace(/^\s+/, ""); }
                r = a < b ? -1 : (a > b ? 1 : 0);
            }
            return flags.r ? -r : r;
        };
    }

    applet("sort", "[-bcfhnrsuV] [-k F[,G][nr]] [-t SEP] [-o FILE] [FILE]...", "sort lines", function (c) {
        var keys = [], args = [], k, a;
        // -k may repeat: take them out before getopt
        for (k = 0; k < c.args.length; k++) {
            a = c.args[k];
            if (a === "-k" && k + 1 < c.args.length) { keys.push(c.args[++k]); continue; }
            if (/^-k./.test(a)) { keys.push(a.substring(2)); continue; }
            args.push(a);
        }
        var o = getopt(args, "bcfhnrsuVt:o:"), f = o.f, sep = o.v.t;
        if (sep !== undefined && sep.length !== 1) fail("multi-character tab '" + sep + "'", 2);
        var global = {n: f.n, h: f.h, V: f.V, f: f.f, b: f.b, r: f.r};
        var keyDefs = [];
        for (k = 0; k < keys.length; k++) {
            var m = /^([0-9]+)(?:\.[0-9]+)?([a-zA-Z]*)(?:,([0-9]+)(?:\.[0-9]+)?([a-zA-Z]*))?$/.exec(keys[k]);
            if (!m) fail("invalid key '" + keys[k] + "'", 2);
            var kf = {}, letters = (m[2] || "") + (m[4] || "");
            for (var l = 0; l < letters.length; l++) kf[letters.charAt(l)] = true;
            if (!letters) kf = global;
            keyDefs.push({start: parseInt(m[1], 10), end: m[3] ? parseInt(m[3], 10) : null, cmp: compareBy(kf)});
        }
        function keyOf(line, def) {
            var fields = sep !== undefined ? line.split(sep) : line.replace(/^\s+/, "").split(/\s+/);
            var end = def.end === null ? fields.length : def.end;
            return fields.slice(def.start - 1, end).join(sep !== undefined ? sep : " ");
        }
        var whole = compareBy(global);
        function cmp(x, y) {
            for (var i = 0; i < keyDefs.length; i++) {
                var r = keyDefs[i].cmp(keyOf(x, keyDefs[i]), keyOf(y, keyDefs[i]));
                if (r !== 0) return r;
            }
            if (keyDefs.length && !f.s) {
                var raw = x < y ? -1 : (x > y ? 1 : 0);
                return f.r ? -raw : raw;
            }
            if (keyDefs.length) return 0;
            var w = whole(x, y);
            if (w !== 0 || f.s || !(f.n || f.h || f.V || f.f || f.b)) return w;
            var last = x < y ? -1 : (x > y ? 1 : 0);
            return f.r ? -last : last;
        }
        var input = allLines(c, o.args), lines = input.lines;
        if (f.c) {
            for (k = 1; k < lines.length; k++) {
                var bad = cmp(lines[k - 1], lines[k]);
                if (bad > 0 || (f.u && bad === 0)) {
                    c.err("sort: " + (o.args[0] || "-") + ":" + (k + 1) + ": disorder: " + lines[k] + "\n");
                    return 1;
                }
            }
            return input.status;
        }
        lines.sort(cmp);
        if (f.u) {
            var uniq = [];
            for (k = 0; k < lines.length; k++) {
                if (k === 0 || cmp(lines[k - 1], lines[k]) !== 0) uniq.push(lines[k]);
            }
            lines = uniq;
        }
        var text = lines.length ? lines.join("\n") + "\n" : "";
        if (o.v.o !== undefined) U.writeText(c, o.v.o, text, false);
        else c.out(text);
        return input.status;
    });

    // ── uniq ────────────────────────────────────────────────────────────────

    applet("uniq", "[-cdiu] [-f N] [-s N] [INPUT [OUTPUT]]", "drop repeated adjacent lines", function (c) {
        var o = getopt(c.args, "cdiuf:s:"), f = o.f;
        var skipFields = o.v.f !== undefined ? U.countArg(c, o.v.f, "fields") : 0;
        var skipChars = o.v.s !== undefined ? U.countArg(c, o.v.s, "chars") : 0;
        var input = allLines(c, o.args.length ? [o.args[0]] : []), lines = input.lines;
        function key(line) {
            var s = line;
            for (var i = 0; i < skipFields; i++) s = s.replace(/^\s*\S+/, "");
            s = s.substring(skipChars);
            return f.i ? s.toLowerCase() : s;
        }
        var out = [], i = 0;
        while (i < lines.length) {
            var j = i + 1, kk = key(lines[i]);
            while (j < lines.length && key(lines[j]) === kk) j++;
            var count = j - i;
            if ((!f.d || count > 1) && (!f.u || count === 1)) {
                out.push(f.c ? U.pad(count, 7) + " " + lines[i] : lines[i]);
            }
            i = j;
        }
        var text = out.length ? out.join("\n") + "\n" : "";
        if (o.args.length > 1) U.writeText(c, o.args[1], text, false);
        else c.out(text);
        return input.status;
    });

    // ── cut ─────────────────────────────────────────────────────────────────

    function parseRanges(spec) {
        var parts = spec.split(","), out = [];
        for (var i = 0; i < parts.length; i++) {
            var m = /^([0-9]*)(-?)([0-9]*)$/.exec(parts[i]);
            if (!m || (m[1] === "" && m[3] === "")) fail("invalid field list '" + spec + "'");
            var from = m[1] === "" ? 1 : parseInt(m[1], 10);
            var to = m[2] === "" ? from : (m[3] === "" ? Infinity : parseInt(m[3], 10));
            if (from < 1) fail("fields are numbered from 1");
            out.push([from, to]);
        }
        return out;
    }
    function inRanges(ranges, n) {
        for (var i = 0; i < ranges.length; i++) if (n >= ranges[i][0] && n <= ranges[i][1]) return true;
        return false;
    }

    applet("cut", "-f LIST [-d DELIM] [-s] | -c LIST [FILE]...", "print selected fields or characters", function (c) {
        var o = getopt(c.args, "b:c:f:d:sn"), f = o.f;
        var spec = o.v.f !== undefined ? o.v.f : (o.v.c !== undefined ? o.v.c : o.v.b);
        if (spec === undefined) fail("you must specify a list of bytes, characters, or fields");
        var ranges = parseRanges(spec), byField = o.v.f !== undefined;
        var delim = o.v.d !== undefined ? o.v.d : "\t";
        if (delim.length !== 1) fail("the delimiter must be a single character");
        var input = allLines(c, o.args), out = [];
        for (var i = 0; i < input.lines.length; i++) {
            var line = input.lines[i];
            if (byField) {
                if (line.indexOf(delim) < 0) { if (!f.s) out.push(line); continue; }
                var fields = line.split(delim), keep = [];
                for (var j = 0; j < fields.length; j++) if (inRanges(ranges, j + 1)) keep.push(fields[j]);
                out.push(keep.join(delim));
            } else {
                var chars = [];
                for (var x = 0; x < line.length; x++) if (inRanges(ranges, x + 1)) chars.push(line.charAt(x));
                out.push(chars.join(""));
            }
        }
        outLines(c, out);
        return input.status;
    });

    // ── tr ──────────────────────────────────────────────────────────────────

    var TR_CLASSES = {
        alpha: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
        upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        lower: "abcdefghijklmnopqrstuvwxyz",
        digit: "0123456789",
        alnum: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
        xdigit: "0123456789ABCDEFabcdef",
        space: " \t\n\r\f\v",
        blank: " \t",
        punct: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
    };

    function trSet(spec) {
        var out = [], i = 0;
        function charAt() {
            if (spec.charAt(i) === "\\" && i + 1 <= spec.length) {
                var e = escapeAt(spec, i);
                i += e.len;
                return e.ch;
            }
            return spec.charAt(i++);
        }
        while (i < spec.length) {
            if (spec.charAt(i) === "[" && spec.charAt(i + 1) === ":") {
                var end = spec.indexOf(":]", i + 2);
                if (end > 0) {
                    var cls = spec.substring(i + 2, end);
                    if (!has(TR_CLASSES, cls)) fail("invalid character class '" + cls + "'");
                    out = out.concat(TR_CLASSES[cls].split(""));
                    i = end + 2;
                    continue;
                }
            }
            var ch = charAt();
            if (spec.charAt(i) === "-" && i + 1 < spec.length) {
                i++;
                var last = charAt();
                if (last.charCodeAt(0) < ch.charCodeAt(0)) fail("range-endpoints of '" + ch + "-" + last + "' are in reverse collating sequence order");
                for (var code = ch.charCodeAt(0); code <= last.charCodeAt(0); code++) out.push(String.fromCharCode(code));
                continue;
            }
            out.push(ch);
        }
        return out;
    }

    applet("tr", "[-cds] SET1 [SET2]", "translate, squeeze or delete characters", function (c) {
        var o = getopt(c.args, "cdsC"), f = o.f, comp = f.c || f.C;
        if (!o.args.length) fail("missing operand");
        var set1 = trSet(o.args[0]), set2 = o.args.length > 1 ? trSet(o.args[1]) : null;
        if (!f.d && !f.s && !set2) fail("missing operand after '" + o.args[0] + "'");
        var in1 = {}, k;
        for (k = 0; k < set1.length; k++) in1[set1[k]] = k;
        function member(ch) { return comp ? !has(in1, ch) : has(in1, ch); }
        var map = null;
        if (set2 && !f.d) {
            map = {};
            if (!comp) {
                for (k = 0; k < set1.length; k++) map[set1[k]] = set2[Math.min(k, set2.length - 1)];
            }
        }
        var squeezeSet = {};
        var sq = f.d ? (set2 || []) : (set2 || set1);
        for (k = 0; k < sq.length; k++) squeezeSet[sq[k]] = true;
        var text = c.stdin ? c.stdin.readAll() : "", out = [], prev = null;
        for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (f.d && member(ch)) continue;
            if (map) {
                if (comp) { if (!has(in1, ch)) ch = set2[set2.length - 1]; }
                else if (has(map, ch)) ch = map[ch];
            }
            if (f.s && ch === prev && has(squeezeSet, ch)) continue;
            out.push(ch);
            prev = ch;
        }
        c.out(out.join(""));
        return 0;
    });

    // ── nl / rev / seq / paste ──────────────────────────────────────────────

    applet("nl", "[-b a|t|n] [-w N] [-s SEP] [-v N] [-i N] [FILE]...", "number lines", function (c) {
        var o = getopt(c.args, "b:w:s:v:i:");
        var style = o.v.b || "t", width = o.v.w ? U.countArg(c, o.v.w, "width") : 6, sepr = o.v.s !== undefined ? o.v.s : "\t";
        var n = o.v.v ? parseInt(o.v.v, 10) : 1, inc = o.v.i ? parseInt(o.v.i, 10) : 1;
        var input = allLines(c, o.args), out = [];
        for (var i = 0; i < input.lines.length; i++) {
            var line = input.lines[i];
            if (style === "a" || (style === "t" && line !== "")) { out.push(U.pad(n, width) + sepr + line); n += inc; }
            else out.push(line === "" ? "" : U.pad("", width) + " " + line);
        }
        outLines(c, out);
        return input.status;
    });

    applet("rev", "[FILE]...", "reverse the characters of every line", function (c) {
        var input = allLines(c, c.args), out = [];
        for (var i = 0; i < input.lines.length; i++) {
            var s = input.lines[i], chars = [];
            for (var j = 0; j < s.length; j++) {
                var code = s.charCodeAt(j);
                if (code >= 0xD800 && code <= 0xDBFF && j + 1 < s.length) { chars.push(s.substr(j, 2)); j++; }
                else chars.push(s.charAt(j));
            }
            out.push(chars.reverse().join(""));
        }
        outLines(c, out);
        return input.status;
    });

    applet("seq", "[-w] [-s SEP] [FIRST [INCREMENT]] LAST", "print a sequence of numbers", function (c) {
        var args = [], k, sepr = "\n", wide = false;
        for (k = 0; k < c.args.length; k++) {
            var a = c.args[k];
            if (a === "-w") { wide = true; continue; }
            if (a === "-s" && k + 1 < c.args.length) { sepr = c.args[++k]; continue; }
            if (/^-s./.test(a)) { sepr = a.substring(2); continue; }
            args.push(a);
        }
        if (args.length < 1 || args.length > 3) fail("usage: seq [-w] [-s SEP] [FIRST [INCREMENT]] LAST");
        for (k = 0; k < args.length; k++) {
            if (!/^[-+]?([0-9]+\.?[0-9]*|\.[0-9]+)$/.test(args[k])) fail("invalid floating point argument: '" + args[k] + "'");
        }
        var first = args.length > 1 ? parseFloat(args[0]) : 1;
        var inc = args.length > 2 ? parseFloat(args[1]) : 1;
        var last = parseFloat(args[args.length - 1]);
        if (inc === 0) fail("invalid zero increment value: '0'");
        var decimals = 0;
        for (k = 0; k < args.length - 1; k++) {
            var dot = args[k].indexOf(".");
            if (dot >= 0) decimals = Math.max(decimals, args[k].length - dot - 1);
        }
        var nums = [], count = 0;
        for (var v = first; inc > 0 ? v <= last + 1e-10 : v >= last - 1e-10; v = first + (++count) * inc) {
            if (count % 1000 === 0) c.checkInterrupt();
            nums.push(v.toFixed(decimals));
        }
        if (wide) {
            var w = 0;
            for (k = 0; k < nums.length; k++) w = Math.max(w, nums[k].replace("-", "").length);
            for (k = 0; k < nums.length; k++) {
                var neg = nums[k].charAt(0) === "-", body = neg ? nums[k].substring(1) : nums[k];
                while (body.length < w) body = "0" + body;
                nums[k] = (neg ? "-" : "") + body;
            }
        }
        if (nums.length) c.out(nums.join(sepr) + "\n");
        return 0;
    });

    applet("paste", "[-s] [-d LIST] [FILE]...", "merge lines of files side by side", function (c) {
        var o = getopt(c.args, "sd:");
        var delims = o.v.d !== undefined ? trSet(o.v.d.replace(/-/g, "\\-")) : ["\t"];
        if (!delims.length) delims = [""];
        var names = o.args.length ? o.args : ["-"], files = [], st = 0, k;
        for (k = 0; k < names.length; k++) {
            try { files.push(U.splitLines(U.readInput(c, names[k])).lines); }
            catch (e) { c.warn(U.errText(e)); st = 1; files.push([]); }
        }
        function joinWith(list) {
            var s = "";
            for (var i = 0; i < list.length; i++) s += (i > 0 ? delims[(i - 1) % delims.length] : "") + list[i];
            return s;
        }
        var out = [];
        if (o.f.s) {
            for (k = 0; k < files.length; k++) out.push(joinWith(files[k]));
        } else {
            var rows = 0;
            for (k = 0; k < files.length; k++) rows = Math.max(rows, files[k].length);
            for (var r = 0; r < rows; r++) {
                var cells = [];
                for (k = 0; k < files.length; k++) cells.push(r < files[k].length ? files[k][r] : "");
                out.push(joinWith(cells));
            }
        }
        outLines(c, out);
        return st;
    });

    // ── xargs ───────────────────────────────────────────────────────────────

    function xargsSplit(text) {
        var out = [], cur = [], q = null, started = false;
        for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (q) {
                if (ch === q) q = null;
                else cur.push(ch);
                continue;
            }
            if (ch === "'" || ch === '"') { q = ch; started = true; continue; }
            if (ch === "\\" && i + 1 < text.length) { cur.push(text.charAt(++i)); started = true; continue; }
            if (/\s/.test(ch)) {
                if (started) { out.push(cur.join("")); cur = []; started = false; }
                continue;
            }
            cur.push(ch);
            started = true;
        }
        if (q) fail("unmatched " + (q === "'" ? "single" : "double") + " quote");
        if (started) out.push(cur.join(""));
        return out;
    }

    applet("xargs", "[-0rt] [-n N] [-I STR] [-d DELIM] [COMMAND [ARG]...]", "run a command with arguments from standard input", function (c) {
        // options end at the first non-option: that is the command
        var k = 0, opts = {n: null, I: null, d: null, zero: false, r: false, t: false};
        while (k < c.args.length && c.args[k].charAt(0) === "-" && c.args[k].length > 1) {
            var a = c.args[k];
            if (a === "--") { k++; break; }
            if (a === "-0") opts.zero = true;
            else if (a === "-r") opts.r = true;
            else if (a === "-t") opts.t = true;
            else if (a === "-n" || a === "-I" || a === "-d") {
                if (k + 1 >= c.args.length) fail("option requires an argument -- '" + a.charAt(1) + "'");
                opts[a.charAt(1)] = c.args[++k];
            } else if (/^-n[0-9]+$/.test(a)) opts.n = a.substring(2);
            else if (/^-I./.test(a)) opts.I = a.substring(2);
            else fail("invalid option -- '" + a.substring(1) + "'");
            k++;
        }
        var cmd = c.args.slice(k);
        if (!cmd.length) cmd = ["echo"];
        var text = c.stdin ? c.stdin.readAll() : "", items;
        if (opts.I !== null) {
            items = U.splitLines(text).lines;
            for (var t = 0; t < items.length; t++) items[t] = items[t].replace(/^\s+/, "");
            items = items.filter(function (s) { return s !== ""; });
        } else if (opts.zero || opts.d !== null) {
            var d = opts.zero ? "\u0000" : trSet(opts.d.replace(/-/g, "\\-")).join("");
            items = text.split(d);
            if (items.length && items[items.length - 1].replace(/\n$/, "") === "") items.pop();
        } else {
            items = xargsSplit(text);
        }
        if (!items.length && (opts.r || opts.I !== null)) return 0;
        var per = opts.I !== null ? 1 : (opts.n !== null ? U.countArg(c, opts.n, "arguments") : items.length || 1);
        if (per < 1) fail("value for -n must be at least 1");
        var status = 0, io = {stdin: new TS.Reader(""), out: c.out, err: c.err, tty: c.tty};
        for (var i = 0; i < Math.max(items.length, 1); i += per) {
            c.checkInterrupt();
            var batch = items.slice(i, i + per), argv;
            if (opts.I !== null) {
                argv = cmd.map(function (s) { return s.split(opts.I).join(batch[0]); });
            } else {
                argv = cmd.concat(batch);
            }
            if (opts.t) c.err(argv.join(" ") + "\n");
            var r = c.sh.invoke(argv, io);
            if (r === 127) return 127;
            if (r !== 0) status = 123;
        }
        return status;
    });

    // ── diff / cmp ──────────────────────────────────────────────────────────

    var NO_NL = "\u0000\u0001no-newline";

    // Myers' O((N+M)D) edit script: ops of {t: " " | "-" | "+", text}.
    function diffOps(a, b, c) {
        var n = a.length, m = b.length, v = {1: 0}, trace = [], d, k;
        outer:
        for (d = 0; d <= n + m; d++) {
            if (d % 50 === 0) c.checkInterrupt();
            var snap = {};
            for (k = -d - 1; k <= d + 1; k++) if (v[k] !== undefined) snap[k] = v[k];
            trace.push(snap);
            for (k = -d; k <= d; k += 2) {
                var x = (k === -d || (k !== d && v[k - 1] < v[k + 1])) ? v[k + 1] : v[k - 1] + 1;
                var y = x - k;
                while (x < n && y < m && a[x] === b[y]) { x++; y++; }
                v[k] = x;
                if (x >= n && y >= m) break outer;
            }
        }
        var ops = [], px = n, py = m;
        for (d = trace.length - 1; d >= 0; d--) {
            var tv = trace[d], kk = px - py;
            var prevK = (kk === -d || (kk !== d && tv[kk - 1] < tv[kk + 1])) ? kk + 1 : kk - 1;
            var prevX = tv[prevK] === undefined ? 0 : tv[prevK], prevY = prevX - prevK;
            while (px > prevX && py > prevY) { ops.push({t: " ", text: a[px - 1]}); px--; py--; }
            if (d > 0) {
                if (px === prevX) { ops.push({t: "+", text: b[py - 1]}); py--; }
                else { ops.push({t: "-", text: a[px - 1]}); px--; }
            }
        }
        ops.reverse();
        return ops;
    }

    function unifiedHunks(ops, ctx) {
        var oldNo = [], newNo = [], o = 1, nn = 1, i;
        for (i = 0; i < ops.length; i++) {
            oldNo.push(o);
            newNo.push(nn);
            if (ops[i].t !== "+") o++;
            if (ops[i].t !== "-") nn++;
        }
        var out = [], pos = 0, lastEnd = 0;
        while (pos < ops.length) {
            var j = pos;
            while (j < ops.length && ops[j].t === " ") j++;
            if (j >= ops.length) break;
            var start = Math.max(lastEnd, j - ctx), lastChange = j, e = j;
            while (e < ops.length) {
                if (ops[e].t !== " ") lastChange = e;
                if (e - lastChange > 2 * ctx) break;
                e++;
            }
            var end = Math.min(ops.length, lastChange + ctx + 1);
            var oc = 0, nc = 0, body = [];
            for (i = start; i < end; i++) {
                if (ops[i].t !== "+") oc++;
                if (ops[i].t !== "-") nc++;
                var text = ops[i].text, missing = false;
                if (text.length >= NO_NL.length && text.substring(text.length - NO_NL.length) === NO_NL) {
                    text = text.substring(0, text.length - NO_NL.length);
                    missing = true;
                }
                body.push(ops[i].t + text);
                if (missing) body.push("\\ No newline at end of file");
            }
            var os = oc === 0 ? oldNo[start] - 1 : oldNo[start];
            var ns = nc === 0 ? newNo[start] - 1 : newNo[start];
            out.push("@@ -" + os + (oc === 1 ? "" : "," + oc) + " +" + ns + (nc === 1 ? "" : "," + nc) + " @@");
            out = out.concat(body);
            lastEnd = end;
            pos = end;
        }
        return out;
    }

    function diffLinesOf(text) {
        var sl = U.splitLines(text);
        if (!sl.hadNl && sl.lines.length) sl.lines[sl.lines.length - 1] += NO_NL;
        return sl.lines;
    }

    applet("diff", "[-qu] [-U N] FILE1 FILE2", "compare files line by line (unified format)", function (c) {
        var o = getopt(c.args, "quU:aibw"), f = o.f;
        if (o.args.length !== 2) fail("usage: diff [-qu] FILE1 FILE2", 2);
        var ctx = o.v.U !== undefined ? U.countArg(c, o.v.U, "context lines") : 3;
        var ta, tb;
        try { ta = U.readInput(c, o.args[0]); tb = U.readInput(c, o.args[1]); }
        catch (e) { c.warn(U.errText(e)); return 2; }
        if (ta === tb) return 0;
        if (f.q) { c.out("Files " + o.args[0] + " and " + o.args[1] + " differ\n"); return 1; }
        var norm = function (s) {
            if (f.i) s = s.toLowerCase();
            if (f.w) s = s.replace(/[ \t]+/g, "");
            else if (f.b) s = s.replace(/[ \t]+/g, " ").replace(/ $/, "");
            return s;
        };
        var la = diffLinesOf(ta), lb = diffLinesOf(tb);
        var ka = la.map(norm), kb = lb.map(norm);
        var ops = diffOps(ka, kb, c);
        // put the original text back
        var ia = 0, ib = 0, changed = false;
        for (var i = 0; i < ops.length; i++) {
            if (ops[i].t === " ") { ops[i].text = la[ia++]; ib++; }
            else if (ops[i].t === "-") { ops[i].text = la[ia++]; changed = true; }
            else { ops[i].text = lb[ib++]; changed = true; }
        }
        if (!changed) return 0;
        c.out("--- " + o.args[0] + "\n+++ " + o.args[1] + "\n" + unifiedHunks(ops, ctx).join("\n") + "\n");
        return 1;
    });

    applet("cmp", "[-s] FILE1 FILE2", "compare two files byte by byte", function (c) {
        var o = getopt(c.args, "sl");
        if (o.args.length !== 2) fail("usage: cmp [-s] FILE1 FILE2", 2);
        var a, b;
        try { a = U.inputBytes(c, o.args[0]); b = U.inputBytes(c, o.args[1]); }
        catch (e) { if (!o.f.s) c.warn(U.errText(e)); return 2; }
        var line = 1, n = Math.min(a.length, b.length);
        for (var i = 0; i < n; i++) {
            if (a[i] !== b[i]) {
                if (!o.f.s) c.out(o.args[0] + " " + o.args[1] + " differ: byte " + (i + 1) + ", line " + line + "\n");
                return 1;
            }
            if (a[i] === 10) line++;
        }
        if (a.length === b.length) return 0;
        if (!o.f.s) c.err("cmp: EOF on " + (a.length < b.length ? o.args[0] : o.args[1]) + " after byte " + n + "\n");
        return 1;
    });

    // ── expr ────────────────────────────────────────────────────────────────

    applet("expr", "EXPRESSION", "evaluate arithmetic, comparison and string expressions", function (c) {
        var a = c.args, p = 0;
        function isInt(v) { return /^[-+]?[0-9]+$/.test(String(v)); }
        function num(v) {
            if (!isInt(v)) fail("non-integer argument", 2);
            return parseInt(v, 10);
        }
        function truthy(v) { return v !== "" && !(isInt(v) && parseInt(v, 10) === 0); }
        function orE() {
            var l = andE();
            while (a[p] === "|") { p++; var r = andE(); l = truthy(l) ? l : (truthy(r) ? r : 0); }
            return l;
        }
        function andE() {
            var l = cmpE();
            while (a[p] === "&") { p++; var r = cmpE(); l = truthy(l) && truthy(r) ? l : 0; }
            return l;
        }
        function cmpE() {
            var l = addE();
            while (["=", "!=", "<", "<=", ">", ">="].indexOf(a[p]) >= 0) {
                var op = a[p++], r = addE(), x = l, y = r;
                if (isInt(l) && isInt(r)) { x = parseInt(l, 10); y = parseInt(r, 10); }
                else { x = String(l); y = String(r); }
                var res = op === "=" ? x === y : op === "!=" ? x !== y : op === "<" ? x < y :
                          op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
                l = res ? 1 : 0;
            }
            return l;
        }
        function addE() {
            var l = mulE();
            while (a[p] === "+" || a[p] === "-") { var op = a[p++], r = mulE(); l = op === "+" ? num(l) + num(r) : num(l) - num(r); }
            return l;
        }
        function mulE() {
            var l = matchE();
            while (a[p] === "*" || a[p] === "/" || a[p] === "%") {
                var op = a[p++], r = matchE(), x = num(l), y = num(r);
                if (op !== "*" && y === 0) fail("division by zero", 2);
                l = op === "*" ? x * y : (op === "/" ? (x / y < 0 ? Math.ceil(x / y) : Math.floor(x / y)) : x % y);
            }
            return l;
        }
        function regexMatch(s, pat) {
            var re;
            try { re = new RegExp("^(?:" + U.basicToExtended(pat) + ")"); } catch (e) { fail("invalid regular expression", 2); }
            var m = re.exec(String(s));
            if (/\\\(/.test(pat)) return m && m[1] !== undefined ? m[1] : "";
            return m ? m[0].length : 0;
        }
        function matchE() {
            var l = primary();
            while (a[p] === ":") { p++; l = regexMatch(l, primary()); }
            return l;
        }
        function primary() {
            if (p >= a.length) fail("syntax error: missing argument", 2);
            var t = a[p++];
            if (t === "(") {
                var v = orE();
                if (a[p] !== ")") fail("syntax error: expecting ')'", 2);
                p++;
                return v;
            }
            if (t === "length") return String(primary()).length;
            if (t === "substr") {
                var s = String(primary()), pos = num(primary()), len = num(primary());
                return pos < 1 || len < 1 ? "" : s.substr(pos - 1, len);
            }
            if (t === "index") {
                var str = String(primary()), chars = String(primary()), best = 0;
                for (var i = 0; i < str.length; i++) if (chars.indexOf(str.charAt(i)) >= 0) { best = i + 1; break; }
                return best;
            }
            if (t === "match") { var ms = primary(); return regexMatch(ms, primary()); }
            if (t === "+") return primary();
            return t;
        }
        if (!a.length) fail("missing operand", 2);
        var result = orE();
        if (p < a.length) fail("syntax error: unexpected argument '" + a[p] + "'", 2);
        c.out(result + "\n");
        return truthy(result) ? 0 : 1;
    });

    // ── names ───────────────────────────────────────────────────────────────

    function stripSlashes(s) {
        if (/^[^\/]+:\/+$/.test(s)) return s.replace(/\/+$/, "/");
        var t = s.replace(/\/+$/, "");
        return t === "" && s !== "" ? "/" : t;
    }
    function baseOf(s) {
        s = stripSlashes(s);
        if (s === "/" || /:\/$/.test(s)) return s;
        var k = s.lastIndexOf("/");
        return k < 0 ? s : s.substring(k + 1);
    }

    applet("basename", "NAME [SUFFIX] | -a [-s SUFFIX] NAME...", "strip the folders (and a suffix) from names", function (c) {
        var o = getopt(c.args, "as:z"), names = o.args, suffix = o.v.s;
        if (!names.length) fail("missing operand");
        if (!o.f.a && o.v.s === undefined) {
            if (names.length > 2) fail("extra operand '" + names[2] + "'");
            suffix = names[1];
            names = [names[0]];
        }
        var out = [];
        for (var i = 0; i < names.length; i++) {
            var b = baseOf(names[i]);
            if (suffix && b !== suffix && b.length > suffix.length && b.substring(b.length - suffix.length) === suffix) {
                b = b.substring(0, b.length - suffix.length);
            }
            out.push(b);
        }
        outLines(c, out);
        return 0;
    });

    applet("dirname", "NAME...", "strip the last part of names", function (c) {
        if (!c.args.length) fail("missing operand");
        var out = [];
        for (var i = 0; i < c.args.length; i++) {
            var s = stripSlashes(c.args[i]);
            if (s === "/" || /:\/$/.test(s)) { out.push(s); continue; }
            var k = s.lastIndexOf("/");
            if (k < 0) out.push(".");
            else if (k === 0) out.push("/");
            else if (s.charAt(k - 1) === ":") out.push(s.substring(0, k + 1));
            else out.push(s.substring(0, k).replace(/\/+$/, ""));
        }
        outLines(c, out);
        return 0;
    });

    applet("realpath", "[-em] PATH...", "print absolute virtual paths", function (c) {
        var o = getopt(c.args, "emsq"), st = 0, out = [];
        if (!o.args.length) fail("missing operand");
        for (var i = 0; i < o.args.length; i++) {
            var p = c.resolve(o.args[i]);
            if (!o.f.m && !c.exists(p) && (o.f.e || !c.isDir(P.parent(p)))) {
                if (!o.f.q) c.warn(o.args[i] + ": No such file or directory");
                st = 1;
                continue;
            }
            out.push(p);
        }
        outLines(c, out);
        return st;
    });

    applet("printenv", "[NAME]...", "print exported variables", function (c) {
        var sh = c.sh, k;
        if (!c.args.length) {
            var names = Object.keys(sh.exported).sort();
            for (k = 0; k < names.length; k++) {
                if (has(sh.vars, names[k])) c.out(names[k] + "=" + sh.vars[names[k]] + "\n");
            }
            return 0;
        }
        var st = 0;
        for (k = 0; k < c.args.length; k++) {
            if (has(sh.vars, c.args[k]) && has(sh.exported, c.args[k])) c.out(sh.vars[c.args[k]] + "\n");
            else st = 1;
        }
        return st;
    });

    // ── base64 / xxd / hexdump ──────────────────────────────────────────────

    applet("base64", "[-d] [-w COLS] [-o OUTFILE] [FILE]", "encode or decode base64 (-o writes decoded bytes to a file)", function (c) {
        var o = getopt(c.args, "diw:o:");
        var name = o.args.length ? o.args[0] : "-";
        if (o.f.d) {
            var text = U.readInput(c, name), bytes;
            try { bytes = U.base64Decode(o.f.i ? text.replace(/[^A-Za-z0-9+\/=]/g, "") : text); }
            catch (e) { fail("invalid input"); }
            if (o.v.o !== undefined) {
                var path = c.resolve(o.v.o);
                if (!c.isDir(P.parent(path))) fail(o.v.o + ": No such file or directory");
                c.fs.writeBinaryFile(path, U.base64Encode(bytes), "base64");
                return 0;
            }
            c.out(U.utf8Decode(bytes));
            return 0;
        }
        var data;
        if (name === "-") data = U.base64Encode(U.utf8Encode(c.stdin ? c.stdin.readAll() : ""));
        else {
            var p = c.resolve(name);
            if (c.isDir(p)) fail(name + ": Is a directory");
            if (!c.fileExists(p)) fail(name + ": No such file or directory");
            data = String(c.fs.readBinaryFile(p, "base64"));
        }
        var cols = o.v.w !== undefined ? U.countArg(c, o.v.w, "columns") : 76;
        var lines = [];
        if (cols === 0) lines.push(data);
        else for (var i = 0; i < data.length; i += cols) lines.push(data.substring(i, i + cols));
        var result = lines.join("\n") + (data.length ? "\n" : "");
        if (o.v.o !== undefined) U.writeText(c, o.v.o, result, false);
        else c.out(result);
        return 0;
    });

    function hex2(n) { return (n < 16 ? "0" : "") + n.toString(16); }
    function hex8(n) { var s = n.toString(16); while (s.length < 8) s = "0" + s; return s; }
    function printable(b) { return b >= 32 && b < 127 ? String.fromCharCode(b) : "."; }

    // The bytes -s / -l (-n) pick; a file is only read that far. A negative
    // -s counts from the end.
    function sliceBytes(c, o) {
        var name = o.args.length ? o.args[0] : "-";
        var skip = o.v.s !== undefined ? U.countArg(c, o.v.s, "offset") : 0;
        var lenArg = o.v.l !== undefined ? o.v.l : o.v.n;
        var len = lenArg !== undefined ? Math.max(0, U.countArg(c, lenArg, "length")) : -1;
        if (skip < 0 && name === "-") {
            var all = U.inputBytes(c, "-");
            skip = Math.max(0, all.length + skip);
            return {bytes: len < 0 ? all.slice(skip) : all.slice(skip, skip + len), offset: skip};
        }
        if (skip < 0) {
            // the offset to print; a missing file is reported by inputBytes
            var p = c.resolve(name);
            skip = c.fileExists(p) && !c.isDir(p) ? Math.max(0, Number(c.fs.filesize(p)) + skip) : 0;
        }
        return {bytes: U.inputBytes(c, name, skip, len), offset: skip};
    }

    applet("xxd", "[-p] [-c COLS] [-l LEN] [-s OFFSET] [FILE]", "hex dump", function (c) {
        var o = getopt(c.args, "pc:l:s:u"), r = sliceBytes(c, o), b = r.bytes, out = [], i, j;
        if (o.f.p) {
            var cols = o.v.c !== undefined ? U.countArg(c, o.v.c, "columns") : 30;
            for (i = 0; i < b.length; i += cols) {
                var row = [];
                for (j = i; j < i + cols && j < b.length; j++) row.push(hex2(b[j]));
                out.push(row.join(""));
            }
        } else {
            var per = o.v.c !== undefined ? U.countArg(c, o.v.c, "columns") : 16;
            var hexWidth = per * 2 + Math.ceil(per / 2) - 1;
            for (i = 0; i < b.length; i += per) {
                if ((i / per) % 500 === 0) c.checkInterrupt();
                var hex = "", text = "";
                for (j = i; j < i + per && j < b.length; j++) {
                    hex += hex2(b[j]) + ((j - i) % 2 === 1 && j + 1 < i + per ? " " : "");
                    text += printable(b[j]);
                }
                while (hex.length < hexWidth) hex += " ";
                out.push(hex8(r.offset + i) + ": " + (o.f.u ? hex.toUpperCase() : hex) + "  " + text);
            }
        }
        outLines(c, out);
        return 0;
    });

    applet("hexdump", "[-C] [-n LEN] [-s OFFSET] [FILE]", "hex dump in canonical hex+ASCII format", function (c) {
        var o = getopt(c.args, "Cn:s:v"), r = sliceBytes(c, o), b = r.bytes, out = [], i, j;
        for (i = 0; i < b.length; i += 16) {
            if ((i / 16) % 500 === 0) c.checkInterrupt();
            var hex = "", text = "";
            for (j = 0; j < 16; j++) {
                hex += i + j < b.length ? hex2(b[i + j]) + " " : "   ";
                if (j === 7) hex += " ";
                if (i + j < b.length) text += printable(b[i + j]);
            }
            out.push(hex8(r.offset + i) + "  " + hex + " |" + text + "|");
        }
        if (b.length) out.push(hex8(r.offset + b.length));
        outLines(c, out);
        return 0;
    });

    // ── checksums ───────────────────────────────────────────────────────────

    var MD5_K = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
    ];
    var MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

    function md5Hex(bytes, check) {
        var n = bytes.length, words = (((n + 8) >> 6) + 1) * 16, M = new Array(words), i;
        for (i = 0; i < words; i++) M[i] = 0;
        for (i = 0; i < n; i++) M[i >> 2] |= bytes[i] << ((i % 4) * 8);
        M[n >> 2] |= 0x80 << ((n % 4) * 8);
        M[words - 2] = (n * 8) | 0;
        M[words - 1] = Math.floor(n / 536870912) | 0;
        var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
        for (var blk = 0; blk < words; blk += 16) {
            if (check && blk % 65536 === 0) check();
            var A = a0, B = b0, C = c0, D = d0;
            for (i = 0; i < 64; i++) {
                var F, g, round = i >> 4;
                if (round === 0) { F = (B & C) | (~B & D); g = i; }
                else if (round === 1) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
                else if (round === 2) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
                else { F = C ^ (B | ~D); g = (7 * i) % 16; }
                F = (F + A + MD5_K[i] + M[blk + g]) | 0;
                A = D; D = C; C = B;
                var s = MD5_S[round * 4 + (i % 4)];
                B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
            }
            a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
        }
        var out = "", vals = [a0, b0, c0, d0];
        for (i = 0; i < 4; i++) {
            for (var b = 0; b < 4; b++) out += hex2((vals[i] >>> (b * 8)) & 255);
        }
        return out;
    }

    var SHA_K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];

    function sha256Hex(bytes, check) {
        var n = bytes.length, words = (((n + 8) >> 6) + 1) * 16, W = new Array(words), i;
        for (i = 0; i < words; i++) W[i] = 0;
        for (i = 0; i < n; i++) W[i >> 2] |= bytes[i] << (24 - (i % 4) * 8);
        W[n >> 2] |= 0x80 << (24 - (n % 4) * 8);
        W[words - 1] = (n * 8) | 0;
        W[words - 2] = Math.floor(n / 536870912) | 0;
        var H = [0x6a09e667, 0xbb67ae85 | 0, 0x3c6ef372, 0xa54ff53a | 0, 0x510e527f, 0x9b05688c | 0, 0x1f83d9ab, 0x5be0cd19];
        var w = new Array(64);
        for (var blk = 0; blk < words; blk += 16) {
            if (check && blk % 65536 === 0) check();
            for (i = 0; i < 16; i++) w[i] = W[blk + i] | 0;
            for (i = 16; i < 64; i++) {
                var x = w[i - 15], y = w[i - 2];
                var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
                var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
            }
            var a = H[0], b = H[1], cc = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
            for (i = 0; i < 64; i++) {
                var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
                var ch = (e & f) ^ (~e & g);
                var t1 = (h + S1 + ch + SHA_K[i] + w[i]) | 0;
                var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
                var maj = (a & b) ^ (a & cc) ^ (b & cc);
                var t2 = (S0 + maj) | 0;
                h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0;
            }
            H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + cc) | 0; H[3] = (H[3] + d) | 0;
            H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
        }
        var out = "";
        for (i = 0; i < 8; i++) out += hex8(H[i] >>> 0);
        return out;
    }

    function sumApplet(name, hashBytes, fileHash) {
        applet(name, "[FILE]...", "print " + name.replace("sum", "").toUpperCase() + " checksums", function (c) {
            var names = c.args.length ? c.args : ["-"], st = 0;
            for (var i = 0; i < names.length; i++) {
                c.checkInterrupt();
                try {
                    var h;
                    if (names[i] !== "-" && fileHash) {
                        var p = c.resolve(names[i]);
                        if (c.isDir(p)) throw new TS.ShellError(names[i] + ": Is a directory");
                        if (!c.fileExists(p)) throw new TS.ShellError(names[i] + ": No such file or directory");
                        h = String(fileHash(c, p)).toLowerCase();
                    } else {
                        h = hashBytes(U.inputBytes(c, names[i]), c.checkInterrupt);
                    }
                    c.out(h + "  " + names[i] + "\n");
                } catch (e) {
                    if (e && e.interrupted) throw e;
                    c.warn(U.errText(e));
                    st = 1;
                }
            }
            return st;
        });
    }
    sumApplet("md5sum", md5Hex, function (c, p) { return c.fs.md5(p); });
    sumApplet("sha256sum", sha256Hex, function (c, p) { return c.fs.sha256(p); });

    TS.util.md5Hex = md5Hex;
    TS.util.sha256Hex = sha256Hex;
    TS.util.trSet = trSet;
    TS.util.allLines = allLines;
    TS.util.outLines = outLines;

})(TermShell);
