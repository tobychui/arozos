/*
    Checks of the renderer (js/app/gl.js): every blend mode against the
    formulas of core/blend.js, masks, groups, clipping, adjustments, styles.
*/
import { Renderer } from "../js/app/gl.js";
import { FS } from "../js/app/shaders.js";
import { Raster } from "../js/core/raster.js";
import { layer, document as doc, patch } from "../js/core/model.js";
import { MODE_IDS, lay } from "../js/core/blend.js";
import { ADJUST, applyTo } from "../js/core/adjust.js";

const out = [], log = window.document.getElementById("log"), R = new Renderer(window.document.getElementById("c"));
function check(name, fn) { let r; try { r = fn(); } catch (e) { r = String(e && e.stack || e); } const ok = !r; out.push([ok, name, r || ""]); log.textContent += (ok ? "ok   " : "FAIL ") + name + (ok ? "" : "  " + r) + "\n"; }
function rnd(seed) { let s = seed; return function () { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s / 0x7fffffff; }; }
function noise(w, h, max, seed, alpha) { const r = rnd(seed), d = max > 255 ? new Uint16Array(w * h * 4) : new Uint8ClampedArray(w * h * 4); for (let i = 0; i < d.length; i++) { d[i] = i % 4 === 3 && !alpha ? max : Math.floor(r() * (max + 1)); } return d; }
function worst(a, b) { let m = 0, at = 0; for (let i = 0; i < a.length; i++) { const al = Math.min(a[i | 3], b[i | 3]); if ((i & 3) !== 3 && al < 3 * (a.BYTES_PER_ELEMENT > 1 ? 257 : 1)) { continue; } const d = Math.abs(a[i] - b[i]); if (d > m) { m = d; at = i; } } return [m, at]; }
const W = 64, H = 64, px = function (max, seed, a) { return Raster.fromRect(4, max, 0, 0, W, H, noise(W, H, max, seed, a)); };
const box = { x: 0, y: 0, w: W, h: H };

check("programs compile", function () { Object.keys(FS).forEach(function (k) { if (k !== "size") { R.program(k); } }); R.program("size"); });
[255, 65535].forEach(function (max) {
    const lim = max === 255 ? 2 : 500;
    MODE_IDS.forEach(function (mode) {
        if (mode === "diss") { return; }
        check("blend " + mode + " " + (max === 255 ? 8 : 16) + " bit", function () {
            const a = px(max, 7, true), b = px(max, 99, true), st = doc({ w: W, h: H, max: max, layers: [layer("pixel", { r: a }), layer("pixel", { r: b, mode: mode, op: 0.7 })] });
            const got = R.read(st, box), want = a.readRect(0, 0, W, H);
            lay(want, max, b.readRect(0, 0, W, H), function () { return 0.7; }, mode);
            // hard steps may fall on either side; low alpha makes rounding visible
            let bad = 0;
            for (let i = 0; i < got.length; i += 4) { if (want[i + 3] < max * 0.2) { continue; } for (let k = 0; k < 4; k++) { if (Math.abs(got[i + k] - want[i + k]) > lim) { bad++; break; } } }
            const allow = /hMix|idiv|div |fdiv|vLit/.test(mode) ? 40 : 4;
            return bad > allow ? bad + " of 4096 pixels differ, worst " + worst(got, want) : "";
        });
    });
});
check("single layer comes back exactly", function () { const a = px(255, 3, true), got = R.read(doc({ w: W, h: H, layers: [layer("pixel", { r: a })] }), box), w = worst(got, a.readRect(0, 0, W, H)); return w[0] ? "off by " + w : ""; });
check("16 bit comes back closely", function () { const a = px(65535, 3), got = R.read(doc({ w: W, h: H, max: 65535, layers: [layer("pixel", { r: a })] }), box), w = worst(got, a.readRect(0, 0, W, H)); return w[0] > 1 ? "off by " + w : ""; });
check("mask, density and offset", function () {
    const a = Raster.make(4, 255).fillRect(0, 0, 300, 300, [200, 100, 50, 255]), m = Raster.make(1, 255, 0).fillRect(10, 10, 280, 280, 128), st = doc({ w: 300, h: 300, layers: [layer("pixel", { r: a, x: 5, y: 7, mask: { x: 0, y: 0, r: m, on: true, link: true, den: 0.5, fea: 0 } })] });
    const g = R.read(st, { x: 0, y: 0, w: 300, h: 300 }), at = function (x, y) { return Array.from(g.subarray((y * 300 + x) * 4, (y * 300 + x) * 4 + 4)).join(); };
    return at(100, 100) === "200,100,50,191" && /^200,100,50,12[78]$/.test(at(8, 8)) && at(4, 50) === "0,0,0,0" ? "" : [at(100, 100), at(8, 8), at(4, 50)].join(" | ");
});
check("clipping keeps the shape of the base", function () {
    const a = Raster.make(4, 255).fillRect(10, 10, 20, 20, [255, 0, 0, 128]), b = Raster.make(4, 255).fillRect(0, 0, 64, 64, [0, 0, 255, 255]), st = doc({ w: W, h: H, layers: [layer("pixel", { r: a }), layer("pixel", { r: b, clip: true, op: 0.5 })] }), g = R.read(st, box), p = (15 * W + 15) * 4, q = (5 * W + 5) * 4;
    return Math.abs(g[p] - 128) < 2 && Math.abs(g[p + 2] - 128) < 2 && g[p + 3] === 128 && g[q + 3] === 0 ? "" : Array.from(g.subarray(p, p + 4)) + " " + g[q + 3];
});
check("pass through and isolated groups", function () {
    const base = Raster.make(4, 255).fillRect(0, 0, 64, 64, [100, 100, 100, 255]), k = Raster.make(4, 255).fillRect(0, 0, 64, 64, [128, 128, 128, 255]), mk = function (mode, op) { return R.read(doc({ w: W, h: H, layers: [layer("pixel", { r: base }), layer("group", { mode: mode, op: op, kids: [layer("pixel", { r: k, mode: "mul " })] })] }), box)[0]; };
    const p = mk("pass", 1), n = mk("norm", 1), h = mk("pass", 0.5);
    return p === 50 && n === 128 && h === 75 ? "" : [p, n, h].join();
});
Object.keys(ADJUST).forEach(function (t) {
    if (t === "lookup") { return; }
    check("adjustment " + t, function () {
        const p = ADJUST[t].def();
        if (t === "bright") { p.b = 40; p.c = 30; } if (t === "levels") { p.m.g = 1.6; p.r.b = 20; } if (t === "curves") { p.m = [[0, 0], [80, 120], [255, 255]]; } if (t === "exposure") { p.e = 0.7; } if (t === "vibrance") { p.v = 50; p.s = 10; } if (t === "hue") { p.m = [40, 20, 5]; } if (t === "balance") { p.m = [40, -20, 10]; } if (t === "mixer") { p.r = [50, 50, 0, 0]; } if (t === "select") { p.r = [20, -30, 10, 5]; p.n = [5, 5, 0, 0]; }
        // smooth colours, as the cube has only 33 steps
        const d = new Uint8ClampedArray(W * H * 4); for (let i = 0; i < W * H; i++) { d[i * 4] = i % W * 4; d[i * 4 + 1] = (i / W | 0) * 4; d[i * 4 + 2] = (i * 7) % 256; d[i * 4 + 3] = 255; }
        const a = Raster.fromRect(4, 255, 0, 0, W, H, d), got = R.read(doc({ w: W, h: H, layers: [layer("pixel", { r: a }), layer("adjust", { adj: { t: t, p: p } })] }), box), want = applyTo(d.slice(), 255, t, p);
        let s = 0, big = 0; for (let i = 0; i < got.length; i++) { const e = Math.abs(got[i] - want[i]); s += e; if (e > 12) { big++; } }
        return s / got.length > 0.8 || big > got.length * 0.01 ? "mean " + (s / got.length).toFixed(2) + ", " + big + " far off" : "";
    });
});
const sq = Raster.make(4, 255).fillRect(100, 100, 100, 100, [200, 30, 30, 255]), white = Raster.make(4, 255).fillRect(0, 0, 300, 300, [255, 255, 255, 255]), B3 = { x: 0, y: 0, w: 300, h: 300 };
function styled(list, o) { const st = doc({ w: 300, h: 300, light: 120, layers: [layer("pixel", { r: white }), layer("pixel", Object.assign({ r: sq, fx: { on: true, list: list } }, o))] }), g = R.read(st, B3); return function (x, y) { return Array.from(g.subarray((y * 300 + x) * 4, (y * 300 + x) * 4 + 3)); }; }
const near = function (a, b, t) { return a.every(function (v, i) { return Math.abs(v - b[i]) <= t; }); };
check("stroke outside, inside, centre", function () {
    const s = function (pos) { return styled([{ t: "stroke", on: true, size: 10, pos: pos, op: 1, mode: "norm", fill: { t: "color", c: [0, 0, 255] } }]); }, a = s("out"), b = s("in"), c = s("mid"), blue = [0, 0, 255], red = [200, 30, 30], w = [255, 255, 255];
    return near(a(92, 150), blue, 2) && near(a(88, 150), w, 2) && near(a(102, 150), red, 2) && near(b(98, 150), w, 2) && near(b(105, 150), blue, 2) && near(b(112, 150), red, 2) && near(c(96, 150), blue, 2) && near(c(103, 150), blue, 2) && near(c(93, 150), w, 2) && near(c(107, 150), red, 2) ? "" : [a(92, 150), a(88, 150), b(105, 150), c(96, 150)].join(" | ");
});
check("drop shadow falls away from the light", function () { const s = styled([{ t: "drop", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, global: true, dist: 20, size: 10, spread: 0 }]); const r = s(180, 207), l = s(94, 94), i = s(150, 150); return r[0] < 90 && l[0] > 250 && near(i, [200, 30, 30], 1) ? "" : [r, l, i].join(" | "); });
check("shadow does not show through a layer without fill", function () { const s = styled([{ t: "drop", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, global: true, dist: 10, size: 5, spread: 0 }], { fo: 0 }); return near(s(150, 150), [255, 255, 255], 1) && s(202, 180)[0] < 100 ? "" : [s(150, 150), s(202, 180)].join(" | "); });
check("overlays and inner effects stay inside", function () { const s = styled([{ t: "cover", on: true, c: [0, 255, 0], op: 1, mode: "norm" }, { t: "ishadow", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, global: true, dist: 6, size: 6, spread: 0 }]); return near(s(150, 150), [0, 255, 0], 1) && s(102, 102)[1] < 120 && near(s(97, 97), [255, 255, 255], 1) ? "" : [s(150, 150), s(102, 102), s(97, 97)].join(" | "); });
check("bevel is light above and dark below", function () { const s = styled([{ t: "bevel", on: true, style: "inner", tech: "smooth", depth: 100, size: 10, soft: 0, angle: 120, alt: 30, global: true, hc: [255, 255, 255], hmode: "scrn", hop: 0.75, sc: [0, 0, 0], smode: "mul ", sop: 0.75 }]); const a = s(150, 104), b = s(150, 196), c = s(150, 150); return a[1] > 60 && b[0] < 170 && near(c, [200, 30, 30], 2) ? "" : [a, b, c].join(" | "); });
check("effects are the same in pieces", function () {
    const st = doc({ w: 300, h: 300, light: 120, layers: [layer("pixel", { r: white }), layer("pixel", { r: sq, fx: { on: true, list: [{ t: "drop", on: true, c: [0, 0, 0], mode: "mul ", op: 0.75, angle: 120, dist: 20, size: 30, spread: 20 }, { t: "bevel", on: true, style: "inner", tech: "smooth", depth: 100, size: 20, soft: 0, angle: 120, alt: 30, hc: [255, 255, 255], hmode: "scrn", hop: 0.75, sc: [0, 0, 0], smode: "mul ", sop: 0.75 }] } })] });
    const a = R.read(st, B3), b = R.read(st, { x: 130, y: 90, w: 90, h: 130 }); let m = 0;
    for (let y = 0; y < 130; y++) { for (let x = 0; x < 90; x++) { for (let k = 0; k < 3; k++) { m = Math.max(m, Math.abs(a[((y + 90) * 300 + x + 130) * 4 + k] - b[(y * 90 + x) * 4 + k])); } } }
    return m > 3 ? "seam of " + m : "";
});
check("smaller levels look alike", function () { const st = doc({ w: 300, h: 300, light: 120, layers: [layer("pixel", { r: white }), layer("pixel", { r: sq })] }), g = R.read(st, { x: 0, y: 0, w: 75, h: 75 }, { level: 2 }); return near(Array.from(g.subarray((37 * 75 + 37) * 4, (37 * 75 + 37) * 4 + 3)), [200, 30, 30], 1) && g[4] === 255 ? "" : Array.from(g.subarray((37 * 75 + 37) * 4, (37 * 75 + 37) * 4 + 4)).join(); });
check("a turned layer keeps its pixels", function () { const st = doc({ w: 300, h: 300, layers: [layer("pixel", { r: sq, xf: { src: sq, m: [0, -1, 300, 1, 0, 0, 0, 0, 1], box: { x: 100, y: 100, w: 100, h: 100 } } })] }), g = R.read(st, B3), p = (150 * 300 + 150) * 4, q = (50 * 300 + 150) * 4; return g[p] === 200 && g[p + 3] === 255 && g[q + 3] === 0 ? "" : Array.from(g.subarray(p, p + 4)).join(); });
check("changing one layer redraws little", function () { const st = doc({ w: 2000, h: 2000, layers: [layer("pixel", { r: Raster.make(4, 255).fillRect(0, 0, 2000, 2000, [9, 9, 9, 255]) }), layer("pixel", { r: sq })] }); R.show(st, {}); R.draw([0.25, 0, 0, 0, 0.25, 0, 0, 0, 1], 0.25, { bg: [0, 0, 0] }); const n = patch(st, st.layers[1].id, { r: st.layers[1].r.edit().fillRect(120, 120, 5, 5, [0, 0, 0, 255]) }); R.show(n, {}); let c = 0; R.pages.forEach(function (p) { if (p.dirty) { c += p.dirty.w * p.dirty.h; } }); return c > 66 * 66 + 600 ? c + " pixels" : ""; });
R.gl.finish();
check("no complaints from the driver", function () { const e = R.gl.getError(); return e ? "error " + e : ""; });
window.results = out;
log.textContent += out.filter(function (o) { return o[0]; }).length + " of " + out.length + " passed";
