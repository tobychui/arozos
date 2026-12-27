import { readFileSync } from "node:fs";
import { test, ok, eq, near } from "./check.mjs";
import { Raster, changed, TS } from "../js/core/raster.js";
import * as M from "../js/core/model.js";
import * as S from "../js/core/select.js";
import * as P from "../js/core/path.js";
import { ADJUST, applyTo, make, tables, tetra } from "../js/core/adjust.js";
import { lay, MODE_IDS, blender } from "../js/core/blend.js";
import { table, GRADIENTS } from "../js/core/gradient.js";
import { blur1, blur4 } from "../js/core/blur.js";

test("a raster keeps what was written, also at negative places", function () {
    const d = new Uint8ClampedArray(300 * 10 * 4).map(function (v, i) { return i % 251; }), r = Raster.fromRect(4, 255, -20, -5, 300, 10, d);
    eq(Array.from(r.readRect(-20, -5, 300, 10)), Array.from(d));
    eq(r.pixel(-20, -5), Array.from(d.subarray(0, 4)));
    eq(r.pixel(900, 900), [0, 0, 0, 0]);
});
test("editing a copy leaves the first one alone and shares the other tiles", function () {
    const a = Raster.make(4, 255).fillRect(0, 0, 600, 300, [9, 9, 9, 255]), b = a.edit();
    b.tileW(0, 0)[0] = 77;
    eq(a.pixel(0, 0)[0], 9);
    eq(b.pixel(0, 0)[0], 77);
    ok(a.tile(1, 0) === b.tile(1, 0));
    eq(changed(a, b).length, 1);
});
test("bounds and trim", function () {
    const r = Raster.make(4, 255).fillRect(0, 0, TS * 2, TS, [0, 0, 0, 0]).fillRect(10, 20, 5, 6, [1, 1, 1, 200]);
    eq(r.bounds(), { x: 10, y: 20, w: 5, h: 6 });
    eq(r.trim().tiles.size, 1);
    const m = Raster.make(1, 255, 255);
    m.fillRect(3, 4, 2, 2, 0);
    eq(m.bounds(), { x: 3, y: 4, w: 2, h: 2 });
});
test("depth goes up and down without loss", function () { const r = Raster.make(4, 255).fillRect(0, 0, 4, 1, [0, 1, 128, 255]); eq(r.toMax(65535).pixel(1, 0), [0, 257, 32896, 65535]); eq(r.toMax(65535).toMax(255).pixel(1, 0), [0, 1, 128, 255]); });
test("a change is found where it happened", function () {
    const r = Raster.make(4, 255).fillRect(0, 0, 1000, 1000, [5, 5, 5, 255]), l = M.layer("pixel", { r: r, x: 3 }), g = M.layer("group", { kids: [l] }), a = M.document({ w: 1000, h: 1000, layers: [g] });
    const e = r.edit();
    e.tileW(1, 1)[3] = 0;
    eq(M.diff(a, M.patch(a, l.id, { r: e })), [{ x: 259, y: 256, w: 256, h: 256 }]);
    eq(M.diff(a, M.patch(a, l.id, { name: "x" })), []);
    eq(M.diff(a, M.remove(a, [l.id])).length, 1);
});
test("pixels that are being moved are redrawn where they were and where they are", function () {
    const dot = Raster.make(4, 255).fillRect(0, 0, 40, 30, [9, 9, 9, 255]), all = Raster.make(4, 255).fillRect(0, 0, 900, 900, [1, 1, 1, 255]);
    const at = function (x, y) { return { w: 900, h: 900, max: 255, layers: [M.layer("pixel", { id: 5, r: all, over: { r: dot, x: x, y: y } })] }; };
    const covers = function (l, x, y) { return l.some(function (r) { return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h; }); };
    const l = M.diff(at(10, 10), at(600, 700));
    ok(covers(l, 12, 12) && covers(l, 630, 720), "both places");
    ok(!covers(l, 300, 300), "not all of the canvas");
    // dropped: the raster changes in one tile only, the place shown before is another
    const end = at(600, 700); end.layers = [Object.assign({}, end.layers[0], { over: null, r: all.edit().fillRect(0, 0, 9, 9, [0, 0, 0, 255]) })];
    ok(covers(M.diff(at(600, 700), end), 630, 720), "the last place is cleaned");
});
test("everything the renderer draws from is compared", function () {
    const src = readFileSync(new URL("../js/app/gl.js", import.meta.url), "utf8"), read = new Set(Array.from(src.matchAll(/(?<![\w.])l\.([a-z]+)\b(?!\()/g), function (m) { return m[1]; }));
    ["length", "id"].forEach(function (k) { read.delete(k); });
    ok(read.has("over") && read.has("pre") && read.size > 12);
    eq(Array.from(read).filter(function (k) { return !M.LOOK.includes(k); }), []);
});
test("the tree: insert, move out, find", function () {
    const a = M.layer("pixel"), b = M.layer("pixel"), g = M.layer("group", { kids: [a] });
    let st = M.document({ layers: [g] });
    st = M.insert(st, b, a.id);
    eq(M.find(st, g.id).kids.map(function (l) { return l.id; }), [a.id, b.id]);
    eq(M.parentOf(st, b.id).id, g.id);
    st = M.remove(st, [a.id]);
    eq(M.find(st, a.id), null);
});
test("history: undo, joined steps, limit", function () {
    const h = new M.History({ n: 0 }, "Open", 3);
    for (let i = 1; i < 7; i++) { h.push("s" + i, { n: i }); }
    eq(h.items.length, 4);
    eq(h.go(h.at - 1).n, 5);
    h.push("nudge", { n: 50 }, { join: "n" });
    h.push("nudge", { n: 51 }, { join: "n" });
    eq(h.items.map(function (i) { return i.st.n; }), [3, 4, 5, 51]);
});
test("shapes cover the right area", function () {
    const area = function (subs) { let n = 0; S.fillSubs(subs).each(function (d) { for (const v of d) { n += v; } }); return n / 255; };
    near(area([P.rect(1.5, 2.25, 10, 10)]), 100, 0.6);
    near(area([P.ellipse(0, 0, 200, 100)]), Math.PI * 100 * 50, 25);
    near(area([P.rect(0, 0, 10, 10), Object.assign(P.rect(0, 0, 5, 10), { op: "sub" })]), 50, 0.1);
    near(area([P.rect(0, 0, 10, 10), Object.assign(P.rect(5, 0, 10, 10), { op: "xor" })]), 100, 0.1);
});
test("selections: add, subtract, invert, expand, contract, feather", function () {
    const sq = function (x, y, n) { return S.polygon([[x, y], [x + n, y], [x + n, y + n], [x, y + n]], 400, 400); }, sum = function (s) { let n = 0; s.each(function (d) { for (const v of d) { n += v; } }); return n / 255; };
    near(sum(S.combine(sq(0, 0, 10), sq(5, 0, 10), "add")), 150, 0.1);
    near(sum(S.combine(sq(0, 0, 10), sq(5, 0, 10), "sub")), 50, 0.1);
    near(sum(S.combine(sq(0, 0, 10), sq(5, 0, 10), "meet")), 50, 0.1);
    near(sum(S.invert(sq(0, 0, 100), 400, 400)), 160000 - 10000, 0.1);
    eq(S.expand(sq(100, 100, 50), 400, 400, 10).bounds(), { x: 90, y: 90, w: 70, h: 70 });
    eq(S.contract(sq(100, 100, 50), 400, 400, 10).bounds(), { x: 110, y: 110, w: 30, h: 30 });
    near(sum(S.feather(sq(100, 100, 100), 400, 400, 5)), 10000, 30);
    eq(S.clean(S.combine(sq(0, 0, 10), sq(0, 0, 10), "sub")), null);
});
test("the magic wand stops at edges", function () {
    const w = 20, d = new Uint8ClampedArray(w * w * 4).fill(255);
    for (let y = 0; y < w; y++) { d.set([0, 0, 0, 255], (y * w + 10) * 4); }
    const n = function (m) { return m.reduce(function (s, v) { return s + (v > 0 ? 1 : 0); }, 0); };
    eq(n(S.wand(d, w, w, 2, 2, 10, true, false)), 200);
    eq(n(S.wand(d, w, w, 2, 2, 10, false, false)), 380);
});
test("the edge of a square is four lines, and one closed path", function () { const s = S.polygon([[4, 4], [9, 4], [9, 9], [4, 9]], 50, 50); eq(S.outline(s, 1, { x: 0, y: 0, w: 50, h: 50 }).length, 16); eq(S.contours(s).length, 1); });
test("adjustments at their first settings change nothing", function () {
    Object.keys(ADJUST).forEach(function (k) {
        if (/invert|poster|thresh|gmap|bw|photo/.test(k)) { return; }
        const d = new Uint8ClampedArray([10, 100, 200, 255, 255, 0, 0, 255, 128, 128, 128, 255, 3, 250, 90, 255]), was = Array.from(d);
        eq(Array.from(applyTo(d, 255, k, ADJUST[k].def())), was, k);
    });
});
test("tables for the graphics card agree with the formula", function () {
    const p = ADJUST.hue.def(), o = [0, 0, 0], q = [0, 0, 0];
    p.m = [40, 30, 0];
    const t = tables("hue", p, 33), f = make("hue", p), rgb = new Float32Array(33 * 33 * 33 * 3);
    for (let i = 0; i < 33 * 33 * 33; i++) { rgb[i * 3] = t.data[i * 4]; rgb[i * 3 + 1] = t.data[i * 4 + 1]; rgb[i * 3 + 2] = t.data[i * 4 + 2]; }
    let worst = 0;
    for (let i = 0; i < 400; i++) { const r = (i * 37 % 256) / 255, g = (i * 91 % 256) / 255, b = (i * 53 % 256) / 255; f.c(r, g, b, o); tetra(rgb, 33, r * 32, g * 32, b * 32, q); for (let k = 0; k < 3; k++) { worst = Math.max(worst, Math.abs(o[k] - q[k])); } }
    ok(worst < 0.04, "worst " + worst);
});
test("painting: normal over nothing keeps the colour, half over half", function () {
    const d = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255]);
    lay(d, 255, [200, 100, 50], function () { return 0.5; }, "norm");
    eq(Array.from(d), [200, 100, 50, 128, 100, 50, 25, 255]);
    lay(d, 255, null, function () { return 1; }, "clear");
    eq([d[3], d[7]], [0, 0]);
});
test("blend modes stay inside 0..1", function () { const o = [0, 0, 0]; MODE_IDS.forEach(function (m) { const f = blender(m); for (let i = 0; i < 200; i++) { const v = function (k) { return ((i * k) % 101) / 100; }; f([v(7), v(13), v(29)], [v(31), v(3), v(17)], o); o.forEach(function (x) { ok(x >= -1e-6 && x <= 1 + 1e-6, m + " " + x); }); } }); });
test("gradients begin and end with their colours", function () { GRADIENTS.forEach(function (g) { const t = table(g, 256, [1, 2, 3], [4, 5, 6]); ok(t.length === 1024); }); const t = table(GRADIENTS[0], 256, [10, 0, 0], [0, 0, 20]); eq([t[0], t[1022]], [10, 20]); });
test("blurring keeps the brightness and flat areas", function () {
    const d = new Float32Array(100 * 100).fill(80);
    blur1(d, 100, 100, 7).forEach(function (v) { near(v, 80, 0.01); });
    const c = new Uint8ClampedArray(40 * 40 * 4).fill(200);
    blur4(c, 40, 40, 255, 5, 5).forEach(function (v) { near(v, 200, 1); });
});
test("a path can be split without changing its shape", function () { const e = P.ellipse(0, 0, 100, 100), f = P.split(e, 0, 0.3); eq(f.pts.length, 5); near(P.nearest([f], 100, 50).d, 0, 0.01); const b = P.bounds([f]); near(b.w, 100, 0.3); });
