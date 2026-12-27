import { test, ok, eq, near } from "./check.mjs";
import { wire } from "../js/core/select.js";
import { shadowsDef, shadows, hdrDef, hdr, stats, match, replace } from "../js/core/tone.js";

const flatten = function (n, c) { const d = new Uint8ClampedArray(n * 4); for (let i = 0; i < n; i++) { d.set(c, i * 4); } return d; };

test("the magnetic line follows an edge and stays quick", function () {
    // rounding of the costs once made this take minutes
    const w = 200, h = 180, g = new Float32Array(w * h), t = Date.now();
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { g[y * w + x] = Math.hypot(x - 100, y - 90) < 60 ? 180 + Math.sin(x) * 9 : 60 + x * 0.3; } }
    const l = wire(g, w, h, [100, 30], [160, 90]);
    ok(l.every(function (p) { return Math.abs(Math.hypot(p[0] - 100, p[1] - 90) - 60) < 5; }), "left the edge");
    eq(l[0].join(), "100,30"); eq(l[l.length - 1].join(), "160,90");
    ok(Date.now() - t < 1500, "too slow: " + (Date.now() - t) + " ms");
});
test("shadows get brighter, highlights stay", function () {
    const w = 80, h = 40, d = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { const v = i % w < 40 ? 30 : 230; d.set([v, v, v, 255], i * 4); }
    const o = shadows(d.slice(), w, h, 255, Object.assign(shadowsDef(), { sa: 60, sr: 4 }));
    ok(o[(20 * w + 5) * 4] > 45, "dark side is " + o[(20 * w + 5) * 4]); near(o[(20 * w + 75) * 4], 230, 4); eq(o[3], 255);
});
test("tone work keeps the shape of transparency", function () {
    const w = 40, h = 40, d = flatten(w * h, [120, 90, 60, 255]);
    for (let i = 0; i < 400; i++) { d[i * 4 + 3] = i % 2 ? 0 : 128; }
    [hdr(d.slice(), w, h, 255, hdrDef()), shadows(d.slice(), w, h, 255, shadowsDef())].forEach(function (o) { for (let i = 3; i < d.length; i += 4) { if (o[i] !== d[i]) { throw new Error("alpha changed at " + i); } } });
});
test("a picture takes over the colours of another", function () {
    const a = new Uint8ClampedArray(4000), b = new Uint8ClampedArray(4000);
    for (let i = 0; i < 1000; i++) { a.set([100 + i % 40, 80 + i % 40, 60 + i % 40, 255], i * 4); b.set([60 + i % 20, 120 + i % 20, 180 + i % 20, 255], i * 4); }
    const o = match(a.slice(), 255, { lum: 100, int: 100, fade: 0, neutral: false }, stats(a, 255), stats(b, 255)), s = stats(o, 255), w = stats(b, 255);
    s.m.forEach(function (v, i) { near(v, w.m[i], Math.max(0.05, Math.abs(w.m[i]) * 0.12), "mean " + i); });
    eq(stats(new Uint8ClampedArray(40), 255), null);
});
test("Replace Color turns the hue where it is told to", function () {
    const d = flatten(4, [220, 40, 40, 255]), o = replace(d.slice(), 255, { h: 120, s: 0, l: 0 }, new Uint8ClampedArray([255, 255, 0, 0]));
    ok(o[1] > 180 && o[0] < 80, "first is " + Array.from(o.slice(0, 4))); eq(Array.from(o.slice(12, 16)).join(), "220,40,40,255");
});
