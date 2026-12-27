/*
    Photo Studio - what comes with the app: the layer effects with their first
    settings, and patterns and styles that are computed, not stored
*/

import { GRADIENTS } from "./gradient.js";

const bw = function () { return JSON.parse(JSON.stringify(GRADIENTS[2] || GRADIENTS[0])); };
const two = function (a, b, name) { return { name: name || "Custom", stops: [{ p: 0, c: a, m: 0.5 }, { p: 1, c: b, m: 0.5 }], alphas: [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }], smooth: 1 }; };
const many = function (l, name) { return { name: name || "Custom", stops: l.map(function (q) { return { p: q[0], c: q[1], m: 0.5 }; }), alphas: [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }], smooth: 1 }; };

// the effects in the order of the dialog; def(pattern) gives new settings
export const EFFECTS = {
    bevel: { name: "Bevel & Emboss", def: function () { return { t: "bevel", on: true, style: "inner", tech: "smooth", depth: 100, size: 5, soft: 0, down: false, angle: 120, alt: 30, global: true, hc: [255, 255, 255], hmode: "scrn", hop: 0.75, sc: [0, 0, 0], smode: "mul ", sop: 0.75, cont: null }; } },
    stroke: { name: "Stroke", def: function () { return { t: "stroke", on: true, size: 3, pos: "out", op: 1, mode: "norm", fill: { t: "color", c: [0, 0, 0] } }; } },
    ishadow: { name: "Inner Shadow", def: function () { return { t: "ishadow", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, global: true, dist: 5, size: 5, spread: 0, noise: 0, cont: null }; } },
    iglow: { name: "Inner Glow", def: function () { return { t: "iglow", on: true, c: [255, 255, 190], mode: "scrn", op: 0.75, size: 5, spread: 0, range: 50, noise: 0, cont: null, exact: false, center: false }; } },
    satin: { name: "Satin", def: function () { return { t: "satin", on: true, c: [0, 0, 0], mode: "mul ", op: 0.5, angle: 19, dist: 11, size: 14, inv: true, cont: { name: "Gaussian", pts: [[0, 0], [64, 38], [128, 166], [191, 232], [255, 255]], smooth: true } }; } },
    cover: { name: "Color Overlay", def: function () { return { t: "cover", on: true, c: [255, 0, 0], mode: "norm", op: 1 }; } },
    gover: { name: "Gradient Overlay", def: function () { return { t: "gover", on: true, g: bw(), type: "linear", angle: 90, scale: 100, ox: 0, oy: 0, rev: false, align: true, mode: "norm", op: 1 }; } },
    pover: { name: "Pattern Overlay", def: function (pat) { return { t: "pover", on: true, pat: pat || null, scale: 100, ox: 0, oy: 0, link: true, mode: "norm", op: 1 }; } },
    oglow: { name: "Outer Glow", def: function () { return { t: "oglow", on: true, c: [255, 255, 190], mode: "scrn", op: 0.75, size: 5, spread: 0, range: 50, noise: 0, cont: null, exact: false }; } },
    drop: { name: "Drop Shadow", def: function () { return { t: "drop", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, global: true, dist: 5, size: 5, spread: 0, noise: 0, cont: null, knock: true }; } }
};
export const CONTOURS = [
    { name: "Linear", pts: [[0, 0], [255, 255]] }, { name: "Cone", pts: [[0, 0], [128, 255], [255, 0]] }, { name: "Cone - Inverted", pts: [[0, 255], [128, 0], [255, 255]] },
    { name: "Cove - Deep", pts: [[0, 0], [26, 210], [77, 77], [128, 0], [179, 77], [230, 210], [255, 255]], smooth: true }, { name: "Cove - Shallow", pts: [[0, 128], [64, 200], [128, 60], [255, 255]], smooth: true },
    { name: "Gaussian", pts: [[0, 0], [64, 38], [128, 166], [191, 232], [255, 255]], smooth: true }, { name: "Half Round", pts: [[0, 0], [32, 123], [77, 190], [140, 235], [255, 255]], smooth: true },
    { name: "Ring", pts: [[0, 0], [40, 40], [128, 250], [216, 40], [255, 0]], smooth: true }, { name: "Ring - Double", pts: [[0, 0], [64, 250], [128, 20], [192, 250], [255, 0]], smooth: true },
    { name: "Rolling Slope - Descending", pts: [[0, 200], [50, 250], [100, 120], [150, 160], [205, 30], [255, 60]], smooth: true }, { name: "Rounded Steps", pts: [[0, 0], [60, 60], [90, 128], [150, 128], [190, 200], [255, 255]], smooth: true }, { name: "Sawtooth 1", pts: [[0, 0], [127, 255], [128, 0], [255, 255]] }
].map(function (c) { return Object.assign(c, { smooth: !!c.smooth }); });

/* ---------- patterns ---------- */

let pats = null;
export function factoryPatterns() {
    if (pats) { return pats; }
    let n = 0;
    const make = function (name, w, h, fn) {
        const d = new Uint8ClampedArray(w * h * 4);
        for (let y = 0, i = 0; y < h; y++) { for (let x = 0; x < w; x++, i += 4) { const c = fn(x, y); if (typeof c === "number") { d[i] = d[i + 1] = d[i + 2] = c; d[i + 3] = 255; } else { d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = c[3] === undefined ? 255 : c[3]; } } }
        n++;
        return { id: "5f0a0000-7073-4001-9000-0000000000" + (n < 10 ? "0" : "") + n, name: name, w: w, h: h, d: d };
    };
    // noise that repeats after n cells
    const hash = function (x, y, s) { let v = Math.imul(x + 1, 374761393) ^ Math.imul(y + 7, 668265263) ^ Math.imul(s + 13, 1274126177); v = Math.imul(v ^ (v >>> 13), 1103515245); return ((v ^ (v >>> 16)) >>> 0) / 4294967295; };
    const noise = function (x, y, nx, ny, s) { const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy), g = function (a, b) { return hash(((a % nx) + nx) % nx, ((b % ny) + ny) % ny, s); }; return (g(x0, y0) * (1 - u) + g(x0 + 1, y0) * u) * (1 - v) + (g(x0, y0 + 1) * (1 - u) + g(x0 + 1, y0 + 1) * u) * v; };
    const cloud = function (x, y, w, h, cells, s) { let v = 0, a = 0.5; for (let o = 0; o < 5; o++, a /= 2) { const c = cells << o; v += a * noise(x / w * c, y / h * c, c, c, s + o); } return v / 0.97; };
    const mix = function (a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; };
    const spots = function (w, h, count, r0, r1, s) { const l = []; for (let i = 0; i < count; i++) { l.push([hash(i, 1, s) * w, hash(i, 2, s) * h, r0 + hash(i, 3, s) * (r1 - r0)]); } return function (x, y) { let best = 9e9, k = 1; l.forEach(function (q) { let dx = Math.abs(x - q[0]), dy = Math.abs(y - q[1]); dx = Math.min(dx, w - dx); dy = Math.min(dy, h - dy); const d = Math.sqrt(dx * dx + dy * dy) / q[2]; if (d < best) { best = d; k = q[2]; } }); return [best, k]; }; };
    const bub = spots(80, 80, 22, 5, 14, 3), peb = spots(96, 96, 40, 9, 15, 11);
    pats = [
        make("Bubbles", 80, 80, function (x, y) { const b = bub(x, y)[0]; return b < 1 ? mix([150, 200, 235], [30, 90, 160], b * b) : [18, 60, 120]; }),
        make("Tie Dye", 96, 96, function (x, y) { const a = cloud(x, y, 96, 96, 3, 5), b = cloud(x, y, 96, 96, 4, 9); return [128 + 127 * Math.sin(a * 12), 128 + 127 * Math.sin(b * 11 + 2), 128 + 127 * Math.sin((a + b) * 9 + 4)]; }),
        make("Weave", 32, 32, function (x, y) { const over = ((x >> 3) + (y >> 3)) % 2 === 0, t = (over ? y : x) & 7, e = (over ? x : y) & 7, v = 205 - Math.abs(t - 3.5) * 22 - (e === 0 || e === 7 ? 30 : 0); return [v, v * 0.93, v * 0.8]; }),
        make("Canvas", 64, 64, function (x, y) { return 178 + ((x & 3) < 2 ? 16 : -14) * ((y & 3) < 2 ? 1 : -1) + (noise(x, y, 64, 64, 21) - 0.5) * 46; }),
        make("Paper", 128, 128, function (x, y) { const v = 232 + (cloud(x, y, 128, 128, 16, 31) - 0.5) * 40 + (hash(x, y, 4) - 0.5) * 10; return [v, v * 0.985, v * 0.95]; }),
        make("Coarse Paper", 128, 128, function (x, y) { const a = cloud(x, y, 128, 128, 24, 37), b = cloud((x + 1) % 128, (y + 1) % 128, 128, 128, 24, 37); return 186 + (a - b) * 420; }),
        make("Brushed Metal", 128, 64, function (x, y) { return 168 + (noise(x / 16, y, 8, 64, 41) - 0.5) * 70 + (noise(x / 4, y, 32, 64, 43) - 0.5) * 34; }),
        make("Wood", 128, 128, function (x, y) { const u = cloud(x, y, 128, 128, 2, 51), r = 0.5 + 0.5 * Math.sin((x / 128 + u * 0.35) * 2 * Math.PI * 7), g = noise(x, y / 16, 128, 8, 55); return mix([146, 92, 48], [196, 142, 86], r * 0.7 + g * 0.3); }),
        make("Denim", 32, 32, function (x, y) { const v = ((x + y) & 3) < 2 ? 1 : 0.72, k = 0.88 + hash(x, y, 61) * 0.24; return [62 * v * k, 92 * v * k, 146 * v * k]; }),
        make("Clouds", 128, 128, function (x, y) { const v = Math.max(0, Math.min(1, (cloud(x, y, 128, 128, 3, 71) - 0.3) * 2.4)); return mix([84, 138, 204], [246, 249, 252], v); }),
        make("Stone", 96, 96, function (x, y) { const b = peb(x, y)[0], v = b < 1 ? 176 - b * b * 74 : 58; return v + (cloud(x, y, 96, 96, 12, 81) - 0.5) * 42; }),
        make("Bricks", 64, 48, function (x, y) { const row = Math.floor(y / 12), xx = (x + (row & 1) * 16) % 32, m = y % 12 < 1 || xx < 1; const v = 0.86 + hash(Math.floor(((x + (row & 1) * 16) % 64) / 32), row, 91) * 0.24 + (hash(x, y, 93) - 0.5) * 0.14; return m ? [186, 180, 170] : [168 * v, 78 * v, 58 * v]; }),
        make("Checkerboard", 16, 16, function (x, y) { return (x < 8) === (y < 8) ? 255 : 0; }),
        make("Diagonal Stripes", 12, 12, function (x, y) { const t = (x + y) % 12; return [0, 0, 0, t < 5 ? 255 : t === 5 || t === 11 ? 90 : 0]; }),
        make("Dots", 12, 12, function (x, y) { const d = Math.hypot(x - 5.5, y - 5.5); return [0, 0, 0, Math.max(0, Math.min(1, 4.3 - d)) * 255]; }),
        make("Grid", 16, 16, function (x, y) { return [0, 0, 0, x === 0 || y === 0 ? 255 : 0]; }),
        make("Scan Lines", 4, 4, function (x, y) { return [0, 0, 0, y < 2 ? 255 : 0]; }),
        make("Hexagons", 48, 28, function (x, y) { const f = function (cx, cy) { let dx = Math.abs(x + 0.5 - cx), dy = Math.abs(y + 0.5 - cy); dx = Math.min(dx, 48 - dx); dy = Math.min(dy, 28 - dy); return Math.max(dy, dx * 0.875 + dy * 0.5); }, d = Math.min(f(0, 0), f(24, 14)); return d > 12.6 ? [40, 44, 50] : mix([96, 104, 114], [66, 72, 82], d / 12.6); })
    ];
    return pats;
}

/* ---------- styles ---------- */

const E = function (t, o) { return Object.assign(EFFECTS[t].def(), o); }, ST = function (name, list, o) { return Object.assign({ name: name, fx: { on: true, list: list } }, o); };
export function factoryStyles() {
    const P = function (n) { return factoryPatterns().find(function (p) { return p.name === n; }); };
    return [
        ST("Default Style (None)", []),
        ST("Soft Drop Shadow", [E("drop", { dist: 8, size: 14, op: 0.5 })]),
        ST("Raised Button", [E("bevel", { size: 6, soft: 2 }), E("gover", { g: two([92, 98, 110], [150, 158, 172]) }), E("drop", { dist: 3, size: 6 })]),
        ST("Blue Glass", [E("bevel", { size: 8, soft: 4, hop: 0.9, sop: 0.2 }), E("ishadow", { c: [0, 32, 96], size: 14, dist: 2, op: 0.6 }), E("gover", { g: many([[0, [20, 92, 200]], [0.5, [36, 130, 230]], [0.51, [90, 176, 250]], [1, [190, 226, 255]]]) }), E("stroke", { size: 1, fill: { t: "color", c: [12, 52, 120] } }), E("drop", { dist: 4, size: 8, op: 0.5 })]),
        ST("Red Gel", [E("ishadow", { c: [96, 0, 0], size: 16, dist: 4, op: 0.7 }), E("iglow", { c: [255, 170, 150], size: 6, op: 0.6 }), E("gover", { g: many([[0, [160, 8, 16]], [0.55, [222, 34, 40]], [1, [255, 128, 118]]]) }), E("drop", { c: [80, 0, 0], dist: 4, size: 8, op: 0.55 })]),
        ST("Gold", [E("bevel", { size: 7, soft: 1, depth: 160, hc: [255, 246, 190], sc: [96, 54, 0], cont: { name: "Ring", pts: [[0, 0], [90, 200], [150, 110], [255, 255]], smooth: true } }), E("gover", { g: many([[0, [150, 96, 18]], [0.35, [238, 196, 84]], [0.5, [255, 240, 170]], [0.65, [226, 172, 60]], [1, [250, 222, 128]]]) }), E("drop", { dist: 4, size: 6 })]),
        ST("Chrome", [E("bevel", { size: 5, tech: "smooth", depth: 200 }), E("gover", { g: many([[0, [70, 76, 86]], [0.3, [214, 220, 228]], [0.48, [250, 252, 255]], [0.52, [92, 98, 112]], [0.8, [196, 204, 214]], [1, [246, 248, 250]]]) }), E("stroke", { size: 1, fill: { t: "color", c: [40, 44, 52] } })]),
        ST("Neon", [E("stroke", { size: 2, pos: "in", fill: { t: "color", c: [255, 255, 255] } }), E("iglow", { c: [255, 40, 200], size: 6, op: 1 }), E("oglow", { c: [255, 40, 200], size: 22, spread: 8, op: 0.9 })], { fo: 0 }),
        ST("White Outline", [E("stroke", { size: 4, fill: { t: "color", c: [255, 255, 255] } }), E("drop", { dist: 2, size: 8, op: 0.6 })]),
        ST("Letterpress", [E("ishadow", { dist: 2, size: 3, op: 0.65 }), E("drop", { c: [255, 255, 255], mode: "norm", op: 0.55, dist: 1, size: 0, angle: 120 })]),
        ST("Pillow", [E("bevel", { style: "pillow", size: 10, soft: 3 })]),
        ST("Chiseled Stone", [E("bevel", { tech: "chisel", size: 6, depth: 140 }), E("pover", { pat: P("Stone") }), E("drop", { dist: 5, size: 7 })]),
        ST("Wood Sign", [E("bevel", { tech: "hard", size: 4 }), E("pover", { pat: P("Wood") }), E("stroke", { size: 2, fill: { t: "color", c: [84, 48, 20] } }), E("drop", { dist: 5, size: 6 })]),
        ST("Denim Patch", [E("bevel", { style: "pillow", size: 4 }), E("pover", { pat: P("Denim") }), E("stroke", { size: 2, pos: "in", fill: { t: "color", c: [222, 164, 72] } })]),
        ST("Sunset", [E("gover", { g: many([[0, [255, 92, 60]], [0.5, [255, 170, 70]], [1, [122, 60, 160]]]) }), E("oglow", { c: [255, 150, 80], size: 12, op: 0.6 })]),
        ST("Satin Violet", [E("satin", { c: [40, 0, 80], size: 18, dist: 14 }), E("cover", { c: [140, 84, 206] }), E("bevel", { size: 4, sop: 0.4 })]),
        ST("Sepia Photo", [E("cover", { c: [158, 118, 66], mode: "colr" })]),
        ST("Punched Hole", [E("ishadow", { dist: 6, size: 9, op: 0.8 })], { fo: 0 })
    ];
}
export { two, many };
