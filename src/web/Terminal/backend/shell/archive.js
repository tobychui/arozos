/*
    Terminal shell applets: archives

    tar gzip gunzip zcat zip unzip 7z unrar

    Include after shell.js and applets.js (uses TermShell.util).  The work is
    done by the ziplib AGI library on the server, so archives never pass
    through the script as data.  Listing a tar archive is not available.
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet, getopt = U.getopt;

    function fail(msg, status) { throw new TS.ShellError(msg, status); }
    function zl() { return U.lib("ziplib"); }

    function existingFile(c, name) {
        var path = c.resolve(name);
        if (c.isDir(path)) fail(name + ": Is a directory");
        if (!c.fileExists(path)) fail(name + ": No such file or directory");
        return path;
    }
    // The folder to extract into; create makes it (and its parents) first.
    function targetDir(c, name, create) {
        var path = c.resolve(name);
        if (!c.isDir(path)) {
            if (!create || c.exists(path)) fail(name + ": No such directory");
            c.fs.mkdir(path);
        }
        return P.dirSlash(path);
    }
    function sources(c, names) {
        var out = [];
        for (var i = 0; i < names.length; i++) {
            var p = c.resolve(names[i]);
            if (!c.exists(p)) fail(names[i] + ": No such file or directory");
            out.push(p);
        }
        return out;
    }
    // Names under the given sources, as the archive will hold them (for -v).
    function sourceNames(c, names) {
        var out = [];
        for (var i = 0; i < names.length; i++) {
            var p = c.resolve(names[i]), base = P.base(p);
            out.push(base + (c.isDir(p) ? "/" : ""));
            if (c.isDir(p)) {
                var rels = U.walkTree(c, p);
                for (var k = 0; k < rels.length; k++) out.push(base + "/" + rels[k] + (c.isDir(P.join(p, rels[k])) ? "/" : ""));
            }
        }
        return out;
    }

    // The entries of a zip, 7z or rar archive: [{path, isDir, size}], sorted.
    function archiveEntries(c, path) {
        var tree;
        try { tree = JSON.parse(zl().listZipFileContents(path)); }
        catch (e) { fail("cannot read the archive: " + U.errText(e)); }
        var out = [];
        (function visit(node, prefix) {
            var kids = node.children || {}, names = Object.keys(kids).sort();
            for (var i = 0; i < names.length; i++) {
                var ch = kids[names[i]], p = prefix + ch.name;
                out.push({path: p + (ch.isDir ? "/" : ""), isDir: !!ch.isDir, size: ch.size || 0});
                if (ch.isDir) visit(ch, p + "/");
            }
        })(tree, "");
        return out;
    }

    function listEntries(c, name, entries) {
        var total = 0, files = 0, lines = ["Archive:  " + name, "   Length  Name", "---------  ----"];
        for (var i = 0; i < entries.length; i++) {
            lines.push(U.pad(entries[i].isDir ? 0 : entries[i].size, 9) + "  " + entries[i].path);
            if (!entries[i].isDir) { total += entries[i].size; files++; }
        }
        lines.push("---------  -------");
        lines.push(U.pad(total, 9) + "  " + files + (files === 1 ? " file" : " files"));
        c.out(lines.join("\n") + "\n");
    }

    // Extract everything of a zip, 7z or rar archive, refusing to replace
    // files unless overwrite is set.
    function extractAll(c, archive, dest, overwrite, quiet, entries) {
        var i, clash = [];
        for (i = 0; i < entries.length; i++) {
            if (!entries[i].isDir && c.exists(P.join(dest, entries[i].path))) clash.push(entries[i].path);
        }
        if (clash.length && !overwrite) {
            fail(clash[0] + " already exists" + (clash.length > 1 ? " (and " + (clash.length - 1) + " more)" : "") + "; use -o to overwrite");
        }
        zl().extractPartialZip(archive, [""], dest);
        if (!quiet) {
            for (i = 0; i < entries.length; i++) {
                c.out((entries[i].isDir ? "   creating: " : "  inflating: ") + P.join(dest, entries[i].path) + (entries[i].isDir ? "/" : "") + "\n");
            }
        }
    }

    // ── tar ─────────────────────────────────────────────────────────────────

    applet("tar", "-c|-x [-zv] -f ARCHIVE [-C DIR] [FILE]...", "create or extract tar and tar.gz archives", function (c) {
        var args = c.args.slice(0), flags = {}, file = null, dir = null, rest = [], k = 0;
        // the first word may be a bundle without a dash: tar czf a.tgz dir
        if (args.length && args[0].charAt(0) !== "-") args[0] = "-" + args[0];
        while (k < args.length) {
            var a = args[k++];
            if (a === "--") { rest = rest.concat(args.slice(k)); break; }
            if (a === "--gzip") { flags.z = true; continue; }
            if (/^--file=/.test(a)) { file = a.substring(7); continue; }
            if (/^--directory=/.test(a)) { dir = a.substring(12); continue; }
            if (a.length > 1 && a.charAt(0) === "-" && a.charAt(1) !== "-") {
                for (var j = 1; j < a.length; j++) {
                    var ch = a.charAt(j);
                    if (ch === "f" || ch === "C") {
                        var v = a.substring(j + 1);
                        if (v === "") {
                            if (k >= args.length) fail("option requires an argument -- '" + ch + "'", 2);
                            v = args[k++];
                        }
                        if (ch === "f") file = v; else dir = v;
                        break;
                    }
                    if ("cxtzvkp".indexOf(ch) < 0) fail("invalid option -- '" + ch + "'", 2);
                    flags[ch] = true;
                }
                continue;
            }
            rest.push(a);
        }
        var modes = (flags.c ? 1 : 0) + (flags.x ? 1 : 0) + (flags.t ? 1 : 0);
        if (modes !== 1) fail("you must give exactly one of -c, -x or -t", 2);
        if (flags.t) fail("listing tar archives is not supported here; extract it with tar -x instead", 2);
        if (file === null || file === "-") fail("an archive file is needed (-f FILE); standard input and output are not supported", 2);
        var gz = flags.z || /\.(tgz|tar\.gz)$/i.test(file);
        if (flags.c) {
            if (!rest.length) fail("refusing to create an empty archive", 2);
            var base = dir !== null ? targetDir(c, dir) : null, names = rest, srcs = [];
            for (var i = 0; i < names.length; i++) {
                var p = base ? P.join(base, names[i]) : c.resolve(names[i]);
                if (!c.exists(p)) fail(names[i] + ": No such file or directory");
                srcs.push(p);
            }
            var out = c.resolve(file);
            if (!c.isDir(P.parent(out))) fail(file + ": No such file or directory");
            if (gz) zl().createTarGzFile(srcs, out);
            else zl().createTarFile(srcs, out);
            if (flags.v) {
                var shown = [];
                for (var s = 0; s < srcs.length; s++) shown = shown.concat(sourceNames(c, [srcs[s]]));
                c.err(shown.join("\n") + "\n");
            }
            return 0;
        }
        var archive = existingFile(c, file);
        var dest = targetDir(c, dir !== null ? dir : ".");
        if (rest.length) fail("extracting single members is not supported here", 2);
        var type = String(zl().getCompressFileType(archive));
        if (type === "tar.gz" || (gz && type !== "tar")) zl().extractTarGzFile(archive, dest);
        else if (type === "tar") zl().extractTarFile(archive, dest);
        else fail(file + ": not a tar archive (" + type + ")", 2);
        return 0;
    });

    // ── gzip ────────────────────────────────────────────────────────────────

    applet("gzip", "[-dk] FILE...", "compress files to FILE.gz", function (c) {
        var o = getopt(c.args, "dkfqv");
        if (o.f.d) return gunzip(c, o);
        if (!o.args.length) fail("compressed data not written to a terminal; give file names", 1);
        var st = 0;
        for (var i = 0; i < o.args.length; i++) {
            try {
                var src = existingFile(c, o.args[i]);
                if (/\.gz$/i.test(src)) { c.warn(o.args[i] + " already has .gz suffix -- unchanged"); continue; }
                if (c.exists(src + ".gz") && !o.f.f) fail(o.args[i] + ".gz already exists");
                zl().createGzFile(src, src + ".gz");
                if (!o.f.k) c.fs.deleteFile(src);
            } catch (e) {
                if (e && e.interrupted) throw e;
                c.warn(U.errText(e));
                st = 1;
            }
        }
        return st;
    });

    function gunzip(c, o) {
        if (!o.args.length) fail("give file names; standard input is not supported", 1);
        var st = 0;
        for (var i = 0; i < o.args.length; i++) {
            try {
                var src = existingFile(c, o.args[i]);
                if (o.f.c) {
                    var tmp = "tmp:/termshell-" + Date.now() + "-" + i;
                    zl().extractGzFile(src, tmp);
                    try { c.out(c.fs.readFile(tmp)); } finally { try { c.fs.deleteFile(tmp); } catch (ignored) { /* best effort */ } }
                    continue;
                }
                var m = /^(.*)\.(gz|tgz)$/i.exec(src);
                if (!m) fail(o.args[i] + ": unknown suffix -- ignored");
                var out = m[2].toLowerCase() === "tgz" ? m[1] + ".tar" : m[1];
                if (c.exists(out) && !o.f.f) fail(P.base(out) + " already exists");
                zl().extractGzFile(src, out);
                if (!o.f.k) c.fs.deleteFile(src);
            } catch (e) {
                if (e && e.interrupted) throw e;
                c.warn(U.errText(e));
                st = 1;
            }
        }
        return st;
    }

    applet("gunzip", "[-ckf] FILE.gz...", "decompress .gz files", function (c) {
        return gunzip(c, getopt(c.args, "ckfqv"));
    });
    applet("zcat", "FILE.gz...", "print decompressed .gz files", function (c) {
        var o = getopt(c.args, "f");
        o.f.c = true;
        return gunzip(c, o);
    });

    // ── zip / unzip ─────────────────────────────────────────────────────────

    applet("zip", "[-rq] ARCHIVE.zip FILE...", "create a zip archive, or add files to one", function (c) {
        var o = getopt(c.args, "rqv9");
        if (o.args.length < 2) fail("usage: zip [-rq] ARCHIVE.zip FILE...", 2);
        var name = o.args[0];
        if (!/\.[A-Za-z0-9]+$/.test(P.base(name))) name += ".zip";
        var out = c.resolve(name), srcs = sources(c, o.args.slice(1));
        if (!c.isDir(P.parent(out))) fail(name + ": No such file or directory");
        if (c.fileExists(out)) {
            for (var i = 0; i < srcs.length; i++) zl().addFileToZip(out, srcs[i]);
            if (!o.f.q) c.out("updated: " + name + "\n");
        } else {
            zl().createZipFile(srcs, out);
            if (!o.f.q) {
                var names = sourceNames(c, o.args.slice(1));
                for (var k = 0; k < names.length; k++) c.out("  adding: " + names[k] + "\n");
            }
        }
        return 0;
    });

    applet("unzip", "[-l] [-oq] [-d DIR] ARCHIVE [PATH]...", "list or extract a zip archive", function (c) {
        var o = getopt(c.args, "lonqd:");
        if (!o.args.length) fail("usage: unzip [-l] [-oq] [-d DIR] ARCHIVE [PATH]...", 2);
        var archive = existingFile(c, o.args[0]), entries = archiveEntries(c, archive);
        if (o.f.l) { listEntries(c, o.args[0], entries); return 0; }
        var dest = targetDir(c, o.v.d !== undefined ? o.v.d : ".", true);
        if (!o.f.q) c.out("Archive:  " + o.args[0] + "\n");
        if (o.args.length > 1) {
            // a folder keeps its name, a file lands right in DIR
            zl().extractPartialZip(archive, o.args.slice(1), dest);
            return 0;
        }
        extractAll(c, archive, dest, o.f.o, o.f.q, entries);
        return 0;
    });

    // ── 7z / unrar ──────────────────────────────────────────────────────────

    function readOnlyArchiver(name, label) {
        return function (c) {
            var cmd = c.args[0], rest = c.args.slice(1), out = null, yes = false, files = [];
            if (!cmd) fail("usage: " + name + " x|e|l ARCHIVE [DIR]", 2);
            for (var i = 0; i < rest.length; i++) {
                if (/^-o./.test(rest[i])) out = rest[i].substring(2);
                else if (rest[i] === "-y" || rest[i] === "-o+") yes = true;
                else if (rest[i].charAt(0) === "-") fail("unknown switch " + rest[i], 2);
                else files.push(rest[i]);
            }
            if (cmd === "a" || cmd === "u" || cmd === "d") fail(label + " archives cannot be created or changed here; use zip or tar", 2);
            if (cmd !== "x" && cmd !== "e" && cmd !== "l" && cmd !== "lb" && cmd !== "v") fail("unknown command '" + cmd + "'", 2);
            if (!files.length) fail("no archive given", 2);
            var archive = existingFile(c, files[0]), entries = archiveEntries(c, archive);
            if (cmd === "l" || cmd === "lb" || cmd === "v") { listEntries(c, files[0], entries); return 0; }
            if (files.length > 1 && out === null && /\/$/.test(files[files.length - 1])) out = files.pop();
            var dest = targetDir(c, out !== null ? out : ".", true);
            if (cmd === "e" || files.length > 1) {
                // e: files without their folders, or only the named members
                var picks = files.length > 1 ? files.slice(1) : entries.filter(function (en) { return !en.isDir; }).map(function (en) { return en.path; });
                zl().extractPartialZip(archive, picks, dest);
                return 0;
            }
            extractAll(c, archive, dest, yes, false, entries);
            return 0;
        };
    }
    applet("7z", "x|e|l ARCHIVE.7z [-oDIR] [-y]", "extract or list 7z archives (zip and rar too)", readOnlyArchiver("7z", "7z"));
    applet("unrar", "x|e|l ARCHIVE.rar [DIR/]", "extract or list rar archives", readOnlyArchiver("unrar", "RAR"));

})(TermShell);
