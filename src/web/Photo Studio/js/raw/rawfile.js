/*
    Photo Studio - raw files of cameras: what is in them, and the values of the
    sensor

    openRaw() gives { w, h, cfa, data } with one value per place, or
    { w, h, rgb } for linear pictures, and what is known about black, white,
    colour and size. The files are not trusted: every reader checks its limits.
    Where the layout is not certain, `tries` holds the other possible readings;
    the caller compares them with the preview the camera made.
*/

import { readIFD } from "../io/tiff.js";
import { decode, info, table } from "./ljpeg.js";

const U16 = function (b, p, le) { return le ? b[p] | b[p + 1] << 8 : b[p] << 8 | b[p + 1]; };
const no = function (t) { throw new Error(t || "this kind of raw data is not supported"); };
const LIMIT = 3e8;

/* ---------- the directories ---------- */

function dirs(b, at, le) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [], seen = new Set();
    const go = function (p, depth) {
        while (p && !seen.has(p) && out.length < 40 && depth < 5) {
            seen.add(p);
            const d = readIFD(b, v, le, p);
            if (!d) { return; }
            out.push(d);
            [].concat(Array.isArray(d[330]) ? d[330].slice(0, 12) : []).forEach(function (s) { go(s, depth + 1); });
            p = d.next;
        }
    };
    go(at, 0);
    return out;
}
const one = function (d, t, def) { const v = d && d[t]; return v && typeof v !== "string" && v.length ? v[0] : def; };
const all = function (l, t) { const d = l.find(function (q) { return q[t] !== undefined; }); return d && d[t]; };

// JPEG pictures anywhere in the file, the largest first
export function previews(b) {
    const out = [];
    for (let p = b.indexOf(0xff); p >= 0 && p < b.length - 20 && out.length < 40; p = b.indexOf(0xff, p + 1)) {
        if (b[p + 1] !== 0xd8 || b[p + 2] !== 0xff) { continue; }
        const i = info(b, p);
        if (i && i.sof !== 0xc3 && i.bits === 8 && (i.n === 3 || i.n === 1) && i.w > 60 && i.h > 60) { out.push({ at: p, w: i.w, h: i.h }); p += 600; }
    }
    return out.sort(function (x, y) { return y.w * y.h - x.w * x.h; });
}
function facts(b, l, v, le) {
    const e = all(l, 34665), x = e && e.length ? readIFD(b, v, le, e[0]) || {} : {}, q = Object.assign({}, l[0], x), num = function (t) { return one(q, t) !== undefined ? one(q, t) : one(l.find(function (d) { return d[t]; }), t); };
    return { make: String(all(l, 271) || "").trim(), model: String(all(l, 272) || "").trim(), lens: typeof q[42036] === "string" ? q[42036].trim() : "", iso: num(34855) || 0, time: num(33434) || 0, f: num(33437) || 0, focal: num(37386) || 0, date: String(q[36867] || q[306] || ""), note: x[37500] ? { at: x.at[37500], n: x[37500].length } : null };
}

/* ---------- plain values ---------- */

// how: "le" and "be" 16 bit, "msb" packed from the top, "lsb" packed from the bottom
function plain(b, at, w, h, bits, how, step) {
    const out = new Uint16Array(w * h), row = step || (how === "le" || how === "be" ? w * 2 : Math.ceil(w * bits / 8));
    if (at + row * h > b.length + row) { no("the file ends early"); }
    if (how === "le" || how === "be") { const le = how === "le"; for (let y = 0, o = 0; y < h; y++) { for (let x = 0, p = at + y * row; x < w; x++, p += 2) { out[o++] = U16(b, p, le); } } return out; }
    const mask = (1 << bits) - 1;
    for (let y = 0, o = 0; y < h; y++) {
        let p = at + y * row, buf = 0, n = 0;
        if (how === "msb") { for (let x = 0; x < w; x++) { while (n < bits) { buf = buf << 8 | b[p++]; n += 8; } n -= bits; out[o++] = buf >>> n & mask; } } else { for (let x = 0; x < w; x++) { while (n < bits) { buf |= b[p++] << n; n += 8; } out[o++] = buf & mask; buf >>>= bits; n -= bits; } }
    }
    return out;
}
// twelve bits with one filling byte after every ten values
function padded(b, at, w, h) { const out = new Uint16Array(w * h), row = Math.floor(w / 10) * 16 + Math.ceil(w % 10 * 1.6); for (let y = 0, o = 0; y < h; y++) { let p = at + y * row, buf = 0, n = 0; for (let x = 0; x < w; x++) { while (n < 12) { buf = buf << 8 | b[p++]; n += 8; } n -= 12; out[o++] = buf >>> n & 4095; if (x % 10 === 9) { p++; n = 0; } } } return out; }

// bits from the top for the Huffman kinds of the makers
class Bits {
    constructor(b, p) { this.b = b; this.p = p; this.buf = 0; this.n = 0; }
    fill(k) { while (this.n < k) { this.buf = this.buf << 8 | (this.p < this.b.length ? this.b[this.p] : 0); this.p++; this.n += 8; } if (this.p > this.b.length + 4096) { no("the file ends early"); } }
    peek(k) { this.fill(k); return this.buf >>> this.n - k & (1 << k) - 1; }
    get(k) { if (!k) { return 0; } const v = this.peek(k); this.n -= k; return v; }
    code(t) { const e = t.t[this.peek(t.max)]; this.n -= e >> 8; return e & 255; }
}
const signed = function (v, k) { return k && v < 1 << k - 1 ? v - (1 << k) + 1 : v; };

/* ---------- makers ---------- */

// 8 bit kind: 16 values of one colour in 16 bytes
function sonyLossy(b, at, w, h, tag) {
    const out = new Uint16Array(w * h), c = [0, 0, 0, 0, 0, 4095], curve = new Uint16Array(4097), pix = new Int32Array(16);
    for (let i = 0; i < 4; i++) { c[i + 1] = (tag ? tag[i] : 0) >> 2 & 0xfff; }
    for (let i = 0; i < 5; i++) { for (let j = c[i] + 1; j <= c[i + 1]; j++) { curve[j] = curve[j - 1] + (1 << i); } }
    if (at + w * h > b.length) { no("the file ends early"); }
    for (let y = 0; y < h; y++) {
        for (let x = 0, p = at + y * w; x < w - 30; p += 16) {
            const v = (b[p] | b[p + 1] << 8 | b[p + 2] << 16 | b[p + 3] << 24) >>> 0, max = v & 0x7ff, min = v >>> 11 & 0x7ff, imax = v >>> 22 & 15, imin = v >>> 26 & 15;
            let sh = 0;
            while (sh < 4 && 0x80 << sh <= max - min) { sh++; }
            for (let bit = 30, i = 0; i < 16; i++) { if (i === imax) { pix[i] = max; } else if (i === imin) { pix[i] = min; } else { const q = p + (bit >> 3); pix[i] = Math.min(0x7ff, (((b[q] | (b[q + 1] || 0) << 8) >> (bit & 7) & 0x7f) << sh) + min); bit += 7; } }
            for (let i = 0; i < 16; i++, x += 2) { out[y * w + x] = curve[pix[i] << 1]; }
            x -= x & 1 ? 1 : 31;
        }
    }
    return out;
}
const N12 = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0], [5, 4, 3, 6, 2, 7, 1, 0, 8, 9, 11, 10, 12]], N12B = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0], [0x39, 0x5a, 0x38, 0x27, 0x16, 5, 4, 3, 2, 1, 0, 11, 12, 12]], N12L = [[0, 1, 4, 2, 3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0], [5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10, 11, 12]];
const N14 = [[0, 1, 4, 3, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0], [5, 6, 4, 7, 8, 3, 9, 2, 1, 0, 10, 11, 12, 13, 14]], N14B = [[0, 1, 5, 1, 1, 1, 1, 1, 1, 1, 2, 0, 0, 0, 0, 0], [8, 0x5c, 0x4b, 0x3a, 0x29, 7, 6, 5, 4, 3, 2, 1, 0, 13, 14]], N14L = [[0, 1, 4, 2, 2, 3, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0], [7, 6, 8, 5, 9, 4, 10, 3, 11, 12, 2, 0, 1, 13, 14]];
function nikon(b, at, w, h, bits, meta) {
    let q = meta.at;
    const v0 = b[q], v1 = b[q + 1], le = meta.le, u = function () { const r = U16(b, q, le); q += 2; return r; };
    q += 2;
    if (v0 === 0x49 || v1 === 0x58) { q += 2110; }
    const trees = v0 === 0x46 ? (bits === 14 ? [N14L, N14L] : [N12L, N12L]) : bits === 14 ? [N14, N14B] : [N12, N12B], vp = [[u(), u()], [u(), u()]], curve = new Uint16Array(0x8001);
    for (let i = 0; i < curve.length; i++) { curve[i] = i; }
    let max = 1 << bits & 0x7fff, split = 0, min = 0;
    const n = u(), step = n > 1 ? Math.floor(max / (n - 1)) : 0;
    if (q + n * 2 > b.length) { no("the file ends early"); }
    if (v0 === 0x44 && v1 === 0x20 && step > 0) {
        for (let i = 0; i < n; i++) { curve[i * step] = u(); }
        for (let i = 0; i < max; i++) { const r = i % step; curve[i] = (curve[i - r] * (step - r) + curve[i - r + step] * r) / step; }
        split = U16(b, meta.at + 562, le);
    } else if (v0 !== 0x46 && n <= 0x4001 && n > 1) { for (let i = 0; i < n; i++) { curve[i] = u(); } max = n; }
    let t = table(trees[0][0], trees[0][1]);
    const s = new Bits(b, at), out = new Uint16Array(w * h), hp = [0, 0], top = curve[Math.max(0, max - 1)];
    for (let y = 0, o = 0; y < h; y++) {
        if (split && y === split) { t = table(trees[1][0], trees[1][1]); min = 16; }
        for (let x = 0; x < w; x++, o++) {
            const i = s.code(t), len = i & 15, sh = i >> 4;
            let d = 0;
            if (len) { d = (s.get(len - sh) << 1 | 1) << sh >> 1; if (!(d & 1 << len - 1)) { d -= (1 << len) - (sh ? 0 : 1); } }
            if (x < 2) { hp[x] = vp[y & 1][x] = vp[y & 1][x] + d; } else { hp[x & 1] += d; }
            out[o] = curve[Math.max(0, Math.min(0x3fff, hp[x & 1]))];
        }
    }
    void min;
    return { data: out, white: v0 === 0x46 ? 0 : top };
}
function olympus(b, at, w, h) {
    const s = new Bits(b, at + 7), out = new Uint16Array(w * h);
    for (let y = 0, o = 0; y < h; y++) {
        const A = [[0, 0, 0], [0, 0, 0]];
        for (let x = 0; x < w; x++, o++) {
            const c = A[x & 1], i = c[2] < 3 ? 2 : 0;
            let nb = 2 + i;
            while ((c[0] & 0xffff) >> nb + i) { nb++; }
            const sg = s.get(3), low = sg & 3, sign = sg & 4 ? -1 : 0;
            let high = 0;
            const z = s.peek(12);
            if (z) { while (!(z & 2048 >> high)) { high++; } s.n -= high + 1; } else { s.n -= 12; high = s.get(16 - nb) >> 1; }
            c[0] = high << nb | s.get(nb);
            const d = (c[0] ^ sign) + c[1];
            c[1] = d * 3 + c[1] >> 5;
            c[2] = c[0] > 16 ? 0 : c[2] + 1;
            let p = 0;
            if (y < 2) { p = x < 2 ? 0 : out[o - 2]; } else if (x < 2) { p = out[o - 2 * w]; } else { const l = out[o - 2], u = out[o - 2 * w], k = out[o - 2 * w - 2]; if ((l < k && k < u) || (u < k && k < l)) { p = Math.abs(l - k) > 32 || Math.abs(u - k) > 32 ? l + u - k : l + u >> 1; } else { p = Math.abs(l - k) > Math.abs(u - k) ? l : u; } }
            out[o] = p + (d << 2 | low);
        }
    }
    return out;
}
function panasonic(b, at, w, h, flag) {
    const out = new Uint16Array(w * h), box = new Uint8Array(0x4001);
    let bits = 0, p = at;
    const get = function (k) {
        if (!bits) { if (p > b.length) { no("the file ends early"); } box.fill(0); box.set(b.subarray(p, Math.min(b.length, p + 0x4000 - flag)), flag); p += 0x4000 - flag; box.set(b.subarray(Math.min(b.length, p), Math.min(b.length, p + flag)), 0); p += flag; }
        bits = bits - k & 0x1ffff;
        const q = bits >> 3 ^ 0x3ff0;
        return (box[q] | box[q + 1] << 8) >> (bits & 7) & (1 << k) - 1;
    };
    for (let y = 0, o = 0; y < h; y++) {
        let sh = 0;
        const pr = [0, 0], nz = [0, 0];
        for (let x = 0; x < w; x++, o++) {
            const i = x % 14, e = i & 1;
            if (!i) { pr[0] = pr[1] = nz[0] = nz[1] = 0; }
            if (i % 3 === 2) { sh = 4 >> 3 - get(2); }
            if (nz[e]) { const j = get(8); if (j) { pr[e] -= 0x80 << sh; if (pr[e] < 0 || sh === 4) { pr[e] &= (1 << sh) - 1; } pr[e] += j << sh; } } else { nz[e] = get(8); if (nz[e] || i > 11) { pr[e] = nz[e] << 4 | get(4); } }
            out[o] = pr[x & 1];
        }
    }
    return out;
}
function pentax(b, at, w, h, meta) {
    const le = meta.le;
    let q = meta.at;
    const dep = U16(b, q, le) + 12 & 15, from = [], len = [], t = new Uint16Array(4096);
    q += 14;
    for (let i = 0; i < dep; i++, q += 2) { from.push(U16(b, q, le)); }
    for (let i = 0; i < dep; i++) { len.push(b[q++]); }
    for (let c = 0; c < dep; c++) { if (len[c] < 1 || len[c] > 12) { no(); } for (let i = from[c]; i <= (from[c] + (4096 >> len[c]) - 1 & 4095); i++) { t[i] = len[c] << 8 | c; } }
    const s = new Bits(b, at), T = { t: t, max: 12 }, out = new Uint16Array(w * h), hp = [0, 0], vp = [[0, 0], [0, 0]];
    for (let y = 0, o = 0; y < h; y++) { for (let x = 0; x < w; x++, o++) { const k = s.code(T), d = signed(s.get(k), k); if (x < 2) { hp[x] = vp[y & 1][x] += d; } else { hp[x & 1] += d; } out[o] = hp[x & 1]; } }
    return out;
}
// Canon cuts the lines of the sensor into slices
function canon(b, at, end, slices) {
    const j = decode(b, at, end);
    let w = j.w * j.n, h = j.h;
    if (j.n & 1) { no(); }
    if (w > 4 * h) { w /= 2; h *= 2; }
    const out = new Uint16Array(w * h), d = j.data;
    if (!slices || !slices[0] || !slices[1]) { out.set(d.subarray(0, out.length)); return { w: w, h: h, data: out, bits: j.bits }; }
    let i = 0;
    for (let s = 0, x0 = 0; s <= slices[0] && x0 < w; s++) { const n = s < slices[0] ? slices[1] : slices[2]; for (let y = 0; y < h; y++) { for (let x = 0; x < n; x++, i++) { if (x0 + x < w) { out[y * w + x0 + x] = d[i]; } } } x0 += n; }
    return { w: w, h: h, data: out, bits: j.bits };
}

/* ---------- strips and tiles of a DNG and of files like it ---------- */

async function planes(b, d, le, w, h, n) {
    const comp = one(d, 259, 1), bits = one(d, 258, 16), tiled = !!d[322], tw = tiled ? one(d, 322) : w, th = tiled ? one(d, 323) : Math.min(h, one(d, 278, h)), at = tiled ? d[324] : d[273], size = tiled ? d[325] : d[279], out = new Uint16Array(w * h * n);
    if (!at || !size || !tw || !th || tw > 65535 || th > 65535) { no("the picture data is missing"); }
    const across = Math.ceil(w / tw);
    for (let i = 0; i < at.length; i++) {
        const x0 = i % across * tw, y0 = Math.floor(i / across) * th;
        if (y0 >= h) { break; }
        let src, sw = tw * n, sh = Math.min(th, tiled ? th : h - y0);
        const from = at[i], to = Math.min(b.length, from + size[i]);
        if (from >= b.length) { no("the file ends early"); }
        if (comp === 7) {
            const j = decode(b, from, to);
            if (j.n === 4 && j.w * 2 === tw && j.h * 2 === th && n === 1) {
                // two lines of the sensor in one: the four colours of a square together
                src = new Uint16Array(tw * th);
                for (let y = 0, o = 0; y < j.h; y++) { const r = y * 2 * tw; for (let x = 0; x < j.w; x++, o += 4) { src[r + x * 2] = j.data[o]; src[r + x * 2 + 1] = j.data[o + 1]; src[r + tw + x * 2] = j.data[o + 2]; src[r + tw + x * 2 + 1] = j.data[o + 3]; } }
            } else { src = j.data; sw = j.w * j.n; sh = j.h; if (sw * sh === tw * n * th) { sw = tw * n; sh = th; } }
        } else if (comp === 1) { src = plain(b, from, tw * n, sh, bits, bits === 16 ? (le ? "le" : "be") : "msb", bits === 16 || bits % 8 ? 0 : tw * n); } else if (comp === 8 && bits === 16) {
            const z = new Uint8Array(await new Response(new Blob([b.subarray(from, to)]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer()), pr = one(d, 317, 1);
            if (pr > 2 || z.length < tw * n * sh * 2) { no(); }
            src = plain(z, 0, tw * n, sh, 16, le ? "le" : "be");
            if (pr === 2) { for (let y = 0; y < sh; y++) { for (let x = n; x < tw * n; x++) { src[y * tw * n + x] += src[y * tw * n + x - n]; } } }
        } else { no(); }
        const cw = Math.min(sw, (w - x0) * n), ch = Math.min(sh, h - y0);
        for (let y = 0; y < ch; y++) { out.set(src.subarray(y * sw, y * sw + cw), ((y0 + y) * w + x0) * n); }
    }
    return out;
}
// corrections of the lens a DNG brings along: a grid of factors
function gainMaps(l) {
    const v = new DataView(l.buffer, l.byteOffset, l.byteLength), out = [];
    if (l.length < 4) { return out; }
    let p = 4;
    for (let i = v.getUint32(0); i > 0 && p + 16 <= l.length && out.length < 16; i--) {
        const id = v.getUint32(p), n = v.getUint32(p + 12), q = p + 16;
        p = q + n;
        if (p > l.length || id !== 9 || n < 76) { continue; }
        const m = { top: v.getUint32(q), left: v.getUint32(q + 4), bottom: v.getUint32(q + 8), right: v.getUint32(q + 12), plane: v.getUint32(q + 16), rp: v.getUint32(q + 24), cp: v.getUint32(q + 28), nv: v.getUint32(q + 32), nh: v.getUint32(q + 36), sv: v.getFloat64(q + 40), sh: v.getFloat64(q + 48), ov: v.getFloat64(q + 56), oh: v.getFloat64(q + 64), np: v.getUint32(q + 72) };
        if (!m.rp || !m.cp || !m.nv || !m.nh || m.np < 1 || m.np > 4 || m.nv * m.nh * m.np * 4 > n - 76 || ![m.sv, m.sh, m.ov, m.oh].every(isFinite)) { continue; }
        m.g = new Float32Array(m.nv * m.nh);
        for (let k = 0; k < m.g.length; k++) { const g = v.getFloat32(q + 76 + k * m.np * 4); m.g[k] = g > 0 && g < 64 ? g : 1; }
        out.push(m);
    }
    return out;
}

/* ---------- the file as a whole ---------- */

const BAYER = { RGGB: [0, 1, 1, 2], GRBG: [1, 0, 2, 1], GBRG: [1, 2, 0, 1], BGGR: [2, 1, 1, 0] };
const four = function (v, def) { v = v && v.length ? Array.from(v).map(Number) : [def || 0]; return v.length >= 4 ? v.slice(0, 4) : [v[0], v[0], v[0], v[0]]; };
function cfaOf(d) { const p = d[33422], r = d[33421], n = r ? r[0] : 2; if (!p || n !== (r ? r[1] : 2) || (n !== 2 && n !== 6) || p.length < n * n || Array.from(p).some(function (v) { return v > 2; })) { return null; } return { n: n, c: Array.from(p).slice(0, n * n) }; }

export async function openRaw(b, name) {
    const magic = String.fromCharCode.apply(null, b.subarray(0, 16)), ext = String(name || "").toLowerCase().split(".").pop();
    if (/^FUJIFILM/.test(magic)) { return raf(b); }
    const le = b[0] === 73, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (!((le && b[1] === 73) || (b[0] === 77 && b[1] === 77)) || b[4] + b[5] + b[6] + b[7] === 0) { return { meta: boxes(b), data: null }; }
    const l = dirs(b, v.getUint32(4, le), le), top = l[0] || {}, meta = facts(b, l, v, le), orient = one(l.find(function (d) { return d[274]; }), 274, 1), base = { meta: meta, orient: orient, data: null };
    try {
        if (top[50706]) { return Object.assign(base, await dng(b, l, le)); }
        if (b[2] === 0x55) { return Object.assign(base, rw2(b, top)); }
        if (b[8] === 67 && b[9] === 82) { return Object.assign(base, cr2(b, l, le, v, meta)); }
        return Object.assign(base, await common(b, l, le, v, meta, ext));
    } catch (e) { base.why = e.message; return base; }
}
async function dng(b, l, le) {
    const top = l[0], raws = l.filter(function (d) { return one(d, 262) === 32803 || one(d, 262) === 34892; }).sort(function (x, y) { return (one(x, 254, 0) & 1) - (one(y, 254, 0) & 1) || one(y, 256, 0) * one(y, 257, 0) - one(x, 256, 0) * one(x, 257, 0); }), d = raws[0];
    if (!d) { no(); }
    const w = one(d, 256, 0), h = one(d, 257, 0), linear = one(d, 262) === 34892, n = linear ? one(d, 277, 3) : 1, bits = one(d, 258, 16);
    if (!(w > 0 && h > 0) || w * h * n > LIMIT || (linear && n !== 3 && n !== 1)) { no(); }
    const cfa = linear ? null : cfaOf(d);
    if (!linear && !cfa) { no("the color pattern of this camera is not supported"); }
    const data = await planes(b, d, le, w, h, n), lin = d[50712];
    if (lin && lin.length > 1) { const m = lin.length - 1; for (let i = 0; i < data.length; i++) { data[i] = lin[data[i] > m ? m : data[i]]; } }
    const act = d[50829] && d[50829].length === 4 ? d[50829] : [0, 0, h, w], o = d[50719] || [0, 0], s = d[50720] || [act[3] - act[1] - o[0], act[2] - act[0] - o[1]];
    const white = one(d, 50717, (1 << bits) - 1), rep = d[50713] || [1, 1], bl = d[50714] || [0], black = [0, 1, 2, 3].map(function (i) { const y = (i >> 1) % rep[0], x = (i & 1) % rep[1]; return bl[(y * rep[1] + x) * (linear ? n : 1)] || 0; });
    // the pattern starts at the active area, the values at the edge of the sensor
    const c2 = cfa && (act[0] || act[1]) ? { n: cfa.n, c: cfa.c.map(function (q, i) { const y = Math.floor(i / cfa.n), x = i % cfa.n, m = cfa.n, p = function (a, z) { return ((a - z) % m + m) % m; }; return cfa.c[p(y, act[0]) * m + p(x, act[1])]; }) } : cfa;
    const at = [50778, 50779].map(function (t) { return one(top, t, 0); }), cm = top[50722] && (at[0] !== 21 || at[1] === 21) ? top[50722] : top[50721];
    return { w: w, h: h, cfa: c2, data: linear ? null : data, rgb: linear ? (n === 3 ? data : grey(data)) : null, black: black, white: white, crop: { x: Math.round(act[1] + o[0]), y: Math.round(act[0] + o[1]), w: Math.round(s[0]), h: Math.round(s[1]) }, active: { x: act[1], y: act[0], w: act[3] - act[1], h: act[2] - act[0] }, neutral: top[50728] && top[50728].length === 3 ? Array.from(top[50728]) : null, matrix: cm && cm.length === 9 ? Array.from(cm) : null, exposure: one(top, 50730, 0) || 0, gains: d[51009] && !linear ? gainMaps(d[51009]) : [], sure: true };
}
const grey = function (d) { const o = new Uint16Array(d.length * 3); for (let i = 0; i < d.length; i++) { o[i * 3] = o[i * 3 + 1] = o[i * 3 + 2] = d[i]; } return o; };
function rw2(b, d) {
    const w = one(d, 2, 0), h = one(d, 3, 0), at = one(d, 280) || one(d, 273), pat = { 1: "RGGB", 2: "GRBG", 3: "GBRG", 4: "BGGR" }[one(d, 9)] || "BGGR", kind = one(d, 45, 0), t = one(d, 4, 0), l = one(d, 5, 0), bot = one(d, 6, h), r = one(d, 7, w);
    if (!w || !h || !at || w * h > LIMIT || kind > 4) { no(); }
    const off = one(d, 28, 0) + 15, wb = [one(d, 36, 0), one(d, 37, 0), one(d, 38, 0)];
    return { w: w, h: h, cfa: { n: 2, c: BAYER[pat] }, data: panasonic(b, at, w, h, d[280] ? 0x2008 : 0), tries: [function () { return panasonic(b, at, w, h, d[280] ? 0 : 0x2008); }], black: [off, off, off, off], white: 4095, crop: { x: l, y: t, w: r - l, h: bot - t }, neutral: wb.every(function (q) { return q > 0; }) ? [wb[1] / wb[0], 1, wb[1] / wb[2]] : null };
}
function cr2(b, l, le, v, meta) {
    const d = l.find(function (q) { return q[50752]; }) || l[3];
    if (!d || !d[273]) { no(); }
    const at = d[273][0], j = canon(b, at, at + one(d, 279, b.length), d[50752]), w = j.w, h = j.h;
    // where the light falls, from the notes of the maker
    let box = null;
    const n = meta.note && readIFD(b, v, le, meta.note.at), s = n && n[224];
    if (s && s.length > 8 && s[5] < s[7] && s[6] < s[8] && s[7] < w && s[8] < h) { box = { x: s[5], y: s[6], w: s[7] - s[5] + 1, h: s[8] - s[6] + 1 }; }
    let black = 0;
    if (box && box.x > 24) { let k = 0; for (let y = box.y + 20; y < h - 20; y += 7) { for (let x = 6; x < box.x - 10; x++, k++) { black += j.data[y * w + x]; } } black = k ? black / k : 0; }
    return { w: w, h: h, cfa: { n: 2, c: BAYER.RGGB }, data: j.data, black: [black, black, black, black], white: 0, bits: j.bits, crop: box || { x: 0, y: 0, w: w, h: h } };
}
function nikonNote(b, meta) {
    const m = meta.note;
    if (!m || String.fromCharCode.apply(null, b.subarray(m.at, m.at + 5)) !== "Nikon" || b[m.at + 6] !== 2) { return null; }
    const base = m.at + 10, sub = b.subarray(base), le = sub[0] === 73, v = new DataView(sub.buffer, sub.byteOffset, sub.byteLength), d = readIFD(sub, v, le, v.getUint32(4, le));
    return d ? { d: d, base: base, le: le } : null;
}
async function common(b, l, le, v, meta, ext) {
    const big = function (d) { return one(d, 256, 0) * one(d, 257, 0); }, raws = l.filter(function (d) { return big(d) > 1e5 && (d[273] || d[324]) && (one(d, 262) === 32803 || (one(d, 277, 1) === 1 && one(d, 258, 0) > 8) || one(d, 259) === 34713 || one(d, 259) === 32767 || one(d, 259) === 65535); }).sort(function (x, y) { return big(y) - big(x); }), d = raws[0];
    if (!d) { no(); }
    const w = one(d, 256), h = one(d, 257), bits = one(d, 258, 12), comp = one(d, 259, 1), at = (d[273] || [0])[0], size = (d[279] || []).reduce(function (a, q) { return a + q; }, 0);
    if (w * h > LIMIT) { no(); }
    const out = { w: w, h: h, cfa: cfaOf(d) || { n: 2, c: BAYER.RGGB }, black: [0, 0, 0, 0], white: 0, bits: bits, crop: { x: 0, y: 0, w: w, h: h }, sure: false };
    const sony = /sony/i.test(meta.make), co = d[50719], cs = d[50720];
    if (co && cs && co.length > 1 && cs.length > 1) { out.crop = { x: co[0], y: co[1], w: cs[0], h: cs[1] }; }
    if (sony) {
        out.black = four(d[29456], bits >= 14 || comp === 32767 ? 512 : 128);
        out.white = one(d, 50717, 0) || (bits > 12 || comp === 32767 ? 16300 : 4095);
        const g = d[29459];
        if (g && g[0] > 0 && g[1] > 0 && g[3] > 0) { out.neutral = [g[1] / g[0], 1, g[1] / g[3]]; }
    }
    if (comp === 7) { out.data = await planes(b, d, le, w, h, 1); return out; }
    if (comp === 32767 && bits === 8) { out.data = sonyLossy(b, at, w, h, d[28688]); return out; }
    if (comp === 34713) {
        const n = nikonNote(b, meta), t = n && (n.d.at[150] || n.d.at[140]);
        if (!t) { no(); }
        const r = nikon(b, at, w, h, bits, { at: n.base + t, le: n.le }), k = n.d[61];
        out.data = r.data; out.white = r.white;
        if (k && k.length === 4) { out.black = Array.from(k); }
        const g = n.d[12];
        if (g && g[0] > 0 && g[1] > 0) { out.neutral = [1 / g[0], 1, 1 / g[1]]; }
        return out;
    }
    if (comp === 65535) {
        // the table is in the notes of the maker, whose places count from the start of the file or of the notes
        const m = meta.note, own = b[m.at] === 65 ? 0 : m.at, nle = b[m.at + (own ? 8 : 4)] === 73, sub = own ? b.subarray(own) : b, n = readIFD(sub, new DataView(sub.buffer, sub.byteOffset, sub.byteLength), nle, own ? 10 : m.at + 6);
        if (!n || !n.at[0x220]) { no(); }
        out.data = pentax(b, at, w, h, { at: own + n.at[0x220], le: nle });
        if (n[0x200]) { out.black = four(n[0x200]); }
        return out;
    }
    const per = size * 8 / (w * h), olympusLike = /olympus|om digital/i.test(meta.make) || ext === "orf";
    if (olympusLike && per < 11) { out.data = olympus(b, at, w, h); out.bits = 12; out.black = [255, 255, 255, 255]; return out; }
    if (!(comp === 1 || comp === 32769 || comp === 32767 || comp === 34713)) { no(); }
    // nothing says how the values are packed: the likely ways, the most likely first
    const bpp = per >= 15.9 ? 16 : per >= 13.9 ? 14 : per >= 12.7 ? 12.8 : per >= 11.9 ? 12 : 0, ways = [], add = function (k, how) { ways.push(function () { out.bits = k; return plain(b, at, w, h, k === 16 ? 16 : k, how); }); };
    if (bpp === 16) { ["le", "be"].sort(function (q) { return (q === "le") === le ? -1 : 1; }).forEach(function (how) { ways.push(function () { out.bits = bits > 8 && bits < 16 ? bits : 14; return plain(b, at, w, h, 16, how); }); }); } else if (bpp === 14) { add(14, "msb"); add(14, "lsb"); } else if (bpp === 12.8) { ways.push(function () { out.bits = 12; return padded(b, at, w, h); }); } else if (bpp === 12) { add(12, "msb"); add(12, "lsb"); } else { no(); }
    out.data = ways[0]();
    out.tries = ways.slice(1);
    if (olympusLike) { out.black = [255, 255, 255, 255]; }
    return out;
}
function raf(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = { orient: 1, data: null, meta: { make: "FUJIFILM", model: String.fromCharCode.apply(null, b.subarray(28, 60)).replace(/\0[\s\S]*$/, "") } };
    try {
        const jp = v.getUint32(84), dir = v.getUint32(92), raw = v.getUint32(100);
        // the facts are in the preview
        if (b[jp + 6] === 69 && b[jp + 7] === 120) { const s = b.subarray(jp + 12), le = s[0] === 73, sv = new DataView(s.buffer, s.byteOffset, s.byteLength), l = dirs(s, sv.getUint32(4, le), le); if (l.length) { Object.assign(out.meta, facts(s, l, sv, le)); out.orient = one(l[0], 274, 1); } }
        const info2 = {};
        let p = dir + 4;
        for (let i = Math.min(255, v.getUint32(dir)); i > 0 && p + 4 < b.length; i--) { const t = v.getUint16(p), n = v.getUint16(p + 2); info2[t] = b.subarray(p + 4, p + 4 + n); p += 4 + n; }
        const x36 = info2[0x131], sz = function (t) { const q = info2[t]; return q && q.length >= 4 ? [q[0] << 8 | q[1], q[2] << 8 | q[3]] : null; };
        const cfa = x36 && x36.length >= 36 ? { n: 6, c: Array.from(x36.subarray(0, 36)).reverse().map(function (q) { return q & 3; }) } : { n: 2, c: BAYER.RGGB };
        const s = b.subarray(raw), le = s[0] === 73, sv = new DataView(s.buffer, s.byteOffset, s.byteLength);
        if (!(s[0] === s[1] && (le || s[0] === 77))) { no(); }
        const l0 = readIFD(s, sv, le, sv.getUint32(4, le)), d = l0 && l0[61440] ? readIFD(s, sv, le, l0[61440][0]) : l0;
        if (!d) { no(); }
        const w = one(d, 61441, 0), h = one(d, 61442, 0), bits = one(d, 61443, 14), at = one(d, 61447, 0), n = one(d, 61448, 0);
        if (!w || !h || w * h > LIMIT) { no(); }
        const c0 = sz(0x110) || [0, 0], c1 = sz(0x111) || sz(0x121) || [h, w];
        Object.assign(out, { w: w, h: h, cfa: cfa, bits: bits, black: four(d[61450], 1 << bits - 4), white: 0, crop: { x: c0[1], y: c0[0], w: c1[1], h: c1[0] } });
        const g = d[61454];
        if (g && g.length >= 3 && g[0] > 0 && g[1] > 0 && g[2] > 0) { out.neutral = [g[0] / g[1], 1, g[0] / g[2]]; }
        if (n >= w * h * 2) { out.data = plain(s, at, w, h, 16, "le"); out.tries = [function () { return plain(s, at, w, h, 16, "be"); }]; } else if (n >= w * h * bits / 8) { out.data = plain(s, at, w, h, bits, "lsb"); out.tries = [function () { return plain(s, at, w, h, bits, "msb"); }]; } else { no(); }
    } catch (e) { out.why = e.message; out.data = null; }
    return out;
}
// CR3 and other files made of boxes: only what is written about the picture
function boxes(b) {
    const find = function (t) { for (let p = b.indexOf(t.charCodeAt(0)); p >= 0 && p < Math.min(b.length, 1 << 20); p = b.indexOf(t.charCodeAt(0), p + 1)) { if (b[p + 1] === t.charCodeAt(1) && b[p + 2] === t.charCodeAt(2) && b[p + 3] === t.charCodeAt(3)) { return p + 4; } } return 0; };
    const read = function (t) { const p = find(t); if (!p) { return null; } const s = b.subarray(p), le = s[0] === 73, v = new DataView(s.buffer, s.byteOffset, s.byteLength); return s.length > 8 ? readIFD(s, v, le, v.getUint32(4, le)) : null; };
    const a = read("CMT1") || {}, e = read("CMT2") || {};
    return { make: String(a[271] || ""), model: String(a[272] || ""), orient: one(a, 274, 1), lens: typeof e[42036] === "string" ? e[42036] : "", iso: one(e, 34855, 0), time: one(e, 33434, 0), f: one(e, 33437, 0), focal: one(e, 37386, 0), date: String(e[36867] || "") };
}
