/*
    Photo Studio - moving pixels to other places: matrices, perspective,
    warping, and resizing

    A matrix is [a, b, c, d, e, f, g, h, i], row by row:
        X = (a x + b y + c) / (g x + h y + i),  Y = (d x + e y + f) / (g x + h y + i)
*/

import { Raster, TS, samples, meet } from "./raster.js";

export const ONE = [1, 0, 0, 0, 1, 0, 0, 0, 1];
export function mul(p, q) { const o = []; for (let r = 0; r < 3; r++) { for (let c = 0; c < 3; c++) { o.push(p[r * 3] * q[c] + p[r * 3 + 1] * q[c + 3] + p[r * 3 + 2] * q[c + 6]); } } return o; }
export function inverse(m) {
    const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8], A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
    return Math.abs(det) < 1e-12 ? null : [A / det, (c * h - b * i) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, (c * d - a * f) / det, C / det, (b * g - a * h) / det, (a * e - b * d) / det];
}
export function at(m, x, y) { const w = m[6] * x + m[7] * y + m[8]; return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w]; }
export function move(x, y) { return [1, 0, x, 0, 1, y, 0, 0, 1]; }
export function scale(x, y) { return [x, 0, 0, 0, y, 0, 0, 0, 1]; }
export function turn(a) { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1]; }
// the matrix that takes the corners of a box (from the top left, clockwise) to four points
export function toQuad(b, q) {
    const x0 = q[0][0], y0 = q[0][1], x1 = q[1][0], y1 = q[1][1], x2 = q[2][0], y2 = q[2][1], x3 = q[3][0], y3 = q[3][1];
    const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3, det = dx1 * dy2 - dx2 * dy1 || 1e-9;
    const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
    return mul([x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1], [1 / b.w, 0, -b.x / b.w, 0, 1 / b.h, -b.y / b.h, 0, 0, 1]);
}
export function quadOf(m, b) { return [at(m, b.x, b.y), at(m, b.x + b.w, b.y), at(m, b.x + b.w, b.y + b.h), at(m, b.x, b.y + b.h)]; }
export function boxOf(p) { const x = p.map(function (q) { return q[0]; }), y = p.map(function (q) { return q[1]; }), a = Math.min.apply(null, x), b = Math.min.apply(null, y); return { x: a, y: b, w: Math.max.apply(null, x) - a, h: Math.max.apply(null, y) - b }; }
// a whole number shift, or a turn by quarters or mirroring, needs no new pixels
export function exact(m) {
    const r = function (v) { return Math.abs(v - Math.round(v)) < 1e-4; };
    return Math.abs(m[6]) < 1e-9 && Math.abs(m[7]) < 1e-9 && [0, 1, 2, 3, 4, 5].every(function (i) { return r(m[i]); }) && Math.abs(Math.round(m[0]) * Math.round(m[4]) - Math.round(m[1]) * Math.round(m[3])) === 1 && Math.abs(Math.round(m[0])) + Math.abs(Math.round(m[1])) === 1;
}

/* ---------- reading between the pixels ---------- */

function cub(t, w) { const t2 = t * t, t3 = t2 * t; w[0] = -0.5 * t3 + t2 - 0.5 * t; w[1] = 1.5 * t3 - 2.5 * t2 + 1; w[2] = -1.5 * t3 + 2 * t2 + 0.5 * t; w[3] = 0.5 * t3 - 0.5 * t2; }
/*
    reader(d, w, h, ch, max, how, clamp) -> fn(x, y, out)
    x, y are places in the picture with pixel centres at .5; how is
    "nearest", "bilinear" or "bicubic". Outside is transparent (or the value
    in clamp when it is a number, or the nearest edge pixel when true).
*/
export function reader(d, w, h, ch, max, how, clamp) {
    const wx = [0, 0, 0, 0], wy = [0, 0, 0, 0], edge = clamp === true, out0 = typeof clamp === "number" ? clamp : 0;
    if (how === "nearest") {
        return function (x, y, o) {
            let i = Math.floor(x), j = Math.floor(y);
            if (edge) { i = i < 0 ? 0 : i >= w ? w - 1 : i; j = j < 0 ? 0 : j >= h ? h - 1 : j; } else if (i < 0 || j < 0 || i >= w || j >= h) { o[0] = o[1] = o[2] = o[3] = ch === 1 ? out0 : 0; return; }
            const p = (j * w + i) * ch;
            for (let k = 0; k < ch; k++) { o[k] = d[p + k]; }
        };
    }
    const n = how === "bilinear" ? 2 : 4, off = n === 2 ? 0 : -1;
    return function (x, y, o) {
        const fx = x - 0.5, fy = y - 0.5, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy;
        if (n === 2) { wx[0] = 1 - tx; wx[1] = tx; wy[0] = 1 - ty; wy[1] = ty; } else { cub(tx, wx); cub(ty, wy); }
        let r = 0, g = 0, b = 0, a = 0;
        if (!edge && (ix + off + n <= 0 || iy + off + n <= 0 || ix + off >= w || iy + off >= h)) { o[0] = o[1] = o[2] = o[3] = ch === 1 ? out0 : 0; return; }
        for (let j = 0; j < n; j++) {
            let v = iy + off + j;
            if (v < 0 || v >= h) { if (!edge) { if (ch === 1) { r += out0 * wy[j]; } continue; } v = v < 0 ? 0 : h - 1; }
            for (let i = 0; i < n; i++) {
                let u = ix + off + i;
                const k = wx[i] * wy[j];
                if (u < 0 || u >= w) { if (!edge) { if (ch === 1) { r += out0 * k; } continue; } u = u < 0 ? 0 : w - 1; }
                const p = (v * w + u) * ch;
                if (ch === 1) { r += d[p] * k; continue; }
                const q = d[p + 3] * k;
                r += d[p] * q; g += d[p + 1] * q; b += d[p + 2] * q; a += q;
            }
        }
        if (ch === 1) { o[0] = r < 0 ? 0 : r > max ? max : r; return; }
        if (a <= 0.5) { o[0] = o[1] = o[2] = o[3] = 0; return; }
        r /= a; g /= a; b /= a;
        o[0] = r < 0 ? 0 : r > max ? max : r; o[1] = g < 0 ? 0 : g > max ? max : g; o[2] = b < 0 ? 0 : b > max ? max : b; o[3] = a > max ? max : a;
    };
}
// half the size, colours weighted with their alpha
export function half(d, w, h, ch, max) {
    const W = Math.max(1, (w + 1) >> 1), H = Math.max(1, (h + 1) >> 1), o = samples(max, W * H * ch);
    for (let y = 0; y < H; y++) {
        const a = y * 2 * w, b = Math.min(h - 1, y * 2 + 1) * w;
        for (let x = 0; x < W; x++) {
            const l = x * 2, r = Math.min(w - 1, l + 1), p = [(a + l) * ch, (a + r) * ch, (b + l) * ch, (b + r) * ch], q = (y * W + x) * ch;
            if (ch === 1) { o[q] = (d[p[0]] + d[p[1]] + d[p[2]] + d[p[3]] + 2) / 4 | 0; continue; }
            const s = d[p[0] + 3] + d[p[1] + 3] + d[p[2] + 3] + d[p[3] + 3];
            if (!s) { continue; }
            for (let k = 0; k < 3; k++) { o[q + k] = (d[p[0] + k] * d[p[0] + 3] + d[p[1] + k] * d[p[1] + 3] + d[p[2] + k] * d[p[2] + 3] + d[p[3] + k] * d[p[3] + 3]) / s + 0.5 | 0; }
            o[q + 3] = (s + 2) / 4 | 0;
        }
    }
    return { d: o, w: W, h: H };
}

// Raster through a matrix (source pixels -> new places) -> Raster
export function resample(r, m, how, clip) {
    const b = r.bounds();
    if (!b) { return new Raster(r.ch, r.max, r.fill); }
    if (exact(m)) { how = "nearest"; }
    const inv = inverse(m);
    if (!inv) { return new Raster(r.ch, r.max, r.fill); }
    let s = { d: r.readRect(b.x, b.y, b.w, b.h), w: b.w, h: b.h }, k = 1;
    const c = [b.x + b.w / 2, b.y + b.h / 2], p = at(m, c[0], c[1]), px = at(m, c[0] + 1, c[1]), py = at(m, c[0], c[1] + 1);
    let small = Math.min(Math.hypot(px[0] - p[0], px[1] - p[1]), Math.hypot(py[0] - p[0], py[1] - p[1]));
    if (how !== "nearest") { while (small < 0.6 && s.w > 1 && s.h > 1) { s = half(s.d, s.w, s.h, r.ch, r.max); small *= 2; k *= 2; } }
    const q = boxOf(quadOf(m, b)), pad = how === "nearest" ? 0 : 1;
    let to = { x: Math.floor(q.x + 0.001) - pad, y: Math.floor(q.y + 0.001) - pad, w: 0, h: 0 };
    to.w = Math.ceil(q.x + q.w - 0.001) + pad - to.x; to.h = Math.ceil(q.y + q.h - 0.001) + pad - to.y;
    to = meet(to, clip || { x: -30000, y: -30000, w: 90000, h: 90000 });
    const o = Raster.make(r.ch, r.max, r.fill), px4 = [0, 0, 0, 0], ch = r.ch;
    if (!to) { return o; }
    const get = reader(s.d, s.w, s.h, ch, r.max, how || "bicubic", ch === 1 ? r.fill : false), a = inv[0], bb = inv[1], cc = inv[2], dd = inv[3], e = inv[4], f = inv[5], g = inv[6], h = inv[7], i9 = inv[8], flat = !g && !h;
    Raster.cover(to.x, to.y, to.w, to.h, function (tx, ty, x0, y0, x1, y1) {
        const t = samples(r.max, TS * TS * ch);
        let any = false;
        if (r.fill) { t.fill(r.fill); }
        for (let y = y0; y < y1; y++) {
            const Y = ty * TS + y + 0.5;
            for (let x = x0, i = (y * TS + x0) * ch; x < x1; x++, i += ch) {
                const X = tx * TS + x + 0.5, w = flat ? i9 : g * X + h * Y + i9;
                if (w * i9 <= 0) { continue; }
                get(((a * X + bb * Y + cc) / w - b.x) / k, ((dd * X + e * Y + f) / w - b.y) / k, px4);
                if (ch === 1) { t[i] = px4[0] + 0.5 | 0; any = any || t[i] !== r.fill; } else if (px4[3] > 0) { t[i] = px4[0] + 0.5 | 0; t[i + 1] = px4[1] + 0.5 | 0; t[i + 2] = px4[2] + 0.5 | 0; t[i + 3] = px4[3] + 0.5 | 0; any = true; }
            }
        }
        if (any) { o.putTile(tx, ty, t); }
    });
    return o.trim();
}

/* ---------- warping ---------- */

// a bent sheet: 16 points, four rows of four, [x, y]
export function sheet(b) { const p = []; for (let j = 0; j < 4; j++) { for (let i = 0; i < 4; i++) { p.push([b.x + b.w * i / 3, b.y + b.h * j / 3]); } } return p; }
export function onSheet(p, u, v) {
    const bz = function (t) { const s = 1 - t; return [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t]; }, a = bz(u), b = bz(v);
    let x = 0, y = 0;
    for (let j = 0; j < 4; j++) { for (let i = 0; i < 4; i++) { const k = a[i] * b[j], q = p[j * 4 + i]; x += q[0] * k; y += q[1] * k; } }
    return [x, y];
}
// Raster bent by map(u, v) -> [x, y], where u and v run from 0 to 1 over the box
export function warp(r, box, map, n) {
    const w = box.w, h = box.h, ch = r.ch, d = r.readRect(box.x, box.y, w, h), get = reader(d, w, h, ch, r.max, "bicubic", ch === 1 ? r.fill : false);
    n = n || Math.max(12, Math.min(90, Math.ceil(Math.max(w, h) / 14)));
    const g = [], ex = 1 / w, ey = 1 / h, at0 = function (i, e) { return -e + (1 + 2 * e) * i / n; };
    for (let j = 0; j <= n; j++) { for (let i = 0; i <= n; i++) { const u = at0(i, ex), v = at0(j, ey), q = map(u, v); g.push([q[0], q[1], u * w, v * h]); } }
    const o = Raster.make(ch, r.max, r.fill), px = [0, 0, 0, 0], open = new Map();
    const tri = function (A, B, C) {
        const det = (B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1]);
        if (Math.abs(det) < 1e-9) { return; }
        const x0 = Math.ceil(Math.min(A[0], B[0], C[0]) - 0.5), x1 = Math.floor(Math.max(A[0], B[0], C[0]) - 0.5), y0 = Math.ceil(Math.min(A[1], B[1], C[1]) - 0.5), y1 = Math.floor(Math.max(A[1], B[1], C[1]) - 0.5);
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const X = x + 0.5 - A[0], Y = y + 0.5 - A[1], s = (X * (C[1] - A[1]) - Y * (C[0] - A[0])) / det, t = (Y * (B[0] - A[0]) - X * (B[1] - A[1])) / det;
                if (s < -1e-6 || t < -1e-6 || s + t > 1 + 1e-6) { continue; }
                get(A[2] + (B[2] - A[2]) * s + (C[2] - A[2]) * t, A[3] + (B[3] - A[3]) * s + (C[3] - A[3]) * t, px);
                if (ch === 4 && px[3] <= 0) { continue; }
                const tx = Math.floor(x / TS), ty = Math.floor(y / TS), k = tx + "," + ty;
                let q = open.get(k);
                if (!q) { q = o.tileW(tx, ty); open.set(k, q); }
                const i = ((y - ty * TS) * TS + x - tx * TS) * ch;
                for (let c = 0; c < ch; c++) { q[i + c] = px[c] + 0.5 | 0; }
            }
        }
    };
    for (let j = 0; j < n; j++) { for (let i = 0; i < n; i++) { const p = j * (n + 1) + i; tri(g[p], g[p + 1], g[p + n + 2]); tri(g[p], g[p + n + 2], g[p + n + 1]); } }
    return o.trim();
}

/* ---------- Image Size ---------- */

function weights(n, N, how) {
    const k = N / n, s = Math.max(1, 1 / k), out = [];
    const f = how === "nearest" ? null : how === "bilinear" ? function (t) { return Math.max(0, 1 - t); } : function (t) { const a = how === "smoother" ? -0.33 : how === "sharper" ? -0.75 : -0.5; return t < 1 ? (a + 2) * t * t * t - (a + 3) * t * t + 1 : t < 2 ? a * t * t * t - 5 * a * t * t + 8 * a * t - 4 * a : 0; };
    const r = (how === "bilinear" ? 1 : 2) * s;
    for (let i = 0; i < N; i++) {
        const c = (i + 0.5) / k;
        if (!f) { out.push({ a: Math.min(n - 1, Math.floor(c)), w: [1] }); continue; }
        const a = Math.ceil(c - r - 0.5), b = Math.floor(c + r - 0.5), w = [], lo = Math.max(0, a), hi = Math.min(n - 1, b);
        let t = 0;
        for (let j = lo; j <= hi; j++) { w.push(0); }
        for (let j = a; j <= b; j++) { const v = f(Math.abs(j + 0.5 - c) / s); w[Math.max(lo, Math.min(hi, j)) - lo] += v; t += v; }
        out.push({ a: lo, w: Float32Array.from(w, function (v) { return v / t; }) });
    }
    return out;
}
export function resizeRect(d, w, h, W, H, ch, max, how) {
    const wx = weights(w, W, how), wy = weights(h, H, how), mid = new Float32Array(W * h * ch), o = samples(max, W * H * ch);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < W; x++) {
            const q = wx[x], n = q.w.length, t = (y * W + x) * ch;
            let p = (y * w + q.a) * ch, r = 0, g = 0, b = 0, a = 0;
            if (ch === 1) { for (let i = 0; i < n; i++) { r += d[p++] * q.w[i]; } mid[t] = r; continue; }
            for (let i = 0; i < n; i++, p += 4) { const k = d[p + 3] * q.w[i] / max; r += d[p] * k; g += d[p + 1] * k; b += d[p + 2] * k; a += k; }
            mid[t] = r; mid[t + 1] = g; mid[t + 2] = b; mid[t + 3] = a;
        }
    }
    const lim = function (v) { return v < 0 ? 0 : v > max ? max : v + 0.5 | 0; }, W4 = W * ch;
    for (let y = 0; y < H; y++) {
        const q = wy[y], n = q.w.length;
        for (let x = 0; x < W; x++) {
            let p = (q.a * W + x) * ch, r = 0, g = 0, b = 0, a = 0;
            const t = (y * W + x) * ch;
            if (ch === 1) { for (let i = 0; i < n; i++, p += W4) { r += mid[p] * q.w[i]; } o[t] = lim(r); continue; }
            for (let i = 0; i < n; i++, p += W4) { const k = q.w[i]; r += mid[p] * k; g += mid[p + 1] * k; b += mid[p + 2] * k; a += mid[p + 3] * k; }
            if (a > 1e-4) { o[t] = lim(r / a); o[t + 1] = lim(g / a); o[t + 2] = lim(b / a); o[t + 3] = lim(a * max); }
        }
    }
    return o;
}
