/*
    Photo Studio - reading and writing binary files (big endian unless le is set)

    A Reader never reads past its end: it throws, which the file readers turn
    into "this file is damaged".
*/

export class Reader {
    constructor(buf, from, to) {
        const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
        this.u = u; this.v = new DataView(u.buffer, u.byteOffset, u.byteLength); this.p = from || 0; this.end = to === undefined ? u.length : to; this.le = false;
        if (this.end > u.length || this.p > this.end || this.p < 0) { throw new Error("file ends early"); }
    }
    need(n) { if (!(n >= 0) || n > this.end - this.p) { throw new Error("file ends early"); } }
    get left() { return this.end - this.p; }
    u8() { this.need(1); return this.u[this.p++]; }
    i8() { this.need(1); return this.v.getInt8(this.p++); }
    u16() { this.need(2); const r = this.v.getUint16(this.p, this.le); this.p += 2; return r; }
    i16() { this.need(2); const r = this.v.getInt16(this.p, this.le); this.p += 2; return r; }
    u32() { this.need(4); const r = this.v.getUint32(this.p, this.le); this.p += 4; return r; }
    i32() { this.need(4); const r = this.v.getInt32(this.p, this.le); this.p += 4; return r; }
    u64() { const a = this.u32(), b = this.u32(); return this.le ? b * 4294967296 + a : a * 4294967296 + b; }
    f32() { this.need(4); const r = this.v.getFloat32(this.p, this.le); this.p += 4; return r; }
    f64() { this.need(8); const r = this.v.getFloat64(this.p, this.le); this.p += 8; return r; }
    skip(n) { this.need(n); this.p += n; }
    bytes(n) { this.need(n); const r = this.u.subarray(this.p, this.p + n); this.p += n; return r; }
    text(n) { const b = this.bytes(n); let s = ""; for (let i = 0; i < b.length; i++) { s += String.fromCharCode(b[i]); } return s; }
    // u32 count of UTF-16 units
    uni() { const n = this.u32(); this.need(n * 2); let s = ""; for (let i = 0; i < n; i++) { s += String.fromCharCode(this.u16()); } return s.replace(/\0+$/, ""); }
    // length byte and text, the whole padded
    pascal(pad) { const n = this.u8(), s = this.text(n), rest = (n + 1) % (pad || 1); if (rest) { this.skip(Math.min(this.left, pad - rest)); } return s; }
    part(n) { this.need(n); const r = new Reader(this.u, this.p, this.p + n); r.le = this.le; this.p += n; return r; }
}

export class Writer {
    constructor(n) { this.u = new Uint8Array(n || 4096); this.v = new DataView(this.u.buffer); this.p = 0; this.le = false; }
    room(n) { if (this.p + n <= this.u.length) { return; } let m = this.u.length * 2; while (m < this.p + n) { m *= 2; } const u = new Uint8Array(m); u.set(this.u.subarray(0, this.p)); this.u = u; this.v = new DataView(u.buffer); }
    u8(x) { this.room(1); this.u[this.p++] = x; return this; }
    u16(x) { this.room(2); this.v.setUint16(this.p, x, this.le); this.p += 2; return this; }
    i16(x) { this.room(2); this.v.setInt16(this.p, x, this.le); this.p += 2; return this; }
    u32(x) { this.room(4); this.v.setUint32(this.p, x, this.le); this.p += 4; return this; }
    i32(x) { this.room(4); this.v.setInt32(this.p, x, this.le); this.p += 4; return this; }
    u64(x) { const h = Math.floor(x / 4294967296), l = x >>> 0; return this.le ? this.u32(l).u32(h) : this.u32(h).u32(l); }
    f32(x) { this.room(4); this.v.setFloat32(this.p, x, this.le); this.p += 4; return this; }
    f64(x) { this.room(8); this.v.setFloat64(this.p, x, this.le); this.p += 8; return this; }
    bytes(b) { this.room(b.length); this.u.set(b, this.p); this.p += b.length; return this; }
    zeros(n) { this.room(n); this.u.fill(0, this.p, this.p + n); this.p += n; return this; }
    text(s) { this.room(s.length); for (let i = 0; i < s.length; i++) { this.u[this.p++] = s.charCodeAt(i) & 255; } return this; }
    uni(s, end) { const t = end === false ? s : s + "\0"; this.u32(t.length); for (let i = 0; i < t.length; i++) { this.u16(t.charCodeAt(i)); } return this; }
    pascal(s, pad) { const n = Math.min(255, s.length), from = this.p; this.u8(n); for (let i = 0; i < n; i++) { const c = s.charCodeAt(i); this.u8(c > 255 ? 63 : c); } return this.pad(pad || 1, from); }
    pad(n, from) { while ((this.p - (from || 0)) % n) { this.u8(0); } return this; }
    // a length in front of what fn writes; o: { big: 64 bit, pad: what the length is rounded to, inside: count the padding }
    sized(fn, o) { o = o || {}; const at = this.p; if (o.big) { this.u64(0); } else { this.u32(0); } const s = this.p; fn(this); if (o.inside && o.pad) { this.pad(o.pad, s); } const n = this.p - s, q = this.p; this.p = at; if (o.big) { this.u64(n); } else { this.u32(n); } this.p = q; if (!o.inside && o.pad) { this.pad(o.pad, s); } return this; }
    done() { return this.u.slice(0, this.p); }
}

/* ---------- compression ---------- */

async function pipe(data, stream) {
    const w = stream.writable.getWriter(), r = stream.readable.getReader(), out = [];
    let n = 0, err = null;
    w.write(data).catch(function () { }); w.close().catch(function () { });
    // what came out before an error is kept: some files have a broken end
    try { for (;;) { const q = await r.read(); if (q.done) { break; } out.push(q.value); n += q.value.length; if (n > 0x7fffffff) { throw new Error("too big"); } } } catch (e) { err = e; }
    if (err && !n) { throw err; }
    const o = new Uint8Array(n);
    let p = 0;
    out.forEach(function (c) { o.set(c, p); p += c.length; });
    return o;
}
export function inflate(d, raw) { return pipe(d, new DecompressionStream(raw ? "deflate-raw" : "deflate")); }
export function deflate(d, raw) { return pipe(d, new CompressionStream(raw ? "deflate-raw" : "deflate")); }

// PackBits: one row
export function unpackRow(s, p, end, o, q, n) {
    const stop = q + n;
    while (q < stop && p < end) {
        const c = s[p++];
        if (c < 128) { let k = Math.min(c + 1, stop - q, end - p); o.set(s.subarray(p, p + k), q); p += c + 1; q += k; } else if (c > 128) { const k = Math.min(257 - c, stop - q); o.fill(s[p++], q, q + k); q += k; }
    }
    return p;
}
export function packRow(s, p, n, o, q) {
    const end = p + n;
    while (p < end) {
        let r = 1;
        while (r < 128 && p + r < end && s[p + r] === s[p]) { r++; }
        if (r > 2 || (r === 2 && p + 2 >= end)) { o[q++] = 257 - r; o[q++] = s[p]; p += r; continue; }
        let k = p;
        while (k < end && k - p < 128 && !(k + 2 < end && s[k] === s[k + 1] && s[k] === s[k + 2])) { k++; }
        o[q++] = k - p - 1;
        while (p < k) { o[q++] = s[p++]; }
    }
    return q;
}

const T = (function () { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) { c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } t[i] = c >>> 0; } return t; })();
export function crc32(d, from, to, c) { c = (c === undefined ? 0 : c) ^ -1; for (let i = from || 0, n = to === undefined ? d.length : to; i < n; i++) { c = T[(c ^ d[i]) & 255] ^ (c >>> 8); } return (c ^ -1) >>> 0; }
