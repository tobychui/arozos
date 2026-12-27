/*
    Photo Studio - ZIP archives, as far as OpenRaster files need them

    readZip(bytes)  -> { name: async () => bytes }
    writeZip([[name, bytes, pack], ...]) -> bytes
*/
import { crc32, inflateRaw, deflate } from "./png.js";

export function readZip(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), files = {}, text = new TextDecoder();
    let e = b.length - 22;
    while (e >= 0 && e > b.length - 66000 && v.getUint32(e, true) !== 0x06054b50) { e--; }
    if (e < 0 || v.getUint32(e, true) !== 0x06054b50) { throw new Error("The file is damaged"); }
    const n = v.getUint16(e + 10, true);
    let p = v.getUint32(e + 16, true);
    for (let i = 0; i < n && p + 46 <= b.length && v.getUint32(p, true) === 0x02014b50; i++) {
        const how = v.getUint16(p + 10, true), packed = v.getUint32(p + 20, true), size = v.getUint32(p + 24, true), nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), at = v.getUint32(p + 42, true), name = text.decode(b.subarray(p + 46, p + 46 + nl));
        files[name] = async function () {
            if (at + 30 > b.length || v.getUint32(at, true) !== 0x04034b50) { throw new Error("The file is damaged"); }
            const s = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true), d = b.subarray(s, Math.min(b.length, s + packed));
            if (size > 1.5e9) { throw new Error("The picture is too large"); }
            if (how === 0) { return d; }
            if (how === 8) { return inflateRaw(d, size); }
            throw new Error("The file is damaged");
        };
        p += 46 + nl + xl + cl;
    }
    return files;
}
export async function writeZip(list) {
    const parts = [], dir = [], enc = new TextEncoder();
    let at = 0;
    for (const f of list) {
        const name = enc.encode(f[0]), z = f[2] ? await deflate(f[1], true) : f[1], c = crc32(f[1]), h = new Uint8Array(30 + name.length), v = new DataView(h.buffer), d = new Uint8Array(46 + name.length), w = new DataView(d.buffer);
        v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x800, true); v.setUint16(8, f[2] ? 8 : 0, true); v.setUint16(12, 33, true); v.setUint32(14, c, true); v.setUint32(18, z.length, true); v.setUint32(22, f[1].length, true); v.setUint16(26, name.length, true); h.set(name, 30);
        w.setUint32(0, 0x02014b50, true); w.setUint16(4, 20, true); w.setUint16(6, 20, true); w.setUint16(8, 0x800, true); w.setUint16(10, f[2] ? 8 : 0, true); w.setUint16(14, 33, true); w.setUint32(16, c, true); w.setUint32(20, z.length, true); w.setUint32(24, f[1].length, true); w.setUint16(28, name.length, true); w.setUint32(42, at, true); d.set(name, 46);
        parts.push(h, z); dir.push(d); at += h.length + z.length;
    }
    let n = 0;
    dir.forEach(function (d) { n += d.length; });
    const e = new Uint8Array(22), v = new DataView(e.buffer);
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, list.length, true); v.setUint16(10, list.length, true); v.setUint32(12, n, true); v.setUint32(16, at, true);
    const all = new Uint8Array(at + n + 22);
    let p = 0;
    parts.concat(dir, [e]).forEach(function (q) { all.set(q, p); p += q.length; });
    return all;
}
