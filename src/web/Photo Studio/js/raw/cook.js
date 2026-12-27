/*
    Photo Studio - from the values of the sensor to a picture

    band() works on a few lines, so several workers can share a picture. The
    result is linear, in the colours of the camera, 65535 = the sensor is full.
    calibrate() compares the raw picture with the preview the camera stored and
    finds what the file does not say: white balance, colour matrix, brightness.
*/

const clamp = function (v, a, b) { return v < a ? a : v > b ? b : v; };

// the level at which the sensor is full, when the file does not tell
export function whiteOf(d, bits) {
    const full = (1 << bits) - 1, hist = new Uint32Array(65536);
    let max = 0, n = 0;
    for (let i = 0; i < d.length; i += 3) { const v = d[i]; hist[v]++; n++; if (v > max) { max = v; } }
    // hot places are above the light that was cut off
    let k = 0, top = max;
    while (top > 0 && (k += hist[top]) < n * 2e-6) { top--; }
    return top > full * 0.72 ? Math.min(top, full) * 0.995 : full * 0.93;
}

/* ---------- filling in the missing colours ---------- */

/* j: { w, h (lines given), top (first line of the sensor in d), from, to (lines wanted),
        x0, x1 (columns wanted), cfa {n, c}, black[4], white, mul[3], d, gains, active }
   returns Uint16 RGB of the wanted part */
export function band(j) {
    const w = j.w, h = j.h, d = j.d, n = j.cfa.n, c = j.cfa.c, v = new Float32Array(w * h), W = j.x1 - j.x0, H = j.to - j.from, out = new Uint16Array(W * H * 3), scale = j.black.map(function (b) { return 1 / Math.max(1, j.white - b); });
    for (let y = 0; y < h; y++) {
        const Y = y + j.top, row = (Y % n) * n, o = y * w;
        for (let x = 0; x < w; x++) { const k = (Y & 1) << 1 | x & 1, q = (d[o + x] - j.black[k]) * scale[k]; v[o + x] = (q > 0 ? q : 0) * j.mul[c[row + x % n]]; }
        (j.gains || []).forEach(function (m) { gain(m, v, o, Y - j.active.y, j.active, w); });
    }
    dead(v, w, h, n);
    const rgb = n === 2 ? bayer(v, w, h, j.top, c) : trans(v, w, h, j.top, c, n), back = [65535 / j.mul[0], 65535 / j.mul[1], 65535 / j.mul[2]];
    for (let y = 0, o = 0; y < H; y++) {
        let i = (y + j.from - j.top) * w + j.x0;
        for (let x = 0; x < W; x++, i++) { for (let k = 0; k < 3; k++, o++) { const q = rgb[k][i] * back[k]; out[o] = q > 65535 ? 65535 : q > 0 ? q + 0.5 : 0; } }
    }
    return out;
}
function at(p, o, s, n) { let i = s > 0 ? (p - o) / s : 0; if (!(i > 0)) { return [0, 0, 0]; } if (i >= n - 1) { return [n - 1, n - 1, 0]; } const l = Math.floor(i); return [l, l + 1, i - l]; }
function gain(m, v, o, y, a, w) {
    if (y < m.top || y >= m.bottom || (y - m.top) % m.rp) { return; }
    const [v0, v1, fv] = at((y + 0.5) / a.h, m.ov, m.sv, m.nv);
    for (let x = m.left; x < m.right && x < a.w; x += m.cp) { const [h0, h1, fh] = at((x + 0.5) / a.w, m.oh, m.sh, m.nh), t = m.g[v0 * m.nh + h0] * (1 - fh) + m.g[v0 * m.nh + h1] * fh, b = m.g[v1 * m.nh + h0] * (1 - fh) + m.g[v1 * m.nh + h1] * fh; if (x + a.x < w) { v[o + a.x + x] *= t * (1 - fv) + b * fv; } }
}
// single places far brighter than all of their own colour around them
function dead(v, w, h, n) {
    for (let y = n; y < h - n; y++) { for (let x = n, i = y * w + n; x < w - n; x++, i++) { const q = v[i]; if (q < 0.03) { continue; } const a = Math.max(v[i - n], v[i + n], v[i - n * w], v[i + n * w]); if (q > a * 2 + 0.03) { const b = Math.max(v[i - n * w - n], v[i - n * w + n], v[i + n * w - n], v[i + n * w + n]); if (q > b * 2 + 0.03) { v[i] = a; } } } }
}
/* Bayer: the difference between green and the other colour changes slowly, so it
   is estimated along lines and columns, and the direction in which it is calmer
   counts more. */
function bayer(v, w, h, top, c) {
    const G = new Float32Array(w * h), R = new Float32Array(w * h), B = new Float32Array(w * h), dh = new Float32Array(w * h), dv = new Float32Array(w * h), gh = new Float32Array(w * h), gv = new Float32Array(w * h), abs = Math.abs;
    const col = function (x, y) { return c[((y + top) & 1) << 1 | x & 1]; };
    for (let y = 0; y < h; y++) {
        const o = y * w, u1 = y > 0 ? -w : w, d1 = y < h - 1 ? w : -w, u2 = y > 1 ? -2 * w : y + 2 < h ? 2 * w : 0, d2 = y < h - 2 ? 2 * w : y > 1 ? -2 * w : 0;
        for (let x = 0; x < w; x++) {
            const i = o + x, l1 = x > 0 ? -1 : 1, r1 = x < w - 1 ? 1 : -1, l2 = x > 1 ? -2 : 2, r2 = x < w - 2 ? 2 : -2, s = col(x, y) === 1 ? 1 : -1, q = v[i];
            dh[i] = s * (q - ((v[i + l1] + v[i + r1]) * 0.5 + (2 * q - v[i + l2] - v[i + r2]) * 0.25));
            dv[i] = s * (q - ((v[i + u1] + v[i + d1]) * 0.5 + (2 * q - v[i + u2] - v[i + d2]) * 0.25));
        }
    }
    for (let y = 1; y < h - 1; y++) { for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) { gh[i] = abs(dh[i - 1] - dh[i + 1]) + abs(v[i - 1] - v[i + 1]) * 0.25; gv[i] = abs(dv[i - w] - dv[i + w]) + abs(v[i - w] - v[i + w]) * 0.25; } }
    // green everywhere
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * w; x < w; x++, i++) {
            const k = col(x, y), q = v[i];
            if (k === 1) { G[i] = q; continue; }
            if (x < 4 || y < 4 || x > w - 5 || y > h - 5) { G[i] = Math.max(0, q + (dh[i] + dv[i]) * 0.5); (k ? B : R)[i] = q; continue; }
            let L = 1e-4, Q = 1e-4, U = 1e-4, D = 1e-4;
            for (let a = -2; a <= 2; a++) { const e = i + a * w; L += gh[e] + gh[e - 1] + gh[e - 2] + gh[e - 3]; Q += gh[e] + gh[e + 1] + gh[e + 2] + gh[e + 3]; }
            for (let a = -2; a <= 2; a++) { const e = i + a; U += gv[e] + gv[e - w] + gv[e - 2 * w] + gv[e - 3 * w]; D += gv[e] + gv[e + w] + gv[e + 2 * w] + gv[e + 3 * w]; }
            L = 1 / (L * L); Q = 1 / (Q * Q); U = 1 / (U * U); D = 1 / (D * D);
            const f = (L * (0.45 * dh[i] + 0.25 * dh[i - 1] + 0.2 * dh[i - 2] + 0.1 * dh[i - 3]) + Q * (0.45 * dh[i] + 0.25 * dh[i + 1] + 0.2 * dh[i + 2] + 0.1 * dh[i + 3]) + U * (0.45 * dv[i] + 0.25 * dv[i - w] + 0.2 * dv[i - 2 * w] + 0.1 * dv[i - 3 * w]) + D * (0.45 * dv[i] + 0.25 * dv[i + w] + 0.2 * dv[i + 2 * w] + 0.1 * dv[i + 3 * w])) / (L + Q + U + D);
            const g = q + f;
            G[i] = g > 0 ? g : 0;
            (k ? B : R)[i] = q;
        }
    }
    // red and blue: first in the places of each other, then in the green ones
    const X = function (x) { return x < 0 ? 1 : x >= w ? w - 2 : x; }, Y = function (y) { return y < 0 ? 1 : y >= h ? h - 2 : y; };
    for (let y = 0; y < h; y++) {
        const a = Y(y - 1) * w, b = Y(y + 1) * w;
        for (let x = 0, i = y * w; x < w; x++, i++) {
            const k = col(x, y);
            if (k === 1) { continue; }
            const P = k ? R : B, l = X(x - 1), r = X(x + 1), e = P[a + l] - G[a + l], f = P[b + r] - G[b + r], g = P[a + r] - G[a + r], m = P[b + l] - G[b + l], p = 1 / (1e-4 + abs(e - f) + abs(G[a + l] - G[b + r])), q = 1 / (1e-4 + abs(g - m) + abs(G[a + r] - G[b + l])), z = G[i] + ((e + f) * p + (g + m) * q) / (2 * (p + q));
            P[i] = z > 0 ? z : 0;
        }
    }
    for (let y = 0; y < h; y++) {
        const a = Y(y - 1) * w, b = Y(y + 1) * w, o = y * w;
        for (let x = 0; x < w; x++) {
            if (col(x, y) !== 1) { continue; }
            const i = o + x, l = o + X(x - 1), r = o + X(x + 1), u = a + x, t = b + x, p = 1 / (1e-4 + abs(G[l] - G[r])), q = 1 / (1e-4 + abs(G[u] - G[t]));
            for (let k = 0; k < 2; k++) { const P = k ? B : R, z = G[i] + ((P[l] - G[l] + P[r] - G[r]) * p + (P[u] - G[u] + P[t] - G[t]) * q) / (2 * (p + q)); P[i] = z > 0 ? z : 0; }
        }
    }
    return [R, G, B];
}
/* Patterns of 6 x 6: green from the greens around, lines and columns weighed by
   how calm they are, then the others from the difference to green. */
function trans(v, w, h, top, c, n) {
    const G = new Float32Array(w * h), out = [new Float32Array(w * h), G, new Float32Array(w * h)], col = function (x, y) { return c[((y + top) % n + n) % n * n + x % n]; }, abs = Math.abs;
    const near = [];
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const l = [];
            for (let k = 0; k < 3; k++) { l.push([]); for (let a = -2; a <= 2; a++) { for (let b = -2; b <= 2; b++) { if ((a || b) && c[(y + a + n) % n * n + (x + b + n) % n] === k) { l[k].push([a, b, 1 / (a * a + b * b)]); } } } }
            near.push(l);
        }
    }
    const cl = function (q, m) { return q < 0 ? -q : q >= m ? 2 * m - 2 - q : q; };
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * w; x < w; x++, i++) {
            const k = col(x, y);
            if (k === 1) { G[i] = v[i]; continue; }
            const l = near[((y + top) % n) * n + x % n][1];
            let hs = 0, hw = 0, vs = 0, vw = 0, lo = 9, hi = 0, hv = 1e-3, vv = 1e-3;
            for (let q = 0; q < l.length; q++) { const e = l[q], g = v[cl(y + e[0], h) * w + cl(x + e[1], w)], s = e[2]; if (abs(e[0]) <= 1 && abs(e[1]) <= 1) { if (g < lo) { lo = g; } if (g > hi) { hi = g; } } if (abs(e[1]) >= abs(e[0])) { hs += g * s; hw += s; } if (abs(e[0]) >= abs(e[1])) { vs += g * s; vw += s; } }
            const hm = hw ? hs / hw : 0, vm = vw ? vs / vw : hm;
            for (let q = 0; q < l.length; q++) { const e = l[q], g = v[cl(y + e[0], h) * w + cl(x + e[1], w)]; if (abs(e[1]) >= abs(e[0])) { hv += abs(g - hm) * e[2]; } if (abs(e[0]) >= abs(e[1])) { vv += abs(g - vm) * e[2]; } }
            const p = hw ? 1 / (hv * hv) : 0, t = vw ? 1 / (vv * vv) : 0, g = (hm * p + vm * t) / (p + t);
            G[i] = hi >= lo ? clamp(g, lo * 0.9, hi * 1.1) : g;
        }
    }
    for (let k = 0; k < 3; k += 2) {
        const P = out[k];
        for (let y = 0; y < h; y++) {
            for (let x = 0, i = y * w; x < w; x++, i++) {
                if (col(x, y) === k) { P[i] = v[i]; continue; }
                const l = near[((y + top) % n) * n + x % n][k];
                let s = 0, t = 0;
                for (let q = 0; q < l.length; q++) { const e = l[q], z = cl(y + e[0], h) * w + cl(x + e[1], w), p = e[2] / (0.004 + abs(G[z] - G[i])); s += (v[z] - G[z]) * p; t += p; }
                const z = G[i] + (t ? s / t : 0);
                P[i] = z > 0 ? z : 0;
            }
        }
    }
    return out;
}

/* ---------- small pictures for comparing ---------- */

// four small pictures, one for each place of the 2 x 2 square (three for linear data)
export function places(r, data, W, H) {
    const c = r.crop, n = r.rgb ? 3 : 4, o = [], k = new Uint32Array(W * H), sx = c.w / W, sy = c.h / H;
    for (let i = 0; i < n; i++) { o.push(new Float32Array(W * H)); }
    if (r.rgb) { for (let y = 0; y < c.h; y += 4) { for (let x = 0; x < c.w; x += 4) { const q = Math.min(H - 1, Math.floor(y / sy)) * W + Math.min(W - 1, Math.floor(x / sx)), i = ((y + c.y) * r.w + x + c.x) * 3; for (let p = 0; p < 3; p++) { o[p][q] += data[i + p]; } k[q]++; } } } else {
        for (let y = 0; y + 1 < c.h; y += 4) { const Y = y + c.y & ~1; for (let x = 0; x + 1 < c.w; x += 4) { const q = Math.min(H - 1, Math.floor(y / sy)) * W + Math.min(W - 1, Math.floor(x / sx)), i = Y * r.w + (x + c.x & ~1); o[0][q] += data[i]; o[1][q] += data[i + 1]; o[2][q] += data[i + r.w]; o[3][q] += data[i + r.w + 1]; k[q]++; } }
    }
    return o.map(function (p, i) { return p.map(function (v, q) { return Math.max(0, (v / (k[q] || 1) - r.black[i]) / Math.max(1, r.white - r.black[i])); }); });
}
export const lin = function (v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
export const enc = function (v) { return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; };
const luma = function (a, i) { return 0.2126 * a[0][i] + 0.7152 * a[1][i] + 0.0722 * a[2][i]; };
const med = function (l) { l = Float64Array.from(l).sort(); return l.length ? l[l.length >> 1] : 0; };

// how well a reading of the file looks like the preview, 0..1
export function likeness(p, pv) {
    const n = pv[0].length;
    let sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
    for (let i = 0; i < n; i++) { let a = 0; for (let k = 0; k < p.length; k++) { a += p[k][i]; } a = Math.sqrt(a); const b = Math.sqrt(luma(pv, i)); sx += a; sy += b; xx += a * a; yy += b * b; xy += a * b; }
    const q = Math.sqrt((xx - sx * sx / n) * (yy - sy * sy / n));
    return q > 1e-9 ? (xy - sx * sy / n) / q : 0;
}
// a usual matrix from the colours of a camera (white already balanced) to sRGB
const USUAL = [[1.78, -0.65, -0.13], [-0.21, 1.53, -0.32], [-0.02, -0.52, 1.54]];
// about what daylight looks like to the sensors of a maker, when the file does not say; only the numbers shown for the temperature depend on it
export function usualDay(make) { const m = String(make).toLowerCase(); return [["sony", 0.385, 0.61], ["fuji", 0.47, 0.6], ["canon", 0.48, 0.66], ["nikon", 0.47, 0.7], ["olympus", 0.5, 0.6], ["pentax", 0.47, 0.66], ["panasonic", 0.47, 0.63]].filter(function (q) { return m.includes(q[0]); }).map(function (q) { return [q[1], 1, q[2]]; })[0] || [0.45, 1, 0.64]; }
export { USUAL };
const PATTERNS = [[0, 1, 1, 2], [1, 0, 2, 1], [1, 2, 0, 1], [2, 1, 1, 0]];
const spread = function (p, c) { if (p.length === 3) { return p; } const o = [0, 1, 2].map(function () { return new Float32Array(p[0].length); }), k = [0, 0, 0]; c.forEach(function (q) { k[q]++; }); c.forEach(function (q, i) { const s = p[i], t = o[q]; for (let e = 0; e < t.length; e++) { t[e] += s[e] / k[q]; } }); return o; };

/* p: from places(), pv: three planes of the preview (linear light), known: { cfa, neutral, matrix }
   returns { cfa, neutral, matrix (camera, balanced, to sRGB; rows add up to 1), ev, err } */
export function calibrate(p, pv, known) {
    const list = known.cfa || p.length === 3 ? [known.cfa] : PATTERNS;
    let best = null;
    list.forEach(function (c) { const r = one(spread(p, c), pv, known); r.cfa = c; if (!best || r.err < best.err) { best = r; } });
    return best;
}
function one(c, pv, known) {
    const n = pv[0].length, ok = new Uint8Array(n);
    let count = 0;
    for (let i = 0; i < n; i++) { const m = Math.max(pv[0][i], pv[1][i], pv[2][i]), q = Math.max(c[0][i], c[1][i], c[2][i]); if (m < 0.9 && m > 0.004 && q < 0.95 && q > 0.0005) { ok[i] = 1; count++; } }
    let N = known.neutral;
    if (!N) {
        const r = [], b = [];
        for (let w = 0.06; w < 0.4 && r.length < Math.max(30, n / 100); w *= 1.6) { r.length = b.length = 0; for (let i = 0; i < n; i++) { if (!ok[i]) { continue; } const R = enc(pv[0][i]), G = enc(pv[1][i]), B = enc(pv[2][i]), m = Math.max(R, G, B); if (m > 0.15 && m - Math.min(R, G, B) < m * w) { r.push(c[0][i] / Math.max(1e-6, c[1][i])); b.push(c[2][i] / Math.max(1e-6, c[1][i])); } } }
        N = r.length > 8 ? [med(r), 1, med(b)] : grayWorld(c);
    }
    const mul = N.map(function (q) { return 1 / clamp(q, 0.05, 20); }), x = c.map(function (q, k) { return q.map(function (v) { return v * mul[k]; }); });
    let M = known.matrix || USUAL, err = 9;
    if (count > n / 20) {
        for (let turn = 0; turn < (known.matrix ? 1 : 4); turn++) {
            // the tone curve of the camera: which light became which brightness
            const a = [], b = [];
            for (let i = 0; i < n; i++) { if (ok[i]) { const q = [0, 1, 2].map(function (k) { return M[k][0] * x[0][i] + M[k][1] * x[1][i] + M[k][2] * x[2][i]; }); a.push(Math.max(1e-6, 0.2126 * q[0] + 0.7152 * q[1] + 0.0722 * q[2])); b.push(luma(pv, i)); } }
            const A = Float64Array.from(a).sort(), B = Float64Array.from(b).sort(), K = 64, ta = [0], tb = [0];
            for (let i = 1; i < K; i++) { const q = Math.floor(i / K * (A.length - 1)); if (B[q] > tb[tb.length - 1] + 1e-6 && A[q] > ta[ta.length - 1]) { ta.push(A[q]); tb.push(B[q]); } }
            const back = function (v) { let i = 1; while (i < tb.length - 1 && tb[i] < v) { i++; } const s = (ta[i] - ta[i - 1]) / Math.max(1e-9, tb[i] - tb[i - 1]); return Math.max(0, ta[i - 1] + (v - tb[i - 1]) * s); };
            if (ta.length < 6) { break; }
            // rows of the matrix by least squares; they add up to 1, so grey stays grey
            const next = [], E = [0, 0, 0];
            for (let k = 0; k < 3; k++) {
                const u = k === 0 ? 1 : 0, w = k === 2 ? 1 : 2;
                let aa = 0, ab = 0, bb = 0, az = 0, bz = 0, cnt = 0;
                const Z = [];
                for (let i = 0; i < n; i++) { if (!ok[i]) { continue; } const z = back(pv[k][i]), g = x[k][i], s = 1 / (0.02 + x[1][i]), p = (x[u][i] - g) * s, q = (x[w][i] - g) * s, t = (z - g) * s; if (pv[k][i] > 0.8 || pv[k][i] < 0.002) { continue; } Z.push([p, q, t]); aa += p * p; ab += p * q; bb += q * q; az += p * t; bz += q * t; cnt++; }
                const l = Math.max(1, cnt) * 0.05, U = USUAL[k];
                aa += l; bb += l; az += l * U[u]; bz += l * U[w];
                const det = aa * bb - ab * ab, pu = clamp((az * bb - bz * ab) / det, -1.4, 0.6), pw = clamp((bz * aa - az * ab) / det, -1.4, 0.6), r = [0, 0, 0];
                r[u] = pu; r[w] = pw; r[k] = 1 - pu - pw;
                next.push(r);
                let e = 0;
                const R = known.matrix ? [known.matrix[k][u], known.matrix[k][w]] : [pu, pw];
                Z.forEach(function (q) { e += Math.min(1, Math.abs(q[0] * R[0] + q[1] * R[1] - q[2])); });
                E[k] = e / Math.max(1, cnt);
            }
            if (!known.matrix) { M = next; }
            err = E[0] + E[1] + E[2];
        }
    }
    return { neutral: N, matrix: M, ev: 0, err: err, count: count };
}
export function grayWorld(c) { const s = [0, 0, 0]; let k = 0; for (let i = 0; i < c[0].length; i++) { const m = Math.max(c[0][i], c[1][i], c[2][i]); if (m > 0.9 || m < 0.002) { continue; } for (let q = 0; q < 3; q++) { s[q] += c[q][i]; } k++; } return k && s[0] > 0 && s[1] > 0 && s[2] > 0 ? [s[0] / s[1], 1, s[2] / s[1]] : [0.5, 1, 0.65]; }

/* ---------- colour of the light ---------- */

export const mul3 = function (a, b) { return a.map(function (r) { return [0, 1, 2].map(function (j) { return r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]; }); }); };
export const apply3 = function (m, v) { return m.map(function (r) { return r[0] * v[0] + r[1] * v[1] + r[2] * v[2]; }); };
export function inv3(m) {
    const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2], q = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if (!(Math.abs(q) > 1e-9)) { return null; }
    return [[(e * i - f * h) / q, (c * h - b * i) / q, (b * f - c * e) / q], [(f * g - d * i) / q, (a * i - c * g) / q, (c * d - a * f) / q], [(d * h - e * g) / q, (b * g - a * h) / q, (a * e - b * d) / q]];
}
const TOXYZ = [[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.072175], [0.0193339, 0.119192, 0.9503041]], FROMXYZ = inv3(TOXYZ);

// the matrix of a DNG (XYZ to camera) as the pair used here: balanced camera to sRGB, and what daylight looks like
export function fromXYZ(cm) {
    const m = mul3([cm.slice(0, 3), cm.slice(3, 6), cm.slice(6, 9)], TOXYZ), day = m.map(function (r) { return r[0] + r[1] + r[2]; });
    if (day.some(function (q) { return !(q > 1e-6); })) { return null; }
    const i = inv3(m.map(function (r, k) { return r.map(function (q) { return q / day[k]; }); }));
    if (!i || i.some(function (r) { return r.some(function (q) { return !(Math.abs(q) < 100); }); })) { return null; }
    return { matrix: i, day: day };
}
// where a black body of t kelvin lies in the uv diagram, and the direction across the line
const uv = function (t) { return [(0.860117757 + 1.54118254e-4 * t + 1.28641212e-7 * t * t) / (1 + 8.42420235e-4 * t + 7.08145163e-7 * t * t), (0.317398726 + 4.22806245e-5 * t + 4.20481691e-8 * t * t) / (1 - 2.89741816e-5 * t + 1.61456053e-7 * t * t)]; };
const across = function (t) { const a = uv(t * 0.99), b = uv(t * 1.01), x = b[0] - a[0], y = b[1] - a[1], l = Math.hypot(x, y) || 1; return [y / l, -x / l]; };
// white of the light in linear sRGB
export function lightOf(t, tint) { const p = uv(t), n = across(t), u = p[0] + n[0] * tint / 3000, v = p[1] + n[1] * tint / 3000, d = 2 * u - 8 * v + 4, x = 3 * u / d, y = 2 * v / d; return apply3(FROMXYZ, [x / y, 1, (1 - x - y) / y]); }
export function kelvinOf(rgb) {
    const X = apply3(TOXYZ, rgb), s = X[0] + 15 * X[1] + 3 * X[2];
    if (!(s > 0)) { return { t: 5500, tint: 0 }; }
    const u = 4 * X[0] / s, v = 6 * X[1] / s;
    // the foot of the point on the line, by halving in 1/t
    let a = 1e6 / 50000, b = 1e6 / 2000;
    const side = function (m) { const t = 1e6 / m, p = uv(t), n = across(t); return (u - p[0]) * -n[1] + (v - p[1]) * n[0]; }, s0 = side(a) > 0;
    for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (side(m) > 0 === s0) { a = m; } else { b = m; } }
    const t = 1e6 / ((a + b) / 2), p = uv(t), n = across(t);
    return { t: t, tint: clamp(((u - p[0]) * n[0] + (v - p[1]) * n[1]) * 3000, -150, 150) };
}
/* cam: { matrix, day }. The white of a light in the values of the camera, and back. */
export function neutralOf(cam, t, tint) { const i = inv3(cam.matrix), l = apply3(i, lightOf(t, tint)); return l.map(function (q, k) { return Math.max(1e-3, q) * cam.day[k]; }); }
export function lightFrom(cam, neutral) { return kelvinOf(apply3(cam.matrix, neutral.map(function (q, k) { return q / cam.day[k]; }))); }
