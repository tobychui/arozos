/*
    Photo Studio - setting and drawing text

    text = { s, m, aa, vert, box, warp, runs, paras }
        m     [a, b, c, d, tx, ty] text space -> pixels of the layer
        box   null for text at a point (its first base line starts at 0, 0),
              or [x, y, w, h]
        runs  [{ n, font, size, color, bold, italic, under, strike, track,
              lead, hs, vs, base, caps, pos }], n characters each
        paras [{ n, align, first, start, end, before, after, auto }]

    layout(text) gives lines of chunks: a chunk is a word (or a space, or one
    CJK character) in one style with the place of each of its characters.
*/

import { cssFont } from "./fonts.js";
import { Raster } from "../core/raster.js";
import { warp } from "../core/transform.js";

const cv = document.createElement("canvas"), cx = cv.getContext("2d");
const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/, NOSTART = /[\u3001\u3002\uff0c\uff0e\uff1a\uff1b\uff1f\uff01\u300d\u300f\uff09\u3009\u300b\u3011\u2019\u201d\u30fc,.;:!?)\]}]/;

const widths = new Map(), metrics = new Map();
function places(font, s) {
    const key = font + "|" + s;
    let w = widths.get(key);
    if (!w) { if (widths.size > 6000) { widths.clear(); } cx.font = font; w = [0]; for (let i = 1; i <= s.length; i++) { w.push(cx.measureText(s.slice(0, i)).width); } widths.set(key, w); }
    return w;
}
export function forgetWidths() { widths.clear(); metrics.clear(); }
function heights(ps, bold, italic) { const key = ps + bold + italic; let m = metrics.get(key); if (!m) { cx.font = cssFont(ps, 200, bold, italic); const q = cx.measureText("d"), p = cx.measureText("Hgp"); m = { a: q.actualBoundingBoxAscent / 200 || 0.75, fa: (p.fontBoundingBoxAscent || 180) / 200, fd: (p.fontBoundingBoxDescent || 44) / 200 }; metrics.set(key, m); } return m; }

const RUN = { font: "ArialMT", size: 12, color: [0, 0, 0], bold: false, italic: false, under: false, strike: false, track: 0, lead: 0, hs: 100, vs: 100, base: 0, caps: "", pos: "" }, PARA = { align: "left", first: 0, start: 0, end: 0, before: 0, after: 0, auto: 1.2, hyph: false };
export function newText(o) { return Object.assign({ s: "", m: [1, 0, 0, 1, 0, 0], aa: "sharp", vert: false, box: null, warp: null, runs: [Object.assign({ n: 0 }, RUN)], paras: [Object.assign({ n: 0 }, PARA)] }, o); }
// the list and the place inside it of a character
export function spanAt(list, i) { let p = 0; for (let k = 0; k < list.length; k++) { if (i < p + list[k].n || k === list.length - 1) { return { k: k, from: p, r: list[k] }; } p += list[k].n; } return { k: 0, from: 0, r: list[0] }; }

export function layout(t) {
    const lines = [], box = t.box, vert = t.vert, avail = box ? (vert ? box[3] : box[2]) : Infinity, s = t.s;
    let pos = 0, at = 0, first = true, wide = 0, lost = false;
    const paragraphs = s.split("\n");
    paragraphs.forEach(function (ps, pi) {
        const start = pos, para = Object.assign({}, PARA, spanAt(t.paras, start).r), chunks = [];
        // words in one style
        let i = 0;
        while (i < ps.length) {
            const q = spanAt(t.runs, start + i), run = Object.assign({}, RUN, q.r), end = Math.min(ps.length, Math.max(i + 1, q.from + q.r.n - start)), c = ps[i];
            let j = i + 1, small = false;
            const low = function (x) { return run.caps === "small" && x !== x.toUpperCase() && x.toUpperCase().length === 1; };
            if (/\s/.test(c)) { /* a space stands alone */ } else if (WIDE.test(c)) { while (j < end && NOSTART.test(ps[j])) { j++; } } else { small = low(c); while (j < end && !/\s/.test(ps[j]) && !WIDE.test(ps[j]) && low(ps[j]) === small && j - i < 60) { j++; if (ps[j - 1] === "-") { break; } } }
            // both halves of a character outside of the basic plane
            if (j < ps.length && /[\ud800-\udbff]/.test(ps[j - 1])) { j++; }
            const size = run.size * (run.pos ? 0.583 : 1) * (small ? 0.7 : 1), raw = ps.slice(i, j), txt = (run.caps ? Array.from(raw, function (x) { const u = x.toUpperCase(); return u.length === x.length ? u : x; }).join("") : raw).replace(/[\t\v]/g, " "), font = cssFont(run.font, size, run.bold, run.italic), hs = run.hs / 100, up = vert && WIDE.test(c);
            const p = places(font, txt).map(function (v, k) { return (up ? k * size : v * hs) + k * run.track / 1000 * run.size; });
            chunks.push({ i: start + i, t: txt, run: run, size: size, font: font, p: p, w: p[p.length - 1], sp: /\s/.test(c), brk: ps[i] === "\v", wide: WIDE.test(c), up: up, x: 0 });
            i = j;
        }
        // lines
        let k = 0, head = true;
        do {
            const indent = para.start + (head ? para.first : 0), room = avail - indent - para.end, l = { from: k < chunks.length ? chunks[k].i : start + ps.length, chunks: [], w: 0, para: para, indent: indent, last: false, pi: pi };
            let w = 0, good = -1;
            while (k < chunks.length) {
                const c = chunks[k];
                if (c.brk) { l.chunks.push(c); k++; good = -2; break; }
                if (!c.sp && w + c.w > room + 0.01 && l.chunks.length) {
                    if (good >= 0) { const back = l.chunks.length - good; l.chunks.length = good; k -= back; }
                    break;
                }
                if (c.w > room && !c.sp && c.t.length > 1 && !l.chunks.length && isFinite(room)) {
                    // a word that is longer than the line
                    let n = 1;
                    while (n < c.t.length && c.p[n + 1] <= room) { n++; }
                    const cut = function (a, b) { return Object.assign({}, c, { i: c.i + a, t: c.t.slice(a, b), p: c.p.slice(a, b + 1).map(function (v) { return v - c.p[a]; }), w: c.p[b] - c.p[a] }); };
                    chunks.splice(k, 1, cut(0, n), cut(n, c.t.length));
                    continue;
                }
                l.chunks.push(c);
                w += c.w;
                k++;
                const n = chunks[k];
                if (n && (c.sp || c.wide || n.wide || /-$/.test(c.t))) { good = l.chunks.length; }
            }
            l.last = k >= chunks.length || good === -2;
            const e = l.chunks[l.chunks.length - 1];
            l.to = e ? e.i + e.t.length : l.from;
            // spaces at the end take no room
            let n = l.chunks.length;
            while (n && l.chunks[n - 1].sp) { n--; }
            l.w = l.chunks.slice(0, n).reduce(function (a, c) { return a + c.w; }, 0);
            const rl = l.chunks.length ? l.chunks : [{ run: Object.assign({}, RUN, spanAt(t.runs, Math.max(0, l.from - (l.from === s.length ? 1 : 0))).r), size: 0 }];
            l.lead = Math.max.apply(null, rl.map(function (c) { return c.run.lead || c.run.size * para.auto; }));
            l.size = Math.max.apply(null, rl.map(function (c) { return c.run.size; }));
            l.asc = Math.max.apply(null, rl.map(function (c) { return heights(c.run.font, c.run.bold, c.run.italic).a * c.run.size * c.run.vs / 100; }));
            l.fa = Math.max.apply(null, rl.map(function (c) { return heights(c.run.font, c.run.bold, c.run.italic).fa * c.run.size; }));
            l.fd = Math.max.apply(null, rl.map(function (c) { return heights(c.run.font, c.run.bold, c.run.italic).fd * c.run.size; }));
            if (first) { at = box ? (vert ? l.size / 2 : l.asc) : 0; first = false; } else { at += l.lead; }
            if (head && lines.length) { at += para.before; }
            // sideways
            const al = para.align, free = isFinite(avail) ? room - l.w : 0;
            let x = isFinite(avail) ? indent + (al === "center" || (al === "jcenter" && l.last) ? free / 2 : al === "right" || (al === "jright" && l.last) ? free : 0) : (al === "center" || al === "jcenter" ? -l.w / 2 : al === "right" || al === "jright" ? -l.w : 0) + indent;
            const just = isFinite(avail) && free > 0 && (al === "jall" || (/^j/.test(al) && !l.last));
            const gaps = just ? l.chunks.slice(0, n).filter(function (c) { return c.sp; }).length : 0, each = just && (gaps || n > 1) ? free / (gaps || n - 1) : 0;
            l.chunks.forEach(function (c, ci) { c.x = x; x += c.w + (just && ci < n && (gaps ? c.sp : ci < n - 1) ? each : 0); });
            l.x = l.chunks.length ? l.chunks[0].x : x;
            l.end = x;
            l.at = at;
            wide = Math.max(wide, l.w + indent);
            if (box && (vert ? at + l.size / 2 > box[2] + 0.5 : at + l.fd * 0.4 > box[3] + 0.5)) { l.out = true; if (l.chunks.length) { lost = true; } }
            lines.push(l);
            head = false;
        } while (k < chunks.length);
        at += para.after;
        pos += ps.length + 1;
    });
    // from "along the line, line by line" to x and y
    const ox = box ? box[0] : 0, oy = box ? box[1] : 0;
    const lay = { lines: lines, vert: vert, lost: lost, place: vert ? function (u, v) { return [ox + (box ? box[2] : 0) - v, oy + u]; } : function (u, v) { return [ox + u, oy + v]; } };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    lines.forEach(function (l) { if (l.out) { return; } const a = vert ? lay.place(l.x, l.at + l.size * 0.6) : lay.place(l.x, l.at - l.fa), b = vert ? lay.place(l.end, l.at - l.size * 0.6) : lay.place(l.end, l.at + l.fd); x0 = Math.min(x0, a[0], b[0]); y0 = Math.min(y0, a[1], b[1]); x1 = Math.max(x1, a[0], b[0]); y1 = Math.max(y1, a[1], b[1]); });
    lay.box = x1 >= x0 ? { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) } : { x: ox, y: oy, w: 1, h: 1 };
    if (box) { lay.area = { x: box[0], y: box[1], w: box[2], h: box[3] }; }
    return lay;
}

function draw(c, lay, color) {
    c.textBaseline = "alphabetic";
    lay.lines.forEach(function (l) {
        if (l.out) { return; }
        l.chunks.forEach(function (k) {
            const r = k.run, col = "rgb(" + (color || r.color).map(Math.round).join(",") + ")", shift = (r.pos === "sup" ? r.size * 0.333 : r.pos === "sub" ? -r.size * 0.333 : 0) + r.base;
            c.fillStyle = col;
            c.font = k.font;
            c.save();
            const o = lay.place(k.x, l.at);
            c.translate(o[0], o[1]);
            if (lay.vert) {
                if (k.up) {
                    // CJK characters stand upright, one below the other, centred
                    c.textAlign = "center";
                    c.translate(shift, 0);
                    c.scale(r.hs / 100, r.vs / 100);
                    Array.from(k.t).forEach(function (ch, i) { const punct = /[\u3001\u3002\uff0c\uff0e]/.test(ch), long = /[\u30fc\u2014\u2026\uff08\uff09\u300c\u300d\u300e\u300f\u3008-\u3011]/.test(ch); c.save(); c.translate(0, (k.p[i] + k.size * 0.88) * 100 / r.vs); if (long) { c.translate(0, -k.size * 0.38); c.rotate(Math.PI / 2); c.fillText(ch, 0, k.size * 0.38); } else { c.fillText(ch, punct ? k.size * 0.55 : 0, punct ? -k.size * 0.55 : 0); } c.restore(); });
                    c.textAlign = "left";
                } else { c.rotate(Math.PI / 2); c.translate(0, k.size * 0.35 - shift); words(c, k, r); }
            } else { c.translate(0, -shift); words(c, k, r); }
            c.restore();
            if ((r.under || r.strike) && !lay.vert) { const w = Math.max(1, r.size / 16), a = lay.place(k.x, l.at); c.fillStyle = col; if (r.under) { c.fillRect(a[0], a[1] + r.size * 0.11 - shift, k.w + 0.3, w); } if (r.strike) { c.fillRect(a[0], a[1] - r.size * 0.29 - shift, k.w + 0.3, w); } }
        });
    });
}
function words(c, k, r) {
    c.scale(r.hs / 100, r.vs / 100);
    if (!r.track) { c.fillText(k.t, 0, 0); return; }
    // spaced letters are drawn one at a time
    const l = Array.from(k.t);
    let i = 0;
    l.forEach(function (ch) { c.fillText(ch, k.p[i] * 100 / r.hs, 0); i += ch.length; });
}

/* ---------- pictures of text ---------- */

const mat = function (m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; };
export { mat };
export function invert(m) { const d = m[0] * m[3] - m[1] * m[2] || 1e-9; return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d]; }
/*
    renderText(text, max, clip) -> Raster in the pixels of the layer. clip is a
    rectangle outside of which nothing is needed.
*/
export function renderText(t, max, clip) {
    const lay = layout(t), out = new Raster(4, max);
    if (!t.s.replace(/\s/g, "")) { return out; }
    const pad = Math.max.apply(null, t.runs.map(function (r) { return r.size; })) * 0.5, b = { x: lay.box.x - pad, y: lay.box.y - pad * 0.6, w: lay.box.w + pad * 2, h: lay.box.h + pad * 1.2 }, m = t.m;
    const bent = t.warp && t.warp.style !== "warpNone" ? bend(t.warp, lay.area || lay.box) : null;
    const q = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(function (p) { return mat(m, p[0], p[1]); });
    let x0 = Math.floor(Math.min(q[0][0], q[1][0], q[2][0], q[3][0])), y0 = Math.floor(Math.min(q[0][1], q[1][1], q[2][1], q[3][1])), x1 = Math.ceil(Math.max(q[0][0], q[1][0], q[2][0], q[3][0])), y1 = Math.ceil(Math.max(q[0][1], q[1][1], q[2][1], q[3][1]));
    if (clip && !bent) { x0 = Math.max(x0, Math.floor(clip.x)); y0 = Math.max(y0, Math.floor(clip.y)); x1 = Math.min(x1, Math.ceil(clip.x + clip.w)); y1 = Math.min(y1, Math.ceil(clip.y + clip.h)); }
    x1 = Math.min(x1, x0 + 16000); y1 = Math.min(y1, y0 + 16000);
    const w = x1 - x0, h = y1 - y0;
    if (w < 1 || h < 1) { return out; }
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.setTransform(m[0], m[1], m[2], m[3], m[4] - x0, m[5] - y0);
    draw(g, lay);
    const d = g.getImageData(0, 0, w, h).data, first = t.runs[0].color, one = t.runs.every(function (r) { return r.color[0] === first[0] && r.color[1] === first[1] && r.color[2] === first[2]; });
    // canvas rounds the colours of faint pixels
    for (let i = 0; i < d.length; i += 4) { if (!d[i + 3]) { continue; } if (one) { d[i] = first[0]; d[i + 1] = first[1]; d[i + 2] = first[2]; } if (t.aa === "none") { d[i + 3] = d[i + 3] >= 118 ? 255 : 0; } else if (t.aa === "strong" || t.aa === "crisp") { d[i + 3] = 255 * Math.pow(d[i + 3] / 255, t.aa === "strong" ? 0.72 : 0.88); } }
    let r = Raster.fromRect(4, 255, x0, y0, w, h, d);
    if (bent) {
        const inv = invert(m), rb = { x: x0, y: y0, w: w, h: h }, a = lay.area || lay.box;
        r = warp(r, rb, function (u, v) { const p = mat(inv, x0 + u * w, y0 + v * h), o = bent((p[0] - a.x) / a.w, (p[1] - a.y) / a.h); return mat(m, o[0], o[1]); }, 70);
    }
    return r.toMax(max);
}

/* ---------- warp styles, for text and for Transform > Warp ---------- */

export const WARPS = [["warpNone", "None"], null, ["warpArc", "Arc"], ["warpArcLower", "Arc Lower"], ["warpArcUpper", "Arc Upper"], null, ["warpArch", "Arch"], ["warpBulge", "Bulge"], ["warpShellLower", "Shell Lower"], ["warpShellUpper", "Shell Upper"], null, ["warpFlag", "Flag"], ["warpWave", "Wave"], ["warpFish", "Fish"], ["warpRise", "Rise"], null, ["warpFisheye", "Fisheye"], ["warpInflate", "Inflate"], ["warpSqueeze", "Squeeze"], ["warpTwist", "Twist"]];
// { style, bend, h, v, turn } on a box -> fn(u, v) -> [x, y]
export function bend(w, box) {
    const B = w.bend / 100, H = w.h / 100, V = w.v / 100, f = SHAPE[w.style] || function (u, v) { return [u, v]; };
    return function (u, v) {
        const a = w.turn ? box.w / box.h : box.h / box.w, p = w.turn ? f(v, 1 - u, B, a).reverse() : f(u, v, B, a);
        if (w.turn) { p[0] = 1 - p[0]; }
        let s = p[0] * 2 - 1, t = p[1] * 2 - 1;
        const s0 = s;
        s *= 1 + V * t; t *= 1 + H * s0;
        return [box.x + (s + 1) / 2 * box.w, box.y + (t + 1) / 2 * box.h];
    };
}
// k: height by width of the box
const SHAPE = {
    warpArc: function (u, v, b, k) { const A = b * Math.PI; if (Math.abs(A) < 1e-3) { return [u, v]; } const R = 1 / A, r = R + k * (0.5 - v), a = (u - 0.5) * A; return [0.5 + r * Math.sin(a), 0.5 + (R - r * Math.cos(a)) / k]; },
    warpArcLower: function (u, v, b) { const s = 2 * u - 1; return [u, v + v * b * 0.5 * (1 - s * s)]; },
    warpArcUpper: function (u, v, b) { const s = 2 * u - 1; return [u, v - (1 - v) * b * 0.5 * (1 - s * s)]; },
    warpArch: function (u, v, b) { const s = 2 * u - 1; return [u, v - b * 0.5 * (1 - s * s)]; },
    warpBulge: function (u, v, b) { const s = 2 * u - 1; return [u, v + (2 * v - 1) * b * 0.5 * (1 - s * s)]; },
    warpShellLower: function (u, v, b) { const s = 2 * u - 1; return [u + s * b * 0.28 * v * v, v + v * b * 0.4 * (1 - s * s)]; },
    warpShellUpper: function (u, v, b) { const s = 2 * u - 1, t = 1 - v; return [u + s * b * 0.28 * t * t, v - t * b * 0.4 * (1 - s * s)]; },
    warpFlag: function (u, v, b) { return [u, v - Math.sin(u * 2 * Math.PI) * b * 0.5]; },
    warpWave: function (u, v, b) { const t = 2 * v - 1; return [u, v - Math.sin(u * 2 * Math.PI) * b * 0.5 * (1 - t * t)]; },
    warpFish: function (u, v, b) { return [u, 0.5 + (v - 0.5) * (1 + b * Math.sin(u * 1.5 * Math.PI) * 0.95)]; },
    warpRise: function (u, v, b) { return [u, v - b * (u * u * (3 - 2 * u) - 0.5)]; },
    warpFisheye: function (u, v, b) { const s = 2 * u - 1, t = 2 * v - 1, q = (1 - s * s) * (1 - t * t); return [0.5 + s / 2 * (1 + b * 0.7 * q), 0.5 + t / 2 * (1 + b * 0.7 * q)]; },
    warpInflate: function (u, v, b) { const s = 2 * u - 1, t = 2 * v - 1; return [u + s * b * 0.25 * (1 - t * t), v + t * b * 0.25 * (1 - s * s)]; },
    warpSqueeze: function (u, v, b) { const s = 2 * u - 1, t = 2 * v - 1; return [u - s * b * 0.25 * (1 - t * t), v + t * b * 0.25 * (1 - s * s)]; },
    warpTwist: function (u, v, b, k) { const x = u - 0.5, y = (v - 0.5) * k, r = Math.hypot(x, y) / Math.hypot(0.5, k / 2), a = b * Math.PI * 0.5 * (1 - r), c = Math.cos(a), s = Math.sin(a); return [0.5 + x * c - y * s, 0.5 + (x * s + y * c) / k]; }
};

/* ---------- carets and selections, in text space ---------- */

export function lineOf(lay, i) { let n = 0; for (let k = 0; k < lay.lines.length; k++) { if (lay.lines[k].from <= i) { n = k; } } return n; }
export function along(l, i) { let x = l.x; for (const c of l.chunks) { if (i < c.i) { return c.x; } if (i <= c.i + c.t.length) { return c.x + c.p[i - c.i]; } x = c.x + c.w; } return x; }
export function caret(lay, i, n) { const l = lay.lines[n === undefined ? lineOf(lay, i) : n], u = along(l, i); return lay.vert ? [lay.place(u, l.at + l.size * 0.55), lay.place(u, l.at - l.size * 0.55)] : [lay.place(u, l.at - l.fa), lay.place(u, l.at + l.fd)]; }
export function indexAt(lay, t, x, y) {
    const bx = t.box, u = t.vert ? y - (bx ? bx[1] : 0) : x - (bx ? bx[0] : 0), v = t.vert ? (bx ? bx[0] + bx[2] : 0) - x : y - (bx ? bx[1] : 0);
    let best = 0, bd = Infinity;
    lay.lines.forEach(function (l, i) { const mid = t.vert ? l.at : l.at - (l.fa - l.fd) / 2, d = Math.abs(v - mid); if (d < bd) { bd = d; best = i; } });
    return nearAt(lay.lines[best], u);
}
export function nearAt(l, u) { let r = l.from, d = Math.abs(u - along(l, l.from)); const stop = l.chunks.length && l.chunks[l.chunks.length - 1].brk ? l.to - 1 : l.to; for (let i = l.from + 1; i <= stop; i++) { const q = Math.abs(u - along(l, i)); if (q < d) { d = q; r = i; } } return r; }
// four corners for each line that is marked
export function marks(lay, a, b) { const out = []; lay.lines.forEach(function (l) { const p = Math.max(a, l.from), q = Math.min(b, l.to); if (p >= q && !(a <= l.from && b > l.to && l.from === l.to)) { return; } const u = along(l, p), w = l.from === l.to ? u + l.size * 0.25 : along(l, q), hi = lay.vert ? l.at + l.size * 0.55 : l.at - l.fa, lo = lay.vert ? l.at - l.size * 0.55 : l.at + l.fd; out.push([lay.place(u, hi), lay.place(w, hi), lay.place(w, lo), lay.place(u, lo)]); }); return out; }

/* ---------- changing text ---------- */

function tidy(list) { const out = []; list.forEach(function (r) { if (!r.n) { return; } const l = out[out.length - 1], a = Object.assign({}, r, { n: 0 }); if (l && JSON.stringify(Object.assign({}, l, { n: 0 })) === JSON.stringify(a)) { l.n += r.n; } else { out.push(Object.assign({}, r)); } }); return out.length ? out : [Object.assign({}, list[0], { n: 0 })]; }
function cut(list, a, b, n) {
    // characters a..b go, n come in with the style of what stands before them
    const out = [];
    let p = 0, put = false;
    const ref = spanAt(list, a > 0 && a === b ? a - 1 : a).k;
    list.forEach(function (r, k) { const s = p, e = p + r.n, keep = Math.max(0, Math.min(e, a) - s) + Math.max(0, e - Math.max(s, b)); let c = keep; if (k === ref && !put) { c += n; put = true; } out.push(Object.assign({}, r, { n: c })); p = e; });
    return tidy(out);
}
export function replaceText(t, a, b, s, style) {
    const total = t.s.length, fix = function (l) { const n = l.reduce(function (q, r) { return q + r.n; }, 0); if (n === total) { return l; } const c = l.map(function (r) { return Object.assign({}, r); }); c[c.length - 1].n = Math.max(0, c[c.length - 1].n + total - n); return c; };
    let runs = cut(fix(t.runs), a, b, s.length);
    const paras = cut(fix(t.paras), a, b, s.length), out = Object.assign({}, t, { s: t.s.slice(0, a) + s + t.s.slice(b), runs: runs, paras: paras });
    if (style && s.length) { runs = styleRange(out, a, a + s.length, style).runs; out.runs = runs; }
    return out;
}
export function styleRange(t, a, b, o) {
    if (!t.s.length || (a <= 0 && b >= t.s.length)) { return Object.assign({}, t, { runs: tidy(t.runs.map(function (r) { return Object.assign({}, r, typeof o === "function" ? o(r) : o); })) }); }
    const out = [];
    let p = 0;
    t.runs.forEach(function (r, i) { const s = p, e = i === t.runs.length - 1 ? Math.max(p + r.n, t.s.length) : p + r.n, x = Math.max(s, Math.min(e, a)), y = Math.max(s, Math.min(e, b)); out.push(Object.assign({}, r, { n: x - s }), Object.assign({}, r, typeof o === "function" ? o(r) : o, { n: Math.max(0, y - x) }), Object.assign({}, r, { n: e - Math.max(x, y) })); p = e; });
    return Object.assign({}, t, { runs: tidy(out) });
}
export function paraRange(t, a, b, o) {
    // whole paragraphs
    const s = t.s.lastIndexOf("\n", a - 1) + 1, q = t.s.indexOf("\n", Math.max(b - (b > a ? 1 : 0), 0)), e = q < 0 ? t.s.length : q + 1, r = styleRange({ s: t.s, runs: t.paras }, s, e, o);
    return Object.assign({}, t, { paras: r.runs });
}
