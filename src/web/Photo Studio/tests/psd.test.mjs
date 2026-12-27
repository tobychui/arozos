import { test, ok, eq, near } from "./check.mjs";
import { readPSD } from "../js/io/psd.js";
import { writePSD, join, guid } from "../js/io/psdwrite.js";
import { Raster, samples } from "../js/core/raster.js";
import { layer, document as doc, walk } from "../js/core/model.js";
import { ADJUST, neutral } from "../js/core/adjust.js";
import * as P from "../js/core/path.js";
import { fillSubs } from "../js/core/select.js";
import { GRADIENTS } from "../js/core/gradient.js";
import { decode, encode } from "../js/io/engine.js";

let seed = 5;
const rnd = function () { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const noise = function (x, y, w, h, max) { const k = max / 255, d = samples(max, w * h * 4); for (let i = 0; i < d.length; i++) { d[i] = (i % 4 === 3 ? 1 + rnd() * 254 : i / 7 % 255) * k; } return Raster.fromRect(4, max, x, y, w, h, d); };
const same = function (a, b, what) { const p = a.bounds(), q = b.bounds(); eq(JSON.stringify(q), JSON.stringify(p), what + " bounds"); if (!p) { return; } const c = a.readRect(p.x, p.y, p.w, p.h), d = b.readRect(p.x, p.y, p.w, p.h); for (let i = 0; i < c.length; i++) { if (c[i] !== d[i] && !(a.ch === 4 && !c[i | 3])) { throw new Error(what + ": sample " + i + " is " + d[i] + ", not " + c[i]); } } };
const plain = function (o) { return JSON.parse(JSON.stringify(o, function (k, v) { return typeof v === "number" ? Math.round(v * 100) / 100 : v; })); };
const again = async function (st, o) { const comp = samples(st.max, st.w * st.h * 4); for (let i = 0; i < comp.length; i++) { comp[i] = i % 4 === 3 ? st.max : i % (st.max + 1); } return readPSD(join(await writePSD(st, Object.assign({ comp: comp }, o)))); };

const pattern = { id: guid(), name: "Dots", w: 5, h: 3, d: new Uint8ClampedArray(60).map(function (v, i) { return i * 4; }) };
const mask = function (w, h) { const d = new Uint8Array(w * h); for (let i = 0; i < d.length; i++) { d[i] = i * 3; } return Raster.fromRect(1, 255, 3, 4, w, h, d, 0); };
function rich(max) {
    const G = GRADIENTS[11], subs = [P.ellipse(10, 10, 40, 30)], shapeSubs = [P.rect(2, 3, 30, 20), Object.assign(P.ellipse(10, 5, 10, 10), { op: "sub" })];
    const fx = { on: true, list: [
        { t: "drop", on: true, mode: "mul ", c: [10, 20, 30], op: 0.6, angle: 45, global: false, dist: 7, spread: 12, size: 9, noise: 3, cont: { name: "Ring", pts: [[0, 0], [128, 255], [255, 0]], smooth: true }, knock: true },
        { t: "ishadow", on: false, mode: "mul ", c: [1, 2, 3], op: 0.5, angle: 120, global: true, dist: 4, spread: 0, size: 5, noise: 0, cont: null },
        { t: "oglow", on: true, mode: "scrn", g: G, c: [255, 255, 190], op: 0.75, spread: 5, size: 6, range: 40, noise: 0, cont: null, exact: false },
        { t: "iglow", on: true, mode: "scrn", c: [255, 0, 190], op: 0.75, spread: 5, size: 6, range: 40, noise: 0, cont: null, exact: false, center: true },
        { t: "bevel", on: true, style: "emboss", tech: "chisel", depth: 150, down: true, size: 8, soft: 2, angle: 30, alt: 40, global: false, hmode: "scrn", hc: [255, 255, 255], hop: 0.7, smode: "mul ", sc: [0, 0, 0], sop: 0.6, cont: null },
        { t: "satin", on: true, mode: "mul ", c: [9, 9, 9], op: 0.5, angle: 19, dist: 11, size: 14, inv: true, cont: null },
        { t: "cover", on: true, mode: "norm", c: [200, 100, 50], op: 0.4 },
        { t: "gover", on: true, mode: "over", g: G, type: "radial", angle: 12, scale: 80, rev: true, align: true, ox: 5, oy: -3, op: 1 },
        { t: "pover", on: true, mode: "norm", pat: pattern, scale: 50, link: true, ox: 1, oy: 2, op: 0.8 },
        { t: "stroke", on: true, size: 4, pos: "mid", mode: "norm", op: 0.9, fill: { t: "gradient", g: G, type: "linear", angle: 90, scale: 100, rev: false, align: true, ox: 0, oy: 0 } }] };
    const text = { s: "Hello\nworld", m: [1, 0, 0, 1, 4, 20], aa: "crisp", vert: false, box: null, runs: [{ n: 5, font: "Arial-BoldMT", size: 24, color: [255, 0, 0], bold: true, italic: false, under: true, strike: false, track: 50, lead: 30, hs: 90, vs: 110, base: 2, caps: "all", pos: "" }, { n: 6, font: "ArialMT", size: 12, color: [0, 0, 255], bold: false, italic: true, under: false, strike: true, track: 0, lead: 0, hs: 100, vs: 100, base: 0, caps: "small", pos: "sup" }], paras: [{ n: 6, align: "center", first: 3, start: 1, end: 2, before: 4, after: 5, auto: 1.2, hyph: true }, { n: 5, align: "right", first: 0, start: 0, end: 0, before: 0, after: 0, auto: 1.2, hyph: false }], warp: { style: "warpArc", bend: 40, h: 10, v: -5, turn: false } };
    const file = { mode: "rgb", res: [], blocks: [], pats: {}, links: {} }, id = guid();
    file.links[id] = { id: id, name: "part.png", type: "png ", data: new Uint8Array([1, 2, 3, 4, 5]) };
    const st = doc({ w: 80, h: 60, max: max, dpi: 144, light: 77, alt: 25, file: file, guides: [{ v: true, at: 12.5 }, { v: false, at: 30 }], paths: [{ name: "Work Path", subs: subs, work: true }, { name: "Outline", subs: subs }], channels: [{ name: "Sky", r: mask(20, 10), color: [0, 255, 0], a: 0.3, spot: false }, { name: "Gold", r: mask(8, 8), color: [255, 200, 0], a: 0.8, spot: true }] });
    st.layers = [
        layer("pixel", { name: "Background", bg: true, r: Raster.make(4, max).fillRect(0, 0, 80, 60, [max, 0, max / 5 | 0, max]) }),
        layer("pixel", { name: "Fläche 図", x: -5, y: 7, r: noise(0, 0, 40, 33, max), op: 0.5, fo: 0.4, mode: "mul ", fx: fx, tag: 3, lock: { alpha: true, paint: false, move: true, all: false } }),
        layer("group", { name: "Group 1", open: false, fx: { on: true, open: true, list: [fx.list.find(function (f) { return f.t === "drop"; })] }, kids: [layer("pixel", { name: "in", r: noise(3, 3, 10, 10, max), on: false, mask: { x: 2, y: 1, r: mask(12, 9), on: true, link: true, den: 0.5, fea: 2.5 } }), layer("group", { name: "deeper", mode: "scrn", op: 0.7, kids: [layer("pixel", { name: "clipped", clip: true, r: noise(0, 0, 9, 9, max), bif: { k: [[10, 20, 200, 255], [0, 0, 255, 255]], r: [[0, 0, 255, 255], [5, 5, 255, 255]], g: [[0, 0, 255, 255], [0, 0, 255, 255]], b: [[0, 0, 255, 255], [0, 0, 255, 255]] } })] })] }),
        layer("shape", { name: "Shape", x: 10, y: 8, r: noise(0, 0, 32, 20, max), shape: { subs: shapeSubs, fillOn: true, fill: { t: "color", c: [10, 200, 30] }, stroke: { on: true, w: 3, pos: "out", cap: "round", join: "bevel", dash: [2, 1], fill: { t: "color", c: [0, 0, 0] } } } }),
        layer("shape", { name: "Bare", x: 1, y: 2, r: new Raster(4, max), shape: { subs: shapeSubs, fillOn: true, fill: { t: "color", c: [10, 200, 30] }, stroke: null } }),
        layer("pixel", { name: "Color", r: noise(0, 0, 9, 9, max), vmask: { subs: subs, on: true, link: false, fea: 0, r: fillSubs(subs, { x: 0, y: 0, w: 80, h: 60 }) } }),
        layer("fill", { name: "Pattern", fill: { t: "pattern", pat: pattern, scale: 120, link: true, ox: 3, oy: 4 } }),
        layer("fill", { name: "Gradient", fill: { t: "gradient", g: G, type: "angle", angle: 30, scale: 90, rev: true, dith: false, align: true, ox: 0, oy: 10 }, mask: { x: 0, y: 0, r: new Raster(1, 255, 255), on: false, link: false, den: 1, fea: 0 } }),
        layer("text", { name: "Hello", x: 12, y: 9, text: text, r: noise(0, 0, 30, 20, max) }),
        layer("smart", { name: "part", x: 5, y: 6, r: noise(0, 0, 10, 10, max), smart: { id: id, q: [[0, 0], [10, 0], [10, 10], [0, 10]], w: 20, h: 20, res: 72, fixed: false } }),
        layer("pixel", { name: "both masks", r: noise(0, 0, 50, 50, max), mask: { x: 0, y: 0, r: mask(12, 9), on: true, link: true, den: 1, fea: 0 }, vmask: { subs: subs, on: true, link: true, fea: 0, r: fillSubs(subs, { x: 0, y: 0, w: 80, h: 60 }) } }),
        layer("pixel", { name: "empty", r: new Raster(4, max) })
    ];
    st.active = [st.layers[1].id, st.layers[4].id];
    return st;
}
function compare(a, b) {
    const L = [], M = [];
    walk(a.layers, function (l) { L.push(l); });
    walk(b.layers, function (l) { M.push(l); });
    eq(M.map(function (l) { return l.kind + " " + l.name; }).join("\n"), L.map(function (l) { return l.kind + " " + l.name; }).join("\n"));
    L.forEach(function (l, i) {
        const m = M[i], w = l.name;
        ["on", "mode", "clip", "tag"].forEach(function (k) { eq(m[k], l[k], w + " " + k); });
        near(m.op, l.op, 0.003, w + " opacity"); near(m.fo, l.fo, 0.003, w + " fill");
        eq(!!m.bg, !!l.bg);
        if (l.lock) { eq(m.lock, l.lock, w + " lock"); }
        if (l.bif) { eq(m.bif, l.bif); }
        if (l.r && l.name !== "Bare") { same(l.r.shifted(l.x, l.y), m.r.shifted(m.x, m.y), w); }
        if (l.mask) { same(l.mask.r.shifted(l.mask.x, l.mask.y), m.mask.r.shifted(m.mask.x, m.mask.y), w + " mask"); ["on", "link", "fea"].forEach(function (k) { eq(m.mask[k], l.mask[k], w + " mask " + k); }); near(m.mask.den, l.mask.den, 0.003); eq(m.mask.r.fill, l.mask.r.fill); } else { ok(!m.mask, w + " has no mask"); }
        if (l.vmask) { eq(plain(m.vmask.subs), plain(l.vmask.subs), w + " path"); eq(m.vmask.link, l.vmask.link); }
        if (l.kids) { eq(m.open, l.open); }
    });
}

test("text data survives", function () { const e = { A: { B: [1, 0.5, -3], C: "a(b)\\ 図\r", D: true, E: {} } }; eq(decode(encode(e)), e); });
[255, 65535].forEach(function (max) {
    [false, true].forEach(function (big) {
        test("everything comes back, " + (max > 255 ? 16 : 8) + " bit" + (big ? ", big format" : ""), async function () {
            const a = rich(max), q = await again(a, { big: big }), b = q.st;
            eq([b.w, b.h, b.max, b.dpi, b.light, b.alt], [80, 60, max, 144, 77, 25]);
            eq(q.notes, []);
            eq(b.guides, a.guides);
            compare(a, b);
            eq(b.active.map(function (id) { let n = ""; walk(b.layers, function (l) { if (l.id === id) { n = l.name; } }); return n; }).sort(), ["Bare", "Fläche 図"].sort());
            const fx = b.layers[1].fx, was = a.layers[1].fx;
            was.list.forEach(function (f) { const g = fx.list.find(function (e) { return e.t === f.t; }); ok(g, f.t); const x = plain(f), y = plain(g); Object.keys(x).forEach(function (k) { if (k === "g" || k === "fill" || k === "pat") { return; } eq(y[k], x[k], f.t + "." + k); }); });
            eq(b.layers[2].fx.list.filter(function (f) { return f.on; }).map(function (f) { return [f.t, f.dist, f.size]; }), a.layers[2].fx.list.map(function (f) { return [f.t, f.dist, f.size]; }), "effects of a group");
            const g = fx.list.find(function (e) { return e.t === "gover"; }).g, G = GRADIENTS[11];
            eq(g.stops.map(function (s) { return s.c.map(Math.round); }), G.stops.map(function (s) { return s.c; }));
            const p = fx.list.find(function (e) { return e.t === "pover"; }).pat;
            eq([p.name, p.w, p.h, Array.from(p.d)], ["Dots", 5, 3, Array.from(pattern.d)]);
            const t = b.layers[8].text, u = a.layers[8].text;
            eq(t.s, u.s + "\n"); eq(plain(t.m), u.m); eq(t.aa, "crisp"); eq(plain(t.warp), u.warp);
            u.runs.forEach(function (r, i) { Object.keys(r).forEach(function (k) { if (k !== "n") { eq(plain(t.runs[i][k]), r[k], "run " + k); } }); });
            u.paras.forEach(function (r, i) { Object.keys(r).forEach(function (k) { if (k !== "n") { eq(plain(t.paras[i][k]), r[k], "paragraph " + k); } }); });
            const s = b.layers[9].smart, link = b.file.links[s.id];
            eq(plain(s.q), a.layers[9].smart.q); eq([link.name, Array.from(link.data)], ["part.png", [1, 2, 3, 4, 5]]);
            const sh = b.layers[3].shape, sw = a.layers[3].shape;
            eq(plain(sh.stroke), plain(sw.stroke)); eq(sh.subs[1].op, "sub"); near(sh.subs[0].pts[0].x + b.layers[3].x, sw.subs[0].pts[0].x + 10, 0.001);
            ok(b.layers[4].stale); ok(!b.layers[3].stale);
            eq(b.paths.map(function (e) { return e.name + e.work; }), ["Work Pathtrue", "Outlinefalse"]);
            eq(b.channels.map(function (c) { return [c.name, c.color.map(Math.round), c.a, c.spot]; }), [["Sky", [0, 255, 0], 0.3, false], ["Gold", [255, 200, 0], 0.8, true]]);
            same(a.channels[0].r, b.channels[0].r, "channel");
            // and once more, now with the old bytes put back
            const c = (await again(b, { big: !big })).st;
            compare(a, c);
            eq(plain(c.layers[1].fx), plain(fx)); eq(plain(c.layers[8].text), plain(t));
        });
    });
});
test("adjustments come back", async function () {
    const st = doc({ w: 8, h: 8 }), edit = { bright: { b: 20, c: -10 }, levels: { m: { b: 5, g: 1.5, w: 240, ob: 3, ow: 250 }, r: { b: 1, g: 1, w: 255, ob: 0, ow: 255 } }, curves: { m: [[0, 10], [100, 140], [255, 250]], b: [[0, 0], [60, 90], [255, 255]] }, exposure: { e: 1.5, o: -0.01, g: 0.9 }, vibrance: { v: 30, s: -20 }, hue: { m: [10, 20, -5], r: [5, -6, 7], colorize: true, co: [200, 40, 3] }, balance: { s: [1, 2, 3], h: [-4, 5, 6], keep: false }, bw: { r: 10, tint: true }, photo: { color: [0, 181, 255], d: 60 }, mixer: { r: [50, 30, 20, 5] }, poster: { n: 7 }, thresh: { t: 99 }, gmap: { rev: true }, select: { abs: true, r: [10, -20, 30, 5] }, lookup: { name: "Test", size: 2, data: Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1]) } };
    st.layers = [layer("pixel", { name: "Background", bg: true, r: Raster.make(4, 255).fillRect(0, 0, 8, 8, [9, 9, 9, 255]) })].concat(Object.keys(ADJUST).map(function (k) { return layer("adjust", { name: k, adj: { t: k, p: Object.assign(ADJUST[k].def(), edit[k]) } }); }));
    st.active = [st.layers[0].id];
    const b = (await again(st)).st;
    st.layers.slice(1).forEach(function (l, i) {
        const m = b.layers[i + 1];
        eq(m.kind, "adjust", l.name); eq(m.adj.t, l.adj.t);
        if (l.adj.t === "lookup") { ok(m.adj.p.file.length > 50); eq(m.adj.p.name, "Test"); return; }
        const x = plain(l.adj.p), y = plain(m.adj.p);
        Object.keys(x).forEach(function (k) { if (k === "g" && l.name === "gmap") { eq(y.g.stops, x.g.stops); return; } if (k === "k" && !x.mono && l.name === "mixer") { return; } eq(y[k], x[k], l.name + "." + k); });
    });
    void neutral;
});
test("grey documents have one channel", async function () {
    const st = doc({ w: 20, h: 10, mode: "gray" });
    st.layers = [layer("pixel", { name: "a", r: Raster.make(4, 255).fillRect(2, 2, 9, 5, [77, 77, 77, 200]) })]; st.active = [st.layers[0].id];
    const parts = join(await writePSD(st, {}));
    eq([parts[13], parts[25]], [2, 1]);
    const b = (await readPSD(parts)).st;
    eq(b.mode, "gray"); eq(b.layers[0].r.pixel(3 - b.layers[0].x, 3 - b.layers[0].y), [77, 77, 77, 200]);
});
test("a see-through picture keeps its colours", async function () {
    const st = doc({ w: 4, h: 1 }); st.layers = [layer("pixel", { r: Raster.make(4, 255).fillRect(0, 0, 4, 1, [200, 100, 50, 128]) })]; st.active = [st.layers[0].id];
    const comp = Uint8ClampedArray.from([200, 100, 50, 128, 200, 100, 50, 255, 0, 0, 0, 0, 10, 20, 30, 64]), q = await readPSD(join(await writePSD(st, { comp: comp }))), d = q.comp.readRect(0, 0, 4, 1);
    [0, 1, 2, 3, 4, 5, 6, 7, 11, 15].forEach(function (i) { near(d[i], comp[i], 2, "sample " + i); });
});
test("damaged files end in an error or a document, never in a hang", async function () {
    const st = rich(255), good = join(await writePSD(st, {}));
    let opened = 0, refused = 0;
    const t0 = Date.now();
    for (let i = 0; i < 260 && Date.now() - t0 < 15000; i++) {
        const b = good.slice(0, i % 4 === 0 ? Math.floor(rnd() * good.length) : good.length), n = 1 + Math.floor(rnd() * 5);
        for (let k = 0; k < n; k++) { const at = Math.floor(rnd() * Math.min(b.length, i % 3 ? b.length : 4000)); b[at] = [0, 255, 128, 127, b[at] ^ 1][Math.floor(rnd() * 5)]; }
        // sizes stay small enough to be a test
        b.set(good.subarray(12, 26), 12);
        try { await readPSD(b); opened++; } catch (e) { refused++; if (/Maximum call|allocation|Invalid array length|undefined|not a function/.test(e.message)) { throw e; } }
    }
    ok(opened > 20 && refused > 5, opened + " opened, " + refused + " refused");
});
