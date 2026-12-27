/*
    Photo Studio - filters

    A filter is run(s, p, c) -> new RGBA samples
        s   { d, w, h, max }        the pixels, colours not multiplied with alpha
        p   the settings, see args
        c   { fg, bg, x0, y0, W, H, seed }   colours 0..255, where the pixels
            are on the canvas and how big that is
    args describe the dialog: [key, label, kind, default, min, max, unit | choices]
        kinds: num, pick, check, angle, kernel, waves
    reach(p) says how many pixels around a place the filter looks at.
*/

import { blur4, blur1 } from "./blur.js";
import { samples } from "./raster.js";
import { rgbHsl, hslRgb } from "./color.js";
import { reader } from "./transform.js";

const n = function (k, l, d, a, b, u) { return [k, l, "num", d, a, b, u]; }, pick = function (k, l, d, o) { return [k, l, "pick", d, o]; }, yes = function (k, l, d) { return [k, l, "check", d]; }, ang = function (k, l, d) { return [k, l, "angle", d]; };
const like = function (s) { return samples(s.max, s.d.length); };
const cl = function (v, m) { return v < 0 ? 0 : v > m ? m : v + 0.5 | 0; };
function rand(seed) { let s = seed >>> 0; return function () { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// a number for a place, the same every time
function hash(x, y, k) { let h = Math.imul(x + 40009, 0x9e3779b1) ^ Math.imul(y + 40013, 0x85ebca77) ^ Math.imul(k + 7, 0xc2b2ae3d); h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15; return (h >>> 0) / 4294967296; }

function mix(s, b, fn) { const o = like(s), m = s.max; for (let i = 0; i < o.length; i += 4) { o[i] = cl(fn(s.d[i], b[i], i), m); o[i + 1] = cl(fn(s.d[i + 1], b[i + 1], i + 1), m); o[i + 2] = cl(fn(s.d[i + 2], b[i + 2], i + 2), m); o[i + 3] = s.d[i + 3]; } return o; }
function each(s, fn) { const o = like(s), t = [0, 0, 0, 0], m = s.max; for (let y = 0, i = 0; y < s.h; y++) { for (let x = 0; x < s.w; x++, i += 4) { t[3] = s.d[i + 3]; fn(x, y, i, t); o[i] = cl(t[0], m); o[i + 1] = cl(t[1], m); o[i + 2] = cl(t[2], m); o[i + 3] = cl(t[3], m); } } return o; }
// every pixel from another place; edge: "repeat", "wrap" or "clear"
function warp(s, fn, edge) {
    const g = reader(s.d, s.w, s.h, 4, s.max, "bilinear", edge !== "clear"), p = [0, 0];
    return each(s, function (x, y, i, t) { fn(x + 0.5, y + 0.5, p); if (edge === "wrap") { p[0] = ((p[0] % s.w) + s.w) % s.w; p[1] = ((p[1] % s.h) + s.h) % s.h; } g(p[0], p[1], t); });
}
function grey(s) { const g = new Float32Array(s.w * s.h); for (let i = 0, p = 0; i < g.length; i++, p += 4) { g[i] = (0.3 * s.d[p] + 0.59 * s.d[p + 1] + 0.11 * s.d[p + 2]) / s.max; } return g; }

// median of a square, with a running histogram; alpha stays
function median(s, r, pickAt) {
    const o = like(s), w = s.w, h = s.h, deep = s.max > 255, B = 256, k = deep ? 257 : 1, H = [0, 1, 2].map(function () { return new Uint16Array(B); });
    for (let y = 0; y < h; y++) {
        H.forEach(function (q) { q.fill(0); });
        let cnt = 0;
        const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
        const add = function (x, v) { for (let j = y0; j <= y1; j++) { const p = (j * w + x) * 4; if (!s.d[p + 3]) { continue; } H[0][s.d[p] / k | 0] += v; H[1][s.d[p + 1] / k | 0] += v; H[2][s.d[p + 2] / k | 0] += v; cnt += v; } };
        for (let x = 0; x <= Math.min(r, w - 1); x++) { add(x, 1); }
        for (let x = 0; x < w; x++) {
            const p = (y * w + x) * 4;
            if (x > 0) { if (x + r < w) { add(x + r, 1); } if (x - r - 1 >= 0) { add(x - r - 1, -1); } }
            o[p + 3] = s.d[p + 3];
            if (!cnt) { continue; }
            for (let c = 0; c < 3; c++) { let t = pickAt === undefined ? cnt / 2 : pickAt * (cnt - 1) + 0.5, v = 0; const q = H[c]; while (v < 255 && (t -= q[v]) > 0) { v++; } o[p + c] = v * k; }
        }
    }
    return o;
}
// the lightest or darkest value near a pixel, on each axis in turn (van Herk)
function extreme(s, r, big, round) {
    const w = s.w, h = s.h;
    let d = s.d;
    const line = function (len, get, set) { const q = new Int32Array(len); let a = 0, b = 0; const v = new Float32Array(len); for (let i = 0; i < len; i++) { v[i] = big ? get(i) : -get(i); } for (let i = 0; i < len + r; i++) { if (i < len) { while (b > a && v[q[b - 1]] <= v[i]) { b--; } q[b++] = i; } const c = i - r; if (c >= 0) { while (q[a] < c - r) { a++; } set(c, big ? v[q[a]] : -v[q[a]]); } } };
    if (round && r > 1) {
        // rings of a disc
        const o = like(s), R = [];
        for (let y = -r; y <= r; y++) { R.push(Math.floor(Math.sqrt((r + 0.35) * (r + 0.35) - y * y))); }
        for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const p = (y * w + x) * 4; let a = d[p], b = d[p + 1], c = d[p + 2]; for (let j = -r; j <= r; j++) { const Y = y + j; if (Y < 0 || Y >= h) { continue; } const e = R[j + r]; for (let i = Math.max(-e, -x), z = (Y * w + x + i) * 4; i <= e && x + i < w; i++, z += 4) { if (!d[z + 3]) { continue; } if (big ? d[z] > a : d[z] < a) { a = d[z]; } if (big ? d[z + 1] > b : d[z + 1] < b) { b = d[z + 1]; } if (big ? d[z + 2] > c : d[z + 2] < c) { c = d[z + 2]; } } } o[p] = a; o[p + 1] = b; o[p + 2] = c; o[p + 3] = d[p + 3]; } }
        return o;
    }
    const a = like(s), o = like(s);
    for (let c = 0; c < 3; c++) { for (let y = 0; y < h; y++) { line(w, function (i) { return d[(y * w + i) * 4 + c]; }, function (i, v) { a[(y * w + i) * 4 + c] = v; }); } for (let x = 0; x < w; x++) { line(h, function (i) { return a[(i * w + x) * 4 + c]; }, function (i, v) { o[(i * w + x) * 4 + c] = v; }); } }
    for (let i = 3; i < o.length; i += 4) { o[i] = d[i]; }
    return o;
}
// soft noise: 0..1, repeats after p squares
function clouds(x, y, seed, oct) {
    let v = 0, a = 0.5, s = 0;
    for (let k = 0; k < oct; k++) {
        const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy, u = fx * fx * (3 - 2 * fx), w = fy * fy * (3 - 2 * fy);
        const p = hash(ix, iy, seed + k), q = hash(ix + 1, iy, seed + k), r = hash(ix, iy + 1, seed + k), t = hash(ix + 1, iy + 1, seed + k);
        v += a * (p + (q - p) * u + (r - p) * w + (p - q - r + t) * u * w); s += a; a *= 0.55; x *= 2; y *= 2;
    }
    return v / s;
}
function kernel(s, k, w, add, div) {
    const r = (w - 1) / 2, o = like(s), W = s.w, Hh = s.h, d = s.d, use = [];
    k.forEach(function (v, i) { if (v) { use.push([i % w - r, Math.floor(i / w) - r, v / div]); } });
    for (let y = 0; y < Hh; y++) { for (let x = 0; x < W; x++) { let a = 0, b = 0, c = 0; for (let i = 0; i < use.length; i++) { const q = use[i], X = x + q[0], Y = y + q[1], p = ((Y < 0 ? 0 : Y >= Hh ? Hh - 1 : Y) * W + (X < 0 ? 0 : X >= W ? W - 1 : X)) * 4; a += d[p] * q[2]; b += d[p + 1] * q[2]; c += d[p + 2] * q[2]; } const p = (y * W + x) * 4; o[p] = cl(a + add, s.max); o[p + 1] = cl(b + add, s.max); o[p + 2] = cl(c + add, s.max); o[p + 3] = d[p + 3]; } }
    return o;
}
// average along a way through the picture
function along(s, steps, fn) {
    const g = reader(s.d, s.w, s.h, 4, s.max, "bilinear", true), q = [0, 0, 0, 0], p = [0, 0];
    return each(s, function (x, y, i, t) { let a = 0, b = 0, c = 0, e = 0; const N = steps(x, y); for (let k = 0; k < N; k++) { fn(x + 0.5, y + 0.5, N > 1 ? k / (N - 1) : 0.5, p); g(p[0], p[1], q); a += q[0] * q[3]; b += q[1] * q[3]; c += q[2] * q[3]; e += q[3]; } t[0] = e ? a / e : 0; t[1] = e ? b / e : 0; t[2] = e ? c / e : 0; t[3] = e / N; });
}
// blur that stops at edges
function surface(s, r, th) {
    const o = like(s), w = s.w, h = s.h, d = s.d, T = th * s.max / 255 * 2.5 || 1, st = r > 12 ? 3 : r > 5 ? 2 : 1;
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const p = (y * w + x) * 4; for (let c = 0; c < 3; c++) { const v = d[p + c]; let a = 0, b = 0; for (let j = -r; j <= r; j += st) { const Y = y + j; if (Y < 0 || Y >= h) { continue; } for (let i = -r; i <= r; i += st) { const X = x + i; if (X < 0 || X >= w) { continue; } const q = d[(Y * w + X) * 4 + c], k = 1 - Math.abs(q - v) / T; if (k > 0) { a += q * k; b += k; } } } o[p + c] = b ? cl(a / b, s.max) : v; } o[p + 3] = d[p + 3]; } }
    return o;
}
// blur in the shape of an aperture
function lens(s, r, blades, turn, bright, over) {
    const R = Math.ceil(r), row = [], w = s.w, h = s.h, m = s.max, th = over / 255;
    for (let y = -R; y <= R; y++) { let a = null, b = 0; for (let x = -R; x <= R; x++) { const q = Math.hypot(x, y), t = Math.atan2(y, x) + turn, k = blades > 2 ? Math.cos(Math.PI / blades) / Math.cos(((t % (2 * Math.PI / blades)) + 2 * Math.PI / blades) % (2 * Math.PI / blades) - Math.PI / blades) : 1; if (q <= r * k + 0.3) { if (a === null) { a = x; } b = x; } } if (a !== null) { row.push([y, a, b]); } }
    // sums along the rows make every row of the aperture two reads
    const sum = [0, 1, 2, 3].map(function () { return new Float64Array((w + 1) * h); }), o = like(s);
    for (let y = 0; y < h; y++) { let a = 0, b = 0, c = 0, e = 0; for (let x = 0; x < w; x++) { const p = (y * w + x) * 4, al = s.d[p + 3] / m, l = Math.max(s.d[p], s.d[p + 1], s.d[p + 2]) / m, k = al * (1 + (l > th ? bright / 10 * (l - th) / (1.001 - th) : 0)), i = y * (w + 1) + x + 1; a += s.d[p] * k; b += s.d[p + 1] * k; c += s.d[p + 2] * k; e += k; sum[0][i] = a; sum[1][i] = b; sum[2][i] = c; sum[3][i] = e; } }
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { let a = 0, b = 0, c = 0, e = 0; for (let k = 0; k < row.length; k++) { const q = row[k], Y = Math.max(0, Math.min(h - 1, y + q[0])), l = Y * (w + 1) + Math.max(0, Math.min(w, x + q[1])), u = Y * (w + 1) + Math.max(0, Math.min(w, x + q[2] + 1)); a += sum[0][u] - sum[0][l]; b += sum[1][u] - sum[1][l]; c += sum[2][u] - sum[2][l]; e += sum[3][u] - sum[3][l]; } const p = (y * w + x) * 4; if (e > 0) { o[p] = cl(a / e, m); o[p + 1] = cl(b / e, m); o[p + 2] = cl(c / e, m); } o[p + 3] = s.d[p + 3]; } }
    return o;
}
function sharpen(s, amount, sigma, th) { const b = blur4(s.d, s.w, s.h, s.max, sigma, sigma), k = amount / 100, T = th * s.max / 255; return mix(s, b, function (v, q) { const e = v - q; return Math.abs(e) < T ? v : v + e * k; }); }
// middle of the canvas inside these pixels
function mid(s, c) { return [(c.W === undefined ? s.w : c.W) / 2 - (c.x0 || 0), (c.H === undefined ? s.h : c.H) / 2 - (c.y0 || 0), c.W === undefined ? s.w : c.W, c.H === undefined ? s.h : c.H]; }
const all = function () { return 1e9; };

export const FILTERS = {
    /* blur */
    average: { name: "Average", group: "Blur", args: [], reach: all, run: function (s) { let a = 0, b = 0, c = 0, e = 0; for (let i = 0; i < s.d.length; i += 4) { const k = s.d[i + 3]; a += s.d[i] * k; b += s.d[i + 1] * k; c += s.d[i + 2] * k; e += k; } e = e || 1; return each(s, function (x, y, i, t) { t[0] = a / e; t[1] = b / e; t[2] = c / e; }); } },
    blur: { name: "Blur", group: "Blur", args: [], reach: function () { return 3; }, run: function (s) { return blur4(s.d, s.w, s.h, s.max, 0.55, 0.55); } },
    blurmore: { name: "Blur More", group: "Blur", args: [], reach: function () { return 5; }, run: function (s) { return blur4(s.d, s.w, s.h, s.max, 1.1, 1.1); } },
    box: { name: "Box Blur", group: "Blur", args: [n("r", "Radius", 10, 1, 999, "Pixels")], reach: function (p) { return p.r + 1; }, run: function (s, p) { return blur4(s.d, s.w, s.h, s.max, p.r, p.r, true); } },
    gauss: { name: "Gaussian Blur", group: "Blur", args: [n("r", "Radius", 1, 0.1, 1000, "Pixels")], reach: function (p) { return Math.ceil(p.r * 3) + 1; }, run: function (s, p) { return blur4(s.d, s.w, s.h, s.max, p.r, p.r); } },
    lens: { name: "Lens Blur", group: "Blur", args: [pick("shape", "Shape", 6, [[3, "Triangle"], [4, "Square"], [5, "Pentagon"], [6, "Hexagon"], [7, "Heptagon"], [8, "Octagon"], [0, "Circle"]]), n("r", "Radius", 15, 0, 100), n("turn", "Rotation", 0, 0, 360), n("bright", "Brightness", 0, 0, 100), n("over", "Threshold", 255, 0, 255), n("noise", "Noise", 0, 0, 100)], reach: function (p) { return p.r + 1; }, run: function (s, p, c) { const o = p.r > 0 ? lens(s, p.r, p.shape, p.turn * Math.PI / 180, p.bright, p.over) : s.d.slice(); return p.noise ? FILTERS.noise.run({ d: o, w: s.w, h: s.h, max: s.max }, { a: p.noise / 4, dist: "gauss", mono: true }, c) : o; } },
    motion: { name: "Motion Blur", group: "Blur", args: [ang("a", "Angle", 0), n("d", "Distance", 10, 1, 999, "Pixels")], reach: function (p) { return p.d / 2 + 1; }, run: function (s, p) { const a = -p.a * Math.PI / 180, dx = Math.cos(a) * p.d, dy = Math.sin(a) * p.d, N = Math.max(2, Math.min(160, Math.ceil(p.d))); return along(s, function () { return N; }, function (x, y, t, q) { q[0] = x + dx * (t - 0.5); q[1] = y + dy * (t - 0.5); }); } },
    radial: { name: "Radial Blur", group: "Blur", args: [n("n", "Amount", 10, 1, 100), pick("kind", "Blur Method", "spin", [["spin", "Spin"], ["zoom", "Zoom"]]), pick("q", "Quality", "good", [["draft", "Draft"], ["good", "Good"], ["best", "Best"]])], reach: all, run: function (s, p, c) {
        const m = mid(s, c), N = { draft: 12, good: 28, best: 70 }[p.q], k = p.n / 100;
        if (p.kind === "zoom") { return along(s, function () { return N; }, function (x, y, t, q) { const e = 1 - t * k * 0.6; q[0] = m[0] + (x - m[0]) * e; q[1] = m[1] + (y - m[1]) * e; }); }
        return along(s, function (x, y) { return Math.max(2, Math.min(N, Math.ceil(Math.hypot(x - m[0], y - m[1]) * k * 0.7))); }, function (x, y, t, q) { const a = (t - 0.5) * k * 0.7, co = Math.cos(a), si = Math.sin(a), X = x - m[0], Y = y - m[1]; q[0] = m[0] + X * co - Y * si; q[1] = m[1] + X * si + Y * co; });
    } },
    surface: { name: "Surface Blur", group: "Blur", args: [n("r", "Radius", 5, 1, 100, "Pixels"), n("t", "Threshold", 15, 2, 255, "levels")], reach: function (p) { return p.r; }, run: function (s, p) { return surface(s, Math.round(p.r), p.t); } },
    iris: { name: "Iris Blur", group: "Blur", args: [n("r", "Blur", 15, 0, 200, "px"), n("size", "Size", 60, 5, 200, "%"), n("round", "Roundness", 100, 10, 100, "%"), n("fade", "Transition", 50, 1, 100, "%"), n("cx", "Center X", 50, 0, 100, "%"), n("cy", "Center Y", 50, 0, 100, "%")], reach: function (p) { return p.r * 2; }, run: function (s, p, c) { const m = mid(s, c); return field(s, p.r, function (x, y) { const d = Math.hypot((x - m[0] + m[2] / 2 - m[2] * p.cx / 100) / (m[2] / 2), (y - m[1] + m[3] / 2 - m[3] * p.cy / 100) / (m[3] / 2) * 100 / p.round) / (p.size / 100); return (d - (1 - p.fade / 100)) / (p.fade / 100); }); } },
    tilt: { name: "Tilt-Shift", group: "Blur", args: [n("r", "Blur", 15, 0, 200, "px"), n("at", "Position", 50, 0, 100, "%"), n("size", "Sharp Area", 20, 0, 100, "%"), n("fade", "Transition", 25, 1, 100, "%"), ang("a", "Angle", 0)], reach: function (p) { return p.r * 2; }, run: function (s, p, c) { const m = mid(s, c), a = p.a * Math.PI / 180, co = Math.cos(a), si = Math.sin(a); return field(s, p.r, function (x, y) { const d = Math.abs((x - m[0]) * si + (y - m[1] + m[3] / 2 - m[3] * p.at / 100) * co) / m[3]; return (d - p.size / 200) / (p.fade / 100); }); } },

    /* sharpen */
    sharp: { name: "Sharpen", group: "Sharpen", args: [], reach: function () { return 1; }, run: function (s) { return kernel(s, [-1, -2, -1, -2, 24, -2, -1, -2, -1], 3, 0, 12); } },
    sharpedge: { name: "Sharpen Edges", group: "Sharpen", args: [], reach: function () { return 4; }, run: function (s) { return sharpen(s, 90, 0.8, 8); } },
    sharpmore: { name: "Sharpen More", group: "Sharpen", args: [], reach: function () { return 1; }, run: function (s) { return kernel(s, [-1, -2, -1, -2, 16, -2, -1, -2, -1], 3, 0, 4); } },
    smart: { name: "Smart Sharpen", group: "Sharpen", args: [n("a", "Amount", 100, 1, 500, "%"), n("r", "Radius", 1, 0.1, 64, "Pixels"), pick("kind", "Remove", "gauss", [["gauss", "Gaussian Blur"], ["lens", "Lens Blur"]]), n("lo", "Shadow Fade", 0, 0, 100, "%"), n("hi", "Highlight Fade", 0, 0, 100, "%")], reach: function (p) { return Math.ceil(p.r * 4) + 1; }, run: function (s, p) {
        const b = p.kind === "lens" ? lens(s, Math.max(0.6, p.r), 0, 0, 0, 255) : blur4(s.d, s.w, s.h, s.max, p.r, p.r), k = p.a / 100, m = s.max, g = blur1(grey(s), s.w, s.h, Math.max(1, p.r));
        return mix(s, b, function (v, q, i) { const l = g[i >> 2], f = (1 - p.lo / 100 * Math.max(0, 1 - l * 3)) * (1 - p.hi / 100 * Math.max(0, l * 3 - 2)), e = (v - q) * k * f; return v + e / (1 + Math.abs(e) / m * 0.8); });
    } },
    unsharp: { name: "Unsharp Mask", group: "Sharpen", args: [n("a", "Amount", 50, 1, 500, "%"), n("r", "Radius", 1, 0.1, 1000, "Pixels"), n("t", "Threshold", 0, 0, 255, "levels")], reach: function (p) { return Math.ceil(p.r * 3) + 1; }, run: function (s, p) { return sharpen(s, p.a, p.r, p.t); } },

    /* noise */
    noise: { name: "Add Noise", group: "Noise", args: [n("a", "Amount", 12.5, 0.1, 400, "%"), pick("dist", "Distribution", "even", [["even", "Uniform"], ["gauss", "Gaussian"]]), yes("mono", "Monochromatic", false)], reach: function () { return 0; }, run: function (s, p, c) { const r = rand(c.seed || 1), A = p.a / 100 * s.max, g = function () { return p.dist === "gauss" ? Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(6.283185 * r()) * A * 0.5 : (r() * 2 - 1) * A; }; return each(s, function (x, y, i, t) { const a = g(); t[0] = s.d[i] + a; t[1] = s.d[i + 1] + (p.mono ? a : g()); t[2] = s.d[i + 2] + (p.mono ? a : g()); }); } },
    despeckle: { name: "Despeckle", group: "Noise", args: [], reach: function () { return 2; }, run: function (s) { const m = median(s, 1), g = grey(s), w = s.w, h = s.h; return mix(s, m, function (v, q, i) { const k = i >> 2, x = k % w, y = k / w | 0, e = Math.abs(g[k + (x < w - 1 ? 1 : 0)] - g[k - (x ? 1 : 0)]) + Math.abs(g[k + (y < h - 1 ? w : 0)] - g[k - (y ? w : 0)]); return e > 0.25 ? v : q; }); } },
    dust: { name: "Dust & Scratches", group: "Noise", args: [n("r", "Radius", 1, 1, 100, "Pixels"), n("t", "Threshold", 0, 0, 255, "levels")], reach: function (p) { return p.r; }, run: function (s, p) { const T = p.t * s.max / 255, m = median(s, Math.round(p.r)), o = s.d.slice(); for (let i = 0; i < o.length; i += 4) { if (Math.max(Math.abs(o[i] - m[i]), Math.abs(o[i + 1] - m[i + 1]), Math.abs(o[i + 2] - m[i + 2])) > T) { o[i] = m[i]; o[i + 1] = m[i + 1]; o[i + 2] = m[i + 2]; } } return o; } },
    median: { name: "Median", group: "Noise", args: [n("r", "Radius", 1, 1, 100, "Pixels")], reach: function (p) { return p.r; }, run: function (s, p) { return median(s, Math.round(p.r)); } },
    denoise: { name: "Reduce Noise", group: "Noise", args: [n("s", "Strength", 6, 0, 10), n("keep", "Preserve Details", 60, 0, 100, "%"), n("col", "Reduce Color Noise", 45, 0, 100, "%"), n("sharp", "Sharpen Details", 25, 0, 100, "%")], reach: function () { return 12; }, run: function (s, p) {
        let d = s.d;
        const w = s.w, h = s.h, m = s.max;
        if (p.s) { d = surface(s, 3, 4 + p.s * (1.6 - p.keep / 100) * 2.4); }
        if (p.col) { const b = blur4(d, w, h, m, 1 + p.col / 14, 1 + p.col / 14), k = p.col / 100, o = like(s); for (let i = 0; i < o.length; i += 4) { const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2], q = 0.3 * b[i] + 0.59 * b[i + 1] + 0.11 * b[i + 2]; for (let c = 0; c < 3; c++) { o[i + c] = cl(l + (d[i + c] - l) * (1 - k) + (b[i + c] - q) * k, m); } o[i + 3] = d[i + 3]; } d = o; }
        return p.sharp ? sharpen({ d: d, w: w, h: h, max: m }, p.sharp, 1, 2) : d === s.d ? d.slice() : d;
    } },

    /* distort */
    displace: { name: "Displace", group: "Distort", args: [n("x", "Horizontal Scale", 10, -999, 999), n("y", "Vertical Scale", 10, -999, 999), n("k", "Map Size", 40, 2, 400), pick("edge", "Undefined Areas", "repeat", [["repeat", "Repeat Edge Pixels"], ["wrap", "Wrap Around"]])], reach: all, run: function (s, p, c) { return warp(s, function (x, y, q) { const X = (x + (c.x0 || 0)) / p.k, Y = (y + (c.y0 || 0)) / p.k; q[0] = x + (clouds(X, Y, 3, 3) - 0.5) * 2 * p.x; q[1] = y + (clouds(X + 50, Y + 50, 9, 3) - 0.5) * 2 * p.y; }, p.edge); } },
    pinch: { name: "Pinch", group: "Distort", args: [n("a", "Amount", 50, -100, 100, "%")], reach: all, run: function (s, p, c) { const m = mid(s, c), rx = m[2] / 2, ry = m[3] / 2, a = p.a / 100; return warp(s, function (x, y, q) { const X = (x - m[0]) / rx, Y = (y - m[1]) / ry, d = Math.hypot(X, Y); let k = 1; if (d < 1 && d > 0) { k = Math.pow(Math.sin(Math.PI / 2 * d), -a); } q[0] = m[0] + X * rx * k; q[1] = m[1] + Y * ry * k; }); } },
    polar: { name: "Polar Coordinates", group: "Distort", args: [pick("to", "Convert", "polar", [["polar", "Rectangular to Polar"], ["rect", "Polar to Rectangular"]])], reach: all, run: function (s, p, c) { const m = mid(s, c), W = m[2], Hh = m[3], x0 = m[0] - W / 2, y0 = m[1] - Hh / 2; return warp(s, function (x, y, q) { if (p.to === "polar") { const X = (x - m[0]) / (W / 2), Y = (y - m[1]) / (Hh / 2); q[0] = x0 + (Math.atan2(X, -Y) / 6.283185 + 0.5) * W; q[1] = y0 + Math.min(1, Math.hypot(X, Y)) * Hh; } else { const a = ((x - x0) / W - 0.5) * 6.283185, r = (y - y0) / Hh; q[0] = m[0] + Math.sin(a) * r * W / 2; q[1] = m[1] - Math.cos(a) * r * Hh / 2; } }); } },
    ripple: { name: "Ripple", group: "Distort", args: [n("a", "Amount", 100, -999, 999, "%"), pick("size", "Size", 2, [[1, "Small"], [2, "Medium"], [3, "Large"]])], reach: all, run: function (s, p, c) { const l = [0, 6, 14, 34][p.size], a = p.a / 100 * l * 0.18; return warp(s, function (x, y, q) { const X = x + (c.x0 || 0), Y = y + (c.y0 || 0); q[0] = x + a * Math.sin(Y * 6.283185 / l + Math.sin(X / l) * 1.5); q[1] = y + a * Math.sin(X * 6.283185 / l + Math.sin(Y / l) * 1.5); }); } },
    shear: { name: "Shear", group: "Distort", args: [n("top", "Top", 0, -100, 100, "%"), n("mid", "Middle", 25, -100, 100, "%"), n("bottom", "Bottom", 0, -100, 100, "%"), pick("edge", "Undefined Areas", "wrap", [["wrap", "Wrap Around"], ["repeat", "Repeat Edge Pixels"]])], reach: all, run: function (s, p, c) { const m = mid(s, c), y0 = m[1] - m[3] / 2; return warp(s, function (x, y, q) { const t = (y - y0) / m[3], u = 1 - t, k = p.top * u * (1 - 2 * t) + p.mid * 4 * t * u + p.bottom * t * (2 * t - 1); q[0] = x - k / 100 * m[2] / 2; q[1] = y; }, p.edge); } },
    sphere: { name: "Spherize", group: "Distort", args: [n("a", "Amount", 100, -100, 100, "%"), pick("mode", "Mode", "both", [["both", "Normal"], ["h", "Horizontal only"], ["v", "Vertical only"]])], reach: all, run: function (s, p, c) { const m = mid(s, c), rx = m[2] / 2, ry = m[3] / 2, a = p.a / 100; return warp(s, function (x, y, q) { let X = p.mode === "v" ? 0 : (x - m[0]) / rx, Y = p.mode === "h" ? 0 : (y - m[1]) / ry; const d = Math.hypot(X, Y); let k = 1; if (d > 0 && d < 1) { const e = a >= 0 ? Math.asin(d) / (Math.PI / 2) : Math.sin(d * Math.PI / 2); k = 1 + (e / d - 1) * Math.abs(a); } X *= k; Y *= k; q[0] = p.mode === "v" ? x : m[0] + X * rx; q[1] = p.mode === "h" ? y : m[1] + Y * ry; }); } },
    twirl: { name: "Twirl", group: "Distort", args: [n("a", "Angle", 50, -999, 999, "°")], reach: all, run: function (s, p, c) { const m = mid(s, c), rx = m[2] / 2, ry = m[3] / 2, A = p.a * Math.PI / 180; return warp(s, function (x, y, q) { const X = (x - m[0]) / rx, Y = (y - m[1]) / ry, d = Math.hypot(X, Y); if (d >= 1) { q[0] = x; q[1] = y; return; } const a = -A * (1 - d) * (1 - d), co = Math.cos(a), si = Math.sin(a); q[0] = m[0] + (X * co - Y * si) * rx; q[1] = m[1] + (X * si + Y * co) * ry; }); } },
    wave: { name: "Wave", group: "Distort", args: [n("n", "Number of Generators", 5, 1, 50), n("l0", "Wavelength Min.", 10, 1, 998), n("l1", "Wavelength Max.", 120, 2, 999), n("a0", "Amplitude Min.", 5, 1, 998), n("a1", "Amplitude Max.", 35, 2, 999), n("sx", "Horizontal Scale", 100, 1, 100, "%"), n("sy", "Vertical Scale", 100, 1, 100, "%"), pick("type", "Type", "sine", [["sine", "Sine"], ["tri", "Triangle"], ["square", "Square"]]), pick("edge", "Undefined Areas", "repeat", [["repeat", "Repeat Edge Pixels"], ["wrap", "Wrap Around"]]), n("seed", "Randomize", 1, 1, 99)], reach: all, run: function (s, p, c) {
        const r = rand(p.seed * 77), g = [], f = p.type === "sine" ? Math.sin : p.type === "tri" ? function (v) { const u = v / 6.283185, t = u - Math.floor(u); return t < 0.5 ? 4 * t - 1 : 3 - 4 * t; } : function (v) { return Math.sin(v) >= 0 ? 1 : -1; };
        for (let i = 0; i < p.n; i++) { g.push([p.l0 + r() * Math.max(0, p.l1 - p.l0), (p.a0 + r() * Math.max(0, p.a1 - p.a0)) / p.n, r() * 6.28, r() * 6.28]); }
        return warp(s, function (x, y, q) { let dx = 0, dy = 0; for (let i = 0; i < g.length; i++) { const e = g[i]; dx += e[1] * f((y + (c.y0 || 0)) * 6.283185 / e[0] + e[2]); dy += e[1] * f((x + (c.x0 || 0)) * 6.283185 / e[0] + e[3]); } q[0] = x + dx * p.sx / 100; q[1] = y + dy * p.sy / 100; }, p.edge);
    } },
    zigzag: { name: "ZigZag", group: "Distort", args: [n("a", "Amount", 10, -100, 100), n("r", "Ridges", 5, 1, 20), pick("style", "Style", "pond", [["pond", "Pond Ripples"], ["out", "Out From Center"], ["around", "Around Center"]])], reach: all, run: function (s, p, c) { const m = mid(s, c), R = Math.min(m[2], m[3]) / 2; return warp(s, function (x, y, q) { const X = x - m[0], Y = y - m[1], d = Math.hypot(X, Y), u = d / R; q[0] = x; q[1] = y; if (u >= 1 || !d) { return; } const v = Math.sin(u * p.r * Math.PI * 2) * p.a / 100 * (1 - u); if (p.style === "around") { const co = Math.cos(v), si = Math.sin(v); q[0] = m[0] + X * co - Y * si; q[1] = m[1] + X * si + Y * co; } else { const e = v * R * 0.25; q[0] = x + X / d * e; q[1] = y + (p.style === "pond" ? Y / d * e + e * 0.3 : Y / d * e); } }); } },
    correct: { name: "Lens Correction", group: "", args: [n("d", "Remove Distortion", 0, -100, 100), n("rc", "Fix Red/Cyan Fringe", 0, -100, 100), n("by", "Fix Blue/Yellow Fringe", 0, -100, 100), n("va", "Vignette Amount", 0, -100, 100), n("vm", "Vignette Midpoint", 50, 0, 100), n("pv", "Vertical Perspective", 0, -100, 100), n("ph", "Horizontal Perspective", 0, -100, 100), n("a", "Angle", 0, -45, 45, "°"), n("k", "Scale", 100, 50, 150, "%")], reach: all, run: function (s, p, c) {
        const m = mid(s, c), R = Math.hypot(m[2], m[3]) / 2, a = -p.a * Math.PI / 180, co = Math.cos(a), si = Math.sin(a), K = 100 / p.k, g = reader(s.d, s.w, s.h, 4, s.max, "bicubic", false), q = [0, 0, 0, 0], e = [1 + p.rc / 20000, 1, 1 + p.by / 20000], same = !p.rc && !p.by;
        return each(s, function (x, y, i, t) {
            let X = (x + 0.5 - m[0]) * K, Y = (y + 0.5 - m[1]) * K;
            const z = 1 + p.pv / 100 * Y / R * 0.6 + p.ph / 100 * X / R * 0.6;
            X /= z; Y /= z;
            const X1 = X * co - Y * si, Y1 = X * si + Y * co, r2 = (X1 * X1 + Y1 * Y1) / (R * R), k = 1 - p.d / 100 * 0.3 * (1 - r2) + (p.d > 0 ? 0 : 0);
            const v = p.va ? Math.max(0, 1 + p.va / 100 * Math.pow(Math.min(1, r2), 0.5 + p.vm / 40) * 1.2) : 1;
            g(m[0] + X1 * k, m[1] + Y1 * k, q);
            t[0] = q[0]; t[1] = q[1]; t[2] = q[2]; t[3] = q[3];
            if (!same) { g(m[0] + X1 * k * e[0], m[1] + Y1 * k * e[0], q); if (q[3]) { t[0] = q[0]; } g(m[0] + X1 * k * e[2], m[1] + Y1 * k * e[2], q); if (q[3]) { t[2] = q[2]; } }
            t[0] *= v; t[1] *= v; t[2] *= v;
        });
    } },

    /* pixelate */
    halftone: { name: "Color Halftone", group: "Pixelate", args: [n("r", "Max. Radius", 8, 4, 127, "Pixels"), n("a1", "Channel 1", 108, 0, 360), n("a2", "Channel 2", 162, 0, 360), n("a3", "Channel 3", 90, 0, 360)], reach: function (p) { return p.r * 2; }, run: function (s, p, c) {
        const g = blur4(s.d, s.w, s.h, s.max, p.r / 2, p.r / 2), m = s.max, D = p.r * 1.42, an = [p.a1, p.a2, p.a3].map(function (v) { return v * Math.PI / 180; }), co = an.map(Math.cos), si = an.map(Math.sin), W = s.w, Hh = s.h, X0 = c.x0 || 0, Y0 = c.y0 || 0;
        return each(s, function (x, y, i, t) { for (let k = 0; k < 3; k++) { const X = x + 0.5 + X0, Y = y + 0.5 + Y0, u = (X * co[k] + Y * si[k]) / D, v = (-X * si[k] + Y * co[k]) / D; let best = 0; for (let j = 0; j < 4; j++) { const cu = Math.floor(u) + (j & 1), cv = Math.floor(v) + (j >> 1), px = (cu * co[k] - cv * si[k]) * D, py = (cu * si[k] + cv * co[k]) * D, ix = Math.max(0, Math.min(W - 1, Math.round(px - X0))), iy = Math.max(0, Math.min(Hh - 1, Math.round(py - Y0))), ink = 1 - g[(iy * W + ix) * 4 + k] / m, rr = Math.sqrt(ink) * D * 0.72; best = Math.max(best, Math.min(1, Math.max(0, rr - Math.hypot(X - px, Y - py) + 0.5))); } t[k] = (1 - best) * m; } });
    } },
    crystal: { name: "Crystallize", group: "Pixelate", args: [n("n", "Cell Size", 10, 3, 300)], reach: function (p) { return p.n * 2; }, run: function (s, p, c) { return cells(s, p.n, c); } },
    facet: { name: "Facet", group: "Pixelate", args: [], reach: function () { return 3; }, run: function (s) { return kuwahara(s, 2); } },
    fragment: { name: "Fragment", group: "Pixelate", args: [], reach: function () { return 4; }, run: function (s) { const k = new Array(81).fill(0); k[0] = k[8] = k[72] = k[80] = 1; return kernel(s, k, 9, 0, 4); } },
    mezzo: { name: "Mezzotint", group: "Pixelate", args: [pick("type", "Type", "dots", [["fine", "Fine Dots"], ["dots", "Medium Dots"], ["coarse", "Coarse Dots"], ["lines", "Medium Lines"]])], reach: function () { return 0; }, run: function (s, p, c) { return each(s, function (x, y, i, t) { const X = x + (c.x0 || 0), Y = y + (c.y0 || 0), a = p.type === "coarse" ? X >> 1 : p.type === "lines" ? Math.floor((X + hash(0, Y, 5) * 20) / 14) : X, b = p.type === "coarse" ? Y >> 1 : Y; for (let k = 0; k < 3; k++) { t[k] = s.d[i + k] / s.max > hash(a, b, k + 11) ? s.max : 0; } }); } },
    mosaic: { name: "Mosaic", group: "Pixelate", args: [n("n", "Cell Size", 8, 2, 200, "square")], reach: function (p) { return p.n; }, run: function (s, p, c) {
        const o = like(s), N = Math.round(p.n), ox = -((c.x0 || 0) % N + N) % N, oy = -((c.y0 || 0) % N + N) % N;
        for (let y = oy; y < s.h; y += N) { for (let x = ox; x < s.w; x += N) { let a = 0, b = 0, q = 0, e = 0, k = 0; const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(s.w, x + N), y1 = Math.min(s.h, y + N); for (let j = y0; j < y1; j++) { for (let i = x0; i < x1; i++) { const z = (j * s.w + i) * 4, w = s.d[z + 3]; a += s.d[z] * w; b += s.d[z + 1] * w; q += s.d[z + 2] * w; e += w; k++; } } if (!e) { continue; } for (let j = y0; j < y1; j++) { for (let i = x0; i < x1; i++) { const z = (j * s.w + i) * 4; o[z] = cl(a / e, s.max); o[z + 1] = cl(b / e, s.max); o[z + 2] = cl(q / e, s.max); o[z + 3] = cl(e / k, s.max); } } } }
        return o;
    } },
    pointil: { name: "Pointillize", group: "Pixelate", args: [n("n", "Cell Size", 5, 3, 300)], reach: function (p) { return p.n * 2; }, run: function (s, p, c) { return cells(s, p.n, c, true); } },

    /* render */
    clouds: { name: "Clouds", group: "Render", args: [], reach: function () { return 0; }, run: function (s, p, c) { const k = s.max / 255, z = Math.max(24, Math.min(c.W || s.w, c.H || s.h, 512) / 3), sd = c.seed || 1; return each(s, function (x, y, i, t) { const v = Math.max(0, Math.min(1, (clouds((x + (c.x0 || 0)) / z, (y + (c.y0 || 0)) / z, sd % 997, 8) - 0.5) * 2 + 0.5)); for (let j = 0; j < 3; j++) { t[j] = (c.fg[j] + (c.bg[j] - c.fg[j]) * v) * k; } t[3] = s.max; }); } },
    difclouds: { name: "Difference Clouds", group: "Render", args: [], reach: function () { return 0; }, run: function (s, p, c) { const o = FILTERS.clouds.run(s, p, c); for (let i = 0; i < o.length; i += 4) { for (let j = 0; j < 3; j++) { o[i + j] = Math.abs(o[i + j] - s.d[i + j]); } o[i + 3] = s.d[i + 3]; } return o; } },
    fibers: { name: "Fibers", group: "Render", args: [n("v", "Variance", 16, 1, 64), n("s", "Strength", 4, 1, 64), n("seed", "Randomize", 1, 1, 99)], reach: function () { return 0; }, run: function (s, p, c) { const k = s.max / 255; return each(s, function (x, y, i, t) { const X = x + (c.x0 || 0), Y = y + (c.y0 || 0); let v = clouds(X / 2.2, Y / (p.v * 6), p.seed * 31, 3) * 0.65 + clouds(X / 9, Y / (p.v * 12), p.seed * 31 + 9, 3) * 0.35; v = Math.max(0, Math.min(1, (v - 0.5) * (1.4 + p.s / 10) + 0.5)); for (let j = 0; j < 3; j++) { t[j] = (c.fg[j] + (c.bg[j] - c.fg[j]) * v) * k; } t[3] = s.max; }); } },
    flare: { name: "Lens Flare", group: "Render", args: [n("cx", "Flare Center X", 30, 0, 100, "%"), n("cy", "Flare Center Y", 30, 0, 100, "%"), n("b", "Brightness", 100, 10, 300, "%"), pick("type", "Lens Type", "zoom", [["zoom", "50-300mm Zoom"], ["35", "35mm Prime"], ["105", "105mm Prime"]])], reach: all, run: function (s, p, c) {
        const m = mid(s, c), W = m[2], Hh = m[3], x0 = m[0] - W / 2 + W * p.cx / 100, y0 = m[1] - Hh / 2 + Hh * p.cy / 100, S = Math.max(W, Hh), B = p.b / 100, k = p.type === "105" ? 0.7 : p.type === "35" ? 0.85 : 1, dx = m[0] - x0, dy = m[1] - y0;
        const g = [[0.45, 0.025, [1, 0.6, 0.3], 0.35], [0.7, 0.012, [0.5, 1, 0.6], 0.5], [1.25, 0.05, [0.35, 0.6, 1], 0.25], [1.6, 0.03, [1, 0.8, 0.4], 0.35], [1.95, 0.09, [0.4, 0.4, 1], 0.2], [2.2, 0.045, [1, 0.35, 0.35], 0.25]];
        return each(s, function (x, y, i, t) {
            const X = x + 0.5 - x0, Y = y + 0.5 - y0, d = Math.hypot(X, Y) / S / k, a = Math.atan2(Y, X), core = Math.exp(-d * d * 900) * 1.4 + 0.5 * Math.exp(-d * 11) + 0.1 * Math.exp(-d * 4), ray = Math.pow(Math.abs(Math.sin(a * 9 + 1) * Math.cos(a * 5.5)), 5) * Math.exp(-d * 16) * 0.8, ring = Math.exp(-Math.pow((d - 0.16) * 70, 2)) * 0.25;
            let r = core + ray + ring * 1.2, q = core * 0.86 + ray * 0.9 + ring * 0.6, b = core * 0.72 + ray * 0.85 + ring * 0.35;
            for (let j = 0; j < g.length; j++) { const e = g[j], D = Math.hypot(x + 0.5 - x0 - dx * e[0], y + 0.5 - y0 - dy * e[0]) / S / k / e[1]; if (D < 1) { const v = e[3] * (0.45 + 0.55 * D * D) * Math.min(1, (1 - D) * 12); r += v * e[2][0]; q += v * e[2][1]; b += v * e[2][2]; } }
            [r, q, b].forEach(function (v, j) { t[j] = s.max - (s.max - s.d[i + j]) * Math.max(0, 1 - Math.min(1, v * B)); });
        });
    } },
    light: { name: "Lighting Effects", group: "Render", args: [n("cx", "Light X", 30, -50, 150, "%"), n("cy", "Light Y", 20, -50, 150, "%"), n("size", "Size", 90, 5, 300, "%"), n("i", "Intensity", 100, 0, 300, "%"), n("amb", "Ambience", 25, 0, 100, "%"), n("bump", "Texture Height", 0, 0, 100)], reach: all, run: function (s, p, c) { const m = mid(s, c), X0 = m[0] - m[2] / 2 + m[2] * p.cx / 100, Y0 = m[1] - m[3] / 2 + m[3] * p.cy / 100, R = Math.max(m[2], m[3]) * p.size / 100, g = p.bump ? blur1(grey(s), s.w, s.h, 0.8) : null, w = s.w; return each(s, function (x, y, i, t) { const dx = X0 - x, dy = Y0 - y, d = Math.hypot(dx, dy) / R; let v = p.amb / 100 + p.i / 100 * Math.exp(-d * d * 2.2); if (g) { const k = i >> 2, gx = g[k + (x < w - 1 ? 1 : 0)] - g[k - (x ? 1 : 0)], gy = g[k + (y < s.h - 1 ? w : 0)] - g[k - (y ? w : 0)], e = Math.hypot(dx, dy) || 1; v *= Math.max(0, 1 - (gx * dx + gy * dy) / e * p.bump / 10); } for (let j = 0; j < 3; j++) { t[j] = s.d[i + j] * v; } }); } },

    /* stylize */
    diffuse: { name: "Diffuse", group: "Stylize", args: [pick("mode", "Mode", "norm", [["norm", "Normal"], ["dark", "Darken Only"], ["lite", "Lighten Only"], ["aniso", "Anisotropic"]])], reach: function () { return 5; }, run: function (s, p, c) { if (p.mode === "aniso") { return kuwahara(s, 3); } const r = rand(c.seed || 1); return each(s, function (x, y, i, t) { const X = Math.max(0, Math.min(s.w - 1, x + Math.round((r() - 0.5) * 4))), Y = Math.max(0, Math.min(s.h - 1, y + Math.round((r() - 0.5) * 4))), q = (Y * s.w + X) * 4; const a = s.d[i] + s.d[i + 1] + s.d[i + 2], b = s.d[q] + s.d[q + 1] + s.d[q + 2], z = p.mode === "dark" && b > a || p.mode === "lite" && b < a ? i : q; t[0] = s.d[z]; t[1] = s.d[z + 1]; t[2] = s.d[z + 2]; t[3] = s.d[z + 3]; }); } },
    emboss: { name: "Emboss", group: "Stylize", args: [ang("a", "Angle", 135), n("h", "Height", 3, 1, 100, "Pixels"), n("n", "Amount", 100, 1, 500, "%")], reach: function (p) { return p.h; }, run: function (s, p) { const g = reader(s.d, s.w, s.h, 4, s.max, "bilinear", true), a = p.a * Math.PI / 180, dx = Math.cos(a) * p.h / 2, dy = -Math.sin(a) * p.h / 2, u = [0, 0, 0, 0], v = [0, 0, 0, 0], k = p.n / 100; return each(s, function (x, y, i, t) { g(x + 0.5 - dx, y + 0.5 - dy, u); g(x + 0.5 + dx, y + 0.5 + dy, v); for (let j = 0; j < 3; j++) { t[j] = s.max / 2 + (u[j] - v[j]) * k; } }); } },
    extrude: { name: "Extrude", group: "Stylize", args: [n("n", "Size", 30, 4, 255, "Pixels"), n("d", "Depth", 30, 1, 255)], reach: all, run: function (s, p, c) { return extrude(s, Math.round(p.n), p.d, c); } },
    edges: { name: "Find Edges", group: "Stylize", args: [], reach: function () { return 1; }, run: function (s) { const w = s.w, h = s.h, d = s.d, at = function (x, y, k) { return d[((y < 0 ? 0 : y >= h ? h - 1 : y) * w + (x < 0 ? 0 : x >= w ? w - 1 : x)) * 4 + k]; }; return each(s, function (x, y, i, t) { for (let k = 0; k < 3; k++) { const a = at(x - 1, y - 1, k), b = at(x, y - 1, k), e = at(x + 1, y - 1, k), f = at(x - 1, y, k), g = at(x + 1, y, k), q = at(x - 1, y + 1, k), r = at(x, y + 1, k), z = at(x + 1, y + 1, k); t[k] = s.max - Math.hypot(e + 2 * g + z - a - 2 * f - q, q + 2 * r + z - a - 2 * b - e) / 1.4; } }); } },
    solar: { name: "Solarize", group: "Stylize", args: [], reach: function () { return 0; }, run: function (s) { return mix(s, s.d, function (v) { return v > s.max / 2 ? s.max - v : v; }); } },
    tiles: { name: "Tiles", group: "Stylize", args: [n("n", "Number Of Tiles", 10, 1, 99), n("o", "Maximum Offset", 10, 1, 99, "%"), pick("f", "Fill Empty Area With", "bg", [["bg", "Background Color"], ["fg", "Foreground Color"], ["inv", "Inverse Image"], ["keep", "Unaltered Image"]])], reach: all, run: function (s, p, c) {
        const N = Math.max(4, Math.round((c.H || s.h) / p.n)), k = s.max / 255, o = like(s), col = p.f === "fg" ? c.fg : c.bg;
        for (let i = 0; i < o.length; i += 4) { for (let j = 0; j < 3; j++) { o[i + j] = p.f === "inv" ? s.max - s.d[i + j] : p.f === "keep" ? s.d[i + j] : col[j] * k; } o[i + 3] = s.d[i + 3]; }
        for (let y = 0; y < s.h; y += N) { for (let x = 0; x < s.w; x += N) { const dx = Math.round((hash(x, y, c.seed || 1) - 0.5) * 2 * N * p.o / 100), dy = Math.round((hash(x, y, (c.seed || 1) + 1) - 0.5) * 2 * N * p.o / 100); for (let j = 0; j < N && y + j < s.h; j++) { const Y = y + j + dy; if (Y < 0 || Y >= s.h) { continue; } for (let i = 0; i < N && x + i < s.w; i++) { const X = x + i + dx; if (X < 0 || X >= s.w) { continue; } const a = ((y + j) * s.w + x + i) * 4, b = (Y * s.w + X) * 4; o[b] = s.d[a]; o[b + 1] = s.d[a + 1]; o[b + 2] = s.d[a + 2]; o[b + 3] = s.d[a + 3]; } } } }
        return o;
    } },
    contour: { name: "Trace Contour", group: "Stylize", args: [n("l", "Level", 128, 0, 255), pick("e", "Edge", "up", [["lo", "Lower"], ["up", "Upper"]])], reach: function () { return 1; }, run: function (s, p) { const L = p.l * s.max / 255, w = s.w, h = s.h; return each(s, function (x, y, i, t) { for (let k = 0; k < 3; k++) { const v = s.d[i + k] >= L, a = x + 1 < w && (s.d[i + 4 + k] >= L) !== v, b = y + 1 < h && (s.d[i + w * 4 + k] >= L) !== v, c = x && (s.d[i - 4 + k] >= L) !== v, e = y && (s.d[i - w * 4 + k] >= L) !== v; t[k] = (a || b || c || e) && v === (p.e === "up") ? 0 : s.max; } }); } },
    wind: { name: "Wind", group: "Stylize", args: [pick("m", "Method", "wind", [["wind", "Wind"], ["blast", "Blast"], ["stagger", "Stagger"]]), pick("d", "Direction", "right", [["right", "From the Right"], ["left", "From the Left"]])], reach: function () { return 100; }, run: function (s, p, c) {
        const o = s.d.slice(), w = s.w, L = p.m === "blast" ? 90 : p.m === "wind" ? 32 : 18, dir = p.d === "right" ? -1 : 1;
        for (let y = 0; y < s.h; y++) { for (let q = 0; q < w; q++) { const x = dir < 0 ? w - 1 - q : q, i = (y * w + x) * 4, x1 = x + dir; if (x1 < 0 || x1 >= w) { continue; } const j = (y * w + x1) * 4, a = s.d[i] + s.d[i + 1] + s.d[i + 2], b = s.d[j] + s.d[j + 1] + s.d[j + 2]; if (a - b < s.max * 0.12) { continue; } const n1 = Math.floor(L * hash(x, y, c.seed || 1) * hash(3, y, 4)); for (let k = 1; k <= n1; k++) { const X = x + dir * k; if (X < 0 || X >= w) { break; } const z = (y * w + X) * 4, f = p.m === "stagger" ? 0.8 : 1 - k / (n1 + 1); for (let e = 0; e < 3; e++) { o[z + e] = cl(o[z + e] + (s.d[i + e] - o[z + e]) * f, s.max); } } } }
        return o;
    } },
    oil: { name: "Oil Paint", group: "", args: [n("s", "Stylization", 3, 0.1, 10), n("c", "Cleanliness", 5, 0, 10), n("k", "Shine", 1, 0, 10)], reach: function () { return 24; }, run: function (s, p) { let d = kuwahara(s, Math.max(1, Math.round(p.s * 0.8 + 1))); if (p.c > 4) { d = kuwahara({ d: d, w: s.w, h: s.h, max: s.max }, 2); } if (!p.k) { return d; } const t = { d: d, w: s.w, h: s.h, max: s.max }, g = blur1(grey(t), s.w, s.h, 0.8), w = s.w; return each(t, function (x, y, i, q) { const j = i >> 2, e = (g[j] - g[j - (x ? 1 : 0) - (y ? w : 0)]) * p.k * 0.9; for (let k = 0; k < 3; k++) { q[k] = d[i + k] + e * s.max; } }); } },
    poster: { name: "Cutout", group: "Artistic", args: [n("n", "Number of Levels", 5, 2, 8), n("s", "Edge Simplicity", 4, 0, 10)], reach: function () { return 24; }, run: function (s, p) { let t = s; for (let i = 0; i < 1 + p.s / 3; i++) { t = { d: kuwahara(t, 1 + Math.round(p.s / 2)), w: s.w, h: s.h, max: s.max }; } return each(t, function (x, y, i, q) { const l = (0.3 * t.d[i] + 0.59 * t.d[i + 1] + 0.11 * t.d[i + 2]) / s.max, v = (Math.min(p.n - 1, Math.floor(l * p.n)) + 0.5) / p.n, k = l > 0 ? v / l : 0; for (let c = 0; c < 3; c++) { q[c] = l > 0.004 ? t.d[i + c] * k : v * s.max; } }); } },
    grain: { name: "Film Grain", group: "Artistic", args: [n("g", "Grain", 4, 0, 20), n("h", "Highlight Area", 0, 0, 20), n("i", "Intensity", 10, 0, 10)], reach: function () { return 0; }, run: function (s, p, c) { const r = rand(c.seed || 1); return each(s, function (x, y, i, t) { const l = (0.3 * s.d[i] + 0.59 * s.d[i + 1] + 0.11 * s.d[i + 2]) / s.max, v = (r() - 0.5) * p.g / 20 * s.max * (1 - l * (1 - p.i / 20)), e = Math.max(0, l - 1 + p.h / 40) * s.max; for (let k = 0; k < 3; k++) { t[k] = s.d[i + k] + v + e; } }); } },
    pencil: { name: "Colored Pencil", group: "Artistic", args: [n("w", "Pencil Width", 4, 1, 24), n("p", "Stroke Pressure", 8, 0, 15), n("b", "Paper Brightness", 25, 0, 50)], reach: function () { return 30; }, run: function (s, p, c) { const b = blur4(s.d, s.w, s.h, s.max, p.w, p.w), paper = s.max * (0.5 + p.b / 100); return each(s, function (x, y, i, t) { const X = x + (c.x0 || 0), Y = y + (c.y0 || 0), h = clouds((X + Y) / 1.6, (X - Y) / 14, 4, 2), e = Math.abs(s.d[i] - b[i]) + Math.abs(s.d[i + 1] - b[i + 1]) + Math.abs(s.d[i + 2] - b[i + 2]), l = (0.3 * s.d[i] + 0.59 * s.d[i + 1] + 0.11 * s.d[i + 2]) / s.max, k = Math.max(0, Math.min(1, e / s.max * 5 + (1 - l) * p.p / 9 + (h - 0.62) * 1.8)); for (let j = 0; j < 3; j++) { t[j] = paper + (s.d[i + j] - paper) * k; } }); } },
    glow: { name: "Diffuse Glow", group: "Artistic", args: [n("g", "Graininess", 6, 0, 10), n("a", "Glow Amount", 10, 0, 20), n("c", "Clear Amount", 15, 0, 20)], reach: function () { return 40; }, run: function (s, p, c) { const g = blur1(grey(s), s.w, s.h, 8), r = rand(c.seed || 1), k = s.max / 255; return each(s, function (x, y, i, t) { const v = Math.max(0, Math.min(1, (g[i >> 2] - p.c / 28) * p.a / 6 + (r() - 0.5) * p.g / 24)); for (let j = 0; j < 3; j++) { t[j] = s.d[i + j] + (c.bg[j] * k - s.d[i + j]) * v; } }); } },
    neon: { name: "Glowing Edges", group: "Artistic", args: [n("w", "Edge Width", 2, 1, 14), n("b", "Edge Brightness", 6, 0, 20), n("s", "Smoothness", 5, 1, 15)], reach: function (p) { return p.s * 3 + p.w; }, run: function (s, p) { const t = { d: blur4(s.d, s.w, s.h, s.max, p.s / 3, p.s / 3), w: s.w, h: s.h, max: s.max }, e = FILTERS.edges.run(t), o = mix(s, e, function (v, q) { return (s.max - q) * p.b / 4; }); return p.w > 1 ? extreme({ d: o, w: s.w, h: s.h, max: s.max }, Math.round(p.w / 2), true) : o; } },
    sketch: { name: "Photocopy", group: "Artistic", args: [n("d", "Detail", 7, 1, 24), n("k", "Darkness", 8, 1, 50)], reach: function (p) { return p.d * 3; }, run: function (s, p, c) { const g = grey(s), b = blur1(g, s.w, s.h, p.d), k = s.max / 255; return each(s, function (x, y, i, t) { const v = Math.max(0, Math.min(1, (b[i >> 2] - g[i >> 2]) * p.k)); for (let j = 0; j < 3; j++) { t[j] = (c.bg[j] + (c.fg[j] - c.bg[j]) * v) * k; } }); } },
    texture: { name: "Texturizer", group: "Artistic", args: [pick("t", "Texture", "canvas", [["canvas", "Canvas"], ["brick", "Brick"], ["burlap", "Burlap"], ["sand", "Sandstone"]]), n("s", "Scaling", 100, 50, 200, "%"), n("r", "Relief", 4, 0, 50)], reach: function () { return 2; }, run: function (s, p, c) { const k = p.s / 100, f = function (x, y) { x /= k; y /= k; return p.t === "brick" ? (((y % 24) + 24) % 24 < 2 || (((x + (Math.floor(y / 24) & 1) * 24) % 48) + 48) % 48 < 2 ? 0 : 1) : p.t === "sand" ? clouds(x / 3, y / 3, 6, 3) * 1.6 : p.t === "burlap" ? Math.max(Math.sin(x * 0.9), Math.sin(y * 0.9)) * 0.6 : Math.sin(x * 1.57) * Math.sin(y * 1.57) * 0.7; }; return each(s, function (x, y, i, t) { const X = x + (c.x0 || 0), Y = y + (c.y0 || 0), v = (f(X, Y) - f(X - 1, Y - 1)) * p.r / 50 * s.max; for (let j = 0; j < 3; j++) { t[j] = s.d[i + j] + v; } }); } },

    /* other */
    custom: { name: "Custom", group: "Other", args: [["k", "", "kernel", [0, 0, 0, 0, 0, 0, 0, -1, 0, 0, 0, -1, 5, -1, 0, 0, 0, -1, 0, 0, 0, 0, 0, 0, 0]], n("div", "Scale", 1, 1, 9999), n("add", "Offset", 0, -9999, 9999)], reach: function () { return 2; }, run: function (s, p) { return kernel(s, p.k, 5, p.add * s.max / 255, p.div || 1); } },
    high: { name: "High Pass", group: "Other", args: [n("r", "Radius", 10, 0.1, 1000, "Pixels")], reach: function (p) { return Math.ceil(p.r * 3) + 1; }, run: function (s, p) { const b = blur4(s.d, s.w, s.h, s.max, p.r, p.r); return mix(s, b, function (v, q) { return v - q + s.max / 2; }); } },
    maximum: { name: "Maximum", group: "Other", args: [n("r", "Radius", 1, 1, 100, "Pixels"), pick("k", "Preserve", "square", [["square", "Squareness"], ["round", "Roundness"]])], reach: function (p) { return p.r; }, run: function (s, p) { return extreme(s, Math.round(p.r), true, p.k === "round"); } },
    minimum: { name: "Minimum", group: "Other", args: [n("r", "Radius", 1, 1, 100, "Pixels"), pick("k", "Preserve", "square", [["square", "Squareness"], ["round", "Roundness"]])], reach: function (p) { return p.r; }, run: function (s, p) { return extreme(s, Math.round(p.r), false, p.k === "round"); } },
    offset: { name: "Offset", group: "Other", args: [n("x", "Horizontal", 0, -30000, 30000, "pixels right"), n("y", "Vertical", 0, -30000, 30000, "pixels down"), pick("edge", "Undefined Areas", "wrap", [["clear", "Set to Transparent"], ["repeat", "Repeat Edge Pixels"], ["wrap", "Wrap Around"]])], reach: all, run: function (s, p) { return each(s, function (x, y, i, t) { let X = x - Math.round(p.x), Y = y - Math.round(p.y); if (p.edge === "wrap") { X = ((X % s.w) + s.w) % s.w; Y = ((Y % s.h) + s.h) % s.h; } else if (p.edge === "repeat") { X = Math.max(0, Math.min(s.w - 1, X)); Y = Math.max(0, Math.min(s.h - 1, Y)); } else if (X < 0 || Y < 0 || X >= s.w || Y >= s.h) { t[0] = t[1] = t[2] = t[3] = 0; return; } const q = (Y * s.w + X) * 4; for (let k = 0; k < 4; k++) { t[k] = s.d[q + k]; } }); } },
    interlace: { name: "De-Interlace", group: "Video", args: [pick("e", "Eliminate", "odd", [["odd", "Odd Fields"], ["even", "Even Fields"]]), pick("m", "Create New Fields by", "mix", [["mix", "Interpolation"], ["dup", "Duplication"]])], reach: function () { return 1; }, run: function (s, p) { const w4 = s.w * 4; return each(s, function (x, y, i, t) { const gone = (y % 2 === 1) === (p.e === "even"), a = y > 0 ? i - w4 : i + w4, b = y < s.h - 1 ? i + w4 : i - w4; for (let k = 0; k < 4; k++) { t[k] = !gone || s.h < 2 ? s.d[i + k] : p.m === "dup" ? s.d[a + k] : (s.d[a + k] + s.d[b + k]) / 2; } }); } },
    ntsc: { name: "NTSC Colors", group: "Video", args: [], reach: function () { return 0; }, run: function (s) { const a = [0, 0, 0], o = [0, 0, 0]; return each(s, function (x, y, i, t) { rgbHsl(s.d[i] / s.max, s.d[i + 1] / s.max, s.d[i + 2] / s.max, a); hslRgb(a[0], Math.min(a[1], 0.75), a[2], o); t[0] = o[0] * s.max; t[1] = o[1] * s.max; t[2] = o[2] * s.max; }); } }
};

// a blur that is stronger in some places: fn(x, y) 0..1
function field(s, r, fn) {
    if (r <= 0) { return s.d.slice(); }
    const N = 5, l = [s.d];
    for (let i = 1; i <= N; i++) { const q = r * Math.pow(i / N, 1.5) / 2; l.push(q < 0.2 ? s.d : blur4(s.d, s.w, s.h, s.max, q, q)); }
    return each(s, function (x, y, i, t) { const v = Math.max(0, Math.min(1, fn(x, y))) * N, k = Math.min(N - 1, Math.floor(v)), f = v - k, a = l[k], b = l[k + 1]; for (let j = 0; j < 4; j++) { t[j] = a[i + j] + (b[i + j] - a[i + j]) * f; } });
}
function cells(s, N, c, dots) {
    const X0 = c.x0 || 0, Y0 = c.y0 || 0, k = s.max / 255, w = s.w, h = s.h, seen = new Map();
    const col = function (cx, cy) { const id = cx * 65537 + cy; let v = seen.get(id); if (!v) { const px = (cx + 0.15 + 0.7 * hash(cx, cy, 1)) * N - X0, py = (cy + 0.15 + 0.7 * hash(cx, cy, 2)) * N - Y0, r = Math.max(1, N * 0.35 | 0); let a = 0, b = 0, q = 0, e = 0; for (let j = -r; j <= r; j += Math.max(1, r >> 1)) { for (let i = -r; i <= r; i += Math.max(1, r >> 1)) { const X = Math.max(0, Math.min(w - 1, Math.round(px + i))), Y = Math.max(0, Math.min(h - 1, Math.round(py + j))), z = (Y * w + X) * 4, m = s.d[z + 3]; a += s.d[z] * m; b += s.d[z + 1] * m; q += s.d[z + 2] * m; e += m; } } v = [px, py, e ? a / e : 0, e ? b / e : 0, e ? q / e : 0]; seen.set(id, v); } return v; };
    return each(s, function (x, y, i, t) { const cx = Math.floor((x + X0) / N), cy = Math.floor((y + Y0) / N); let best = 1e9, v = null; for (let j = -1; j <= 1; j++) { for (let q = -1; q <= 1; q++) { const e = col(cx + q, cy + j), d = (e[0] - x) * (e[0] - x) + (e[1] - y) * (e[1] - y); if (d < best) { best = d; v = e; } } } const f = dots ? Math.max(0, Math.min(1, N * 0.62 - Math.sqrt(best))) : 1; for (let j = 0; j < 3; j++) { t[j] = v[2 + j] * f + (dots ? c.bg[j] * k * (1 - f) : 0); } });
}
// each pixel takes the calmest of the four squares around it
function kuwahara(s, r) {
    const w = s.w, h = s.h, W = w + 1, S = [0, 1, 2].map(function () { return new Float64Array(W * (h + 1)); }), Q = new Float64Array(W * (h + 1)), d = s.d, o = like(s);
    for (let y = 0; y < h; y++) { let a = 0, b = 0, c = 0, q = 0; for (let x = 0; x < w; x++) { const p = (y * w + x) * 4, i = (y + 1) * W + x + 1; a += d[p]; b += d[p + 1]; c += d[p + 2]; q += d[p] * d[p] + d[p + 1] * d[p + 1] + d[p + 2] * d[p + 2]; S[0][i] = S[0][i - W] + a; S[1][i] = S[1][i - W] + b; S[2][i] = S[2][i - W] + c; Q[i] = Q[i - W] + q; } }
    const sum = function (t, x0, y0, x1, y1) { return t[y1 * W + x1] - t[y0 * W + x1] - t[y1 * W + x0] + t[y0 * W + x0]; };
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { let best = Infinity, a = 0, b = 0, c = 0; for (let k = 0; k < 4; k++) { const x0 = Math.max(0, k & 1 ? x : x - r), x1 = Math.min(w, k & 1 ? x + r + 1 : x + 1), y0 = Math.max(0, k & 2 ? y : y - r), y1 = Math.min(h, k & 2 ? y + r + 1 : y + 1), m = (x1 - x0) * (y1 - y0), A = sum(S[0], x0, y0, x1, y1) / m, B = sum(S[1], x0, y0, x1, y1) / m, C = sum(S[2], x0, y0, x1, y1) / m, v = sum(Q, x0, y0, x1, y1) / m - A * A - B * B - C * C; if (v < best) { best = v; a = A; b = B; c = C; } } const p = (y * w + x) * 4; o[p] = cl(a, s.max); o[p + 1] = cl(b, s.max); o[p + 2] = cl(c, s.max); o[p + 3] = d[p + 3]; } }
    return o;
}
function extrude(s, N, depth, c) {
    const o = s.d.slice(), m = mid(s, c), list = [];
    for (let y = 0; y < s.h; y += N) { for (let x = 0; x < s.w; x += N) { let l = 0, k = 0; const a = [0, 0, 0, 0]; for (let j = 0; j < N && y + j < s.h; j += 2) { for (let i = 0; i < N && x + i < s.w; i += 2) { const p = ((y + j) * s.w + x + i) * 4; for (let q = 0; q < 4; q++) { a[q] += s.d[p + q]; } k++; } } for (let q = 0; q < 4; q++) { a[q] /= k; } l = (0.3 * a[0] + 0.59 * a[1] + 0.11 * a[2]) / s.max; list.push({ x: x, y: y, a: a, k: 1 + l * depth / 100 }); } }
    list.sort(function (a, b) { return Math.hypot(b.x + N / 2 - m[0], b.y + N / 2 - m[1]) - Math.hypot(a.x + N / 2 - m[0], a.y + N / 2 - m[1]); });
    const put = function (x, y, col, f) { if (x < 0 || y < 0 || x >= s.w || y >= s.h) { return; } const p = (y * s.w + x) * 4; for (let q = 0; q < 3; q++) { o[p + q] = cl(col[q] * f, s.max); } o[p + 3] = Math.max(o[p + 3], col[3]); };
    list.forEach(function (b) {
        const steps = Math.ceil((b.k - 1) * Math.hypot(Math.max(Math.abs(b.x - m[0]), Math.abs(b.x + N - m[0])), Math.max(Math.abs(b.y - m[1]), Math.abs(b.y + N - m[1])))) + 1;
        for (let t = 0; t <= steps; t++) { const k = 1 + (b.k - 1) * t / steps, x0 = Math.round(m[0] + (b.x - m[0]) * k), y0 = Math.round(m[1] + (b.y - m[1]) * k), x1 = Math.round(m[0] + (b.x + N - m[0]) * k), y1 = Math.round(m[1] + (b.y + N - m[1]) * k); if (t < steps) { for (let x = x0; x < x1; x++) { put(x, y0, b.a, 0.8); put(x, y1 - 1, b.a, 0.55); } for (let y = y0; y < y1; y++) { put(x0, y, b.a, 0.7); put(x1 - 1, y, b.a, 0.62); } } else { for (let y = y0; y < y1; y++) { for (let x = x0; x < x1; x++) { put(x, y, b.a, 1); } } } }
    });
    return o;
}

export function defaults(key) { const p = {}; FILTERS[key].args.forEach(function (a) { p[a[0]] = Array.isArray(a[3]) ? a[3].slice() : a[3]; }); return p; }
export function runFilter(key, s, p, c) { return FILTERS[key].run(s, Object.assign(defaults(key), p), Object.assign({ fg: [0, 0, 0], bg: [255, 255, 255], x0: 0, y0: 0, W: s.w, H: s.h, seed: 1 }, c)); }
export { median, lens, hash };
