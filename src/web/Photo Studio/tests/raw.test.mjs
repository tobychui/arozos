import { test, ok, eq, near } from "./check.mjs";
import { decode, info } from "../js/raw/ljpeg.js";
import { openRaw, previews } from "../js/raw/rawfile.js";
import * as K from "../js/raw/cook.js";
import * as L from "../js/raw/look.js";

/* a small writer for lossless JPEG: d holds w * h * n values */
function writeLJ(d, w, h, n, bits, pred) {
    const out = [], put = (...b) => out.push(...b), counts = new Array(16).fill(0), vals = [];
    // 17 codes of 5 bits
    counts[4] = 17; for (let i = 0; i <= 16; i++) { vals.push(i); }
    put(0xff, 0xd8, 0xff, 0xc4, 0, 19 + 17, 0, ...counts, ...vals, 0xff, 0xc3, 0, 8 + 3 * n, bits, h >> 8, h & 255, w >> 8, w & 255, n);
    for (let i = 0; i < n; i++) { put(i, 0x11, 0); }
    put(0xff, 0xda, 0, 6 + 2 * n, n); for (let i = 0; i < n; i++) { put(i, 0); } put(pred, 0, 0);
    let buf = 0, have = 0;
    const bit = (v, k) => { for (let i = k - 1; i >= 0; i--) { buf = buf << 1 | v >> i & 1; if (++have === 8) { put(buf); if (buf === 255) { put(0); } buf = have = 0; } } }, R = w * n;
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { for (let c = 0; c < n; c++) {
        const i = y * R + x * n + c, a = d[i - n], u = d[i - R], q = d[i - R - n];
        const p = !x ? (y ? u : 1 << bits - 1) : !y || pred === 1 ? a : [0, a, u, q, a + u - q, a + (u - q >> 1), u + (a - q >> 1), a + u >> 1][pred];
        let e = (d[i] - p << 16) >> 16; const s = e === -32768 ? 16 : e ? 32 - Math.clz32(Math.abs(e)) : 0; bit(s, 5); if (s && s < 16) { bit(e < 0 ? e + (1 << s) - 1 : e, s); }
    } } }
    while (have) { bit(1, 1); }
    put(0xff, 0xd9);
    return Uint8Array.from(out);
}
const noise = seed => () => (seed = Math.imul(seed ^ seed >>> 15, 2246822519) + 0x9e3779b9 | 0, (seed >>> 0) / 4294967296);

test("lossless JPEG in all predictors", () => {
    for (let pred = 1; pred <= 7; pred++) { for (const n of [1, 2, 4]) { const r = noise(pred * 10 + n), w = 23, h = 11, d = Uint16Array.from({ length: w * h * n }, (_, i) => r() < 0.05 ? r() * 16383 : 6000 + 3000 * Math.sin(i / 40) + r() * 90), b = writeLJ(d, w, h, n, 14, pred), o = decode(b, 0, b.length); eq(info(b, 0).w, w); eq([o.w, o.h, o.n, o.bits].join(), [w, h, n, 14].join()); ok(o.data.every((v, i) => v === d[i]), "values, predictor " + pred + " of " + n); } }
});
test("damaged lossless JPEG ends", () => {
    const r = noise(5), w = 40, h = 30, d = Uint16Array.from({ length: w * h }, () => r() * 4000), b = writeLJ(d, w, h, 1, 12, 1);
    for (let i = 0; i < 400; i++) { const c = b.slice(0, i % 3 ? b.length : Math.floor(r() * b.length)); for (let k = 0; k < 4; k++) { c[Math.floor(r() * c.length)] = r() * 256; } try { const o = decode(c, 0, c.length); ok(o.data.length === o.w * o.h * o.n); } catch (e) { ok(e instanceof Error); } }
});
// a DNG with one strip or tiles
function dng(o) {
    const w = o.w, h = o.h, ent = [], extra = [], LE = (v, n) => Array.from({ length: n }, (_, i) => v / Math.pow(256, i) & 255), at0 = 8, T = { short: [3, 2], long: [4, 4], byte: [1, 1], srat: [10, 8] };
    const add = (tag, type, vals) => ent.push([tag, T[type][0], vals.length, [].concat(...vals.map(v => type === "srat" ? LE(Math.round(v * 10000) >>> 0, 4).concat(LE(10000, 4)) : LE(v, T[type][1])))]);
    add(254, "long", [0]); add(256, "long", [w]); add(257, "long", [h]); add(258, "short", [o.bits || 16]); add(259, "short", [o.comp || 1]); add(262, "short", [32803]); add(277, "short", [1]); add(274, "short", [o.orient || 1]); add(33421, "short", [2, 2]); add(33422, "byte", [0, 1, 1, 2]); add(50706, "byte", [1, 4, 0, 0]); add(50714, "short", [o.black || 0]); add(50717, "long", [o.white || 65535]);
    if (o.tile) { add(322, "long", [o.tile]); add(323, "long", [o.tile]); }
    const size = o.parts.map(p => p.length), a = o.tile ? 324 : 273; add(a, "long", size.map(() => 0)); add(a + (o.tile ? 1 : 6), "long", size); if (!o.tile) { add(278, "long", [Math.ceil(h / size.length)]); }
    ent.sort((x, y) => x[0] - y[0]);
    let p = at0 + 2 + ent.length * 12 + 4; ent.forEach(e => { if (e[3].length > 4) { e[4] = p; p += e[3].length + e[3].length % 2; } }); const from = p, e0 = ent.find(e => e[0] === a); let q = from; e0[3] = [].concat(...size.map(s => { const v = LE(q, 4); q += s; return v; }));
    const out = new Uint8Array(q); out.set([73, 73, 42, 0, 8, 0, 0, 0]); out.set(LE(ent.length, 2), 8); ent.forEach((e, i) => { const z = 10 + i * 12; out.set(LE(e[0], 2).concat(LE(e[1], 2), LE(e[2], 4), e[4] ? LE(e[4], 4) : e[3]), z); if (e[4]) { out.set(e[3], e[4]); } }); q = from; o.parts.forEach(s => { out.set(s, q); q += s.length; });
    return out;
}
test("DNG: plain, packed and lossless tiles", async () => {
    const w = 48, h = 32, r = noise(3), d = Uint16Array.from({ length: w * h }, () => r() * 4095), raw16 = new Uint8Array(d.buffer.slice(0)), pack = new Uint8Array(w * h * 1.5);
    for (let i = 0, p = 0; i < d.length; i += 2) { pack[p++] = d[i] >> 4; pack[p++] = (d[i] & 15) << 4 | d[i + 1] >> 8; pack[p++] = d[i + 1] & 255; }
    const tiles = []; for (let y = 0; y < h; y += 16) { for (let x = 0; x < w; x += 16) { const t = new Uint16Array(256); for (let j = 0; j < 16; j++) { t.set(d.subarray((y + j) * w + x, (y + j) * w + x + 16), j * 16); } tiles.push(writeLJ(t, 8, 16, 2, 12, 1)); } }
    for (const [n, o] of [["plain", { parts: [raw16] }], ["packed", { bits: 12, parts: [pack] }], ["tiles", { bits: 12, comp: 7, tile: 16, parts: tiles }]]) { const q = await openRaw(dng(Object.assign({ w, h, white: 4095 }, o)), "a.dng"); ok(q.data, n + ": " + q.why); ok(q.data.every((v, i) => v === d[i]), n); eq(q.cfa.c.join(), "0,1,1,2"); eq(q.white, 4095); }
});
test("junk raw files end quickly", async () => {
    const r = noise(9), base = dng({ w: 48, h: 32, parts: [new Uint8Array(48 * 64)] }), t0 = Date.now();
    for (let i = 0; i < 300; i++) { const b = base.slice(0, i % 5 ? base.length : 20 + r() * base.length); for (let k = 0; k < 6; k++) { b[Math.floor(4 + r() * Math.min(260, b.length - 4))] = r() < 0.4 ? 255 : r() * 256; } const q = await openRaw(b, "x.nef").catch(e => e); ok(q); previews(b); }
    // every maker's reader with noise as its data
    const tag = (b, t, v, type) => { for (let i = 0; i < 40; i++) { const p = 10 + i * 12; if ((b[p] | b[p + 1] << 8) === t) { if (type) { b[p] = type & 255; b[p + 1] = type >> 8; } b[p + 8] = v & 255; b[p + 9] = v >> 8; b[p + 10] = v >> 16 & 255; b[p + 11] = 0; return; } } };
    for (const comp of [7, 8, 32767, 34713, 65535, 32769]) { for (const bits of [8, 12, 14, 16]) { const b = dng({ w: 64, h: 40, bits, comp, parts: [Uint8Array.from({ length: 3000 }, () => r() * 256)] }); tag(b, 50706, 0, 50000); const q = await openRaw(b, "x.arw"); ok(q.data || q.why); } }
    for (const m of ["FUJIFILMCCD-RAW 0201", "IIU\0\x18\0\0\0", "MMOR", "IIRO\x08\0\0\0"]) { const b = Uint8Array.from({ length: 5000 }, () => r() * 256); for (let i = 0; i < m.length; i++) { b[i] = m.charCodeAt(i); } const q = await openRaw(b, "x.raf"); ok(!q.data || q.w); }
    ok(Date.now() - t0 < 8000, "time");
});
// a soft scene through a pattern and back
function scene(w, h) { const o = [0, 1, 2].map(() => new Float32Array(w * h)); for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const i = y * w + x, e = x * 0.8 + y * 0.5 > w * 0.6 ? 0.25 : 0; o[0][i] = 0.3 + 0.2 * Math.sin(x / 9) + e; o[1][i] = 0.35 + 0.15 * Math.sin(x / 9 + y / 14) + e; o[2][i] = 0.3 + 0.15 * Math.cos(y / 8) + e * 0.6; } } return o; }
function through(cfa, n) {
    const w = 96, h = 84, s = scene(w, h), d = new Uint16Array(w * h);
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { d[y * w + x] = 200 + s[cfa[(y % n) * n + x % n]][y * w + x] * 15000; } }
    const go = (from, to, top, end) => K.band({ w, h: end - top, top, from, to, x0: 6, x1: w - 6, cfa: { n, c: cfa }, black: [200, 200, 200, 200], white: 15200, mul: [1, 1, 1], d: d.subarray(top * w, end * w), gains: [] }), o = go(12, 72, 0, h), two = [go(12, 40, 4, 48), go(40, 72, 32, 80)];
    let e = 0, k = 0;
    for (let y = 12; y < 72; y++) { for (let x = 6; x < w - 6; x++) { for (let c = 0; c < 3; c++, k++) { e += Math.abs(o[k] / 65535 - s[c][y * w + x]); } } }
    return [e / k, two[0].every((v, i) => v === o[i]) && two[1].every((v, i) => v === o[two[0].length + i])];
}
test("missing colors are filled in", () => {
    for (const c of [[0, 1, 1, 2], [1, 0, 2, 1], [1, 2, 0, 1], [2, 1, 1, 0]]) { const [e, same] = through(c, 2); ok(e < 0.004, "error " + e); ok(same, "bands fit together"); }
    const X = "GBGGRGRGRBGBGBGGRGGRGGBGBGBRGRGRGGBG".split("").map(c => "RGB".indexOf(c)), [e, same] = through(X, 6); ok(e < 0.02, "error of 6 x 6: " + e); ok(same, "bands of 6 x 6");
});
test("light in kelvin and back", () => { for (const t of [2200, 3200, 5000, 6500, 10000, 25000]) { for (const g of [-80, 0, 45]) { const k = K.kelvinOf(K.lightOf(t, g)); near(k.t / t, 1, 0.002); near(k.tint, g, 0.2); } } const cam = { matrix: K.USUAL, day: [0.4, 1, 0.6] }, n = K.neutralOf(cam, 4300, 12), k = K.lightFrom(cam, n); near(k.t, 4300, 10); near(k.tint, 12, 0.3); });
test("color matrix found from a preview", () => {
    const M = [[1.9, -0.7, -0.2], [-0.25, 1.6, -0.35], [0, -0.6, 1.6]], inv = K.inv3(M), r = noise(77), n = 3000, N = [0.4, 1, 0.55], cam = [0, 1, 2, 3].map(() => new Float32Array(n)), pv = [0, 1, 2].map(() => new Float32Array(n));
    for (let i = 0; i < n; i++) { const l = 0.05 + r() * 0.5, q = i % 3 ? [l * (0.6 + r() * 0.8), l * (0.6 + r() * 0.8), l * (0.6 + r() * 0.8)] : [l, l, l], c = K.apply3(inv, q).map((v, k) => v * N[k] * 0.5); [c[0], c[1], c[1], c[2]].forEach((v, k) => { cam[k][i] = v; }); q.forEach((v, k) => { pv[k][i] = Math.pow(v, 0.8); }); }
    const o = K.calibrate(cam, pv, {});
    eq(o.cfa.join(), "0,1,1,2"); near(o.neutral[0], N[0], 0.02); near(o.neutral[2], N[2], 0.02); o.matrix.forEach((row, i) => { row.forEach((v, j) => near(v, M[i][j], 0.3)); near(row[0] + row[1] + row[2], 1, 1e-9); });
});
test("settings from outside are made safe", () => {
    const p = L.tidy({ exposure: "x", contrast: 1e99, wb: 5, hue: [1, 2], pts: { rgb: [[0, 0]], r: "no", g: [[300, -5], [0, 9]] }, crop: { x: 0, y: 0, w: -1, h: 1 }, split: null, other: 1, gray: 1 }, true), f = L.fresh(true);
    eq(p.exposure, 0); eq(p.contrast, 1e5); eq(p.wb, "shot"); eq(p.hue.join(), f.hue.join()); eq(p.pts.rgb.length, 2); eq(JSON.stringify(p.pts.g), "[[0,9],[255,0]]"); eq(p.crop, null); eq(p.split.bal, 0); eq(p.gray, true); ok(!("other" in p));
    const t = L.tones(f, true); ok(t.every(v => v >= 0 && v <= 1)); for (let i = 1; i < L.SIZE; i++) { ok(t[i * 4] >= t[i * 4 - 4] - 1e-6, "rising"); }
});
test("frames, turns and mirrors", () => {
    const pic = { w: 600, h: 400, turn: 1, flip: false }, p = Object.assign(L.fresh(true), { turn: 0, crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 } }), f = L.frame(pic, p);
    eq([f.s.w, f.s.h, f.w, f.h].join(), "400,600,200,300");
    // the upper left corner of the turned picture is the lower left one of the sensor
    const g = L.geometry(pic, L.frame(pic, Object.assign({}, p, { crop: null }))), at = (x, y) => [g.cx + g.m[0] * (x - g.w / 2) + g.m[1] * (y - g.h / 2), g.cy + g.m[2] * (x - g.w / 2) + g.m[3] * (y - g.h / 2)].map(Math.round).join();
    eq(at(0, 0), "0,400"); eq(at(400, 0), "0,0"); eq(at(0, 600), "600,400");
    let q = p; for (let i = 0; i < 4; i++) { q = L.turned(q, true); } near(q.crop.x, 0.1, 1e-9); near(q.crop.y, 0.2, 1e-9); eq(q.turn, 0);
    const s = L.inside({ cx: 200, cy: 300, w: 400, h: 600, angle: 10, s: { w: 400, h: 600 } }), a = Math.PI / 18; near(s.w / s.h, 2 / 3, 1e-9); ok(s.w * Math.cos(a) + s.h * Math.sin(a) <= 400.001);
});
