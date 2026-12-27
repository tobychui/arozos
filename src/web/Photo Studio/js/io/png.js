/*
    Photo Studio - PNG files, read and written without a canvas, so 16 bit
    samples, colours under transparent pixels, resolution and profile stay

    readPNG(bytes)  -> { w, h, max, ch, d: RGBA samples, gray, dpi, icc, bits }
    writePNG({ w, h, max, d: RGBA samples }, { gray, alpha, dpi, icc, palette, inter }) -> bytes
*/

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
let crcs = null;
export function crc32(b, from, to, c) {
    if (!crcs) { crcs = new Uint32Array(256); for (let n = 0; n < 256; n++) { let q = n; for (let k = 0; k < 8; k++) { q = q & 1 ? 0xedb88320 ^ (q >>> 1) : q >>> 1; } crcs[n] = q >>> 0; } }
    c = (c === undefined ? 0 : c) ^ -1;
    for (let i = from || 0, e = to === undefined ? b.length : to; i < e; i++) { c = crcs[(c ^ b[i]) & 255] ^ (c >>> 8); }
    return (c ^ -1) >>> 0;
}
// bytes through a (de)compressor of the platform; limit stops a file that unpacks to far too much
export async function pump(bytes, stream, limit) {
    const w = stream.writable.getWriter(), r = stream.readable.getReader(), out = [];
    let n = 0;
    const feed = (async function () { for (let i = 0; i < bytes.length; i += 1 << 20) { await w.write(bytes.subarray(i, i + (1 << 20))); } await w.close(); })();
    feed.catch(function () { /* told by the reader */ });
    for (;;) { const q = await r.read(); if (q.done) { break; } n += q.value.length; if (limit && n > limit) { r.cancel().catch(function () { }); throw new Error("The file is damaged"); } out.push(q.value); }
    const all = new Uint8Array(n);
    let p = 0;
    out.forEach(function (c) { all.set(c, p); p += c.length; });
    return all;
}
export function inflate(b, limit) { return pump(b, new DecompressionStream("deflate"), limit); }
// raw: without the header and check sum, as ZIP wants it
export async function deflate(b, raw) { const z = await pump(b, new CompressionStream("deflate")); return raw ? z.subarray(2, z.length - 4) : z; }
// raw data gets a header; its missing check sum is what makes the stream fail at the end
export function inflateRaw(b, size) { const z = new Uint8Array(b.length + 2); z[0] = 0x78; z[1] = 0x9c; z.set(b, 2); return inflateSome(z, size); }
// as much as could be unpacked of a damaged or cut off stream
async function inflateSome(b, limit) {
    const s = new DecompressionStream("deflate"), w = s.writable.getWriter(), r = s.readable.getReader(), out = new Uint8Array(limit);
    let n = 0;
    (async function () { try { for (let i = 0; i < b.length; i += 65536) { await w.write(b.slice(i, i + 65536)); } await w.close(); } catch (e) { /* the reader ends too */ } })();
    try { for (;;) { const q = await r.read(); if (q.done) { break; } const c = q.value.subarray(0, limit - n); out.set(c, n); n += c.length; if (n >= limit) { r.cancel().catch(function () { }); break; } } } catch (e) { if (!n) { throw new Error("The file is damaged"); } }
    return out;
}

export function isPNG(b) { return b.length > 8 && SIG.every(function (v, i) { return b[i] === v; }); }
export async function readPNG(b) {
    if (!isPNG(b)) { throw new Error("This is not a PNG file"); }
    const V = new DataView(b.buffer, b.byteOffset, b.byteLength), dat = [];
    let p = 8, w = 0, h = 0, bits = 0, type = 0, inter = 0, pal = null, trns = null, dpi = 0, icc = null, srgb = false, gamma = 0;
    while (p + 12 <= b.length) {
        const n = V.getUint32(p), t = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), s = p + 8, e = Math.min(b.length, s + n);
        if (n > 0x7fffffff) { break; }
        if (t === "IHDR" && n >= 13) { w = V.getUint32(s); h = V.getUint32(s + 4); bits = b[s + 8]; type = b[s + 9]; inter = b[s + 12]; } else if (t === "PLTE") { pal = b.subarray(s, e); } else if (t === "tRNS") { trns = b.subarray(s, e); } else if (t === "IDAT") { dat.push(b.subarray(s, e)); } else if (t === "pHYs" && n >= 9) { if (b[s + 8] === 1) { dpi = V.getUint32(s) * 0.0254; } } else if (t === "sRGB") { srgb = true; } else if (t === "gAMA" && n >= 4) { gamma = V.getUint32(s) / 100000; } else if (t === "iCCP") { let i = s; while (i < e && b[i]) { i++; } if (i + 2 < e) { try { icc = await inflate(b.slice(i + 2, e), 1 << 24); } catch (x) { icc = null; } } } else if (t === "IEND") { break; }
        p = s + n + 4;
    }
    const chs = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
    if (!w || !h || !chs || ![1, 2, 4, 8, 16].includes(bits) || (type !== 0 && type !== 3 && bits < 8) || (type === 3 && (bits > 8 || !pal)) || !dat.length) { throw new Error("The file is damaged"); }
    if (w > 30000 || h > 30000 || w * h > 3e8) { throw new Error("The picture is too large"); }
    let len = 0;
    dat.forEach(function (d) { len += d.length; });
    const z = new Uint8Array(len);
    len = 0;
    dat.forEach(function (d) { z.set(d, len); len += d.length; });
    const passes = inter ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]], bpp = Math.max(1, bits * chs >> 3), rowOf = function (n) { return Math.ceil(n * bits * chs / 8); };
    let total = 0;
    passes.forEach(function (q) { const pw = Math.ceil((w - q[0]) / q[2]), ph = Math.ceil((h - q[1]) / q[3]); if (pw > 0 && ph > 0) { total += (rowOf(pw) + 1) * ph; } });
    const raw = await inflateSome(z, total), max = bits === 16 ? 65535 : 255, d = bits === 16 ? new Uint16Array(w * h * 4) : new Uint8ClampedArray(w * h * 4), full = type === 3 ? 1 : max / ((1 << Math.min(bits, 8)) - 1) / (bits === 16 ? 257 : 1);
    const key = trns && type === 0 && trns.length >= 2 ? [trns[0] << 8 | trns[1]] : trns && type === 2 && trns.length >= 6 ? [trns[0] << 8 | trns[1], trns[2] << 8 | trns[3], trns[4] << 8 | trns[5]] : null;
    let o = 0, clear = false;
    for (const q of passes) {
        const pw = Math.ceil((w - q[0]) / q[2]), ph = Math.ceil((h - q[1]) / q[3]);
        if (pw <= 0 || ph <= 0) { continue; }
        const row = rowOf(pw);
        let up = new Uint8Array(row), cur = new Uint8Array(row);
        for (let y = 0; y < ph; y++) {
            const f = raw[o++];
            for (let i = 0; i < row; i++) {
                const x = raw[o + i], a = i >= bpp ? cur[i - bpp] : 0, u = up[i];
                let v = x;
                if (f === 1) { v = x + a; } else if (f === 2) { v = x + u; } else if (f === 3) { v = x + (a + u >> 1); } else if (f === 4) { const c = i >= bpp ? up[i - bpp] : 0, g = a + u - c, pa = Math.abs(g - a), pb = Math.abs(g - u), pc = Math.abs(g - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? u : c); }
                cur[i] = v;
            }
            o += row;
            for (let x = 0; x < pw; x++) {
                const t = ((q[1] + y * q[3]) * w + q[0] + x * q[2]) * 4;
                let r, g, bl, a = max;
                if (bits === 16) {
                    const i = x * chs * 2;
                    r = cur[i] << 8 | cur[i + 1];
                    if (chs < 3) { g = bl = r; if (chs === 2) { a = cur[i + 2] << 8 | cur[i + 3]; } else if (key && r === key[0]) { a = 0; } } else { g = cur[i + 2] << 8 | cur[i + 3]; bl = cur[i + 4] << 8 | cur[i + 5]; if (chs === 4) { a = cur[i + 6] << 8 | cur[i + 7]; } else if (key && r === key[0] && g === key[1] && bl === key[2]) { a = 0; } }
                } else if (bits === 8) {
                    const i = x * chs;
                    r = cur[i];
                    if (type === 3) { const k = r * 3; if (trns && r < trns.length) { a = trns[r]; } r = pal[k] || 0; g = pal[k + 1] || 0; bl = pal[k + 2] || 0; } else if (chs < 3) { g = bl = r; if (chs === 2) { a = cur[i + 1]; } else if (key && r === key[0]) { a = 0; } } else { g = cur[i + 1]; bl = cur[i + 2]; if (chs === 4) { a = cur[i + 3]; } else if (key && r === key[0] && g === key[1] && bl === key[2]) { a = 0; } }
                } else {
                    const s = cur[x * bits >> 3] >> (8 - bits - (x * bits & 7)) & ((1 << bits) - 1);
                    if (type === 3) { const k = s * 3; if (trns && s < trns.length) { a = trns[s]; } r = pal[k] || 0; g = pal[k + 1] || 0; bl = pal[k + 2] || 0; } else { r = g = bl = s * full; if (key && s === key[0]) { a = 0; } }
                }
                d[t] = r; d[t + 1] = g; d[t + 2] = bl; d[t + 3] = a;
                if (a !== max) { clear = true; }
            }
            const s = up; up = cur; cur = s;
        }
    }
    return { w: w, h: h, max: max, d: d, gray: type === 0 || type === 4, alpha: clear, dpi: dpi, icc: icc, bits: bits, srgb: srgb, gamma: gamma };
}

export async function writePNG(p, o) {
    o = o || {};
    const w = p.w, h = p.h, deep = p.max > 255, pal = o.palette, ch = pal ? 1 : (o.gray ? 1 : 3) + (o.alpha ? 1 : 0), sz = deep && !pal ? 2 : 1, row = w * ch * sz, d = p.d, out = new Uint8Array((row + 1) * h);
    let prev = new Uint8Array(row), cur = new Uint8Array(row), t = new Uint8Array(row), best = new Uint8Array(row);
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * w * (pal ? 1 : 4), q = 0; x < w; x++) {
            if (pal) { cur[q++] = d[i++]; continue; }
            const v = o.gray ? [d[i], d[i + 3]] : null;
            for (let c = 0; c < ch; c++) { const s = v ? v[c] : d[i + c]; if (deep) { cur[q++] = s >> 8; cur[q++] = s; } else { cur[q++] = s; } }
            i += 4;
        }
        // the filter with the smallest differences
        const bpp = ch * sz;
        let bf = 0, bs = Infinity;
        for (let f = pal ? 0 : 1; f < (pal ? 1 : 5); f++) {
            let s = 0;
            for (let i = 0; i < row; i++) {
                const a = i >= bpp ? cur[i - bpp] : 0, u = prev[i];
                let v = cur[i];
                if (f === 1) { v -= a; } else if (f === 2) { v -= u; } else if (f === 3) { v -= a + u >> 1; } else if (f === 4) { const c = i >= bpp ? prev[i - bpp] : 0, g = a + u - c, pa = Math.abs(g - a), pb = Math.abs(g - u), pc = Math.abs(g - c); v -= pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
                v &= 255;
                t[i] = v;
                s += v < 128 ? v : 256 - v;
                if (s >= bs) { break; }
            }
            if (s < bs) { bs = s; bf = f; const k = best; best = t; t = k; }
        }
        out[y * (row + 1)] = bf;
        out.set(best, y * (row + 1) + 1);
        const k = prev; prev = cur; cur = k;
    }
    const parts = [new Uint8Array(SIG)], chunk = function (name, body) { const c = new Uint8Array(body.length + 12), v = new DataView(c.buffer); v.setUint32(0, body.length); for (let i = 0; i < 4; i++) { c[4 + i] = name.charCodeAt(i); } c.set(body, 8); v.setUint32(body.length + 8, crc32(c, 4, body.length + 8)); parts.push(c); };
    const head = new Uint8Array(13), hv = new DataView(head.buffer);
    hv.setUint32(0, w); hv.setUint32(4, h); head[8] = deep && !pal ? 16 : 8; head[9] = pal ? 3 : (o.gray ? 0 : 2) + (o.alpha ? 4 : 0);
    chunk("IHDR", head);
    if (o.icc) { const z = await deflate(o.icc), c = new Uint8Array(z.length + 9); c.set([73, 67, 67, 32, 80, 114, 111].slice(0, 7)); c.set(z, 9); chunk("iCCP", c); } else if (!o.plain) { chunk("sRGB", new Uint8Array([0])); }
    if (o.dpi) { const c = new Uint8Array(9), v = new DataView(c.buffer), n = Math.round(o.dpi / 0.0254); v.setUint32(0, n); v.setUint32(4, n); c[8] = 1; chunk("pHYs", c); }
    if (pal) { const c = new Uint8Array(pal.length * 3), a = new Uint8Array(pal.length); let last = 0; pal.forEach(function (q, i) { c[i * 3] = q[0]; c[i * 3 + 1] = q[1]; c[i * 3 + 2] = q[2]; a[i] = q[3] === undefined ? 255 : q[3]; if (a[i] < 255) { last = i + 1; } }); chunk("PLTE", c); if (last) { chunk("tRNS", a.subarray(0, last)); } }
    chunk("IDAT", await deflate(out));
    chunk("IEND", new Uint8Array(0));
    let n = 0;
    parts.forEach(function (q) { n += q.length; });
    const all = new Uint8Array(n);
    n = 0;
    parts.forEach(function (q) { all.set(q, n); n += q.length; });
    return all;
}
