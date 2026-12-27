/*
    Photo Studio - small formats written by hand: GIF, BMP, and a palette
    for pictures of few colours

    quantize(d, w, h, n, { dither, alpha, matte }) -> { pal: [[r, g, b, a]], d: indexes }
*/

// median cut over a histogram of 15 bit colours, then two rounds of nearest means
export function quantize(d, w, h, n, o) {
    o = o || {};
    const N = w * h, hist = new Float64Array(32768 * 4), used = [], clearAt = o.alpha ? 1 : 0, cols = Math.max(2, n) - clearAt, m = o.matte || [255, 255, 255], px = new Uint8ClampedArray(N * 3), out = new Uint8Array(N), see = new Uint8Array(N);
    for (let i = 0, p = 0; i < N; i++, p += 4) {
        const a = d[p + 3] / 255;
        if (o.alpha && d[p + 3] < 128) { see[i] = 0; continue; }
        see[i] = 1;
        for (let c = 0; c < 3; c++) { px[i * 3 + c] = d[p + c] * a + m[c] * (1 - a); }
        const k = px[i * 3] >> 3 << 10 | px[i * 3 + 1] >> 3 << 5 | px[i * 3 + 2] >> 3, q = k * 4;
        if (!hist[q]) { used.push(k); }
        hist[q]++; hist[q + 1] += px[i * 3]; hist[q + 2] += px[i * 3 + 1]; hist[q + 3] += px[i * 3 + 2];
    }
    const pts = used.map(function (k) { const q = k * 4, c = hist[q]; return [hist[q + 1] / c, hist[q + 2] / c, hist[q + 3] / c, c]; });
    const boxOf = function (l) { const lo = [256, 256, 256], hi = [-1, -1, -1]; let s = 0; l.forEach(function (p) { for (let c = 0; c < 3; c++) { if (p[c] < lo[c]) { lo[c] = p[c]; } if (p[c] > hi[c]) { hi[c] = p[c]; } } s += p[3]; }); const r = [(hi[0] - lo[0]) * 0.8, hi[1] - lo[1], (hi[2] - lo[2]) * 0.6], a = r[0] >= r[1] && r[0] >= r[2] ? 0 : r[1] >= r[2] ? 1 : 2; return { l: l, a: a, v: l.length > 1 ? r[a] * Math.sqrt(s) : -1, s: s }; };
    let boxes = pts.length ? [boxOf(pts)] : [];
    while (boxes.length < cols) {
        let k = -1, v = 0;
        boxes.forEach(function (b, i) { if (b.v > v) { v = b.v; k = i; } });
        if (k < 0) { break; }
        const b = boxes[k];
        b.l.sort(function (x, y) { return x[b.a] - y[b.a]; });
        let s = 0, i = 0;
        while (i < b.l.length - 1 && s + b.l[i][3] <= b.s / 2) { s += b.l[i][3]; i++; }
        i = Math.max(1, i);
        boxes.splice(k, 1, boxOf(b.l.slice(0, i)), boxOf(b.l.slice(i)));
    }
    let pal = boxes.map(function (b) { const c = [0, 0, 0]; b.l.forEach(function (p) { for (let q = 0; q < 3; q++) { c[q] += p[q] * p[3]; } }); return c.map(function (x) { return x / b.s; }); });
    const near = function (r, g, b) { let k = 0, v = Infinity; for (let i = 0; i < pal.length; i++) { const c = pal[i], x = r - c[0], y = g - c[1], z = b - c[2], e = x * x * 2 + y * y * 4 + z * z * 1.5; if (e < v) { v = e; k = i; } } return k; };
    for (let t = 0; t < 2 && pts.length < 40000; t++) { const s = pal.map(function () { return [0, 0, 0, 0]; }); pts.forEach(function (p) { const q = s[near(p[0], p[1], p[2])]; q[0] += p[0] * p[3]; q[1] += p[1] * p[3]; q[2] += p[2] * p[3]; q[3] += p[3]; }); pal = pal.map(function (c, i) { return s[i][3] ? [s[i][0] / s[i][3], s[i][1] / s[i][3], s[i][2] / s[i][3]] : c; }); }
    pal = pal.map(function (c) { return c.map(Math.round); });
    const memo = new Int16Array(32768).fill(-1), look = function (r, g, b) { const k = r >> 3 << 10 | g >> 3 << 5 | b >> 3; if (memo[k] < 0 || pal.length <= 16) { const v = near(r, g, b); if (pal.length <= 16) { return v; } memo[k] = v; } return memo[k]; };
    const exact = used.length <= pal.length, amount = exact ? 0 : (o.dither === undefined ? 1 : o.dither);
    let e0 = new Float32Array((w + 2) * 3), e1 = new Float32Array((w + 2) * 3);
    for (let y = 0; y < h; y++) {
        const dir = y & 1 ? -1 : 1;
        for (let k = 0; k < w; k++) {
            const x = dir > 0 ? k : w - 1 - k, i = y * w + x, q = (x + 1) * 3;
            if (!see[i]) { out[i] = pal.length; continue; }
            const v = [0, 1, 2].map(function (c) { return Math.max(0, Math.min(255, px[i * 3 + c] + e0[q + c] * amount)); }), j = look(v[0] | 0, v[1] | 0, v[2] | 0);
            out[i] = j;
            if (amount) { for (let c = 0; c < 3; c++) { const e = v[c] - pal[j][c]; e0[q + dir * 3 + c] += e * 7 / 16; e1[q - dir * 3 + c] += e * 3 / 16; e1[q + c] += e * 5 / 16; e1[q + dir * 3 + c] += e / 16; } }
        }
        const s = e0; e0 = e1; e1 = s; e1.fill(0);
    }
    if (!pal.length) { pal = [[0, 0, 0]]; }
    pal = pal.map(function (c) { return [c[0], c[1], c[2], 255]; });
    if (clearAt) { pal.push([m[0], m[1], m[2], 0]); }
    return { pal: pal, d: out };
}

// p: { w, h, pal, d }; an entry of the palette with alpha 0 is transparent
export function writeGIF(p, o) {
    o = o || {};
    let bits = 1;
    while (1 << bits < p.pal.length) { bits++; }
    const out = [], b16 = function (v) { out.push(v & 255, v >> 8 & 255); }, str = function (s) { for (let i = 0; i < s.length; i++) { out.push(s.charCodeAt(i)); } }, clearIx = p.pal.findIndex(function (c) { return c[3] === 0; });
    str("GIF89a"); b16(p.w); b16(p.h); out.push(0x80 | 7 << 4 | bits - 1, 0, 0);
    for (let i = 0; i < 1 << bits; i++) { const c = p.pal[i] || [0, 0, 0]; out.push(c[0], c[1], c[2]); }
    if (clearIx >= 0) { out.push(0x21, 0xf9, 4, 1, 0, 0, clearIx, 0); }
    out.push(0x2c); b16(0); b16(0); b16(p.w); b16(p.h); out.push(o.inter ? 0x40 : 0);
    const min = Math.max(2, bits), body = [];
    let cur = 0, n = 0, size = min + 1, next = (1 << min) + 2, table = new Map();
    const clear = 1 << min, put = function (c) { cur |= c << n; n += size; while (n >= 8) { body.push(cur & 255); cur >>>= 8; n -= 8; } };
    put(clear);
    const rows = [];
    if (o.inter) { [[0, 8], [4, 8], [2, 4], [1, 2]].forEach(function (q) { for (let y = q[0]; y < p.h; y += q[1]) { rows.push(y); } }); } else { for (let y = 0; y < p.h; y++) { rows.push(y); } }
    let pre = -1;
    for (const y of rows) {
        for (let x = 0; x < p.w; x++) {
            const c = p.d[y * p.w + x];
            if (pre < 0) { pre = c; continue; }
            const k = pre << 8 | c, f = table.get(k);
            if (f !== undefined) { pre = f; continue; }
            put(pre);
            if (next < 4096) { if (next === 1 << size) { size++; } table.set(k, next++); } else { put(clear); table = new Map(); size = min + 1; next = clear + 2; }
            pre = c;
        }
    }
    put(pre);
    if (next === 1 << size && size < 12) { size++; }
    put(clear + 1);
    if (n) { body.push(cur & 255); }
    out.push(min);
    const all = new Uint8Array(out.length + body.length + Math.ceil(body.length / 255) + 2);
    all.set(out);
    let at = out.length;
    for (let i = 0; i < body.length; i += 255) { const l = Math.min(255, body.length - i); all[at++] = l; for (let j = 0; j < l; j++) { all[at++] = body[i + j]; } }
    all[at++] = 0; all[at++] = 0x3b;
    return all.subarray(0, at);
}

// p: { w, h, d: 8 bit RGBA }
export function writeBMP(p, o) {
    o = o || {};
    const a = !!o.alpha, ch = a ? 4 : 3, row = p.w * ch + 3 & ~3, hs = a ? 108 : 40, n = 14 + hs + row * p.h, b = new Uint8Array(n), v = new DataView(b.buffer), ppm = Math.round((o.dpi || 72) / 0.0254);
    b[0] = 66; b[1] = 77; v.setUint32(2, n, true); v.setUint32(10, 14 + hs, true);
    v.setUint32(14, hs, true); v.setInt32(18, p.w, true); v.setInt32(22, p.h, true); v.setUint16(26, 1, true); v.setUint16(28, ch * 8, true); v.setUint32(30, a ? 3 : 0, true); v.setUint32(34, row * p.h, true); v.setInt32(38, ppm, true); v.setInt32(42, ppm, true);
    if (a) { v.setUint32(54, 0xff0000, true); v.setUint32(58, 0xff00, true); v.setUint32(62, 0xff, true); v.setUint32(66, 0xff000000, true); v.setUint32(70, 0x73524742, true); }
    for (let y = 0; y < p.h; y++) { let q = 14 + hs + (p.h - 1 - y) * row; for (let x = 0, i = y * p.w * 4; x < p.w; x++, i += 4) { b[q++] = p.d[i + 2]; b[q++] = p.d[i + 1]; b[q++] = p.d[i]; if (a) { b[q++] = p.d[i + 3]; } } }
    return b;
}

/* ---------- Targa ---------- */

const TGA_KINDS = [1, 2, 3, 9, 10, 11];
// Targa files have no mark at the start, so the header has to make sense
export function isTGA(b) { return b.length > 18 && b[1] < 2 && TGA_KINDS.includes(b[2]) && (b[2] % 8 === 1 ? b[1] === 1 && b[16] === 8 : [8, 15, 16, 24, 32].includes(b[16])) && !!(b[12] | b[13]) && !!(b[14] | b[15]); }
export function readTGA(b) {
    if (!isTGA(b)) { throw new Error("The file could not be read"); }
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), w = v.getUint16(12, true), h = v.getUint16(14, true), kind = b[2] % 8, bytes = b[16] + 7 >> 3, n = w * h, how = b[17];
    if (n > 4e8) { throw new Error("The picture is too large"); }
    let p = 18 + b[0], pal = null, pb = 0;
    if (b[1]) { const len = v.getUint16(5, true); pb = b[7] + 7 >> 3; pal = b.subarray(p, p + len * pb); p += len * pb; }
    const first = v.getUint16(3, true), px = b[2] > 8 ? new Uint8Array(n * bytes) : b.subarray(p, p + n * bytes);
    if (b[2] > 8) { for (let o = 0; o < px.length && p < b.length;) { const c = b[p++], run = (c & 127) + 1; if (c & 128) { for (let i = 0; i < run && o < px.length; i++) { for (let k = 0; k < bytes; k++) { px[o++] = b[p + k]; } } p += bytes; } else { const m = Math.min(run * bytes, px.length - o); px.set(b.subarray(p, p + m), o); o += m; p += m; } } }
    const d = new Uint8ClampedArray(n * 4), bits = how & 15, put = function (o, s, q, size) {
        if (size === 1) { d[o] = d[o + 1] = d[o + 2] = s[q]; d[o + 3] = 255; } else if (size === 2) { const x = s[q] | s[q + 1] << 8; d[o] = (x >> 10 & 31) * 255 / 31; d[o + 1] = (x >> 5 & 31) * 255 / 31; d[o + 2] = (x & 31) * 255 / 31; d[o + 3] = 255; } else { d[o] = s[q + 2]; d[o + 1] = s[q + 1]; d[o + 2] = s[q]; d[o + 3] = size === 4 ? s[q + 3] : 255; }
    };
    let seen = false;
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const i = (y * w + x) * bytes, o = ((how & 32 ? y : h - 1 - y) * w + (how & 16 ? w - 1 - x : x)) * 4; if (kind === 1) { put(o, pal, (px[i] - first) * pb, pb); } else { put(o, px, i, bytes); } seen = seen || d[o + 3] > 0; } }
    // many programs write 32 bits and leave the fourth byte empty
    if (!seen || (bits === 0 && bytes === 4)) { for (let i = 3; i < d.length; i += 4) { d[i] = 255; } }
    return { w: w, h: h, d: d, max: 255, gray: kind === 3 };
}

// resolution and profile put into a JPEG that a canvas made
export function dressJPEG(b, o) {
    const parts = [], seg = function (m, body) { const s = new Uint8Array(body.length + 4); s[0] = 0xff; s[1] = m; s[2] = body.length + 2 >> 8; s[3] = body.length + 2 & 255; s.set(body, 4); return s; };
    if (b[0] !== 0xff || b[1] !== 0xd8) { return b; }
    let p = 2;
    while (b[p] === 0xff && b[p + 1] === 0xe0) { p += 2 + (b[p + 2] << 8 | b[p + 3]); }
    const d = Math.round(o.dpi || 72);
    parts.push(b.subarray(0, 2), seg(0xe0, new Uint8Array([74, 70, 73, 70, 0, 1, 2, 1, d >> 8, d & 255, d >> 8, d & 255, 0, 0])));
    if (o.icc) { const max = 65519, n = Math.ceil(o.icc.length / max); if (n < 256) { for (let i = 0; i < n; i++) { const c = o.icc.subarray(i * max, (i + 1) * max), s = new Uint8Array(c.length + 14); s.set(new TextEncoder().encode("ICC_PROFILE")); s[12] = i + 1; s[13] = n; s.set(c, 14); parts.push(seg(0xe2, s)); } } }
    parts.push(b.subarray(p));
    let n = 0;
    parts.forEach(function (q) { n += q.length; });
    const all = new Uint8Array(n);
    n = 0;
    parts.forEach(function (q) { all.set(q, n); n += q.length; });
    return all;
}
// { w, h, dpi, icc, turn, comps } of a JPEG, from its headers
export function jpegInfo(b) {
    const r = { w: 0, h: 0, dpi: 0, icc: null, comps: 3, turn: 1, adobe: -1 }, icc = [];
    let p = 2;
    while (p + 4 < b.length) {
        if (b[p] !== 0xff) { p++; continue; }
        const m = b[p + 1];
        if (m === 0xff || m === 0 || m >= 0xd0 && m <= 0xd8) { p += m === 0xff ? 1 : 2; continue; }
        if (m === 0xda || m === 0xd9) { break; }
        const n = b[p + 2] << 8 | b[p + 3], s = p + 4, e = Math.min(b.length, p + 2 + n);
        if (n < 2) { break; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && !r.w) { r.h = b[s + 1] << 8 | b[s + 2]; r.w = b[s + 3] << 8 | b[s + 4]; r.comps = b[s + 5]; }
        else if (m === 0xe0 && b[s] === 74 && b[s + 1] === 70) { const u = b[s + 7], v = b[s + 8] << 8 | b[s + 9]; if (u === 1) { r.dpi = v; } else if (u === 2) { r.dpi = v * 2.54; } }
        else if (m === 0xe2 && b[s] === 73 && b[s + 4] === 80 && b[s + 11] === 0) { icc[b[s + 12]] = b.slice(s + 14, e); }
        else if (m === 0xee && b[s] === 65 && b[s + 1] === 100) { r.adobe = b[s + 11]; }
        else if (m === 0xe1 && b[s] === 69 && b[s + 1] === 120 && b[s + 2] === 105) { exif(b.subarray(s + 6, e), r); }
        p += 2 + n;
    }
    const l = icc.filter(Boolean);
    if (l.length) { let n = 0; l.forEach(function (c) { n += c.length; }); r.icc = new Uint8Array(n); n = 0; l.forEach(function (c) { r.icc.set(c, n); n += c.length; }); }
    return r;
}
function exif(b, r) {
    if (b.length < 14) { return; }
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), le = b[0] === 73, at = v.getUint32(4, le);
    if (at + 2 > b.length) { return; }
    const n = v.getUint16(at, le);
    let res = 0, unit = 2;
    for (let i = 0; i < n && at + 14 + i * 12 <= b.length; i++) { const q = at + 2 + i * 12, t = v.getUint16(q, le); if (t === 0x112) { r.turn = v.getUint16(q + 8, le); } else if (t === 0x128) { unit = v.getUint16(q + 8, le); } else if (t === 0x11a) { const o = v.getUint32(q + 8, le); if (o + 8 <= b.length) { res = v.getUint32(o, le) / Math.max(1, v.getUint32(o + 4, le)); } } }
    if (!r.dpi && res > 1) { r.dpi = unit === 3 ? res * 2.54 : res; }
}
