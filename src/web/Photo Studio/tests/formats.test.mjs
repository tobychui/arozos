import { test, ok, eq, near } from "./check.mjs";
import { readPNG, writePNG } from "../js/io/png.js";
import { readTIFF, writeTIFF, turned } from "../js/io/tiff.js";
import { quantize, writeGIF, writeBMP, dressJPEG, jpegInfo, readTGA } from "../js/io/small.js";
import { readZip, writeZip } from "../js/io/zip.js";
import { readORA, writeORA } from "../js/io/ora.js";
import { layer, document as makeDoc } from "../js/core/model.js";
import { Raster } from "../js/core/raster.js";

function pic(w, h, max, clear) { const d = max > 255 ? new Uint16Array(w * h * 4) : new Uint8ClampedArray(w * h * 4); for (let i = 0; i < d.length; i++) { d[i] = (i * 7919 + (i >> 3) * 31) % (max + 1); } if (!clear) { for (let i = 3; i < d.length; i += 4) { d[i] = max; } } return { w, h, max, d }; }
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

test("PNG keeps every sample at 8 and 16 bit", async () => {
    for (const max of [255, 65535]) { for (const alpha of [true, false]) { const p = pic(37, 23, max, alpha), q = await readPNG(await writePNG(p, { alpha, dpi: 300, icc: new Uint8Array(500).fill(7) })); ok(same(p.d, q.d), "samples " + max + alpha); near(q.dpi, 300, 0.1); eq(q.icc.length, 500); eq(q.max, max); } }
});
test("PNG with a palette", async () => { const d = new Uint8Array([0, 1, 2, 1]), q = await readPNG(await writePNG({ w: 2, h: 2, d }, { palette: [[1, 2, 3], [4, 5, 6], [7, 8, 9, 0]] })); eq(Array.from(q.d), [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 0, 4, 5, 6, 255]); });
test("TIFF keeps every sample", async () => {
    for (const max of [255, 65535]) { for (const pack of ["zip", "none"]) { const p = pic(41, 29, max, true), q = await readTIFF(await writeTIFF(p, { alpha: true, dpi: 240, pack })); ok(same(p.d, q.d), "samples " + max + pack); near(q.dpi, 240, 0.01); } }
    const g = pic(9, 5, 255), q = await readTIFF(await writeTIFF(g, { gray: true })); eq(q.gray, true); eq(q.d[4], g.d[4]);
});
test("pictures stored turned come out upright", () => { const p = { w: 3, h: 2, d: new Uint8ClampedArray(24) }; for (let i = 0; i < 6; i++) { p.d[i * 4] = i; } const r = turned(p, 6); eq([r.w, r.h], [2, 3]); eq([0, 1, 2, 3, 4, 5].map((i) => r.d[i * 4]), [3, 0, 4, 1, 5, 2]); const l = turned(p, 8); eq([0, 1, 2, 3, 4, 5].map((i) => l.d[i * 4]), [2, 5, 1, 4, 0, 3]); });
test("few colours stay exact, many are reduced", () => { const p = pic(64, 64, 255), q = quantize(p.d, 64, 64, 32, {}); ok(q.pal.length <= 32); const d = new Uint8ClampedArray(64).fill(255); d[0] = 10; d[5] = 20; const e = quantize(d, 4, 4, 8, {}); eq(e.pal[e.d[0]].slice(0, 3), [10, 255, 255]); eq(e.pal[e.d[1]].slice(0, 3), [255, 20, 255]); });
test("GIF and BMP have sound headers", () => { const p = pic(300, 200, 255), q = quantize(p.d, 300, 200, 256, { dither: 1 }), g = writeGIF({ w: 300, h: 200, pal: q.pal, d: q.d }); eq(String.fromCharCode(...g.subarray(0, 6)), "GIF89a"); eq(g[g.length - 1], 0x3b); const b = writeBMP(p, {}); eq(new DataView(b.buffer).getUint32(2, true), b.length); });
test("JPEG headers", () => { const j = dressJPEG(new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 192, 0, 11, 8, 0, 5, 0, 9, 1, 1, 17, 0, 255, 217]), { dpi: 300, icc: new Uint8Array(70000).fill(3) }), i = jpegInfo(j); eq([i.w, i.h, i.dpi, i.icc.length], [9, 5, 300, 70000]); });
test("OpenRaster there and back", async () => {
    const a = pic(20, 10, 255, true), l = layer("pixel", { name: "A <1> & \"b\"", r: Raster.fromRect(4, 255, 0, 0, 20, 10, a.d), x: 3, y: -2, op: 0.5, mode: "scrn" }), g = layer("group", { name: "G", kids: [l], mode: "pass" }), st = makeDoc({ w: 30, h: 20, max: 255, layers: [g], active: [l.id] });
    const px = (q) => { const b = q.r.bounds(); return { w: b.w, h: b.h, max: 255, d: q.r.readRect(b.x, b.y, b.w, b.h), x: b.x + q.x, y: b.y + q.y }; }, f = await writeORA(st, pic(30, 20, 255), pic(3, 2, 255), px), s = await readORA(f.data), k = s.layers[0].kids[0];
    eq(k.name, l.name); eq(k.mode, "scrn"); near(k.op, 0.5, 0.001); eq(s.layers[0].mode, "pass"); eq(k.r.pixel(3 - k.x, 3 - k.y), l.r.pixel(0, 5));
});
test("Targa: plain, packed, palette, both directions", () => {
    const px = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [9, 8, 7]], head = (kind, map, bits, how, pal) => [0, map, kind, 0, 0, map ? pal.length / 3 : 0, 0, map ? 24 : 0, 0, 0, 0, 0, 2, 0, 2, 0, bits, how], bgr = px.map(p => [p[2], p[1], p[0]]), want = px.map(p => p.concat(255)).flat();
    const down = [2, 3, 0, 1], one = (b, t) => ok(same(Array.from(readTGA(Uint8Array.from(b)).d), want), t);
    one(head(2, 0, 24, 32).concat(bgr.flat()), "from the top"); one(head(2, 0, 24, 0).concat(down.map(i => bgr[i]).flat()), "from the bottom"); one(head(10, 0, 24, 32).concat([1], bgr[0], bgr[1], [128], bgr[2], [0], bgr[3]), "packed"); one(head(1, 1, 8, 32, bgr.flat()).concat(bgr.flat(), [0, 1, 2, 3]), "palette"); one(head(2, 0, 32, 32).concat(bgr.map(p => p.concat(0)).flat()), "empty fourth byte");
});
test("damaged files end with a message", async () => {
    const files = [await writePNG(pic(30, 30, 255, true), { alpha: true, dpi: 72 }), await writeTIFF(pic(30, 30, 255, true), { alpha: true }), await writeZip([["stack.xml", new TextEncoder().encode("<image w=\"3\" h=\"3\"><stack><layer src=\"a\"/></stack></image>")]]), Uint8Array.from({ length: 900 }, (_, i) => [0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16, 0, 16, 0, 24, 32][i] ?? i * 37 & 255)], fns = [readPNG, readTIFF, readORA, readTGA];
    let s = 5;
    const rnd = (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % n; };
    for (let k = 0; k < 4; k++) { for (let i = 0; i < 90; i++) { const b = files[k].slice(0, i % 3 ? undefined : rnd(files[k].length)); for (let j = 0; j < 4 && b.length; j++) { b[rnd(Math.min(b.length, i % 2 ? 200 : b.length))] = [0, 255, 127, 128, rnd(256)][rnd(5)]; } try { await fns[k](b); } catch (e) { ok(e instanceof Error && !(e instanceof RangeError && /Array buffer/.test(e.message)), String(e)); } } }
});
