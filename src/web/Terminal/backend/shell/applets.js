/*
    Terminal shell applets

    File and text commands for the shell in shell.js (include that first).
    Each applet gets a context:
        c.args              arguments (already expanded)
        c.stdin             TermShell.Reader: readLine(), readAll()
        c.out(s) c.err(s)   write to standard output / error
        c.tty               true when standard output is the terminal
        c.resolve(p)        path -> absolute virtual path
        c.isDir(p) c.fileExists(p) c.exists(p)
        c.warn(msg)         "name: msg" on standard error
        c.fail(msg[, st])   throw: "name: msg", exit status st (default 1)
        c.checkInterrupt()  call inside long loops so Ctrl+C can stop them
        c.flush()           show the output so far, before a long server call
        c.fs                filelib, c.sh the shell
    and returns its exit status (nothing means 0).

    cp and mv are filelib.copy and filelib.rename, which run on the server
    in one call (a move on one drive is a rename). filelib.readdir shows
    hidden files (names starting with ".") only when asked, which ls -a,
    ".*" globs and completion do; the recursive rm uses filelib.walk,
    which lists everything.
*/

(function (TS) {
    var P = TS.paths;

    function applet(name, usage, summary, fn) { TS.applet(name, usage, summary, fn); }

    // getopt: spec lists flag letters, a letter followed by ":" takes a value.
    // Options may appear anywhere before "--".
    function getopt(args, spec) {
        var flags = {}, vals = {}, seq = [], rest = [], k = 0;
        while (k < args.length) {
            var a = args[k];
            if (a === "--") { rest = rest.concat(args.slice(k + 1)); break; }
            if (a.length > 1 && a.charAt(0) === "-") {
                for (var j = 1; j < a.length; j++) {
                    var f = a.charAt(j), idx = spec.indexOf(f);
                    if (idx < 0 || f === ":") throw new TS.ShellError("invalid option -- '" + f + "'", 2);
                    if (spec.charAt(idx + 1) === ":") {
                        var v = a.substring(j + 1);
                        if (v === "") {
                            k++;
                            if (k >= args.length) throw new TS.ShellError("option requires an argument -- '" + f + "'", 2);
                            v = args[k];
                        }
                        vals[f] = v;
                        seq.push([f, v]);
                        break;
                    }
                    flags[f] = true;
                }
                k++;
                continue;
            }
            rest.push(a);
            k++;
        }
        // seq keeps every value option in order, for options that repeat
        return {f: flags, v: vals, seq: seq, args: rest};
    }

    // "-5" -> "-n 5" for head and tail, but not as the value of -n or -c
    function numberShorthand(args) {
        var out = [];
        for (var k = 0; k < args.length; k++) {
            var takesValue = k > 0 && /^-[nc]$/.test(args[k - 1]);
            if (!takesValue && /^-[0-9]+$/.test(args[k])) { out.push("-n"); out.push(args[k].substring(1)); }
            else out.push(args[k]);
        }
        return out;
    }

    function pad(s, width, left) {
        s = String(s);
        while (s.length < width) s = left ? s + " " : " " + s;
        return s;
    }

    function humanSize(n) {
        if (n < 1024) return String(n);
        var units = ["K", "M", "G", "T", "P"], v = n, u = -1;
        while (v >= 1024 && u < units.length - 1) { v = v / 1024; u++; }
        return (v < 10 ? (Math.round(v * 10) / 10).toFixed(1) : String(Math.round(v))) + units[u];
    }

    var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    function two(n) { return n < 10 ? "0" + n : String(n); }
    function lsDate(sec) {
        var d = new Date(sec * 1000);
        var head = MONTHS[d.getMonth()] + " " + pad(d.getDate(), 2);
        if (Math.abs(Date.now() - d.getTime()) < 182 * 86400 * 1000) {
            return head + " " + two(d.getHours()) + ":" + two(d.getMinutes());
        }
        return head + "  " + d.getFullYear();
    }

    function byName(a, b) { return a.Filename < b.Filename ? -1 : (a.Filename > b.Filename ? 1 : 0); }

    // Entries of a folder; hidden ones (".name") only when asked for.
    function listDir(c, path, hidden) {
        return c.fs.readdir(P.dirSlash(path), "default", hidden === true);
    }

    function statPath(c, path, arg) {
        var isDir = c.isDir(path), size = 0, mtime = 0;
        try { if (!isDir) size = c.fs.filesize(path); } catch (e) { size = 0; }
        try { mtime = c.fs.mtime(path, true); } catch (e2) { mtime = 0; }
        return {Filename: arg, Filesize: size, Modtime: mtime, IsDir: isDir};
    }

    // Text of a file argument, or of standard input for "-".
    function readInput(c, name) {
        if (name === "-") return c.stdin ? c.stdin.readAll() : "";
        var path = c.resolve(name);
        if (c.isDir(path)) throw new TS.ShellError(name + ": Is a directory");
        if (!c.fileExists(path)) throw new TS.ShellError(name + ": No such file or directory");
        return c.fs.readFile(path);
    }

    // Lines of a text without the final newline; hadNl tells whether it had one.
    function splitLines(text) {
        if (text === "") return {lines: [], hadNl: false};
        var lines = text.split("\n"), hadNl = lines[lines.length - 1] === "";
        if (hadNl) lines.pop();
        return {lines: lines, hadNl: hadNl};
    }
    function joinLines(lines, nl) {
        if (lines.length === 0) return "";
        return lines.join("\n") + (nl ? "\n" : "");
    }

    function utf8Length(s) {
        var n = 0;
        for (var i = 0; i < s.length; i++) {
            var code = s.charCodeAt(i);
            if (code < 0x80) n += 1;
            else if (code < 0x800) n += 2;
            else if (code >= 0xD800 && code <= 0xDBFF) { n += 4; i++; }
            else n += 3;
        }
        return n;
    }

    // ── Terminal output: widths, colours, columns ───────────────────────────

    // Columns a character takes on the terminal, as xterm.js counts them
    // (Unicode 6 wide ranges, so most emoji take one): 2 for East Asian
    // wide characters, 0 for combining marks and zero width spaces, else 1.
    // web/Terminal/js/wcwidth.js is the browser copy: change both.
    var ZERO_WIDTH = [0x0300, 0x036F, 0x0483, 0x0489, 0x0591, 0x05BD, 0x05BF, 0x05C7, 0x0610, 0x061A,
                      0x064B, 0x065F, 0x0670, 0x0670, 0x06D6, 0x06ED, 0x0E31, 0x0E31, 0x0E34, 0x0E3A,
                      0x0E47, 0x0E4E, 0x1160, 0x11FF, 0x200B, 0x200F, 0x202A, 0x202E, 0x2060, 0x2064,
                      0x20D0, 0x20FF, 0x302A, 0x302F, 0x3099, 0x309A, 0xFE00, 0xFE0F, 0xFE20, 0xFE2F,
                      0xFEFF, 0xFEFF];
    function charWidth(cp) {
        if (cp < 32 || (cp >= 0x7F && cp < 0xA0)) return 0;
        if (cp < 0x300) return 1;
        for (var i = 0; i < ZERO_WIDTH.length; i += 2) {
            if (cp < ZERO_WIDTH[i]) break;
            if (cp <= ZERO_WIDTH[i + 1]) return 0;
        }
        if (cp >= 0x1100 && (cp <= 0x115F || cp === 0x2329 || cp === 0x232A ||
            (cp >= 0x2E80 && cp <= 0xA4CF && cp !== 0x303F) || (cp >= 0xAC00 && cp <= 0xD7A3) ||
            (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE10 && cp <= 0xFE19) ||
            (cp >= 0xFE30 && cp <= 0xFE6F) || (cp >= 0xFF00 && cp <= 0xFF60) ||
            (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x20000 && cp <= 0x2FFFD) ||
            (cp >= 0x30000 && cp <= 0x3FFFD))) return 2;
        return 1;
    }
    function textWidth(s) {
        var n = 0;
        for (var i = 0; i < s.length; i++) {
            var cp = s.charCodeAt(i);
            if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.length) {
                var lo = s.charCodeAt(i + 1);
                if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); i++; }
            }
            n += charWidth(cp);
        }
        return n;
    }

    // the start of s that fits in cols columns
    function cutWidth(s, cols) {
        var n = 0;
        for (var i = 0; i < s.length; i++) {
            var cp = s.charCodeAt(i), len = 1;
            if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.length) {
                var lo = s.charCodeAt(i + 1);
                if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); len = 2; }
            }
            n += charWidth(cp);
            if (n > cols) return s.substring(0, i);
            i += len - 1;
        }
        return s;
    }

    var ESC = String.fromCharCode(27);
    // text in an SGR colour, e.g. paint("01;34", name)
    function paint(code, text) { return code ? ESC + "[" + code + "m" + text + ESC + "[0m" : text; }

    // --color[=always|never|auto] taken out of the arguments; auto (also the
    // default) colours only on a terminal that shows colours.
    function colorOption(c, args) {
        var rest = [], when = "auto";
        for (var k = 0; k < args.length; k++) {
            if (args[k] === "--") { rest = rest.concat(args.slice(k)); break; }
            var m = /^--colou?r(?:=(.*))?$/.exec(args[k]);
            if (!m) { rest.push(args[k]); continue; }
            when = m[1] === undefined ? "always" : m[1];
            if (when === "yes" || when === "force") when = "always";
            if (when === "no" || when === "none") when = "never";
            if (when === "tty" || when === "if-tty") when = "auto";
            if (when !== "always" && when !== "never" && when !== "auto") {
                throw new TS.ShellError("invalid argument '" + m[1] + "' for '--color'", 2);
            }
        }
        var on = when === "always" || (when === "auto" && c.tty && c.color);
        return {args: rest, on: on};
    }

    // Items in columns, filled top to bottom like ls, in at most width
    // columns of the screen; widths[i] is the screen width of items[i].
    function columnize(items, widths, width) {
        var n = items.length, i, best = null;
        if (n === 0) return "";
        var minW = 1;
        for (i = 0; i < n; i++) if (widths[i] > minW) minW = widths[i];
        if (minW >= width) best = {rows: n, colw: [minW]};
        for (var cols = Math.min(n, Math.floor(width / 3) + 1); cols > 1 && !best; cols--) {
            var rows = Math.ceil(n / cols), used = Math.ceil(n / rows), colw = [], total = 0;
            for (var col = 0; col < used; col++) {
                var w = 0;
                for (var r = 0; r < rows; r++) {
                    i = col * rows + r;
                    if (i < n && widths[i] > w) w = widths[i];
                }
                colw.push(w);
                total += w + (col < used - 1 ? 2 : 0);
            }
            if (total <= width) best = {rows: rows, colw: colw};
        }
        if (!best) best = {rows: n, colw: [minW]};
        var lines = [];
        for (var row = 0; row < best.rows; row++) {
            var line = "";
            for (var c2 = 0; c2 < best.colw.length; c2++) {
                i = c2 * best.rows + row;
                if (i >= n) break;
                var last = c2 === best.colw.length - 1 || (c2 + 1) * best.rows + row >= n;
                line += items[i];
                if (!last) line += new Array(best.colw[c2] - widths[i] + 3).join(" ");
            }
            lines.push(line);
        }
        return lines.join("\n");
    }

    // Run fn(name, text) for every input, printing errors and returning the
    // exit status.  No arguments means standard input.
    function eachInput(c, names, fn) {
        var st = 0;
        if (names.length === 0) names = ["-"];
        for (var k = 0; k < names.length; k++) {
            c.checkInterrupt();
            var text;
            try { text = readInput(c, names[k]); }
            catch (e) { c.warn(e.message !== undefined ? e.message : String(e)); st = 1; continue; }
            fn(names[k], text, k);
        }
        return st;
    }

    // ── ls ──────────────────────────────────────────────────────────────────

    var LS_COLORS = [
        ["01;31", /\.(zip|tar|tgz|gz|bz2|xz|zst|7z|rar|lz|lzma|tbz2|txz|cab|iso)$/i],
        ["01;35", /\.(png|jpe?g|gif|bmp|webp|svg|tiff?|heic|heif|ico|psd|dng|raw|cr2|nef|arw)$/i],
        ["01;35", /\.(mp4|mkv|webm|avi|mov|wmv|flv|m4v|mpe?g|ts)$/i],
        ["00;36", /\.(mp3|flac|wav|ogg|oga|m4a|aac|opus|wma|mid|midi)$/i],
        ["01;32", /\.(sh|agi|exe|bat|cmd|com|bin|run|appimage)$/i]
    ];
    function lsColor(e) {
        if (e.IsDir) return "01;34";
        for (var i = 0; i < LS_COLORS.length; i++) if (LS_COLORS[i][1].test(e.Filename)) return LS_COLORS[i][0];
        return "";
    }

    applet("ls", "[-1aAdFhlrRSt] [--color[=WHEN]] [FILE]...", "list directory contents", function (c) {
        var col = colorOption(c, c.args), useColor = col.on;
        var o = getopt(col.args, "1aAdFhlrRSt"), f = o.f, st = 0, k;
        var targets = o.args.length ? o.args : ["."];
        var files = [], dirs = [];
        for (k = 0; k < targets.length; k++) {
            var path = c.resolve(targets[k]);
            if (c.isDir(path) && !f.d) dirs.push({arg: targets[k], path: path});
            else if (c.exists(path)) files.push(statPath(c, path, targets[k]));
            else { c.warn(targets[k] + ": No such file or directory"); st = 2; }
        }

        function sortEntries(list) {
            list.sort(byName);
            if (f.t) list.sort(function (a, b) { return b.Modtime - a.Modtime; });
            if (f.S) list.sort(function (a, b) { return b.Filesize - a.Filesize; });
            if (f.r) list.reverse();
            return list;
        }

        function suffix(e) {
            return (f.F || (c.tty && !f.l && !useColor)) && e.IsDir ? "/" : "";
        }
        function decorate(e) {
            return (useColor ? paint(lsColor(e), e.Filename) : e.Filename) + suffix(e);
        }

        function render(list) {
            var lines = [], i;
            if (f.l) {
                var sizes = [], w = 1;
                for (i = 0; i < list.length; i++) {
                    sizes.push(list[i].IsDir ? "-" : (f.h ? humanSize(list[i].Filesize) : String(list[i].Filesize)));
                    if (sizes[i].length > w) w = sizes[i].length;
                }
                for (i = 0; i < list.length; i++) {
                    var e = list[i];
                    lines.push((e.IsDir ? "drwxr-xr-x" : "-rw-r--r--") + " " + c.sh.user + " " +
                               pad(sizes[i], w) + " " + lsDate(e.Modtime) + " " + decorate(e) +
                               (f.F || !e.IsDir || useColor ? "" : "/"));
                }
                return lines.join("\n");
            }
            for (i = 0; i < list.length; i++) lines.push(decorate(list[i]));
            if (c.tty && !f["1"] && c.term && c.term.cols > 0) {
                var widths = [];
                for (i = 0; i < list.length; i++) widths.push(textWidth(list[i].Filename + suffix(list[i])));
                return columnize(lines, widths, c.term.cols);
            }
            return lines.join(c.tty && !f["1"] ? "  " : "\n");
        }

        var blocks = [];
        if (files.length) blocks.push(render(sortEntries(files)));
        var showHeaders = files.length + dirs.length > 1 || f.R;

        function listOne(arg, path) {
            c.checkInterrupt();
            var entries;
            try { entries = listDir(c, path, f.a || f.A); }
            catch (e) { c.warn(arg + ": " + (e.message !== undefined ? e.message : String(e))); st = 2; return; }
            var shown = [];
            for (var i = 0; i < entries.length; i++) shown.push(entries[i]);
            sortEntries(shown);
            if (f.a && !f.A) {
                // . and .. lead the list whatever the sort order
                var dots = [statPath(c, path, ".")];
                if (!P.isDriveRoot(path)) dots.push(statPath(c, P.parent(path), ".."));
                shown = dots.concat(shown);
            }
            var body = render(shown);
            blocks.push((showHeaders ? arg + ":" + (body ? "\n" : "") : "") + body);
            if (f.R) {
                for (var j = 0; j < shown.length; j++) {
                    var nm = shown[j].Filename;
                    if (shown[j].IsDir && nm !== "." && nm !== "..") listOne(P.join(arg, nm), P.join(path, nm));
                }
            }
        }
        for (k = 0; k < dirs.length; k++) listOne(dirs[k].arg, dirs[k].path);

        var text = [];
        for (k = 0; k < blocks.length; k++) if (blocks[k] !== "") text.push(blocks[k]);
        if (text.length) c.out(text.join(showHeaders ? "\n\n" : "\n") + "\n");
        return st;
    });

    // ── cat ─────────────────────────────────────────────────────────────────

    applet("cat", "[-n] [FILE]...", "print files (or standard input)", function (c) {
        var o = getopt(c.args, "nu"), line = 0;
        return eachInput(c, o.args, function (name, text) {
            if (!o.f.n) { c.out(text); return; }
            var sl = splitLines(text), out = [];
            for (var i = 0; i < sl.lines.length; i++) out.push(pad(++line, 6) + "\t" + sl.lines[i]);
            c.out(joinLines(out, sl.hadNl));
        });
    });

    // ── mkdir / rmdir / touch ───────────────────────────────────────────────

    applet("mkdir", "[-p] DIR...", "create directories", function (c) {
        var o = getopt(c.args, "pv"), st = 0;
        if (!o.args.length) c.fail("missing operand");
        for (var k = 0; k < o.args.length; k++) {
            var path = c.resolve(o.args[k]);
            if (c.exists(path)) {
                if (o.f.p && c.isDir(path)) continue;
                c.warn("cannot create directory '" + o.args[k] + "': File exists");
                st = 1;
                continue;
            }
            if (!o.f.p && !c.isDir(P.parent(path))) {
                c.warn("cannot create directory '" + o.args[k] + "': No such file or directory");
                st = 1;
                continue;
            }
            c.fs.mkdir(path);
            if (o.f.v) c.out("mkdir: created directory '" + o.args[k] + "'\n");
        }
        return st;
    });

    applet("rmdir", "DIR...", "remove empty directories", function (c) {
        var o = getopt(c.args, "p"), st = 0;
        if (!o.args.length) c.fail("missing operand");
        for (var k = 0; k < o.args.length; k++) {
            var path = c.resolve(o.args[k]);
            if (!c.isDir(path)) {
                c.warn("'" + o.args[k] + "': " + (c.exists(path) ? "Not a directory" : "No such file or directory"));
                st = 1;
                continue;
            }
            if (listDir(c, path, true).length > 0) { c.warn("'" + o.args[k] + "': Directory not empty"); st = 1; continue; }
            if (P.isDriveRoot(path)) { c.warn("'" + o.args[k] + "': refusing to remove a drive root"); st = 1; continue; }
            c.fs.deleteFile(path);
        }
        return st;
    });

    applet("touch", "[-c] [-d DATE | -r FILE] FILE...", "create empty files or set their time", function (c) {
        var o = getopt(c.args, "cd:r:t:am"), st = 0, when;
        if (!o.args.length) c.fail("missing file operand");
        if (o.v.d !== undefined) {
            if (!TS.util.parseDate) c.fail("-d is not available");
            var d = TS.util.parseDate(o.v.d, false);
            if (!d) c.fail("invalid date format '" + o.v.d + "'");
            when = d.getTime() / 1000;
        } else if (o.v.t !== undefined) {
            when = touchStamp(c, o.v.t);
        } else if (o.v.r !== undefined) {
            var ref = c.resolve(o.v.r);
            if (!c.exists(ref)) c.fail("failed to get attributes of '" + o.v.r + "': No such file or directory");
            when = Number(c.fs.mtime(ref, true));
        } else {
            when = Date.now() / 1000;
        }
        for (var k = 0; k < o.args.length; k++) {
            var path = c.resolve(o.args[k]);
            if (!c.exists(path)) {
                if (o.f.c) continue;
                if (!c.isDir(P.parent(path))) {
                    c.warn("cannot touch '" + o.args[k] + "': No such file or directory");
                    st = 1;
                    continue;
                }
                c.fs.writeFile(path, "");
            }
            try { c.fs.setMtime(path, when); }
            catch (e) {
                c.warn("setting times of '" + o.args[k] + "': " + errText(e));
                st = 1;
            }
        }
        return st;
    });

    // touch -t [[CC]YY]MMDDhhmm[.ss], local time
    function touchStamp(c, s) {
        var m = /^([0-9]{8}|[0-9]{10}|[0-9]{12})(?:\.([0-9]{2}))?$/.exec(s);
        if (!m) c.fail("invalid date format '" + s + "'");
        var digits = m[1], year = new Date().getFullYear();
        if (digits.length === 12) { year = parseInt(digits.substring(0, 4), 10); digits = digits.substring(4); }
        else if (digits.length === 10) {
            var yy = parseInt(digits.substring(0, 2), 10);
            year = yy < 69 ? 2000 + yy : 1900 + yy;
            digits = digits.substring(2);
        }
        var d = new Date(year, parseInt(digits.substring(0, 2), 10) - 1, parseInt(digits.substring(2, 4), 10),
                         parseInt(digits.substring(4, 6), 10), parseInt(digits.substring(6, 8), 10),
                         m[2] ? parseInt(m[2], 10) : 0);
        if (isNaN(d.getTime())) c.fail("invalid date format '" + s + "'");
        return d.getTime() / 1000;
    }

    // ── rm ──────────────────────────────────────────────────────────────────

    // Everything below a folder, hidden files included, parents first.
    function walkTree(c, root) {
        var list = c.fs.walk(root, "all"), out = [], prefix = P.dirSlash(root);
        for (var i = 0; i < list.length; i++) {
            var p = P.normalize(String(list[i]));
            if (p === root) continue;
            if (p.indexOf(prefix) !== 0) throw new TS.ShellError("unexpected path while walking " + root + ": " + p);
            out.push(p.substring(prefix.length));
        }
        return out;
    }

    function removeTree(c, path) {
        c.checkInterrupt();
        if (c.isDir(path)) {
            var rels = walkTree(c, path);
            for (var i = rels.length - 1; i >= 0; i--) {
                if (i % 50 === 0) c.checkInterrupt();
                c.fs.deleteFile(P.join(path, rels[i]));
            }
        }
        c.fs.deleteFile(path);
    }

    applet("rm", "[-frRv] FILE...", "remove files or directories", function (c) {
        var o = getopt(c.args, "frRiv"), st = 0, recursive = o.f.r || o.f.R;
        if (!o.args.length) { if (o.f.f) return 0; c.fail("missing operand"); }
        for (var k = 0; k < o.args.length; k++) {
            var arg = o.args[k], base = P.base(arg);
            if (base === "." || base === "..") { c.warn("refusing to remove '.' or '..' directory: skipping '" + arg + "'"); st = 1; continue; }
            var path = c.resolve(arg);
            if (!c.exists(path)) {
                if (!o.f.f) { c.warn("cannot remove '" + arg + "': No such file or directory"); st = 1; }
                continue;
            }
            if (P.isDriveRoot(path)) { c.warn("refusing to remove a drive root: '" + arg + "'"); st = 1; continue; }
            if (c.isDir(path) && !recursive) { c.warn("cannot remove '" + arg + "': Is a directory"); st = 1; continue; }
            try {
                removeTree(c, path);
                if (o.f.v) c.out("removed '" + arg + "'\n");
            } catch (e) {
                if (e && e.interrupted) throw e;
                c.warn("cannot remove '" + arg + "': " + (e.message !== undefined ? e.message : String(e)));
                st = 1;
            }
        }
        return st;
    });

    // ── cp / mv ─────────────────────────────────────────────────────────────

    // Copy a file, or a folder with everything in it, on the server. Files
    // already at dst are replaced and a folder already there is merged into.
    function copyTree(c, src, dst) {
        c.checkInterrupt();
        c.fs.copy(src, dst, true);
    }

    function isInside(child, parent) {
        return child === parent || child.indexOf(P.dirSlash(parent)) === 0;
    }

    // Shared argument handling of cp and mv; op(src, target, arg) does the work.
    function transfer(c, o, verb, op) {
        if (o.args.length === 0) c.fail("missing file operand");
        if (o.args.length === 1) c.fail("missing destination file operand after '" + o.args[0] + "'");
        var dstArg = o.args[o.args.length - 1], srcs = o.args.slice(0, o.args.length - 1);
        var dst = c.resolve(dstArg), dstIsDir = c.isDir(dst), st = 0;
        if (srcs.length > 1 && !dstIsDir) c.fail("target '" + dstArg + "' is not a directory");
        for (var k = 0; k < srcs.length; k++) {
            var src = c.resolve(srcs[k]);
            if (!c.exists(src)) { c.warn("cannot stat '" + srcs[k] + "': No such file or directory"); st = 1; continue; }
            var target = dstIsDir ? P.join(dst, P.base(src)) : dst;
            if (target === src) { c.warn("'" + srcs[k] + "' and '" + dstArg + "' are the same file"); st = 1; continue; }
            if (c.isDir(src) && isInside(target, src)) {
                c.warn("cannot " + verb + " '" + srcs[k] + "' into itself, '" + dstArg + "'");
                st = 1;
                continue;
            }
            if (c.isDir(target) && !c.isDir(src)) {
                c.warn("cannot overwrite directory '" + dstArg + "' with non-directory");
                st = 1;
                continue;
            }
            if (o.f.n && c.exists(target)) continue;
            try {
                if (op(src, target, srcs[k]) === false) st = 1;
                else if (o.f.v) c.out("'" + srcs[k] + "' -> '" + target + "'\n");
            } catch (e) {
                if (e && e.interrupted) throw e;
                c.warn(srcs[k] + ": " + (e.message !== undefined ? e.message : String(e)));
                st = 1;
            }
        }
        return st;
    }

    applet("cp", "[-rRnv] SOURCE... DEST", "copy files and directories", function (c) {
        var o = getopt(c.args, "rRanfpv");
        var recursive = o.f.r || o.f.R || o.f.a;
        return transfer(c, o, "copy", function (src, target, arg) {
            if (c.isDir(src)) {
                if (!recursive) { c.warn("-r not specified; omitting directory '" + arg + "'"); return false; }
                copyTree(c, src, target);
                if (o.f.p || o.f.a) keepTime(c, src, target);
                return true;
            }
            copyTree(c, src, target);
            if (o.f.p || o.f.a) keepTime(c, src, target);
            return true;
        });
    });

    // cp -p: give the copy the time of the original (top level only)
    function keepTime(c, src, dst) {
        try { c.fs.setMtime(dst, Number(c.fs.mtime(src, true))); } catch (e) { /* storage without times */ }
    }

    applet("mv", "[-nv] SOURCE... DEST", "move or rename files and directories", function (c) {
        var o = getopt(c.args, "nfiv");
        return transfer(c, o, "move", function (src, target) {
            if (P.isDriveRoot(src)) { c.warn("cannot move a drive root"); return false; }
            c.checkInterrupt();
            if (c.isDir(target)) {
                // a folder may take the place of an empty one
                if (listDir(c, target, true).length > 0) {
                    c.warn("cannot move '" + P.base(src) + "' to '" + target + "': Directory not empty");
                    return false;
                }
                c.fs.deleteFile(target);
            }
            c.fs.rename(src, target, true);
            return true;
        });
    });

    // ── head / tail ─────────────────────────────────────────────────────────

    function countArg(c, v, what) {
        if (!/^[-+]?[0-9]+$/.test(v)) c.fail("invalid number of " + what + ": '" + v + "'");
        return parseInt(v, 10);
    }

    applet("head", "[-n N] [-c N] [-qv] [FILE]...", "print the first lines of files", function (c) {
        var o = getopt(numberShorthand(c.args), "n:c:qv");
        var n = o.v.n !== undefined ? countArg(c, o.v.n, "lines") : 10;
        var bytes = o.v.c !== undefined ? countArg(c, o.v.c, "bytes") : null;
        var many = o.args.length > 1;
        return eachSource(c, o.args, function (name, path, idx) {
            var body;
            if (path !== null && bytes !== null) {
                // bytes of the file, read from the server as far as needed
                var size = Number(c.fs.filesize(path));
                body = rangeText(c, path, 0, bytes < 0 ? Math.max(0, size + bytes) : bytes);
            } else if (path !== null && n >= 0) {
                body = fileHeadLines(c, path, n);
            } else {
                var text = path === null ? readInput(c, "-") : c.fs.readFile(path);
                if (bytes !== null) body = bytes < 0 ? text.substring(0, Math.max(0, text.length + bytes)) : text.substring(0, bytes);
                else {
                    var sl = splitLines(text);
                    if (n < 0) body = joinLines(sl.lines.slice(0, Math.max(0, sl.lines.length + n)), true);
                    else {
                        var take = sl.lines.slice(0, n);
                        body = joinLines(take, take.length < sl.lines.length || sl.hadNl);
                    }
                }
            }
            if ((many && !o.f.q) || o.f.v) c.out((idx > 0 ? "\n" : "") + "==> " + (name === "-" ? "standard input" : name) + " <==\n");
            c.out(body);
        });
    });

    applet("tail", "[-n [+]N] [-c N] [-qv] [FILE]...", "print the last lines of files", function (c) {
        var o = getopt(numberShorthand(c.args), "n:c:qv");
        var spec = o.v.n !== undefined ? o.v.n : "10";
        var fromStart = spec.charAt(0) === "+";
        var n = Math.abs(countArg(c, spec, "lines"));
        var bytes = o.v.c !== undefined ? Math.abs(countArg(c, o.v.c, "bytes")) : null;
        var many = o.args.length > 1;
        return eachSource(c, o.args, function (name, path, idx) {
            var body;
            if (path !== null && bytes !== null) body = bytes === 0 ? "" : rangeText(c, path, -bytes, -1);
            else if (path !== null && !fromStart) body = fileTailLines(c, path, n);
            else {
                var text = path === null ? readInput(c, "-") : c.fs.readFile(path);
                if (bytes !== null) body = text.substring(Math.max(0, text.length - bytes));
                else {
                    var sl = splitLines(text);
                    var take = fromStart ? sl.lines.slice(Math.max(0, n - 1)) : sl.lines.slice(Math.max(0, sl.lines.length - n));
                    body = joinLines(take, sl.hadNl);
                }
            }
            if ((many && !o.f.q) || o.f.v) c.out((idx > 0 ? "\n" : "") + "==> " + (name === "-" ? "standard input" : name) + " <==\n");
            c.out(body);
        });
    });

    // Like eachInput, but fn(name, path, idx) reads the file itself; path is
    // null for standard input. A missing file or a folder is reported here.
    function eachSource(c, names, fn) {
        var st = 0;
        if (names.length === 0) names = ["-"];
        for (var k = 0; k < names.length; k++) {
            var path = null;
            if (names[k] !== "-") {
                path = c.resolve(names[k]);
                if (c.isDir(path)) { c.warn(names[k] + ": Is a directory"); st = 1; continue; }
                if (!c.fileExists(path)) { c.warn(names[k] + ": No such file or directory"); st = 1; continue; }
            }
            fn(names[k], path, k);
        }
        return st;
    }

    // Text of a byte range of a file (filelib.readRange arguments)
    function rangeText(c, path, offset, length) {
        if (length === 0) return "";
        return utf8Decode(hexToBytes(String(c.fs.readRange(path, offset, length, "hex"))));
    }

    // The first n lines of a file, reading only as much of it as needed. Hex
    // keeps chunk borders off the middle of a character; a newline byte
    // ("0a" at an even position) never sits inside one.
    function fileHeadLines(c, path, n) {
        var size = Number(c.fs.filesize(path)), pos = 0, chunk = 4096, parts = [], found = 0;
        while (pos < size && found < n) {
            c.checkInterrupt();
            var h = String(c.fs.readRange(path, pos, chunk, "hex")), at = 0, end = -1;
            if (h === "") break;
            while (found < n) {
                var i = h.indexOf("0a", at);
                if (i < 0) break;
                if (i % 2) { at = i + 1; continue; }
                at = i + 2;
                if (++found === n) end = at;
            }
            parts.push(end >= 0 ? h.substring(0, end) : h);
            pos += h.length / 2;
            if (chunk < 65536) chunk *= 2;
        }
        return utf8Decode(hexToBytes(parts.join("")));
    }

    // The last n lines of a file, reading backwards from its end. A newline
    // that ends the file closes the last line instead of starting one.
    function fileTailLines(c, path, n) {
        var pos = Number(c.fs.filesize(path)), chunk = 4096, parts = [], found = 0, first = true;
        if (n <= 0) return "";
        while (pos > 0) {
            c.checkInterrupt();
            var start = Math.max(0, pos - chunk);
            var h = String(c.fs.readRange(path, start, pos - start, "hex")), from = h.length - 2, cut = -1;
            if (first && h.substring(h.length - 2) === "0a") from -= 2;
            first = false;
            while (from >= 0) {
                var i = h.lastIndexOf("0a", from);
                if (i < 0) break;
                if (i % 2) { from = i - 1; continue; }
                if (++found === n) { cut = i + 2; break; }
                from = i - 2;
            }
            if (cut >= 0) { parts.unshift(h.substring(cut)); break; }
            parts.unshift(h);
            pos = start;
            if (chunk < 65536) chunk *= 2;
        }
        return utf8Decode(hexToBytes(parts.join("")));
    }

    // ── wc ──────────────────────────────────────────────────────────────────

    applet("wc", "[-clmw] [FILE]...", "count lines, words and bytes", function (c) {
        var o = getopt(c.args, "clmwL"), f = o.f;
        if (!f.c && !f.l && !f.m && !f.w) { f.l = true; f.w = true; f.c = true; }
        var cols = [];
        if (f.l) cols.push("l");
        if (f.w) cols.push("w");
        if (f.m) cols.push("m");
        if (f.c) cols.push("c");
        var rows = [], total = {l: 0, w: 0, m: 0, c: 0};
        var st = eachInput(c, o.args, function (name, text) {
            var words = text.match(/\S+/g);
            var r = {
                name: name === "-" ? "" : name,
                l: (text.match(/\n/g) || []).length,
                w: words ? words.length : 0,
                m: text.length,
                c: name === "-" ? utf8Length(text) : (function () {
                    try { return c.fs.filesize(c.resolve(name)); } catch (e) { return utf8Length(text); }
                })()
            };
            rows.push(r);
            total.l += r.l; total.w += r.w; total.m += r.m; total.c += r.c;
        });
        if (rows.length > 1) { total.name = "total"; rows.push(total); }
        var width = cols.length > 1 ? 7 : 1;
        for (var i = 0; i < rows.length; i++) {
            var parts = [];
            for (var k = 0; k < cols.length; k++) parts.push(pad(rows[i][cols[k]], width));
            c.out(parts.join(" ") + (rows[i].name ? " " + rows[i].name : "") + "\n");
        }
        return st;
    });

    // ── grep ────────────────────────────────────────────────────────────────

    // POSIX basic regular expression to a JavaScript one: \( \) \{ \} \| \+ \?
    // are the operators and the bare characters are literal.
    function basicToExtended(p) {
        var out = [], specials = "(){}|+?";
        for (var i = 0; i < p.length; i++) {
            var ch = p.charAt(i);
            if (ch === "\\" && i + 1 < p.length) {
                var nx = p.charAt(i + 1);
                out.push(specials.indexOf(nx) >= 0 ? nx : "\\" + nx);
                i++;
                continue;
            }
            out.push(specials.indexOf(ch) >= 0 ? "\\" + ch : ch);
        }
        return out.join("");
    }

    function regexEscape(s) {
        return s.replace(/[.*+?^${}()|\[\]\\\/]/g, function (m) { return "\\" + m; });
    }

    applet("grep", "[-EFHhiclLnoqrsvwx] [--color[=WHEN]] [-e] PATTERN [FILE]...", "print lines that match a pattern", function (c) {
        var col = colorOption(c, c.args), useColor = col.on;
        var o = getopt(col.args, "EFGHhiclLnoqrRsvwxe:"), f = o.f, args = o.args.slice(0);
        var pattern = o.v.e !== undefined ? o.v.e : args.shift();
        if (pattern === undefined) c.fail("usage: grep [OPTION]... PATTERN [FILE]...", 2);
        var src = f.F ? regexEscape(pattern) : (f.E ? pattern : basicToExtended(pattern));
        if (f.w) src = "\\b(?:" + src + ")\\b";
        if (f.x) src = "^(?:" + src + ")$";
        var re, reAll;
        try {
            re = new RegExp(src, f.i ? "i" : "");
            reAll = new RegExp(src, f.i ? "gi" : "g");
        } catch (e) {
            c.fail("invalid regular expression '" + pattern + "': " + (e.message !== undefined ? e.message : String(e)), 2);
        }
        var recursive = f.r || f.R, files = [], st = 0, matched = false, k;
        if (args.length === 0) args = recursive ? ["."] : ["-"];

        function collect(arg, path) {
            c.checkInterrupt();
            var entries;
            try { entries = listDir(c, path); } catch (e) { if (!f.s) c.warn(arg + ": " + e.message); st = 2; return; }
            entries.sort(byName);
            for (var i = 0; i < entries.length; i++) {
                var childArg = arg === "." ? entries[i].Filename : P.join(arg, entries[i].Filename);
                var childPath = P.join(path, entries[i].Filename);
                if (entries[i].IsDir) collect(childArg, childPath);
                else files.push(childArg);
            }
        }
        for (k = 0; k < args.length; k++) {
            if (args[k] !== "-" && recursive && c.isDir(c.resolve(args[k]))) collect(args[k], c.resolve(args[k]));
            else files.push(args[k]);
        }
        var showName = f.H || (!f.h && (files.length > 1 || recursive));
        // GNU grep's colours: matches bold red, names magenta, numbers green, ":" cyan
        function fname(s) { return useColor ? paint("35", s) : s; }
        var sep = useColor ? paint("36", ":") : ":";
        function marked(line) {
            if (!useColor || f.v) return line;
            var out = "", last = 0, m;
            reAll.lastIndex = 0;
            while ((m = reAll.exec(line)) !== null) {
                if (m[0] === "") { reAll.lastIndex++; continue; }
                out += line.substring(last, m.index) + paint("01;31", m[0]);
                last = m.index + m[0].length;
            }
            return out + line.substring(last);
        }

        for (k = 0; k < files.length; k++) {
            c.checkInterrupt();
            var name = files[k], text;
            try { text = readInput(c, name); }
            catch (e2) { if (!f.s) c.warn(e2.message !== undefined ? e2.message : String(e2)); st = 2; continue; }
            var label = name === "-" ? "(standard input)" : name;
            var binary = text.indexOf("\u0000") >= 0;
            var lines = splitLines(text).lines, count = 0, out = [];
            for (var i = 0; i < lines.length; i++) {
                if (re.test(lines[i]) === !!f.v) continue;
                count++;
                if (f.q) return 0;
                if (f.l || f.L || f.c || binary) continue;
                var prefix = (showName ? fname(label) + sep : "") +
                             (f.n ? (useColor ? paint("32", String(i + 1)) : (i + 1)) + sep : "");
                if (f.o && !f.v) {
                    var ms = lines[i].match(reAll) || [];
                    for (var j = 0; j < ms.length; j++) {
                        if (ms[j] !== "") out.push(prefix + (useColor ? paint("01;31", ms[j]) : ms[j]));
                    }
                } else {
                    out.push(prefix + marked(lines[i]));
                }
            }
            if (count > 0) matched = true;
            if (f.L) { if (count === 0) c.out(fname(label) + "\n"); continue; }
            if (f.l) { if (count > 0) c.out(fname(label) + "\n"); continue; }
            if (f.c) { c.out((showName ? fname(label) + sep : "") + count + "\n"); continue; }
            if (binary) { if (count > 0) c.out("Binary file " + label + " matches\n"); continue; }
            if (out.length) c.out(out.join("\n") + "\n");
        }
        if (st === 2 && !(f.q && matched)) return 2;
        return matched ? 0 : 1;
    });

    // ── tee ─────────────────────────────────────────────────────────────────

    applet("tee", "[-a] [FILE]...", "copy standard input to files and standard output", function (c) {
        var o = getopt(c.args, "ai"), st = 0;
        var text = c.stdin ? c.stdin.readAll() : "";
        c.out(text);
        for (var k = 0; k < o.args.length; k++) {
            if (o.args[k] === "/dev/null") continue;
            var path = c.resolve(o.args[k]);
            try {
                if (c.isDir(path)) throw new TS.ShellError("Is a directory");
                if (o.f.a) c.fs.appendFile(path, text);
                else c.fs.writeFile(path, text);
            } catch (e) {
                c.warn(o.args[k] + ": " + (e.message !== undefined ? e.message : String(e)));
                st = 1;
            }
        }
        return st;
    });

    // ── Helpers shared with the other applet files ──────────────────────────

    function errText(e) { return e && e.message !== undefined ? String(e.message) : String(e); }

    var GLOBAL = (function () { return this; })();

    // An AGI library by name, loaded on first use (requirelib).
    function lib(name) {
        if (GLOBAL[name] && typeof GLOBAL[name] === "object") return GLOBAL[name];
        var ok = false;
        try { ok = typeof requirelib === "function" && requirelib(name); } catch (e) { ok = false; }
        if (!ok || !GLOBAL[name]) throw new TS.ShellError("the " + name + " library is not available on this server");
        return GLOBAL[name];
    }

    function utf8Encode(s) {
        var out = [];
        for (var i = 0; i < s.length; i++) {
            var cp = s.charCodeAt(i);
            if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.length) {
                var lo = s.charCodeAt(i + 1);
                if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); i++; }
            }
            if (cp < 0x80) out.push(cp);
            else if (cp < 0x800) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 63));
            else if (cp < 0x10000) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
            else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        }
        return out;
    }

    function utf8Decode(bytes) {
        var out = [], i = 0, n = bytes.length;
        while (i < n) {
            var b = bytes[i++], cp;
            if (b < 0x80) cp = b;
            else if (b >= 0xC0 && b < 0xE0 && i < n) cp = ((b & 31) << 6) | (bytes[i++] & 63);
            else if (b >= 0xE0 && b < 0xF0 && i + 1 < n) { cp = ((b & 15) << 12) | ((bytes[i] & 63) << 6) | (bytes[i + 1] & 63); i += 2; }
            else if (b >= 0xF0 && b < 0xF8 && i + 2 < n) {
                cp = ((b & 7) << 18) | ((bytes[i] & 63) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63);
                i += 3;
            } else cp = 0xFFFD;
            if (cp >= 0x10000) {
                cp -= 0x10000;
                out.push(String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 1023)));
            } else out.push(String.fromCharCode(cp));
        }
        return out.join("");
    }

    function hexToBytes(hex) {
        var out = new Array(hex.length >> 1);
        for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
        return out;
    }

    var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    function base64Encode(bytes) {
        var out = [], i;
        for (i = 0; i + 2 < bytes.length; i += 3) {
            var v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
            out.push(B64.charAt(v >> 18), B64.charAt((v >> 12) & 63), B64.charAt((v >> 6) & 63), B64.charAt(v & 63));
        }
        if (i < bytes.length) {
            var w = bytes[i] << 16 | (i + 1 < bytes.length ? bytes[i + 1] << 8 : 0);
            out.push(B64.charAt(w >> 18), B64.charAt((w >> 12) & 63),
                     i + 1 < bytes.length ? B64.charAt((w >> 6) & 63) : "=", "=");
        }
        return out.join("");
    }

    function base64Decode(text) {
        var s = text.replace(/[\s=]+/g, ""), out = [], buf = 0, bits = 0;
        for (var i = 0; i < s.length; i++) {
            var v = B64.indexOf(s.charAt(i));
            if (v < 0) throw new TS.ShellError("invalid input");
            buf = (buf << 6) | v;
            bits += 6;
            if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); }
        }
        return out;
    }

    // The bytes of a file argument ("-" is standard input as UTF-8). With an
    // offset (negative: from the end) and a length (negative: to the end)
    // only that part of a file is read; standard input is cut down instead.
    function inputBytes(c, name, offset, length) {
        var ranged = offset !== undefined || length !== undefined;
        offset = offset || 0;
        if (length === undefined) length = -1;
        if (name === "-") {
            var all = utf8Encode(c.stdin ? c.stdin.readAll() : "");
            if (!ranged) return all;
            if (offset < 0) offset = Math.max(0, all.length + offset);
            return length < 0 ? all.slice(offset) : all.slice(offset, offset + length);
        }
        var path = c.resolve(name);
        if (c.isDir(path)) throw new TS.ShellError(name + ": Is a directory");
        if (!c.fileExists(path)) throw new TS.ShellError(name + ": No such file or directory");
        if (!ranged) return hexToBytes(String(c.fs.readBinaryFile(path, "hex")));
        if (length === 0) return [];
        return hexToBytes(String(c.fs.readRange(path, offset, length, "hex")));
    }

    // Write text to a file argument.
    function writeText(c, name, text, append) {
        var path = c.resolve(name);
        if (c.isDir(path)) throw new TS.ShellError(name + ": Is a directory");
        if (!c.isDir(P.parent(path))) throw new TS.ShellError(name + ": No such file or directory");
        if (append) c.fs.appendFile(path, text);
        else c.fs.writeFile(path, text);
    }

    TS.util = {
        applet: applet, getopt: getopt, numberShorthand: numberShorthand, pad: pad, humanSize: humanSize,
        lsDate: lsDate, two: two, MONTHS: MONTHS, byName: byName, listDir: listDir, statPath: statPath,
        readInput: readInput, splitLines: splitLines, joinLines: joinLines, utf8Length: utf8Length,
        eachInput: eachInput, walkTree: walkTree, removeTree: removeTree, copyTree: copyTree,
        basicToExtended: basicToExtended, regexEscape: regexEscape, countArg: countArg, errText: errText,
        charWidth: charWidth, textWidth: textWidth, cutWidth: cutWidth, paint: paint, colorOption: colorOption,
        columnize: columnize, lsColor: lsColor,
        lib: lib, utf8Encode: utf8Encode, utf8Decode: utf8Decode, hexToBytes: hexToBytes,
        base64Encode: base64Encode, base64Decode: base64Decode, inputBytes: inputBytes, writeText: writeText
    };

})(TermShell);
