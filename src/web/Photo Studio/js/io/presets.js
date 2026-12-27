/*
    Photo Studio - preset files: swatches (ACO, ASE, ACT, GPL), brushes (ABR),
    patterns (PAT), gradients (GRD), custom shapes (CSH) and styles (ASL)

    All readers take bytes of unknown origin: lengths are checked by Reader,
    counts are capped, and a broken entry ends the list instead of the app.
*/

import { Reader, Writer, unpackRow, packRow } from "./bytes.js";
import { readDesc, writeDesc, get, has, desc, obj, list, str, px, pc, ang, bool, num } from "./descriptor.js";
import { readPattern, readPatterns, patternBody, writePattern, readGradient, gradientV, readPath, writePath, readFx, writeFx } from "./psdparts.js";
import { fromHsb, fromLab, fromCmyk } from "../core/color.js";
import { mapSubs, bounds } from "../core/path.js";
import { brush } from "../core/brush.js";
import { guid } from "./psdwrite.js";

const clip = function (v) { return Math.max(0, Math.min(255, Math.round(v))); };
const said = function (n) { return String(n || "").replace(/^\$\$\$.*=/, ""); };

/* ---------- swatches: [{ n, c }] ---------- */

function colorOf(s, v) {
    if (s === 0) { return v.slice(0, 3).map(function (q) { return clip(q / 257); }); }
    if (s === 1) { return fromHsb(v[0] / 65535 * 360, v[1] / 655.35, v[2] / 655.35).map(clip); }
    if (s === 2) { return fromCmyk(1 - v[0] / 65535, 1 - v[1] / 65535, 1 - v[2] / 65535, 1 - v[3] / 65535).map(clip); }
    if (s === 7) { return fromLab(v[0] / 100, (v[1] << 16 >> 16) / 100, (v[2] << 16 >> 16) / 100).map(clip); }
    if (s === 8) { const g = clip(255 - v[0] / 10000 * 255); return [g, g, g]; }
    return null;
}
export function readSwatches(b, name) {
    const r = new Reader(b), out = [], ext = String(name).toLowerCase().split(".").pop();
    if (ext === "gpl") { new TextDecoder().decode(b).split(/\r?\n/).forEach(function (l) { const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(l); if (m && out.length < 3000) { out.push({ n: m[4] || "Color", c: [clip(+m[1]), clip(+m[2]), clip(+m[3])] }); } }); return out; }
    if (ext === "act" || (b.length === 768 || b.length === 772)) { const n = b.length >= 772 ? Math.min(256, r.u.length > 769 ? b[768] * 256 + b[769] : 256) || 256 : 256; for (let i = 0; i < n && r.left >= 3; i++) { out.push({ n: "Color " + (i + 1), c: [r.u8(), r.u8(), r.u8()] }); } return out; }
    if (b.length > 12 && r.text(4) === "ASEF") {
        r.skip(4);
        const n = Math.min(20000, r.u32());
        for (let i = 0; i < n && r.left > 5; i++) {
            const t = r.u16(), q = r.part(r.u32());
            if (t !== 1) { continue; }
            const len = q.u16();
            let s = "";
            for (let k = 0; k < len; k++) { s += String.fromCharCode(q.u16()); }
            const m = q.text(4), f = function () { return q.f32(); };
            let c = null;
            if (m === "RGB ") { c = [f() * 255, f() * 255, f() * 255]; } else if (m === "CMYK") { c = fromCmyk(f(), f(), f(), f()); } else if (m === "LAB ") { c = fromLab(f() * 100, f(), f()); } else if (m === "Gray") { const g = f() * 255; c = [g, g, g]; }
            if (c) { out.push({ n: s.replace(/\0+$/, "") || "Color", c: c.map(clip) }); }
        }
        return out;
    }
    r.p = 0;
    // version 1 has no names; version 2 follows it and has them
    const v = r.u16(), n = r.u16(), one = [];
    const entry = function (named) { const s = r.u16(), q = [r.u16(), r.u16(), r.u16(), r.u16()], c = colorOf(s, q), nm = named ? r.uni() : "Color " + (one.length + 1); return c ? { n: said(nm) || "Color", c: c } : null; };
    for (let i = 0; i < n && r.left >= 10; i++) { const e = entry(v === 2); if (e) { one.push(e); } }
    if (v === 1 && r.left > 4 && r.u16() === 2) { const m = r.u16(); try { for (let i = 0; i < m; i++) { const e = entry(true); if (e) { out.push(e); } } } catch (e) { /* names cut off */ } }
    return out.length >= one.length ? out : one;
}
export function writeSwatches(l) {
    const w = new Writer();
    [1, 2].forEach(function (v) { w.u16(v).u16(l.length); l.forEach(function (s) { w.u16(0); s.c.forEach(function (q) { w.u16(clip(q) * 257); }); w.u16(0); if (v === 2) { w.uni(s.n); } }); });
    return w.done();
}

/* ---------- brushes: [{ name, b }] ---------- */

function tipData(q, w, h, depth, zip) {
    if (!(w > 0 && h > 0 && w <= 16384 && h <= 16384) || w * h > 1 << 26) { throw new Error("bad size"); }
    const by = depth === 16 ? 2 : 1, d = new Uint8ClampedArray(w * h), row = new Uint8Array(w * by), rows = [];
    if (zip) { for (let y = 0; y < h; y++) { rows.push(q.u16()); } }
    for (let y = 0; y < h; y++) { if (zip) { const s = q.bytes(rows[y]); row.fill(0); unpackRow(s, 0, s.length, row, 0, row.length); } else { row.set(q.bytes(w * by)); } for (let x = 0; x < w; x++) { d[y * w + x] = row[x * by]; } }
    return { w: w, h: h, d: d };
}
const BY = ["off", "fade", "pressure", "tilt", "off", "initial", "direction", "off"];
function dynamics(o, tips) {
    const s = get(o, "Brsh"), g = function (k, v) { return get(o, k, v); }, h = function (k, v) { return get(s, k, v); }, v = function (k) { const q = g(k); return { by: BY[get(q, "bVTy", 0)] || "off", jit: get(q, "jitter", 0), fade: get(q, "fStp", 25), min: get(q, "Mnm ", 0) }; };
    if (!s) { return null; }
    const id = h("sampledData", ""), b = brush({ size: Math.max(1, h("Dmtr", 13)), hard: h("Hrdn", 100), angle: h("Angl", 0), round: Math.max(1, h("Rndn", 100)), space: Math.max(1, h("Spcn", 25)), spaceOn: h("Intr", true) !== false, flipX: h("flipX", false), flipY: h("flipY", false), smooth: true, noise: g("Nose", false), wet: g("Wtdg", false) });
    if (s.cls === "sampledBrush") { b.tip = tips[id] || null; if (!b.tip) { return null; } }
    if (g("useTipDynamics", false)) { const z = v("szVr"), a = v("angleDynamics"), r = v("roundnessDynamics"); b.shape = { on: true, size: z.jit, sizeBy: z.by, fade: z.fade, min: g("minimumDiameter", 0), angle: a.jit, angleBy: a.by, round: r.jit, rmin: g("minimumRoundness", 25) }; }
    if (g("useScatter", false)) { const z = v("scatterDynamics"), c = v("countDynamics"); b.spread = { on: true, amount: z.jit, both: g("bothAxes", true), count: Math.max(1, g("Cnt ", 1)), countJ: c.jit }; }
    if (g("useColorDynamics", false)) { b.color = { on: true, mix: v("clVr").jit, hue: g("H   ", 0), sat: g("Strt", 0), bri: g("Brgh", 0), pure: g("purity", 0) }; }
    if (g("usePaintDynamics", false)) { const p = v("prVr"), q = v("opVr"); b.flowing = { on: true, op: q.jit, opBy: q.by, flow: p.jit, flowBy: p.by, fade: q.fade }; }
    return b;
}
export function readBrushes(b) {
    const r = new Reader(b), v = r.u16(), out = [];
    if (v === 1 || v === 2) {
        const n = r.u16();
        for (let i = 0; i < n && r.left > 6; i++) {
            const t = r.u16(), q = r.part(r.u32());
            try {
                if (t === 1) { q.skip(4); const sp = q.u16(), size = q.u16(), round = q.u16(), angle = q.i16(), hard = q.u16(); out.push({ name: "Brush " + (i + 1), b: brush({ size: size || 1, round: round, angle: angle, hard: hard, space: sp || 25 }) }); } else if (t === 2) {
                    q.skip(4);
                    const sp = q.u16(), name = v === 2 ? q.uni() : "";
                    q.skip(9);
                    const T = q.i32(), L = q.i32(), B = q.i32(), R = q.i32(), dep = q.u16(), zip = q.u8(), tip = tipData(q, R - L, B - T, dep, zip);
                    out.push({ name: said(name) || "Brush " + (i + 1), b: brush({ size: Math.max(tip.w, tip.h), hard: 100, space: sp || 25, tip: tip }) });
                }
            } catch (e) { /* the next one may be fine */ }
        }
        return out;
    }
    if (v < 6 || v > 10) { throw new Error("unknown brush file"); }
    const sub = r.u16(), tips = {}, order = [];
    let set = null;
    while (r.left >= 12) {
        if (r.text(4) !== "8BIM") { break; }
        const k = r.text(4), n = r.u32(), q = r.part(Math.min(n, r.left));
        if (n % 4 && r.left) { r.skip(Math.min(r.left, 4 - n % 4)); }
        if (k === "samp") {
            while (q.left > 4) {
                const len = q.u32(), p = q.part(len);
                q.skip(Math.min(q.left, (4 - len % 4) % 4));
                try { const id = p.pascal(1); p.skip(sub === 1 ? 10 : 264); const T = p.i32(), L = p.i32(), B = p.i32(), R = p.i32(), dep = p.u16(), zip = p.u8(); tips[id] = tipData(p, R - L, B - T, dep, zip); order.push(id); } catch (e) { /* the next one may be fine */ }
            }
        } else if (k === "desc") { if (q.u32() === 16) { set = readDesc(q); } }
    }
    get(set, "Brsh", []).slice(0, 5000).forEach(function (e, i) { let d = null; try { d = dynamics(e.v, tips); } catch (x) { d = null; } if (d) { out.push({ name: said(get(e.v, "Nm  ", "")) || "Brush " + (i + 1), b: d }); } });
    if (!out.length) { order.forEach(function (id, i) { const t = tips[id]; out.push({ name: "Brush " + (i + 1), b: brush({ size: Math.max(t.w, t.h), hard: 100, tip: t }) }); }); }
    return out;
}
// version 6, sub version 2, which keeps the dynamics
export function writeBrushes(l) {
    const w = new Writer(65536), YB = function (k) { return Math.max(0, BY.indexOf(k)); }, ids = [];
    const dyn = function (by, jit, fade, min) { return obj("brVr", { bVTy: num(YB(by)), fStp: num(fade || 25), jitter: pc(jit || 0), "Mnm ": pc(min || 0) }); };
    w.u16(6).u16(2);
    const block = function (k, fn) { w.text("8BIM").text(k); w.sized(fn, { pad: 4, inside: true }); };
    block("samp", function () {
        l.forEach(function (e, i) {
            const t = e.b.tip;
            if (!t) { return; }
            ids[i] = guid();
            w.sized(function () {
                w.pascal(ids[i], 1).zeros(264).i32(0).i32(0).i32(t.h).i32(t.w).u16(8).u8(1);
                const rows = [], row = new Uint8Array(t.w), o = new Uint8Array(t.w * 2 + 16);
                for (let y = 0; y < t.h; y++) { row.set(t.d.subarray(y * t.w, y * t.w + t.w)); rows.push(o.slice(0, packRow(row, 0, t.w, o, 0))); }
                rows.forEach(function (q) { w.u16(q.length); }); rows.forEach(function (q) { w.bytes(q); });
            }, { pad: 4 });
        });
    });
    block("desc", function () {
        w.u32(16);
        writeDesc(w, desc("null", { Brsh: list(l.map(function (e, i) {
            const b = e.b, s = b.shape, sc = b.spread, c = b.color, f = b.flowing, base = { Dmtr: px(b.size), Angl: ang(b.angle), Rndn: pc(b.round) };
            const tip = b.tip ? obj("sampledBrush", Object.assign(base, { "Nm  ": str(e.name), Spcn: pc(b.space), Intr: bool(b.spaceOn !== false), flipX: bool(b.flipX), flipY: bool(b.flipY), sampledData: str(ids[i]) })) : obj("computedBrush", Object.assign(base, { Hrdn: pc(b.hard), Spcn: pc(b.space), Intr: bool(b.spaceOn !== false), flipX: bool(b.flipX), flipY: bool(b.flipY) }));
            return obj("brushPreset", { "Nm  ": str(e.name), Brsh: tip, useTipDynamics: bool(s.on), minimumDiameter: pc(s.min), minimumRoundness: pc(s.rmin), szVr: dyn(s.sizeBy, s.size, s.fade), angleDynamics: dyn(s.angleBy, s.angle, s.fade), roundnessDynamics: dyn("off", s.round), useScatter: bool(sc.on), "Cnt ": num(sc.count), bothAxes: bool(sc.both), countDynamics: dyn("off", sc.countJ), scatterDynamics: dyn("off", sc.amount), usePaintDynamics: bool(f.on), prVr: dyn(f.flowBy, f.flow, f.fade), opVr: dyn(f.opBy, f.op, f.fade), useColorDynamics: bool(c.on), clVr: dyn("off", c.mix), "H   ": pc(c.hue), Strt: pc(c.sat), Brgh: pc(c.bri), purity: pc(c.pure), Wtdg: bool(b.wet), Nose: bool(b.noise), "Rpt ": bool(false), useTexture: bool(false), useBrushSize: bool(true) });
        })) }));
    });
    return w.done();
}

/* ---------- patterns: [{ id, name, w, h, d }] ---------- */

export function readPatternFile(b) { const r = new Reader(b), out = []; if (r.text(4) !== "8BPT" || r.u16() !== 1) { throw new Error("unknown pattern file"); } const n = Math.min(5000, r.u32()); try { for (let i = 0; i < n; i++) { const p = readPattern(r); if (p) { out.push(p); } } } catch (e) { if (!out.length) { throw e; } } return out; }
export function writePatternFile(l) { const w = new Writer(65536); w.text("8BPT").u16(1).u32(l.length); l.forEach(function (p) { patternBody(w, p); }); return w.done(); }

/* ---------- gradients ---------- */

export function readGradients(b) {
    const r = new Reader(b), out = [];
    if (r.text(4) !== "8BGR") { throw new Error("unknown gradient file"); }
    const v = r.u16();
    if (v === 5) { if (r.u32() !== 16) { throw new Error("unknown gradient file"); } get(readDesc(r), "GrdL", []).slice(0, 5000).forEach(function (q) { const g = q.v && (get(q.v, "Grad") || (has(q.v, "Clrs") ? q.v : null)); if (g && has(g, "Clrs")) { out.push(readGradient(g)); } }); return out; }
    if (v !== 3) { throw new Error("unknown gradient file"); }
    // the old layout: names of one byte letters, 16 bit colours
    const n = r.u16();
    // noise gradients have another layout: what comes before one is kept, the rest of the file cannot be read
    try { for (let i = 0; i < n; i++) {
        const name = r.text(r.u8()), g = { name: said(name) || "Gradient", stops: [], alphas: [], smooth: 1 };
        for (let k = r.u16(); k > 0; k--) { const at = r.u32(), mid = r.u32(), m = r.u16(), q = [r.u16(), r.u16(), r.u16(), r.u16()], t = r.u16(); g.stops.push({ p: Math.min(1, at / 4096), m: Math.min(1, mid / 100), c: t === 1 ? "fg" : t === 2 ? "bg" : colorOf(m, q) || [0, 0, 0] }); }
        for (let k = r.u16(); k > 0; k--) { const at = r.u32(), mid = r.u32(), a = r.u16(); g.alphas.push({ p: Math.min(1, at / 4096), m: Math.min(1, mid / 100), a: Math.min(1, a / 255) }); }
        r.skip(6);
        [g.stops, g.alphas].forEach(function (l) { l.sort(function (x, y) { return x.p - y.p; }); for (let k = 0; k < l.length; k++) { l[k].m = k + 1 < l.length ? l[k + 1].m : 0.5; } });
        if (g.stops.length > 1 && g.alphas.length > 1) { out.push(g); }
    } } catch (e) { if (!out.length) { throw e; } }
    return out;
}
export function writeGradients(l) { const w = new Writer(); w.text("8BGR").u16(5).u32(16); writeDesc(w, desc("null", { GrdL: list(l.map(function (g) { return obj("Grdn", { Grad: gradientV(g) }); })) })); return w.done(); }

/* ---------- custom shapes: [{ id, name, subs in 0..1, k: height / width }] ---------- */

export function readShapes(b) {
    const r = new Reader(b), out = [];
    if (r.text(4) !== "cush" || r.u32() !== 2) { throw new Error("unknown shape file"); }
    const n = Math.min(5000, r.u32());
    for (let i = 0; i < n && r.left > 12; i++) {
        const name = r.uni();
        while (r.p % 4) { r.skip(1); }
        if (r.u32() !== 1) { break; }
        const q = r.part(r.u32());
        try {
            const id = q.pascal(1), T = q.i32(), L = q.i32(), B = q.i32(), R = q.i32(), w = R - L, h = B - T, s = readPath(q, w, h), x = bounds(s);
            if (s.length && x && w > 0 && h > 0) { out.push({ id: id || guid(), name: said(name) || "Shape", subs: mapSubs(s, function (a, c) { return [(a - x.x) / (x.w || 1), (c - x.y) / (x.h || 1)]; }), k: (x.h || 1) / (x.w || 1) }); }
        } catch (e) { /* the next one may be fine */ }
        while (r.p % 4 && r.left) { r.skip(1); }
    }
    return out;
}
export function writeShapes(l) {
    const w = new Writer();
    w.text("cush").u32(2).u32(l.length);
    l.forEach(function (s) { const W = 1000, H = Math.max(1, Math.round(1000 * (s.k || 1))); w.uni(s.name); w.pad(4); w.u32(1); w.sized(function () { w.pascal(/^[\da-f-]{36}$/i.test(s.id) ? s.id : guid(), 1); w.i32(0).i32(0).i32(H).i32(W); writePath(w, mapSubs(s.subs, function (x, y) { return [x * W, y * H]; }), W, H); }); w.pad(4); });
    return w.done();
}

/* ---------- layer styles: [{ name, fx, op, fo, mode }] ---------- */

export function readStyles(b, modeOf) {
    const r = new Reader(b), out = [], pats = {};
    if (r.u16() !== 2 || r.text(4) !== "8BSL") { throw new Error("unknown style file"); }
    r.u16();
    readPatterns(r.bytes(r.u32()), pats);
    const n = Math.min(5000, r.u32());
    for (let i = 0; i < n && r.left > 8; i++) {
        const len = r.u32(), q = r.part(len);
        r.skip(Math.min(r.left, (4 - len % 4) % 4));
        try {
            q.u32();
            const a = readDesc(q);
            q.u32();
            const s = readDesc(q), fx = get(s, "Lefx"), bo = get(s, "blendOptions"), o = { name: said(get(a, "Nm  ", "Style")), fx: fx ? readFx(fx, function (id) { return pats[id] || null; }) : { on: true, list: [] } };
            if (bo) { if (has(bo, "Opct")) { o.op = get(bo, "Opct", 100) / 100; } if (has(bo, "fillOpacity")) { o.fo = get(bo, "fillOpacity", 100) / 100; } if (modeOf && has(bo, "Md  ")) { o.mode = modeOf(get(bo, "Md  ")); } }
            out.push(o);
        } catch (e) { /* the next one may be fine */ }
    }
    return out;
}
export function writeStyles(l) {
    const w = new Writer(65536), pats = {};
    l.forEach(function (s) { s.fx.list.forEach(function (e) { [e.pat, e.fill && e.fill.pat].forEach(function (p) { if (p) { pats[p.id] = p; } }); }); });
    w.u16(2).text("8BSL").u16(3);
    w.sized(function () { Object.keys(pats).forEach(function (k) { writePattern(w, pats[k]); }); });
    w.u32(l.length);
    l.forEach(function (s) {
        w.sized(function () {
            w.u32(16);
            writeDesc(w, desc("null", { "Nm  ": str(s.name), Idnt: str(guid()) }));
            w.u32(16);
            const fx = readDesc(new Reader(writeFx(s.fx).subarray(8))), o = { Lefx: { t: "Objc", v: Object.assign(fx, { cls: "Lefx" }) } };
            if (s.op !== undefined || s.fo !== undefined) { o.blendOptions = obj("blendOptions", { Opct: pc((s.op === undefined ? 1 : s.op) * 100), fillOpacity: pc((s.fo === undefined ? 1 : s.fo) * 100) }); }
            writeDesc(w, desc("Styl", o));
        }, { pad: 4 });
    });
    return w.done();
}
