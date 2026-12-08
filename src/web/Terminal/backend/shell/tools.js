/*
    Terminal shell applets: developer tools

    git      the everyday git commands, on the AGI git library (go-git on
             the server, no git program needed)
    sqlite3  run SQL against a database file through the sqlite library

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util, P = TS.paths, applet = U.applet;

    function fail(msg, status) { throw new TS.ShellError(msg, status); }

    // ── git ─────────────────────────────────────────────────────────────────

    // Split options from operands; spec maps an option to true (a flag) or
    // "value" (takes the next word, or "--opt=value").
    function gitOpts(args, spec) {
        var o = {}, rest = [], k = 0;
        while (k < args.length) {
            var a = args[k++];
            if (a === "--") { rest = rest.concat(args.slice(k)); break; }
            if (a.charAt(0) !== "-" || a === "-") { rest.push(a); continue; }
            var eq = a.indexOf("="), name = eq > 0 ? a.substring(0, eq) : a;
            if (!Object.prototype.hasOwnProperty.call(spec, name)) {
                // bundled short flags: -am "msg"
                if (/^-[A-Za-z]{2,}$/.test(a)) {
                    var ok = true;
                    for (var j = 1; j < a.length; j++) if (!spec["-" + a.charAt(j)]) ok = false;
                    if (ok) {
                        for (j = 1; j < a.length; j++) {
                            var sh = "-" + a.charAt(j);
                            if (spec[sh] === "value") {
                                if (j !== a.length - 1 || k >= args.length) fail("option '" + sh + "' needs a value", 129);
                                o[sh] = args[k++];
                            } else o[sh] = true;
                        }
                        continue;
                    }
                }
                fail("unknown option '" + a + "'", 129);
            }
            if (spec[name] === "value") {
                if (eq > 0) o[name] = a.substring(eq + 1);
                else {
                    if (k >= args.length) fail("option '" + name + "' needs a value", 129);
                    o[name] = args[k++];
                }
            } else o[name] = true;
        }
        o._ = rest;
        return o;
    }

    function shortDate(sec) {
        var d = new Date(sec * 1000);
        return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + U.MONTHS[d.getMonth()] + " " +
            d.getDate() + " " + U.two(d.getHours()) + ":" + U.two(d.getMinutes()) + ":" + U.two(d.getSeconds()) + " " + d.getFullYear();
    }

    var STATE_WORD = {added: "new file", modified: "modified", deleted: "deleted", renamed: "renamed", copied: "copied", conflicted: "both modified"};
    var STATE_CODE = {unmodified: " ", untracked: "?", modified: "M", added: "A", deleted: "D", renamed: "R", copied: "C", conflicted: "U"};

    function Git(c) {
        this.c = c;
        this.lib = U.lib("git");
        this.cwd = c.sh.cwd;
    }
    Git.prototype.root = function (optional) {
        var r = this.lib.repoRoot(this.cwd);
        if (!r) {
            if (optional) return null;
            fail("not a git repository (or any of the parent folders)", 128);
        }
        return P.normalize(String(r));
    };
    // A path argument as the repository sees it (relative to its root).
    Git.prototype.rel = function (root, arg) {
        var p = this.c.resolve(arg), prefix = P.dirSlash(root);
        if (p === root) return "";
        if (p.indexOf(prefix) !== 0) fail("'" + arg + "' is outside the repository at " + root, 128);
        return p.substring(prefix.length);
    };
    Git.prototype.rels = function (root, args) {
        var out = [];
        for (var i = 0; i < args.length; i++) out.push(this.rel(root, args[i]));
        return out;
    };
    // Mutating calls answer {success, error, message}.
    Git.prototype.check = function (r, what) {
        if (r && r.success) return r;
        if (r && r.authRequired) {
            fail((r.error || "authentication required") + "\nSign in to this host once in the Git app; the saved credential is then used here too.", 128);
        }
        fail((what ? what + ": " : "") + ((r && (r.error || r.message)) || "failed"), 128);
    };
    Git.prototype.query = function (r) {
        if (r && !(r instanceof Array) && r.error && typeof r.error === "string" && r.success === undefined) fail(r.error, 128);
        return r;
    };
    Git.prototype.fullHash = function (root, rev) {
        if (rev === "HEAD" || rev === undefined) {
            var st = this.query(this.lib.status(root));
            if (!st.head) fail("HEAD has no commits yet", 128);
            return st.head.hash;
        }
        if (/^[0-9a-f]{40}$/.test(rev)) return rev;
        var m = /^HEAD~([0-9]+)$/.exec(rev) || /^HEAD(\^+)$/.exec(rev);
        var log = this.query(this.lib.log(root, 500)) || [];
        if (m) {
            var n = /^[0-9]+$/.test(m[1]) ? parseInt(m[1], 10) : m[1].length;
            if (n >= log.length) fail("unknown revision '" + rev + "'", 128);
            return log[n].hash;
        }
        var found = [];
        for (var i = 0; i < log.length; i++) if (log[i].hash.indexOf(rev) === 0) found.push(log[i].hash);
        if (found.length === 1) return found[0];
        var branches = this.query(this.lib.branches(root)) || [];
        for (i = 0; i < branches.length; i++) if (branches[i].name === rev) return branches[i].hash;
        fail(found.length > 1 ? "short hash '" + rev + "' is ambiguous" : "unknown revision '" + rev + "'", 128);
    };

    function printDiff(c, path, d) {
        if (!d) return;
        if (d.error) { c.err("git: " + path + ": " + d.error + "\n"); return; }
        var lines = ["diff --git a/" + path + " b/" + path];
        if (d.isNew) lines.push("new file");
        if (d.isDeleted) lines.push("deleted file");
        if (d.binary) { lines.push("Binary files differ"); c.out(lines.join("\n") + "\n"); return; }
        if (d.tooLarge) { lines.push("(file too large to show)"); c.out(lines.join("\n") + "\n"); return; }
        lines.push("--- " + (d.isNew ? "/dev/null" : "a/" + path));
        lines.push("+++ " + (d.isDeleted ? "/dev/null" : "b/" + path));
        var hunks = d.hunks || [];
        for (var h = 0; h < hunks.length; h++) {
            var hk = hunks[h];
            lines.push(hk.header || ("@@ -" + hk.oldStart + "," + hk.oldLines + " +" + hk.newStart + "," + hk.newLines + " @@"));
            for (var l = 0; l < hk.lines.length; l++) {
                var ln = hk.lines[l], mark = ln.type === "add" ? "+" : (ln.type === "del" ? "-" : " ");
                lines.push(mark + String(ln.content).replace(/\n$/, ""));
            }
        }
        c.out(lines.join("\n") + "\n");
    }

    var GIT_COMMANDS = {};
    function gitCmd(name, usage, fn) { GIT_COMMANDS[name] = {usage: usage, fn: fn}; }

    gitCmd("init", "[DIR]", function (g, args) {
        var dir = g.c.resolve(args[0] || ".");
        g.check(g.lib.init(dir), "init");
        g.c.out("Initialized empty Git repository in " + P.dirSlash(dir) + ".git/\n");
    });

    gitCmd("clone", "[--depth N] [-b BRANCH] URL [DIR]", function (g, args) {
        var o = gitOpts(args, {"--depth": "value", "-b": "value", "--branch": "value", "-q": true, "--quiet": true});
        if (!o._.length) fail("you must specify a repository to clone", 129);
        var url = o._[0], name = o._[1];
        if (!name) name = url.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "").split(/[\/:]/).pop();
        var dest = g.c.resolve(name);
        var opts = {};
        if (o["--depth"] !== undefined) opts.depth = parseInt(o["--depth"], 10);
        if (o["-b"] !== undefined || o["--branch"] !== undefined) opts.branch = o["-b"] || o["--branch"];
        if (!o["-q"] && !o["--quiet"]) g.c.err("Cloning into '" + name + "'...\n");
        g.check(g.lib.clone(url, dest, opts), "clone");
    });

    gitCmd("status", "[-s] [-b]", function (g, args) {
        var o = gitOpts(args, {"-s": true, "--short": true, "-b": true, "--branch": true, "--porcelain": true});
        var root = g.root(), st = g.query(g.lib.status(root)), c = g.c, changes = st.changes || [], i;
        if (o["-s"] || o["--short"] || o["--porcelain"]) {
            if (o["-b"] || o["--branch"]) {
                var head = "## " + (st.branch || "HEAD (no branch)") + (st.upstream ? "..." + st.upstream : "");
                var ab = [];
                if (st.ahead) ab.push("ahead " + st.ahead);
                if (st.behind) ab.push("behind " + st.behind);
                c.out(head + (ab.length ? " [" + ab.join(", ") + "]" : "") + "\n");
            }
            for (i = 0; i < changes.length; i++) {
                var ch = changes[i];
                var code = ch.staging === "untracked" || ch.worktree === "untracked" ? "??" :
                    (STATE_CODE[ch.staging] || " ") + (STATE_CODE[ch.worktree] || " ");
                c.out(code + " " + (ch.oldPath ? ch.oldPath + " -> " : "") + ch.path + "\n");
            }
            return 0;
        }
        var out = [];
        out.push(st.detached ? "HEAD detached at " + (st.head ? st.head.shortHash : "?") : "On branch " + st.branch);
        if (st.upstream) {
            if (st.ahead && st.behind) out.push("Your branch and '" + st.upstream + "' have diverged (" + st.ahead + " and " + st.behind + " different commits).");
            else if (st.ahead) out.push("Your branch is ahead of '" + st.upstream + "' by " + st.ahead + " commit" + (st.ahead > 1 ? "s" : "") + ".");
            else if (st.behind) out.push("Your branch is behind '" + st.upstream + "' by " + st.behind + " commit" + (st.behind > 1 ? "s" : "") + ".");
            else out.push("Your branch is up to date with '" + st.upstream + "'.");
        }
        if (!st.head) out.push("", "No commits yet");
        var staged = [], unstaged = [], untracked = [];
        for (i = 0; i < changes.length; i++) {
            var cg = changes[i];
            if (cg.staging === "untracked" || cg.worktree === "untracked") { untracked.push(cg.path); continue; }
            if (cg.staging !== "unmodified") staged.push(cg);
            if (cg.worktree !== "unmodified") unstaged.push(cg);
        }
        function section(title, list, word) {
            if (!list.length) return;
            out.push("", title);
            for (var k = 0; k < list.length; k++) {
                var e = list[k];
                if (typeof e === "string") out.push("\t" + e);
                else out.push("\t" + U.pad((STATE_WORD[e[word]] || e[word]) + ":", 12, true) + (e.oldPath ? e.oldPath + " -> " : "") + e.path);
            }
        }
        section("Changes to be committed:", staged, "staging");
        section("Changes not staged for commit:", unstaged, "worktree");
        section("Untracked files:", untracked, null);
        if (!changes.length) out.push("", st.head ? "nothing to commit, working tree clean" : "nothing to commit (create/copy files and use \"git add\" to track)");
        c.out(out.join("\n") + "\n");
        return 0;
    });

    gitCmd("add", "PATH... | -A", function (g, args) {
        var o = gitOpts(args, {"-A": true, "--all": true, "-u": true, "-v": true});
        var root = g.root();
        if (o["-A"] || o["--all"] || o["-u"] || (o._.length === 1 && g.c.resolve(o._[0]) === root)) {
            g.check(g.lib.addAll(root), "add");
            return 0;
        }
        if (!o._.length) fail("Nothing specified, nothing added.", 1);
        var rels = g.rels(root, o._);
        if (rels.indexOf("") >= 0) g.check(g.lib.addAll(root), "add");
        else g.check(g.lib.add(root, rels), "add");
        return 0;
    });

    gitCmd("commit", "[-a] -m MESSAGE", function (g, args) {
        var o = gitOpts(args, {"-m": "value", "--message": "value", "-a": true, "--all": true, "--author": "value", "-q": true});
        var msg = o["-m"] !== undefined ? o["-m"] : o["--message"];
        if (msg === undefined) fail("a commit message is needed: git commit -m \"message\" (no editor here)", 1);
        var root = g.root(), opts = {all: !!(o["-a"] || o["--all"])};
        if (o["--author"]) {
            var am = /^\s*([^<]*?)\s*<([^>]*)>\s*$/.exec(o["--author"]);
            if (!am) fail("--author must look like 'Name <email>'", 128);
            opts.name = am[1];
            opts.email = am[2];
        }
        var r = g.check(g.lib.commit(root, msg, g.rels(root, o._), opts), "commit");
        if (!o["-q"]) {
            var st = g.query(g.lib.status(root));
            g.c.out("[" + (st.branch || "detached HEAD") + " " + String(r.hash || "").substring(0, 7) + "] " + msg.split("\n")[0] + "\n");
        }
        return 0;
    });

    gitCmd("log", "[-n N] [--oneline]", function (g, args) {
        var spec = {"-n": "value", "--max-count": "value", "--oneline": true, "--format": "value", "--pretty": "value"};
        var expanded = [], i;
        // git log -5 is git log -n 5
        for (i = 0; i < args.length; i++) {
            if (/^-[0-9]+$/.test(args[i])) expanded.push("-n", args[i].substring(1));
            else expanded.push(args[i]);
        }
        var o = gitOpts(expanded, spec), root = g.root();
        var limit = o["-n"] !== undefined ? o["-n"] : o["--max-count"];
        limit = limit !== undefined ? parseInt(limit, 10) : 1000;
        var log = g.query(g.lib.log(root, limit)) || [], out = [], oneline = o["--oneline"] || o["--pretty"] === "oneline" || o["--format"] === "oneline";
        for (i = 0; i < log.length; i++) {
            var e = log[i], tags = e.tags && e.tags.length ? " (tag: " + e.tags.join(", tag: ") + ")" : "";
            if (oneline) { out.push(e.shortHash + tags + " " + e.subject); continue; }
            if (i) out.push("");
            out.push("commit " + e.hash + tags);
            if (e.parents && e.parents.length > 1) out.push("Merge: " + e.parents.map(function (h) { return String(h).substring(0, 7); }).join(" "));
            out.push("Author: " + e.authorName + " <" + e.authorEmail + ">");
            out.push("Date:   " + shortDate(e.timestamp));
            out.push("");
            var msg = String(e.message || e.subject).replace(/\n+$/, "").split("\n");
            for (var k = 0; k < msg.length; k++) out.push("    " + msg[k]);
        }
        if (out.length) g.c.out(out.join("\n") + "\n");
        return 0;
    });

    gitCmd("branch", "[-a] [-r] | NAME | -d NAME | -m OLD NEW", function (g, args) {
        var o = gitOpts(args, {"-a": true, "--all": true, "-r": true, "--remotes": true, "-d": true, "-D": true, "--delete": true, "-m": true, "-M": true, "-v": true, "--list": true});
        var root = g.root(), c = g.c;
        if (o["-d"] || o["-D"] || o["--delete"]) {
            if (!o._.length) fail("branch name required", 128);
            for (var i = 0; i < o._.length; i++) {
                var r = g.lib.deleteBranch(root, o._[i], !!o["-D"]);
                if (r && r.unmerged) fail("the branch '" + o._[i] + "' is not fully merged; use -D to delete it anyway", 1);
                g.check(r, "branch");
                c.out("Deleted branch " + o._[i] + ".\n");
            }
            return 0;
        }
        if (o["-m"] || o["-M"]) {
            var from = o._.length > 1 ? o._[0] : g.query(g.lib.status(root)).branch, to = o._[o._.length - 1];
            if (!to || o._.length > 2) fail("usage: git branch -m [OLD] NEW", 128);
            g.check(g.lib.renameBranch(root, from, to), "branch");
            return 0;
        }
        if (o._.length && !o["--list"]) {
            // create a branch at HEAD without switching to it
            var st = g.query(g.lib.status(root));
            if (!st.head) fail("not a valid object name: '" + (st.branch || "HEAD") + "'", 128);
            var current = st.branch;
            g.check(g.lib.createBranchAt(root, o._[0], st.head.hash), "branch");
            if (current) g.check(g.lib.checkout(root, current, false), "branch");
            return 0;
        }
        var list = g.query(g.lib.branches(root)) || [], out = [];
        for (var b = 0; b < list.length; b++) {
            var br = list[b];
            if (br.isRemote && !(o["-a"] || o["--all"] || o["-r"] || o["--remotes"])) continue;
            if (!br.isRemote && (o["-r"] || o["--remotes"])) continue;
            out.push((br.isCurrent ? "* " : "  ") + (br.isRemote && (o["-a"] || o["--all"]) ? "remotes/" : "") + br.name +
                (o["-v"] ? " " + String(br.hash).substring(0, 7) : ""));
        }
        if (out.length) c.out(out.join("\n") + "\n");
        return 0;
    });

    function switchBranch(g, args, createFlag) {
        var spec = {"-q": true};
        spec[createFlag] = true;
        var o = gitOpts(args, spec);
        if (o._.length !== 1) fail("usage: git " + (createFlag === "-b" ? "checkout" : "switch") + " [" + createFlag + "] BRANCH", 128);
        var root = g.root();
        g.check(g.lib.checkout(root, o._[0], !!o[createFlag]), "checkout");
        if (!o["-q"]) g.c.err((o[createFlag] ? "Switched to a new branch '" : "Switched to branch '") + o._[0] + "'\n");
        return 0;
    }
    gitCmd("checkout", "[-b] BRANCH | -- FILE...", function (g, args) {
        var dash = args.indexOf("--");
        if (dash >= 0) {
            var root = g.root();
            g.check(g.lib.discard(root, g.rels(root, args.slice(dash + 1))), "checkout");
            return 0;
        }
        return switchBranch(g, args, "-b");
    });
    gitCmd("switch", "[-c] BRANCH", function (g, args) { return switchBranch(g, args, "-c"); });

    gitCmd("diff", "[--staged] [FILE]...", function (g, args) {
        var o = gitOpts(args, {"--staged": true, "--cached": true, "--stat": true, "--name-only": true});
        var root = g.root(), st = g.query(g.lib.status(root)), files;
        var staged = o["--staged"] || o["--cached"];
        if (o._.length) files = g.rels(root, o._);
        else {
            files = [];
            for (var i = 0; i < (st.changes || []).length; i++) {
                var ch = st.changes[i];
                if (ch.worktree === "untracked" || ch.staging === "untracked") continue;
                if (staged ? ch.staging !== "unmodified" : ch.worktree !== "unmodified") files.push(ch.path);
            }
        }
        if (staged) g.c.err("git: note: diffs here always compare HEAD with the working tree\n");
        for (var f = 0; f < files.length; f++) {
            g.c.checkInterrupt();
            var d = g.lib.diff(root, files[f]);
            if (o["--name-only"]) { g.c.out(files[f] + "\n"); continue; }
            if (o["--stat"]) { g.c.out(" " + files[f] + " | +" + (d.additions || 0) + " -" + (d.deletions || 0) + "\n"); continue; }
            printDiff(g.c, files[f], d);
        }
        return 0;
    });

    gitCmd("show", "[COMMIT]", function (g, args) {
        var root = g.root(), hash = g.fullHash(root, args[0] || "HEAD");
        var log = g.query(g.lib.log(root, 500)) || [], e = null;
        for (var i = 0; i < log.length; i++) if (log[i].hash === hash) e = log[i];
        if (e) {
            var lines = ["commit " + e.hash, "Author: " + e.authorName + " <" + e.authorEmail + ">", "Date:   " + shortDate(e.timestamp), ""];
            var msg = String(e.message || e.subject).replace(/\n+$/, "").split("\n");
            for (var k = 0; k < msg.length; k++) lines.push("    " + msg[k]);
            g.c.out(lines.join("\n") + "\n\n");
        }
        var files = g.query(g.lib.commitFiles(root, hash)) || [];
        for (var f = 0; f < files.length; f++) printDiff(g.c, files[f].path, g.lib.diffCommit(root, hash, files[f].path));
        return 0;
    });

    gitCmd("restore", "[--staged] FILE...", function (g, args) {
        var o = gitOpts(args, {"--staged": true, "-S": true, "--worktree": true, "-W": true});
        if (!o._.length) fail("you must specify path(s) to restore", 128);
        var root = g.root(), rels = g.rels(root, o._);
        if (o["--staged"] || o["-S"]) g.check(g.lib.unstage(root, rels), "restore");
        if (!(o["--staged"] || o["-S"]) || o["--worktree"] || o["-W"]) g.check(g.lib.discard(root, rels), "restore");
        return 0;
    });

    gitCmd("reset", "[--soft|--mixed|--hard] [COMMIT] | FILE...", function (g, args) {
        var o = gitOpts(args, {"--soft": true, "--mixed": true, "--hard": true, "-q": true});
        var root = g.root(), mode = o["--soft"] ? "soft" : (o["--hard"] ? "hard" : "mixed");
        var target = o._[0];
        // reset FILE... unstages
        if (o._.length && !o["--soft"] && !o["--hard"] && g.c.exists(g.c.resolve(target))) {
            g.check(g.lib.unstage(root, g.rels(root, o._)), "reset");
            return 0;
        }
        var hash = g.fullHash(root, target || "HEAD");
        g.check(g.lib.resetToCommit(root, hash, mode), "reset");
        if (mode === "hard" && !o["-q"]) g.c.out("HEAD is now at " + hash.substring(0, 7) + "\n");
        return 0;
    });

    gitCmd("rm", "[--cached] FILE...", function (g, args) {
        var o = gitOpts(args, {"--cached": true, "-r": true, "-f": true, "-q": true});
        if (!o._.length) fail("No pathspec was given. Which files should I remove?", 128);
        var root = g.root(), rels = g.rels(root, o._);
        if (o["--cached"]) {
            g.check(g.lib.unstage(root, rels), "rm");
            return 0;
        }
        for (var i = 0; i < o._.length; i++) {
            var p = g.c.resolve(o._[i]);
            if (g.c.isDir(p)) {
                if (!o["-r"]) fail("not removing '" + o._[i] + "' recursively without -r", 128);
                U.removeTree(g.c, p);
            } else if (g.c.fileExists(p)) g.c.fs.deleteFile(p);
            if (!o["-q"]) g.c.out("rm '" + rels[i] + "'\n");
        }
        g.check(g.lib.add(root, rels), "rm");
        return 0;
    });

    gitCmd("tag", "[NAME [COMMIT]] [-m MESSAGE]", function (g, args) {
        var o = gitOpts(args, {"-m": "value", "-a": true, "-l": true});
        var root = g.root();
        if (!o._.length || o["-l"]) {
            var log = g.query(g.lib.log(root, 5000)) || [], tags = [];
            for (var i = 0; i < log.length; i++) tags = tags.concat(log[i].tags || []);
            tags.sort();
            if (tags.length) g.c.out(tags.join("\n") + "\n");
            return 0;
        }
        g.check(g.lib.createTag(root, o._[0], g.fullHash(root, o._[1] || "HEAD"), o["-m"] || ""), "tag");
        return 0;
    });

    gitCmd("remote", "[-v] | add NAME URL | remove NAME", function (g, args) {
        var root = g.root(), c = g.c, sub = args[0];
        if (sub === "add") {
            if (args.length !== 3) fail("usage: git remote add NAME URL", 129);
            g.check(g.lib.addRemote(root, args[1], args[2]), "remote");
            return 0;
        }
        if (sub === "remove" || sub === "rm") {
            if (args.length !== 2) fail("usage: git remote remove NAME", 129);
            g.check(g.lib.removeRemote(root, args[1]), "remote");
            return 0;
        }
        if (sub === "get-url") {
            var rs = g.query(g.lib.remotes(root)) || [];
            for (var j = 0; j < rs.length; j++) if (rs[j].name === args[1]) { c.out((rs[j].urls || [])[0] + "\n"); return 0; }
            fail("No such remote '" + args[1] + "'", 2);
        }
        if (sub && sub !== "-v" && sub !== "--verbose") fail("unknown subcommand: " + sub, 129);
        var list = g.query(g.lib.remotes(root)) || [], out = [];
        for (var i = 0; i < list.length; i++) {
            if (sub) {
                var url = (list[i].urls || [])[0] || "";
                out.push(list[i].name + "\t" + url + " (fetch)", list[i].name + "\t" + url + " (push)");
            } else out.push(list[i].name);
        }
        if (out.length) c.out(out.join("\n") + "\n");
        return 0;
    });

    function transfer(name) {
        return function (g, args) {
            var o = gitOpts(args, {"-f": true, "--force": true, "-u": true, "--set-upstream": true, "-q": true, "--all": true, "--tags": true, "--prune": true});
            var root = g.root(), opts = {};
            if (o["-f"] || o["--force"]) opts.force = true;
            if (o["-u"] || o["--set-upstream"]) opts.setUpstream = true;
            if (o._.length) g.c.err("git: note: " + name + " uses the branch's configured remote; '" + o._.join(" ") + "' is ignored\n");
            var r = g.check(g.lib[name](root, opts), name);
            if (r.message && !o["-q"]) g.c.out(String(r.message).replace(/\n?$/, "\n"));
            return 0;
        };
    }
    gitCmd("fetch", "", transfer("fetch"));
    gitCmd("pull", "", transfer("pull"));
    gitCmd("push", "[-f] [-u]", transfer("push"));

    gitCmd("help", "", function (g) {
        var names = Object.keys(GIT_COMMANDS).sort(), out = ["usage: git COMMAND [ARGS]", ""];
        for (var i = 0; i < names.length; i++) out.push("   " + U.pad(names[i], 10, true) + GIT_COMMANDS[names[i]].usage);
        g.c.out(out.join("\n") + "\n");
        return 0;
    });

    applet("git", "COMMAND [ARGS]", "version control: init clone status add commit log diff branch ...", function (c) {
        var args = c.args.slice(0), k = 0;
        // git -C DIR ...
        var cwdArg = null;
        while (k < args.length && args[k].charAt(0) === "-") {
            if (args[k] === "-C" && k + 1 < args.length) { cwdArg = args[k + 1]; k += 2; continue; }
            if (args[k] === "--version") { c.out("git version (go-git, ArozOS AGI)\n"); return 0; }
            if (args[k] === "--help" || args[k] === "-h") { k = args.length; break; }
            fail("unknown option: " + args[k], 129);
        }
        var name = args[k] || "help", cmd = GIT_COMMANDS[name];
        if (!cmd) fail("'" + name + "' is not a git command available here. See 'git help'.", 1);
        var g = new Git(c);
        if (cwdArg !== null) {
            g.cwd = c.resolve(cwdArg);
            if (!c.isDir(g.cwd)) fail("cannot change to '" + cwdArg + "': No such directory", 128);
            var savedCwd = c.sh.cwd;
            c.sh.cwd = g.cwd;
            try { return cmd.fn(g, args.slice(k + 1)) || 0; }
            finally { c.sh.cwd = savedCwd; }
        }
        return cmd.fn(g, args.slice(k + 1)) || 0;
    });

    // ── sqlite3 ─────────────────────────────────────────────────────────────

    // Split SQL text into statements and dot-commands (which take a whole line).
    function splitSql(text) {
        var out = [], cur = [], i = 0, n = text.length, lineStart = true;
        function flush() {
            var s = cur.join("").replace(/^\s+|\s+$/g, "");
            if (s !== "") out.push({sql: s});
            cur = [];
        }
        while (i < n) {
            var ch = text.charAt(i);
            if (lineStart && /^\s*$/.test(cur.join("")) && ch === ".") {
                var end = text.indexOf("\n", i);
                if (end < 0) end = n;
                out.push({dot: text.substring(i, end).replace(/\s+$/, "")});
                cur = [];
                i = end + 1;
                continue;
            }
            lineStart = ch === "\n" || (lineStart && /[ \t]/.test(ch));
            if (ch === "'" || ch === "\"" || ch === "`" || ch === "[") {
                var close = ch === "[" ? "]" : ch, j = i + 1;
                while (j < n) {
                    if (text.charAt(j) === close) {
                        if (close !== "]" && text.charAt(j + 1) === close) { j += 2; continue; }
                        break;
                    }
                    j++;
                }
                cur.push(text.substring(i, j + 1));
                i = j + 1;
                continue;
            }
            if (ch === "-" && text.charAt(i + 1) === "-") {
                var nl = text.indexOf("\n", i);
                i = nl < 0 ? n : nl;
                continue;
            }
            if (ch === "/" && text.charAt(i + 1) === "*") {
                var ce = text.indexOf("*/", i + 2);
                i = ce < 0 ? n : ce + 2;
                continue;
            }
            if (ch === ";") { flush(); i++; lineStart = false; continue; }
            cur.push(ch);
            i++;
        }
        flush();
        return out;
    }

    // Whether SQL typed at the prompt ends a statement: a ";" outside
    // quotes and comments is the last thing on it.
    function sqlComplete(text) {
        var i = 0, n = text.length, end = false;
        while (i < n) {
            var ch = text.charAt(i);
            if (ch === "'" || ch === "\"" || ch === "`" || ch === "[") {
                var close = ch === "[" ? "]" : ch, j = i + 1;
                while (j < n && text.charAt(j) !== close) j++;
                if (j >= n) return false;
                i = j + 1;
                end = false;
                continue;
            }
            if (ch === "-" && text.charAt(i + 1) === "-") {
                var nl = text.indexOf("\n", i);
                if (nl < 0) return end;
                i = nl;
                continue;
            }
            if (ch === "/" && text.charAt(i + 1) === "*") {
                var ce = text.indexOf("*/", i + 2);
                if (ce < 0) return false;
                i = ce + 2;
                continue;
            }
            if (ch === ";") end = true;
            else if (!/\s/.test(ch)) end = false;
            i++;
        }
        return end;
    }

    function returnsRows(sql) {
        var head = sql.replace(/^[\s(]+/, "").split(/\s+/)[0].toUpperCase();
        if (head === "SELECT" || head === "VALUES" || head === "PRAGMA" || head === "EXPLAIN") return true;
        if (head === "WITH") return !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
        return /\bRETURNING\b/i.test(sql);
    }

    // Column names of a query in their real order: the library returns rows
    // as objects whose keys come back sorted, so the order is read from a
    // temporary view of the same query.
    function columnsOf(db, sql, rows) {
        var head = sql.replace(/^[\s(]+/, "").split(/\s+/)[0].toUpperCase();
        if (head === "SELECT" || head === "VALUES" || head === "WITH") {
            var view = "__termshell_cols";
            try {
                db.exec("CREATE TEMP VIEW " + view + " AS " + sql);
                try {
                    var cols = db.schema(view), names = [];
                    for (var i = 0; cols && i < cols.length; i++) names.push(String(cols[i].name));
                    if (names.length) return names;
                } finally {
                    try { db.exec("DROP VIEW IF EXISTS temp." + view); } catch (ignored) { /* nothing to undo */ }
                }
            } catch (e) { /* fall back to the keys of the first row */ }
        }
        return rows.length ? Object.keys(rows[0]) : [];
    }

    function cellText(v, nullValue) {
        if (v === null || v === undefined) return nullValue;
        if (typeof v === "number") return String(v);
        if (typeof v === "boolean") return v ? "1" : "0";
        if (typeof v === "object") return JSON.stringify(v);
        return String(v);
    }
    function csvCell(s) {
        return /[",\n\r]/.test(s) ? "\"" + s.replace(/"/g, "\"\"") + "\"" : s;
    }

    function printRows(c, st, cols, rows) {
        var lines = [], r, k, cells, mode = st.mode;
        if (mode === "json") {
            if (!rows.length) return;
            var objs = [];
            for (r = 0; r < rows.length; r++) {
                var parts = [];
                for (k = 0; k < cols.length; k++) {
                    var v = rows[r][cols[k]];
                    parts.push(JSON.stringify(cols[k]) + ":" + (v === undefined ? "null" : JSON.stringify(v)));
                }
                objs.push("{" + parts.join(",") + "}");
            }
            c.out("[" + objs.join(",\n") + "]\n");
            return;
        }
        if (mode === "line") {
            var w = 0;
            for (k = 0; k < cols.length; k++) w = Math.max(w, cols[k].length);
            for (r = 0; r < rows.length; r++) {
                if (r) lines.push("");
                for (k = 0; k < cols.length; k++) lines.push(U.pad(cols[k], w) + " = " + cellText(rows[r][cols[k]], st.nullValue));
            }
        } else if (mode === "column" || mode === "table") {
            var widths = [];
            for (k = 0; k < cols.length; k++) widths[k] = cols[k].length;
            var text = [];
            for (r = 0; r < rows.length; r++) {
                cells = [];
                for (k = 0; k < cols.length; k++) {
                    cells.push(cellText(rows[r][cols[k]], st.nullValue));
                    widths[k] = Math.max(widths[k], cells[k].length);
                }
                text.push(cells);
            }
            function row(list) {
                var out = [];
                for (var x = 0; x < list.length; x++) out.push(mode === "table" ? U.pad(list[x], widths[x], true) : U.pad(list[x], widths[x], true));
                return mode === "table" ? "| " + out.join(" | ") + " |" : out.join("  ").replace(/\s+$/, "");
            }
            var rule = [];
            for (k = 0; k < cols.length; k++) rule.push(new Array(widths[k] + 1).join("-"));
            if (mode === "table") {
                var border = "+-" + rule.join("-+-") + "-+";
                lines.push(border, row(cols), border);
                for (r = 0; r < text.length; r++) lines.push(row(text[r]));
                lines.push(border);
            } else {
                if (st.headers) lines.push(row(cols), rule.join("  "));
                for (r = 0; r < text.length; r++) lines.push(row(text[r]));
            }
        } else {
            var sep = mode === "csv" ? "," : (mode === "tabs" ? "\t" : st.separator);
            var fmt = mode === "csv" ? csvCell : function (s) { return s; };
            if (st.headers && rows.length) lines.push(cols.map(fmt).join(sep));
            for (r = 0; r < rows.length; r++) {
                cells = [];
                for (k = 0; k < cols.length; k++) cells.push(fmt(cellText(rows[r][cols[k]], st.nullValue)));
                lines.push(cells.join(sep));
            }
        }
        if (lines.length) c.out(lines.join("\n") + "\n");
    }

    var MODES = {list: 1, csv: 1, json: 1, line: 1, column: 1, table: 1, tabs: 1};

    function dotCommand(c, db, st, line) {
        var words = line.substring(1).split(/\s+/), cmd = words[0], arg = words[1], i;
        switch (cmd) {
            case "tables":
                var tables = (db.tables() || []).slice(0).sort();
                if (arg) {
                    var re = new RegExp("^" + arg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$");
                    tables = tables.filter(function (t) { return re.test(t); });
                }
                if (tables.length) c.out(tables.join("  ") + "\n");
                return true;
            case "schema":
                var rows = arg ? db.query("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name = ? ORDER BY type DESC, name", [arg]) :
                    db.query("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, name");
                for (i = 0; i < rows.length; i++) c.out(rows[i].sql + ";\n");
                return true;
            case "headers": case "header":
                st.headers = arg === "on" || arg === "1" || arg === "yes";
                return true;
            case "mode":
                if (!MODES[arg]) throw new TS.ShellError("unknown mode '" + arg + "'; use one of " + Object.keys(MODES).join(", "));
                st.mode = arg;
                return true;
            case "separator":
                st.separator = TS.interpretEscapes(arg || "|").text;
                return true;
            case "nullvalue":
                st.nullValue = arg || "";
                return true;
            case "indexes": case "indices":
                var idx = db.query("SELECT name FROM sqlite_master WHERE type = 'index'" + (arg ? " AND tbl_name = ?" : "") + " ORDER BY name", arg ? [arg] : []);
                for (i = 0; i < idx.length; i++) c.out(idx[i].name + "\n");
                return true;
            case "quit": case "exit":
                return false;
            case "help":
                c.out(".tables [PATTERN]  .schema [TABLE]  .indexes [TABLE]  .headers on|off\n.mode list|csv|json|line|column|table|tabs  .separator SEP  .nullvalue TEXT  .quit\n");
                return true;
        }
        throw new TS.ShellError("unknown command: ." + cmd + " (try .help)");
    }

    applet("sqlite3", "[-header] [-csv|-json|-line|-column|-table] [-separator SEP] DBFILE [SQL]...", "run SQL on a database file", function (c) {
        var st = {mode: "list", headers: false, separator: "|", nullValue: ""}, k = 0, args = c.args, bail = false;
        while (k < args.length && args[k].charAt(0) === "-" && args[k].length > 1) {
            var a = args[k++].replace(/^--/, "-");
            if (a === "-header" || a === "-headers") st.headers = true;
            else if (a === "-noheader") st.headers = false;
            else if (a === "-bail") bail = true;
            else if (a === "-separator" || a === "-nullvalue" || a === "-cmd") {
                if (k >= args.length) fail("missing argument to " + a, 1);
                if (a === "-separator") st.separator = TS.interpretEscapes(args[k++]).text;
                else if (a === "-nullvalue") st.nullValue = args[k++];
                else fail("-cmd is not supported", 1);
            } else if (MODES[a.substring(1)]) st.mode = a.substring(1);
            else if (a === "-box" || a === "-markdown") st.mode = "table";
            else if (a === "-version") { c.out("sqlite3 (ArozOS AGI sqlite library)\n"); return 0; }
            else fail("unknown option: " + a, 1);
        }
        if (k >= args.length) fail("usage: sqlite3 [OPTIONS] DBFILE [SQL]...", 1);
        var dbArg = args[k++], path = c.resolve(dbArg);
        if (c.isDir(path)) fail(dbArg + ": Is a directory", 1);
        if (!c.isDir(P.parent(path))) fail(dbArg + ": No such directory", 1);
        var text = null, prompt = false;
        if (k < args.length) text = args.slice(k).join(";\n");
        else if (c.stdin && c.stdin.isTerminal) prompt = true;
        else if (!c.stdin || c.stdin.unattached) fail("an interactive prompt needs the terminal; give SQL as an argument, or pipe it in: sqlite3 " + dbArg + " < script.sql", 1);
        else text = c.stdin.readAll();
        var db = U.lib("sqlite").open(path), status = 0;

        // Runs statements and dot-commands; false once .quit was given.
        function runItems(items) {
            for (var i = 0; i < items.length; i++) {
                c.checkInterrupt();
                var item = items[i];
                try {
                    if (item.dot !== undefined) {
                        if (!dotCommand(c, db, st, item.dot)) return false;
                        continue;
                    }
                    if (returnsRows(item.sql)) {
                        var rows = db.query(item.sql) || [];
                        printRows(c, st, columnsOf(db, item.sql, rows), rows);
                    } else {
                        db.exec(item.sql);
                    }
                } catch (e) {
                    if (e && e.interrupted) throw e;
                    c.err("Error: " + U.errText(e).replace(/^SQLiteError:\s*/, "") + "\n");
                    status = 1;
                    if (bail && !prompt) return false;
                }
            }
            return true;
        }

        try {
            if (!prompt) {
                runItems(splitSql(text));
            } else {
                c.out("SQLite prompt on " + dbArg + ". Enter \".help\" for usage hints, Ctrl+D or \".quit\" to leave.\n");
                var buf = "";
                while (true) {
                    var line = c.stdin.readLine({prompt: buf === "" ? "sqlite> " : "   ...> ", history: "sqlite3"});
                    if (line === null) break;
                    if (buf === "" && /^\s*\./.test(line)) {
                        if (!runItems([{dot: line.replace(/^\s+|\s+$/g, "")}])) break;
                        continue;
                    }
                    buf += (buf === "" ? "" : "\n") + line;
                    if (/^\s*$/.test(buf)) { buf = ""; continue; }
                    if (!sqlComplete(buf)) continue;
                    var more = runItems(splitSql(buf));
                    buf = "";
                    if (!more) break;
                }
                // the prompt's mistakes are not the session's exit status
                status = 0;
            }
        } finally {
            try { db.close(); } catch (ignored) { /* already closed */ }
        }
        return status;
    });

})(TermShell);
