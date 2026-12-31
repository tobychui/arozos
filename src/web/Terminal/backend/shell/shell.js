/*
    Terminal shell engine

    A small POSIX-style shell (in the spirit of BusyBox ash) for the Terminal
    WebApp's shell mode.  It runs inside the session's Otto VM, so it is plain
    ECMAScript 5 and every file operation goes through filelib with the
    invoking user's permissions.  Nothing here reaches the host system.

    Included by session.agi (and by the Go tests in mod/agi) as:
        includes("shell/shell.js");
        includes("shell/applets.js");

    Language
        lists        a; b   a && b   a || b   ! a   newlines   # comments
        pipelines    a | b | c     (stages run one after another, buffered;
                                    every stage but the last runs in a subshell)
        redirection  < > >> 2> 2>> &> &>> >&2 2>&1 <<EOF <<-EOF <<<word
                     /dev/null, /dev/stdout, /dev/stderr
        words        'single' "double" \escape  $VAR ${VAR} ${#VAR}
                     ${VAR:-x} ${VAR-x} ${VAR:=x} ${VAR:+x} ${VAR:?msg}
                     ${VAR#pat} ${VAR##pat} ${VAR%pat} ${VAR%%pat}
                     $? $# $@ $* $0..$9  $(cmd) `cmd`  $((arith))  ~
                     globs * ? [abc] [!abc] against the virtual file system
        compound     if/elif/else/fi  while/until/do/done  for x in ..; do
                     case .. in pat|pat) ..;; esac  { ..; }  ( .. )
                     name() { ..; }   function name { ..; }

    Applets register themselves with TermShell.applet(); builtins (which need
    the shell's own state) live in this file.

    Entry points
        var sh = TermShell.create({fs: filelib, user: USERNAME, home: "user:/",
                                   hooks: {interrupted, clear, sleep, flush}});
        sh.run(line, {out: fn, err: fn, tty: bool})
            -> {status} | {incomplete: true} | {exit: true, status}
        sh.complete(line) -> {candidates, partial}
*/

var TermShell = (function () {

    // ── Signals ─────────────────────────────────────────────────────────────

    function Incomplete(what) {
        this.incomplete = true;
        this.message = "unexpected end of input" + (what ? " (expecting " + what + ")" : "");
    }
    function ShellSyntaxError(msg) { this.shellSyntax = true; this.message = msg; }
    function ShellError(msg, status) { this.shellError = true; this.message = msg; this.status = status || 1; }
    function Ctl(kind, n) { this.ctl = kind; this.n = n; }
    function Interrupted() { this.interrupted = true; this.message = "interrupted"; }

    function errMsg(e) {
        if (e === undefined || e === null) return "unknown error";
        if (typeof e === "object" && e.message !== undefined) return String(e.message);
        return String(e);
    }
    function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
    function copyMap(m) { var r = {}; for (var k in m) { if (has(m, k)) r[k] = m[k]; } return r; }
    function sortedKeys(m) { var r = []; for (var k in m) { if (has(m, k)) r.push(k); } r.sort(); return r; }

    function isNameStart(ch) { return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_"; }
    function isNameChar(ch) { return isNameStart(ch) || (ch >= "0" && ch <= "9"); }
    function isDigit(ch) { return ch >= "0" && ch <= "9"; }
    function isValidName(s) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s); }

    var META = {" ": 1, "\t": 1, "\r": 1, "\n": 1, "|": 1, "&": 1, ";": 1, "(": 1, ")": 1, "<": 1, ">": 1};
    var OPS = ["&&", "||", ";;", ";", "&", "|", "(", ")"];
    var REDIR_OPS = ["<<<", "<<-", "<<", "<&", ">>", ">&", ">|", "<", ">"];
    var STOP_WORDS = {"then": 1, "elif": 1, "else": 1, "fi": 1, "do": 1, "done": 1, "esac": 1, "}": 1};

    // ── Lexer ───────────────────────────────────────────────────────────────
    //
    //  Tokens:  {t:"w", parts, raw, plain}   a word
    //           {t:"op", v}                  ; & | && || ;; ( )
    //           {t:"io", v, fd, heredoc?}    a redirection operator
    //           {t:"nl"} {t:"eof"}
    //  Word parts:
    //           {k:"s", v, q}                literal text (q: quoted)
    //           {k:"tilde"}                  leading ~
    //           {k:"p", name, op?, arg?, len?, q}   parameter expansion
    //           {k:"c", src, q}              command substitution
    //           {k:"a", src, q}              arithmetic expansion

    function Lexer(text) {
        this.c = String(text).split("");
        this.n = this.c.length;
        this.i = 0;
        this.tokens = [];
        this.pendingHeredocs = [];
    }

    Lexer.prototype.slice = function (a, b) { return this.c.slice(a, b).join(""); };

    Lexer.prototype.at = function (s, pos) {
        for (var k = 0; k < s.length; k++) {
            if (this.c[pos + k] !== s.charAt(k)) return false;
        }
        return true;
    };

    Lexer.prototype.tokenize = function () {
        var c = this.c;
        while (this.i < this.n) {
            var ch = c[this.i];
            if (ch === " " || ch === "\t" || ch === "\r") { this.i++; continue; }
            if (ch === "\\" && c[this.i + 1] === "\n") { this.i += 2; continue; }
            if (ch === "\n") {
                this.tokens.push({t: "nl"});
                this.i++;
                this.readHeredocBodies();
                continue;
            }
            if (ch === "#") {
                while (this.i < this.n && c[this.i] !== "\n") this.i++;
                continue;
            }
            if (this.readOperator()) continue;
            this.tokens.push(this.readWordToken());
        }
        if (this.pendingHeredocs.length > 0) throw new Incomplete("here-document");
        this.tokens.push({t: "eof"});
        return this.tokens;
    };

    Lexer.prototype.readOperator = function () {
        var c = this.c, i = this.i, j, k;
        if (isDigit(c[i])) {
            j = i;
            while (j < this.n && isDigit(c[j])) j++;
            if (c[j] === "<" || c[j] === ">") {
                for (k = 0; k < REDIR_OPS.length; k++) {
                    if (this.at(REDIR_OPS[k], j)) {
                        this.i = j + REDIR_OPS[k].length;
                        this.pushRedir(REDIR_OPS[k], parseInt(this.slice(i, j), 10));
                        return true;
                    }
                }
            }
            return false;
        }
        if (this.at("&>>", i) || this.at("&>", i)) {
            var op = this.at("&>>", i) ? "&>>" : "&>";
            this.i += op.length;
            this.pushRedir(op, null);
            return true;
        }
        for (k = 0; k < REDIR_OPS.length; k++) {
            if (this.at(REDIR_OPS[k], i)) {
                this.i += REDIR_OPS[k].length;
                this.pushRedir(REDIR_OPS[k], null);
                return true;
            }
        }
        for (k = 0; k < OPS.length; k++) {
            if (this.at(OPS[k], i)) {
                this.i += OPS[k].length;
                this.tokens.push({t: "op", v: OPS[k]});
                return true;
            }
        }
        return false;
    };

    Lexer.prototype.pushRedir = function (op, fd) {
        var tok = {t: "io", v: op, fd: fd};
        if (op === "<<" || op === "<<-") {
            while (this.c[this.i] === " " || this.c[this.i] === "\t") this.i++;
            if (this.i >= this.n || META[this.c[this.i]]) {
                throw new ShellSyntaxError("syntax error: missing here-document delimiter");
            }
            var start = this.i;
            var w = this.readWordToken();
            var delim = [], quoted = false;
            for (var k = 0; k < w.parts.length; k++) {
                var p = w.parts[k];
                if (p.k === "s") { delim.push(p.v); if (p.q) quoted = true; }
            }
            if (this.slice(start, this.i).search(/["'\\]/) >= 0) quoted = true;
            tok.heredoc = {delim: delim.join(""), quoted: quoted, strip: op === "<<-", parts: null};
            this.pendingHeredocs.push(tok.heredoc);
        }
        this.tokens.push(tok);
    };

    Lexer.prototype.readHeredocBodies = function () {
        while (this.pendingHeredocs.length > 0) {
            var h = this.pendingHeredocs.shift();
            var body = [], found = false;
            while (this.i < this.n) {
                var e = this.i;
                while (e < this.n && this.c[e] !== "\n") e++;
                var line = this.slice(this.i, e);
                if (h.strip) line = line.replace(/^\t+/, "");
                this.i = e < this.n ? e + 1 : e;
                if (line === h.delim) { found = true; break; }
                body.push(line + "\n");
            }
            if (!found) throw new Incomplete("here-document end '" + h.delim + "'");
            var text = body.join("");
            h.parts = h.quoted ? [{k: "s", v: text, q: true}] : new Lexer(text).readDQ(null);
        }
    };

    Lexer.prototype.readWordToken = function () {
        var start = this.i;
        var parts = this.readWord(false);
        var plain = parts.length === 1 && parts[0].k === "s" && !parts[0].q;
        return {t: "w", parts: parts, raw: this.slice(start, this.i), plain: plain};
    };

    // Read an unquoted word.  With toEnd the whole remaining text is one word
    // (used for the argument of ${VAR:-...}).
    Lexer.prototype.readWord = function (toEnd) {
        var c = this.c, parts = [], lit = [];
        function flush() {
            if (lit.length) { parts.push({k: "s", v: lit.join(""), q: false}); lit = []; }
        }
        if (!toEnd && c[this.i] === "~" &&
                (this.i + 1 >= this.n || c[this.i + 1] === "/" || META[c[this.i + 1]])) {
            parts.push({k: "tilde"});
            this.i++;
        }
        while (this.i < this.n) {
            var ch = c[this.i];
            if (!toEnd && META[ch]) break;
            if (ch === "\\") {
                if (this.i + 1 >= this.n) {
                    if (toEnd) { lit.push("\\"); this.i++; continue; }
                    throw new Incomplete("line continuation");
                }
                if (c[this.i + 1] === "\n") { this.i += 2; continue; }
                flush();
                parts.push({k: "s", v: c[this.i + 1], q: true});
                this.i += 2;
                continue;
            }
            if (ch === "'") {
                var e = this.i + 1;
                while (e < this.n && c[e] !== "'") e++;
                if (e >= this.n) throw new Incomplete("closing '");
                flush();
                parts.push({k: "s", v: this.slice(this.i + 1, e), q: true});
                this.i = e + 1;
                continue;
            }
            if (ch === '"') {
                flush();
                this.i++;
                var dq = this.readDQ('"');
                for (var k = 0; k < dq.length; k++) parts.push(dq[k]);
                continue;
            }
            if (ch === "$") {
                var p = this.readDollar(false);
                if (p) { flush(); parts.push(p); continue; }
                lit.push("$");
                this.i++;
                continue;
            }
            if (ch === "`") {
                flush();
                parts.push(this.readBacktick(false));
                continue;
            }
            lit.push(ch);
            this.i++;
        }
        flush();
        return parts;
    };

    // Read double-quoted text up to term (or to the end when term is null,
    // as for here-document bodies).  Every part is quoted; the first one is
    // an empty marker so that "" still makes a word.
    Lexer.prototype.readDQ = function (term) {
        var c = this.c, parts = [{k: "s", v: "", q: true, mk: true}], lit = [];
        function flush() {
            if (lit.length) { parts.push({k: "s", v: lit.join(""), q: true}); lit = []; }
        }
        while (true) {
            if (this.i >= this.n) {
                if (term === null) break;
                throw new Incomplete("closing " + term);
            }
            var ch = c[this.i];
            if (term !== null && ch === term) { this.i++; break; }
            if (ch === "\\" && this.i + 1 < this.n) {
                var nx = c[this.i + 1];
                if (nx === "\n") { this.i += 2; continue; }
                if (nx === "$" || nx === "`" || nx === "\\" || (term !== null && nx === term)) {
                    lit.push(nx);
                    this.i += 2;
                    continue;
                }
                lit.push("\\");
                this.i++;
                continue;
            }
            if (ch === "$") {
                var p = this.readDollar(true);
                if (p) { flush(); parts.push(p); continue; }
            }
            if (ch === "`") {
                flush();
                parts.push(this.readBacktick(true));
                continue;
            }
            lit.push(ch);
            this.i++;
        }
        flush();
        return parts;
    };

    Lexer.prototype.readDollar = function (q) {
        var c = this.c, i = this.i, nx = c[i + 1], e;
        if (nx === "(" && c[i + 2] === "(") {
            e = this.findArithEnd(i + 3);
            if (e >= 0) {
                this.i = e + 2;
                return {k: "a", src: this.slice(i + 3, e), q: q};
            }
        }
        if (nx === "(") {
            e = this.findClose(i + 2, "(", ")", "command substitution");
            this.i = e + 1;
            return {k: "c", src: this.slice(i + 2, e), q: q};
        }
        if (nx === "{") {
            e = this.findClose(i + 2, "{", "}", "}");
            this.i = e + 1;
            return parseParamExpr(this.slice(i + 2, e), q);
        }
        if (nx !== undefined && isNameStart(nx)) {
            e = i + 1;
            while (e < this.n && isNameChar(c[e])) e++;
            this.i = e;
            return {k: "p", name: this.slice(i + 1, e), q: q};
        }
        if (nx !== undefined && (isDigit(nx) || "?$#@*!-".indexOf(nx) >= 0)) {
            this.i = i + 2;
            return {k: "p", name: nx, q: q};
        }
        return null;
    };

    // Index of the first ")" of the closing "))", or -1 when the text is not
    // an arithmetic expansion after all (e.g. "$( (a) )").
    Lexer.prototype.findArithEnd = function (from) {
        var depth = 0;
        for (var j = from; j < this.n; j++) {
            var ch = this.c[j];
            if (ch === "(") depth++;
            else if (ch === ")") {
                if (depth === 0) return this.c[j + 1] === ")" ? j : -1;
                depth--;
            }
        }
        throw new Incomplete("))");
    };

    // Index of the bracket that closes one opened just before from, skipping
    // quoted text.
    Lexer.prototype.findClose = function (from, open, close, what) {
        var c = this.c, depth = 1, j = from;
        while (j < this.n) {
            var ch = c[j];
            if (ch === "\\") { j += 2; continue; }
            if (ch === "'") {
                j++;
                while (j < this.n && c[j] !== "'") j++;
                j++;
                continue;
            }
            if (ch === '"') {
                j++;
                while (j < this.n && c[j] !== '"') { if (c[j] === "\\") j++; j++; }
                j++;
                continue;
            }
            if (ch === "`") {
                j++;
                while (j < this.n && c[j] !== "`") { if (c[j] === "\\") j++; j++; }
                j++;
                continue;
            }
            if (ch === open) depth++;
            else if (ch === close) {
                depth--;
                if (depth === 0) return j;
            }
            j++;
        }
        throw new Incomplete(what);
    };

    Lexer.prototype.readBacktick = function (q) {
        var c = this.c, j = this.i + 1, buf = [];
        while (j < this.n && c[j] !== "`") {
            if (c[j] === "\\" && j + 1 < this.n && "`\\$".indexOf(c[j + 1]) >= 0) {
                buf.push(c[j + 1]);
                j += 2;
                continue;
            }
            buf.push(c[j]);
            j++;
        }
        if (j >= this.n) throw new Incomplete("closing `");
        this.i = j + 1;
        return {k: "c", src: buf.join(""), q: q};
    };

    var PARAM_OPS = [":-", ":=", ":+", ":?", "##", "%%", "-", "=", "+", "?", "#", "%"];

    function parseParamExpr(text, q) {
        var bad = new ShellSyntaxError("bad substitution: ${" + text + "}");
        var len = false;
        if (text.length > 1 && text.charAt(0) === "#") { len = true; text = text.substring(1); }
        var m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(text);
        if (!m) throw bad;
        var node = {k: "p", name: m[1], q: q};
        var rest = text.substring(m[1].length);
        if (len) {
            if (rest !== "") throw bad;
            node.len = true;
            return node;
        }
        if (rest === "") return node;
        for (var k = 0; k < PARAM_OPS.length; k++) {
            if (rest.indexOf(PARAM_OPS[k]) === 0) {
                node.op = PARAM_OPS[k];
                node.arg = new Lexer(rest.substring(PARAM_OPS[k].length)).readWord(true);
                return node;
            }
        }
        throw bad;
    }

    // ── Parser ──────────────────────────────────────────────────────────────

    function tokText(t) {
        if (t.t === "w") return t.raw;
        if (t.t === "nl") return "newline";
        if (t.t === "eof") return "end of input";
        return t.v;
    }
    function unexpected(t) {
        return new ShellSyntaxError("syntax error near unexpected token `" + tokText(t) + "'");
    }

    function Parser(tokens, aliases) {
        this.tk = tokens;
        this.p = 0;
        this.aliases = aliases || null;
    }

    Parser.prototype.peek = function () { return this.tk[this.p]; };
    Parser.prototype.next = function () { return this.tk[this.p++]; };
    Parser.prototype.isOp = function (v) { var t = this.peek(); return t.t === "op" && t.v === v; };
    Parser.prototype.isWord = function (w) { var t = this.peek(); return t.t === "w" && t.plain && t.raw === w; };
    Parser.prototype.skipNl = function () { while (this.peek().t === "nl") this.p++; };

    Parser.prototype.expectWord = function (w) {
        var t = this.peek();
        if (t.t === "eof") throw new Incomplete(w);
        if (!(t.t === "w" && t.plain && t.raw === w)) throw unexpected(t);
        this.p++;
    };
    Parser.prototype.expectOp = function (v) {
        var t = this.peek();
        if (t.t === "eof") throw new Incomplete(v);
        if (!(t.t === "op" && t.v === v)) throw unexpected(t);
        this.p++;
    };

    Parser.prototype.parseProgram = function () {
        var list = this.parseList(null);
        var t = this.peek();
        if (t.t !== "eof") throw unexpected(t);
        return list;
    };

    Parser.prototype.atListEnd = function (stops) {
        var t = this.peek();
        if (t.t === "eof") return true;
        if (t.t === "op" && (t.v === ")" || t.v === ";;")) return true;
        if (stops && t.t === "w" && t.plain && stops.indexOf(t.raw) >= 0) return true;
        return false;
    };

    Parser.prototype.parseList = function (stops) {
        var items = [];
        while (true) {
            this.skipNl();
            if (this.atListEnd(stops)) break;
            var t = this.peek();
            if (t.t === "op" && t.v !== "(") throw unexpected(t);
            items.push(this.parseAndOr());
            t = this.peek();
            if (t.t === "op" && (t.v === ";" || t.v === "&")) { this.p++; continue; }
            if (t.t === "nl") continue;
            break;
        }
        return {type: "list", items: items};
    };

    Parser.prototype.parseAndOr = function () {
        var first = this.parsePipeline(), rest = [];
        while (this.isOp("&&") || this.isOp("||")) {
            var op = this.next().v;
            this.skipNl();
            if (this.peek().t === "eof") throw new Incomplete("command after " + op);
            rest.push({op: op, node: this.parsePipeline()});
        }
        return rest.length ? {type: "andor", first: first, rest: rest} : first;
    };

    Parser.prototype.parsePipeline = function () {
        var bang = false;
        if (this.isWord("!")) { this.p++; bang = true; }
        var cmds = [this.parseCommand()];
        while (this.isOp("|")) {
            this.p++;
            this.skipNl();
            if (this.peek().t === "eof") throw new Incomplete("command after |");
            cmds.push(this.parseCommand());
        }
        if (cmds.length === 1 && !bang) return cmds[0];
        return {type: "pipe", cmds: cmds, bang: bang};
    };

    Parser.prototype.expandAlias = function () {
        if (!this.aliases) return;
        var used = {};
        var t = this.peek();
        while (t.t === "w" && t.plain && has(this.aliases, t.raw) && !used[t.raw]) {
            used[t.raw] = true;
            var toks = new Lexer(this.aliases[t.raw]).tokenize();
            toks.pop();
            this.tk.splice.apply(this.tk, [this.p, 1].concat(toks));
            t = this.peek();
        }
    };

    Parser.prototype.parseCommand = function () {
        this.expandAlias();
        var t = this.peek(), body;
        if (t.t === "eof") throw new Incomplete("command");
        if (t.t === "op" && t.v === "(") {
            this.p++;
            body = this.parseList(null);
            this.expectOp(")");
            return this.withRedirs({type: "subshell", body: body});
        }
        if (t.t === "w" && t.plain) {
            switch (t.raw) {
                case "{":
                    this.p++;
                    body = this.parseList(["}"]);
                    this.expectWord("}");
                    return this.withRedirs({type: "group", body: body});
                case "if": return this.withRedirs(this.parseIf());
                case "while": return this.withRedirs(this.parseWhile(false));
                case "until": return this.withRedirs(this.parseWhile(true));
                case "for": return this.withRedirs(this.parseFor());
                case "case": return this.withRedirs(this.parseCase());
                case "function": return this.parseFunctionKeyword();
            }
            if (has(STOP_WORDS, t.raw)) throw unexpected(t);
            var t1 = this.tk[this.p + 1], t2 = this.tk[this.p + 2];
            if (isValidName(t.raw) && t1 && t1.t === "op" && t1.v === "(" &&
                    t2 && t2.t === "op" && t2.v === ")") {
                this.p += 3;
                this.skipNl();
                return {type: "func", name: t.raw, body: this.parseCommand()};
            }
        }
        if (t.t === "op" || t.t === "nl") throw unexpected(t);
        return this.parseSimple();
    };

    Parser.prototype.parseFunctionKeyword = function () {
        this.p++;
        var t = this.peek();
        if (t.t === "eof") throw new Incomplete("function name");
        if (!(t.t === "w" && t.plain && isValidName(t.raw))) throw unexpected(t);
        this.p++;
        if (this.isOp("(")) { this.p++; this.expectOp(")"); }
        this.skipNl();
        return {type: "func", name: t.raw, body: this.parseCommand()};
    };

    function asAssignment(t) {
        var p0 = t.parts[0];
        if (!p0 || p0.k !== "s" || p0.q) return null;
        var m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(p0.v);
        if (!m) return null;
        var rest = p0.v.substring(m[0].length);
        var parts = rest === "" ? [] : [{k: "s", v: rest, q: false}];
        return {name: m[1], value: {parts: parts.concat(t.parts.slice(1))}};
    }

    Parser.prototype.parseSimple = function () {
        var node = {type: "simple", assigns: [], words: [], redirs: []};
        while (true) {
            var t = this.peek();
            if (t.t === "io") { node.redirs.push(this.parseRedir()); continue; }
            if (t.t !== "w") break;
            if (node.words.length === 0) {
                var a = asAssignment(t);
                if (a) { node.assigns.push(a); this.p++; continue; }
            }
            node.words.push(t);
            this.p++;
        }
        if (!node.assigns.length && !node.words.length && !node.redirs.length) throw unexpected(this.peek());
        return node;
    };

    Parser.prototype.parseRedir = function () {
        var t = this.next();
        var r = {op: t.v, fd: t.fd, target: null, heredoc: t.heredoc || null};
        if (!r.heredoc) {
            var w = this.peek();
            if (w.t === "eof" || w.t === "nl") throw new ShellSyntaxError("syntax error near unexpected token `newline'");
            if (w.t !== "w") throw unexpected(w);
            this.p++;
            r.target = w;
        }
        return r;
    };

    Parser.prototype.withRedirs = function (node) {
        node.redirs = [];
        while (this.peek().t === "io") node.redirs.push(this.parseRedir());
        return node;
    };

    Parser.prototype.parseIf = function () {
        this.p++;
        var clauses = [], elseBody = null, cond, body;
        cond = this.parseList(["then"]);
        this.expectWord("then");
        body = this.parseList(["elif", "else", "fi"]);
        clauses.push({cond: cond, body: body});
        while (true) {
            if (this.peek().t === "eof") throw new Incomplete("fi");
            if (this.isWord("elif")) {
                this.p++;
                cond = this.parseList(["then"]);
                this.expectWord("then");
                body = this.parseList(["elif", "else", "fi"]);
                clauses.push({cond: cond, body: body});
                continue;
            }
            if (this.isWord("else")) {
                this.p++;
                elseBody = this.parseList(["fi"]);
            }
            this.expectWord("fi");
            break;
        }
        return {type: "if", clauses: clauses, elseBody: elseBody};
    };

    Parser.prototype.parseWhile = function (until) {
        this.p++;
        var cond = this.parseList(["do"]);
        this.expectWord("do");
        var body = this.parseList(["done"]);
        this.expectWord("done");
        return {type: "while", until: until, cond: cond, body: body};
    };

    Parser.prototype.parseFor = function () {
        this.p++;
        var t = this.peek();
        if (t.t === "eof") throw new Incomplete("for variable");
        if (!(t.t === "w" && t.plain && isValidName(t.raw))) throw unexpected(t);
        var name = t.raw;
        this.p++;
        var words = null;
        this.skipNl();
        if (this.isWord("in")) {
            this.p++;
            words = [];
            while (this.peek().t === "w") words.push(this.next());
            t = this.peek();
            if (t.t === "eof") throw new Incomplete("do");
            if (t.t === "op" && t.v === ";") this.p++;
            else if (t.t !== "nl") throw unexpected(t);
        } else if (this.isOp(";")) {
            this.p++;
        }
        this.skipNl();
        this.expectWord("do");
        var body = this.parseList(["done"]);
        this.expectWord("done");
        return {type: "for", name: name, words: words, body: body};
    };

    Parser.prototype.parseCase = function () {
        this.p++;
        var w = this.peek();
        if (w.t === "eof") throw new Incomplete("case word");
        if (w.t !== "w") throw unexpected(w);
        this.p++;
        this.skipNl();
        this.expectWord("in");
        var items = [];
        while (true) {
            this.skipNl();
            if (this.peek().t === "eof") throw new Incomplete("esac");
            if (this.isWord("esac")) { this.p++; break; }
            if (this.isOp("(")) this.p++;
            var pats = [];
            while (true) {
                var t = this.peek();
                if (t.t === "eof") throw new Incomplete("case pattern");
                if (t.t !== "w") throw unexpected(t);
                pats.push(t);
                this.p++;
                if (this.isOp("|")) { this.p++; continue; }
                break;
            }
            this.expectOp(")");
            var body = this.parseList(["esac"]);
            items.push({patterns: pats, body: body});
            if (this.isOp(";;")) { this.p++; continue; }
            this.skipNl();
            if (this.isWord("esac")) { this.p++; break; }
            if (this.peek().t === "eof") throw new Incomplete("esac");
            throw unexpected(this.peek());
        }
        return {type: "case", word: w, items: items};
    };

    function parse(text, aliases) {
        var tokens = new Lexer(text).tokenize();
        return new Parser(tokens, aliases).parseProgram();
    }

    // ── Globs and paths ─────────────────────────────────────────────────────

    function reEscape(s) {
        return s.replace(/[.*+?^${}()|\[\]\\\/]/g, function (m) { return "\\" + m; });
    }
    function escapeGlob(s) {
        return s.replace(/[*?\[\]\\]/g, function (m) { return "\\" + m; });
    }
    function unescapeGlob(s) {
        return s.replace(/\\(.)/g, function (m, ch) { return ch; });
    }
    function hasGlobChars(s) {
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            if (ch === "\\") { i++; continue; }
            if (ch === "*" || ch === "?" || ch === "[") return true;
        }
        return false;
    }

    // Glob pattern (backslash escapes allowed) to a RegExp.
    function globToRegExp(pat, anchored, flags) {
        var re = [], i = 0, n = pat.length;
        while (i < n) {
            var ch = pat.charAt(i);
            if (ch === "\\" && i + 1 < n) { re.push(reEscape(pat.charAt(i + 1))); i += 2; continue; }
            if (ch === "*") { re.push("[\\s\\S]*"); i++; continue; }
            if (ch === "?") { re.push("[\\s\\S]"); i++; continue; }
            if (ch === "[") {
                var j = i + 1, neg = false;
                if (pat.charAt(j) === "!" || pat.charAt(j) === "^") { neg = true; j++; }
                var start = j;
                if (pat.charAt(j) === "]") j++;
                while (j < n && pat.charAt(j) !== "]") j++;
                if (j >= n) { re.push("\\["); i++; continue; }
                var body = pat.substring(start, j).replace(/[\\\[\]\^]/g, function (m) { return "\\" + m; });
                re.push("[" + (neg ? "^" : "") + body + "]");
                i = j + 1;
                continue;
            }
            re.push(reEscape(ch));
            i++;
        }
        var src = re.join("");
        return new RegExp(anchored ? "^(?:" + src + ")$" : src, flags || "");
    }

    function splitDrive(p) {
        var k = p.indexOf(":/");
        if (k > 0 && p.substring(0, k).indexOf("/") < 0) {
            return {drive: p.substring(0, k + 2), rest: p.substring(k + 2)};
        }
        return null;
    }
    function normalizePath(p) {
        var d = splitDrive(p);
        if (!d) return p;
        var segs = d.rest.split("/"), out = [];
        for (var i = 0; i < segs.length; i++) {
            var s = segs[i];
            if (s === "" || s === ".") continue;
            if (s === "..") { if (out.length) out.pop(); continue; }
            out.push(s);
        }
        return d.drive + out.join("/");
    }
    function driveRoot(p) { var d = splitDrive(p); return d ? d.drive : p; }
    function isDriveRoot(p) { var d = splitDrive(p); return !!d && normalizePath(p) === d.drive; }
    function joinPath(dir, name) { return dir.charAt(dir.length - 1) === "/" ? dir + name : dir + "/" + name; }
    function dirSlash(p) { return p.charAt(p.length - 1) === "/" ? p : p + "/"; }
    function parentPath(p) {
        p = normalizePath(p);
        var d = splitDrive(p);
        if (!d || d.rest === "") return p;
        var k = d.rest.lastIndexOf("/");
        return d.drive + (k < 0 ? "" : d.rest.substring(0, k));
    }
    function baseName(p) {
        p = String(p).replace(/\/+$/, "");
        var d = splitDrive(p + "/");
        if (d && d.rest === "") return p;
        var k = p.lastIndexOf("/");
        return k < 0 ? p : p.substring(k + 1);
    }

    // ── Input reader ────────────────────────────────────────────────────────

    function Reader(text) {
        this.text = text === undefined || text === null ? "" : String(text);
        this.lines = null;
        this.li = 0;
        this.done = false;
    }
    Reader.prototype.split = function () {
        if (this.lines) return;
        this.lines = this.text.split("\n");
        this.trailingNl = this.lines.length > 1 && this.lines[this.lines.length - 1] === "";
        if (this.trailingNl || this.text === "") this.lines.pop();
    };
    Reader.prototype.readLine = function () {
        if (this.done) return null;
        this.split();
        if (this.li >= this.lines.length) { this.done = true; return null; }
        return this.lines[this.li++];
    };
    Reader.prototype.readAll = function () {
        if (this.done) return "";
        this.done = true;
        if (!this.lines) return this.text;
        if (this.li >= this.lines.length) return "";
        var rest = this.lines.slice(this.li).join("\n");
        this.li = this.lines.length;
        return this.trailingNl ? rest + "\n" : rest;
    };

    // Standard input that is the terminal itself: every line is asked for
    // from the user (hooks.readLine) when a command reads it, and Ctrl+D
    // ends it.  opts.prompt is shown in front of the input, opts.secret
    // hides what is typed.
    function TtyReader(sh) {
        this.sh = sh;
        this.done = false;
    }
    TtyReader.prototype.isTerminal = true;
    TtyReader.prototype.readLine = function (opts) {
        if (this.done) return null;
        var line = this.sh.hooks.readLine(opts || {});
        if (line === null || line === undefined) {
            // Ctrl+D, or Ctrl+C which stops the line at its next check
            // (throwing here would be caught by the applet as an error)
            this.done = true;
            return null;
        }
        return String(line);
    };
    TtyReader.prototype.readAll = function () {
        var out = [], line;
        while ((line = this.readLine()) !== null) out.push(line + "\n");
        return out.join("");
    };

    // ── Arithmetic ──────────────────────────────────────────────────────────

    var ARITH_BIN = [
        ["||"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="], ["<", "<=", ">", ">="],
        ["<<", ">>"], ["+", "-"], ["*", "/", "%"]
    ];
    var ARITH_TWO = ["**", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||"];

    function arithEval(expr, sh) {
        var toks = [], i = 0, n = expr.length, j;
        while (i < n) {
            var ch = expr.charAt(i);
            if (ch === " " || ch === "\t" || ch === "\n") { i++; continue; }
            if (isDigit(ch)) {
                j = i;
                while (j < n && /[0-9a-fA-FxX]/.test(expr.charAt(j))) j++;
                var lit = expr.substring(i, j);
                var v = /^0[xX][0-9a-fA-F]+$/.test(lit) ? parseInt(lit, 16) :
                        /^[0-9]+$/.test(lit) ? parseInt(lit, 10) : NaN;
                if (isNaN(v)) throw new ShellError("arithmetic: invalid number: " + lit);
                toks.push({n: v});
                i = j;
                continue;
            }
            if (isNameStart(ch)) {
                j = i;
                while (j < n && isNameChar(expr.charAt(j))) j++;
                toks.push({name: expr.substring(i, j)});
                i = j;
                continue;
            }
            var two = expr.substring(i, i + 2);
            if (ARITH_TWO.indexOf(two) >= 0) { toks.push({o: two}); i += 2; continue; }
            if ("+-*/%()<>!~&|^?:".indexOf(ch) >= 0) { toks.push({o: ch}); i++; continue; }
            throw new ShellError("arithmetic: syntax error: " + expr);
        }
        var p = 0;
        function peekOp(o) { return p < toks.length && toks[p].o === o; }
        function ternary() {
            var c = binary(0);
            if (peekOp("?")) {
                p++;
                var a = ternary();
                if (!peekOp(":")) throw new ShellError("arithmetic: expected ':' in " + expr);
                p++;
                var b = ternary();
                return c !== 0 ? a : b;
            }
            return c;
        }
        function binary(level) {
            if (level >= ARITH_BIN.length) return power();
            var left = binary(level + 1);
            while (p < toks.length && toks[p].o !== undefined && ARITH_BIN[level].indexOf(toks[p].o) >= 0) {
                var op = toks[p++].o;
                var right = binary(level + 1);
                left = applyOp(op, left, right);
            }
            return left;
        }
        function power() {
            var base = unary();
            if (peekOp("**")) { p++; var e = power(); return Math.pow(base, e); }
            return base;
        }
        function unary() {
            if (peekOp("-")) { p++; return -unary(); }
            if (peekOp("+")) { p++; return unary(); }
            if (peekOp("!")) { p++; return unary() === 0 ? 1 : 0; }
            if (peekOp("~")) { p++; return ~unary(); }
            return primary();
        }
        function primary() {
            if (p >= toks.length) throw new ShellError("arithmetic: syntax error: " + expr);
            var t = toks[p++];
            if (t.n !== undefined) return t.n;
            if (t.name !== undefined) {
                var raw = sh.getParam(t.name);
                if (raw === undefined || raw === "") return 0;
                var num = parseInt(raw, 10);
                return isNaN(num) ? 0 : num;
            }
            if (t.o === "(") {
                var v = ternary();
                if (!peekOp(")")) throw new ShellError("arithmetic: missing ')' in " + expr);
                p++;
                return v;
            }
            throw new ShellError("arithmetic: syntax error near '" + t.o + "' in " + expr);
        }
        function applyOp(op, a, b) {
            switch (op) {
                case "||": return (a !== 0 || b !== 0) ? 1 : 0;
                case "&&": return (a !== 0 && b !== 0) ? 1 : 0;
                case "|": return a | b;
                case "^": return a ^ b;
                case "&": return a & b;
                case "==": return a === b ? 1 : 0;
                case "!=": return a !== b ? 1 : 0;
                case "<": return a < b ? 1 : 0;
                case "<=": return a <= b ? 1 : 0;
                case ">": return a > b ? 1 : 0;
                case ">=": return a >= b ? 1 : 0;
                case "<<": return a << b;
                case ">>": return a >> b;
                case "+": return a + b;
                case "-": return a - b;
                case "*": return a * b;
                case "/":
                    if (b === 0) throw new ShellError("arithmetic: division by zero");
                    return a / b < 0 ? Math.ceil(a / b) : Math.floor(a / b);
                case "%":
                    if (b === 0) throw new ShellError("arithmetic: division by zero");
                    return a % b;
            }
            return 0;
        }
        if (toks.length === 0) return 0;
        var result = ternary();
        if (p < toks.length) throw new ShellError("arithmetic: syntax error: " + expr);
        return result;
    }

    // ── Escapes and printf ──────────────────────────────────────────────────

    // Interpret echo -e / printf backslash escapes.  stop is set by \c.
    function interpretEscapes(s) {
        var out = [], i = 0, n = s.length;
        while (i < n) {
            var ch = s.charAt(i);
            if (ch !== "\\" || i + 1 >= n) { out.push(ch); i++; continue; }
            var nx = s.charAt(i + 1);
            i += 2;
            switch (nx) {
                case "n": out.push("\n"); break;
                case "t": out.push("\t"); break;
                case "r": out.push("\r"); break;
                case "a": out.push("\u0007"); break;
                case "b": out.push("\b"); break;
                case "e": case "E": out.push("\u001b"); break;
                case "f": out.push("\f"); break;
                case "v": out.push("\v"); break;
                case "\\": out.push("\\"); break;
                case "c": return {text: out.join(""), stop: true};
                case "0":
                    var oct = /^[0-7]{0,3}/.exec(s.substring(i))[0];
                    out.push(String.fromCharCode(oct === "" ? 0 : parseInt(oct, 8)));
                    i += oct.length;
                    break;
                case "x":
                    var hex = /^[0-9a-fA-F]{0,2}/.exec(s.substring(i))[0];
                    if (hex === "") { out.push("\\x"); break; }
                    out.push(String.fromCharCode(parseInt(hex, 16)));
                    i += hex.length;
                    break;
                case "u": case "U":
                    var uni = (nx === "u" ? /^[0-9a-fA-F]{0,4}/ : /^[0-9a-fA-F]{0,8}/).exec(s.substring(i))[0];
                    if (uni === "") { out.push("\\" + nx); break; }
                    out.push(codePointText(parseInt(uni, 16)));
                    i += uni.length;
                    break;
                default: out.push("\\" + nx);
            }
        }
        return {text: out.join(""), stop: false};
    }

    function codePointText(cp) {
        if (isNaN(cp) || cp > 0x10FFFF) return "\uFFFD";
        if (cp < 0x10000) return String.fromCharCode(cp);
        cp -= 0x10000;
        return String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 1023));
    }

    function padTo(s, width, left, ch) {
        s = String(s);
        while (s.length < width) s = left ? s + " " : (ch || " ") + s;
        return s;
    }

    // One pass of a printf format.  Returns {text, used, stop, bad}.
    function formatOnce(fmt, args, from) {
        var out = [], i = 0, n = fmt.length, ai = from, bad = null;
        function nextArg() { return ai < args.length ? args[ai++] : undefined; }
        while (i < n) {
            var ch = fmt.charAt(i);
            if (ch === "\\") {
                // printf also takes \NNN octal without the leading 0
                var e = /^\\(0[0-7]{0,3}|[1-7][0-7]{0,2}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|.)/.exec(fmt.substring(i));
                if (e && /^\\[1-7]/.test(e[0])) {
                    out.push(String.fromCharCode(parseInt(e[0].substring(1), 8)));
                    i += e[0].length;
                    continue;
                }
                var r = interpretEscapes(e ? e[0] : "\\");
                out.push(r.text);
                if (r.stop) return {text: out.join(""), used: ai - from, stop: true, bad: bad};
                i += e ? e[0].length : 1;
                continue;
            }
            if (ch !== "%") { out.push(ch); i++; continue; }
            var m = /^%([-+ 0#]*)(\*|[0-9]+)?(?:\.(\*|[0-9]+))?([sdiouxXfFeEgGcb%])/.exec(fmt.substring(i));
            if (!m) { out.push("%"); i++; continue; }
            i += m[0].length;
            var flags = m[1], conv = m[4];
            if (conv === "%") { out.push("%"); continue; }
            var width = m[2] === "*" ? parseInt(nextArg() || "0", 10) : (m[2] ? parseInt(m[2], 10) : 0);
            var prec = m[3] === "*" ? parseInt(nextArg() || "0", 10) : (m[3] !== undefined ? parseInt(m[3], 10) : -1);
            var left = flags.indexOf("-") >= 0, zero = flags.indexOf("0") >= 0 && !left;
            var arg = nextArg(), s;
            if (conv === "s" || conv === "b" || conv === "c") {
                s = arg === undefined ? "" : arg;
                if (conv === "b") {
                    var rb = interpretEscapes(s);
                    s = rb.text;
                    if (rb.stop) { out.push(padTo(s, width, left)); return {text: out.join(""), used: ai - from, stop: true, bad: bad}; }
                }
                if (conv === "c") s = s.charAt(0);
                if (prec >= 0 && conv !== "c") s = s.substring(0, prec);
                out.push(padTo(s, width, left));
                continue;
            }
            var num;
            if (arg === undefined || arg === "") num = 0;
            else if (/^'./.test(arg) || /^"./.test(arg)) num = arg.charCodeAt(1);
            else {
                num = conv === "f" || conv === "F" || conv === "e" || conv === "E" || conv === "g" || conv === "G" ?
                    parseFloat(arg) : (/^[-+]?0[xX]/.test(arg) ? parseInt(arg, 16) : parseInt(arg, 10));
                if (isNaN(num)) { bad = arg; num = 0; }
            }
            var neg = num < 0, abs = Math.abs(num);
            switch (conv) {
                case "d": case "i": case "u": s = String(Math.floor(abs)); break;
                case "o": s = Math.floor(abs).toString(8); break;
                case "x": s = Math.floor(abs).toString(16); break;
                case "X": s = Math.floor(abs).toString(16).toUpperCase(); break;
                case "f": case "F": s = abs.toFixed(prec < 0 ? 6 : prec); break;
                case "e": case "E":
                    s = abs.toExponential(prec < 0 ? 6 : prec).replace(/e([+-])(\d)$/, function (m, sg, d) { return "e" + sg + "0" + d; });
                    if (conv === "E") s = s.toUpperCase();
                    break;
                case "g": case "G":
                    s = String(parseFloat(abs.toPrecision(prec < 0 ? 6 : (prec === 0 ? 1 : prec))));
                    if (conv === "G") s = s.toUpperCase();
                    break;
            }
            var sign = neg ? "-" : (flags.indexOf("+") >= 0 ? "+" : (flags.indexOf(" ") >= 0 ? " " : ""));
            if (zero) s = sign + padTo(s, width - sign.length, false, "0");
            else s = padTo(sign + s, width, left);
            out.push(s);
        }
        return {text: out.join(""), used: ai - from, stop: false, bad: bad};
    }

    // ── test / [ ────────────────────────────────────────────────────────────

    var TEST_UNARY = {"-e": 1, "-f": 1, "-d": 1, "-s": 1, "-r": 1, "-w": 1, "-x": 1, "-z": 1, "-n": 1, "-L": 1, "-h": 1};
    var TEST_BINARY = {"=": 1, "==": 1, "!=": 1, "<": 1, ">": 1, "-eq": 1, "-ne": 1, "-lt": 1, "-le": 1,
                       "-gt": 1, "-ge": 1, "-nt": 1, "-ot": 1};

    function testEval(sh, a) {
        var p = 0;
        function toInt(s) {
            if (!/^\s*[-+]?[0-9]+\s*$/.test(s)) throw new ShellError(s + ": integer expression expected", 2);
            return parseInt(s, 10);
        }
        function orExpr() {
            var v = andExpr();
            while (a[p] === "-o") { p++; var r = andExpr(); v = v || r; }
            return v;
        }
        function andExpr() {
            var v = notExpr();
            while (a[p] === "-a") { p++; var r = notExpr(); v = v && r; }
            return v;
        }
        function notExpr() {
            if (a[p] === "!" && p + 1 < a.length) { p++; return !notExpr(); }
            return primary();
        }
        function primary() {
            if (p >= a.length) throw new ShellError("argument expected", 2);
            if (a[p] === "(" && p + 2 < a.length) {
                p++;
                var v = orExpr();
                if (a[p] !== ")") throw new ShellError("missing ')'", 2);
                p++;
                return v;
            }
            if (p + 2 < a.length && has(TEST_BINARY, a[p + 1])) {
                var l = a[p], op = a[p + 1], r = a[p + 2];
                p += 3;
                return binaryTest(l, op, r);
            }
            if (has(TEST_UNARY, a[p]) && p + 1 < a.length) {
                var uop = a[p], arg = a[p + 1];
                p += 2;
                return unaryTest(uop, arg);
            }
            return a[p++] !== "";
        }
        function unaryTest(op, arg) {
            if (op === "-z") return arg === "";
            if (op === "-n") return arg !== "";
            if (op === "-L" || op === "-h") return false;
            var path = sh.resolve(arg);
            var isDir = sh.isDir(path);
            var exists = isDir || sh.fileExists(path);
            switch (op) {
                case "-e": case "-r": case "-x": return exists;
                case "-f": return exists && !isDir;
                case "-d": return isDir;
                case "-s":
                    if (!exists) return false;
                    if (isDir) return true;
                    try { return sh.fs.filesize(path) > 0; } catch (e) { return false; }
                case "-w":
                    if (!exists) return false;
                    try { return typeof pathCanWrite === "function" ? !!pathCanWrite(path) : true; } catch (e2) { return false; }
            }
            return false;
        }
        function binaryTest(l, op, r) {
            switch (op) {
                case "=": case "==": return l === r;
                case "!=": return l !== r;
                case "<": return l < r;
                case ">": return l > r;
                case "-eq": return toInt(l) === toInt(r);
                case "-ne": return toInt(l) !== toInt(r);
                case "-lt": return toInt(l) < toInt(r);
                case "-le": return toInt(l) <= toInt(r);
                case "-gt": return toInt(l) > toInt(r);
                case "-ge": return toInt(l) >= toInt(r);
                case "-nt": case "-ot":
                    var ml = sh.mtime(sh.resolve(l)), mr = sh.mtime(sh.resolve(r));
                    if (ml === null || mr === null) return false;
                    return op === "-nt" ? ml > mr : ml < mr;
            }
            return false;
        }
        if (a.length === 0) return false;
        var result = orExpr();
        if (p < a.length) throw new ShellError(a[p] + ": unexpected operator", 2);
        return result;
    }

    // ── Shell ───────────────────────────────────────────────────────────────

    var BUILTINS = {};
    var APPLETS = {};

    function Shell(opts) {
        opts = opts || {};
        this.fs = opts.fs;
        this.user = opts.user || "user";
        this.home = normalizePath(opts.home || "user:/");
        this.hooks = opts.hooks || {};
        this.cwd = this.home;
        this.vars = {
            HOME: this.home, USER: this.user, LOGNAME: this.user,
            HOSTNAME: "arozos", SHELL: "sh", PWD: this.home, IFS: " \t\n"
        };
        this.exported = {HOME: 1, USER: 1, LOGNAME: 1, HOSTNAME: 1, SHELL: 1, PWD: 1, OLDPWD: 1};
        this.aliases = {ll: "ls -l", la: "ls -a", dir: "ls -l"};
        this.funcs = {};
        this.positional = [];
        this.arg0 = "sh";
        this.status = 0;
        this.lastSubst = 0;
        this.history = [];
        this.pending = "";
        this.localStack = [];
        this.depth = 0;
        this.loopDepth = 0;
        this.sourcing = 0;
    }

    Shell.prototype.fork = function () {
        var s = new Shell({fs: this.fs, user: this.user, home: this.home, hooks: this.hooks});
        s.cwd = this.cwd;
        s.vars = copyMap(this.vars);
        s.exported = copyMap(this.exported);
        s.aliases = copyMap(this.aliases);
        s.funcs = copyMap(this.funcs);
        s.positional = this.positional.slice();
        s.arg0 = this.arg0;
        s.status = this.status;
        s.depth = this.depth;
        s.history = this.history;
        s.drives = this.drives;
        return s;
    };

    /*
        What the terminal on the other end can do, from hooks.terminal():
        {cols, rows, color, input, apps} or null for none (a plain output
        view, a pipe, the tests).  color: it understands ANSI colours;
        input: hooks.readLine can ask the user for a line; apps: hooks.runApp
        can start a full-screen program (nano, less) in it.
    */
    Shell.prototype.terminal = function () {
        var t = this.hooks.terminal ? this.hooks.terminal() : null;
        return t || null;
    };

    Shell.prototype.checkInterrupt = function () {
        if (this.hooks.interrupted && this.hooks.interrupted()) throw new Interrupted();
    };

    Shell.prototype.sleep = function (ms) {
        var end = Date.now() + ms;
        while (true) {
            this.checkInterrupt();
            var left = end - Date.now();
            if (left <= 0) return;
            var chunk = left > 100 ? 100 : left;
            if (this.hooks.sleep) this.hooks.sleep(chunk);
            else if (typeof delay === "function") delay(chunk);
            else throw new ShellError("sleeping is not available here");
        }
    };

    // ── Variables and paths

    Shell.prototype.getParam = function (name) {
        if (name === "?") return String(this.status);
        if (name === "$") return "1";
        if (name === "#") return String(this.positional.length);
        if (name === "0") return this.arg0;
        if (name === "!" || name === "-") return "";
        if (name === "@" || name === "*") return this.positional.join(" ");
        if (/^[0-9]+$/.test(name)) {
            var k = parseInt(name, 10);
            return k <= this.positional.length ? this.positional[k - 1] : undefined;
        }
        return has(this.vars, name) ? this.vars[name] : undefined;
    };

    Shell.prototype.setVar = function (name, value) {
        if (!isValidName(name)) throw new ShellError("`" + name + "': not a valid identifier");
        this.vars[name] = String(value);
    };

    Shell.prototype.homeDir = function () {
        var h = this.vars.HOME;
        return h === undefined || h === "" ? this.home : h;
    };

    Shell.prototype.resolve = function (input) {
        if (input === undefined || input === null || input === "" || input === ".") return this.cwd;
        input = String(input);
        if (input === "~") return normalizePath(this.homeDir());
        if (input.indexOf("~/") === 0) input = joinPath(this.homeDir(), input.substring(2));
        if (splitDrive(input)) return normalizePath(input);
        if (input.charAt(0) === "/") return normalizePath(driveRoot(this.cwd) + input.substring(1));
        return normalizePath(joinPath(this.cwd, input));
    };

    // Is the drive of a path one the user has?  Asking the server about an
    // unknown drive (a URL typed as a word, say) logs a permission error
    // there, so paths are checked against the user's drives first.  Backup
    // drives are not listed, so they are out of reach here.
    Shell.prototype.driveKnown = function (p) {
        var d = splitDrive(String(p));
        if (!d) return true;
        if (!this.drives) {
            var known = {}, listed = false;
            try {
                var roots = this.fs.glob("/");
                for (var i = 0; roots && i < roots.length; i++) known[String(roots[i])] = true;
                listed = true;
            } catch (e) { listed = false; }
            this.drives = listed ? known : null;
            if (!listed) return true;
        }
        return has(this.drives, d.drive);
    };
    Shell.prototype.isDir = function (p) {
        if (!this.driveKnown(p)) return false;
        try { return !!this.fs.isDir(p); } catch (e) { return false; }
    };
    Shell.prototype.fileExists = function (p) {
        if (!this.driveKnown(p)) return false;
        try { return !!this.fs.fileExists(p); } catch (e) { return false; }
    };
    Shell.prototype.exists = function (p) { return this.isDir(p) || this.fileExists(p); };
    Shell.prototype.mtime = function (p) {
        try { return this.fs.mtime(p, true); } catch (e) { return null; }
    };

    Shell.prototype.displayCwd = function () {
        var home = normalizePath(this.homeDir());
        if (this.cwd === home) return "~";
        if (this.cwd.indexOf(dirSlash(home)) === 0) return "~/" + this.cwd.substring(dirSlash(home).length);
        return this.cwd;
    };

    // ── Running input

    Shell.prototype.run = function (src, io) {
        var text = this.pending !== "" ? this.pending + "\n" + src : String(src);
        var ast;
        try {
            ast = parse(text, this.aliases);
        } catch (e) {
            if (e && e.incomplete) { this.pending = text; return {incomplete: true}; }
            this.pending = "";
            if (e && e.shellSyntax) {
                io.err("sh: " + e.message + "\n");
                this.status = 2;
                return {status: 2};
            }
            throw e;
        }
        this.pending = "";
        if (/\S/.test(text)) {
            this.history.push(text);
            if (this.history.length > 1000) this.history.shift();
        }
        var tty = io.tty !== false, term = tty ? this.terminal() : null;
        var stdin = term && term.input && this.hooks.readLine ? new TtyReader(this) : new Reader("");
        // the keyboard of a view that cannot be asked for input: reads as empty
        if (!stdin.isTerminal) stdin.unattached = true;
        var rio = {stdin: stdin, out: io.out, err: io.err, tty: tty};
        try {
            this.status = this.execNode(ast, rio);
        } catch (e2) {
            if (e2 instanceof Ctl) {
                if (e2.ctl === "exit") { this.status = e2.n; return {exit: true, status: e2.n}; }
            } else if (e2 instanceof Interrupted) {
                this.status = 130;
                return {status: 130, interrupted: true};
            } else if (e2 && e2.shellError) {
                io.err("sh: " + e2.message + "\n");
                this.status = e2.status;
            } else {
                io.err("sh: " + errMsg(e2) + "\n");
                this.status = 1;
            }
        }
        return {status: this.status};
    };

    Shell.prototype.cancelPending = function () {
        var had = this.pending !== "";
        this.pending = "";
        return had;
    };

    // Run a script's text.  inCurrent: source it into this shell, otherwise
    // run it in a subshell (sh script.sh).
    Shell.prototype.runScript = function (text, args, arg0, io, inCurrent) {
        text = String(text).replace(/\r\n/g, "\n");
        var ast;
        try {
            ast = parse(text, null);
        } catch (e) {
            if (e && (e.incomplete || e.shellSyntax)) {
                io.err(arg0 + ": " + (e.incomplete ? "syntax error: " + e.message : e.message) + "\n");
                return 2;
            }
            throw e;
        }
        var target = inCurrent ? this : this.fork();
        var savedPos = target.positional;
        if (args) target.positional = args;
        if (!inCurrent) target.arg0 = arg0;
        target.sourcing++;
        try {
            return target.execNode(ast, io);
        } catch (e2) {
            if (e2 instanceof Ctl) {
                if (e2.ctl === "return") return e2.n;
                if (!inCurrent) return e2.ctl === "exit" ? e2.n : 0;
            }
            throw e2;
        } finally {
            target.sourcing--;
            if (inCurrent && args) target.positional = savedPos;
        }
    };

    Shell.prototype.readScript = function (name) {
        var path = this.resolve(name);
        if (this.isDir(path)) throw new ShellError(name + ": Is a directory", 126);
        if (!this.fileExists(path)) throw new ShellError(name + ": No such file or directory", 127);
        return this.fs.readFile(path);
    };

    Shell.prototype.loadRc = function (io) {
        var path = joinPath(this.homeDir(), ".ashrc");
        if (!this.fileExists(path)) return;
        try {
            this.runScript(this.fs.readFile(path), null, "~/.ashrc", io, true);
        } catch (e) {
            if (e instanceof Interrupted) return;
            if (!(e instanceof Ctl)) io.err("~/.ashrc: " + errMsg(e) + "\n");
        }
    };

    Shell.prototype.runSubshell = function (fn) {
        var sub = this.fork();
        try {
            return fn(sub);
        } catch (e) {
            if (e instanceof Ctl) return e.ctl === "exit" || e.ctl === "return" ? e.n : 0;
            throw e;
        }
    };

    // ── Execution

    Shell.prototype.execNode = function (node, io) {
        var self = this;
        switch (node.type) {
            case "list": return this.execList(node, io);
            case "andor": return this.execAndOr(node, io);
            case "pipe": return this.execPipe(node, io);
            case "simple": return this.execSimple(node, io);
            case "func":
                this.funcs[node.name] = node.body;
                return 0;
        }
        return this.withRedirections(node.redirs, io, function (io2) { return self.execCompound(node, io2); });
    };

    Shell.prototype.execList = function (node, io) {
        var st = 0;
        for (var i = 0; i < node.items.length; i++) {
            st = this.execNode(node.items[i], io);
            this.status = st;
        }
        return st;
    };

    Shell.prototype.execAndOr = function (node, io) {
        var st = this.execNode(node.first, io);
        this.status = st;
        for (var i = 0; i < node.rest.length; i++) {
            var r = node.rest[i];
            if ((r.op === "&&" && st === 0) || (r.op === "||" && st !== 0)) {
                st = this.execNode(r.node, io);
                this.status = st;
            }
        }
        return st;
    };

    Shell.prototype.execPipe = function (node, io) {
        var input = io.stdin, st = 0;
        for (var k = 0; k < node.cmds.length; k++) {
            var cmd = node.cmds[k];
            if (k === node.cmds.length - 1) {
                st = this.execNode(cmd, {stdin: input, out: io.out, err: io.err, tty: io.tty});
            } else {
                var buf = [];
                var sio = {stdin: input, out: function (s) { buf.push(s); }, err: io.err, tty: false};
                this.runSubshell(function (sub) { return sub.execNode(cmd, sio); });
                input = new Reader(buf.join(""));
            }
        }
        if (node.bang) st = st === 0 ? 1 : 0;
        return st;
    };

    function loopCtl(e) {
        if (!(e instanceof Ctl) || (e.ctl !== "break" && e.ctl !== "continue")) return null;
        if (e.n > 1) throw new Ctl(e.ctl, e.n - 1);
        return e.ctl;
    }

    Shell.prototype.execCompound = function (node, io) {
        var st = 0, i, lc;
        switch (node.type) {
            case "group":
                return this.execList(node.body, io);
            case "subshell":
                return this.runSubshell(function (sub) { return sub.execList(node.body, io); });
            case "if":
                for (i = 0; i < node.clauses.length; i++) {
                    if (this.execList(node.clauses[i].cond, io) === 0) return this.execList(node.clauses[i].body, io);
                }
                return node.elseBody ? this.execList(node.elseBody, io) : 0;
            case "while":
                this.loopDepth++;
                try {
                    while (true) {
                        this.checkInterrupt();
                        var c = this.execList(node.cond, io);
                        if (node.until ? c === 0 : c !== 0) break;
                        try {
                            st = this.execList(node.body, io);
                        } catch (e) {
                            lc = loopCtl(e);
                            if (lc === "break") break;
                            if (lc === "continue") continue;
                            throw e;
                        }
                    }
                } finally {
                    this.loopDepth--;
                }
                return st;
            case "for":
                var items = node.words ? this.expandWords(node.words, io) : this.positional.slice();
                this.loopDepth++;
                try {
                    for (i = 0; i < items.length; i++) {
                        this.checkInterrupt();
                        this.setVar(node.name, items[i]);
                        try {
                            st = this.execList(node.body, io);
                        } catch (e2) {
                            lc = loopCtl(e2);
                            if (lc === "break") break;
                            if (lc === "continue") continue;
                            throw e2;
                        }
                    }
                } finally {
                    this.loopDepth--;
                }
                return st;
            case "case":
                var subject = this.expandWord(node.word, io, "single");
                for (i = 0; i < node.items.length; i++) {
                    var it = node.items[i];
                    for (var j = 0; j < it.patterns.length; j++) {
                        var re = globToRegExp(this.expandWord(it.patterns[j], io, "pattern"), true);
                        if (re.test(subject)) return this.execList(it.body, io);
                    }
                }
                return 0;
        }
        throw new ShellError("unknown node " + node.type);
    };

    Shell.prototype.execSimple = function (node, io) {
        var self = this, i;
        this.checkInterrupt();
        this.lastSubst = 0;
        var argv = this.expandWords(node.words, io);
        var assigns = [];
        for (i = 0; i < node.assigns.length; i++) {
            assigns.push({name: node.assigns[i].name, value: this.expandWord(node.assigns[i].value, io, "single")});
        }
        if (argv.length === 0) {
            for (i = 0; i < assigns.length; i++) this.setVar(assigns[i].name, assigns[i].value);
            var substStatus = this.lastSubst;
            return this.withRedirections(node.redirs, io, function () { return substStatus; });
        }
        var saved = [];
        for (i = 0; i < assigns.length; i++) {
            var nm = assigns[i].name;
            saved.push({name: nm, had: has(this.vars, nm), value: this.vars[nm]});
            this.setVar(nm, assigns[i].value);
        }
        try {
            return this.withRedirections(node.redirs, io, function (io2) { return self.invoke(argv, io2); });
        } finally {
            for (i = saved.length - 1; i >= 0; i--) {
                if (saved[i].had) this.vars[saved[i].name] = saved[i].value;
                else delete this.vars[saved[i].name];
            }
        }
    };

    Shell.prototype.invoke = function (argv, io) {
        var self = this, name = argv[0], args = argv.slice(1);
        if (has(this.funcs, name)) return this.callFunction(name, args, io);
        if (has(BUILTINS, name)) {
            return this.guard(name, io, function () { return BUILTINS[name].fn(self, args, io); });
        }
        if (has(APPLETS, name)) {
            return this.guard(name, io, function () { return APPLETS[name].fn(self.appletContext(name, args, io)); });
        }
        // a path (./build.ash) runs that script in a subshell, like sh FILE:
        // files on the virtual file system have no execute bit to check
        if (name.indexOf("/") >= 0) {
            return this.guard("sh", io, function () { return self.runScript(self.readScript(name), args, name, io, false); });
        }
        io.err(name + ": command not found\n");
        return 127;
    };

    Shell.prototype.guard = function (name, io, fn) {
        try {
            var r = fn();
            return typeof r === "number" ? r : 0;
        } catch (e) {
            if (e instanceof Ctl || e instanceof Interrupted) throw e;
            if (e && e.shellError) { io.err(name + ": " + e.message + "\n"); return e.status; }
            io.err(name + ": " + errMsg(e) + "\n");
            return 1;
        }
    };

    Shell.prototype.callFunction = function (name, args, io) {
        if (this.depth >= 200) throw new ShellError(name + ": maximum function nesting level exceeded");
        var savedPos = this.positional, frame = {};
        this.positional = args;
        this.localStack.push(frame);
        this.depth++;
        try {
            return this.execNode(this.funcs[name], io);
        } catch (e) {
            if (e instanceof Ctl && e.ctl === "return") return e.n;
            throw e;
        } finally {
            this.depth--;
            this.positional = savedPos;
            this.localStack.pop();
            for (var k in frame) {
                if (!has(frame, k)) continue;
                if (frame[k].had) this.vars[k] = frame[k].value;
                else delete this.vars[k];
            }
        }
    };

    Shell.prototype.appletContext = function (name, args, io) {
        var sh = this, term = io.tty ? sh.terminal() : null;
        return {
            sh: sh, name: name, args: args, fs: sh.fs,
            stdin: io.stdin, out: io.out, err: io.err, tty: io.tty,
            // the terminal standard output goes to (see Shell.terminal), and
            // whether it shows colours
            term: term, color: !!(term && term.color),
            // run a full-screen program in the terminal; handler(request)
            // answers its file requests.  Returns its exit status.
            runApp: function (app, payload, handler) {
                if (!term || !term.apps || !sh.hooks.runApp) throw new ShellError("this terminal cannot run full-screen programs");
                var st = sh.hooks.runApp(app, payload, handler);
                sh.checkInterrupt();
                return st === undefined || st === null ? 0 : st;
            },
            // show a file, or a folder (its path ends with "/"), in a window
            // of the user's desktop: "" or why it did not open
            open: function (path) {
                if (!sh.hooks.open) throw new ShellError("there is no desktop here to open files on");
                var error = sh.hooks.open(path);
                sh.checkInterrupt();
                return error;
            },
            resolve: function (p) { return sh.resolve(p); },
            isDir: function (p) { return sh.isDir(p); },
            fileExists: function (p) { return sh.fileExists(p); },
            exists: function (p) { return sh.exists(p); },
            warn: function (msg) { io.err(name + ": " + msg + "\n"); },
            fail: function (msg, status) { throw new ShellError(msg, status); },
            checkInterrupt: function () { sh.checkInterrupt(); },
            // show the output so far, before a server call that takes long
            flush: function () { if (sh.hooks.flush) sh.hooks.flush(); }
        };
    };

    // ── Redirections

    Shell.prototype.withRedirections = function (redirs, io, fn) {
        if (!redirs || redirs.length === 0) return fn(io);
        var fds = {0: io.stdin, 1: io.out, 2: io.err}, files = [], tty = io.tty, i, r, fd, sink, tg;
        try {
            for (i = 0; i < redirs.length; i++) {
                r = redirs[i];
                fd = r.fd;
                switch (r.op) {
                    case "<":
                        fds[fd === null || fd === undefined ? 0 : fd] = new Reader(this.readRedirect(this.expandWord(r.target, io, "single")));
                        break;
                    case "<<": case "<<-":
                        fds[fd === null || fd === undefined ? 0 : fd] = new Reader(this.expandParts(r.heredoc.parts, io, "single"));
                        break;
                    case "<<<":
                        fds[fd === null || fd === undefined ? 0 : fd] = new Reader(this.expandWord(r.target, io, "single") + "\n");
                        break;
                    case "<&":
                        break;
                    case ">": case ">|": case ">>":
                        fd = fd === null || fd === undefined ? 1 : fd;
                        fds[fd] = this.openSink(this.expandWord(r.target, io, "single"), r.op === ">>", files, fds);
                        if (fd === 1) tty = false;
                        break;
                    case "&>": case "&>>":
                        sink = this.openSink(this.expandWord(r.target, io, "single"), r.op === "&>>", files, fds);
                        fds[1] = sink;
                        fds[2] = sink;
                        tty = false;
                        break;
                    case ">&":
                        fd = fd === null || fd === undefined ? 1 : fd;
                        tg = this.expandWord(r.target, io, "single");
                        if (tg === "1" || tg === "2") fds[fd] = fds[tg];
                        else if (tg === "-") fds[fd] = function () {};
                        else if (fd === 1) {
                            sink = this.openSink(tg, false, files, fds);
                            fds[1] = sink;
                            fds[2] = sink;
                        } else throw new ShellError(tg + ": ambiguous redirect");
                        if (fd === 1) tty = false;
                        break;
                }
            }
        } catch (e) {
            if (e && e.shellError) { io.err("sh: " + e.message + "\n"); return 1; }
            throw e;
        }
        try {
            return fn({stdin: fds[0], out: fds[1], err: fds[2], tty: tty});
        } finally {
            for (i = 0; i < files.length; i++) {
                try { files[i].close(); }
                catch (e2) { io.err("sh: " + files[i].name + ": " + errMsg(e2) + "\n"); }
            }
        }
    };

    Shell.prototype.readRedirect = function (target) {
        if (target === "/dev/null") return "";
        var path = this.resolve(target);
        if (this.isDir(path)) throw new ShellError(target + ": Is a directory");
        if (!this.fileExists(path)) throw new ShellError(target + ": No such file or directory");
        return this.fs.readFile(path);
    };

    Shell.prototype.openSink = function (target, append, files, fds) {
        if (target === "/dev/null") return function () {};
        if (target === "/dev/stdout") return fds[1];
        if (target === "/dev/stderr") return fds[2];
        var path = this.resolve(target), fs = this.fs;
        if (this.isDir(path)) throw new ShellError(target + ": Is a directory");
        if (!this.isDir(parentPath(path))) throw new ShellError(target + ": No such file or directory");
        var buf = [];
        files.push({
            name: target,
            close: function () {
                var content = buf.join("");
                if (append) fs.appendFile(path, content);
                else fs.writeFile(path, content);
            }
        });
        return function (s) { buf.push(s); };
    };

    // ── Expansion

    Shell.prototype.expandWords = function (words, io) {
        var out = [];
        for (var i = 0; i < words.length; i++) {
            var f = this.expandWord(words[i], io, "fields");
            for (var j = 0; j < f.length; j++) out.push(f[j]);
        }
        return out;
    };

    Shell.prototype.expandWord = function (word, io, mode) {
        return this.expandParts(word.parts, io, mode);
    };

    // mode "fields": split + glob, returns an array of strings
    // mode "single": one string, no splitting or globbing
    // mode "pattern": one string, quoted text glob-escaped
    Shell.prototype.expandParts = function (parts, io, mode) {
        var fields = [[]], cur = fields[0], i, k;
        function boundary() { cur = []; fields.push(cur); }
        function add(text, quoted) {
            if (!quoted && mode === "fields") {
                var pieces = text.split(/[ \t\n]+/);
                for (var j = 0; j < pieces.length; j++) {
                    if (j > 0) boundary();
                    if (pieces[j] !== "") cur.push({t: pieces[j], q: false});
                }
            } else {
                cur.push({t: text, q: quoted});
            }
        }
        for (i = 0; i < parts.length; i++) {
            var p = parts[i];
            switch (p.k) {
                case "s":
                    if (p.mk && mode === "fields" && this.positional.length === 0) {
                        var nx = parts[i + 1];
                        if (nx && nx.k === "p" && nx.name === "@" && !nx.op && !nx.len) break;
                    }
                    cur.push({t: p.v, q: p.q});
                    break;
                case "tilde":
                    var home = this.homeDir();
                    var after = parts[i + 1];
                    if (home.charAt(home.length - 1) === "/" && after && after.k === "s" && after.v.charAt(0) === "/") {
                        home = home.substring(0, home.length - 1);
                    }
                    cur.push({t: home, q: true});
                    break;
                case "p":
                    if ((p.name === "@" || p.name === "*") && !p.op && !p.len) {
                        if (p.q && p.name === "@" && mode === "fields") {
                            for (k = 0; k < this.positional.length; k++) {
                                if (k > 0) boundary();
                                cur.push({t: this.positional[k], q: true});
                            }
                        } else {
                            add(this.positional.join(" "), p.q);
                        }
                        break;
                    }
                    add(String(this.paramValue(p, io)), p.q);
                    break;
                case "c":
                    add(this.commandSubst(p.src, io), p.q);
                    break;
                case "a":
                    add(String(this.arith(p.src, io)), p.q);
                    break;
            }
        }
        if (mode !== "fields") {
            var s = [];
            for (i = 0; i < fields.length; i++) {
                if (i > 0) s.push(" ");
                for (k = 0; k < fields[i].length; k++) {
                    var ch = fields[i][k];
                    s.push(mode === "pattern" && ch.q ? escapeGlob(ch.t) : ch.t);
                }
            }
            return s.join("");
        }
        var out = [];
        for (i = 0; i < fields.length; i++) {
            var f = fields[i];
            if (f.length === 0) continue;
            var text = [], pat = [], glob = false;
            for (k = 0; k < f.length; k++) {
                text.push(f[k].t);
                if (f[k].q) pat.push(escapeGlob(f[k].t));
                else {
                    pat.push(f[k].t);
                    if (hasGlobChars(f[k].t)) glob = true;
                }
            }
            if (glob) {
                var matches = this.glob(pat.join(""));
                if (matches.length) {
                    for (k = 0; k < matches.length; k++) out.push(matches[k]);
                    continue;
                }
            }
            out.push(text.join(""));
        }
        return out;
    };

    Shell.prototype.paramValue = function (p, io) {
        var val = this.getParam(p.name), isSet = val !== undefined;
        if (p.len) return String(isSet ? val : "").length;
        if (!p.op) return isSet ? val : "";
        var op = p.op, colon = op.length === 2 && op.charAt(0) === ":";
        var base = colon ? op.charAt(1) : op;
        var empty = !isSet || (colon && val === "");
        var self = this;
        function arg() { return self.expandParts(p.arg, io, "single"); }
        switch (base) {
            case "-": return empty ? arg() : val;
            case "=":
                if (!empty) return val;
                if (!isValidName(p.name)) throw new ShellError("$" + p.name + ": cannot assign in this way");
                var v = arg();
                this.setVar(p.name, v);
                return v;
            case "+": return empty ? "" : arg();
            case "?":
                if (!empty) return val;
                var msg = arg();
                throw new ShellError(p.name + ": " + (msg || "parameter not set"));
        }
        var s = isSet ? val : "";
        var re = globToRegExp(this.expandParts(p.arg, io, "pattern"), true), k;
        switch (op) {
            case "#":
                for (k = 0; k <= s.length; k++) { if (re.test(s.substring(0, k))) return s.substring(k); }
                return s;
            case "##":
                for (k = s.length; k >= 0; k--) { if (re.test(s.substring(0, k))) return s.substring(k); }
                return s;
            case "%":
                for (k = s.length; k >= 0; k--) { if (re.test(s.substring(k))) return s.substring(0, k); }
                return s;
            case "%%":
                for (k = 0; k <= s.length; k++) { if (re.test(s.substring(k))) return s.substring(0, k); }
                return s;
        }
        return s;
    };

    Shell.prototype.commandSubst = function (src, io) {
        var buf = [], st;
        var sub = this.fork();
        try {
            var ast = parse(src, null);
            st = sub.execNode(ast, {stdin: io.stdin, out: function (s) { buf.push(s); }, err: io.err, tty: false});
        } catch (e) {
            if (e instanceof Ctl) st = e.ctl === "exit" || e.ctl === "return" ? e.n : 0;
            else if (e && (e.incomplete || e.shellSyntax)) { io.err("sh: " + e.message + "\n"); st = 2; }
            else throw e;
        }
        this.lastSubst = st;
        return buf.join("").replace(/\n+$/, "");
    };

    Shell.prototype.arith = function (src, io) {
        var text = this.expandParts(new Lexer(src).readDQ(null), io, "single");
        return arithEval(text, this);
    };

    // Expand a glob against the virtual file system.  Returns the matches
    // in the same form the pattern was written (relative stays relative).
    Shell.prototype.glob = function (pattern) {
        var base, disp, rest, m = /^([^\/:*?\[\\]+:\/)([\s\S]*)$/.exec(pattern);
        if (m) { base = m[1]; disp = m[1]; rest = m[2]; }
        else if (pattern.charAt(0) === "/") { base = driveRoot(this.cwd); disp = "/"; rest = pattern.substring(1); }
        else { base = this.cwd; disp = ""; rest = pattern; }
        var segs = rest.split("/");
        var cands = [{disp: disp, path: base}];
        function joinDisp(d, name) { return d === "" ? name : (d.charAt(d.length - 1) === "/" ? d + name : d + "/" + name); }
        for (var s = 0; s < segs.length; s++) {
            var seg = segs[s], last = s === segs.length - 1, next = [], c, k;
            if (seg === "") {
                if (last && s > 0) {
                    for (c = 0; c < cands.length; c++) {
                        if (this.isDir(normalizePath(cands[c].path))) next.push({disp: cands[c].disp + "/", path: cands[c].path, dir: true});
                    }
                    cands = next;
                }
                continue;
            }
            if (hasGlobChars(seg)) {
                var re = globToRegExp(seg, true), showHidden = seg.charAt(0) === ".";
                for (c = 0; c < cands.length; c++) {
                    var dir = normalizePath(cands[c].path), entries;
                    if (!this.isDir(dir)) continue;
                    try { entries = this.fs.readdir(dirSlash(dir), "default", showHidden); } catch (e) { continue; }
                    for (k = 0; k < entries.length; k++) {
                        var name = entries[k].Filename;
                        if (!showHidden && name.charAt(0) === ".") continue;
                        if (!re.test(name)) continue;
                        if (!last && !entries[k].IsDir) continue;
                        next.push({disp: joinDisp(cands[c].disp, name), path: joinPath(dir, name), known: true});
                    }
                }
            } else {
                var lit = unescapeGlob(seg);
                for (c = 0; c < cands.length; c++) {
                    next.push({disp: joinDisp(cands[c].disp, lit), path: joinPath(cands[c].path, lit)});
                }
            }
            cands = next;
            if (!cands.length) return [];
        }
        var out = [];
        for (var i = 0; i < cands.length; i++) {
            if (cands[i].known || cands[i].dir || this.exists(normalizePath(cands[i].path))) out.push(cands[i].disp);
        }
        out.sort();
        return out;
    };

    // ── Completion

    function splitForCompletion(s) {
        var toks = [], cur = "", q = null, started = false;
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            if (q) { if (ch === q) q = null; else cur += ch; continue; }
            if (ch === '"' || ch === "'") { q = ch; started = true; continue; }
            if (ch === "\\" && i + 1 < s.length) { cur += s.charAt(++i); started = true; continue; }
            if (ch === " " || ch === "\t") {
                if (started) { toks.push(cur); cur = ""; started = false; }
                continue;
            }
            cur += ch;
            started = true;
        }
        if (started) toks.push(cur);
        return toks;
    }

    Shell.prototype.commandNames = function () {
        var seen = {}, out = [], groups = [BUILTINS, APPLETS, this.funcs, this.aliases];
        for (var g = 0; g < groups.length; g++) {
            for (var k in groups[g]) {
                if (has(groups[g], k) && !seen[k]) { seen[k] = true; out.push(k); }
            }
        }
        out.sort();
        return out;
    };

    Shell.prototype.complete = function (line) {
        line = String(line || "");
        var segStart = 0, q = null, i;
        for (i = 0; i < line.length; i++) {
            var ch = line.charAt(i);
            if (q) { if (ch === q) q = null; else if (ch === "\\" && q === '"') i++; continue; }
            if (ch === "\\") { i++; continue; }
            if (ch === "'" || ch === '"') { q = ch; continue; }
            if (ch === "|" || ch === ";" || ch === "&" || ch === "(" || ch === "`") segStart = i + 1;
        }
        var seg = line.substring(segStart);
        var endsSpace = /[ \t]$/.test(seg);
        var toks = splitForCompletion(seg);
        while (toks.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift();
        var partial = endsSpace ? "" : (toks.length ? toks[toks.length - 1] : "");
        var isCmd = toks.length === 0 || (toks.length === 1 && !endsSpace);
        var out = [], k;
        if (partial.charAt(0) === "$") {
            var vp = partial.substring(1).replace(/^\{/, "");
            var names = sortedKeys(this.vars);
            for (k = 0; k < names.length; k++) {
                if (names[k].indexOf(vp) === 0) out.push("$" + names[k]);
            }
            return {candidates: out, partial: partial};
        }
        if (isCmd && partial.indexOf("/") < 0) {
            var cmds = this.commandNames();
            for (k = 0; k < cmds.length; k++) {
                if (cmds[k].indexOf(partial) === 0) out.push(cmds[k]);
            }
            return {candidates: out, partial: partial};
        }
        var slash = partial.lastIndexOf("/");
        var dirPart = slash >= 0 ? partial.substring(0, slash + 1) : "";
        var filePart = slash >= 0 ? partial.substring(slash + 1) : partial;
        var listDir = dirPart === "" ? this.cwd : this.resolve(dirPart);
        if (!this.isDir(listDir)) return {candidates: [], partial: partial};
        try {
            var entries = this.fs.readdir(dirSlash(listDir), "default", filePart.charAt(0) === ".");
            for (k = 0; k < entries.length; k++) {
                var e = entries[k];
                if (e.Filename.charAt(0) === "." && filePart.charAt(0) !== ".") continue;
                if (e.Filename.indexOf(filePart) === 0) out.push(dirPart + e.Filename + (e.IsDir ? "/" : ""));
            }
        } catch (err) {
            return {candidates: [], partial: partial};
        }
        out.sort();
        return {candidates: out, partial: partial};
    };

    // ── Builtins ────────────────────────────────────────────────────────────

    function builtin(name, usage, summary, fn) {
        BUILTINS[name] = {usage: usage, summary: summary, fn: fn};
    }

    function intArg(s, name) {
        if (!/^[0-9]+$/.test(s)) throw new ShellError(s + ": numeric argument required", 2);
        return parseInt(s, 10);
    }

    builtin(":", "", "do nothing, successfully", function () { return 0; });
    builtin("true", "", "do nothing, successfully", function () { return 0; });
    builtin("false", "", "do nothing, unsuccessfully", function () { return 1; });

    builtin("echo", "[-neE] [ARG]...", "print arguments", function (sh, args, io) {
        var newline = true, escapes = false, k = 0;
        while (k < args.length && /^-[neE]+$/.test(args[k])) {
            if (args[k].indexOf("n") >= 0) newline = false;
            if (args[k].indexOf("e") >= 0) escapes = true;
            if (args[k].indexOf("E") >= 0) escapes = false;
            k++;
        }
        var s = args.slice(k).join(" ");
        if (escapes) {
            var r = interpretEscapes(s);
            if (r.stop) { io.out(r.text); return 0; }
            s = r.text;
        }
        io.out(newline ? s + "\n" : s);
        return 0;
    });

    builtin("printf", "FORMAT [ARG]...", "format and print arguments", function (sh, args, io) {
        if (args.length === 0) throw new ShellError("usage: printf FORMAT [ARGUMENT]...", 2);
        var fmt = args[0], rest = args.slice(1), from = 0, out = [], st = 0;
        while (true) {
            var r = formatOnce(fmt, rest, from);
            out.push(r.text);
            if (r.bad !== null) { io.err("printf: " + r.bad + ": invalid number\n"); st = 1; }
            from += r.used;
            if (r.stop || r.used === 0 || from >= rest.length) break;
        }
        io.out(out.join(""));
        return st;
    });

    builtin("cd", "[DIR | -]", "change the working directory", function (sh, args, io) {
        var target = args[0], print = false;
        if (target === undefined) target = sh.homeDir();
        else if (target === "-") {
            target = sh.vars.OLDPWD;
            if (!target) throw new ShellError("OLDPWD not set");
            print = true;
        }
        var p = sh.resolve(target);
        if (!sh.isDir(p)) {
            throw new ShellError(target + ": " + (sh.fileExists(p) ? "Not a directory" : "No such file or directory"));
        }
        sh.vars.OLDPWD = sh.cwd;
        sh.cwd = p;
        sh.vars.PWD = p;
        if (print) io.out(p + "\n");
        return 0;
    });

    builtin("pwd", "", "print the working directory", function (sh, args, io) {
        io.out(sh.cwd + "\n");
        return 0;
    });

    builtin("export", "[NAME[=VALUE]]...", "mark variables for export", function (sh, args, io) {
        var k, names;
        if (args.length === 0 || (args.length === 1 && args[0] === "-p")) {
            names = sortedKeys(sh.exported);
            for (k = 0; k < names.length; k++) {
                if (has(sh.vars, names[k])) io.out("export " + names[k] + "=" + shellQuote(sh.vars[names[k]]) + "\n");
            }
            return 0;
        }
        for (k = 0; k < args.length; k++) {
            var eq = args[k].indexOf("=");
            var name = eq >= 0 ? args[k].substring(0, eq) : args[k];
            if (!isValidName(name)) throw new ShellError("`" + args[k] + "': not a valid identifier");
            if (eq >= 0) sh.setVar(name, args[k].substring(eq + 1));
            sh.exported[name] = 1;
        }
        return 0;
    });

    builtin("unset", "[-fv] NAME...", "remove variables or functions", function (sh, args) {
        var funcs = false;
        for (var k = 0; k < args.length; k++) {
            if (args[k] === "-f") { funcs = true; continue; }
            if (args[k] === "-v") { funcs = false; continue; }
            if (funcs) delete sh.funcs[args[k]];
            else { delete sh.vars[args[k]]; delete sh.exported[args[k]]; }
        }
        return 0;
    });

    builtin("set", "[-- ARG...]", "list variables or set the positional parameters", function (sh, args, io) {
        if (args.length === 0) {
            var names = sortedKeys(sh.vars);
            for (var k = 0; k < names.length; k++) io.out(names[k] + "=" + shellQuote(sh.vars[names[k]]) + "\n");
            return 0;
        }
        if (args[0] === "--") { sh.positional = args.slice(1); return 0; }
        if (args[0].charAt(0) === "-" || args[0].charAt(0) === "+") {
            throw new ShellError(args[0] + ": shell options are not supported", 2);
        }
        sh.positional = args.slice(0);
        return 0;
    });

    builtin("shift", "[N]", "shift the positional parameters", function (sh, args) {
        var n = args.length ? intArg(args[0]) : 1;
        if (n > sh.positional.length) return 1;
        sh.positional = sh.positional.slice(n);
        return 0;
    });

    builtin("alias", "[NAME[=VALUE]]...", "define or list aliases", function (sh, args, io) {
        var k, st = 0;
        if (args.length === 0) {
            var names = sortedKeys(sh.aliases);
            for (k = 0; k < names.length; k++) io.out("alias " + names[k] + "=" + shellQuote(sh.aliases[names[k]]) + "\n");
            return 0;
        }
        for (k = 0; k < args.length; k++) {
            var eq = args[k].indexOf("=");
            if (eq > 0) { sh.aliases[args[k].substring(0, eq)] = args[k].substring(eq + 1); continue; }
            if (has(sh.aliases, args[k])) io.out("alias " + args[k] + "=" + shellQuote(sh.aliases[args[k]]) + "\n");
            else { io.err("alias: " + args[k] + ": not found\n"); st = 1; }
        }
        return st;
    });

    builtin("unalias", "[-a] NAME...", "remove aliases", function (sh, args, io) {
        var st = 0;
        for (var k = 0; k < args.length; k++) {
            if (args[k] === "-a") { sh.aliases = {}; continue; }
            if (has(sh.aliases, args[k])) delete sh.aliases[args[k]];
            else { io.err("unalias: " + args[k] + ": not found\n"); st = 1; }
        }
        return st;
    });

    function describeCommand(sh, name) {
        if (has(sh.aliases, name)) return name + " is aliased to `" + sh.aliases[name] + "'";
        if (has(sh.funcs, name)) return name + " is a function";
        if (has(BUILTINS, name)) return name + " is a shell builtin";
        if (has(APPLETS, name)) return name + " is a shell applet";
        if (has(RESERVED_WORDS, name)) return name + " is a shell keyword";
        return null;
    }
    var RESERVED_WORDS = {"if": 1, "then": 1, "elif": 1, "else": 1, "fi": 1, "while": 1, "until": 1, "do": 1,
                          "done": 1, "for": 1, "in": 1, "case": 1, "esac": 1, "function": 1, "{": 1, "}": 1, "!": 1};

    function typeBuiltin(sh, args, io) {
        var st = 0;
        for (var k = 0; k < args.length; k++) {
            var d = describeCommand(sh, args[k]);
            if (d) io.out(d + "\n");
            else { io.err(args[k] + ": not found\n"); st = 1; }
        }
        return st;
    }
    builtin("type", "NAME...", "describe how a name would be run", typeBuiltin);
    builtin("which", "NAME...", "describe how a name would be run", typeBuiltin);

    builtin("exit", "[N]", "leave the shell (or the script)", function (sh, args) {
        throw new Ctl("exit", args.length ? intArg(args[0]) & 255 : sh.status);
    });

    builtin("return", "[N]", "return from a function or sourced script", function (sh, args) {
        if (sh.localStack.length === 0 && sh.sourcing === 0) {
            throw new ShellError("can only `return' from a function or sourced script");
        }
        throw new Ctl("return", args.length ? intArg(args[0]) & 255 : sh.status);
    });

    function loopBuiltin(kind) {
        return function (sh, args, io) {
            if (sh.loopDepth === 0) {
                io.err(kind + ": only meaningful in a `for', `while', or `until' loop\n");
                return 0;
            }
            var n = args.length ? intArg(args[0]) : 1;
            if (n < 1) throw new ShellError(args[0] + ": loop count out of range");
            throw new Ctl(kind, n);
        };
    }
    builtin("break", "[N]", "leave N enclosing loops", loopBuiltin("break"));
    builtin("continue", "[N]", "resume the next iteration of the Nth loop", loopBuiltin("continue"));

    function sourceBuiltin(sh, args, io) {
        if (args.length === 0) throw new ShellError("filename argument required", 2);
        return sh.runScript(sh.readScript(args[0]), args.length > 1 ? args.slice(1) : null, args[0], io, true);
    }
    builtin("source", "FILE [ARG]...", "run a script in the current shell", sourceBuiltin);
    builtin(".", "FILE [ARG]...", "run a script in the current shell", sourceBuiltin);

    function shBuiltin(sh, args, io) {
        if (args[0] === "-c") {
            if (args.length < 2) throw new ShellError("-c: option requires an argument", 2);
            return sh.runScript(args[1], args.slice(3), args[2] || "sh", io, false);
        }
        if (args.length > 0) return sh.runScript(sh.readScript(args[0]), args.slice(1), args[0], io, false);
        var text = io.stdin ? io.stdin.readAll() : "";
        if (text === "") { io.err("sh: already running in the shell\n"); return 0; }
        return sh.runScript(text, [], "sh", io, false);
    }
    builtin("sh", "[-c CMD | FILE [ARG]...]", "run a script in a subshell", shBuiltin);
    builtin("ash", "[-c CMD | FILE [ARG]...]", "run a script in a subshell", shBuiltin);
    builtin("bash", "[-c CMD | FILE [ARG]...]", "run a script in a subshell", shBuiltin);

    builtin("eval", "[ARG]...", "run the arguments as a command", function (sh, args, io) {
        var text = args.join(" "), ast;
        if (/^\s*$/.test(text)) return 0;
        try {
            ast = parse(text, sh.aliases);
        } catch (e) {
            if (e && (e.incomplete || e.shellSyntax)) throw new ShellError(e.message, 2);
            throw e;
        }
        return sh.execNode(ast, io);
    });

    builtin("local", "NAME[=VALUE]...", "declare function-local variables", function (sh, args) {
        if (sh.localStack.length === 0) throw new ShellError("can only be used in a function");
        var frame = sh.localStack[sh.localStack.length - 1];
        for (var k = 0; k < args.length; k++) {
            var eq = args[k].indexOf("=");
            var name = eq >= 0 ? args[k].substring(0, eq) : args[k];
            if (!isValidName(name)) throw new ShellError("`" + args[k] + "': not a valid identifier");
            if (!has(frame, name)) frame[name] = {had: has(sh.vars, name), value: sh.vars[name]};
            sh.setVar(name, eq >= 0 ? args[k].substring(eq + 1) : "");
        }
        return 0;
    });

    builtin("read", "[-rs] [-p PROMPT] [NAME]...", "read a line from standard input (-s: do not show what is typed)", function (sh, args, io) {
        var raw = false, secret = false, prompt = null, k = 0, names;
        while (k < args.length && args[k].charAt(0) === "-" && args[k].length > 1) {
            if (args[k] === "--") { k++; break; }
            for (var j = 1; j < args[k].length; j++) {
                var f = args[k].charAt(j);
                if (f === "r") raw = true;
                else if (f === "s") secret = true;
                else if (f === "p") {
                    prompt = args[k].substring(j + 1);
                    if (prompt === "") { k++; prompt = k < args.length ? args[k] : ""; }
                    break;
                } else throw new ShellError("-" + f + ": invalid option", 2);
            }
            k++;
        }
        names = args.slice(k);
        var noNames = names.length === 0;
        if (noNames) names = ["REPLY"];
        // like bash, the prompt is only shown when the input is the terminal
        var fromTerminal = !!(io.stdin && io.stdin.isTerminal);
        var line = !io.stdin ? null : (fromTerminal ? io.stdin.readLine({prompt: prompt || "", secret: secret}) : io.stdin.readLine());
        if (fromTerminal) io.stdin.done = false;
        if (line === null) {
            for (k = 0; k < names.length; k++) sh.setVar(names[k], "");
            return 1;
        }
        if (!raw) {
            while (/\\$/.test(line)) {
                var nx = io.stdin.readLine();
                line = line.substring(0, line.length - 1);
                if (nx === null) break;
                line += nx;
            }
            line = line.replace(/\\([\s\S])/g, function (m, ch) { return ch; });
        }
        if (noNames) {
            sh.setVar("REPLY", line);
            return 0;
        }
        var rest = line.replace(/^[ \t]+/, "");
        for (k = 0; k < names.length; k++) {
            if (k === names.length - 1) {
                sh.setVar(names[k], rest.replace(/[ \t]+$/, ""));
                break;
            }
            var m = /^([^ \t]*)[ \t]*/.exec(rest);
            sh.setVar(names[k], m[1]);
            rest = rest.substring(m[0].length);
        }
        return 0;
    });

    function testBuiltin(bracket) {
        return function (sh, args) {
            var a = args.slice(0);
            if (bracket) {
                if (a[a.length - 1] !== "]") throw new ShellError("missing `]'", 2);
                a.pop();
            }
            return testEval(sh, a) ? 0 : 1;
        };
    }
    builtin("test", "EXPRESSION", "evaluate a condition", testBuiltin(false));
    builtin("[", "EXPRESSION ]", "evaluate a condition", testBuiltin(true));

    builtin("history", "[-c]", "show the command history", function (sh, args, io) {
        if (args[0] === "-c") { sh.history.length = 0; return 0; }
        for (var k = 0; k < sh.history.length; k++) {
            io.out(padTo(k + 1, 5) + "  " + sh.history[k].replace(/\n/g, "\n       ") + "\n");
        }
        return 0;
    });

    builtin("clear", "", "clear the terminal", function (sh) {
        if (sh.hooks.clear) sh.hooks.clear();
        return 0;
    });

    builtin("whoami", "", "print the user name", function (sh, args, io) {
        io.out(sh.user + "\n");
        return 0;
    });

    builtin("env", "", "print the exported variables", function (sh, args, io) {
        var names = sortedKeys(sh.exported);
        for (var k = 0; k < names.length; k++) {
            if (has(sh.vars, names[k])) io.out(names[k] + "=" + sh.vars[names[k]] + "\n");
        }
        return 0;
    });

    builtin("sleep", "SECONDS[smhd]...", "wait for a while", function (sh, args) {
        if (args.length === 0) throw new ShellError("missing operand", 1);
        var total = 0, mult = {s: 1, m: 60, h: 3600, d: 86400};
        for (var k = 0; k < args.length; k++) {
            var m = /^([0-9]*\.?[0-9]+)([smhd]?)$/.exec(args[k]);
            if (!m) throw new ShellError("invalid number '" + args[k] + "'");
            total += parseFloat(m[1]) * mult[m[2] || "s"];
        }
        sh.sleep(Math.round(total * 1000));
        return 0;
    });

    builtin("help", "[COMMAND]", "list the commands", function (sh, args, io) {
        var k;
        if (args.length) {
            var st = 0;
            for (k = 0; k < args.length; k++) {
                var e = has(BUILTINS, args[k]) ? BUILTINS[args[k]] : (has(APPLETS, args[k]) ? APPLETS[args[k]] : null);
                if (!e) { io.err("help: no help for '" + args[k] + "'\n"); st = 1; continue; }
                io.out("usage: " + args[k] + (e.usage ? " " + e.usage : "") + "\n  " + e.summary + "\n");
            }
            return st;
        }
        // names in columns; 'help NAME' gives the details
        function table(map) {
            var names = sortedKeys(map), w = 0, i, line = "  ";
            for (i = 0; i < names.length; i++) if (names[i].length > w) w = names[i].length;
            var per = Math.max(1, Math.floor(76 / (w + 2)));
            for (i = 0; i < names.length; i++) {
                line += padTo(names[i], w + 2, true);
                if ((i + 1) % per === 0 || i === names.length - 1) { io.out(line.replace(/\s+$/, "") + "\n"); line = "  "; }
            }
        }
        io.out("ArozOS shell - commands work on your virtual file system (user:/, tmp:/, ...)\n\n");
        io.out("Applets:\n");
        table(APPLETS);
        io.out("\nShell builtins:\n");
        table(BUILTINS);
        io.out("\nSyntax: pipes a | b, lists a; b  a && b  a || b, redirection > >> < 2> 2>&1 <<EOF,\n" +
               "  $VAR ${VAR:-x} $(cmd) $((1+2)) globs * ? [..], if/while/until/for/case, name() { ...; }\n" +
               "Paths: user:/ is absolute, ~ is your home, /x is relative to the current drive.\n" +
               "Startup commands go in ~/.ashrc.  'help NAME' shows one command; 'exit' leaves the shell.\n");
        return 0;
    });

    function shellQuote(s) {
        s = String(s);
        if (/^[A-Za-z0-9_\/.:,+=@%-]+$/.test(s)) return s;
        return "'" + s.replace(/'/g, "'\\''") + "'";
    }

    // ── Public API ──────────────────────────────────────────────────────────

    return {
        create: function (opts) { return new Shell(opts); },
        applet: function (name, usage, summary, fn) {
            APPLETS[name] = {usage: usage, summary: summary, fn: fn};
        },
        applets: APPLETS,
        builtins: BUILTINS,
        ShellError: ShellError,
        Reader: Reader,
        parse: parse,
        globToRegExp: globToRegExp,
        interpretEscapes: interpretEscapes,
        format: formatOnce,
        paths: {
            normalize: normalizePath, join: joinPath, parent: parentPath, base: baseName,
            dirSlash: dirSlash, isDriveRoot: isDriveRoot, driveRoot: driveRoot
        }
    };
})();
