/*
    Vector Studio - type

    A text object holds
        kind    "point" (grows with its text), "area" (wraps in w x h) or
                "path" (runs along node.path, starting at node.off)
        m       matrix from its own space to the document
        align   left, center, right or justify
        style   the style of the whole text
        runs    [{ t, s }]: pieces of text; s holds what differs from style
    In its own space, the first baseline of point type starts at 0, 0 and
    the box of area type has its top left corner there.

    The layout is made here, not by the browser, so that the screen, the
    saved files, outlines and the caret all agree. Widths come from the
    function given to setMeasure (a canvas in the app).
*/

import { pointAtLength, subLength, emptyBox, addPt, mapBox } from "./geom.js";

export const STYLE = { font: "Arial", size: 24, weight: 400, italic: 0, lead: 0, track: 0, base: 0, under: 0, strike: 0 };

let measureFn = function (text, st) {
    return { w: text.length * st.size * 0.5, asc: st.size * 0.8, desc: st.size * 0.2 };
};
let cache = new Map();

export function setMeasure(fn) { measureFn = fn; cache = new Map(); }
export function clearMeasure() { cache = new Map(); }

function measure(text, st) {
    const key = st.font + "|" + st.size + "|" + st.weight + "|" + (st.italic ? 1 : 0) + "|" + text;
    let r = cache.get(key);
    if (!r) {
        r = measureFn(text, st);
        if (cache.size > 8000) { cache = new Map(); }
        cache.set(key, r);
    }
    return r;
}

export function widthOf(text, st) {
    return text ? measure(text, st).w + st.track / 1000 * st.size * Array.from(text).length : 0;
}

const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/;
export function fontStack(name) {
    const n = String(name || "Arial").replace(/["\\;{}<>]/g, "");
    if (GENERIC.test(n)) { return n; }
    const tail = /mono|courier|consol/i.test(n) ? "monospace" : /serif|times|georgia|garamond|ming|song|mincho/i.test(n) && !/sans/i.test(n) ? "serif" : "sans-serif";
    return "'" + n.replace(/'/g, "") + "', " + tail;
}

/* ---------- the text and its runs ---------- */

export function textOf(node) { return node.runs.map(function (r) { return r.t; }).join(""); }

export function runStyle(node, run) { return Object.assign({}, STYLE, node.style, run && run.s); }

export function styleAt(node, index) {
    let at = 0;
    for (let i = 0; i < node.runs.length; i++) {
        at += node.runs[i].t.length;
        if (index < at) { return runStyle(node, node.runs[i]); }
    }
    return runStyle(node, node.runs[node.runs.length - 1]);
}

function same(a, b) { return JSON.stringify(a || {}) === JSON.stringify(b || {}); }

export function tidyRuns(node) {
    const out = [];
    node.runs.forEach(function (r) {
        const s = {};
        Object.keys(r.s || {}).sort().forEach(function (k) {
            const base = k in node.style ? node.style[k] : STYLE[k];
            if (r.s[k] !== undefined && !(k !== "fill" && r.s[k] === base)) { s[k] = r.s[k]; }
        });
        const has = Object.keys(s).length > 0, l = out[out.length - 1];
        if (!r.t && node.runs.length > 1) { return; }
        if (l && same(l.s, has ? s : undefined)) { l.t += r.t; return; }
        out.push(has ? { t: r.t, s: s } : { t: r.t });
    });
    node.runs = out.length ? out : [{ t: "" }];
}

// cut the runs so that a and b fall between runs; returns the run range
function cutRuns(node, a, b) {
    [a, b].forEach(function (p) {
        let at = 0;
        for (let i = 0; i < node.runs.length; i++) {
            const r = node.runs[i];
            if (p > at && p < at + r.t.length) {
                node.runs.splice(i, 1, Object.assign({}, r, { t: r.t.slice(0, p - at) }), Object.assign({}, r, { t: r.t.slice(p - at) }));
                break;
            }
            at += r.t.length;
        }
    });
    let at = 0;
    const range = [];
    node.runs.forEach(function (r) {
        if (r.t.length && at >= a && at + r.t.length <= b) { range.push(r); }
        at += r.t.length;
    });
    return range;
}

export function styleRange(node, a, b, patch) {
    if (a <= 0 && b >= textOf(node).length) {
        Object.keys(patch).forEach(function (k) {
            if (k !== "fill") { node.style[k] = patch[k]; } else { node.fill = patch.fill; }
            node.runs.forEach(function (r) { if (r.s) { delete r.s[k]; } });
        });
    } else {
        cutRuns(node, a, b).forEach(function (r) { r.s = Object.assign({}, r.s, patch); });
    }
    tidyRuns(node);
}

// replace a..b by new text in the style before it
export function replaceText(node, a, b, text) {
    let at = 0, done = false;
    const out = [];
    const src = node.runs.length ? node.runs : [{ t: "" }];
    src.forEach(function (r, i) {
        const s = at, e = at + r.t.length, last = i === src.length - 1;
        at = e;
        let t = r.t.slice(0, Math.max(0, Math.min(r.t.length, a - s)));
        const tail = r.t.slice(Math.max(0, Math.min(r.t.length, b - s)));
        if (!done && ((a > s && a <= e) || (a === s && s === 0) || last)) { t += text; done = true; }
        out.push(r.s ? { t: t + tail, s: r.s } : { t: t + tail });
    });
    node.runs = out;
    tidyRuns(node);
}

/* ---------- layout ---------- */

const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const NO_START = /[\u3001\u3002\uFF0C\uFF01\uFF1F\uFF1A\uFF1B\uFF09\u300D\u300F\u3011\u3015!),.:;?\]}]/;

// a line is broken into words; each may span several styles
function wordsOf(text) {
    const out = [];
    let cur = "";
    Array.from(text).forEach(function (ch) {
        const l = cur.slice(-1);
        const cut = cur && ((/\s/.test(l) && !/\s/.test(ch)) || (CJK.test(ch) && !NO_START.test(ch)) ||
            (CJK.test(l) && !/\s/.test(ch) && !NO_START.test(ch)) || (l === "-" && !/\s/.test(ch)));
        if (cut) { out.push(cur); cur = ""; }
        cur += ch;
    });
    if (cur) { out.push(cur); }
    return out;
}

export function layoutText(node) {
    if (node._lay) { return node._lay; }
    const lay = node.kind === "path" && node.path ? layoutOnPath(node) : layoutLines(node);
    Object.defineProperty(node, "_lay", { value: lay, enumerable: false, configurable: true, writable: true });
    return lay;
}

function layoutLines(node) {
    const text = textOf(node), styles = [];
    let at = 0;
    node.runs.forEach(function (r) { styles.push({ a: at, b: at + r.t.length, st: runStyle(node, r), fill: r.s && r.s.fill }); at += r.t.length; });
    function pieces(a, b) {
        const out = [];
        styles.forEach(function (s) {
            const x = Math.max(a, s.a), y = Math.min(b, s.b);
            if (y > x) { out.push({ start: x, text: text.slice(x, y), st: s.st, fill: s.fill }); }
        });
        return out;
    }
    function width(a, b) { return pieces(a, b).reduce(function (w, p) { return w + widthOf(p.text, p.st); }, 0); }
    const wrap = node.kind === "area", W = node.w || 0;
    const lines = [];
    let start = 0;
    text.split("\n").forEach(function (para) {
        const end = start + para.length;
        if (!wrap || width(start, end) <= W + 1e-6) { lines.push({ start: start, end: end, last: true }); }
        else {
            let a = start, b = start;
            wordsOf(para).forEach(function (word) {
                const next = b + word.length, solid = next - (/\s+$/.exec(word) || [""])[0].length;
                if (b > a && width(a, solid) > W + 1e-6) {
                    lines.push({ start: a, end: b, last: false });
                    a = b;
                }
                // a word wider than the box is broken anywhere
                while (width(a, solid) > W + 1e-6 && solid - a > 1) {
                    let k = a + 1;
                    while (k < solid && width(a, k + 1) <= W + 1e-6) { k++; }
                    if (k >= solid) { break; }
                    lines.push({ start: a, end: k, last: false });
                    a = k;
                }
                b = next;
            });
            lines.push({ start: a, end: end, last: true });
        }
        start = end + 1;
    });
    let y = 0;
    const box = emptyBox();
    lines.forEach(function (l, i) {
        const list = pieces(l.start, l.end);
        let asc = 0, desc = 0, lead = 0;
        (list.length ? list : [{ st: styleAt(node, l.start), text: "" }]).forEach(function (p) {
            const m = measure("x", p.st);
            asc = Math.max(asc, m.asc + Math.max(0, p.st.base));
            desc = Math.max(desc, m.desc);
            lead = Math.max(lead, p.st.lead || p.st.size * 1.2);
        });
        l.asc = asc;
        l.desc = desc;
        y = i === 0 ? (wrap ? asc : 0) : y + lead;
        l.y = y;
        const trail = (/\s+$/.exec(text.slice(l.start, l.end)) || [""])[0].length;
        const inkW = width(l.start, l.end - trail);
        let x = 0;
        if (node.align === "center") { x = (wrap ? W / 2 : 0) - inkW / 2; }
        else if (node.align === "right") { x = (wrap ? W : 0) - inkW; }
        l.x = x;
        l.w = inkW;
        const gaps = node.align === "justify" && wrap && !l.last ? (text.slice(l.start, l.end - trail).match(/ /g) || []).length : 0;
        const extra = gaps ? (W - inkW) / gaps : 0;
        l.parts = [];
        list.forEach(function (p) {
            const words = extra ? p.text.split(/(?<= )/) : [p.text];
            let s = p.start;
            words.forEach(function (t) {
                const w = widthOf(t, p.st);
                l.parts.push({ start: s, text: t, st: p.st, fill: p.fill, x: x, w: w });
                s += t.length;
                x += w + (extra && / $/.test(t) && s <= l.end - trail ? extra : 0);
            });
        });
        if (extra) { l.w = W; }
        addPt(box, l.x, l.y - asc);
        addPt(box, l.x + l.w, l.y + desc);
        l.over = wrap && node.h > 0 && l.y + desc > node.h + 0.5;
    });
    if (wrap) { box.x0 = 0; box.y0 = 0; box.x1 = W; box.y1 = node.h || box.y1; }
    return { lines: lines, box: box, over: lines.some(function (l) { return l.over; }) };
}

function layoutOnPath(node) {
    const sub = node.path[0], total = sub ? subLength(sub) : 0, box = emptyBox(), glyphs = [];
    let full = 0, idx = 0;
    const chars = [];
    node.runs.forEach(function (r) {
        const st = runStyle(node, r);
        Array.from(r.t).forEach(function (ch) {
            const w = ch === "\n" ? 0 : widthOf(ch, st);
            chars.push({ ch: ch, w: w, st: st, fill: r.s && r.s.fill, i: idx });
            idx += ch.length;
            full += w;
        });
    });
    let at = node.off || 0;
    if (node.align === "center") { at -= full / 2; } else if (node.align === "right") { at -= full; }
    const from = at;
    chars.forEach(function (c) {
        const mid = at + c.w / 2, shown = c.ch !== "\n" && (sub.closed ? mid - from <= total : mid >= 0 && mid <= total);
        const p = pointAtLength(sub, sub.closed && total ? ((mid % total) + total) % total : Math.max(0, Math.min(total, mid)));
        if (p) {
            const g = {
                ch: c.ch, st: c.st, fill: c.fill, i: c.i, w: c.w, tx: p.tx, ty: p.ty, shown: shown,
                x: p.x - p.tx * c.w / 2 + p.ty * c.st.base, y: p.y - p.ty * c.w / 2 - p.tx * c.st.base
            };
            glyphs.push(g);
            if (shown) {
                [[0, -0.85], [c.w / c.st.size, -0.85], [c.w / c.st.size, 0.25], [0, 0.25]].forEach(function (q) {
                    const u = q[0] * c.st.size, v = q[1] * c.st.size;
                    addPt(box, g.x + g.tx * u - g.ty * v, g.y + g.ty * u + g.tx * v);
                });
            }
        }
        at += c.w;
    });
    if (!(box.x1 >= box.x0) && sub && sub.pts.length) { addPt(box, sub.pts[0].x, sub.pts[0].y); }
    return { glyphs: glyphs, box: box, lines: [], over: glyphs.some(function (g) { return !g.shown && g.ch !== "\n"; }), end: at };
}

export function textBox(node) {
    const b = layoutText(node).box;
    return b.x1 >= b.x0 ? mapBox(node.m, b) : mapBox(node.m, { x0: 0, y0: -node.style.size, x1: 0, y1: 0 });
}

/* ---------- caret ---------- */

// where the caret stands before character index: { x, y, h, tx, ty } in text space
export function caretAt(node, index) {
    const lay = layoutText(node), text = textOf(node);
    if (lay.glyphs) {
        const g = lay.glyphs.filter(function (q) { return q.i >= index; })[0], l = lay.glyphs[lay.glyphs.length - 1];
        const st = styleAt(node, Math.max(0, index - 1));
        if (g) { return { x: g.x, y: g.y, tx: g.tx, ty: g.ty, asc: st.size * 0.85, desc: st.size * 0.2 }; }
        if (l) { return { x: l.x + l.tx * l.w, y: l.y + l.ty * l.w, tx: l.tx, ty: l.ty, asc: st.size * 0.85, desc: st.size * 0.2 }; }
        const p = pointAtLength(node.path[0], node.off || 0) || { x: 0, y: 0, tx: 1, ty: 0 };
        return { x: p.x, y: p.y, tx: p.tx, ty: p.ty, asc: st.size * 0.85, desc: st.size * 0.2 };
    }
    let line = lay.lines[lay.lines.length - 1];
    for (let i = 0; i < lay.lines.length; i++) {
        const l = lay.lines[i], next = lay.lines[i + 1];
        if (index < l.end || (index === l.end && (l.last || !next))) { line = l; break; }
    }
    let x = line.x;
    line.parts.forEach(function (p) {
        if (index > p.start) { x = p.x + widthOf(p.text.slice(0, index - p.start), p.st); }
        if (index === p.start + p.text.length) { x = p.x + p.w; }
    });
    line.parts.forEach(function (p) { if (index === p.start && p.start > line.start) { x = p.x; } });
    return { x: x, y: line.y, tx: 1, ty: 0, asc: line.asc, desc: line.desc, line: lay.lines.indexOf(line), len: text.length };
}

// the character index nearest to a point in text space
export function indexAt(node, x, y) {
    const lay = layoutText(node);
    if (lay.glyphs) {
        let best = 0, bd = Infinity;
        lay.glyphs.forEach(function (g) {
            [[g.x, g.y, g.i], [g.x + g.tx * g.w, g.y + g.ty * g.w, g.i + g.ch.length]].forEach(function (c) {
                const d = Math.hypot(c[0] - x, c[1] - y);
                if (d < bd) { bd = d; best = c[2]; }
            });
        });
        return best;
    }
    let line = lay.lines[0];
    lay.lines.forEach(function (l) { if (y > l.y - l.asc) { line = l; } });
    let best = line.start, bd = Math.abs(x - line.x);
    line.parts.forEach(function (p) {
        let i = p.start;
        Array.from(p.text).forEach(function (ch) {
            i += ch.length;
            const d = Math.abs(p.x + widthOf(p.text.slice(0, i - p.start), p.st) - x);
            if (d < bd) { bd = d; best = i; }
        });
    });
    // the end of a wrapped line is the start of the next one
    if (best === line.end && !line.last && best > line.start) { best -= 1; }
    return best;
}

// boxes covering a..b in text space: [{ x, y, w, h, tx, ty }]
export function rangeBoxes(node, a, b) {
    const lay = layoutText(node), out = [];
    if (lay.glyphs) {
        lay.glyphs.forEach(function (g) {
            if (g.i >= a && g.i < b) { out.push({ x: g.x, y: g.y, w: g.w, asc: g.st.size * 0.85, desc: g.st.size * 0.2, tx: g.tx, ty: g.ty }); }
        });
        return out;
    }
    lay.lines.forEach(function (l) {
        if (b <= l.start || a > l.end) { return; }
        let x0 = null, x1 = null;
        l.parts.forEach(function (p) {
            const s = Math.max(a, p.start), e = Math.min(b, p.start + p.text.length);
            if (e <= s) { return; }
            const u = p.x + widthOf(p.text.slice(0, s - p.start), p.st), v = p.x + widthOf(p.text.slice(0, e - p.start), p.st);
            if (x0 === null || u < x0) { x0 = u; }
            if (x1 === null || v > x1) { x1 = v; }
        });
        if (x0 === null) { x0 = l.x + (a >= l.end ? l.w : 0); x1 = x0; }
        if (b > l.end) { x1 += l.asc * 0.3; }
        out.push({ x: x0, y: l.y, w: x1 - x0, asc: l.asc, desc: l.desc, tx: 1, ty: 0 });
    });
    return out;
}

// how much of the text fits an area (for the overflow mark and Fit Box)
export function neededHeight(node) {
    const l = layoutText(node).lines;
    return l.length ? l[l.length - 1].y + l[l.length - 1].desc : 0;
}

