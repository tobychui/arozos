/*
    Photo Studio - small pictures of styles and patterns, and reduced
    pictures of the document for histograms and previews
*/

import { stage } from "./stage.js";
import { document as newDoc, layer, find, parentOf, patch, put } from "../core/model.js";
import { Raster } from "../core/raster.js";
import { histogram } from "../core/adjust.js";
import { canvasOf } from "./thumbs.js";

const fxMade = new WeakMap(), patMade = new WeakMap(), px = function () { return Math.min(2, Math.max(1, Math.round(devicePixelRatio || 1))); };
// a style on a rounded square; list styles are drawn once
export function fxPicture(s, n) {
    const q = px(), key = n + "," + q;
    let m = fxMade.get(s.fx);
    if (!m || m.key !== key) {
        m = { key: key, d: null };
        if (stage.R && !stage.R.lost && s.fx.list.length) { try { m.d = styled(s, n * q); } catch (e) { m.d = null; } }
        fxMade.set(s.fx, m);
    }
    const c = m.d ? canvasOf(m.d, n * q, n * q) : document.createElement("canvas");
    if (!m.d) { c.width = c.height = n * q; const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.strokeStyle = "#d22"; g.lineWidth = 2 * q; if (!s.fx.list.length) { g.beginPath(); g.moveTo(0, c.height); g.lineTo(c.width, 0); g.stroke(); } }
    c.style.width = c.style.height = n + "px";
    return c;
}
function styled(s, N) {
    const pad = Math.round(N * 0.2), w = N - pad * 2, d = new Uint8ClampedArray(w * w * 4), r = Math.round(w * 0.14);
    for (let y = 0; y < w; y++) { for (let x = 0; x < w; x++) { const dx = Math.max(r - x - 0.5, x + 0.5 - (w - r), 0), dy = Math.max(r - y - 0.5, y + 0.5 - (w - r), 0), i = (y * w + x) * 4; d[i] = d[i + 1] = d[i + 2] = 150; d[i + 3] = Math.max(0, Math.min(1, r - Math.hypot(dx, dy) + 0.5)) * 255; } }
    // sizes are made for real layers, so they are halved in the small picture
    const small = JSON.parse(JSON.stringify(s.fx, function (k, v) { return k === "pat" ? undefined : v; }));
    small.list.forEach(function (f, i) { const o = s.fx.list[i], k = N / 90; ["size", "dist", "soft"].forEach(function (z) { if (f[z]) { f[z] = Math.max(1, f[z] * k); } }); if (o.pat) { f.pat = o.pat; f.scale = (f.scale || 100) * k * 1.4; } if (o.fill && o.fill.pat) { f.fill.pat = o.fill.pat; } });
    const grey = new Uint8ClampedArray(N * N * 4).fill(255), st = newDoc({ w: N, h: N, layers: [layer("pixel", { r: Raster.fromRect(4, 255, 0, 0, w, w, d), x: pad, y: pad, fx: small, fo: s.fo === undefined ? 1 : s.fo, op: s.op === undefined ? 1 : s.op, mode: s.mode || "norm" }), layer("pixel", { r: Raster.fromRect(4, 255, 0, 0, N, N, grey), bg: true })] });
    return stage.R.read(st, { x: 0, y: 0, w: N, h: N }, { max: 255 });
}
export function patternPicture(p, n) {
    let c = patMade.get(p);
    const q = px();
    if (!c) { c = canvasOf(new ImageData(new Uint8ClampedArray(p.d.buffer, p.d.byteOffset, p.d.length), p.w, p.h), p.w, p.h); patMade.set(p, c); }
    const o = document.createElement("canvas"), g = o.getContext("2d"), k = Math.max(0.25, Math.min(1, n * 1.4 / Math.max(p.w, p.h))) * q;
    o.width = o.height = n * q; g.fillStyle = "#fff"; g.fillRect(0, 0, o.width, o.height); g.scale(k, k);
    g.fillStyle = g.createPattern(c, "repeat"); g.fillRect(0, 0, o.width / k, o.height / k);
    o.style.width = o.style.height = n + "px";
    return o;
}

/* ---------- reduced pictures ---------- */

// the document (or some layers of it) with about n x n pixels: { w, h, d, k }
export function reduced(st, n, o) {
    let L = 0;
    while ((st.w >> L) > n || (st.h >> L) > n) { L++; }
    const w = Math.max(1, Math.floor(st.w / (1 << L))), h = Math.max(1, Math.floor(st.h / (1 << L)));
    return { w: w, h: h, k: 1 << L, d: stage.R.read(put(st, { comp: [true, true, true] }), { x: 0, y: 0, w: w, h: h }, Object.assign({ level: L, max: 255 }, o)) };
}
// the document as an adjustment layer finds it: without itself and all above it
export function below(st, id) {
    let s = st, l = find(st, id);
    while (l) {
        const p = parentOf(st, l.id), list = p ? p.kids : st.layers, i = list.findIndex(function (q) { return q.id === l.id; });
        for (let k = 0; k < i + (l.id === id ? 1 : 0); k++) { if (list[k].on) { s = patch(s, list[k].id, { on: false }); } }
        l = p;
    }
    return s;
}
const EMPTY = [0, 1, 2, 3].map(function () { return new Uint32Array(256); });
// the histograms of a reduced picture, kept while the states stay the same
let cache = [];
export function histOf(st, o, key) {
    if (!st || !stage.R || stage.R.lost) { return EMPTY; }
    const k = key || "all", c = cache.find(function (q) { return q.st === st && q.k === k; });
    if (c) { return c.h; }
    let h = EMPTY;
    try {
        const p = reduced(st, 512, o);
        // only what lies in the selection counts
        if (st.sel) { const s = st.sel; let i = 3; for (let y = 0; y < p.h; y++) { const row = s.readRect(0, y * p.k, st.w, 1); for (let x = 0; x < p.w; x++, i += 4) { if (row[x * p.k] < 128) { p.d[i] = 0; } } } }
        h = histogram(p.d, 255, 1);
    } catch (e) { console.warn(e); }
    cache.push({ st: st, k: k, h: h });
    if (cache.length > 6) { cache.shift(); }
    return h;
}
