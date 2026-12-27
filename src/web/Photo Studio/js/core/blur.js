/*
    Photo Studio - blurring, distances and other work on plain arrays
*/

export function boxes(sigma) {
    // three box blurs that together come close to a Gaussian; sizes may be fractions
    const w = Math.sqrt(12 * sigma * sigma / 3 + 1);
    return (w - 1) / 2;
}
// one line, box of radius r (any fraction), ends repeated
function boxLine(a, o, n, r) {
    const k = Math.floor(r), f = r - k, norm = 1 / (2 * r + 1), last = n - 1;
    let s = 0;
    for (let i = -k; i <= k; i++) { s += a[i < 0 ? 0 : i > last ? last : i]; }
    for (let i = 0; i < n; i++) {
        const l = i - k - 1, h = i + k + 1, al = a[l < 0 ? 0 : l], ah = a[h > last ? last : h];
        o[i] = (s + f * (al + ah)) * norm;
        s += ah - a[i - k < 0 ? 0 : i - k];
    }
}
function kernel(sigma) { const r = Math.max(1, Math.ceil(sigma * 3)), k = new Float32Array(2 * r + 1); let s = 0; for (let i = -r; i <= r; i++) { s += k[i + r] = Math.exp(-i * i / (2 * sigma * sigma)); } for (let i = 0; i < k.length; i++) { k[i] /= s; } return k; }
function gaussLine(a, o, n, k) { const r = (k.length - 1) / 2; for (let i = 0; i < n; i++) { let s = 0; for (let j = -r; j <= r; j++) { const p = i + j; s += a[p < 0 ? 0 : p >= n ? n - 1 : p] * k[j + r]; } o[i] = s; } }
// a function that blurs one line in place, with two spare lines
export function liner(sigma, box) {
    if (box) { return function (a, b, n) { boxLine(a, b, n, sigma); a.set(b.subarray(0, n)); }; }
    if (sigma < 2.2) { const k = kernel(Math.max(0.05, sigma)); return function (a, b, n) { gaussLine(a, b, n, k); a.set(b.subarray(0, n)); }; }
    const r = boxes(sigma);
    return function (a, b, n) { boxLine(a, b, n, r); boxLine(b, a, n, r); boxLine(a, b, n, r); a.set(b.subarray(0, n)); };
}
// one channel -> Float32Array
export function blur1(d, w, h, sigma, box) {
    const o = new Float32Array(d), f = liner(sigma, box), m = Math.max(w, h), a = new Float32Array(m), b = new Float32Array(m);
    if (sigma <= 0) { return o; }
    for (let y = 0; y < h; y++) { a.set(o.subarray(y * w, y * w + w)); f(a, b, w); o.set(a.subarray(0, w), y * w); }
    for (let x = 0; x < w; x++) { for (let y = 0, i = x; y < h; y++, i += w) { a[y] = o[i]; } f(a, b, h); for (let y = 0, i = x; y < h; y++, i += w) { o[i] = a[y]; } }
    return o;
}
// RGBA -> RGBA of the same kind; colours are weighted with their alpha
export function blur4(d, w, h, max, sx, sy, box) {
    const t = new Uint16Array(w * h * 4), m = Math.max(w, h), l = [0, 1, 2, 3].map(function () { return new Float32Array(m); }), b = new Float32Array(m), k = 65535 / max, o = new d.constructor(d.length);
    const fx = sx > 0 ? liner(sx, box) : null, fy = sy > 0 ? liner(sy, box) : null;
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * w * 4; x < w; x++, i += 4) { const a = d[i + 3] / max; l[0][x] = d[i] * a * k; l[1][x] = d[i + 1] * a * k; l[2][x] = d[i + 2] * a * k; l[3][x] = d[i + 3] * k; }
        if (fx) { l.forEach(function (q) { fx(q, b, w); }); }
        for (let x = 0, i = y * w * 4; x < w; x++, i += 4) { t[i] = l[0][x] + 0.5; t[i + 1] = l[1][x] + 0.5; t[i + 2] = l[2][x] + 0.5; t[i + 3] = l[3][x] + 0.5; }
    }
    for (let x = 0; x < w; x++) {
        for (let y = 0, i = x * 4; y < h; y++, i += w * 4) { l[0][y] = t[i]; l[1][y] = t[i + 1]; l[2][y] = t[i + 2]; l[3][y] = t[i + 3]; }
        if (fy) { l.forEach(function (q) { fy(q, b, h); }); }
        for (let y = 0, i = x * 4; y < h; y++, i += w * 4) {
            const a = l[3][y];
            if (a < 0.5) { continue; }
            const q = max / a;
            o[i] = Math.min(max, l[0][y] * q + 0.5); o[i + 1] = Math.min(max, l[1][y] * q + 0.5); o[i + 2] = Math.min(max, l[2][y] * q + 0.5); o[i + 3] = Math.min(max, a / k + 0.5);
        }
    }
    return o;
}

// squared distance of every pixel to the nearest one where inside(i) is true
export function distance(inside, w, h) {
    const INF = 1e12, f = new Float32Array(w * h), m = Math.max(w, h), v = new Int32Array(m), z = new Float64Array(m + 1), g = new Float64Array(m), o = new Float64Array(m);
    for (let i = 0; i < f.length; i++) { f[i] = inside(i) ? 0 : INF; }
    const pass = function (n) {
        let k = 0;
        v[0] = 0; z[0] = -INF; z[1] = INF;
        for (let q = 1; q < n; q++) {
            let s = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
            while (s <= z[k]) { k--; s = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
            k++;
            v[k] = q; z[k] = s; z[k + 1] = INF;
        }
        k = 0;
        for (let q = 0; q < n; q++) { while (z[k + 1] < q) { k++; } o[q] = (q - v[k]) * (q - v[k]) + g[v[k]]; }
    };
    for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) { g[y] = f[y * w + x]; } pass(h); for (let y = 0; y < h; y++) { f[y * w + x] = o[y]; } }
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { g[x] = f[y * w + x]; } pass(w); for (let x = 0; x < w; x++) { f[y * w + x] = o[x]; } }
    return f;
}
// signed distance to the edge of a 0..255 mask: positive outside; soft edges give fractions
export function signed(d, w, h) {
    const a = distance(function (i) { return d[i] >= 128; }, w, h), b = distance(function (i) { return d[i] < 128; }, w, h), o = new Float32Array(w * h);
    for (let i = 0; i < o.length; i++) { o[i] = d[i] >= 128 ? 0.5 - Math.sqrt(b[i]) : Math.sqrt(a[i]) - 0.5; if (o[i] > -1.01 && o[i] < 1.01 && d[i] > 0 && d[i] < 255) { o[i] = 0.5 - d[i] / 255; } }
    return o;
}
