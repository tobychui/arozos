/*
    Agents: Markdown

    Markdown.render(text) returns a document fragment. It is built from DOM
    nodes and text, never from HTML strings: what a model writes is not to be
    trusted, and HTML in it is shown as text.

    Covers what models use: headings, lists, tables, quotes, code, links,
    emphasis and rules.
*/

var Markdown = (function () {

    // ── Inline

    var INLINE = new RegExp([
        "(`+)([\\s\\S]*?[^`])\\1(?!`)",                          // 1,2 code
        "\\\\([\\\\`*_{}\\[\\]()#+\\-.!|~>])",                    // 3 escape
        "!?\\[((?:[^\\[\\]]|\\[[^\\[\\]]*\\])*)\\]\\(\\s*<?((?:[^\\s()<>]|\\([^\\s()]*\\))*)>?(?:\\s+\"[^\"]*\")?\\s*\\)",  // 4,5 link
        "\\*\\*(?=\\S)([\\s\\S]*?\\S)\\*\\*(?!\\*)",             // 6 bold
        "\\b__(?=\\S)([\\s\\S]*?\\S)__\\b",                      // 7 bold
        "~~(?=\\S)([\\s\\S]*?\\S)~~",                            // 8 strike
        "\\*(?=[^\\s*])((?:[^*]|\\*\\*[^*]*\\*\\*)*?[^\\s*])\\*(?!\\*)",   // 9 italic
        "\\b_(?=[^\\s_])([^_]*?[^\\s_])_\\b",                    // 10 italic
        "(https?:\\/\\/[^\\s<>\"'`]*[^\\s<>\"'`.,;:!?)\\]}*_])", // 11 address
        "<br\\s*\\/?>( )?"                                       // 12
    ].join("|"), "g");

    function inline(text, into, depth) {
        var last = 0, m, re = new RegExp(INLINE.source, "g");
        depth = depth || 0;
        while ((m = re.exec(text))) {
            if (m.index > last) into.appendChild(document.createTextNode(text.substring(last, m.index)));
            last = re.lastIndex;
            if (m[2] !== undefined) into.appendChild(el("code", null, m[2].replace(/^ (.*\S.*) $/, "$1")));
            else if (m[3] !== undefined) into.appendChild(document.createTextNode(m[3]));
            else if (m[4] !== undefined) into.appendChild(link(m[4], m[5], depth));
            else if (m[6] !== undefined || m[7] !== undefined) into.appendChild(nested("strong", m[6] || m[7], depth));
            else if (m[8] !== undefined) into.appendChild(nested("del", m[8], depth));
            else if (m[9] !== undefined || m[10] !== undefined) into.appendChild(nested("em", m[9] || m[10], depth));
            else if (m[11] !== undefined) into.appendChild(link(m[11], m[11], 9));
            else into.appendChild(el("br"));
        }
        if (last < text.length) into.appendChild(document.createTextNode(text.substring(last)));
        return into;
    }

    function nested(tag, text, depth) {
        var node = el(tag);
        return depth > 6 ? (node.textContent = text, node) : inline(text, node, depth + 1);
    }

    function link(text, target, depth) {
        // Files on the server open in the File Manager
        if (/^[a-z0-9_-]+:\/(?!\/)/i.test(target) && !/^(javascript|data|vbscript|file|mailto):/i.test(target)) {
            var path = target;
            try { path = decodeURIComponent(target); } catch (e) { /* as it is */ }
            return el("a", {href: "#", title: path, onclick: function (ev) { ev.preventDefault(); openServerPath(path); }}, text || path);
        }
        if (!/^(https?:\/\/|mailto:)/i.test(target)) return document.createTextNode(text === target ? text : text + " (" + target + ")");
        var a = el("a", {href: target, target: "_blank", rel: "noopener noreferrer", title: target});
        if (depth > 6) a.textContent = text; else inline(text || target, a, 9);
        return a;
    }

    // ── Blocks

    var FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/;
    var ITEM = /^( *)([-*+]|\d{1,9}[.)])(?: +(.*)|)$/;
    var RULE = /^ {0,3}([-*_])( *\1){2,} *$/;

    function render(text) {
        var out = document.createDocumentFragment();
        blocks(String(text || "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), out, 0);
        return out;
    }

    function blocks(lines, into, depth) {
        var i = 0, para = [];
        function flush() {
            if (para.length) into.appendChild(inline(para.join("\n"), el("p")));
            para = [];
        }
        while (i < lines.length) {
            var line = lines[i], m;
            if (!line.trim()) { flush(); i++; continue; }
            if ((m = FENCE.exec(line))) {
                flush();
                var code = [], close = new RegExp("^ {0,3}" + m[2].charAt(0) + "{" + m[2].length + ",} *$");
                for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i].replace(new RegExp("^ {0," + m[1].length + "}"), ""));
                i++;
                into.appendChild(codeBlock(code.join("\n"), m[3].trim().split(/\s+/)[0]));
                continue;
            }
            if ((m = /^ {0,3}(#{1,6}) +(.*?)( +#+)?$/.exec(line))) {
                flush();
                into.appendChild(inline(m[2], el("h" + Math.min(6, m[1].length + 1))));
                i++;
                continue;
            }
            if (RULE.test(line)) { flush(); into.appendChild(el("hr")); i++; continue; }
            if (/^ {0,3}>/.test(line)) {
                flush();
                var quote = [];
                while (i < lines.length && (/^ {0,3}>/.test(lines[i]) || (lines[i].trim() && quote.length))) {
                    quote.push(lines[i].replace(/^ {0,3}> ?/, ""));
                    i++;
                }
                var q = el("blockquote");
                if (depth < 8) blocks(quote, q, depth + 1); else q.textContent = quote.join("\n");
                into.appendChild(q);
                continue;
            }
            if (line.indexOf("|") >= 0 && i + 1 < lines.length && /^[ |:\-]*-[ |:\-]*$/.test(lines[i + 1]) && lines[i + 1].indexOf("|") >= 0) {
                flush();
                i = table(lines, i, into);
                continue;
            }
            if ((m = ITEM.exec(line)) && !(para.length && (!m[3] || /^\d/.test(m[2]) && !/^1[.)]/.test(m[2])))) {
                flush();
                i = list(lines, i, into, depth);
                continue;
            }
            para.push(line.trim());
            i++;
        }
        flush();
    }

    function list(lines, i, into, depth) {
        var first = ITEM.exec(lines[i]), base = first[1].length, ordered = /\d/.test(first[2]);
        var node = el(ordered ? "ol" : "ul"), start = parseInt(first[2], 10);
        if (ordered && start !== 1) node.setAttribute("start", start);
        while (i < lines.length) {
            var m = ITEM.exec(lines[i]);
            if (!m || RULE.test(lines[i]) || m[1].length > base + 1 || m[1].length < base || /\d/.test(m[2]) !== ordered) break;
            var indent = m[1].length + m[2].length + 1, content = [m[3] || ""];
            i++;
            while (i < lines.length) {
                if (!lines[i].trim()) {
                    // a blank line belongs to the item when more of it follows
                    var k = i + 1;
                    while (k < lines.length && !lines[k].trim()) k++;
                    if (k < lines.length && /^ */.exec(lines[k])[0].length > base + 1) { content.push(""); i++; continue; }
                    break;
                }
                var lead = /^ */.exec(lines[i])[0].length;
                if (lead <= base + 1 && (ITEM.test(lines[i]) || FENCE.test(lines[i]) || /^#{1,6} |^>/.test(lines[i].trim()))) break;
                if (lead < base + 2 && !content[content.length - 1]) break;
                content.push(lines[i].substring(Math.min(lead, indent)));
                i++;
            }
            var li = el("li"), task = /^\[([ xX])\] +(.*)$/.exec(content[0]);
            if (task) {
                li.className = "task";
                li.appendChild(el("input", {type: "checkbox", disabled: true, checked: task[1] !== " "}));
                content[0] = task[2];
            }
            var holder = el("div");
            if (depth < 8) blocks(content, holder, depth + 1); else holder.textContent = content.join("\n");
            // a short item needs no paragraph
            if (holder.firstChild && holder.firstChild.nodeName === "P" && holder.querySelectorAll("p").length === holder.querySelectorAll("li p").length + 1) {
                var p = holder.firstChild;
                while (p.firstChild) li.appendChild(p.firstChild);
                holder.removeChild(p);
            }
            while (holder.firstChild) li.appendChild(holder.firstChild);
            node.appendChild(li);
            // blank lines between items
            var next = i;
            while (next < lines.length && !lines[next].trim()) next++;
            var n = next < lines.length ? ITEM.exec(lines[next]) : null;
            if (next > i && n && n[1].length >= base && n[1].length <= base + 1 && /\d/.test(n[2]) === ordered) i = next;
        }
        into.appendChild(node);
        return i;
    }

    function cells(line) {
        var out = [""], code = false;
        line = line.trim().replace(/^\|/, "").replace(/\|$/, "");
        for (var i = 0; i < line.length; i++) {
            var c = line.charAt(i);
            if (c === "\\" && line.charAt(i + 1) === "|") { out[out.length - 1] += "|"; i++; continue; }
            if (c === "`") code = !code;
            if (c === "|" && !code) out.push(""); else out[out.length - 1] += c;
        }
        return out.map(function (s) { return s.trim(); });
    }

    function table(lines, i, into) {
        var head = cells(lines[i]), align = cells(lines[i + 1]).map(function (a) {
            return /^:.*:$/.test(a) ? "center" : /:$/.test(a) ? "right" : "";
        });
        function row(tag, values) {
            return el("tr", null, head.map(function (h, k) {
                return inline(values[k] || "", el(tag, align[k] ? {style: "text-align:" + align[k]} : null));
            }));
        }
        var body = el("tbody");
        for (i += 2; i < lines.length && lines[i].trim() && lines[i].indexOf("|") >= 0; i++) body.appendChild(row("td", cells(lines[i])));
        into.appendChild(el("div.table", null, el("table", null, [el("thead", null, row("th", head)), body])));
        return i;
    }

    // ── Code

    function codeBlock(code, lang) {
        var pre = el("pre", null, highlight(code, lang));
        return el("div.code", null, [
            el("div.code-head", null, [el("span", null, lang || "text"), copyButton(function () { return code; })]),
            pre
        ]);
    }

    var WORDS = ("var let const function return if else for while do switch case break continue new this typeof instanceof in of " +
        "try catch finally throw class extends import export from default async await yield null undefined true false " +
        "def elif lambda pass None True False with as and or not is raise except print self " +
        "func package type struct interface map chan go defer range nil string int bool byte error " +
        "then fi done esac echo cd local public private static void SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE TABLE " +
        "select where insert update delete create table and").split(" ");
    var KEYWORDS = {};
    WORDS.forEach(function (w) { KEYWORDS[w] = true; });

    // Colours comments, strings, numbers and keywords; good enough for the
    // languages that share these.
    function highlight(code, lang) {
        var out = el("code");
        lang = String(lang || "").toLowerCase();
        if (!lang || /^(text|txt|plain|plaintext|output|console|md|markdown|csv|log)$/.test(lang) || code.length > 60000) {
            out.textContent = code;
            return out;
        }
        var hash = /^(sh|bash|shell|ash|zsh|py|python|yaml|yml|toml|ini|rb|ruby|perl|dockerfile|makefile|r|conf)$/.test(lang);
        var markup = /^(html|xml|svg|vue)$/.test(lang);
        var re = new RegExp([
            markup ? "(<!--[\\s\\S]*?-->)" : hash ? "((?:^|(?<=\\s))#.*)" : /^(sql|lua)$/.test(lang) ? "(--.*|\\/\\*[\\s\\S]*?\\*\\/)" : "(\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/)",
            "(\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|`(?:\\\\.|[^`\\\\])*`)",
            "(\\b\\d[\\w.]*\\b)",
            "([A-Za-z_$][\\w$]*)"
        ].join("|"), "gm");
        var last = 0, m;
        while ((m = re.exec(code))) {
            var kind = m[1] !== undefined ? "c" : m[2] !== undefined ? "s" : m[3] !== undefined ? "n" : KEYWORDS.hasOwnProperty(m[4]) && !markup ? "k" : "";
            if (!kind) continue;
            if (m.index > last) out.appendChild(document.createTextNode(code.substring(last, m.index)));
            out.appendChild(el("span.hl-" + kind, null, m[0]));
            last = re.lastIndex;
        }
        out.appendChild(document.createTextNode(code.substring(last)));
        return out;
    }

    return {render: render, highlight: highlight, codeBlock: codeBlock};
})();

function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    // plain HTTP on a local network has no clipboard API
    return new Promise(function (resolve, reject) {
        var t = el("textarea", {value: text, style: "position:fixed;opacity:0"});
        document.body.appendChild(t);
        t.select();
        var ok = document.execCommand("copy");
        t.remove();
        if (ok) resolve(); else reject(new Error("copying was refused"));
    });
}

function copyButton(getText) {
    var b = el("button.quiet", {type: "button", title: T("Copy"), "aria-label": T("Copy"), onclick: function () {
        copyText(getText()).then(function () {
            clear(b).appendChild(icon("check"));
            setTimeout(function () { clear(b).appendChild(icon("copy")); }, 1500);
        }, function () { toast(T("Could not copy")); });
    }}, icon("copy"));
    return b;
}
