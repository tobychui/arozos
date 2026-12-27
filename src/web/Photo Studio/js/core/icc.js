/*
    Photo Studio - colour profiles made of a matrix and curves (wide RGB spaces,
    Display P3, ProPhoto and the like), which is what RGB pictures carry

    readProfile(bytes) -> null, or { name, srgb, space, m, curves }
        m       3x3, linear profile colour -> linear sRGB
        curves  three tables of 1024, value -> light, 0..1
    toSRGB(d, max, profile) changes RGBA samples in place
*/

const XYZ_SRGB = [3.1338561, -1.6168667, -0.4906146, -0.9787684, 1.9161415, 0.0334540, 0.0719453, -0.2289914, 1.4052427];
const N = 1024;
export const srgbOut = function (v) { return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; };
export const srgbIn = function (v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };

export function readProfile(b) {
    if (!b || b.length < 132) { return null; }
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), str = function (p, n) { let s = ""; for (let i = 0; i < n && p + i < b.length; i++) { s += String.fromCharCode(b[p + i]); } return s; }, tags = {}, n = Math.min(100, v.getUint32(128)), space = str(16, 4);
    for (let i = 0; i < n && 144 + i * 12 <= b.length; i++) { const at = v.getUint32(136 + i * 12), size = v.getUint32(140 + i * 12); if (at + size <= b.length && size >= 8) { tags[str(132 + i * 12, 4)] = [at, size]; } }
    const o = { name: "", space: space.trim(), srgb: false, m: null, curves: null };
    if (tags.desc) { const p = tags.desc[0]; if (str(p, 4) === "desc" && p + 12 <= b.length) { o.name = str(p + 12, Math.min(100, v.getUint32(p + 8) - 1)); } else if (str(p, 4) === "mluc" && p + 28 <= b.length) { const l = v.getUint32(p + 20), at = p + v.getUint32(p + 24); for (let i = 0; i + 1 < l && at + i + 1 < b.length && i < 200; i += 2) { o.name += String.fromCharCode(v.getUint16(at + i)); } } }
    o.name = o.name.replace(/[\u0000-\u001f]/g, "");
    if (space !== "RGB " || !tags.rXYZ || !tags.gXYZ || !tags.bXYZ || !tags.rTRC || tags.A2B0 && !tags.rTRC) { return o; }
    const xyz = ["rXYZ", "gXYZ", "bXYZ"].map(function (t) { const p = tags[t][0]; return p + 20 <= b.length ? [v.getInt32(p + 8) / 65536, v.getInt32(p + 12) / 65536, v.getInt32(p + 16) / 65536] : [0, 0, 0]; });
    o.m = [0, 1, 2].reduce(function (l, r) { return l.concat([0, 1, 2].map(function (c) { return XYZ_SRGB[r * 3] * xyz[c][0] + XYZ_SRGB[r * 3 + 1] * xyz[c][1] + XYZ_SRGB[r * 3 + 2] * xyz[c][2]; })); }, []);
    o.curves = ["rTRC", "gTRC", "bTRC"].map(function (t) { return curve(b, v, str, tags[t] || tags.rTRC); });
    if (o.curves.some(function (c) { return !c; })) { o.m = o.curves = null; return o; }
    // close enough to sRGB that nothing would be seen?
    let far = 0;
    [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0.5], [0.2, 0.6, 0.4]].forEach(function (c) { const q = convert(o, c); for (let i = 0; i < 3; i++) { far = Math.max(far, Math.abs(q[i] - c[i])); } });
    o.srgb = far < 0.012;
    return o;
}
function curve(b, v, str, tag) {
    const p = tag[0], end = tag[0] + tag[1], out = new Float32Array(N), type = str(p, 4);
    if (type === "curv" && p + 12 <= end) {
        const n = v.getUint32(p + 8);
        if (n === 0) { for (let i = 0; i < N; i++) { out[i] = i / (N - 1); } return out; }
        if (n === 1) { const g = v.getUint16(p + 12) / 256; for (let i = 0; i < N; i++) { out[i] = Math.pow(i / (N - 1), g); } return out; }
        if (p + 12 + n * 2 > b.length) { return null; }
        for (let i = 0; i < N; i++) { const x = i / (N - 1) * (n - 1), k = Math.min(n - 2, x | 0), f = x - k; out[i] = (v.getUint16(p + 12 + k * 2) * (1 - f) + v.getUint16(p + 14 + k * 2) * f) / 65535; }
        return out;
    }
    if (type === "para" && p + 16 <= end) {
        const k = v.getUint16(p + 8), cnt = [1, 3, 4, 5, 7][k];
        if (!cnt || p + 12 + cnt * 4 > b.length) { return null; }
        const a = [];
        for (let i = 0; i < cnt; i++) { a.push(v.getInt32(p + 12 + i * 4) / 65536); }
        const g = a[0], A = k ? a[1] : 1, B = k ? a[2] : 0, C = k > 2 ? a[3] : k === 2 ? a[3] : 0, D = k > 2 ? a[4] : -B / A, E = k === 4 ? a[5] : k === 2 ? a[3] : 0, F = k === 4 ? a[6] : 0;
        for (let i = 0; i < N; i++) { const x = i / (N - 1); out[i] = Math.max(0, Math.min(1, k === 0 ? Math.pow(x, g) : x >= D ? Math.pow(Math.max(0, A * x + B), g) + E : k > 2 ? C * x + F : k === 2 ? C : 0)); }
        return out;
    }
    return null;
}
const look = function (c, x) { const y = Math.max(0, Math.min(1, x)) * (N - 1), k = Math.min(N - 2, y | 0); return c[k] + (c[k + 1] - c[k]) * (y - k); };
export function convert(p, c) { const l = [look(p.curves[0], c[0]), look(p.curves[1], c[1]), look(p.curves[2], c[2])], m = p.m; return [0, 1, 2].map(function (r) { return srgbOut(Math.max(0, Math.min(1, m[r * 3] * l[0] + m[r * 3 + 1] * l[1] + m[r * 3 + 2] * l[2]))); }); }
// the profile of a document when its colours have to be converted to be seen right, else null
const KNOWN = new WeakMap();
export function wide(icc) {
    if (!icc) { return null; }
    if (!KNOWN.has(icc)) { let p = null; try { p = readProfile(icc); } catch (e) { p = null; } KNOWN.set(icc, p && p.m && !p.srgb ? p : null); }
    return KNOWN.get(icc);
}
export function toSRGB(d, max, p) {
    if (!p || !p.m || p.srgb) { return d; }
    const T = 4096, enc = new Float32Array(T + 1), M = p.m, half = max > 255 ? 0.5 : 0, lin = max === 255 ? p.curves.map(function (c) { const t = new Float32Array(256); for (let i = 0; i < 256; i++) { t[i] = look(c, i / 255); } return t; }) : null;
    for (let i = 0; i <= T; i++) { enc[i] = srgbOut(i / T) * max; }
    const out = function (v) { v = v < 0 ? 0 : v > 1 ? 1 : v; if (v < 0.01) { return srgbOut(v) * max + half; } const x = v * T, k = x | 0; return (k < T ? enc[k] + (enc[k + 1] - enc[k]) * (x - k) : enc[T]) + half; };
    for (let i = 0; i < d.length; i += 4) {
        const r = lin ? lin[0][d[i]] : look(p.curves[0], d[i] / max), g = lin ? lin[1][d[i + 1]] : look(p.curves[1], d[i + 1] / max), b = lin ? lin[2][d[i + 2]] : look(p.curves[2], d[i + 2] / max);
        d[i] = out(M[0] * r + M[1] * g + M[2] * b); d[i + 1] = out(M[3] * r + M[4] * g + M[5] * b); d[i + 2] = out(M[6] * r + M[7] * g + M[8] * b);
    }
    return d;
}
