/*
    Photo Studio - selections. A selection is a mask Raster in document
    pixels, 0..255, with 0 outside; null means that everything is selected.
*/

import { Raster, TS, meet, grow, union } from "./raster.js";
import { blur1, signed } from "./blur.js";
import { flatten } from "./path.js";

/* ---------- outlines to pixels ---------- */

const LINES = 8;
/*
    Cover of closed polygons, each a list of [x, y], as { x, y, w, h, d }.
    Every pixel row is cut into 8 lines whose ends are exact, so upright and
    slanted edges are smooth. hard gives pixels that are in or out only.
*/
export function cover(polys, box, hard, even) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    polys.forEach(function (p) { p.forEach(function (q) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }); });
    if (!(x1 > x0) || !(y1 > y0)) { return null; }
    const b = meet({ x: Math.floor(x0), y: Math.floor(y0), w: Math.ceil(x1) - Math.floor(x0), h: Math.ceil(y1) - Math.floor(y0) }, box || { x: -30000, y: -30000, w: 90000, h: 90000 });
    if (!b) { return null; }
    const w = b.w, h = b.h, d = new Uint8ClampedArray(w * h), n = hard ? 1 : LINES, rows = new Array(h * n);
    polys.forEach(function (p) {
        for (let i = 0; i < p.length; i++) {
            const a = p[i], c = p[(i + 1) % p.length], up = c[1] < a[1], ax = up ? c[0] : a[0], ay = ((up ? c[1] : a[1]) - b.y) * n - 0.5, cx = up ? a[0] : c[0], cy = ((up ? a[1] : c[1]) - b.y) * n - 0.5;
            if (ay === cy) { continue; }
            const k = (cx - ax) / (cy - ay);
            for (let r = Math.max(0, Math.ceil(ay)), e = Math.min(h * n, Math.ceil(cy)); r < e; r++) { (rows[r] || (rows[r] = [])).push([ax + (r - ay) * k - b.x, up ? -1 : 1]); }
        }
    });
    const acc = new Float32Array(w + 2);
    for (let y = 0; y < h; y++) {
        let any = false;
        for (let s = 0; s < n; s++) {
            const r = rows[y * n + s];
            if (!r) { continue; }
            if (!any) { acc.fill(0); any = true; }
            r.sort(function (p, q) { return p[0] - q[0]; });
            let wind = 0;
            for (let i = 0; i + 1 < r.length; i++) {
                wind += even ? 1 : r[i][1];
                if (even ? !(wind & 1) : !wind) { continue; }
                let l = Math.max(0, r[i][0]), e = Math.min(w, r[i + 1][0]);
                if (e <= l) { continue; }
                if (hard) { l = Math.round(l); e = Math.round(e); if (e <= l) { continue; } }
                // the change of the running sum at each pixel
                const li = Math.floor(l), ei = Math.floor(e), lf = l - li, ef = e - ei;
                acc[li] += 1 - lf; acc[li + 1] += lf; acc[ei] -= 1 - ef; acc[ei + 1] -= ef;
            }
        }
        if (any) { let v = 0; for (let x = 0, o = y * w; x < w; x++, o++) { v += acc[x]; d[o] = v * 255 / n; } }
    }
    return { x: b.x, y: b.y, w: w, h: h, d: d };
}
// subpaths with their add / sub / meet / xor -> mask Raster
export function fillSubs(subs, box, hard, invert) {
    let r = null;
    subs.forEach(function (s, i) {
        if (s.pts.length < 2) { return; }
        const c = cover([flatten(s, 2)], box, hard), m = c ? Raster.fromRect(1, 255, c.x, c.y, c.w, c.h, c.d) : new Raster(1, 255, 0);
        if (!r) { r = s.op === "sub" && !i && box ? combine(Raster.fromRect(1, 255, box.x, box.y, box.w, box.h, new Uint8ClampedArray(box.w * box.h).fill(255)), m, "sub") : m; return; }
        r = combine(r, m, s.op === "sub" || s.op === "meet" || s.op === "xor" ? s.op : "add");
    });
    r = r || new Raster(1, 255, 0);
    if (!invert) { return r; }
    const o = r.map(function (d) { const q = new Uint8ClampedArray(d.length); for (let i = 0; i < q.length; i++) { q[i] = 255 - d[i]; } return q; });
    o.fill = 255;
    return o;
}

/* ---------- putting selections together ---------- */

export function combine(a, b, op) {
    if (!a || op === "new") { return op === "sub" || op === "meet" ? (op === "meet" ? b : null) : b; }
    const r = Raster.make(1, 255, 0), keys = new Set();
    a.tiles.forEach(function (t, k) { keys.add(k); });
    if (op !== "sub" && op !== "meet") { b.tiles.forEach(function (t, k) { keys.add(k); }); }
    keys.forEach(function (k) {
        const p = a.tiles.get(k), q = b.tiles.get(k);
        if (!q) { if (op !== "meet") { r.tiles.set(k, p); } return; }
        if (!p) { r.tiles.set(k, q); return; }
        const o = new Uint8ClampedArray(TS * TS), x = p.d, y = q.d;
        if (op === "add") { for (let i = 0; i < o.length; i++) { o[i] = x[i] + y[i] - x[i] * y[i] / 255; } } else if (op === "sub") { for (let i = 0; i < o.length; i++) { o[i] = x[i] * (255 - y[i]) / 255; } } else if (op === "xor") { for (let i = 0; i < o.length; i++) { o[i] = x[i] + y[i] - 2 * x[i] * y[i] / 255; } } else { for (let i = 0; i < o.length; i++) { o[i] = x[i] * y[i] / 255; } }
        r.putTile((k % 65536) - 32768, Math.floor(k / 65536) - 32768, o);
    });
    return r.trim();
}
export function all(w, h) { return Raster.fromRect(1, 255, 0, 0, w, h, new Uint8ClampedArray(w * h).fill(255)); }
export function invert(sel, w, h) {
    if (!sel) { return null; }
    const d = sel.readRect(0, 0, w, h);
    for (let i = 0; i < d.length; i++) { d[i] = 255 - d[i]; }
    return clean(Raster.fromRect(1, 255, 0, 0, w, h, d));
}
// a selection with nothing in it is no selection
export function clean(sel) { return sel && sel.bounds() ? sel : null; }
export function polygon(points, w, h, aa) { const c = cover([points], { x: 0, y: 0, w: w, h: h }, aa === false); return c ? Raster.fromRect(1, 255, c.x, c.y, c.w, c.h, c.d) : new Raster(1, 255, 0); }

/* ---------- Select > Modify ---------- */

function on(sel, w, h, pad, fn) {
    const b = sel && sel.bounds();
    if (!b) { return sel; }
    const r = meet(grow(b, pad), { x: 0, y: 0, w: w, h: h });
    if (!r) { return null; }
    return clean(Raster.fromRect(1, 255, r.x, r.y, r.w, r.h, fn(sel.readRect(r.x, r.y, r.w, r.h), r)));
}
export function feather(sel, w, h, n) { return on(sel, w, h, Math.ceil(n * 3) + 2, function (d, r) { return Uint8ClampedArray.from(blur1(d, r.w, r.h, n)); }); }
function edge(fn) { return function (d, r) { const s = signed(d, r.w, r.h), o = new Uint8ClampedArray(d.length); for (let i = 0; i < o.length; i++) { o[i] = fn(s[i], d[i]) * 255; } return o; }; }
function step(v) { return v <= -0.5 ? 1 : v >= 0.5 ? 0 : 0.5 - v; }
export function expand(sel, w, h, n) { return on(sel, w, h, n + 2, edge(function (s, v) { return Math.max(v / 255, step(s - n)); })); }
export function contract(sel, w, h, n, atEdge) {
    if (!atEdge) { return on(sel, w, h, 2, edge(function (s) { return step(s + n); })); }
    const b = sel.bounds(), r = grow({ x: 0, y: 0, w: w, h: h }, 2), d = sel.readRect(r.x, r.y, r.w, r.h);
    void b;
    return clean(Raster.fromRect(1, 255, r.x, r.y, r.w, r.h, edge(function (s) { return step(s + n); })(d, r)));
}
export function border(sel, w, h, n) { return on(sel, w, h, n + 2, edge(function (s) { return step(Math.abs(s) - n / 2); })); }
export function smooth(sel, w, h, n) { return on(sel, w, h, n + 2, function (d, r) { const b = blur1(d, r.w, r.h, n * 0.7), o = new Uint8ClampedArray(d.length); for (let i = 0; i < o.length; i++) { o[i] = (b[i] - 127.5) * Math.max(1, n) + 127.5; } return o; }); }
// Refine Edge: { radius, smooth, feather, contrast, shift }
export function refine(sel, w, h, o, rgba) {
    const pad = Math.ceil(o.radius + o.feather * 3 + o.smooth + 4);
    return on(sel, w, h, pad, function (d, r) {
        let f = Float32Array.from(d);
        if (o.smooth) { const n = o.smooth / 10, b = blur1(f, r.w, r.h, 0.5 + n * 0.8); for (let i = 0; i < f.length; i++) { f[i] = Math.max(0, Math.min(255, (b[i] - 127.5) * (1 + n) + 127.5)); } }
        if (o.radius > 0 && rgba) { f = matte(f, rgba(r), r.w, r.h, o.radius); }
        if (o.feather) { f = blur1(f, r.w, r.h, o.feather); }
        const k = 1 / Math.max(0.02, 1 - o.contrast / 100), s = o.shift / 100 * 0.5 * 255;
        if (k !== 1 || s) { for (let i = 0; i < f.length; i++) { f[i] = (f[i] + s - 127.5) * k + 127.5; } }
        return Uint8ClampedArray.from(f);
    });
}
// the mask follows the picture near its edge (a guided filter on brightness)
function matte(m, d, w, h, radius) {
    const n = w * h, g = new Float32Array(n), p = new Float32Array(n), r = Math.max(1, radius);
    for (let i = 0; i < n; i++) { g[i] = (0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2]) / 255; p[i] = m[i] / 255; }
    const mul = function (a, b) { const o = new Float32Array(n); for (let i = 0; i < n; i++) { o[i] = a[i] * b[i]; } return o; }, bl = function (a) { return blur1(a, w, h, r, true); };
    const mg = bl(g), mp = bl(p), cg = bl(mul(g, g)), cp = bl(mul(g, p)), a = new Float32Array(n), b = new Float32Array(n);
    for (let i = 0; i < n; i++) { a[i] = (cp[i] - mg[i] * mp[i]) / (cg[i] - mg[i] * mg[i] + 1e-4); b[i] = mp[i] - a[i] * mg[i]; }
    const A = bl(a), B = bl(b), o = new Float32Array(n), s = signed(Uint8ClampedArray.from(m), w, h);
    for (let i = 0; i < n; i++) { const k = Math.max(0, Math.min(1, 1.5 - Math.abs(s[i]) / r)); o[i] = Math.max(0, Math.min(255, (A[i] * g[i] + B[i]) * 255)) * k + m[i] * (1 - k); }
    return o;
}

/* ---------- choosing by colour ---------- */

// how far a pixel is from a colour: the largest difference of a channel
function apart(d, i, c) { const a = Math.abs(d[i] - c[0]), b = Math.abs(d[i + 1] - c[1]), e = Math.abs(d[i + 2] - c[2]), f = Math.abs(d[i + 3] - c[3]); return Math.max(a, b, e, f); }
// d: 8 bit RGBA. Returns a mask of w * h
export function wand(d, w, h, x, y, tol, contiguous, aa, size) {
    const m = new Uint8ClampedArray(w * h), c = average(d, w, h, x, y, size || 1);
    if (!contiguous) { for (let i = 0, p = 0; i < m.length; i++, p += 4) { if (apart(d, p, c) <= tol) { m[i] = 255; } } } else { flood(w, h, x, y, m, function (i) { return apart(d, i * 4, c) <= tol; }); }
    return aa ? soften(m, w, h) : m;
}
export function average(d, w, h, x, y, size) {
    const r = (size - 1) >> 1, s = [0, 0, 0, 0];
    let n = 0;
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) { for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) { const p = (j * w + i) * 4; for (let k = 0; k < 4; k++) { s[k] += d[p + k]; } n++; } }
    return s.map(function (v) { return v / (n || 1); });
}
export function flood(w, h, x, y, m, ok) {
    if (x < 0 || y < 0 || x >= w || y >= h) { return; }
    const todo = [x, y];
    while (todo.length) {
        const cy = todo.pop(), cx = todo.pop();
        let i = cy * w + cx;
        if (m[i] || !ok(i)) { continue; }
        let a = cx, b = cx;
        while (a > 0 && !m[i - 1] && ok(i - 1)) { a--; i--; }
        i = cy * w + cx;
        while (b < w - 1 && !m[i + 1] && ok(i + 1)) { b++; i++; }
        m.fill(255, cy * w + a, cy * w + b + 1);
        [cy - 1, cy + 1].forEach(function (r) { if (r < 0 || r >= h) { return; } let run = false; for (let q = a, j = r * w + a; q <= b; q++, j++) { if (!m[j] && ok(j)) { if (!run) { todo.push(q, r); run = true; } } else { run = false; } } });
    }
}
// one pixel of transition around a hard mask
export function soften(m, w, h) {
    const o = new Uint8ClampedArray(m);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * w + x, v = m[i], l = x ? m[i - 1] : v, r = x < w - 1 ? m[i + 1] : v, u = y ? m[i - w] : v, b = y < h - 1 ? m[i + w] : v;
            if (l !== v || r !== v || u !== v || b !== v) { o[i] = (v * 4 + l + r + u + b) / 8; }
        }
    }
    return o;
}
// Select > Color Range; o: { kind, colors, fuzz, invert }
export function colorRange(d, w, h, o) {
    const m = new Uint8ClampedArray(w * h), f = Math.max(1, o.fuzz), k = o.kind;
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
        const r = d[p], g = d[p + 1], b = d[p + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), md = r + g + b - mx - mn, l = 0.3 * r + 0.59 * g + 0.11 * b;
        let v = 0;
        if (k === "sampled") { let best = Infinity; for (let j = 0; j < o.colors.length; j++) { const c = o.colors[j], q = Math.sqrt((r - c[0]) * (r - c[0]) + (g - c[1]) * (g - c[1]) + (b - c[2]) * (b - c[2])); if (q < best) { best = q; } } v = 1 - best / f; }
        else if (k === "high") { v = (l - 190 + 20) / 40; } else if (k === "mid") { v = Math.min((l - 105 + 20) / 40, (150 + 20 - l) / 40 + 0.5); } else if (k === "shadow") { v = (65 + 20 - l) / 40; }
        else if (k === "skin") { const cb = 128 - 0.169 * r - 0.331 * g + 0.5 * b, cr = 128 + 0.5 * r - 0.419 * g - 0.081 * b; v = 1.6 - Math.hypot((cb - 105) / 20, (cr - 152) / 17); }
        else { const n = k === "r" ? r === mx : k === "g" ? g === mx : k === "b" ? b === mx : k === "c" ? r === mn : k === "m" ? g === mn : b === mn; v = n ? (/[rgb]/.test(k) ? mx - md : md - mn) / 100 : 0; }
        m[i] = (o.invert ? 1 - Math.max(0, Math.min(1, v)) : v) * 255 * (d[p + 3] / 255);
    }
    return m;
}
/*
    Quick Selection: grow from the pixels under the brush over similar ones
    without crossing strong edges. seed is a mask of w * h.
*/
export function quick(d, w, h, seed, size) {
    const n = w * h, bins = new Float32Array(4096), key = function (p) { return (d[p] >> 4 << 8) | (d[p + 1] >> 4 << 4) | d[p + 2] >> 4; };
    let total = 0;
    for (let i = 0; i < n; i++) { if (seed[i]) { bins[key(i * 4)]++; total++; } }
    if (!total) { return new Uint8ClampedArray(n); }
    // neighbours of a colour count too
    const soft = new Float32Array(4096);
    for (let r = 0; r < 16; r++) { for (let g = 0; g < 16; g++) { for (let b = 0; b < 16; b++) { const v = bins[r << 8 | g << 4 | b]; if (!v) { continue; } for (let x = Math.max(0, r - 2); x <= Math.min(15, r + 2); x++) { for (let y = Math.max(0, g - 2); y <= Math.min(15, g + 2); y++) { for (let z = Math.max(0, b - 2); z <= Math.min(15, b + 2); z++) { const q = Math.abs(x - r) + Math.abs(y - g) + Math.abs(z - b); soft[x << 8 | y << 4 | z] += v / (1 + q * q); } } } } } }
    const cost = new Float32Array(n).fill(Infinity), limit = 90, heap = new Heap();
    for (let i = 0; i < n; i++) { if (seed[i]) { cost[i] = 0; heap.add(i, 0); } }
    const like = function (p) { return Math.min(1, soft[key(p)] / total * 12); }, far = Math.max(12, size) * 6;
    while (heap.size) {
        const i = heap.pop(), c = cost[i], x = i % w, y = (i - x) / w, p = i * 4;
        for (let k = 0; k < 4; k++) {
            const u = x + (k === 0 ? -1 : k === 1 ? 1 : 0), v = y + (k === 2 ? -1 : k === 3 ? 1 : 0);
            if (u < 0 || v < 0 || u >= w || v >= h) { continue; }
            const j = v * w + u, q = j * 4, g = Math.abs(d[p] - d[q]) + Math.abs(d[p + 1] - d[q + 1]) + Math.abs(d[p + 2] - d[q + 2]) + Math.abs(d[p + 3] - d[q + 3]);
            const e = c + limit / far * 0.5 + g * g / 120 + (1 - like(q)) * 3.2;
            if (e < cost[j] && e < limit) { cost[j] = e; heap.add(j, e); }
        }
    }
    const m = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) { if (cost[i] < limit) { m[i] = 255; } }
    // small holes and crumbs go
    const b = blur1(m, w, h, 1.2);
    for (let i = 0; i < n; i++) { m[i] = seed[i] ? 255 : (b[i] - 127.5) * 3 + 127.5; }
    return m;
}
export class Heap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    add(k, v) { const K = this.k, V = this.v; let i = K.length; K.push(k); V.push(v); while (i) { const p = (i - 1) >> 1; if (V[p] <= v) { break; } K[i] = K[p]; V[i] = V[p]; i = p; } K[i] = k; V[i] = v; }
    pop() { const K = this.k, V = this.v, r = K[0], k = K.pop(), v = V.pop(), n = K.length; if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) { break; } if (c + 1 < n && V[c + 1] < V[c]) { c++; } if (V[c] >= v) { break; } K[i] = K[c]; V[i] = V[c]; i = c; } K[i] = k; V[i] = v; } return r; }
}
// Magnetic Lasso: the way along edges from one point to another inside a w * h picture of brightness
export function wire(g, w, h, a, b) {
    const n = w * h, cost = new Float64Array(n).fill(Infinity), done = new Uint8Array(n), from = new Int32Array(n).fill(-1), heap = new Heap(), s = a[1] * w + a[0], t = b[1] * w + b[0];
    const e = function (i) { const x = i % w, y = (i - x) / w; if (!x || !y || x === w - 1 || y === h - 1) { return 0; } return Math.hypot(g[i + 1] - g[i - 1], g[i + w] - g[i - w]); };
    cost[s] = 0;
    heap.add(s, 0);
    while (heap.size) {
        const i = heap.pop();
        if (i === t) { break; }
        // a place can be waiting more than once; the first time is the cheapest
        if (done[i]) { continue; }
        done[i] = 1;
        const x = i % w, y = (i - x) / w;
        for (let dy = -1; dy <= 1; dy++) { for (let dx = -1; dx <= 1; dx++) { const u = x + dx, v = y + dy; if ((!dx && !dy) || u < 0 || v < 0 || u >= w || v >= h) { continue; } const j = v * w + u, c = cost[i] + (dx && dy ? 1.414 : 1) * (0.06 + 1 / (1 + e(j) * e(j) / 60)); if (c < cost[j]) { cost[j] = c; from[j] = i; heap.add(j, c); } } }
    }
    const out = [];
    for (let i = t; i >= 0; i = from[i]) { out.push([i % w, Math.floor(i / w)]); if (i === s) { break; } }
    return out.reverse();
}

/* ---------- the edge, for the marching ants ---------- */

// [x0, y0, x1, y1, ...] along pixel edges, looking at every step-th pixel
export function outline(sel, step, view) {
    const b = meet(sel.bounds() ? grow(sel.bounds(), step) : null, view), out = [];
    if (!b) { return out; }
    const x0 = Math.floor(b.x / step) * step, y0 = Math.floor(b.y / step) * step, w = Math.ceil((b.x + b.w - x0) / step) + 1, h = Math.ceil((b.y + b.h - y0) / step) + 1;
    const m = new Uint8Array((w + 1) * (h + 1)), k = step >> 1, W = w + 1;
    let ptx = null, pty = null, t = null;
    for (let y = 0; y < h; y++) {
        const py = y0 + y * step + k, ty = Math.floor(py / TS), oy = (py - ty * TS) * TS;
        for (let x = 0; x < w; x++) {
            const px = x0 + x * step + k, tx = Math.floor(px / TS);
            if (tx !== ptx || ty !== pty) { t = sel.tile(tx, ty); ptx = tx; pty = ty; }
            if (t && t[oy + px - tx * TS] >= 128) { m[(y + 1) * W + x + 1] = 1; }
        }
    }
    for (let y = 1; y <= h; y++) { let s = -1, was = 0; for (let x = 1; x <= w + 1; x++) { const e = x <= w ? m[y * W + x] - m[(y - 1) * W + x] : 0; if (e !== was) { if (was) { out.push(x0 + s * step, y0 + (y - 1) * step, x0 + (x - 1) * step, y0 + (y - 1) * step); } s = x - 1; was = e; } } }
    for (let x = 1; x <= w; x++) { let s = -1, was = 0; for (let y = 1; y <= h + 1; y++) { const e = y <= h ? m[y * W + x] - m[y * W + x - 1] : 0; if (e !== was) { if (was) { out.push(x0 + (x - 1) * step, y0 + s * step, x0 + (x - 1) * step, y0 + (y - 1) * step); } s = y - 1; was = e; } } }
    return out;
}
// the edge as closed paths, for Make Work Path
export function contours(sel, tol) {
    const b = sel.bounds();
    if (!b) { return []; }
    const next = new Map(), seg = outline(sel, 1, grow(b, 2)), key = function (x, y) { return x + "," + y; }, add = function (a, c) { const l = next.get(a); if (l) { l.push(c); } else { next.set(a, [c]); } };
    // single pixel steps, so corners meet
    for (let i = 0; i < seg.length; i += 4) { const dx = Math.sign(seg[i + 2] - seg[i]), dy = Math.sign(seg[i + 3] - seg[i + 1]); add(key(seg[i], seg[i + 1]), [seg[i + 2], seg[i + 3]]); add(key(seg[i + 2], seg[i + 3]), [seg[i], seg[i + 1]]); void dx; void dy; }
    const out = [];
    next.forEach(function (l, k) {
        while (l.length) {
            const line = [k.split(",").map(Number)];
            let at = k;
            for (;;) {
                const q = next.get(at);
                if (!q || !q.length) { break; }
                const p = q.pop(), pk = key(p[0], p[1]), back = next.get(pk), i = back.findIndex(function (v) { return key(v[0], v[1]) === at; });
                if (i >= 0) { back.splice(i, 1); }
                line.push(p);
                at = pk;
                if (at === k) { break; }
            }
            if (line.length > 3) { out.push(line); }
        }
    });
    void tol;
    return out;
}
export { union };
