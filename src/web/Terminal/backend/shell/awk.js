/*
    Terminal shell applet: awk

    A POSIX awk interpreter: patterns and ranges, BEGIN/END, fields, arrays,
    user functions, printf, getline, output redirection and pipes through the
    shell, and the usual built-in functions (plus a few gawk ones: tolower,
    toupper, systime, length of arrays).

    Include after shell.js and applets.js (uses TermShell.util).
*/

(function (TS) {
    var U = TS.util;

    function AwkError(msg) { this.shellError = true; this.message = msg; this.status = 2; }

    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

    // ── Lexer ───────────────────────────────────────────────────────────────

    var KEYWORDS = {
        BEGIN: 1, END: 1, "function": 1, func: 1, "if": 1, "else": 1, "while": 1, "for": 1, "do": 1,
        "break": 1, "continue": 1, next: 1, nextfile: 1, exit: 1, "return": 1, "delete": 1, "in": 1,
        getline: 1, print: 1, printf: 1
    };
    var BUILTIN_FUNCS = {
        length: 1, substr: 1, index: 1, split: 1, sub: 1, gsub: 1, match: 1, sprintf: 1, sin: 1, cos: 1,
        atan2: 1, exp: 1, log: 1, sqrt: 1, "int": 1, rand: 1, srand: 1, tolower: 1, toupper: 1,
        system: 1, close: 1, fflush: 1, systime: 1
    };
    var PUNCT = ["**=", "&&", "||", "==", "<=", ">=", "!=", "++", "--", "+=", "-=", "*=", "/=", "%=",
        "^=", ">>", "!~", "**", "{", "}", "(", ")", "[", "]", ";", ",", "+", "-", "*", "/", "%", "^", "!",
        ">", "<", "|", "?", ":", "~", "$", "="];

    function lex(src) {
        var toks = [], i = 0, n = src.length, line = 1;
        function push(t, v, extra) {
            var tok = {t: t, v: v, line: line};
            if (extra) for (var k in extra) tok[k] = extra[k];
            toks.push(tok);
        }
        // A / starts a regular expression unless the previous token ends an operand.
        function regexAllowed() {
            if (!toks.length) return true;
            var p = toks[toks.length - 1];
            if (p.t === "num" || p.t === "str" || p.t === "name" || p.t === "funcname" || p.t === "builtin" || p.t === "re") return false;
            if (p.t === "punct" && (p.v === ")" || p.v === "]" || p.v === "$" || p.v === "++" || p.v === "--")) return false;
            if (p.t === "kw" && p.v === "getline") return false;
            return true;
        }
        while (i < n) {
            var ch = src.charAt(i);
            if (ch === "\\" && src.charAt(i + 1) === "\n") { i += 2; line++; continue; }
            if (ch === "\\" && src.charAt(i + 1) === "\r" && src.charAt(i + 2) === "\n") { i += 3; line++; continue; }
            if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
            if (ch === "\n") { push("nl", "\n"); line++; i++; continue; }
            if (ch === "#") { while (i < n && src.charAt(i) !== "\n") i++; continue; }
            if (ch === "\"") {
                var out = [];
                i++;
                while (i < n && src.charAt(i) !== "\"") {
                    var c2 = src.charAt(i);
                    if (c2 === "\n") throw new AwkError("newline in string at line " + line);
                    if (c2 === "\\" && i + 1 < n) {
                        var e = awkEscape(src, i);
                        out.push(e.ch);
                        i += e.len;
                        continue;
                    }
                    out.push(c2);
                    i++;
                }
                if (i >= n) throw new AwkError("unterminated string at line " + line);
                i++;
                push("str", out.join(""));
                continue;
            }
            if (ch === "/" && regexAllowed()) {
                var re = [], inBracket = false;
                i++;
                while (i < n) {
                    var c3 = src.charAt(i);
                    if (c3 === "\n") throw new AwkError("newline in regex at line " + line);
                    if (c3 === "\\" && i + 1 < n) {
                        if (src.charAt(i + 1) === "/") re.push("/");
                        else re.push(c3 + src.charAt(i + 1));
                        i += 2;
                        continue;
                    }
                    if (c3 === "[" && !inBracket) {
                        inBracket = true;
                        re.push(c3);
                        i++;
                        if (src.charAt(i) === "^") { re.push("^"); i++; }
                        if (src.charAt(i) === "]") { re.push("\\]"); i++; }
                        continue;
                    }
                    if (c3 === "[" && inBracket && src.charAt(i + 1) === ":") {
                        var close = src.indexOf(":]", i + 2);
                        if (close > 0) { re.push(src.substring(i, close + 2)); i = close + 2; continue; }
                    }
                    if (c3 === "]" && inBracket) inBracket = false;
                    if (c3 === "/" && !inBracket) break;
                    re.push(c3);
                    i++;
                }
                if (i >= n) throw new AwkError("unterminated regex at line " + line);
                i++;
                push("re", re.join(""));
                continue;
            }
            var m = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/.exec(src.substring(i, i + 64));
            if (m) {
                var hex = /^0[xX][0-9a-fA-F]+/.exec(src.substring(i, i + 64));
                if (hex) { push("num", parseInt(hex[0], 16)); i += hex[0].length; continue; }
                push("num", parseFloat(m[0]));
                i += m[0].length;
                continue;
            }
            var w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.substring(i, i + 256));
            if (w) {
                var word = w[0];
                i += word.length;
                if (has(KEYWORDS, word)) push("kw", word === "func" ? "function" : word);
                else if (has(BUILTIN_FUNCS, word)) push("builtin", word);
                else if (src.charAt(i) === "(") push("funcname", word);
                else push("name", word);
                continue;
            }
            var matched = false;
            for (var p = 0; p < PUNCT.length; p++) {
                if (src.substr(i, PUNCT[p].length) === PUNCT[p]) {
                    push("punct", PUNCT[p]);
                    i += PUNCT[p].length;
                    matched = true;
                    break;
                }
            }
            if (!matched) throw new AwkError("syntax error at source line " + line + ": unexpected character '" + ch + "'");
        }
        push("eof", "");
        return toks;
    }

    function awkEscape(s, i) {
        var nx = s.charAt(i + 1), map = {n: "\n", t: "\t", r: "\r", f: "\f", v: "\v", b: "\b", a: String.fromCharCode(7), "\\": "\\", "\"": "\"", "/": "/"};
        if (has(map, nx)) return {ch: map[nx], len: 2};
        var oct = /^[0-7]{1,3}/.exec(s.substring(i + 1, i + 4));
        if (oct) return {ch: String.fromCharCode(parseInt(oct[0], 8)), len: 1 + oct[0].length};
        return {ch: "\\" + nx, len: 2};
    }

    // ── Parser ──────────────────────────────────────────────────────────────

    function Parser(toks) {
        this.toks = toks;
        this.p = 0;
        this.noGt = 0;     // inside print: > and | are redirections
        this.noIn = 0;     // inside for( : "in" is the for-in keyword
        this.funcs = {};
        this.params = null;
    }
    Parser.prototype.peek = function (o) { return this.toks[this.p + (o || 0)]; };
    Parser.prototype.is = function (t, v, o) {
        var k = this.peek(o);
        return k.t === t && (v === undefined || k.v === v);
    };
    Parser.prototype.isP = function (v) { return this.is("punct", v); };
    Parser.prototype.next = function () { return this.toks[this.p++]; };
    Parser.prototype.error = function (what) {
        var tk = this.peek();
        throw new AwkError("syntax error at source line " + tk.line + (what ? ": " + what : "") +
            (tk.t === "eof" ? " (unexpected end of program)" : " near '" + (tk.t === "nl" ? "newline" : tk.v) + "'"));
    };
    Parser.prototype.expect = function (t, v) {
        if (!this.is(t, v)) this.error("expected '" + (v || t) + "'");
        return this.next();
    };
    Parser.prototype.optNl = function () { while (this.is("nl")) this.p++; };
    Parser.prototype.skipTerms = function () { while (this.is("nl") || this.isP(";")) this.p++; };

    Parser.prototype.program = function () {
        var prog = {begin: [], end: [], rules: [], funcs: this.funcs};
        this.skipTerms();
        while (!this.is("eof")) {
            if (this.is("kw", "BEGIN")) { this.p++; this.optNl(); prog.begin.push(this.block()); }
            else if (this.is("kw", "END")) { this.p++; this.optNl(); prog.end.push(this.block()); }
            else if (this.is("kw", "function")) this.funcDef();
            else {
                var rule = {pattern: null, pattern2: null, action: null, inRange: false};
                if (!this.isP("{")) {
                    rule.pattern = this.expr();
                    if (this.isP(",")) { this.p++; this.optNl(); rule.pattern2 = this.expr(); }
                }
                if (this.isP("{")) rule.action = this.block();
                prog.rules.push(rule);
            }
            this.skipTerms();
        }
        return prog;
    };

    Parser.prototype.funcDef = function () {
        this.p++;
        var nameTok = this.next();
        if (nameTok.t !== "funcname" && nameTok.t !== "name") this.error("bad function name");
        if (has(this.funcs, nameTok.v)) throw new AwkError("function '" + nameTok.v + "' redefined");
        this.expect("punct", "(");
        var params = [];
        while (!this.isP(")")) {
            params.push(this.expect("name").v);
            if (this.isP(",")) { this.p++; this.optNl(); } else break;
        }
        this.expect("punct", ")");
        this.optNl();
        var fn = {name: nameTok.v, params: params, body: null};
        this.funcs[nameTok.v] = fn;
        this.params = {};
        for (var i = 0; i < params.length; i++) this.params[params[i]] = i;
        fn.body = this.block();
        this.params = null;
    };

    Parser.prototype.block = function () {
        this.expect("punct", "{");
        var list = [];
        this.skipTerms();
        while (!this.isP("}")) {
            if (this.is("eof")) this.error("missing '}'");
            list.push(this.statement());
            this.skipTerms();
        }
        this.p++;
        return {t: "block", list: list};
    };

    Parser.prototype.endSimple = function () {
        if (this.isP(";") || this.is("nl")) { this.p++; return; }
        if (this.isP("}") || this.is("eof")) return;
        this.error();
    };

    Parser.prototype.simpleOrBlock = function () {
        this.optNl();
        if (this.isP(";")) { this.p++; return {t: "block", list: []}; }
        return this.statement();
    };

    Parser.prototype.statement = function () {
        var tk = this.peek(), s;
        if (tk.t === "punct" && tk.v === "{") return this.block();
        if (tk.t === "kw") {
            switch (tk.v) {
                case "if":
                    this.p++;
                    this.expect("punct", "(");
                    var cond = this.expr();
                    this.expect("punct", ")");
                    var then = this.simpleOrBlock(), els = null;
                    // else may follow after newlines or a ;
                    var save = this.p;
                    this.skipTerms();
                    if (this.is("kw", "else")) { this.p++; els = this.simpleOrBlock(); }
                    else this.p = save;
                    return {t: "if", cond: cond, then: then, els: els};
                case "while":
                    this.p++;
                    this.expect("punct", "(");
                    var wc = this.expr();
                    this.expect("punct", ")");
                    if (this.isP(";")) { this.p++; return {t: "while", cond: wc, body: {t: "block", list: []}}; }
                    return {t: "while", cond: wc, body: this.simpleOrBlock()};
                case "do":
                    this.p++;
                    var body = this.simpleOrBlock();
                    this.skipTerms();
                    this.expect("kw", "while");
                    this.expect("punct", "(");
                    var dc = this.expr();
                    this.expect("punct", ")");
                    this.endSimple();
                    return {t: "do", cond: dc, body: body};
                case "for":
                    this.p++;
                    this.expect("punct", "(");
                    if (this.is("name") && this.is("kw", "in", 1)) {
                        var save2 = this.p, v = this.next().v;
                        this.p++;
                        var arrTok = this.peek();
                        if (arrTok.t === "name" && this.is("punct", ")", 1)) {
                            this.p++;
                            this.p++;
                            return {t: "forin", v: this.varNode(v), arr: this.varNode(arrTok.v), body: this.simpleOrBlock()};
                        }
                        this.p = save2;
                    }
                    var init = this.isP(";") ? null : this.simpleStatement();
                    this.expect("punct", ";");
                    this.optNl();
                    var fc = this.isP(";") ? null : this.expr();
                    this.expect("punct", ";");
                    this.optNl();
                    var step = this.isP(")") ? null : this.simpleStatement();
                    this.expect("punct", ")");
                    if (this.isP(";")) { this.p++; return {t: "for", init: init, cond: fc, step: step, body: {t: "block", list: []}}; }
                    return {t: "for", init: init, cond: fc, step: step, body: this.simpleOrBlock()};
                case "break": case "continue": case "next": case "nextfile":
                    this.p++;
                    this.endSimple();
                    return {t: tk.v};
                case "exit":
                    this.p++;
                    s = {t: "exit", e: this.atEndOfSimple() ? null : this.expr()};
                    this.endSimple();
                    return s;
                case "return":
                    this.p++;
                    if (!this.params) throw new AwkError("return used outside function context");
                    s = {t: "return", e: this.atEndOfSimple() ? null : this.expr()};
                    this.endSimple();
                    return s;
            }
        }
        if (tk.t === "punct" && tk.v === ";") { this.p++; return {t: "block", list: []}; }
        s = this.simpleStatement();
        this.endSimple();
        return s;
    };

    Parser.prototype.atEndOfSimple = function () {
        return this.isP(";") || this.isP("}") || this.is("nl") || this.is("eof");
    };

    Parser.prototype.simpleStatement = function () {
        var tk = this.peek();
        if (tk.t === "kw" && (tk.v === "print" || tk.v === "printf")) {
            this.p++;
            var args = [];
            this.noGt++;
            if (!this.atEndOfSimple() && !this.isP(">") && !this.isP(">>") && !this.isP("|")) {
                args.push(this.expr());
                while (this.isP(",")) { this.p++; this.optNl(); args.push(this.expr()); }
            }
            this.noGt--;
            if (args.length === 1 && args[0].t === "group") args = args[0].list;
            var st = {t: tk.v, args: args, redir: null, dest: null};
            if (this.isP(">") || this.isP(">>") || this.isP("|")) {
                st.redir = this.next().v;
                st.dest = this.concat();
            }
            if (tk.v === "printf" && !args.length) throw new AwkError("printf: no format");
            return st;
        }
        if (tk.t === "kw" && tk.v === "delete") {
            this.p++;
            var name = this.expect("name").v;
            if (this.isP("[")) {
                this.p++;
                var subs = this.exprList("]");
                return {t: "delete", arr: this.varNode(name), subs: subs};
            }
            return {t: "delete", arr: this.varNode(name), subs: null};
        }
        return {t: "expr", e: this.expr()};
    };

    Parser.prototype.exprList = function (close) {
        var list = [this.expr()];
        while (this.isP(",")) { this.p++; this.optNl(); list.push(this.expr()); }
        this.expect("punct", close);
        return list;
    };

    Parser.prototype.varNode = function (name) {
        if (this.params && has(this.params, name)) return {t: "var", name: name, local: true};
        return {t: "var", name: name, local: false};
    };

    // Expressions, lowest precedence first.
    Parser.prototype.expr = function () { return this.ternary(); };

    function isLvalue(n) { return n.t === "var" || n.t === "index" || n.t === "field"; }

    Parser.prototype.ternary = function () {
        var cond = this.or();
        if (this.isP("?")) {
            this.p++;
            this.optNl();
            var a = this.ternary();
            this.optNl();
            this.expect("punct", ":");
            this.optNl();
            var b = this.ternary();
            return {t: "cond", c: cond, a: a, b: b};
        }
        var tk = this.peek();
        if (tk.t === "punct" && /^(=|\+=|-=|\*=|\/=|%=|\^=|\*\*=)$/.test(tk.v) && isLvalue(cond)) {
            this.p++;
            this.optNl();
            var op = tk.v === "**=" ? "^=" : tk.v;
            return {t: "assign", op: op, l: cond, r: this.ternary()};
        }
        return cond;
    };
    Parser.prototype.or = function () {
        var l = this.and();
        while (this.isP("||")) { this.p++; this.optNl(); l = {t: "or", l: l, r: this.and()}; }
        return l;
    };
    Parser.prototype.and = function () {
        var l = this.inExpr();
        while (this.isP("&&")) { this.p++; this.optNl(); l = {t: "and", l: l, r: this.inExpr()}; }
        return l;
    };
    Parser.prototype.inExpr = function () {
        var l = this.match();
        while (!this.noIn && this.is("kw", "in")) {
            this.p++;
            var arr = this.expect("name").v;
            l = {t: "in", subs: l.t === "group" ? l.list : [l], arr: this.varNode(arr)};
        }
        return l;
    };
    Parser.prototype.match = function () {
        var l = this.compare();
        while (this.isP("~") || this.isP("!~")) {
            var neg = this.next().v === "!~";
            l = {t: "match", neg: neg, l: l, r: this.compare()};
        }
        return l;
    };
    Parser.prototype.compare = function () {
        var l = this.concat();
        while (true) {
            var tk = this.peek();
            if (tk.t === "punct" && (tk.v === "<" || tk.v === "<=" || tk.v === "==" || tk.v === "!=" || tk.v === ">=" ||
                (tk.v === ">" && !this.noGt))) {
                this.p++;
                l = {t: "cmp", op: tk.v, l: l, r: this.concat()};
                continue;
            }
            if (tk.t === "punct" && tk.v === "|" && this.is("kw", "getline", 1)) {
                this.p += 2;
                var target = this.optLvalue();
                l = {t: "getline", src: "cmd", cmd: l, target: target};
                continue;
            }
            return l;
        }
    };
    // Can the current token start an operand of an implicit concatenation?
    Parser.prototype.startsConcat = function () {
        var tk = this.peek();
        if (tk.t === "num" || tk.t === "str" || tk.t === "re" || tk.t === "name" || tk.t === "funcname" || tk.t === "builtin") return true;
        if (tk.t === "punct") return tk.v === "$" || tk.v === "(" || tk.v === "!" || tk.v === "-" || tk.v === "+" || tk.v === "++" || tk.v === "--";
        return false;
    };
    Parser.prototype.concat = function () {
        var l = this.additive();
        while (this.startsConcat() && !this.isP("-") && !this.isP("+") && !this.isP("!")) {
            if (this.is("kw", "in")) break;
            l = {t: "concat", l: l, r: this.additive()};
        }
        return l;
    };
    Parser.prototype.additive = function () {
        var l = this.multiplicative();
        while (this.isP("+") || this.isP("-")) {
            var op = this.next().v;
            l = {t: "bin", op: op, l: l, r: this.multiplicative()};
        }
        return l;
    };
    Parser.prototype.multiplicative = function () {
        var l = this.unary();
        while (this.isP("*") || this.isP("/") || this.isP("%")) {
            var op = this.next().v;
            l = {t: "bin", op: op, l: l, r: this.unary()};
        }
        return l;
    };
    Parser.prototype.unary = function () {
        if (this.isP("!")) { this.p++; return {t: "not", e: this.unary()}; }
        if (this.isP("-")) { this.p++; return {t: "neg", e: this.unary()}; }
        if (this.isP("+")) { this.p++; return {t: "pos", e: this.unary()}; }
        return this.power();
    };
    Parser.prototype.power = function () {
        var base = this.postfix();
        if (this.isP("^") || this.isP("**")) {
            this.p++;
            // right associative, and binds tighter than unary minus on its left
            var exp = this.isP("-") ? (this.p++, {t: "neg", e: this.power()}) : this.power();
            return {t: "bin", op: "^", l: base, r: exp};
        }
        return base;
    };
    Parser.prototype.postfix = function () {
        if (this.isP("++") || this.isP("--")) {
            var op = this.next().v, target = this.postfix();
            if (!isLvalue(target)) this.error("invalid operand of " + op);
            return {t: "incdec", op: op, pre: true, e: target};
        }
        var e = this.primary();
        if (isLvalue(e) && (this.isP("++") || this.isP("--"))) {
            return {t: "incdec", op: this.next().v, pre: false, e: e};
        }
        return e;
    };
    Parser.prototype.optLvalue = function () {
        if (this.isP("$")) { this.p++; return {t: "field", e: this.fieldOperand()}; }
        if (this.is("name")) {
            var name = this.next().v;
            if (this.isP("[")) { this.p++; return {t: "index", arr: this.varNode(name), subs: this.exprList("]")}; }
            return this.varNode(name);
        }
        return null;
    };
    // $ binds tighter than everything but grouping and ++/--: $i++ is ($i)++.
    Parser.prototype.fieldOperand = function () {
        if (this.isP("++") || this.isP("--")) {
            var op = this.next().v;
            return {t: "incdec", op: op, pre: true, e: this.primary()};
        }
        if (this.isP("-")) { this.p++; return {t: "neg", e: this.fieldOperand()}; }
        if (this.isP("$")) { this.p++; return {t: "field", e: this.fieldOperand()}; }
        return this.primary();
    };
    Parser.prototype.primary = function () {
        var tk = this.next(), args;
        switch (tk.t) {
            case "num": return {t: "num", v: tk.v};
            case "str": return {t: "str", v: tk.v};
            case "re": return {t: "re", src: tk.v, re: compileRegex(tk.v)};
            case "name":
                if (this.isP("[")) { this.p++; return {t: "index", arr: this.varNode(tk.v), subs: this.exprList("]")}; }
                return this.varNode(tk.v);
            case "funcname":
                this.expect("punct", "(");
                args = [];
                this.optNl();
                if (!this.isP(")")) {
                    var saveGt = this.noGt, saveIn = this.noIn;
                    this.noGt = 0;
                    this.noIn = 0;
                    args = this.exprList(")");
                    this.noGt = saveGt;
                    this.noIn = saveIn;
                } else this.p++;
                return {t: "call", name: tk.v, args: args, line: tk.line};
            case "builtin":
                if (!this.isP("(")) {
                    if (tk.v === "length") return {t: "builtin", name: "length", args: []};
                    this.error("missing ( after " + tk.v);
                }
                this.p++;
                this.optNl();
                var sGt = this.noGt, sIn = this.noIn;
                this.noGt = 0;
                this.noIn = 0;
                if (this.isP(")")) { this.p++; args = []; }
                else args = this.exprList(")");
                this.noGt = sGt;
                this.noIn = sIn;
                return {t: "builtin", name: tk.v, args: args};
            case "kw":
                if (tk.v === "getline") {
                    var target = this.optLvalue();
                    if (this.isP("<")) {
                        this.p++;
                        return {t: "getline", src: "file", file: this.postfix(), target: target};
                    }
                    return {t: "getline", src: "main", target: target};
                }
                break;
            case "punct":
                if (tk.v === "$") return {t: "field", e: this.fieldOperand()};
                if (tk.v === "(") {
                    var g = this.noGt, gi = this.noIn;
                    this.noGt = 0;
                    this.noIn = 0;
                    this.optNl();
                    var list = this.exprList(")");
                    this.noGt = g;
                    this.noIn = gi;
                    if (list.length > 1) {
                        if (!this.is("kw", "in") && !g) this.error("unexpected list");
                        return {t: "group", list: list};
                    }
                    return {t: "paren", e: list[0]};
                }
                if (tk.v === "-") return {t: "neg", e: this.unary()};
                if (tk.v === "+") return {t: "pos", e: this.unary()};
                if (tk.v === "!") return {t: "not", e: this.unary()};
                break;
        }
        this.p--;
        this.error();
    };

    // ── Regular expressions ─────────────────────────────────────────────────

    var regexCache = {};
    function compileRegex(src) {
        if (has(regexCache, src)) return regexCache[src];
        var re;
        try { re = new RegExp(src); }
        catch (e) { throw new AwkError("invalid regular expression /" + src + "/: " + U.errText(e)); }
        regexCache[src] = re;
        return re;
    }
    function globalRegex(re) {
        if (!re.__g) re.__g = new RegExp(re.source, "g");
        return re.__g;
    }

    // ── Values ──────────────────────────────────────────────────────────────

    // Text that came from input and looks like a number: compares as a number.
    function StrNum(s, n) { this.s = s; this.n = n; }
    StrNum.prototype.toString = function () { return this.s; };

    var NUM_RE = /^[ \t\n]*[-+]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?[ \t\n]*$/;
    var NUM_PREFIX = /^[ \t\n]*[-+]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/;

    function strnum(s) {
        s = s === undefined || s === null ? "" : String(s);
        return NUM_RE.test(s) ? new StrNum(s, parseFloat(s)) : s;
    }
    function isArray(v) { return v !== null && typeof v === "object" && v.__awkArray === true; }
    // An unset variable handed to a function: becomes an array in the caller
    // if the function uses it as one.
    function Pending(owner, name) { this.owner = owner; this.name = name; }
    function newArray() {
        var a = Object.create(null);
        Object.defineProperty(a, "__awkArray", {value: true, enumerable: false});
        return a;
    }
    function strToNum(s) {
        var m = NUM_PREFIX.exec(s);
        if (m) return parseFloat(m[0]);
        var t = s.replace(/^[ \t\n]+/, "").toLowerCase();
        if (/^[-+](inf|nan)/.test(t)) return t.charAt(1) === "i" ? (t.charAt(0) === "-" ? -Infinity : Infinity) : NaN;
        return 0;
    }

    // ── Interpreter ─────────────────────────────────────────────────────────

    var BREAK = 1, CONTINUE = 2, NEXT = 3, EXIT = 4, RETURN = 5, NEXTFILE = 6;

    function Awk(c, prog, operands) {
        this.c = c;
        this.prog = prog;
        this.g = Object.create(null);
        this.frames = [];
        this.record = "";
        this.fields = null;  // null until split: [ "$0", f1, f2, ... ]
        this.nf = 0;
        this.outputs = {};   // name -> {kind, text}
        this.readers = {};   // name -> {records, idx}
        this.exitCode = 0;
        this.retval = undefined;
        this.status = 0;
        this.steps = 0;
        this.rangeActive = [];
        this.prevSeed = 0;
        this.seed = 1;
        var g = this.g;
        g.FS = " "; g.OFS = " "; g.ORS = "\n"; g.RS = "\n"; g.NR = 0; g.FNR = 0; g.FILENAME = "";
        g.SUBSEP = String.fromCharCode(28); g.RSTART = 0; g.RLENGTH = -1; g.CONVFMT = "%.6g"; g.OFMT = "%.6g";
        var env = newArray(), sh = c.sh, name;
        for (name in sh.exported) if (has(sh.exported, name) && has(sh.vars, name)) env[name] = strnum(sh.vars[name]);
        g.ENVIRON = env;
        var argv = newArray();
        argv["0"] = "awk";
        for (var i = 0; i < operands.length; i++) argv[String(i + 1)] = strnum(operands[i]);
        g.ARGV = argv;
        g.ARGC = operands.length + 1;
        this.input = {argIdx: 1, records: null, idx: 0, usedFile: false, done: false};
    }

    // Park-Miller generator: the products stay exact in doubles.
    Awk.prototype.rand = function () {
        this.seed = (this.seed * 16807) % 2147483647;
        return (this.seed - 1) / 2147483646;
    };
    Awk.prototype.srandTo = function (seed) {
        var s = Math.abs(Math.floor(seed)) % 2147483647;
        this.seed = s === 0 ? 1 : s;
    };

    Awk.prototype.fail = function (msg) { throw new AwkError(msg); };

    Awk.prototype.numStr = function (n, fmt) {
        if (n === Math.floor(n) && Math.abs(n) < 1e16) return String(n);
        if (isNaN(n)) return n < 0 ? "-nan" : "nan";
        if (!isFinite(n)) return n < 0 ? "-inf" : "inf";
        return TS.format(fmt || this.g.CONVFMT, [String(n)], 0).text;
    };
    Awk.prototype.str = function (v) {
        if (v === undefined) return "";
        if (typeof v === "number") return this.numStr(v);
        if (typeof v === "string") return v;
        if (v instanceof StrNum) return v.s;
        if (isArray(v)) this.fail("attempt to use array in a scalar context");
        return String(v);
    };
    Awk.prototype.outStr = function (v) {
        return typeof v === "number" ? this.numStr(v, this.g.OFMT) : this.str(v);
    };
    Awk.prototype.num = function (v) {
        if (v === undefined) return 0;
        if (typeof v === "number") return v;
        if (v instanceof StrNum) return v.n;
        if (isArray(v)) this.fail("attempt to use array in a scalar context");
        return strToNum(String(v));
    };
    Awk.prototype.truthy = function (v) {
        if (v === undefined) return false;
        if (typeof v === "number") return v !== 0;
        if (v instanceof StrNum) return v.n !== 0;
        return this.str(v) !== "";
    };
    function numLike(v) { return v === undefined || typeof v === "number" || v instanceof StrNum; }

    Awk.prototype.compare = function (op, a, b) {
        var x, y;
        if (numLike(a) && numLike(b)) { x = this.num(a); y = this.num(b); }
        else { x = this.str(a); y = this.str(b); }
        switch (op) {
            case "<": return x < y;
            case "<=": return x <= y;
            case ">": return x > y;
            case ">=": return x >= y;
            case "==": return x === y;
            case "!=": return x !== y;
        }
    };

    // ── records and fields

    Awk.prototype.setRecord = function (text) {
        this.record = text;
        this.fields = null;
    };
    Awk.prototype.splitText = function (text, fs) {
        if (text === "") return [];
        var paragraph = this.str(this.g.RS) === "";
        if (fs === " ") return text.replace(/^[ \t\n]+|[ \t\n]+$/g, "").split(/[ \t\n]+/);
        if (fs === "") return text.split("");
        var re;
        if (fs.length === 1 && fs !== "\\") {
            if (!paragraph) return text.split(fs);
            re = new RegExp(U.regexEscape(fs) + "|\\n");
        } else {
            re = compileRegex(paragraph ? "(?:" + fs + ")|\\n" : fs);
        }
        return text.split(new RegExp(re.source, "g"));
    };
    Awk.prototype.ensureFields = function () {
        if (this.fields) return;
        var parts = this.splitText(this.record, this.str(this.g.FS));
        this.fields = [this.record];
        for (var i = 0; i < parts.length; i++) this.fields.push(strnum(parts[i]));
        this.nf = parts.length;
    };
    Awk.prototype.getField = function (i) {
        if (i < 0) this.fail("trying to access out of range field " + i);
        if (i === 0) return strnum(this.record);
        this.ensureFields();
        return i <= this.nf ? this.fields[i] : undefined;
    };
    Awk.prototype.rebuild = function () {
        var parts = [], ofs = this.str(this.g.OFS);
        for (var i = 1; i <= this.nf; i++) parts.push(this.str(this.fields[i]));
        this.record = parts.join(ofs);
        this.fields[0] = this.record;
    };
    Awk.prototype.setField = function (i, v) {
        if (i < 0) this.fail("trying to access out of range field " + i);
        if (i === 0) { this.setRecord(this.str(v)); return; }
        if (i > 100000) this.fail("field index " + i + " too large");
        this.ensureFields();
        while (this.nf < i) this.fields[++this.nf] = "";
        this.fields[i] = v;
        this.rebuild();
    };
    Awk.prototype.setNF = function (n) {
        n = Math.floor(this.num(n));
        if (n < 0) this.fail("NF set to negative value");
        this.ensureFields();
        while (this.nf < n) this.fields[++this.nf] = "";
        this.fields.length = n + 1;
        this.nf = n;
        this.rebuild();
    };

    // ── variables

    Awk.prototype.scope = function (node) {
        if (node.local) return this.frames[this.frames.length - 1];
        return this.g;
    };
    Awk.prototype.getVar = function (node) {
        if (!node.local && node.name === "NF") { this.ensureFields(); return this.nf; }
        var v = this.scope(node)[node.name];
        return v instanceof Pending ? undefined : v;
    };
    Awk.prototype.setVar = function (node, v) {
        if (!node.local && node.name === "NF") { this.setNF(v); return; }
        var s = this.scope(node), cur = s[node.name];
        if (isArray(cur)) this.fail("can't assign to " + node.name + "; it's an array name.");
        s[node.name] = v;
    };
    // The array a name refers to, created on first use.  An unset variable
    // passed to a function becomes an array in the caller when used as one.
    Awk.prototype.getArray = function (node) {
        var s = this.scope(node), v = s[node.name];
        if (isArray(v)) return v;
        if (v === undefined) { v = newArray(); s[node.name] = v; return v; }
        if (v instanceof Pending) {
            var arr = newArray();
            v.owner[v.name] = arr;
            s[node.name] = arr;
            return arr;
        }
        this.fail("can't use scalar " + node.name + " as array");
    };
    Awk.prototype.subscript = function (subs) {
        if (subs.length === 1) return this.str(this.ev(subs[0]));
        var parts = [];
        for (var i = 0; i < subs.length; i++) parts.push(this.str(this.ev(subs[i])));
        return parts.join(this.str(this.g.SUBSEP));
    };

    Awk.prototype.assignTo = function (node, v) {
        if (isArray(v)) this.fail("attempt to use array in a scalar context");
        switch (node.t) {
            case "var": this.setVar(node, v); break;
            case "field": this.setField(Math.floor(this.num(this.ev(node.e))), v); break;
            case "index": this.getArray(node.arr)[this.subscript(node.subs)] = v; break;
            case "paren": this.assignTo(node.e, v); break;
            default: this.fail("assignment to a non-variable");
        }
        if (node.t === "var" && !node.local) this.specialAssigned(node.name);
        return v;
    };
    Awk.prototype.specialAssigned = function (name) {
        if (name === "FS" || name === "RS") return;
        if (name === "NR" || name === "FNR") this.g[name] = this.num(this.g[name]);
    };
    Awk.prototype.lvalueGet = function (node) {
        switch (node.t) {
            case "var": return this.getVar(node);
            case "field": return this.getField(Math.floor(this.num(this.ev(node.e))));
            case "index":
                var arr = this.getArray(node.arr), k = this.subscript(node.subs);
                if (!has(arr, k)) arr[k] = undefined;
                return arr[k];
        }
    };

    // ── expressions

    Awk.prototype.regexOf = function (node) {
        if (node.t === "re") return node.re;
        return compileRegex(this.str(this.ev(node)));
    };

    Awk.prototype.arith = function (op, a, b) {
        switch (op) {
            case "+": return a + b;
            case "-": return a - b;
            case "*": return a * b;
            case "/": if (b === 0) this.fail("division by zero"); return a / b;
            case "%": if (b === 0) this.fail("division by zero in %"); return a % b;
            case "^": return Math.pow(a, b);
        }
    };

    Awk.prototype.ev = function (n) {
        var v, a, b;
        switch (n.t) {
            case "num": return n.v;
            case "str": return n.v;
            case "re": return n.re.test(this.record) ? 1 : 0;
            case "var": return this.getVar(n);
            case "field": return this.getField(Math.floor(this.num(this.ev(n.e))));
            case "index":
                var arr = this.getArray(n.arr), key = this.subscript(n.subs);
                if (!has(arr, key)) { arr[key] = undefined; return undefined; }
                return arr[key];
            case "paren": return this.ev(n.e);
            case "group": return this.str(this.ev(n.list[0]));
            case "assign":
                if (n.op === "=") return this.assignTo(n.l, this.ev(n.r));
                b = this.num(this.ev(n.r));
                a = this.num(this.lvalueGet(n.l));
                return this.assignTo(n.l, this.arith(n.op.charAt(0), a, b));
            case "cond": return this.truthy(this.ev(n.c)) ? this.ev(n.a) : this.ev(n.b);
            case "or": return this.truthy(this.ev(n.l)) || this.truthy(this.ev(n.r)) ? 1 : 0;
            case "and": return this.truthy(this.ev(n.l)) && this.truthy(this.ev(n.r)) ? 1 : 0;
            case "in":
                var target = this.getArray(n.arr);
                return has(target, this.subscript(n.subs)) ? 1 : 0;
            case "match":
                var re = this.regexOf(n.r), ok = re.test(this.str(this.ev(n.l)));
                return (n.neg ? !ok : ok) ? 1 : 0;
            case "cmp": return this.compare(n.op, this.ev(n.l), this.ev(n.r)) ? 1 : 0;
            case "concat": return this.str(this.ev(n.l)) + this.str(this.ev(n.r));
            case "bin": return this.arith(n.op, this.num(this.ev(n.l)), this.num(this.ev(n.r)));
            case "not": return this.truthy(this.ev(n.e)) ? 0 : 1;
            case "neg": return -this.num(this.ev(n.e));
            case "pos": return this.num(this.ev(n.e));
            case "incdec":
                var old = this.num(this.lvalueGet(n.e)), nv = n.op === "++" ? old + 1 : old - 1;
                this.assignTo(n.e, nv);
                return n.pre ? nv : old;
            case "call": return this.callUser(n);
            case "builtin": return this.builtin(n);
            case "getline": return this.getline(n);
        }
        this.fail("internal error: unknown node " + n.t);
    };

    // ── functions

    Awk.prototype.callUser = function (n) {
        var fn = this.prog.funcs[n.name];
        if (!fn) this.fail("calling undefined function " + n.name);
        if (n.args.length > fn.params.length) this.fail("function '" + n.name + "' called with more arguments than declared");
        if (this.frames.length >= 300) this.fail("function call nesting too deep");
        var frame = Object.create(null);
        for (var i = 0; i < fn.params.length; i++) {
            if (i >= n.args.length) { frame[fn.params[i]] = undefined; continue; }
            var arg = n.args[i];
            if (arg.t === "var") {
                var s = this.scope(arg), cur = s[arg.name];
                if (isArray(cur)) { frame[fn.params[i]] = cur; continue; }
                if (cur === undefined && !(arg.name === "NF" && !arg.local)) {
                    frame[fn.params[i]] = new Pending(s, arg.name);
                    continue;
                }
                if (cur instanceof Pending) { frame[fn.params[i]] = cur; continue; }
            }
            var val = this.ev(arg);
            frame[fn.params[i]] = val;
        }
        this.frames.push(frame);
        this.retval = undefined;
        try {
            var r = this.exec(fn.body);
            if (r === BREAK || r === CONTINUE) this.fail("break or continue outside a loop");
            if (r === NEXT || r === EXIT || r === NEXTFILE) throw {awkCtl: r};
        } finally {
            this.frames.pop();
        }
        var ret = this.retval;
        this.retval = undefined;
        return ret;
    };

    Awk.prototype.substr = function (s, m, n) {
        // POSIX rounding: characters from round(m) to round(m + n), 1-based
        var start = m, len = s.length;
        if (isNaN(start)) start = 1;
        var end;
        if (n === undefined) end = Infinity;
        else {
            if (isNaN(n)) return "";
            end = roundHalfEven(start) + roundHalfEven(n);
        }
        start = roundHalfEven(start);
        if (start < 1) start = 1;
        if (end > len + 1) end = len + 1;
        if (end <= start) return "";
        return s.substring(start - 1, end - 1);
    };
    function roundHalfEven(x) {
        if (!isFinite(x)) return x;
        var f = Math.floor(x), d = x - f;
        if (d > 0.5) return f + 1;
        if (d < 0.5) return f;
        return f % 2 === 0 ? f : f + 1;
    }

    // Replacement text of sub/gsub: & is the match, \& a literal &.
    function subReplacement(rep, matched) {
        var out = [];
        for (var i = 0; i < rep.length; i++) {
            var ch = rep.charAt(i);
            if (ch === "\\" && (rep.charAt(i + 1) === "&" || rep.charAt(i + 1) === "\\")) { out.push(rep.charAt(++i)); continue; }
            if (ch === "&") { out.push(matched); continue; }
            out.push(ch);
        }
        return out.join("");
    }

    Awk.prototype.builtin = function (n) {
        var a = n.args, self = this, s, re, target;
        function arg(i) { return self.ev(a[i]); }
        function need(lo, hi) {
            if (a.length < lo || a.length > hi) self.fail(n.name + ": wrong number of arguments");
        }
        switch (n.name) {
            case "length":
                if (!a.length) return this.record.length;
                need(1, 1);
                if (a[0].t === "var") {
                    var lv = this.scope(a[0])[a[0].name];
                    if (isArray(lv)) return Object.keys(lv).length;
                }
                return this.str(arg(0)).length;
            case "substr":
                need(2, 3);
                return this.substr(this.str(arg(0)), this.num(arg(1)), a.length > 2 ? this.num(arg(2)) : undefined);
            case "index":
                need(2, 2);
                return this.str(arg(0)).indexOf(this.str(arg(1))) + 1;
            case "split":
                need(2, 3);
                s = this.str(arg(0));
                if (a[1].t !== "var") this.fail("split: second argument is not an array");
                var arr = this.getArray(a[1]);
                for (var key in arr) if (has(arr, key)) delete arr[key];
                var parts;
                if (a.length > 2) {
                    if (a[2].t === "re") parts = s === "" ? [] : s.split(globalRegex(a[2].re));
                    else parts = this.splitText(s, this.str(arg(2)));
                } else parts = this.splitText(s, this.str(this.g.FS));
                for (var i = 0; i < parts.length; i++) arr[String(i + 1)] = strnum(parts[i]);
                return parts.length;
            case "sub": case "gsub":
                need(2, 3);
                re = this.regexOf(a[0]);
                var rep = this.str(arg(1));
                target = a.length > 2 ? a[2] : {t: "field", e: {t: "num", v: 0}};
                if (!isLvalue(target) && target.t !== "paren") {
                    // gawk allows a literal target and just counts
                    s = this.str(this.ev(target));
                } else s = this.str(this.lvalueGet(target));
                var count = 0, global = n.name === "gsub";
                var res = s.replace(globalRegex(re), function (m) {
                    if (!global && count > 0) return m;
                    count++;
                    return subReplacement(rep, m);
                });
                if (count && (isLvalue(target) || target.t === "paren")) this.assignTo(target, res);
                return count;
            case "match":
                need(2, 3);
                s = this.str(arg(0));
                re = this.regexOf(a[1]);
                var m = re.exec(s);
                if (a.length > 2) {
                    var ma = this.getArray(a[2]);
                    for (var mk in ma) if (has(ma, mk)) delete ma[mk];
                    if (m) for (var gi = 0; gi < m.length; gi++) if (m[gi] !== undefined) ma[String(gi)] = strnum(m[gi]);
                }
                this.g.RSTART = m ? m.index + 1 : 0;
                this.g.RLENGTH = m ? m[0].length : -1;
                return this.g.RSTART;
            case "sprintf":
                if (!a.length) this.fail("sprintf: no format");
                return this.sprintf(a);
            case "sin": need(1, 1); return Math.sin(this.num(arg(0)));
            case "cos": need(1, 1); return Math.cos(this.num(arg(0)));
            case "atan2": need(2, 2); return Math.atan2(this.num(arg(0)), this.num(arg(1)));
            case "exp": need(1, 1); return Math.exp(this.num(arg(0)));
            case "log": need(1, 1); return Math.log(this.num(arg(0)));
            case "sqrt": need(1, 1); return Math.sqrt(this.num(arg(0)));
            case "int": need(1, 1); var iv = this.num(arg(0)); return iv < 0 ? Math.ceil(iv) : Math.floor(iv);
            case "rand": need(0, 0); return this.rand();
            case "srand":
                need(0, 1);
                var prev = this.prevSeed;
                var seed = a.length ? this.num(arg(0)) : Math.floor(Date.now() / 1000);
                this.prevSeed = seed;
                this.srandTo(seed);
                return prev;
            case "tolower": need(1, 1); return this.str(arg(0)).toLowerCase();
            case "toupper": need(1, 1); return this.str(arg(0)).toUpperCase();
            case "systime": need(0, 0); return Math.floor(Date.now() / 1000);
            case "system":
                need(1, 1);
                this.flushAll();
                var c = this.c;
                return c.sh.runScript(this.str(arg(0)), [], "sh", {stdin: new TS.Reader(""), out: c.out, err: c.err, tty: false}, false);
            case "close":
                need(1, 2);
                return this.closeStream(this.str(arg(0)));
            case "fflush":
                return 0;
        }
        this.fail("unknown function " + n.name);
    };

    Awk.prototype.sprintf = function (args) {
        var fmt = this.str(this.ev(args[0])), vals = [], i;
        for (i = 1; i < args.length; i++) vals.push(this.ev(args[i]));
        // match each conversion to its value so %c and %d see awk values
        var re = /%([-+ 0#]*)(\*|[0-9]+)?(?:\.(\*|[0-9]+))?([a-zA-Z%])/g, m, vi = 0, strs = [];
        while ((m = re.exec(fmt)) !== null) {
            if (m[4] === "%") continue;
            if (m[2] === "*") strs.push(this.str(vals[vi++]));
            if (m[3] === "*") strs.push(this.str(vals[vi++]));
            var v = vals[vi++];
            if (m[4] === "c") {
                strs.push(typeof v === "number" ? String.fromCharCode(v) : this.str(v));
            } else if ("diouxX".indexOf(m[4]) >= 0) {
                var nv = this.num(v);
                strs.push(isFinite(nv) ? String(nv < 0 ? Math.ceil(nv) : Math.floor(nv)) : this.str(nv));
            } else if ("eEfFgG".indexOf(m[4]) >= 0) {
                strs.push(String(this.num(v)));
            } else strs.push(this.str(v));
        }
        // backslashes are already decoded by the lexer: keep them literal
        var out = TS.format(fmt.replace(/\\/g, "\\\\"), strs, 0);
        return out.text;
    };

    // ── input

    Awk.prototype.splitRecords = function (text) {
        var rs = this.str(this.g.RS);
        if (text === "") return [];
        if (rs === "\n") {
            var lines = text.split("\n");
            if (lines[lines.length - 1] === "") lines.pop();
            return lines;
        }
        if (rs === "") {
            var t = text.replace(/^\n+/, "").replace(/\n+$/, "");
            return t === "" ? [] : t.split(/\n\n+/);
        }
        var parts = rs.length === 1 ? text.split(rs) : text.split(new RegExp(compileRegex(rs).source, "g"));
        if (parts.length && parts[parts.length - 1] === "" || (rs.length === 1 && parts[parts.length - 1] === "\n")) {
            if (parts[parts.length - 1] === "\n") parts[parts.length - 1] = "";
            if (parts[parts.length - 1] === "") parts.pop();
        }
        return parts;
    };

    // The next record of the main input, or null at the end.
    Awk.prototype.nextMainRecord = function () {
        var inp = this.input, g = this.g;
        while (true) {
            if (inp.records && inp.idx < inp.records.length) return inp.records[inp.idx++];
            if (inp.done) return null;
            // open the next operand
            var argc = Math.floor(this.num(g.ARGC)), name = null;
            while (inp.argIdx < argc) {
                var raw = g.ARGV[String(inp.argIdx++)];
                var arg = this.str(raw);
                if (arg === "") continue;
                var asg = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
                if (asg) {
                    g[asg[1]] = strnum(TS.interpretEscapes(asg[2]).text);
                    continue;
                }
                name = arg;
                break;
            }
            if (name === null) {
                if (inp.usedFile) { inp.done = true; return null; }
                name = "-";
            }
            inp.usedFile = true;
            var text;
            try { text = U.readInput(this.c, name); }
            catch (e) {
                this.c.warn("cannot open \"" + name + "\": " + U.errText(e).replace(/^.*: /, ""));
                this.status = 2;
                inp.records = [];
                inp.idx = 0;
                continue;
            }
            g.FILENAME = name === "-" ? "" : name;
            g.FNR = 0;
            inp.records = this.splitRecords(text);
            inp.idx = 0;
        }
    };

    Awk.prototype.readMain = function () {
        var rec = this.nextMainRecord();
        if (rec === null) return false;
        this.g.NR = this.num(this.g.NR) + 1;
        this.g.FNR = this.num(this.g.FNR) + 1;
        this.setRecord(rec);
        if ((this.g.NR % 500) === 0) this.c.checkInterrupt();
        return true;
    };

    Awk.prototype.getline = function (n) {
        var rec;
        if (n.src === "main") {
            rec = this.nextMainRecord();
            if (rec === null) return 0;
            this.g.NR = this.num(this.g.NR) + 1;
            this.g.FNR = this.num(this.g.FNR) + 1;
        } else {
            var key = n.src === "file" ? this.str(this.ev(n.file)) : this.str(this.ev(n.cmd));
            var rd = this.readers[key];
            if (!rd) {
                var text;
                if (n.src === "file") {
                    try { text = key === "-" || key === "/dev/stdin" ? (this.c.stdin ? this.c.stdin.readAll() : "") : U.readInput(this.c, key); }
                    catch (e) { return -1; }
                } else {
                    this.flushAll();
                    var buf = [], c = this.c;
                    c.sh.runScript(key, [], "sh", {stdin: new TS.Reader(""), out: function (s) { buf.push(s); }, err: c.err, tty: false}, false);
                    text = buf.join("");
                }
                rd = this.readers[key] = {records: this.splitRecords(text), idx: 0};
            }
            if (rd.idx >= rd.records.length) return 0;
            rec = rd.records[rd.idx++];
            if (n.src === "cmd" && !n.target) this.g.NR = this.num(this.g.NR) + 1;
        }
        if (n.target) this.assignTo(n.target, strnum(rec));
        else this.setRecord(rec);
        return 1;
    };

    // ── output

    Awk.prototype.write = function (st, text) {
        if (!st.redir) { this.c.out(text); return; }
        var dest = this.str(this.ev(st.dest));
        if (st.redir !== "|" && (dest === "/dev/stdout" || dest === "-")) { this.c.out(text); return; }
        if (st.redir !== "|" && dest === "/dev/stderr") { this.c.err(text); return; }
        var o = this.outputs[dest];
        if (!o) {
            o = this.outputs[dest] = {kind: st.redir, parts: [], size: 0};
            if (st.redir !== "|") {
                var path = this.c.resolve(dest);
                if (this.c.isDir(path)) this.fail("can't redirect to `" + dest + "': Is a directory");
                o.path = path;
                if (st.redir === ">>") o.prefix = this.c.fileExists(path) ? this.c.fs.readFile(path) : "";
                else o.prefix = "";
                // create the file now, so it exists even if nothing is printed
                this.c.fs.writeFile(path, o.prefix);
            }
        }
        o.parts.push(text);
        o.size += text.length;
    };
    Awk.prototype.closeStream = function (name) {
        var r = -1;
        if (has(this.readers, name)) { delete this.readers[name]; r = 0; }
        if (has(this.outputs, name)) { r = this.flushStream(name); delete this.outputs[name]; }
        return r;
    };
    Awk.prototype.flushStream = function (name) {
        var o = this.outputs[name], text = o.parts.join(""), c = this.c;
        o.parts = [];
        if (o.kind === "|") {
            return c.sh.runScript(name, [], "sh", {stdin: new TS.Reader(text), out: c.out, err: c.err, tty: false}, false);
        }
        o.prefix += text;
        c.fs.writeFile(o.path, o.prefix);
        return 0;
    };
    Awk.prototype.flushAll = function () {
        for (var name in this.outputs) {
            if (!has(this.outputs, name)) continue;
            if (this.outputs[name].kind === "|") continue;
            if (this.outputs[name].parts.length) this.flushStream(name);
        }
    };
    Awk.prototype.closeAll = function () {
        var names = Object.keys(this.outputs);
        for (var i = 0; i < names.length; i++) {
            if (has(this.outputs, names[i])) { this.flushStream(names[i]); delete this.outputs[names[i]]; }
        }
    };

    // ── statements

    Awk.prototype.tick = function () {
        if (++this.steps % 2000 === 0) this.c.checkInterrupt();
    };

    Awk.prototype.exec = function (s) {
        var r, i;
        switch (s.t) {
            case "block":
                for (i = 0; i < s.list.length; i++) {
                    r = this.exec(s.list[i]);
                    if (r) return r;
                }
                return 0;
            case "expr": this.ev(s.e); return 0;
            case "print":
                var parts = [];
                if (!s.args.length) parts.push(this.record);
                else for (i = 0; i < s.args.length; i++) parts.push(this.outStr(this.ev(s.args[i])));
                this.write(s, parts.join(this.str(this.g.OFS)) + this.str(this.g.ORS));
                return 0;
            case "printf":
                this.write(s, this.sprintf(s.args));
                return 0;
            case "if":
                if (this.truthy(this.ev(s.cond))) return this.exec(s.then);
                return s.els ? this.exec(s.els) : 0;
            case "while":
                while (this.truthy(this.ev(s.cond))) {
                    this.tick();
                    r = this.exec(s.body);
                    if (r === BREAK) break;
                    if (r === CONTINUE) continue;
                    if (r) return r;
                }
                return 0;
            case "do":
                do {
                    this.tick();
                    r = this.exec(s.body);
                    if (r === BREAK) break;
                    if (r && r !== CONTINUE) return r;
                } while (this.truthy(this.ev(s.cond)));
                return 0;
            case "for":
                if (s.init) this.exec(s.init);
                while (!s.cond || this.truthy(this.ev(s.cond))) {
                    this.tick();
                    r = this.exec(s.body);
                    if (r === BREAK) break;
                    if (r && r !== CONTINUE) return r;
                    if (s.step) this.exec(s.step);
                }
                return 0;
            case "forin":
                var arr = this.getArray(s.arr), keys = Object.keys(arr);
                for (i = 0; i < keys.length; i++) {
                    if (!has(arr, keys[i])) continue;
                    this.tick();
                    this.assignTo(s.v, strnum(keys[i]));
                    r = this.exec(s.body);
                    if (r === BREAK) break;
                    if (r && r !== CONTINUE) return r;
                }
                return 0;
            case "break": return BREAK;
            case "continue": return CONTINUE;
            case "next": return NEXT;
            case "nextfile": return NEXTFILE;
            case "exit":
                if (s.e) this.exitCode = Math.floor(this.num(this.ev(s.e))) & 255;
                return EXIT;
            case "return":
                this.retval = s.e ? this.ev(s.e) : undefined;
                return RETURN;
            case "delete":
                var target = this.getArray(s.arr);
                if (!s.subs) { for (var k in target) if (has(target, k)) delete target[k]; }
                else delete target[this.subscript(s.subs)];
                return 0;
        }
        this.fail("internal error: unknown statement " + s.t);
    };

    // A control signal from inside a function call (next/exit) unwinds to here.
    Awk.prototype.execTop = function (s) {
        try {
            return this.exec(s);
        } catch (e) {
            if (e && e.awkCtl) return e.awkCtl;
            throw e;
        }
    };

    Awk.prototype.run = function () {
        var prog = this.prog, i, r;
        var exiting = false;
        for (i = 0; i < prog.begin.length && !exiting; i++) {
            r = this.execTop(prog.begin[i]);
            if (r === EXIT) exiting = true;
            else if (r === NEXT || r === NEXTFILE) this.fail("next used in BEGIN action");
        }
        if (!exiting && (prog.rules.length || prog.end.length)) {
            mainLoop:
            while (this.readMain()) {
                for (var k = 0; k < prog.rules.length; k++) {
                    var rule = prog.rules[k], matched;
                    if (!rule.pattern) matched = true;
                    else if (!rule.pattern2) matched = this.truthy(this.ev(rule.pattern));
                    else if (this.rangeActive[k]) {
                        matched = true;
                        if (this.truthy(this.ev(rule.pattern2))) this.rangeActive[k] = false;
                    } else if (this.truthy(this.ev(rule.pattern))) {
                        matched = true;
                        this.rangeActive[k] = !this.truthy(this.ev(rule.pattern2));
                    } else matched = false;
                    if (!matched) continue;
                    if (!rule.action) { this.c.out(this.record + this.str(this.g.ORS)); continue; }
                    r = this.execTop(rule.action);
                    if (r === NEXT) continue mainLoop;
                    if (r === NEXTFILE) { this.input.records = null; continue mainLoop; }
                    if (r === EXIT) { exiting = true; break mainLoop; }
                }
            }
        }
        for (i = 0; i < prog.end.length; i++) {
            r = this.execTop(prog.end[i]);
            if (r === EXIT) break;
            if (r === NEXT || r === NEXTFILE) this.fail("next used in END action");
        }
        this.closeAll();
        return this.exitCode || this.status;
    };

    TS.applet("awk", "[-F SEP] [-v VAR=VALUE]... 'PROGRAM' | -f FILE [FILE]...", "pattern scanning and processing language", function (c) {
        var args = c.args, k = 0, fs = null, assigns = [], progText = null, progFiles = [];
        while (k < args.length) {
            var a = args[k];
            if (a === "--") { k++; break; }
            if (a === "-" || a.charAt(0) !== "-") break;
            if (a === "-F" || a === "-v" || a === "-f") {
                if (k + 1 >= args.length) throw new TS.ShellError("option requires an argument -- '" + a.charAt(1) + "'", 2);
                var val = args[k + 1];
                if (a === "-F") fs = val;
                else if (a === "-v") assigns.push(val);
                else progFiles.push(val);
                k += 2;
                continue;
            }
            if (/^-F./.test(a)) fs = a.substring(2);
            else if (/^-v./.test(a)) assigns.push(a.substring(2));
            else if (/^-f./.test(a)) progFiles.push(a.substring(2));
            else throw new TS.ShellError("invalid option -- '" + a.substring(1) + "'", 2);
            k++;
        }
        if (progFiles.length) {
            var texts = [];
            for (var f = 0; f < progFiles.length; f++) texts.push(U.readInput(c, progFiles[f]));
            progText = texts.join("\n");
        } else {
            if (k >= args.length) throw new TS.ShellError("usage: awk [-F SEP] [-v VAR=VALUE] 'PROGRAM' [FILE]...", 2);
            progText = args[k++];
        }
        var prog;
        try { prog = new Parser(lex(progText)).program(); }
        catch (e) {
            if (e instanceof AwkError) throw new TS.ShellError(e.message, 2);
            throw e;
        }
        var awk = new Awk(c, prog, args.slice(k));
        if (fs !== null) awk.g.FS = fs === "t" ? "\t" : TS.interpretEscapes(fs).text;
        for (var i = 0; i < assigns.length; i++) {
            var m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(assigns[i]);
            if (!m) throw new TS.ShellError("invalid -v argument '" + assigns[i] + "'", 2);
            awk.g[m[1]] = strnum(TS.interpretEscapes(m[2]).text);
        }
        try {
            return awk.run();
        } catch (e2) {
            try { awk.closeAll(); } catch (ignored) { /* the first error wins */ }
            if (e2 instanceof AwkError) throw new TS.ShellError(e2.message, 2);
            throw e2;
        }
    });

})(TermShell);
