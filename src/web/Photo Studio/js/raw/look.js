/*
    Photo Studio - the settings of the raw window and the tables made of them

    fresh() are the settings a picture starts with. tones() puts the brightness
    curves into one table, guide() finds the large areas of light and shadow,
    so that Highlights and Shadows move areas and leave the detail alone.
*/

import { spline } from "../core/adjust.js";
import { lin, enc } from "./cook.js";

export const BANDS = ["Reds", "Oranges", "Yellows", "Greens", "Aquas", "Blues", "Purples", "Magentas"];
const zeros = function () { return [0, 0, 0, 0, 0, 0, 0, 0]; }, line = function () { return [[0, 0], [255, 255]]; };

export function fresh(raw) {
    return {
        wb: "shot", temp: 0, tint: 0, exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, texture: 0, clarity: 0, dehaze: 0, vibrance: 0, saturation: 0,
        pc: { hl: 0, li: 0, da: 0, sh: 0, a: 25, b: 50, c: 75 }, curve: raw ? "medium" : "linear", pts: { rgb: line(), r: line(), g: line(), b: line() },
        sharp: raw ? 25 : 0, radius: 1, detail: 25, mask: 0, nl: 0, nlDetail: 50, nc: raw ? 25 : 0, ncDetail: 50,
        hue: zeros(), sat: zeros(), lum: zeros(), gray: false, mix: zeros(),
        split: { hh: 0, hs: 0, sh: 0, ss: 0, bal: 0 },
        lens: { dist: 0, rc: 0, by: 0, vig: 0, mid: 50, scale: 100 },
        fx: { grain: 0, size: 25, rough: 50, vig: 0, mid: 50, round: 0, soft: 50 },
        lut: { name: "", amount: 100, log: false },
        turn: 0, flip: false, crop: null, angle: 0
    };
}
// what travels with a preset or to another picture: everything but its place and light
export const PLACE = ["turn", "flip", "crop", "angle"];
export const NAMED = {
    linear: line(), medium: [[0, 0], [32, 22], [64, 56], [128, 128], [192, 196], [255, 255]], strong: [[0, 0], [32, 16], [64, 50], [128, 128], [192, 202], [255, 255]]
};
// settings from a file or an older version: only known names, only sensible values
export function tidy(o, raw) {
    const base = fresh(raw);
    const go = function (d, s) {
        if (Array.isArray(d)) { return Array.isArray(s) && s.length === d.length ? d.map(function (q, i) { return isFinite(s[i]) ? Math.max(-1000, Math.min(1000, +s[i])) : q; }) : d; }
        const r = {};
        Object.keys(d).forEach(function (k) {
            const v = s && s[k];
            if (k === "pts") { r.pts = {}; Object.keys(d.pts).forEach(function (c) { const l = v && v[c]; r.pts[c] = Array.isArray(l) && l.length > 1 && l.length <= 32 && l.every(function (p) { return Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]); }) ? l.map(function (p) { return [Math.max(0, Math.min(255, +p[0])), Math.max(0, Math.min(255, +p[1]))]; }).sort(function (a, b) { return a[0] - b[0]; }) : d.pts[c]; }); } else if (k === "crop") { r.crop = v && ["x", "y", "w", "h"].every(function (q) { return isFinite(v[q]); }) && v.w > 0 && v.h > 0 ? { x: +v.x, y: +v.y, w: +v.w, h: +v.h } : null; } else if (d[k] !== null && typeof d[k] === "object") { r[k] = go(d[k], v); } else if (typeof d[k] === "number") { r[k] = isFinite(v) && v !== null && v !== "" ? Math.max(-1e5, Math.min(1e5, +v)) : d[k]; } else if (typeof d[k] === "boolean") { r[k] = v === undefined ? d[k] : !!v; } else { r[k] = typeof v === "string" ? v.slice(0, 200) : d[k]; }
        });
        return r;
    };
    return go(base, o || {});
}

/* ---------- brightness ---------- */

// how a raw picture is brought to the screen when nothing is set: a little more contrast than the light had
const BASE = spline([[0, 0], [20, 17], [52, 49], [96, 102], [140, 156], [190, 207], [228, 239], [255, 255]].map(function (p) { return [p[0], p[1]]; }));
const c01 = function (v) { return v < 0 ? 0 : v > 1 ? 1 : v; };
export const base = function (v) { return c01(BASE(c01(v) * 255) / 255); };
// light the base curve brings to a given brightness on the screen
export function unbase(v) { let a = 0, b = 1; for (let i = 0; i < 24; i++) { const m = (a + b) / 2; if (base(m) < v) { a = m; } else { b = m; } } return lin((a + b) / 2); }

function contrast(x, k) { const m = 0.46, g = k > 0 ? 1 + k * 0.9 : 1 / (1 - k * 0.65); return x < m ? m * Math.pow(x / m, g) : 1 - (1 - m) * Math.pow((1 - x) / (1 - m), g); }
const bump = function (x, c, w) { const q = (x - c) / w; return Math.abs(q) >= 1 ? 0 : (1 - q * q) * (1 - q * q); };
function regions(x, p) {
    const a = p.a / 100, b = p.b / 100, c = p.c / 100;
    return c01(x + p.sh / 100 * 0.12 * bump(x, a / 2, Math.max(0.1, a / 2 + 0.08)) + p.da / 100 * 0.18 * bump(x, (a + b) / 2, Math.max(0.12, (b - a) / 2 + 0.16)) + p.li / 100 * 0.18 * bump(x, (b + c) / 2, Math.max(0.12, (c - b) / 2 + 0.16)) + p.hl / 100 * 0.12 * bump(x, (c + 1) / 2, Math.max(0.1, (1 - c) / 2 + 0.08)));
}
export function region(p, x) { return regions(x, p.pc); }
export function points(p) { return p.curve === "custom" ? p.pts.rgb : NAMED[p.curve] || NAMED.linear; }
export const SIZE = 1024;
// RGBA floats, SIZE entries over the brightness on the screen 0..1
export function tones(p, raw) {
    const out = new Float32Array(SIZE * 4), all = spline(points(p)), one = ["r", "g", "b"].map(function (k) { return spline(p.pts[k]); });
    for (let i = 0; i < SIZE; i++) {
        let x = i / (SIZE - 1);
        if (raw) { x = base(x); }
        x = c01(contrast(x, p.contrast / 100));
        const s = Math.max(0, Math.min(1, (x - 0.35) / 0.65)), w = p.whites / 100, b = p.blacks / 100;
        x = c01(x + w * 0.3 * x * s * s * (3 - 2 * s));
        x = c01(b >= 0 ? x + b * 0.16 * Math.pow(1 - x, 5) : x + b * 0.13 * Math.pow(1 - x, 3.5));
        x = regions(x, p.pc);
        x = c01(all(x * 255) / 255);
        for (let k = 0; k < 3; k++) { const v = c01(one[k](x * 255) / 255); out[i * 4 + k] = v; }
        out[i * 4 + 3] = x;
    }
    return out;
}

/* ---------- areas of light ---------- */

function box(s, w, h, r) {
    const t = new Float32Array(w * h), o = new Float32Array(w * h);
    for (let y = 0; y < h; y++) { let a = 0, n = 0; const e = y * w; for (let x = 0; x < Math.min(r, w); x++) { a += s[e + x]; n++; } for (let x = 0; x < w; x++) { if (x + r < w) { a += s[e + x + r]; n++; } if (x - r - 1 >= 0) { a -= s[e + x - r - 1]; n--; } t[e + x] = a / n; } }
    for (let x = 0; x < w; x++) { let a = 0, n = 0; for (let y = 0; y < Math.min(r, h); y++) { a += t[y * w + x]; n++; } for (let y = 0; y < h; y++) { if (y + r < h) { a += t[(y + r) * w + x]; n++; } if (y - r - 1 >= 0) { a -= t[(y - r - 1) * w + x]; n--; } o[y * w + x] = a / n; } }
    return o;
}
/* l: logarithm of the light of a small picture. Gives pairs a, b: the light of the
   area around a place is a * (its own light) + b, which keeps to the edges. */
export function guide(l, w, h) {
    const r = Math.max(2, Math.round(Math.max(w, h) / 24)), eps = 0.35, m = box(l, w, h, r), q = box(l.map(function (v) { return v * v; }), w, h, r), a = new Float32Array(w * h), b = new Float32Array(w * h), out = new Float32Array(w * h * 2);
    for (let i = 0; i < a.length; i++) { const v = Math.max(0, q[i] - m[i] * m[i]); a[i] = v / (v + eps); b[i] = m[i] * (1 - a[i]); }
    const A = box(a, w, h, r), B = box(b, w, h, r);
    for (let i = 0; i < a.length; i++) { out[i * 2] = A[i]; out[i * 2 + 1] = B[i]; }
    return out;
}

/* ---------- automatic ---------- */

// from the light of a small picture as it is with everything at 0 (linear, 1 = white)
export function auto(l, raw) {
    const s = Float32Array.from(l).sort(), at = function (q) { return s[Math.min(s.length - 1, Math.floor(q * s.length))]; }, sc = function (v) { return raw ? base(enc(c01(v))) : enc(c01(v)); };
    let e = 0;
    // the middle goes near to middle grey, more carefully the more bright parts there are
    const mid = Math.exp((Math.log(at(0.35) + 1e-4) + Math.log(at(0.5) + 1e-4) + Math.log(at(0.65) + 1e-4)) / 3), want = raw ? 0.15 : 0.19;
    e = Math.log2(want / Math.max(1e-4, mid)) * 0.65;
    const hi = Math.log2(1 / Math.max(1e-3, at(0.985)));
    if (e > 0) { e = Math.min(e, Math.max(hi + 0.9, 0)); }
    e = Math.max(-3, Math.min(3, e));
    const k = Math.pow(2, e), b = sc(at(0.004) * k), w = sc(at(0.996) * k), dark = sc(at(0.2) * k), light = at(0.95) * k;
    const r5 = function (v) { return Math.round(v); };
    return { exposure: Math.round(e * 20) / 20, contrast: r5(Math.max(-10, Math.min(20, (0.55 - (sc(at(0.8) * k) - sc(at(0.2) * k))) * 40))), highlights: r5(-Math.max(0, Math.min(70, (light - 0.75) * 80))), shadows: r5(Math.max(0, Math.min(55, (0.2 - dark) * 260))), whites: r5(Math.max(-30, Math.min(35, (0.97 - w) * 110))), blacks: r5(Math.max(-35, Math.min(20, (0.02 - b) * 280))) };
}
// the noise in fine structure, on the scale of the screen
export function noiseOf(d, w, h, mul) {
    const l = [], c = [];
    for (let y = 1; y < h - 1; y += 3) { for (let x = 1; x < w - 1; x += 3) { const f = function (o) { const i = ((y + (o >> 1)) * w + x + (o & 1)) * 3; return [0, 1, 2].map(function (k) { return Math.pow(d[i + k] / 65535 * mul[k], 1 / 2.2); }); }, a = f(0), b = f(1), e = f(2), g = f(3), t = [0, 1, 2].map(function (k) { return (a[k] - b[k] - e[k] + g[k]) / 2; }); if (a[1] < 0.12 || a[1] > 0.9) { continue; } l.push(Math.abs(t[1])); c.push(Math.abs(t[0] - t[1]) + Math.abs(t[2] - t[1])); } }
    const med = function (q) { q.sort(function (a, b) { return a - b; }); return q.length ? q[q.length >> 1] : 0; };
    return [Math.min(0.2, med(l) * 1.48), Math.min(0.3, med(c) * 0.74)];
}

/* ---------- place ---------- */

const mul2 = function (a, b) { return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3]]; };
const QUARTER = [[1, 0, 0, 1], [0, -1, 1, 0], [-1, 0, 0, -1], [0, 1, -1, 0]];
// how the picture stands on the screen: { m: from the sensor to the screen, w, h }
export function stand(pic, p) {
    const f = function (t, m) { const q = QUARTER[t & 3]; return m ? mul2(q, [-1, 0, 0, 1]) : q; }, m = mul2(f(p.turn, p.flip), f(pic.turn, pic.flip)), odd = pic.turn + p.turn & 1;
    return { m: m, w: odd ? pic.h : pic.w, h: odd ? pic.w : pic.h };
}
// the frame in pixels of the standing picture: middle, size, angle; whole = without crop and angle
export function frame(pic, p, whole) {
    const s = stand(pic, p), c = p.crop || { x: 0, y: 0, w: 1, h: 1 };
    if (whole) { return { cx: s.w / 2, cy: s.h / 2, w: s.w, h: s.h, angle: 0, s: s }; }
    const w = Math.max(1, Math.round(c.w * s.w)), h = Math.max(1, Math.round(c.h * s.h)), free = !p.angle;
    // without an angle the frame lies on whole pixels
    const x = free ? Math.round(c.x * s.w) : c.x * s.w, y = free ? Math.round(c.y * s.h) : c.y * s.h;
    return { cx: x + w / 2, cy: y + h / 2, w: w, h: h, angle: p.angle, s: s };
}
// the same for the graphics card
export function geometry(pic, f) {
    const a = f.angle * Math.PI / 180, r = a ? [Math.cos(a), -Math.sin(a), Math.sin(a), Math.cos(a)] : QUARTER[0], m = f.s.m, back = [m[0], m[2], m[1], m[3]], dx = f.cx - f.s.w / 2, dy = f.cy - f.s.h / 2;
    return { cx: pic.w / 2 + back[0] * dx + back[1] * dy, cy: pic.h / 2 + back[2] * dx + back[3] * dy, w: f.w, h: f.h, m: mul2(back, r) };
}
// a frame that does not reach out of the picture: smaller around the same middle, or moved when it is straight
export function inside(f) {
    const a = f.angle * Math.PI / 180, W = f.s.w, H = f.s.h;
    if (!f.angle) { const w = Math.min(f.w, W), h = Math.min(f.h, H); return Object.assign({}, f, { w: w, h: h, cx: Math.max(w / 2, Math.min(W - w / 2, f.cx)), cy: Math.max(h / 2, Math.min(H - h / 2, f.cy)) }); }
    const cx = Math.max(1, Math.min(W - 1, f.cx)), cy = Math.max(1, Math.min(H - 1, f.cy)), c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a)), ex = (f.w * c + f.h * s) / 2, ey = (f.w * s + f.h * c) / 2, k = Math.min(1, Math.min(cx, W - cx) / ex, Math.min(cy, H - cy) / ey);
    return Object.assign({}, f, { cx: cx, cy: cy, w: f.w * k, h: f.h * k });
}
export function cropOf(f) { return { x: (f.cx - f.w / 2) / f.s.w, y: (f.cy - f.h / 2) / f.s.h, w: f.w / f.s.w, h: f.h / f.s.h }; }
// the crop goes along when the picture is turned a quarter
export function turned(p, right) { const c = p.crop, q = c && (right ? { x: 1 - c.y - c.h, y: c.x, w: c.h, h: c.w } : { x: c.y, y: 1 - c.x - c.w, w: c.h, h: c.w }); return Object.assign({}, p, { turn: p.turn + (right ? 1 : 3) & 3, crop: q || null }); }
