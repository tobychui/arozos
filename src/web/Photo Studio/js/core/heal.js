/*
    Photo Studio - healing and filling from the surroundings

    heal() puts a texture into a place so that its colours meet those around
    it; fill() makes up what is missing out of patches found elsewhere.
    Masks are w * h, 0..255.
*/

import { samples } from "./raster.js";
import { half } from "./transform.js";

function rand(seed) { let s = seed >>> 0; return function () { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// a smooth surface through known values: v (w * h * 3 floats), known (w * h)
function membrane(v, known, w, h) {
    if (w > 2 && h > 2) {
        // from a smaller one, then smoothed
        const W = (w + 1) >> 1, H = (h + 1) >> 1, a = new Float32Array(W * H * 3), k = new Uint8Array(W * H);
        let open = false;
        for (let y = 0; y < H; y++) { for (let x = 0; x < W; x++) { let n = 0, r = 0, g = 0, b = 0; for (let j = 0; j < 2; j++) { for (let i = 0; i < 2; i++) { const X = 2 * x + i, Y = 2 * y + j; if (X < w && Y < h && known[Y * w + X]) { const p = (Y * w + X) * 3; r += v[p]; g += v[p + 1]; b += v[p + 2]; n++; } } } const q = y * W + x; if (n) { a[q * 3] = r / n; a[q * 3 + 1] = g / n; a[q * 3 + 2] = b / n; k[q] = 1; } else { open = true; } } }
        if (open) { membrane(a, k, W, H); }
        for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const i = y * w + x; if (known[i]) { continue; } const q = ((y >> 1) * W + (x >> 1)) * 3; v[i * 3] = a[q]; v[i * 3 + 1] = a[q + 1]; v[i * 3 + 2] = a[q + 2]; } }
    }
    const om = 1.6;
    for (let t = 0; t < 14; t++) {
        const odd = t & 1;
        for (let q = 0; q < 2; q++) { for (let y = 0; y < h; y++) { for (let x = (y + q + odd) & 1; x < w; x += 2) { const i = y * w + x; if (known[i]) { continue; } const l = (x ? i - 1 : i + 1) * 3, r = (x < w - 1 ? i + 1 : i - 1) * 3, u = (y ? i - w : i + w) * 3, d = (y < h - 1 ? i + w : i - w) * 3, p = i * 3; for (let c = 0; c < 3; c++) { v[p + c] += om * ((v[l + c] + v[r + c] + v[u + c] + v[d + c]) / 4 - v[p + c]); } } } }
    }
}

// src laid into dst where the mask is; returns new samples
export function heal(dst, src, mask, w, h, max) {
    const v = new Float32Array(w * h * 3), known = new Uint8Array(w * h), o = dst.slice();
    let n = 0;
    for (let i = 0; i < w * h; i++) { if (mask[i] < 8 && dst[i * 4 + 3] && src[i * 4 + 3]) { known[i] = 1; n++; for (let c = 0; c < 3; c++) { v[i * 3 + c] = dst[i * 4 + c] - src[i * 4 + c]; } } }
    if (n) { membrane(v, known, w, h); }
    for (let i = 0; i < w * h; i++) { const a = mask[i] / 255; if (!a || !src[i * 4 + 3]) { continue; } const p = i * 4; for (let c = 0; c < 3; c++) { const q = Math.max(0, Math.min(max, src[p + c] + v[i * 3 + c])); o[p + c] = dst[p + c] + (q - dst[p + c]) * a + 0.5 | 0; } o[p + 3] = Math.max(dst[p + 3], src[p + 3] * a + 0.5 | 0); }
    return o;
}

const R = 3;
/*
    The masked part made up from the rest. use (optional) limits where from:
    a mask that is above 0 where pixels may be taken. Returns new samples.
*/
export function fill(d, w, h, mask, max, use, seed) {
    const rnd = rand(seed || 7), pyr = [{ d: d, w: w, h: h, m: mask, u: use }];
    while (pyr[pyr.length - 1].w > 40 && pyr[pyr.length - 1].h > 40 && pyr.length < 7) {
        const p = pyr[pyr.length - 1], q = p.d.slice();
        // masked pixels must not colour the smaller picture
        for (let i = 0; i < p.w * p.h; i++) { if (p.m[i] > 0) { q[i * 4 + 3] = 0; } }
        const a = half(q, p.w, p.h, 4, max), m = new Uint8Array(a.w * a.h), u = p.u ? new Uint8Array(a.w * a.h) : null;
        for (let y = 0; y < a.h; y++) { for (let x = 0; x < a.w; x++) { let v = 255, e = 255; for (let j = 0; j < 2; j++) { for (let i = 0; i < 2; i++) { const k = Math.min(p.h - 1, 2 * y + j) * p.w + Math.min(p.w - 1, 2 * x + i); v = Math.min(v, p.m[k] > 0 ? 255 : 0); if (p.u) { e = Math.min(e, p.u[k]); } } } m[y * a.w + x] = v; if (u) { u[y * a.w + x] = e; } } }
        if (!m.some(Boolean)) { break; }
        pyr.push({ d: a.d, w: a.w, h: a.h, m: m, u: u });
    }
    let nn = null, last = null;
    for (let l = pyr.length - 1; l >= 0; l--) {
        const p = pyr[l], W = p.w, H = p.h, cur = new Float32Array(W * H * 3), hole = [], box = [W, H, 0, 0];
        for (let i = 0; i < W * H; i++) { cur[i * 3] = p.d[i * 4]; cur[i * 3 + 1] = p.d[i * 4 + 1]; cur[i * 3 + 2] = p.d[i * 4 + 2]; if (p.m[i] > 0) { const x = i % W, y = i / W | 0; hole.push(i); box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); } }
        if (!hole.length) { continue; }
        // places whose whole patch is known
        const bad = new Uint8Array(W * H), good = [];
        for (let i = 0; i < W * H; i++) { if (p.m[i] > 0 || !p.d[i * 4 + 3]) { const x = i % W, y = i / W | 0; for (let j = Math.max(0, y - R); j <= Math.min(H - 1, y + R); j++) { bad.fill(1, j * W + Math.max(0, x - R), j * W + Math.min(W - 1, x + R) + 1); } } if (p.u && !p.u[i]) { bad[i] = 1; } }
        for (let y = R; y < H - R; y++) { for (let x = R; x < W - R; x++) { if (!bad[y * W + x]) { good.push(y * W + x); } } }
        if (!good.length) { if (l) { continue; } return d.slice(); }
        const x0 = Math.max(0, box[0] - R), y0 = Math.max(0, box[1] - R), x1 = Math.min(W - 1, box[2] + R), y1 = Math.min(H - 1, box[3] + R), bw = x1 - x0 + 1, bh = y1 - y0 + 1, f = new Int32Array(bw * bh), e = new Float32Array(bw * bh);
        const ok = function (x, y) { return x >= R && y >= R && x < W - R && y < H - R && !bad[y * W + x]; };
        if (last) {
            // colours and places from the smaller picture
            hole.forEach(function (i) { const x = i % W, y = i / W | 0, q = (Math.min(last.h - 1, y >> 1) * last.w + Math.min(last.w - 1, x >> 1)) * 3; cur[i * 3] = last.c[q]; cur[i * 3 + 1] = last.c[q + 1]; cur[i * 3 + 2] = last.c[q + 2]; });
        } else {
            const v = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) { v[i] = p.m[i] > 0 ? 0 : 1; }
            membrane(cur, v, W, H);
        }
        const dist = function (ax, ay, bx, by, lim) { let s = 0; for (let j = -R; j <= R; j++) { const Y = ay + j; if (Y < 0 || Y >= H) { continue; } for (let i = -R; i <= R; i++) { const X = ax + i; if (X < 0 || X >= W) { continue; } const a = (Y * W + X) * 3, b = ((by + j) * W + bx + i) * 3, r = cur[a] - cur[b], g = cur[a + 1] - cur[b + 1], q = cur[a + 2] - cur[b + 2]; s += r * r + g * g + q * q; } if (s > lim) { return s; } } return s; };
        for (let y = 0; y < bh; y++) { for (let x = 0; x < bw; x++) { let t = -1; if (nn) { const sx = Math.min(nn.w - 1, Math.max(0, ((x + x0) >> 1) - nn.x)), sy = Math.min(nn.h - 1, Math.max(0, ((y + y0) >> 1) - nn.y)), v = nn.f[sy * nn.w + sx], X = (v % nn.W) * 2 + ((x + x0) & 1), Y = (v / nn.W | 0) * 2 + ((y + y0) & 1); if (ok(X, Y)) { t = Y * W + X; } } f[y * bw + x] = t < 0 ? good[Math.floor(rnd() * good.length)] : t; } }
        const rounds = l === pyr.length - 1 ? 8 : l === 0 ? (hole.length > 60000 ? 1 : 2) : 4;
        for (let t = 0; t < rounds; t++) {
            for (let y = 0; y < bh; y++) { for (let x = 0; x < bw; x++) { const q = f[y * bw + x]; e[y * bw + x] = dist(x + x0, y + y0, q % W, q / W | 0, Infinity); } }
            for (let it = 0; it < (l === 0 ? 2 : 4); it++) {
                const s = it & 1 ? -1 : 1;
                for (let yy = 0; yy < bh; yy++) {
                    const y = s > 0 ? yy : bh - 1 - yy;
                    for (let xx = 0; xx < bw; xx++) {
                        const x = s > 0 ? xx : bw - 1 - xx, i = y * bw + x;
                        let best = f[i], be = e[i];
                        const tryAt = function (X, Y) { if (ok(X, Y)) { const v = dist(x + x0, y + y0, X, Y, be); if (v < be) { be = v; best = Y * W + X; } } };
                        if (be > 0) {
                            if (x - s >= 0 && x - s < bw) { const q = f[i - s]; tryAt(q % W + s, q / W | 0); }
                            if (y - s >= 0 && y - s < bh) { const q = f[i - s * bw]; tryAt(q % W, (q / W | 0) + s); }
                            for (let r = Math.max(W, H); r >= 1; r = r / 2.5) { tryAt(Math.round(best % W + (rnd() * 2 - 1) * r), Math.round((best / W | 0) + (rnd() * 2 - 1) * r)); }
                        }
                        f[i] = best; e[i] = be;
                    }
                }
            }
            // every pixel is voted on by the patches around it
            const sorted = Float32Array.from(e).sort(), sig = Math.max(1, sorted[Math.floor(sorted.length * 0.75)]), next = new Float32Array(hole.length * 3), sharp = l === 0 && t === rounds - 1;
            hole.forEach(function (h0, n) {
                const x = h0 % W - x0, y = (h0 / W | 0) - y0;
                let r = 0, g = 0, b = 0, k = 0;
                const rr = sharp ? 1 : R;
                for (let j = -rr; j <= rr; j++) { const Y = y + j; if (Y < 0 || Y >= bh) { continue; } for (let i = -rr; i <= rr; i++) { const X = x + i; if (X < 0 || X >= bw) { continue; } const q = f[Y * bw + X], c = ((q / W | 0) - j) * W + (q % W) - i; if (c < 0 || c >= W * H) { continue; } const wt = Math.exp(-e[Y * bw + X] / (2 * sig * 0.35)) + 1e-6; r += cur[c * 3] * wt; g += cur[c * 3 + 1] * wt; b += cur[c * 3 + 2] * wt; k += wt; } }
                next[n * 3] = r / k; next[n * 3 + 1] = g / k; next[n * 3 + 2] = b / k;
            });
            hole.forEach(function (i, n) { cur[i * 3] = next[n * 3]; cur[i * 3 + 1] = next[n * 3 + 1]; cur[i * 3 + 2] = next[n * 3 + 2]; });
        }
        last = { c: cur, w: W, h: H };
        nn = { f: f, w: bw, h: bh, x: x0, y: y0, W: W };
        if (l === 0) {
            const made = samples(max, W * H * 4), o = d.slice(), m2 = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) { made[i * 4] = cur[i * 3] + 0.5 | 0; made[i * 4 + 1] = cur[i * 3 + 1] + 0.5 | 0; made[i * 4 + 2] = cur[i * 3 + 2] + 0.5 | 0; made[i * 4 + 3] = max; }
            hole.forEach(function (i) { m2[i] = 255; });
            // the seam disappears by letting the colours meet at the edge
            const z = heal(o, made, m2, W, H, max);
            hole.forEach(function (i) { const a = mask[i] / 255, q = i * 4; for (let c = 0; c < 3; c++) { o[q + c] = d[q + 3] ? d[q + c] + (z[q + c] - d[q + c]) * a + 0.5 | 0 : z[q + c]; } o[q + 3] = Math.max(d[q + 3], a * max + 0.5 | 0); });
            return o;
        }
    }
    return d.slice();
}

// red eyes: dark, neutral pupils where it is red around a place
export function redEye(d, w, h, x, y, pupil, dark, max) {
    const o = d.slice(), r = Math.round(Math.max(w, h) / 2), red = function (i) { return d[i] - Math.max(d[i + 1], d[i + 2]); };
    let top = 0;
    for (let i = 0; i < d.length; i += 4) { const px = (i >> 2) % w, py = (i >> 2) / w | 0; if (Math.hypot(px - x, py - y) < r) { top = Math.max(top, red(i)); } }
    if (top < max * 0.12) { return null; }
    const lim = top * (0.75 - pupil / 200);
    for (let i = 0; i < d.length; i += 4) { const v = red(i), k = Math.max(0, Math.min(1, (v - lim) / (top * 0.18) + 0.5)); if (k > 0) { const g = (d[i + 1] + d[i + 2]) / 2 * (1 - dark / 140); for (let c = 0; c < 3; c++) { o[i + c] = d[i + c] + (g - d[i + c]) * k + 0.5 | 0; } } }
    return o;
}
