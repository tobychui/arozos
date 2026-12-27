/*
    Photo Studio - pictures of what is not made of pixels: shapes, fills,
    smart objects and texts. Such a layer always carries a Raster that the
    renderer shows; here it is made anew after a change.
*/

import { Raster, samples, meet, grow, outer } from "../core/raster.js";
import { fillSubs, combine } from "../core/select.js";
import { trace, bounds, mapSubs } from "../core/path.js";
import { table, place, boxLine } from "../core/gradient.js";
import { resample, toQuad, at, move, mul, boxOf } from "../core/transform.js";
import { mapAll, walk, put } from "../core/model.js";
import { readPSD } from "../io/psd.js";
import { renderText, mat } from "./type.js";
import { ready } from "./fonts.js";

/* ---------- fills ---------- */

// RGBA samples of a rectangle filled with a colour, gradient or pattern; box is what a gradient spans
export function fillPixels(f, box, r, max, org) {
    const d = samples(max, r.w * r.h * 4), k = max > 255 ? 257 : 1, half = max > 255 ? 0.5 : 0;
    if (f.t === "color") { const c = f.c.map(function (v) { return Math.round(v * k); }); for (let i = 0; i < d.length; i += 4) { d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = max; } return d; }
    if (f.t === "pattern") {
        const p = f.pat, s = (f.scale || 100) / 100, ox = (org ? org.x : 0) + (f.ox || 0), oy = (org ? org.y : 0) + (f.oy || 0);
        if (!p) { return d; }
        for (let y = 0, i = 0; y < r.h; y++) { const v = ((Math.floor((r.y + y - oy) / s) % p.h) + p.h) % p.h; for (let x = 0; x < r.w; x++, i += 4) { const u = ((Math.floor((r.x + x - ox) / s) % p.w) + p.w) % p.w, q = (v * p.w + u) * 4; d[i] = p.d[q] * k; d[i + 1] = p.d[q + 1] * k; d[i + 2] = p.d[q + 2] * k; d[i + 3] = p.d[q + 3] * k; } }
        return d;
    }
    const N = 1024, t = table(f.g, N, f.fg, f.bg, f.rev), e = f.ends || boxLine(f.type || "linear", box, f.angle === undefined ? 90 : f.angle, f.scale, f.ox, f.oy), g = place(f.type || "linear", e[0], e[1], e[2], e[3]), dith = f.dith !== false && max === 255;
    for (let y = 0, i = 0; y < r.h; y++) {
        for (let x = 0; x < r.w; x++, i += 4) {
            const q = Math.max(0, Math.min(N - 1, g(r.x + x + 0.5, r.y + y + 0.5) * (N - 1))) | 0, p = q * 4, z = dith ? Math.random() - 0.5 : 0;
            d[i] = t[p] * k + z + half; d[i + 1] = t[p + 1] * k + z + half; d[i + 2] = t[p + 2] * k + z + half; d[i + 3] = t[p + 3] * k + half;
        }
    }
    return d;
}

/* ---------- shapes ---------- */

// the line around subpaths as a mask of a rectangle
export function strokeMask(subs, st, r) {
    const c = document.createElement("canvas");
    c.width = r.w; c.height = r.h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.translate(-r.x, -r.y);
    g.lineWidth = st.w * (st.pos === "mid" || !st.pos ? 1 : 2);
    g.lineCap = st.cap || "butt";
    g.lineJoin = st.join || "miter";
    g.miterLimit = 100;
    if (st.dash && st.dash.length) { g.setLineDash(st.dash.map(function (v) { return v * st.w; })); }
    g.beginPath();
    trace(subs, g);
    g.stroke();
    const d = g.getImageData(0, 0, r.w, r.h).data, m = new Uint8ClampedArray(r.w * r.h);
    for (let i = 0; i < m.length; i++) { m[i] = d[i * 4 + 3]; }
    return m;
}
export function renderShape(s, max, clip) {
    const b0 = bounds(s.subs), out = Raster.make(4, max), on = s.stroke && s.stroke.on && s.stroke.w > 0, w = on ? s.stroke.w : 0;
    if (!b0 && !s.subs.inverse) { return out; }
    const b = s.subs.inverse ? { x: 0, y: 0, w: clip ? clip.w : 1, h: clip ? clip.h : 1 } : b0;
    let r = outer(grow({ x: b.x, y: b.y, w: Math.max(b.w, 0.01), h: Math.max(b.h, 0.01) }, 1 + (on ? w * (s.stroke.pos === "in" ? 0 : s.stroke.pos === "out" ? 1 : 0.5) * (s.stroke.join === "miter" || !s.stroke.join ? 3 : 1.5) : 0)));
    // no more than a few canvases of pixels
    r = meet(r, clip ? grow(clip, Math.max(clip.w, clip.h)) : { x: -30000, y: -30000, w: 60000, h: 60000 });
    if (!r) { return out; }
    const m = fillSubs(s.subs, r, false, s.subs.inverse).readRect(r.x, r.y, r.w, r.h), d = s.fillOn === false ? samples(max, r.w * r.h * 4) : fillPixels(s.fill, b, r, max), k = max > 255 ? 257 : 1;
    if (s.fillOn !== false) { for (let i = 0, p = 3; i < m.length; i++, p += 4) { d[p] = d[p] * m[i] / 255 + 0.5 | 0; } }
    if (on) {
        const q = strokeMask(s.subs, s.stroke, r), f = fillPixels(s.stroke.fill, grow(b, w / 2), r, max), pos = s.stroke.pos;
        for (let i = 0, p = 0; i < q.length; i++, p += 4) {
            let a = q[i];
            if (pos === "in") { a = a * m[i] / 255; } else if (pos === "out") { a = a * (255 - m[i]) / 255; }
            if (!a) { continue; }
            const sa = a / 255 * f[p + 3] / max, ba = d[p + 3] / max;
            // side by side, an outer or inner line and the shape share their edge pixels
            const ra = pos === "out" ? Math.min(1, sa + ba) : sa + ba * (1 - sa), t = ra > 0 ? sa / ra : 0;
            for (let c = 0; c < 3; c++) { d[p + c] = d[p + c] + (f[p + c] - d[p + c]) * t + 0.5 | 0; }
            d[p + 3] = ra * max + 0.5 | 0;
        }
    }
    void k;
    out.writeRect(r.x, r.y, r.w, r.h, d);
    return out.trim();
}
export function vmaskRaster(subs, w, h) { return fillSubs(subs, { x: 0, y: 0, w: w, h: h }, false, subs.inverse); }

/* ---------- smart objects ---------- */

const cache = new Map();
export function smartPicture(id) { return cache.get(id) || null; }
export function setSmartPicture(id, r, w, h) { cache.set(id, { r: r, w: w, h: h }); }
let decodeImage = null;
// how other picture files are opened: async (bytes, name) -> { r: Raster, w, h }
export function setDecoder(fn) { decodeImage = fn; }
export async function loadSmart(st, id) {
    if (cache.has(id)) { return cache.get(id); }
    const f = st.file && st.file.links && st.file.links[id];
    if (!f || !f.data) { return null; }
    let p = null;
    const b = f.data;
    if (b[0] === 0x38 && b[1] === 0x42 && b[2] === 0x50 && b[3] === 0x53) { const q = await readPSD(b, { flat: true }); if (q.comp) { p = { r: q.comp, w: q.st.w, h: q.st.h }; } else { p = { doc: q.st, w: q.st.w, h: q.st.h }; } } else if (decodeImage) { p = await decodeImage(b, f.name || ""); }
    if (p) { cache.set(id, p); }
    return p;
}
export function renderSmart(s, max, how) {
    const p = cache.get(s.id);
    if (!p || !p.r) { return null; }
    return resample(p.r.toMax(max), toQuad({ x: 0, y: 0, w: p.w, h: p.h }, s.q), how || "bicubic");
}

/* ---------- after an edit ---------- */

// the layer with a new picture; its x and y become 0 and what it is made of lies in document pixels
export function redraw(l, st, o) {
    o = o || {};
    const clip = { x: -l.x, y: -l.y, w: st.w, h: st.h };
    if (l.kind === "text") { const e = Object.assign({}, l, o); return Object.assign(e, { r: renderText(e.text, st.max, grow(clip, Math.max(st.w, st.h))), stale: false }); }
    if (l.kind === "shape") { const e = Object.assign({}, l, o); return Object.assign(e, { r: renderShape(e.shape, st.max, clip), stale: false }); }
    if (l.kind === "smart") { const e = Object.assign({}, l, o), r = renderSmart(e.smart, st.max); return Object.assign(e, r ? { r: r, stale: false } : null); }
    return Object.assign({}, l, o);
}
// everything that came without pixels, after opening a file
export async function prepare(st) {
    const need = [], fonts = [];
    walk(st.layers, function (l) { if (l.stale) { need.push(l); if (l.text) { l.text.runs.forEach(function (r) { fonts.push(r.font); }); } } });
    if (fonts.length) { await ready(fonts); }
    for (const l of need) { if (l.kind === "smart") { await loadSmart(st, l.smart.id).catch(function () { return null; }); } }
    return need.length ? put(st, { layers: mapAll(st.layers, function (l) { return l.stale ? redraw(l, st) : l; }) }) : st;
}

/* ---------- through a matrix ---------- */

export function flatMatrix(m) { return Math.abs(m[6]) < 1e-9 && Math.abs(m[7]) < 1e-9; }
const near1 = function (m) { return Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[4] - 1) < 1e-9 && Math.abs(m[1]) < 1e-9 && Math.abs(m[3]) < 1e-9 && flatMatrix(m); };
export function moved(m) { return near1(m) && Math.abs(m[2] - Math.round(m[2])) < 1e-6 && Math.abs(m[5] - Math.round(m[5])) < 1e-6; }
function mapMask(q, m, how) { if (!q) { return q; } return Object.assign({}, q, { x: 0, y: 0, r: resample(q.r, mul(m, move(q.x, q.y)), how) }); }
function mapPath(v, m, w, h) { if (!v) { return v; } const s = mapSubs(v.subs, function (x, y) { return at(m, x, y); }); s.inverse = v.subs.inverse; return Object.assign({}, v, { subs: s, r: vmaskRaster(s, w, h) }); }
/*
    A layer (with everything inside it) through a matrix, document -> document.
    o: { how, whole } whole moves masks that are not linked too, as when the
    whole canvas is turned. W and H are the size of the canvas afterwards.
*/
export function transformLayer(l, m, st, o) {
    o = o || {};
    const W = o.w || st.w, H = o.h || st.h, how = o.how || "bicubic", n = Object.assign({}, l), next = put(st, { w: W, h: H });
    if (l.mask && (l.mask.link || o.whole)) { n.mask = moved(m) ? Object.assign({}, l.mask, { x: l.mask.x + Math.round(m[2]), y: l.mask.y + Math.round(m[5]) }) : mapMask(l.mask, m, how); }
    if (l.vmask && (l.vmask.link !== false || o.whole)) { n.vmask = mapPath(l.vmask, m, W, H); }
    if (l.kids) { n.kids = l.kids.map(function (k) { return transformLayer(k, m, st, o); }); return n; }
    if (l.fx && o.fx) { n.fx = scaleFx(l.fx, o.fx); }
    if (l.kind === "adjust") { return n; }
    if (l.kind === "fill") { return n; }
    if (moved(m)) { n.x = l.x + Math.round(m[2]); n.y = l.y + Math.round(m[5]); return n; }
    const own = mul(m, move(l.x, l.y));
    if (l.kind === "text" && flatMatrix(m)) {
        const t = l.text.m, a = [own[0] * t[0] + own[1] * t[1], own[3] * t[0] + own[4] * t[1], own[0] * t[2] + own[1] * t[3], own[3] * t[2] + own[4] * t[3], own[0] * t[4] + own[1] * t[5] + own[2], own[3] * t[4] + own[4] * t[5] + own[5]];
        return redraw(n, next, { x: 0, y: 0, text: Object.assign({}, l.text, { m: a }) });
    }
    if (l.kind === "shape") {
        const s = mapSubs(l.shape.subs, function (x, y) { return at(own, x, y); }), k = o.whole && flatMatrix(m) ? Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])) : 1;
        s.inverse = l.shape.subs.inverse;
        return redraw(n, next, { x: 0, y: 0, shape: Object.assign({}, l.shape, { subs: s, stroke: l.shape.stroke && k !== 1 ? Object.assign({}, l.shape.stroke, { w: l.shape.stroke.w * k }) : l.shape.stroke }) });
    }
    if (l.kind === "smart") {
        n.smart = Object.assign({}, l.smart, { q: l.smart.q.map(function (p) { return at(own, p[0], p[1]); }) });
        n.x = n.y = 0;
        const r = l.smart.fixed ? null : renderSmart(n.smart, st.max, how);
        n.r = r || resample(l.r, own, how);
        return n;
    }
    n.x = n.y = 0;
    n.r = resample(l.r, own, how);
    if (n.kind === "text") { n.kind = "pixel"; delete n.text; }
    return n;
}
// sizes of a layer style, for Image Size and Scale Effects
export function scaleFx(fx, k) { return Object.assign({}, fx, { list: fx.list.map(function (f) { const o = Object.assign({}, f); ["dist", "size", "soft"].forEach(function (q) { if (o[q] !== undefined) { o[q] = Math.max(q === "size" && f.t === "stroke" ? 1 : 0, Math.round(o[q] * k)); } }); if (f.t === "pover") { o.scale = Math.max(1, Math.round(f.scale * k)); } return o; }) }); }
export { mat, boxOf, combine };
