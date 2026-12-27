/*
    Photo Studio - adjustments

    make(type, params) turns an adjustment into one of three things:
        { f: [fr, fg, fb], step }   every channel on its own, 0..1 -> 0..1
        { l: fn(lum, out), step }   a colour for every brightness
        { c: fn(r, g, b, out) }     anything else, 0..1
    Adjustment layers use it on the graphics card through tables, Image >
    Adjustments and the tests on pixels, so there is one formula for both.
*/

import { rgbHsl, hslRgb, clamp } from "./color.js";
import { table } from "./gradient.js";

const LV = function () { return { b: 0, g: 1, w: 255, ob: 0, ow: 255 }; };
const RANGES = { r: [315, 345, 15, 45], y: [15, 45, 75, 105], g: [75, 105, 135, 165], c: [135, 165, 195, 225], b: [195, 225, 255, 285], mg: [255, 285, 315, 345] };

export const ADJUST = {
    bright: { name: "Brightness/Contrast", def: function () { return { b: 0, c: 0, legacy: false }; } },
    levels: { name: "Levels", def: function () { return { m: LV(), r: LV(), g: LV(), b: LV() }; } },
    curves: { name: "Curves", def: function () { const l = function () { return [[0, 0], [255, 255]]; }; return { m: l(), r: l(), g: l(), b: l() }; } },
    exposure: { name: "Exposure", def: function () { return { e: 0, o: 0, g: 1 }; } },
    vibrance: { name: "Vibrance", def: function () { return { v: 0, s: 0 }; } },
    hue: { name: "Hue/Saturation", def: function () { const p = { colorize: false, m: [0, 0, 0], co: [0, 25, 0], rng: {} }; Object.keys(RANGES).forEach(function (k) { p[k] = [0, 0, 0]; p.rng[k] = RANGES[k].slice(); }); return p; } },
    balance: { name: "Color Balance", def: function () { return { s: [0, 0, 0], m: [0, 0, 0], h: [0, 0, 0], keep: true }; } },
    bw: { name: "Black & White", def: function () { return { r: 40, y: 60, g: 40, c: 60, b: 20, m: 80, tint: false, color: [225, 211, 179] }; } },
    photo: { name: "Photo Filter", def: function () { return { color: [236, 138, 0], d: 25, keep: true }; } },
    mixer: { name: "Channel Mixer", def: function () { return { r: [100, 0, 0, 0], g: [0, 100, 0, 0], b: [0, 0, 100, 0], k: [40, 40, 20, 0], mono: false }; } },
    lookup: { name: "Color Lookup", def: function () { return { name: "", size: 0, data: null }; } },
    invert: { name: "Invert", def: function () { return {}; } },
    poster: { name: "Posterize", def: function () { return { n: 4 }; } },
    thresh: { name: "Threshold", def: function () { return { t: 128 }; } },
    gmap: { name: "Gradient Map", def: function () { return { g: { name: "Black, White", stops: [{ p: 0, c: [0, 0, 0], m: 0.5 }, { p: 1, c: [255, 255, 255], m: 0.5 }], alphas: [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }] }, rev: false }; } },
    select: { name: "Selective Color", def: function () { const p = { abs: false }; ["r", "y", "g", "c", "b", "m", "w", "n", "k"].forEach(function (k) { p[k] = [0, 0, 0, 0]; }); return p; } }
};

// the smooth curve through the points, as a function of 0..255
export function spline(pts) {
    const p = pts.slice().sort(function (a, b) { return a[0] - b[0]; }).filter(function (q, i, l) { return !i || q[0] > l[i - 1][0]; }), n = p.length;
    if (n === 1) { return function () { return p[0][1]; }; }
    const m = new Array(n).fill(0), u = new Array(n).fill(0);
    for (let i = 1; i < n - 1; i++) {
        const h0 = p[i][0] - p[i - 1][0], h1 = p[i + 1][0] - p[i][0], s = h0 / (h0 + h1), q = s * m[i - 1] + 2;
        m[i] = (s - 1) / q;
        u[i] = (6 * ((p[i + 1][1] - p[i][1]) / h1 - (p[i][1] - p[i - 1][1]) / h0) / (h0 + h1) - s * u[i - 1]) / q;
    }
    m[n - 1] = 0;
    for (let i = n - 2; i >= 0; i--) { m[i] = m[i] * m[i + 1] + u[i]; }
    return function (x) {
        if (x <= p[0][0]) { return p[0][1]; }
        if (x >= p[n - 1][0]) { return p[n - 1][1]; }
        let i = 0;
        while (x > p[i + 1][0]) { i++; }
        const h = p[i + 1][0] - p[i][0], a = (p[i + 1][0] - x) / h, b = 1 - a;
        return a * p[i][1] + b * p[i + 1][1] + ((a * a * a - a) * m[i] + (b * b * b - b) * m[i + 1]) * h * h / 6;
    };
}
function c01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function levelFn(l) {
    const b = l.b / 255, w = Math.max(b + 1 / 255, l.w / 255), g = 1 / Math.max(0.01, l.g), ob = l.ob / 255, ow = l.ow / 255;
    return function (x) { return ob + (ow - ob) * Math.pow(c01((x - b) / (w - b)), g); };
}
function curveFn(pts, map) { if (map) { return function (x) { const v = c01(x) * 255, i = Math.min(254, Math.floor(v)); return (map[i] + (map[i + 1] - map[i]) * (v - i)) / 255; }; } const s = spline(pts); return function (x) { return c01(s(x * 255) / 255); }; }
function chain(f, m) { return function (x) { return m(f(x)); }; }

// luminosity of c0 put into c (values 0..1), in place
function keepLum(o, l) {
    const d = l - (0.3 * o[0] + 0.59 * o[1] + 0.11 * o[2]);
    o[0] += d; o[1] += d; o[2] += d;
    const n = Math.min(o[0], o[1], o[2]), x = Math.max(o[0], o[1], o[2]);
    if (n < 0) { const k = l / (l - n || 1); for (let i = 0; i < 3; i++) { o[i] = l + (o[i] - l) * k; } }
    if (x > 1) { const k = (1 - l) / (x - l || 1); for (let i = 0; i < 3; i++) { o[i] = l + (o[i] - l) * k; } }
}
function saturate(r, g, b, s, o) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    if (d < 1e-6 || !s) { o[0] = r; o[1] = g; o[2] = b; return; }
    let k;
    if (s > 0) { const q = l < 0.5 ? d / (mx + mn) : d / (2 - mx - mn), a = s + q >= 1 ? q : 1 - s; k = 1 / Math.max(a, 1e-4); } else { k = 1 + s; }
    o[0] = c01(l + (r - l) * k); o[1] = c01(l + (g - l) * k); o[2] = c01(l + (b - l) * k);
}
// how much a hue (0..360) belongs to a range of four edges
function within(h, e) {
    const a = e[0], f = function (v) { return ((v - a) % 360 + 360) % 360; }, x = f(h), b = f(e[1]), c = f(e[2]), d = f(e[3]);
    return x > d ? 0 : x < b ? x / (b || 1) : x <= c ? 1 : (d - x) / (d - c || 1);
}

export function make(type, p) {
    const o3 = [0, 0, 0];
    if (type === "bright") {
        if (p.legacy) {
            const b = p.b / 255, c = p.c / 100, k = c < 0 ? 1 + c : c >= 1 ? 1e4 : 1 / (1 - c), f = function (x) { return c01((x + b - 0.5) * k + 0.5); };
            return { f: [f, f, f] };
        }
        // both ends stay where they are
        const g = Math.pow(2, -p.b / 100), c = p.c / 100;
        const f = function (x) { let v = p.b >= 0 ? 1 - Math.pow(1 - c01(x), 1 / g) : Math.pow(c01(x), g); if (p.b >= 0) { v = (v + Math.pow(c01(x), g)) / 2; } const s = v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) * (1 - v); return c01(c >= 0 ? v + (s - v) * c : v + (0.5 + (v - 0.5) * 0.4 - v) * -c); };
        return { f: [f, f, f] };
    }
    if (type === "levels") { const m = levelFn(p.m); return { f: ["r", "g", "b"].map(function (k) { return chain(levelFn(p[k]), m); }) }; }
    if (type === "curves") { const m = curveFn(p.m, p.maps && p.maps.m); return { f: ["r", "g", "b"].map(function (k) { return chain(curveFn(p[k], p.maps && p.maps[k]), m); }) }; }
    if (type === "exposure") { const k = Math.pow(2, p.e), f = function (x) { return c01(Math.pow(Math.max(0, Math.pow(c01(x), 2.2) * k + p.o), 1 / (2.2 * Math.max(0.01, p.g)))); }; return { f: [f, f, f] }; }
    if (type === "invert") { const f = function (x) { return 1 - x; }; return { f: [f, f, f] }; }
    if (type === "poster") { const n = Math.max(2, p.n), f = function (x) { return Math.min(n - 1, Math.floor(x * n)) / (n - 1); }; return { f: [f, f, f], step: true }; }
    if (type === "thresh") { return { l: function (l, o) { o[0] = o[1] = o[2] = l * 255 + 0.01 >= p.t ? 1 : 0; }, step: true }; }
    if (type === "gmap") { const t = table(p.g, 1024, [0, 0, 0], [255, 255, 255], p.rev); return { l: function (l, o) { const i = Math.round(c01(l) * 1023) * 4; o[0] = t[i] / 255; o[1] = t[i + 1] / 255; o[2] = t[i + 2] / 255; } }; }
    if (type === "vibrance") {
        const v = p.v / 100, s = p.s / 100;
        return { c: function (r, g, b, o) {
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
            // colours that are strong already, and skin, are treated gently
            const skin = r > g && g > b ? 1 - 0.5 * Math.min(1, (r - b) * 2) : 1, k = v >= 0 ? v * (1 - d) * skin : v * (0.5 + 0.5 * (1 - d));
            const l = 0.3 * r + 0.59 * g + 0.11 * b, q = 1 + k;
            saturate(c01(l + (r - l) * q), c01(l + (g - l) * q), c01(l + (b - l) * q), s, o);
        } };
    }
    if (type === "hue") {
        const light = function (o, l) { for (let i = 0; i < 3; i++) { o[i] = l >= 0 ? o[i] + (1 - o[i]) * l : o[i] * (1 + l); } };
        if (p.colorize) { return { c: function (r, g, b, o) { rgbHsl(r, g, b, o3); const l = p.co[2] / 100; hslRgb(p.co[0] / 360, p.co[1] / 100, o3[2], o); light(o, l); } }; }
        const own = ["r", "y", "g", "c", "b", "mg"].filter(function (k) { return p[k][0] || p[k][1] || p[k][2]; });
        return { c: function (r, g, b, o) {
            rgbHsl(r, g, b, o3);
            let h = p.m[0], s = p.m[1] / 100, l = p.m[2] / 100;
            if (o3[1] > 0) { for (let i = 0; i < own.length; i++) { const k = own[i], w = within(o3[0] * 360, p.rng[k]); if (w) { h += p[k][0] * w; s += p[k][1] / 100 * w; l += p[k][2] / 100 * w * o3[1]; } } }
            hslRgb(o3[0] + h / 360 + 1, o3[1], o3[2], o);
            saturate(o[0], o[1], o[2], clamp(s, -1, 1), o);
            light(o, clamp(l, -1, 1));
        } };
    }
    if (type === "balance") {
        const S = p.s, M = p.m, H = p.h;
        return { c: function (r, g, b, o) {
            const v = [r, g, b], l = (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
            for (let i = 0; i < 3; i++) {
                const x = v[i], sh = c01((1 / 3 - l) / 0.25 + 0.5) * 0.7, hi = c01((l - 2 / 3) / 0.25 + 0.5) * 0.7, mi = c01((l - 1 / 3) / 0.25 + 0.5) * c01((2 / 3 - l) / 0.25 + 0.5) * 0.7;
                o[i] = c01(x + S[i] / 100 * sh * 0.5 + M[i] / 100 * mi * 0.5 + H[i] / 100 * hi * 0.5);
            }
            if (p.keep) { rgbHsl(o[0], o[1], o[2], o3); hslRgb(o3[0], o3[1], l, o); }
        } };
    }
    if (type === "bw") {
        const w = [p.r / 100, p.g / 100, p.b / 100], two = [p.y / 100, p.c / 100, p.m / 100];
        rgbHsl(p.color[0] / 255, p.color[1] / 255, p.color[2] / 255, o3);
        const th = o3[0], ts = o3[1], tl = 0.3 * p.color[0] / 255 + 0.59 * p.color[1] / 255 + 0.11 * p.color[2] / 255;
        return { c: function (r, g, b, o) {
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b), md = r + g + b - mx - mn;
            const a = mx === r ? w[0] : mx === g ? w[1] : w[2], e = mn === b ? two[0] : mn === r ? two[1] : two[2];
            const v = c01(mn + (md - mn) * e + (mx - md) * a);
            if (!p.tint) { o[0] = o[1] = o[2] = v; return; }
            hslRgb(th, ts, 0.5, o);
            o[0] = p.color[0] / 255; o[1] = p.color[1] / 255; o[2] = p.color[2] / 255;
            void tl;
            keepLum(o, v);
        } };
    }
    if (type === "photo") {
        const d = p.d / 100, f = p.color.map(function (v) { return 1 - d + d * v / 255; });
        return { c: function (r, g, b, o) { o[0] = r * f[0]; o[1] = g * f[1]; o[2] = b * f[2]; if (p.keep) { keepLum(o, 0.3 * r + 0.59 * g + 0.11 * b); } } };
    }
    if (type === "mixer") {
        const q = p.mono ? [p.k, p.k, p.k] : [p.r, p.g, p.b];
        return { c: function (r, g, b, o) { for (let i = 0; i < 3; i++) { o[i] = c01((q[i][0] * r + q[i][1] * g + q[i][2] * b + q[i][3]) / 100); } } };
    }
    if (type === "lookup") {
        const n = p.size, t = p.data;
        if (!n || !t) { return { c: function (r, g, b, o) { o[0] = r; o[1] = g; o[2] = b; } }; }
        return { c: function (r, g, b, o) { tetra(t, n, c01(r) * (n - 1), c01(g) * (n - 1), c01(b) * (n - 1), o); o[0] = c01(o[0]); o[1] = c01(o[1]); o[2] = c01(o[2]); } };
    }
    if (type === "select") {
        const q = function (v, a, k) { let x = (-1 - a) * k - a; if (!p.abs) { x *= 1 - v; } return clamp(x, -v, 1 - v); };
        const use = ["r", "y", "g", "c", "b", "m", "w", "n", "k"].filter(function (k) { return p[k].some(Boolean); }).map(function (k) { return [k, p[k].map(function (v) { return v / 100; })]; });
        return { c: function (r, g, b, o) {
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b), md = r + g + b - mx - mn;
            let dr = 0, dg = 0, db = 0;
            for (let i = 0; i < use.length; i++) {
                const k = use[i][0], a = use[i][1];
                const w = k === "r" ? (r === mx ? mx - md : 0) : k === "g" ? (g === mx ? mx - md : 0) : k === "b" ? (b === mx ? mx - md : 0) : k === "c" ? (r === mn ? md - mn : 0) : k === "m" ? (g === mn ? md - mn : 0) : k === "y" ? (b === mn ? md - mn : 0) : k === "w" ? (mn > 0.5 ? mn * 2 - 1 : 0) : k === "k" ? (mx < 0.5 ? 1 - mx * 2 : 0) : 1 - Math.abs(mx - 0.5) - Math.abs(mn - 0.5);
                if (w > 0) { dr += q(r, a[0], a[3]) * w; dg += q(g, a[1], a[3]) * w; db += q(b, a[2], a[3]) * w; }
            }
            o[0] = c01(r + dr); o[1] = c01(g + dg); o[2] = c01(b + db);
        } };
    }
    return { c: function (r, g, b, o) { o[0] = r; o[1] = g; o[2] = b; } };
}

// read a cube of RGB values (red fastest) between its points
export function tetra(t, n, r, g, b, o) {
    const x = Math.min(n - 2, Math.floor(r)), y = Math.min(n - 2, Math.floor(g)), z = Math.min(n - 2, Math.floor(b)), fr = r - x, fg = g - y, fb = b - z;
    const at = (x + (y + z * n) * n) * 3, R = 3, G = 3 * n, B = 3 * n * n, all = R + G + B;
    let p1, p2, a, m, l;
    if (fr > fg) { if (fg > fb) { p1 = R; p2 = R + G; a = fr; m = fg; l = fb; } else if (fr > fb) { p1 = R; p2 = R + B; a = fr; m = fb; l = fg; } else { p1 = B; p2 = R + B; a = fb; m = fr; l = fg; } } else if (fb > fg) { p1 = B; p2 = G + B; a = fb; m = fg; l = fr; } else if (fb > fr) { p1 = G; p2 = G + B; a = fg; m = fb; l = fr; } else { p1 = G; p2 = R + G; a = fg; m = fr; l = fb; }
    for (let i = 0; i < 3; i++) { o[i] = (1 - a) * t[at + i] + (a - m) * t[at + p1 + i] + (m - l) * t[at + p2 + i] + l * t[at + all + i]; }
}

// RGBA samples in place; ch limits it to some channels: [true, false, true]
export function applyTo(d, max, type, params, ch) {
    const m = make(type, params), n = d.length, o = [0, 0, 0], q = ch || [true, true, true];
    if (m.f) {
        const lut = m.f.map(function (f) { const t = new (max > 255 ? Uint16Array : Uint8Array)(max + 1); for (let i = 0; i <= max; i++) { t[i] = Math.round(f(i / max) * max); } return t; });
        for (let i = 0; i < n; i += 4) { if (q[0]) { d[i] = lut[0][d[i]]; } if (q[1]) { d[i + 1] = lut[1][d[i + 1]]; } if (q[2]) { d[i + 2] = lut[2][d[i + 2]]; } }
        return d;
    }
    for (let i = 0; i < n; i += 4) {
        if (!d[i + 3]) { continue; }
        const r = d[i] / max, g = d[i + 1] / max, b = d[i + 2] / max;
        if (m.l) { m.l(0.3 * r + 0.59 * g + 0.11 * b, o); } else { m.c(r, g, b, o); }
        if (q[0]) { d[i] = o[0] * max + 0.5 | 0; }
        if (q[1]) { d[i + 1] = o[1] * max + 0.5 | 0; }
        if (q[2]) { d[i + 2] = o[2] * max + 0.5 | 0; }
    }
    return d;
}

// what the graphics card needs: { kind: "f" | "l" | "c", data, n, step }, RGBA floats
export function tables(type, params, cube) {
    const m = make(type, params), o = [0, 0, 0];
    if (m.f || m.l) {
        const n = 1024, d = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) { const x = i / (n - 1); if (m.f) { d[i * 4] = m.f[0](x); d[i * 4 + 1] = m.f[1](x); d[i * 4 + 2] = m.f[2](x); } else { m.l(x, o); d[i * 4] = o[0]; d[i * 4 + 1] = o[1]; d[i * 4 + 2] = o[2]; } d[i * 4 + 3] = 1; }
        return { kind: m.f ? "f" : "l", data: d, n: n, step: !!m.step };
    }
    const n = cube || 33, d = new Float32Array(n * n * n * 4);
    for (let b = 0, i = 0; b < n; b++) { for (let g = 0; g < n; g++) { for (let r = 0; r < n; r++, i += 4) { m.c(r / (n - 1), g / (n - 1), b / (n - 1), o); d[i] = o[0]; d[i + 1] = o[1]; d[i + 2] = o[2]; d[i + 3] = 1; } } }
    return { kind: "c", data: d, n: n };
}

// the same settings as another type's defaults? (nothing to do)
export function neutral(type, p) { return JSON.stringify(p) === JSON.stringify(ADJUST[type].def()) && !/invert|poster|thresh|gmap|bw/.test(type); }

/* ---------- automatic corrections ---------- */

// histograms of RGBA samples: [red, green, blue, luminosity], weighted with nothing but presence
export function histogram(d, max, step) {
    const h = [0, 1, 2, 3].map(function () { return new Uint32Array(256); }), s = (step || 1) * 4, k = max > 255 ? 257 : 1;
    for (let i = 0; i < d.length; i += s) { if (!d[i + 3]) { continue; } const r = d[i] / k | 0, g = d[i + 1] / k | 0, b = d[i + 2] / k | 0; h[0][r]++; h[1][g]++; h[2][b]++; h[3][(r * 77 + g * 151 + b * 28) >> 8]++; }
    return h;
}
function ends(h, clip) {
    let n = 0;
    for (let i = 0; i < 256; i++) { n += h[i]; }
    let a = 0, b = 255, s = 0;
    while (a < 254 && (s += h[a]) <= n * clip) { a++; }
    s = 0;
    while (b > a + 1 && (s += h[b]) <= n * clip) { b--; }
    return [a, b];
}
// levels settings for: tone (each channel), contrast (all together), color (each channel and neutral middle)
export function autoLevels(h, kind, clip) {
    const p = ADJUST.levels.def(), c = clip === undefined ? 0.001 : clip;
    if (kind === "contrast") { const e = [0, 1, 2].map(function (i) { return ends(h[i], c); }), b = Math.min(e[0][0], e[1][0], e[2][0]), w = Math.max(e[0][1], e[1][1], e[2][1]); p.m.b = b; p.m.w = w; return p; }
    ["r", "g", "b"].forEach(function (k, i) {
        const e = ends(h[i], c);
        p[k].b = e[0]; p[k].w = e[1];
        if (kind === "color") { let s = 0, n = 0; for (let v = 0; v < 256; v++) { s += c01((v - e[0]) / (e[1] - e[0])) * h[i][v]; n += h[i][v]; } p[k].mean = s / (n || 1); }
    });
    if (kind === "color") { const all = (p.r.mean + p.g.mean + p.b.mean) / 3; ["r", "g", "b"].forEach(function (k) { const m = clamp(p[k].mean, 0.05, 0.95); p[k].g = clamp(Math.log(m) / Math.log(clamp(all, 0.05, 0.95)), 0.4, 2.5); delete p[k].mean; }); }
    return p;
}
export function equalize(h) {
    const map = new Array(256), l = h[3];
    let n = 0, s = 0;
    for (let i = 0; i < 256; i++) { n += l[i]; }
    for (let i = 0; i < 256; i++) { s += l[i]; map[i] = Math.round(s / (n || 1) * 255); }
    return map;
}
