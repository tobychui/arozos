/*
    Vector Studio - a small XML reader

    Reads SVG files the same way in the browser and in Node, without ever
    handing untrusted markup to the page. Elements are
        { tag, attrs, kids }     kids: elements and strings
    with prefixes removed from element names. Attributes of the namespaces
    the app cares about keep a fixed prefix (vs:, xlink:, xml:) whatever the
    file calls them; others keep their own.
*/

export const VS_NS = "urn:arozos:vector-studio:1";
const FIXED = { [VS_NS]: "vs", "http://www.w3.org/1999/xlink": "xlink", "http://www.w3.org/XML/1998/namespace": "xml" };
const ENT = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00a0" };
const MAX_DEPTH = 300, MAX_NODES = 600000, MAX_ENTITY = 100000;

export function parseXml(text) {
    text = String(text).replace(/^\uFEFF/, "");
    const entities = Object.create(null);
    let grown = 0;

    function decode(s, depth) {
        if (s.indexOf("&") < 0) { return s; }
        return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[\w.:-]+);/g, function (all, n) {
            if (n[0] === "#") {
                const c = n[1] === "x" ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10);
                return c > 0 && c <= 0x10FFFF && !(c >= 0xD800 && c < 0xE000) ? String.fromCodePoint(c) : "";
            }
            if (Object.prototype.hasOwnProperty.call(ENT, n)) { return ENT[n]; }
            if (n in entities && (depth || 0) < 4) {
                const v = decode(entities[n], (depth || 0) + 1);
                grown += v.length;
                if (grown > MAX_ENTITY) { throw new Error("The file expands too many entities"); }
                return v;
            }
            return all;
        });
    }

    const root = { tag: "#root", attrs: {}, kids: [], ns: {} }, stack = [root];
    let i = 0, count = 0;
    const n = text.length;
    function addText(s) {
        if (s && stack.length > 1) { stack[stack.length - 1].kids.push(s); }
    }
    while (i < n) {
        const lt = text.indexOf("<", i);
        if (lt < 0) { addText(decode(text.slice(i))); break; }
        if (lt > i) { addText(decode(text.slice(i, lt))); }
        if (text.startsWith("<!--", lt)) {
            const e = text.indexOf("-->", lt + 4);
            i = e < 0 ? n : e + 3;
        } else if (text.startsWith("<![CDATA[", lt)) {
            const e = text.indexOf("]]>", lt + 9);
            addText(text.slice(lt + 9, e < 0 ? n : e));
            i = e < 0 ? n : e + 3;
        } else if (text.startsWith("<!DOCTYPE", lt) || text.startsWith("<!doctype", lt)) {
            let e = text.indexOf(">", lt), b = text.indexOf("[", lt);
            if (b >= 0 && (e < 0 || b < e)) {
                const c = text.indexOf("]", b);
                const body = text.slice(b + 1, c < 0 ? n : c), re = /<!ENTITY\s+([\w.:-]+)\s+(?:"([^"]*)"|'([^']*)')\s*>/g;
                let m;
                while ((m = re.exec(body))) { entities[m[1]] = m[2] === undefined ? m[3] : m[2]; }
                e = c < 0 ? -1 : text.indexOf(">", c);
            }
            i = e < 0 ? n : e + 1;
        } else if (text[lt + 1] === "?" || text[lt + 1] === "!") {
            const e = text.indexOf(">", lt);
            i = e < 0 ? n : e + 1;
        } else if (text[lt + 1] === "/") {
            const e = text.indexOf(">", lt), name = text.slice(lt + 2, e < 0 ? n : e).trim();
            // close up to the matching element; stray end tags are ignored
            for (let k = stack.length - 1; k > 0; k--) {
                if (stack[k].full === name) { stack.length = k; break; }
            }
            i = e < 0 ? n : e + 1;
        } else {
            const re = /<([^\s/>]+)/y;
            re.lastIndex = lt;
            const m = re.exec(text);
            if (!m) { addText("<"); i = lt + 1; continue; }
            if (++count > MAX_NODES) { throw new Error("The file has too many elements"); }
            const parent = stack[stack.length - 1], raw = [], at = /\s*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
            i = re.lastIndex;
            let ns = parent.ns;
            for (;;) {
                at.lastIndex = i;
                const q = at.exec(text);
                if (!q) { break; }
                i = at.lastIndex;
                const v = decode((q[2] !== undefined ? q[2] : q[3] !== undefined ? q[3] : q[4]) || "");
                if (q[1] === "xmlns" || q[1].startsWith("xmlns:")) {
                    if (ns === parent.ns) { ns = Object.assign({}, ns); }
                    ns[q[1] === "xmlns" ? "" : q[1].slice(6)] = v;
                } else { raw.push([q[1], v]); }
            }
            const tail = /\s*(\/?)>/y;
            tail.lastIndex = i;
            const t = tail.exec(text);
            i = t ? tail.lastIndex : Math.max(i, (text.indexOf(">", i) + 1) || n);
            const el = { tag: m[1].replace(/^.*:/, ""), full: m[1], attrs: Object.create(null), kids: [], ns: ns };
            const pre = m[1].indexOf(":") > 0 ? m[1].slice(0, m[1].indexOf(":")) : "";
            el.space = ns[pre] || "";
            raw.forEach(function (r) {
                const c = r[0].indexOf(":");
                if (c > 0) {
                    const p = r[0].slice(0, c), uri = p === "xml" ? "http://www.w3.org/XML/1998/namespace" : ns[p];
                    el.attrs[(FIXED[uri] || (p === "vs" ? "other-vs" : p)) + ":" + r[0].slice(c + 1)] = r[1];
                } else { el.attrs[r[0]] = r[1]; }
            });
            parent.kids.push(el);
            if (!t || !t[1]) {
                stack.push(el);
                if (stack.length > MAX_DEPTH) { throw new Error("The file is nested too deeply"); }
            }
        }
    }
    const el = root.kids.filter(function (k) { return typeof k !== "string"; })[0];
    if (!el) { throw new Error("This is not an XML file"); }
    return el;
}

export function elements(el) { return el.kids.filter(function (k) { return typeof k !== "string"; }); }

export function textContent(el) {
    return el.kids.map(function (k) { return typeof k === "string" ? k : textContent(k); }).join("");
}

// a short fingerprint of what an element draws; works on elements read
// from a file and on the ones made by core/render.js
export function fingerprint(el) {
    let a = 0x811c9dc5, b = 0x1234567;
    const add = function (s) {
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            a = Math.imul(a ^ c, 16777619) >>> 0;
            b = (Math.imul(b, 31) + c) >>> 0;
        }
    };
    const go = function (e, top) {
        if (typeof e === "string") { add("t" + e); return; }
        add("<" + e.tag);
        Object.keys(e.attrs).sort().forEach(function (k) {
            if (/^(vs:|xml:|id$)/.test(k) || (top && /^(transform|opacity|style|display|filter)$/.test(k))) { return; }
            // names of definitions may be changed by other programs
            add(k + "=" + String(e.attrs[k]).replace(/url\([^)]*\)/g, "url()"));
        });
        e.kids.forEach(function (k) { if (typeof k !== "string" || k.trim()) { go(k); } });
        add(">");
    };
    go(el, true);
    return a.toString(36) + b.toString(36);
}
