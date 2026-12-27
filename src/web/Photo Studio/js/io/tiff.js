/*
    Photo Studio - TIFF files

    readTIFF(bytes, { jpeg }) -> { w, h, max, d: RGBA samples, gray, dpi, icc, note }
    writeTIFF({ w, h, max, d: RGBA samples }, { gray, alpha, dpi, icc, pack }) -> bytes

    Read: strips and tiles, 1 to 32 bit, whole numbers and floats, grey, RGB,
    palette, CMYK, YCbCr as JPEG; without compression, LZW, Deflate, PackBits,
    JPEG (through the browser).
*/
import { inflate, deflate } from "./png.js";

const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8 };
export function isTIFF(b) { return b.length > 8 && ((b[0] === 73 && b[1] === 73 && b[2] === 42 && b[3] === 0) || (b[0] === 77 && b[1] === 77 && b[2] === 0 && b[3] === 42)); }
// the tags of one directory: { tag: [values] }
export function readIFD(b, v, le, at) {
    const o = { next: 0, at: {} };
    if (at < 8 || at + 2 > b.length) { return null; }
    const n = v.getUint16(at, le);
    for (let i = 0; i < n; i++) {
        const q = at + 2 + i * 12;
        if (q + 12 > b.length) { return o; }
        const tag = v.getUint16(q, le), type = v.getUint16(q + 2, le), count = v.getUint32(q + 4, le), s = SIZE[type];
        if (!s || count * s > b.length) { continue; }
        const p = count * s > 4 ? v.getUint32(q + 8, le) : q + 8;
        if (p + count * s > b.length) { continue; }
        o.at[tag] = p;
        if (count > 5e6 && s === 1) { o[tag] = b.subarray(p, p + count); continue; }
        if (type === 1 || type === 7 || type === 2 || type === 6) { o[tag] = type === 2 ? String.fromCharCode.apply(null, b.subarray(p, p + Math.min(count, 60000))).replace(/\0[\s\S]*$/, "") : b.subarray(p, p + count); continue; }
        const l = [];
        for (let k = 0; k < count; k++) { const e = p + k * s; l.push(type === 3 ? v.getUint16(e, le) : type === 4 || type === 13 ? v.getUint32(e, le) : type === 5 ? v.getUint32(e, le) / (v.getUint32(e + 4, le) || 1) : type === 8 ? v.getInt16(e, le) : type === 9 ? v.getInt32(e, le) : type === 10 ? v.getInt32(e, le) / (v.getInt32(e + 4, le) || 1) : type === 11 ? v.getFloat32(e, le) : type === 12 ? v.getFloat64(e, le) : 0); }
        o[tag] = l;
    }
    const e = at + 2 + n * 12;
    o.next = e + 4 <= b.length ? v.getUint32(e, le) : 0;
    return o;
}
export function unLZW(b, size) {
    const out = new Uint8Array(size), pre = new Int32Array(4097), ch = new Uint8Array(4097), len = new Int32Array(4097);
    for (let i = 0; i < 256; i++) { ch[i] = i; len[i] = 1; pre[i] = -1; }
    let bits = 9, next = 258, old = -1, cur = 0, n = 0, p = 0, o = 0;
    while (o < size) {
        while (n < bits) { if (p >= b.length) { return out; } cur = (cur << 8 | b[p++]) & 0xffffff; n += 8; }
        const c = cur >> n - bits & (1 << bits) - 1;
        n -= bits;
        if (c === 257) { break; }
        if (c === 256) { bits = 9; next = 258; old = -1; continue; }
        if (old < 0) { if (c > 255) { break; } out[o++] = c; old = c; continue; }
        if (c > next || c >= 4097) { break; }
        const src = c < next ? c : old, l = len[src];
        let k = src, e = o + l - 1;
        while (k >= 0 && e >= o) { if (e < size) { out[e] = ch[k]; } k = pre[k]; e--; }
        const first = out[o];
        o += l;
        if (c === next) { if (o < size) { out[o] = first; } o++; }
        if (next < 4096) { pre[next] = old; ch[next] = first; len[next] = len[old] + 1; next++; if (next === (1 << bits) - 1 && bits < 12) { bits++; } }
        old = c;
    }
    return out;
}
function unPack(b, size) { const o = new Uint8Array(size); let p = 0, q = 0; while (p < b.length && q < size) { const n = b[p++]; if (n < 128) { for (let i = 0; i <= n && q < size && p < b.length; i++) { o[q++] = b[p++]; } } else if (n > 128) { const v = b[p++]; for (let i = 0; i < 257 - n && q < size; i++) { o[q++] = v; } } } return o; }

export async function readTIFF(b, o) {
    o = o || {};
    if (!isTIFF(b)) { throw new Error("This is not a TIFF file"); }
    const le = b[0] === 73, v = new DataView(b.buffer, b.byteOffset, b.byteLength), d = readIFD(b, v, le, v.getUint32(4, le));
    if (!d) { throw new Error("The file is damaged"); }
    const one = function (t, x) { return d[t] && d[t].length ? d[t][0] : x; }, w = one(256, 0), h = one(257, 0), spp = one(277, 1), bits = one(258, 1), pack = one(259, 1), photo = one(262, 1), planar = one(284, 1) === 2, pred = one(317, 1), fmt = one(339, 1), order = one(266, 1), extra = d[338] ? Array.from(d[338]) : [];
    if (!(w > 0 && h > 0) || w > 30000 || h > 30000 || w * h > 3e8) { throw new Error(w > 0 && h > 0 ? "The picture is too large" : "The file is damaged"); }
    if (spp < 1 || spp > 40 || ![1, 2, 4, 8, 16, 32].includes(bits) || ![1, 5, 7, 8, 32773, 32946].includes(pack) || ![0, 1, 2, 3, 5, 6].includes(photo) || (photo === 6 && pack !== 7) || (d[258] && Array.from(d[258]).some(function (x) { return x !== bits; }))) { throw new Error("This kind of TIFF file is not supported"); }
    const tiled = !!d[322], tw = tiled ? one(322, w) : w, th = tiled ? one(323, h) : Math.min(h, one(278, h) || h), at = d[tiled ? 324 : 273], size = d[tiled ? 325 : 279], across = tiled ? Math.ceil(w / tw) : 1, down = Math.ceil(h / th), planes = planar ? spp : 1, ch = planar ? 1 : spp;
    if (!at || tw < 1 || th < 1 || tw > 65536 || th > 65536) { throw new Error("The file is damaged"); }
    const deep = bits > 8, max = deep ? 65535 : 255, out = deep ? new Uint16Array(w * h * 4) : new Uint8ClampedArray(w * h * 4), base = photo === 2 || photo === 6 ? 3 : photo === 5 ? 4 : 1, alphaAt = spp > base && base + extra.findIndex(function (x) { return x === 1 || x === 2; }) >= base ? base + extra.findIndex(function (x) { return x === 1 || x === 2; }) : -1, assoc = alphaAt >= 0 && extra[alphaAt - base] === 1;
    const need = Math.max(base, alphaAt + 1), ink = photo === 5 ? (deep ? new Uint16Array(w * h * 4) : new Uint8Array(w * h * 4)) : null, pal = d[320];
    if (photo === 3 && (!pal || pal.length < 3 << bits)) { throw new Error("The file is damaged"); }
    if (alphaAt < 0) { for (let i = 3; i < out.length; i += 4) { out[i] = max; } }
    // 16 bit arrays cut off, 8 bit ones round by themselves
    const rnd = deep ? 0.5 : 0;
    const store = function (x, y, c, s) {
        const i = (y * w + x) * 4;
        if (ink) { if (c < 4) { ink[i + c] = s; } else if (c === alphaAt) { out[i + 3] = s; } return; }
        if (photo === 3) { if (c === 0) { const n = pal.length / 3; for (let k = 0; k < 3; k++) { out[i + k] = pal[n * k + s] >> 8; } } else if (c === alphaAt) { out[i + 3] = s; } return; }
        if (c === alphaAt) { out[i + 3] = s; return; }
        if (base === 1) { if (c === 0) { const g = photo === 0 ? max - s : s; out[i] = out[i + 1] = out[i + 2] = g; } return; }
        if (c < 3) { out[i + c] = s; }
    };
    for (let pl = 0; pl < planes; pl++) {
        if (pl >= need) { break; }
        for (let ty = 0; ty < down; ty++) {
            for (let tx = 0; tx < across; tx++) {
                const k = (pl * down + ty) * across + tx, p = at[k], rows = tiled ? th : Math.min(th, h - ty * th), row = Math.ceil(tw * ch * bits / 8), want = row * rows;
                if (p === undefined || p >= b.length) { continue; }
                let n = size && size[k] !== undefined ? size[k] : b.length - p;
                const part = b.subarray(p, Math.min(b.length, p + n));
                let c;
                if (pack === 7) {
                    if (!o.jpeg) { throw new Error("This kind of TIFF file is not supported"); }
                    // tables of their own in front of the picture
                    let j = part;
                    const t = d[347];
                    if (t && t.length > 4) { j = new Uint8Array(t.length - 2 + part.length - 2); j.set(t.subarray(0, t.length - 2)); j.set(part.subarray(2), t.length - 2); }
                    const q = await o.jpeg(j, photo === 2);
                    for (let y = 0; y < Math.min(q.h, rows, h - ty * th); y++) { for (let x = 0; x < Math.min(q.w, tw, w - tx * tw); x++) { const s = (y * q.w + x) * 4, i = ((ty * th + y) * w + tx * tw + x) * 4; out[i] = q.d[s]; out[i + 1] = q.d[s + 1]; out[i + 2] = q.d[s + 2]; } }
                    continue;
                }
                if (pack === 1) { c = part.length >= want ? part.slice(0, want) : (function () { const z = new Uint8Array(want); z.set(part); return z; })(); } else if (pack === 5) { c = unLZW(part, want); } else if (pack === 32773) { c = unPack(part, want); } else { const z = await inflate(part.slice(), want + 65536).catch(function () { return new Uint8Array(0); }); c = new Uint8Array(want); c.set(z.subarray(0, want)); }
                if (pred === 3 && bits === 32) { for (let y = 0; y < rows; y++) { const r = c.subarray(y * row, (y + 1) * row); for (let i = ch; i < row; i++) { r[i] += r[i - ch]; } const t = r.slice(), m = tw * ch; for (let i = 0; i < m; i++) { for (let q = 0; q < 4; q++) { r[i * 4 + (le ? 3 - q : q)] = t[q * m + i]; } } } }
                const cv = new DataView(c.buffer, c.byteOffset, c.byteLength);
                if (pred === 2) {
                    for (let y = 0; y < rows; y++) {
                        const s = y * row;
                        if (bits === 8) { for (let i = s + ch; i < s + row; i++) { c[i] += c[i - ch]; } } else if (bits === 16) { for (let i = s + ch * 2; i < s + row; i += 2) { cv.setUint16(i, cv.getUint16(i, le) + cv.getUint16(i - ch * 2, le), le); } } else if (bits === 32) { for (let i = s + ch * 4; i < s + row; i += 4) { cv.setUint32(i, cv.getUint32(i, le) + cv.getUint32(i - ch * 4, le), le); } }
                    }
                }
                for (let y = 0; y < rows; y++) {
                    const Y = ty * th + y;
                    if (Y >= h) { break; }
                    for (let x = 0; x < tw; x++) {
                        const X = tx * tw + x;
                        if (X >= w) { break; }
                        for (let q = 0; q < ch; q++) {
                            const cc = planar ? pl : q;
                            if (cc >= need) { break; }
                            const i = x * ch + q;
                            let s;
                            if (bits === 8) { s = c[y * row + i]; } else if (bits === 16) { s = cv.getUint16(y * row + i * 2, le); if (fmt === 3) { s = half(s) * max; } } else if (bits === 32) { s = fmt === 3 ? cv.getFloat32(y * row + i * 4, le) : cv.getUint32(y * row + i * 4, le) / 4294967295; if (fmt === 3 && cc !== alphaAt) { s = s <= 0.0031308 ? s * 12.92 : 1.055 * Math.pow(Math.min(s, 1), 1 / 2.4) - 0.055; } s = Math.max(0, Math.min(1, s || 0)) * max + rnd; } else { s = c[y * row + (i * bits >> 3)] >> 8 - bits - (i * bits & 7) & (1 << bits) - 1; if (photo !== 3) { s = s * 255 / ((1 << bits) - 1); } }
                            store(X, Y, cc, s);
                        }
                    }
                }
            }
        }
    }
    if (assoc) { for (let i = 0; i < out.length; i += 4) { const a = out[i + 3]; if (a && a < max) { for (let c = 0; c < 3; c++) { out[i + c] = Math.min(max, out[i + c] * max / a); } } } }
    if (ink) { for (let i = 0; i < out.length; i += 4) { const k = 1 - ink[i + 3] / max; for (let c = 0; c < 3; c++) { out[i + c] = (1 - ink[i + c] / max) * k * max + rnd; } } }
    let icc = d[34675] ? Uint8Array.from(d[34675]) : null;
    if (ink) { icc = null; }
    const unit = one(296, 2), res = one(282, 0);
    let r = { w: w, h: h, max: max, d: out, gray: base === 1 && photo !== 3, alpha: alphaAt >= 0, dpi: unit === 3 ? res * 2.54 : unit === 2 ? res : 0, icc: icc, note: ink ? "cmyk" : bits === 32 ? "float" : "", layers: d[37724] || null };
    if (order > 1 && order < 9) { r = Object.assign(r, turned(r, order)); }
    return r;
}
function half(v) { const e = v >> 10 & 31, m = v & 1023, s = v >> 15 ? -1 : 1; return s * (e === 0 ? m * Math.pow(2, -24) : e === 31 ? 1 : (1 + m / 1024) * Math.pow(2, e - 15)); }
// a picture stored turned or mirrored: values 1 to 8 as Exif has them
export function turned(p, o) {
    if (!(o > 1 && o < 9)) { return { w: p.w, h: p.h, d: p.d }; }
    const w = p.w, h = p.h, W = o > 4 ? h : w, H = o > 4 ? w : h, s = p.d, d = new s.constructor(s.length);
    for (let y = 0, i = 0; y < h; y++) { for (let x = 0; x < w; x++, i += 4) { const X = o === 2 || o === 3 ? w - 1 - x : o === 1 || o === 4 ? x : o === 5 || o === 8 ? y : h - 1 - y, Y = o === 3 || o === 4 ? h - 1 - y : o === 1 || o === 2 ? y : o === 5 || o === 6 ? x : w - 1 - x, q = (Y * W + X) * 4; d[q] = s[i]; d[q + 1] = s[i + 1]; d[q + 2] = s[i + 2]; d[q + 3] = s[i + 3]; } }
    return { w: W, h: H, d: d };
}

export async function writeTIFF(p, o) {
    o = o || {};
    const w = p.w, h = p.h, deep = p.max > 255, ch = (o.gray ? 1 : 3) + (o.alpha ? 1 : 0), sz = deep ? 2 : 1, row = w * ch * sz, per = Math.max(1, Math.min(h, Math.ceil(1048576 / row))), strips = [], zip = o.pack !== "none";
    for (let y = 0; y < h; y += per) {
        const n = Math.min(per, h - y), s = new Uint8Array(row * n), v = new DataView(s.buffer);
        for (let r = 0; r < n; r++) {
            const line = new Uint16Array(w * ch);
            for (let x = 0, i = (y + r) * w * 4, q = 0; x < w; x++, i += 4) { if (o.gray) { line[q++] = p.d[i]; } else { line[q++] = p.d[i]; line[q++] = p.d[i + 1]; line[q++] = p.d[i + 2]; } if (o.alpha) { line[q++] = p.d[i + 3]; } }
            for (let i = 0; i < line.length; i++) { const x = zip && i >= ch ? line[i] - line[i - ch] : line[i]; if (deep) { v.setUint16(r * row + i * 2, x, true); } else { s[r * row + i] = x; } }
        }
        strips.push(zip ? await deflate(s) : s);
    }
    const tags = [], add = function (t, type, l) { tags.push([t, type, l]); };
    add(256, 4, [w]); add(257, 4, [h]); add(258, 3, new Array(ch).fill(deep ? 16 : 8)); add(259, 3, [zip ? 8 : 1]); add(262, 3, [o.gray ? 1 : 2]); add(273, 4, strips.map(function () { return 0; })); add(274, 3, [1]); add(277, 3, [ch]); add(278, 4, [per]); add(279, 4, strips.map(function (s) { return s.length; })); add(282, 5, [o.dpi || 72]); add(283, 5, [o.dpi || 72]); add(284, 3, [1]); add(296, 3, [2]);
    if (zip) { add(317, 3, [2]); }
    if (o.alpha) { add(338, 3, [2]); }
    if (o.icc) { add(34675, 7, o.icc); }
    const S = { 3: 2, 4: 4, 5: 8, 7: 1 };
    let at = 8 + 2 + tags.length * 12 + 4;
    const place = tags.map(function (t) { const n = t[2].length * S[t[1]]; if (n <= 4) { return 0; } const q = at; at += n + (n & 1); return q; });
    const off = strips.map(function (s) { const q = at; at += s.length + (s.length & 1); return q; }), b = new Uint8Array(at), v = new DataView(b.buffer);
    tags.find(function (t) { return t[0] === 273; })[2] = off;
    b[0] = b[1] = 73; v.setUint16(2, 42, true); v.setUint32(4, 8, true); v.setUint16(8, tags.length, true);
    tags.forEach(function (t, i) {
        const q = 10 + i * 12;
        v.setUint16(q, t[0], true); v.setUint16(q + 2, t[1], true); v.setUint32(q + 4, t[2].length, true);
        let e = place[i] || q + 8;
        if (place[i]) { v.setUint32(q + 8, e, true); }
        if (t[1] === 7) { b.set(t[2], e); return; }
        t[2].forEach(function (x) { if (t[1] === 3) { v.setUint16(e, x, true); } else if (t[1] === 4) { v.setUint32(e, x, true); } else { v.setUint32(e, Math.round(x * 1000), true); v.setUint32(e + 4, 1000, true); } e += S[t[1]]; });
    });
    strips.forEach(function (s, i) { b.set(s, off[i]); });
    return b;
}
