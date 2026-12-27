/*
    Photo Studio - corrections that look at more than one pixel:
    Shadows/Highlights, HDR Toning, Match Color and Replace Color

    All take RGBA samples (colours not multiplied with alpha) and give new ones.
*/

import { blur1 } from "./blur.js";
import { samples } from "./raster.js";
import { toLab, fromLab, rgbHsl, hslRgb } from "./color.js";

const cl = function (v, m) { return v <= 0 ? 0 : v >= m ? m : v + 0.5 | 0; };
const cl1 = function (v) { return v < 0 ? 0 : v > 1 ? 1 : v; };

export const shadowsDef = function () { return { sa: 35, st: 50, sr: 30, ha: 0, ht: 50, hr: 30, color: 20, mid: 0, bc: 0.01, wc: 0.01 }; };
export function shadows(d, w, h, max, p) {
    const n = w * h, L = new Float32Array(n), out = samples(max, d.length);
    for (let i = 0, k = 0; i < n; i++, k += 4) { L[i] = (0.3 * d[k] + 0.59 * d[k + 1] + 0.11 * d[k + 2]) / max; }
    // the brightness around a pixel decides whether it lies in a shadow
    const around = function (r) { return r > 0.3 ? blur1(L.slice(), w, h, r / 2) : L; };
    const A = p.sa > 0 ? around(p.sr) : null, B = p.ha > 0 ? (p.hr === p.sr && A ? A : around(p.hr)) : null, sa = p.sa / 100, ha = p.ha / 100, sw = Math.max(0.01, p.st / 100), hw = Math.max(0.01, p.ht / 100);
    const part = function (v) { v = cl1(v); return v * v * (3 - 2 * v); };
    for (let i = 0, k = 0; i < n; i++, k += 4) {
        let v = L[i];
        const v0 = v;
        if (A) { const m = part(1 - A[i] / (sw * 1.6)) * sa; v = v + (Math.pow(v, 1 / (1 + 2.2 * m)) - v) * Math.min(1, m * 1.6 + 0.0001); }
        if (B) { const m = part(1 - (1 - B[i]) / (hw * 1.6)) * ha, q = 1 - v; v = 1 - (q + (Math.pow(q, 1 / (1 + 2.2 * m)) - q) * Math.min(1, m * 1.6 + 0.0001)); }
        if (p.mid) { const s = p.mid / 100, x = 2 * v - 1; v = cl1(v + s * 0.35 * x * (1 - x * x) * 1.6); }
        const f = v0 > 1e-4 ? v / v0 : 1, sat = 1 + p.color / 100 * Math.min(1, Math.abs(v - v0) * 4);
        for (let c = 0; c < 3; c++) { const g = v0 > 1e-4 ? d[k + c] / max * f : v; out[k + c] = cl((v + (g - v) * sat) * max, max); }
        out[k + 3] = d[k + 3];
    }
    return out;
}

export const hdrDef = function () { return { r: 60, s: 0.5, g: 1, e: 0, detail: 30, sh: 0, hi: 0, vib: 0, sat: 20 }; };
export function hdr(d, w, h, max, p) {
    const n = w * h, L = new Float32Array(n), out = samples(max, d.length);
    for (let i = 0, k = 0; i < n; i++, k += 4) { L[i] = Math.log2(Math.max(1e-3, (0.3 * d[k] + 0.59 * d[k + 1] + 0.11 * d[k + 2]) / max)); }
    const B = blur1(L.slice(), w, h, Math.max(0.5, p.r / 2)), det = 1 + p.detail / 100, press = 1 - Math.min(0.85, p.s / 4 * 0.85);
    let mean = 0;
    for (let i = 0; i < n; i++) { mean += B[i]; }
    mean /= Math.max(1, n);
    for (let i = 0, k = 0; i < n; i++, k += 4) {
        // the large differences are pressed together, the small ones kept or raised
        const base = mean + (B[i] - mean) * press;
        let v = Math.pow(2, base + (L[i] - B[i]) * det + p.e);
        v = Math.pow(Math.max(0, v), 1 / p.g);
        if (p.sh) { v += p.sh / 100 * 0.4 * Math.pow(1 - cl1(v), 3) * (p.sh > 0 ? Math.sqrt(cl1(v)) : cl1(v)); }
        if (p.hi) { v += p.hi / 100 * 0.35 * Math.pow(cl1(v), 3) * (p.hi > 0 ? 1 : cl1(v)); }
        const v0 = Math.pow(2, L[i]), f = v / v0, r = d[k] / max * f, g = d[k + 1] / max * f, b = d[k + 2] / max * f, hi = Math.max(r, g, b), lo = Math.min(r, g, b), s0 = hi > 0 ? (hi - lo) / hi : 0, s = Math.max(0, 1 + p.sat / 100) * Math.max(0, 1 + p.vib / 100 * (1 - s0));
        out[k] = cl((v + (r - v) * s) * max, max); out[k + 1] = cl((v + (g - v) * s) * max, max); out[k + 2] = cl((v + (b - v) * s) * max, max); out[k + 3] = d[k + 3];
    }
    return out;
}

// mean and spread of a picture in Lab; mask: 0..255 per pixel or null
export function stats(d, max, mask) {
    const m = [0, 0, 0], v = [0, 0, 0], k = 255 / max, n = d.length / 4, step = Math.max(1, Math.floor(n / 200000));
    let c = 0;
    for (let i = 0; i < n; i += step) { const p = i * 4; if (d[p + 3] < max / 2 || (mask && mask[i] < 128)) { continue; } const q = toLab([d[p] * k, d[p + 1] * k, d[p + 2] * k]); c++; for (let j = 0; j < 3; j++) { m[j] += q[j]; v[j] += q[j] * q[j]; } }
    if (!c) { return null; }
    return { m: m.map(function (x) { return x / c; }), s: v.map(function (x, j) { return Math.sqrt(Math.max(0, x / c - m[j] / c * (m[j] / c))); }) };
}
/*
    p: { lum 1..200, int 1..200, fade 0..100, neutral } ; a = stats of the
    picture, b = stats of the source (or null, then only p works)
*/
export function match(d, max, p, a, b) {
    const out = samples(max, d.length), k = 255 / max, fade = 1 - p.fade / 100, L = p.lum / 100, I = p.int / 100, r = [0, 1, 2].map(function (j) { return a && b ? Math.max(0.1, Math.min(4, b.s[j] / Math.max(0.5, a.s[j]))) : 1; }), am = a ? a.m : [50, 0, 0], bm = b ? b.m : am;
    for (let i = 0; i < d.length; i += 4) {
        const q = toLab([d[i] * k, d[i + 1] * k, d[i + 2] * k]);
        let x = (q[0] - am[0]) * r[0] + bm[0], y = (q[1] - am[1]) * r[1] + (p.neutral ? 0 : bm[1]), z = (q[2] - am[2]) * r[2] + (p.neutral ? 0 : bm[2]);
        x = Math.max(0, Math.min(100, x * L)); y *= I; z *= I;
        const c = fromLab(x, y, z);
        for (let j = 0; j < 3; j++) { out[i + j] = cl(d[i + j] + (c[j] / k - d[i + j]) * fade, max); }
        out[i + 3] = d[i + 3];
    }
    return out;
}
// p: { h, s, l } moves the colours where cover (0..255 per pixel) is
export function replace(d, max, p, cover) {
    const out = d.slice(), t = [0, 0, 0], k = 1 / max;
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
        const a = cover[j] / 255;
        if (!a) { continue; }
        rgbHsl(d[i] * k, d[i + 1] * k, d[i + 2] * k, t);
        let l = t[2];
        const s = cl1(t[1] * (p.s > 0 ? 1 + p.s / 50 : 1 + p.s / 100));
        l = p.l > 0 ? l + (1 - l) * p.l / 100 : l * (1 + p.l / 100);
        hslRgb(t[0] + p.h / 360 + 1, s, l, t);
        for (let c = 0; c < 3; c++) { out[i + c] = cl(d[i + c] + (t[c] * max - d[i + c]) * a, max); }
    }
    return out;
}
