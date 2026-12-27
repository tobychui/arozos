import { test, ok, eq, near } from "./check.mjs";
import { heal, fill } from "../js/core/heal.js";
import { Raster } from "../js/core/raster.js";
import * as T from "../js/core/transform.js";
import { Stroke, compose, brush, PRESETS, fromPreset } from "../js/core/brush.js";
import { FILTERS, defaults, runFilter } from "../js/core/filters.js";

const pic = function (w, h, fn) { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const c = fn(x, y); d.set([c[0], c[1], c[2], c[3] === undefined ? 255 : c[3]], (y * w + x) * 4); } } return d; };

test("healing meets the colours around", function () {
    const w = 60, h = 60, dst = pic(w, h, function (x, y) { return x > 20 && x < 40 && y > 14 && y < 46 ? [255, 0, 0] : [100, 150, 200]; }), src = pic(w, h, function (x, y) { const v = (x + y) % 2 * 10; return [20 + v, 20 + v, 20 + v]; }), m = new Uint8Array(w * h);
    for (let y = 10; y < 50; y++) { for (let x = 15; x < 45; x++) { m[y * w + x] = 255; } }
    const o = heal(dst, src, m, w, h, 255), i = (30 * w + 30) * 4;
    // the texture swings by 5 around the colours of the surroundings
    near(o[i], 95, 3); near(o[i + 4], 105, 3); near(o[i + 1], 145, 3); near(o[i + 2], 195, 3);
    eq(o[0], 100);
});
test("a hole in stripes is filled with stripes", function () {
    const w = 120, h = 100, f = function (x) { return x % 12 < 6 ? [230, 230, 230] : [30, 30, 30]; }, d = pic(w, h, f), m = new Uint8Array(w * h);
    for (let y = 40; y < 64; y++) { for (let x = 45; x < 75; x++) { m[y * w + x] = 255; d.set([255, 0, 255, 255], (y * w + x) * 4); } }
    const o = fill(d, w, h, m, 255);
    let bad = 0;
    for (let y = 40; y < 64; y++) { for (let x = 45; x < 75; x++) { if (Math.abs(o[(y * w + x) * 4] - f(x)[0]) > 60) { bad++; } } }
    ok(bad < 80, bad + " of 720 pixels are wrong");
});
test("quarter turns move pixels exactly", function () {
    const d = pic(5, 3, function (x, y) { return [x * 10, y * 10, 7]; }), r = Raster.fromRect(4, 255, 0, 0, 5, 3, d), q = T.resample(r, [0, -1, 3, 1, 0, 0, 0, 0, 1], "bicubic");
    eq(JSON.stringify(q.bounds()), JSON.stringify({ x: 0, y: 0, w: 3, h: 5 }));
    eq(q.pixel(2, 0).join(), "0,0,7,255"); eq(q.pixel(0, 4).join(), "40,20,7,255");
});
test("scaling keeps flat colour and soft edges", function () {
    const r = Raster.make(4, 255).fillRect(10, 10, 40, 40, [10, 200, 30, 255]), q = T.resample(r, T.scale(0.31, 0.31), "bicubic"), c = q.pixel(9, 9);
    eq(c.join(), "10,200,30,255");
    let bad = 0; q.each(function (t) { for (let i = 0; i < t.length; i += 4) { if (t[i + 3] > 8 && Math.abs(t[i + 1] - 200) > 2) { bad++; } } }); eq(bad, 0);
});
test("a box goes to four corners and back", function () { const b = { x: 5, y: 6, w: 50, h: 20 }, q = [[0, 0], [100, 10], [90, 80], [10, 60]], m = T.toQuad(b, q); T.quadOf(m, b).forEach(function (p, i) { near(p[0], q[i][0], 1e-6); near(p[1], q[i][1], 1e-6); }); const i = T.mul(T.inverse(m), m); near(i[0] / i[8], 1, 1e-6); near(i[1] / i[8], 0, 1e-6); });
test("an untouched warp sheet changes nothing", function () { const d = pic(40, 40, function (x, y) { return [x * 6, y * 6, 99]; }), r = Raster.fromRect(4, 255, 0, 0, 40, 40, d), b = { x: 0, y: 0, w: 40, h: 40 }, p = T.sheet(b), o = T.warp(r, b, function (u, v) { return T.onSheet(p, u, v); }); near(o.pixel(20, 20)[0], 120, 1); near(o.pixel(0, 0)[2], 99, 1); eq(o.pixel(39, 39)[3], 255); });
test("image size: kinds and sizes", function () { const d = pic(20, 20, function () { return [50, 60, 70]; }); ["nearest", "bilinear", "bicubic", "smoother", "sharper"].forEach(function (h) { const o = T.resizeRect(d, 20, 20, 33, 7, 4, 255, h); eq(o.length, 33 * 7 * 4); near(o[(3 * 33 + 16) * 4 + 1], 60, 1); eq(o[3], 255); }); });
test("a stroke does not darken where it crosses itself", function () {
    const s = new Stroke(brush({ size: 20, hard: 100 }), { flow: 1 }), b = Raster.make(4, 255).fillRect(0, 0, 200, 200, [255, 255, 255, 255]);
    [[20, 20], [100, 100], [180, 180], [180, 20], [20, 180]].forEach(function (p) { s.add(p[0], p[1], 1); }); s.end();
    const o = compose(b, b, s.buf, s.box, { color: [0, 0, 0], op: 0.5 });
    near(o.pixel(100, 100)[0], 128, 2); near(o.pixel(60, 60)[0], 128, 2); eq(o.pixel(100, 20)[0], 255); eq(b.pixel(100, 100)[0], 255);
});
test("a stroke stays inside the selection and keeps transparency", function () {
    const s = new Stroke(brush({ size: 40, hard: 100 }), {}), b = Raster.make(4, 255).fillRect(0, 0, 50, 100, [255, 255, 255, 255]), sel = Raster.make(1, 255, 0).fillRect(0, 0, 100, 50, 255);
    s.add(50, 50, 1); s.end();
    const o = compose(b, b, s.buf, s.box, { color: [255, 0, 0], sel: sel, dx: 0, dy: 0, lock: true });
    eq(o.pixel(45, 45).join(), "255,0,0,255"); eq(o.pixel(45, 55).join(), "255,255,255,255"); eq(o.pixel(55, 45)[3], 0);
});
test("all brush presets paint", function () { PRESETS.forEach(function (p) { const s = new Stroke(fromPreset(p), { fg: [255, 0, 0], bg: [0, 0, 255] }); for (let i = 0; i < 12; i++) { s.add(50 + i * 12, 60, 0.8); } s.end(); ok(s.buf.bounds(), p.name + " paints nothing"); }); });
test("every filter gives a new picture of the same kind", function () {
    const w = 90, h = 60;
    [255, 65535].forEach(function (max) {
        Object.keys(FILTERS).forEach(function (k) {
            const d = max > 255 ? new Uint16Array(w * h * 4) : new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < w * h; i++) { const x = i % w, y = i / w | 0; d[i * 4] = x / w * max; d[i * 4 + 1] = y / h * max; d[i * 4 + 2] = (((x >> 3) + (y >> 3)) & 1) * max; d[i * 4 + 3] = x < 8 ? 0 : max; }
            const was = d.slice(), o = runFilter(k, { d: d, w: w, h: h, max: max });
            ok(o.length === d.length && o.constructor === d.constructor && o !== d, k); ok(d.every(function (v, i) { return v === was[i]; }), k + " changed its source"); ok(defaults(k), k);
        });
    });
});
