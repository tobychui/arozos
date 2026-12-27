/*
    Photo Studio - brushes

    A stroke lays dabs along the way of the pointer into a buffer that holds
    how much paint every pixel got, 0..65535. The buffer is then laid over
    the untouched layer in one go, so a stroke never gets darker where it
    crosses itself unless the flow says so.

    brush = {
        size, hard 0..100, round 1..100, angle, space % , flipX, flipY,
        tip     null for a round brush, or { w, h, d } with 0..255 paint
        shape   { on, size, sizeBy, fade, min, angle, angleBy, round, rmin }
        spread  { on, amount, both, count, countJ }
        color   { on, mix, hue, sat, bri, pure }
        flowing { on, op, opBy, flow, flowBy }
        noise, wet, smooth
    }
    ...By is "off", "fade", "pressure", "tilt", "direction" or "initial".
*/

import { Raster, TS, union } from "./raster.js";
import { lay } from "./blend.js";
import { toHsb, fromHsb } from "./color.js";
import { half } from "./transform.js";

export const BRUSH = {
    size: 13, hard: 0, round: 100, angle: 0, space: 25, spaceOn: true, flipX: false, flipY: false, tip: null,
    shape: { on: false, size: 0, sizeBy: "pressure", fade: 25, min: 0, angle: 0, angleBy: "off", round: 0, rmin: 25 },
    spread: { on: false, amount: 100, both: true, count: 1, countJ: 0 },
    color: { on: false, mix: 0, hue: 0, sat: 0, bri: 0, pure: 0 },
    flowing: { on: false, op: 0, opBy: "off", flow: 0, flowBy: "off", fade: 25 },
    noise: false, wet: false, smooth: true
};
export function brush(o) { const b = JSON.parse(JSON.stringify(BRUSH)); if (o) { Object.keys(o).forEach(function (k) { b[k] = o[k] && typeof o[k] === "object" && b[k] && typeof b[k] === "object" ? Object.assign({}, b[k], o[k]) : o[k]; }); } return b; }

/* ---------- one dab ---------- */

const FALL = 1024, curves = new Map();
// paint by squared distance from the middle, 0..1 of the radius
function falloff(hard, r) {
    // an edge is at least about a pixel wide
    const h = Math.min(hard / 100, Math.max(0, 1 - 1 / Math.max(1, r))), key = Math.round(h * 500);
    if (!curves.has(key)) {
        const t = new Float32Array(FALL + 1);
        for (let i = 0; i <= FALL; i++) { const d = Math.sqrt(i / FALL), u = d <= h ? 0 : (d - h) / (1 - h); t[i] = Math.pow(1 - u * u, 1 + (1 - h)); }
        curves.set(key, t);
    }
    return curves.get(key);
}
const small = new WeakMap();
function sized(tip, size) {
    let l = small.get(tip);
    if (!l) { l = [tip]; small.set(tip, l); }
    let i = 0, s = Math.max(tip.w, tip.h) / size;
    while (s >= 2) { i++; s /= 2; if (!l[i]) { const p = l[i - 1], q = half(p.d, p.w, p.h, 1, 255); l[i] = q; } }
    return l[i];
}
/*
    dab(buf, x, y, d): d = { size, hard, round 0..1, angle in radians, tip, flipX, flipY, flow 0..1, cap 0..1, hardEdge, noise }
    returns the box that was touched
*/
export function dab(buf, x, y, d) {
    const r = Math.max(0.5, d.size / 2), c = Math.cos(d.angle || 0), s = Math.sin(d.angle || 0), rd = Math.max(0.01, d.round === undefined ? 1 : d.round), cap = 65535 * (d.cap === undefined ? 1 : d.cap), flow = d.flow === undefined ? 1 : d.flow;
    let tip = null, hx, hy, lut = null, R = r;
    if (d.tip) { tip = sized(d.tip, d.size); const m = Math.max(d.tip.w, d.tip.h), a = r * d.tip.w / m, b = r * d.tip.h / m * rd; hx = Math.abs(c) * a + Math.abs(s) * b; hy = Math.abs(s) * a + Math.abs(c) * b; }
    else { if (!d.hardEdge) { R = r + 0.5; } lut = falloff(d.hardEdge ? 100 : d.hard, R); hx = Math.sqrt(R * R * c * c + R * R * rd * rd * s * s); hy = Math.sqrt(R * R * s * s + R * R * rd * rd * c * c); }
    const x0 = Math.floor(x - hx - 0.5), y0 = Math.floor(y - hy - 0.5), x1 = Math.ceil(x + hx + 0.5), y1 = Math.ceil(y + hy + 0.5), kr = FALL / (R * R), m = d.tip ? Math.max(d.tip.w, d.tip.h) / d.size : 0;
    Raster.cover(x0, y0, x1 - x0, y1 - y0, function (tx, ty, ax, ay, bx, by) {
        const t = buf.tileW(tx, ty);
        for (let j = ay; j < by; j++) {
            const dy = ty * TS + j + 0.5 - y;
            for (let i = ax, p = j * TS + ax; i < bx; i++, p++) {
                const dx = tx * TS + i + 0.5 - x, u = dx * c + dy * s, v = (dy * c - dx * s) / rd;
                let a;
                if (lut) {
                    const q = (u * u + v * v) * kr;
                    if (q >= FALL) { continue; }
                    a = d.hardEdge ? 1 : lut[q | 0];
                } else {
                    // a sampled tip, read between its pixels
                    const U = ((d.flipX ? -u : u) * m / (d.tip.w) + 0.5) * tip.w - 0.5, V = ((d.flipY ? -v : v) * m / (d.tip.h) + 0.5) * tip.h - 0.5, iu = Math.floor(U), iv = Math.floor(V);
                    if (iu < -1 || iv < -1 || iu >= tip.w || iv >= tip.h) { continue; }
                    const fu = U - iu, fv = V - iv, g = function (e, f) { return e < 0 || f < 0 || e >= tip.w || f >= tip.h ? 0 : tip.d[f * tip.w + e]; };
                    a = ((g(iu, iv) * (1 - fu) + g(iu + 1, iv) * fu) * (1 - fv) + (g(iu, iv + 1) * (1 - fu) + g(iu + 1, iv + 1) * fu) * fv) / 255;
                    if (d.hardEdge) { a = a >= 0.5 ? 1 : 0; }
                }
                if (d.noise && a < 1 && a > 0) { a = Math.max(0, Math.min(1, a + (Math.random() - 0.5) * 1.4 * Math.min(a, 1 - a) * 2)); }
                const w = t[p];
                if (w < cap) { t[p] = w + (cap - w) * a * flow + 0.5 | 0; }
            }
        }
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ---------- the way of the pointer ---------- */

/*
    new Stroke(brush, { flow 0..1, fg, bg, onDab, hardEdge })
    add(x, y, pressure, tilt) returns the box touched since the last call.
    onDab(x, y, d) takes over the painting when it is given.
*/
export class Stroke {
    constructor(b, o) {
        this.b = b; this.o = o || {}; this.buf = Raster.make(1, 65535, 0); this.box = null; this.n = 0; this.left = 0; this.last = null; this.seen = [];
        this.tint = b.color.on ? Raster.make(4, 255) : null;
    }
    add(x, y, pr, tilt) {
        pr = pr === undefined ? 1 : pr;
        const p = { x: x, y: y, p: pr, t: tilt || 0 }, l = this.last;
        let box = null;
        if (!l) { this.last = p; this.mid = p; box = this.put(p, 0); this.dir = 0; this.box = box; return box; }
        if (Math.hypot(x - l.x, y - l.y) < 0.01) { return null; }
        // a smooth line: curves between the middles of the way
        const m = { x: (l.x + x) / 2, y: (l.y + y) / 2, p: (l.p + pr) / 2, t: (l.t + p.t) / 2 }, a = this.mid;
        if (this.b.smooth) { box = this.curve(a, l, m); } else { box = this.line(a, l); box = union(box, this.line(l, m)); }
        this.mid = m;
        this.last = p;
        this.box = union(this.box, box);
        return box;
    }
    end() { if (!this.last || this.last === this.mid) { return null; } const b = this.line(this.mid, this.last); this.box = union(this.box, b); return b; }
    curve(a, c, b) {
        const n = Math.max(1, Math.ceil((Math.hypot(c.x - a.x, c.y - a.y) + Math.hypot(b.x - c.x, b.y - c.y)) / 3));
        let box = null, q = a;
        for (let i = 1; i <= n; i++) { const t = i / n, u = 1 - t, r = { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y, p: u * a.p + t * b.p, t: u * a.t + t * b.t }; box = union(box, this.line(q, r)); q = r; }
        return box;
    }
    line(a, b) {
        const d = Math.hypot(b.x - a.x, b.y - a.y), step = this.step || 1;
        let box = null, at = step - this.left;
        if (d < 1e-6) { return null; }
        if (this.dir === undefined || d > 0.3) { this.dir = Math.atan2(b.y - a.y, b.x - a.x); }
        if (this.first === undefined) { this.first = this.dir; }
        while (at <= d) { const t = at / d; box = union(box, this.put({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, p: a.p + (b.p - a.p) * t, t: a.t + (b.t - a.t) * t }, this.dir)); this.left = 0; at += this.step; if (!this.step) { break; } this.at = at; }
        this.left = d - (at - this.step);
        return box;
    }
    by(kind, p, fade) { return kind === "pressure" ? p.p : kind === "fade" ? Math.max(0, 1 - this.n / Math.max(1, fade)) : kind === "tilt" ? 1 - p.t : 1; }
    put(p, dir) {
        const b = this.b, R = Math.random, sh = b.shape, k = this.by(sh.on ? sh.sizeBy : "off", p, sh.fade);
        let box = null, size = b.size, angle = b.angle, round = b.round / 100;
        if (sh.on) {
            const lo = sh.min / 100;
            size *= (lo + (1 - lo) * k) * (1 - R() * sh.size / 100 * (1 - lo));
            angle += (R() - 0.5) * 360 * sh.angle / 100 + (sh.angleBy === "direction" ? -dir * 180 / Math.PI : sh.angleBy === "initial" ? -(this.first || dir) * 180 / Math.PI : 0);
            round *= 1 - R() * sh.round / 100 * (1 - sh.rmin / 100);
        }
        const f = b.flowing, sc = b.spread, op = f.on ? this.by(f.opBy, p, f.fade) * (1 - R() * f.op / 100) : 1, fl = (this.o.flow === undefined ? 1 : this.o.flow) * (f.on ? this.by(f.flowBy, p, f.fade) * (1 - R() * f.flow / 100) : 1);
        this.step = Math.max(0.5, b.spaceOn === false ? Math.max(1, size * 0.1) : size * Math.max(1, b.space) / 100 * (b.tip ? 1 : Math.max(0.2, Math.min(1, round * 1.0))));
        const n = sc.on ? Math.max(1, Math.round(sc.count * (1 - R() * sc.countJ / 100))) : 1;
        for (let i = 0; i < n; i++) {
            let x = p.x, y = p.y;
            if (sc.on) { const q = (R() * 2 - 1) * sc.amount / 100 * b.size, w = (R() * 2 - 1) * sc.amount / 100 * b.size; x += -Math.sin(dir) * q + (sc.both ? Math.cos(dir) * w : 0); y += Math.cos(dir) * q + (sc.both ? Math.sin(dir) * w : 0); }
            const d = { size: Math.max(1, size), hard: b.hard, round: round, angle: -angle * Math.PI / 180, tip: b.tip, flipX: b.flipX, flipY: b.flipY, flow: fl, cap: op, hardEdge: this.o.hardEdge, noise: b.noise };
            if (this.o.onDab) { box = union(box, this.o.onDab(x, y, d, p)); } else {
                const t = dab(this.buf, x, y, d);
                if (this.tint) { this.stain(x, y, d, t); }
                box = union(box, t);
            }
        }
        this.n++;
        return box;
    }
    // colour that changes from dab to dab needs a coloured buffer
    stain(x, y, d, b) {
        const c = this.b.color, R = function (v) { return (Math.random() * 2 - 1) * v / 100; }, one = Raster.make(1, 65535, 0), self = this;
        let v = Math.random() * 100 < c.mix ? this.o.bg : this.o.fg;
        const q = toHsb(v);
        v = fromHsb(q[0] + R(c.hue) * 180, Math.max(0, Math.min(100, q[1] + R(c.sat) * 100 + c.pure)), Math.max(0, Math.min(100, q[2] + R(c.bri) * 100)));
        dab(one, x, y, Object.assign({}, d, { cap: 1 }));
        one.each(function (m, tx, ty) { lay(self.tint.tileW(tx, ty), 255, v, function (i) { return m[i] / 65535; }, "norm"); });
        void b;
    }
}

/*
    Lay a stroke over the layer: compose(base, live, buf, box, o) -> Raster
        base   the layer before the stroke; live the result so far (or base)
        box    what has to be done again, in layer pixels
        o      { color [r, g, b] 0..255, tint, op 0..1, mode, lock, sel, dx, dy, src(x, y, w, h, was), wet, chan }
    sel is the selection, dx, dy the place of the layer. src gives other
    pixels than a colour (clone stamp, history brush, dodge, ...).
*/
export function compose(base, live, buf, box, o) {
    const r = live.edit(), max = base.max, k = max > 255 ? 257 : 1, color = o.color ? [o.color[0] * k, o.color[1] * k, o.color[2] * k] : null, op = o.op === undefined ? 1 : o.op;
    Raster.cover(box.x, box.y, box.w, box.h, function (tx, ty, x0, y0, x1, y1) {
        const m = buf.tile(tx, ty);
        if (!m) { return; }
        const w = x1 - x0, h = y1 - y0, X = tx * TS + x0, Y = ty * TS + y0, sel = o.sel ? o.sel.readRect(X + o.dx, Y + o.dy, w, h) : null, d = base.readRect(X, Y, w, h), t = r.tileW(tx, ty), tint = o.tint && o.tint.tile(tx, ty) ? o.tint.readRect(X, Y, w, h) : null;
        const cover = function (i) { let a = m[(y0 + (i / w | 0)) * TS + x0 + i % w] / 65535; if (o.wet && a > 0) { a = a < 0.5 ? a * 1.1 : 0.55 + (0.5 - Math.abs(a - 0.5)) * 0.4 - (a - 0.5) * 0.45; } return a * op * (sel ? sel[i] / 255 : 1); };
        if (base.ch === 1) { const v = o.gray === undefined ? 0 : o.gray * k; for (let i = 0; i < d.length; i++) { const a = cover(i), s = o.src ? o.src(X, Y, w, h, d)[i] : v; d[i] = d[i] + (s - d[i]) * a + 0.5 | 0; } }
        else {
            const was = o.chan ? d.slice() : null;
            lay(d, max, tint ? up(tint, k) : o.src ? o.src(X, Y, w, h, d) : color, cover, o.mode || "norm", o.lock);
            if (was) { for (let i = 0; i < d.length; i += 4) { for (let c = 0; c < 3; c++) { if (!o.chan[c]) { d[i + c] = was[i + c]; } } d[i + 3] = was[i + 3]; } }
        }
        for (let y = 0; y < h; y++) { t.set(d.subarray(y * w * base.ch, (y + 1) * w * base.ch), ((y0 + y) * TS + x0) * base.ch); }
    });
    return r;
}
function up(d, k) { if (k === 1) { return d; } const o = new Uint16Array(d.length); for (let i = 0; i < d.length; i++) { o[i] = d[i] * k; } return o; }

/* ---------- tips and presets that come with the app ---------- */

function rnd(seed) { let s = seed >>> 0; return function () { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function make(n, fn) { const d = new Uint8ClampedArray(n * n); for (let y = 0; y < n; y++) { for (let x = 0; x < n; x++) { d[y * n + x] = fn((x + 0.5) / n * 2 - 1, (y + 0.5) / n * 2 - 1) * 255; } } return { w: n, h: n, d: d }; }
function blots(n, seed, count, lo, hi, soft) {
    const r = rnd(seed), l = [];
    for (let i = 0; i < count; i++) { const a = r() * 6.283, q = Math.sqrt(r()) * (1 - hi); l.push([Math.cos(a) * q, Math.sin(a) * q, lo + r() * (hi - lo), 0.45 + r() * 0.55]); }
    return make(n, function (x, y) { let v = 0; l.forEach(function (b) { const d = Math.hypot(x - b[0], y - b[1]) / b[2]; if (d < 1) { v = Math.max(v, b[3] * Math.min(1, (1 - d) * soft)); } }); return v; });
}
function star(n, arms) { return make(n, function (x, y) { const a = Math.atan2(y, x), d = Math.hypot(x, y), k = Math.pow(Math.abs(Math.cos(a * arms / 2)), 18); return Math.max(0, 1 - d) * (k * 0.9 * Math.max(0, 1 - d) + Math.exp(-d * d * 60)); }); }
function leaf(n, bend) { return make(n, function (x, y) { const c = bend * (1 - y * y) * 0.5, w = 0.32 * Math.pow(Math.max(0, 1 - y * y), 0.8) * (1 - y * 0.35), d = Math.abs(x - c); return d < w ? (d < 0.025 ? 0.45 : Math.min(1, (w - d) * 14)) : 0; }); }
function blade(n) { return make(n, function (x, y) { const h = 1 - (y + 1) / 2, c = -0.55 * h * h + 0.25, w = 0.13 * (1 - h) + 0.012, d = Math.abs(x - c); return d < w ? Math.min(1, (w - d) * 30) : 0; }); }
let tips = null;
export function builtinTips() {
    if (!tips) {
        const r = rnd(5), bristle = [];
        for (let i = 0; i < 46; i++) { bristle.push([r() * 1.8 - 0.9, r() * 0.5 - 0.25, 0.03 + r() * 0.07, 0.4 + r() * 0.6]); }
        tips = {
            chalk: blots(96, 3, 260, 0.03, 0.13, 3), charcoal: blots(96, 8, 420, 0.015, 0.08, 2.4), spatter: blots(128, 12, 70, 0.02, 0.17, 6), sponge: blots(128, 21, 150, 0.03, 0.12, 3),
            bristle: make(96, function (x, y) { let v = 0; bristle.forEach(function (b) { const d = Math.hypot(x - b[0], (y - b[1]) * 0.7) / b[2]; if (d < 1) { v = Math.max(v, b[3] * Math.min(1, (1 - d) * 3)); } }); return v; }),
            star: star(128, 4), leaf: leaf(128, 0.35), grass: blade(128), square: make(32, function (x, y) { return Math.max(Math.abs(x), Math.abs(y)) < 0.95 ? 1 : 0; })
        };
    }
    return tips;
}
export const PRESETS = [].concat(
    [30, 30, 30].map(function (s, i) { return [["Soft Round", { size: s, hard: 0 }], ["Hard Round", { size: s, hard: 100 }], ["Soft Round Pressure Size", { size: s, hard: 0, shape: { on: true, sizeBy: "pressure" } }]][i]; }),
    [["Hard Round Pressure Size", { size: 30, hard: 100, shape: { on: true, sizeBy: "pressure" } }], ["Soft Round Pressure Opacity", { size: 30, hard: 0, flowing: { on: true, opBy: "pressure" } }], ["Hard Round Pressure Opacity", { size: 30, hard: 100, flowing: { on: true, opBy: "pressure" } }], ["Flat", { size: 30, hard: 90, round: 25, angle: 45, space: 8 }], ["Airbrush Soft", { size: 200, hard: 0, space: 5 }]],
    [1, 3, 5, 9, 13, 19].map(function (s) { return ["Hard Round " + s, { size: s, hard: 100 }]; }), [5, 9, 13, 17, 21, 27, 35, 45, 65, 100, 200, 300].map(function (s) { return ["Soft Round " + s, { size: s, hard: 0 }]; }),
    [["Chalk", { size: 60, tipName: "chalk", space: 10, shape: { on: true, angle: 30, sizeBy: "off" } }], ["Charcoal", { size: 59, tipName: "charcoal", space: 6, shape: { on: true, angle: 100, sizeBy: "pressure", min: 30 } }], ["Spatter", { size: 46, tipName: "spatter", space: 30, shape: { on: true, angle: 100, size: 40, sizeBy: "off" }, spread: { on: true, amount: 40 } }], ["Sponge", { size: 80, tipName: "sponge", space: 25, shape: { on: true, angle: 100, sizeBy: "off" }, flowing: { on: true, flow: 40 } }], ["Dry Brush", { size: 60, tipName: "bristle", space: 3, shape: { on: true, angleBy: "direction", sizeBy: "off" } }], ["Square", { size: 24, tipName: "square", space: 15 }], ["Star", { size: 70, tipName: "star", space: 60, shape: { on: true, size: 80, sizeBy: "off", angle: 20 }, spread: { on: true, amount: 120 } }], ["Scattered Leaves", { size: 95, tipName: "leaf", space: 45, shape: { on: true, size: 60, angle: 100, sizeBy: "off", round: 40 }, spread: { on: true, amount: 110, count: 2 }, color: { on: true, mix: 100, hue: 6, sat: 10, bri: 12 } }], ["Grass", { size: 112, tipName: "grass", space: 20, shape: { on: true, size: 70, angle: 8, sizeBy: "off" }, spread: { on: true, amount: 40, both: false }, color: { on: true, mix: 100, hue: 4, sat: 12, bri: 12 } }], ["Pencil", { size: 3, hard: 100, space: 10, noise: true, shape: { on: true, sizeBy: "pressure", min: 40 }, flowing: { on: true, opBy: "pressure" } }]]
).map(function (p) { return { name: p[0], b: p[1] }; });
// a preset as a brush, with its tip looked up
export function fromPreset(p, own) { const b = brush(p.b); if (p.b.tipName) { b.tip = builtinTips()[p.b.tipName] || (own && own[p.b.tipName]) || null; b.tipName = p.b.tipName; } return b; }
