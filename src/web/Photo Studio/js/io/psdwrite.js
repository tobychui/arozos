/*
    Photo Studio - layered documents (PSD and PSB), written

    writePSD(st, { comp, thumb, big }) gives the parts of the file as a list
    of Uint8Arrays, ready for a Blob. comp is the finished picture as RGBA
    samples of the whole canvas, thumb { w, h, d } a small JPEG.
*/

import { Reader, Writer, deflate, packRow } from "./bytes.js";
import { readDesc, writeDesc, desc, dbl, px, num, str, en, list, raw } from "./descriptor.js";
import { encode, fromText } from "./engine.js";
import { writeFx, fillKey, fillDesc, strokeDesc, writeAdjust, writePattern, writePath, ADJ_KEYS } from "./psdparts.js";
import { textKey } from "./psd.js";
import { Raster } from "../core/raster.js";
import { walk } from "../core/model.js";

const BIG = { LMsk: 1, Lr16: 1, Lr32: 1, Layr: 1, Mt16: 1, Mt32: 1, Mtrn: 1, Alph: 1, FMsk: 1, lnk2: 1, FEid: 1, FXid: 1, PxSD: 1 };

export function guid() { const b = new Uint8Array(16); crypto.getRandomValues(b); b[6] = b[6] & 15 | 64; b[8] = b[8] & 63 | 128; const h = Array.from(b, function (v) { return v.toString(16).padStart(2, "0"); }).join(""); return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-"); }

/* ---------- channels ---------- */

function rle(d, w, h, big, both) {
    // d: bytes of the rows one after the other
    const row = d.length / h || 0, lens = new Writer(h * (big ? 4 : 2) + 16), o = new Uint8Array(d.length + h * (Math.ceil(row / 128) + 2) + 16);
    let p = 0;
    for (let y = 0; y < h; y++) { const e = packRow(d, y * row, row, o, p); if (big) { lens.u32(e - p); } else { lens.u16(e - p); } p = e; }
    void w;
    return both ? [lens.done(), o.slice(0, p)] : (function () { const l = lens.done(), r = new Uint8Array(2 + l.length + p); r[1] = 1; r.set(l, 2); r.set(o.subarray(0, p), 2 + l.length); return r; }());
}
function bytesOf(d, to16) {
    if (d instanceof Uint16Array) { const o = new Uint8Array(d.length * 2); for (let i = 0, p = 0; i < d.length; i++, p += 2) { o[p] = d[i] >> 8; o[p + 1] = d[i]; } return o; }
    if (to16) { const o = new Uint8Array(d.length * 2); for (let i = 0, p = 0; i < d.length; i++, p += 2) { o[p] = o[p + 1] = d[i]; } return o; }
    return d instanceof Uint8Array ? d : new Uint8Array(d.buffer, d.byteOffset, d.length);
}
async function pack(d, w, h, max, big) {
    if (!w || !h) { return new Uint8Array(2); }
    if (max === 255) { return rle(bytesOf(d), w, h, big); }
    // 16 bit: differences between neighbours, then deflate
    const o = new Uint8Array(w * h * 2), k = d instanceof Uint16Array ? 1 : 257;
    for (let y = 0, i = 0, p = 0; y < h; y++) { let last = 0; for (let x = 0; x < w; x++, i++, p += 2) { const v = d[i] * k, e = v - last & 65535; o[p] = e >> 8; o[p + 1] = e; last = v; } }
    const z = await deflate(o), r = new Uint8Array(z.length + 2);
    r[1] = 3;
    r.set(z, 2);
    return r;
}
function split(rgba, n) { const a = rgba.length / 4, o = []; for (let c = 0; c < n; c++) { const d = rgba instanceof Uint16Array ? new Uint16Array(a) : new Uint8Array(a); for (let i = 0, p = c; i < a; i++, p += 4) { d[i] = rgba[p]; } o.push(d); } return o; }

/* ---------- layers ---------- */

function same(a, b, skip) { if (a === b) { return true; } if (!a || !b) { return false; } const k = Object.keys(a), j = Object.keys(b); return k.length === j.length && k.every(function (q) { return a[q] === b[q] || q === skip; }); }
function keptFor(l, what, obj) { const s = l.src && l.src[what]; return s && s[0] === obj ? s[1] : null; }
const WARPS = function (w) { return { warpStyle: en("warpStyle", w ? w.style : "warpNone"), warpValue: dbl(w ? w.bend : 0), warpPerspective: dbl(w ? w.h : 0), warpPerspectiveOther: dbl(w ? w.v : 0), warpRotate: en("Ornt", w && w.turn ? "Vrtc" : "Hrzn") }; };
const AA = { none: "Anno", sharp: "antiAliasSharp", crisp: "AnCr", strong: "AnSt", smooth: "AnSm" };

function textBlock(l, index) {
    const t = l.text, s = l.src && l.src.text, m = [t.m[0], t.m[1], t.m[2], t.m[3], t.m[4] + l.x, t.m[5] + l.y], w = new Writer();
    if (s && same(s[0], t, "m")) { const b = s[1][0][1].slice(), v = new DataView(b.buffer, b.byteOffset); m.forEach(function (q, i) { v.setFloat64(2 + i * 8, q); }); return b; }
    w.u16(1);
    m.forEach(function (q) { w.f64(q); });
    w.u16(50).u32(16);
    writeDesc(w, desc("TxLr", { "Txt ": str(t.s.replace(/\n/g, "\r").replace(/\v/g, "\x03")), textGridding: en("textGridding", "None"), Ornt: en("Ornt", t.vert ? "Vrtc" : "Hrzn"), AntA: en("Annt", AA[t.aa] || AA.sharp), TextIndex: num(index), EngineData: raw(encode(fromText(t))) }));
    w.u16(1).u32(16);
    writeDesc(w, desc("warp", WARPS(t.warp)));
    w.zeros(16);
    return w.done();
}
function smartBlocks(l) {
    const s = l.smart, was = l.src && l.src.smart, q = [];
    s.q.forEach(function (p) { q.push(p[0] + l.x, p[1] + l.y); });
    let d = null, key = "SoLd", place = null;
    if (was) {
        const b = was[1].find(function (e) { return e[0] === "SoLd" || e[0] === "SoLE"; });
        const r = new Reader(b[1]);
        key = b[0];
        r.skip(12);
        d = readDesc(r);
        const t = d.items.get("Trnf");
        // neither moved nor changed: as it was
        if (was[0] === s && t && t.v.every(function (v, i) { return Math.abs(v.v - q[i]) < 1e-6; })) { return was[1]; }
    }
    const quad = function () { return list(q.map(dbl)); };
    if (!d) {
        place = guid();
        const frac = function () { return { t: "Objc", v: desc("null", { numerator: num(0), denominator: num(600) }) }; };
        d = desc("null", { Idnt: str(s.id), placed: str(place), PgNm: num(1), totalPages: num(1), frameStep: frac(), duration: frac(), frameCount: num(1), Annt: num(16), Type: num(2), Trnf: quad(), nonAffineTransform: quad(), warp: { t: "Objc", v: desc("warp", Object.assign(WARPS(null), { bounds: { t: "Objc", v: desc("Rctn", { "Top ": px(0), Left: px(0), Btom: px(s.h), Rght: px(s.w) }) }, uOrder: num(4), vOrder: num(4) })) }, "Sz  ": { t: "Objc", v: desc("Pnt ", { Wdth: dbl(s.w), Hght: dbl(s.h) }) }, Rslt: { t: "UntF", u: "#Rsl", v: s.res || 72 } });
    } else { const I = d.items; I.set("Idnt", str(s.id)); I.set("Trnf", quad()); if (I.has("nonAffineTransform")) { I.set("nonAffineTransform", quad()); } if (I.has("Sz  ")) { I.set("Sz  ", { t: "Objc", v: desc("Pnt ", { Wdth: dbl(s.w), Hght: dbl(s.h) }) }); } }
    const w = new Writer(), p = new Writer();
    w.text("soLD").u32(4).u32(16);
    writeDesc(w, d);
    p.text("plcL").u32(3).pascal(s.id, 1).u32(1).u32(1).u32(16).u32(2);
    q.forEach(function (v) { p.f64(v); });
    p.u32(0).u32(16);
    const wp = d.items.get("warp");
    writeDesc(p, wp ? wp.v : desc("warp", WARPS(null)));
    return [["PlLd", p.done()], [key, w.done()]];
}
function pathBlock(subs, flags, W, H) { const w = new Writer(); w.u32(3).u32(flags); writePath(w, subs, W, H); return w.done(); }
function shapeBlocks(l, W, H) {
    const s = l.shape, k = keptFor(l, "shape", s);
    if (k && !l.x && !l.y) { return k; }
    const subs = s.subs.map(function (q) { return Object.assign({}, q, { pts: q.pts.map(function (p) { return Object.assign({}, p, { x: p.x + l.x, y: p.y + l.y, ax: p.ax + l.x, ay: p.ay + l.y, bx: p.bx + l.x, by: p.by + l.y }); }) }); }), out = [], w = new Writer(), on = s.stroke && s.stroke.on;
    subs.inverse = s.subs.inverse;
    if (on) { w.text(fillKey(s.fill)); }
    w.u32(16);
    writeDesc(w, fillDesc(s.fill));
    out.push([on ? "vscg" : fillKey(s.fill), w.done()]);
    if (s.stroke || s.fillOn === false) { const q = new Writer(); q.u32(16); writeDesc(q, strokeDesc(Object.assign({}, s, { stroke: s.stroke || { on: false, w: 3, pos: "in", cap: "butt", join: "miter", dash: [], fill: { t: "color", c: [0, 0, 0] } } }))); out.push(["vstk", q.done()]); }
    out.push([on ? "vsms" : "vmsk", pathBlock(subs, 0, W, H)]);
    return out;
}
const word = function (v) { const w = new Writer(8); w.u32(v); return w.done(); };

/* ---------- the whole ---------- */

export async function writePSD(st, o) {
    o = o || {};
    const W = st.w, H = st.h, max = st.max, big = !!o.big, deep = max > 255, gray = st.mode === "gray", nc = gray ? 1 : 3, file = st.file || { res: [], blocks: [], pats: {}, links: {} };
    if (!big && (W > 30000 || H > 30000)) { throw new Error("too big for this format"); }
    // the records from the bottom to the top, groups between two marks
    const recs = [], nos = new Set();
    (function go(l) { l.forEach(function (q) { if (q.kids) { recs.push({ end: true }); go(q.kids); recs.push({ l: q }); } else { recs.push({ l: q }); } }); }(st.layers));
    let free = 1;
    walk(st.layers, function (l) { if (l.no) { free = Math.max(free, l.no + 1); } });
    let texts = 0;
    const need = {}, linked = new Set();
    const usePat = function (p) { if (p && p.id) { need[p.id] = p; } };
    walk(st.layers, function (l) { const f = l.fill || l.shape && l.shape.fill, s = l.shape && l.shape.stroke; [f, s && s.fill].forEach(function (q) { if (q && q.t === "pattern") { usePat(q.pat); } }); if (l.fx) { l.fx.list.forEach(function (e) { usePat(e.pat); if (e.fill) { usePat(e.fill.pat); } }); } if (l.smart) { linked.add(l.smart.id); } });

    const info = new Writer(1 << 16), data = [];
    // an empty document still has one layer, and layers without alpha come first
    const alpha = !(st.layers[0] && st.layers[0].bg && st.layers[0].on && st.layers[0].op === 1);
    info.i16(alpha ? -recs.length : recs.length);
    for (const e of recs) {
        const l = e.l, no = l ? l.no && !nos.has(l.no) ? l.no : free++ : free++;
        nos.add(no);
        e.no = no;
        let box = null, planes = [];
        const vis = l && l.r && !(l.kind === "shape" && !(l.shape.stroke && l.shape.stroke.on)) ? l : null;
        if (vis) { const b = l.bg ? { x: -l.x, y: -l.y, w: W, h: H } : l.r.bounds(); if (b) { box = { x: b.x + l.x, y: b.y + l.y, w: b.w, h: b.h }; const p = split(l.r.readRect(b.x, b.y, b.w, b.h), 4); planes = (l.bg ? [] : [[-1, p[3]]]).concat(gray ? [[0, p[0]]] : [[0, p[0]], [1, p[1]], [2, p[2]]]); } }
        const b = box || { x: 0, y: 0, w: 0, h: 0 }, ch = [];
        if (!planes.length) { planes = [[-1]].concat(gray ? [[0]] : [[0], [1], [2]]); }
        for (const p of planes) { ch.push([p[0], await pack(p[1], b.w, b.h, max, big)]); }
        // masks
        const m = l && l.mask, mw = new Writer(64);
        if (m) {
            const raster = async function (id, r, x, y) { const f = r.fill ? 255 : 0, q = r.bounds(), k = q || { x: 0, y: 0, w: 0, h: 0 }; ch.push([id, await pack(q ? r.readRect(q.x, q.y, q.w, q.h) : null, k.w, k.h, max, big)]); return { t: q ? k.y + y : 0, l: q ? k.x + x : 0, b: q ? k.y + y + k.h : 0, r: q ? k.x + x + k.w : 0, fill: f }; };
            const both = l.vmask && l.vmask.r, flag = (m.link === false ? 1 : 0) | (m.on ? 0 : 2), ext = (m.den < 1 ? 1 : 0) | (m.fea > 0 ? 2 : 0) | (both && l.vmask.fea > 0 ? 8 : 0);
            const rect = function (r) { mw.i32(r.t).i32(r.l).i32(r.b).i32(r.r); };
            let k;
            if (both) { const d = m.r.readRect(-m.x, -m.y, W, H), v = l.vmask.r.readRect(0, 0, W, H); for (let i = 0; i < d.length; i++) { d[i] = (m.on ? d[i] : 255) * (l.vmask.on ? v[i] : 255) / 255 + 0.5; } k = await raster(-2, Raster.fromRect(1, 255, 0, 0, W, H, d, 0), 0, 0); } else { k = await raster(-2, m.r, m.x, m.y); }
            rect(k);
            mw.u8(k.fill).u8((both ? 8 : flag) | (ext ? 16 : 0));
            if (ext) { mw.u8(ext); if (ext & 1) { mw.u8(Math.round(m.den * 255)); } if (ext & 2) { mw.f64(m.fea); } if (ext & 8) { mw.f64(l.vmask.fea); } }
            if (both) { const u = await raster(-3, m.r, m.x, m.y); mw.u8(flag).u8(u.fill); rect(u); }
            while (mw.p < 20 || mw.p % 2) { mw.u8(0); }
        }
        info.i32(b.y).i32(b.x).i32(b.y + b.h).i32(b.x + b.w).u16(ch.length);
        ch.forEach(function (c) { info.i16(c[0]); if (big) { info.u64(c[1].length); } else { info.u32(c[1].length); } data.push(c[1]); });
        info.text("8BIM").text(l && l.mode !== "pass" ? l.mode : "norm").u8(l ? Math.round(l.op * 255) : 255).u8(l && l.clip ? 1 : 0).u8((l && !l.on ? 2 : 0) | (l && l.lock && l.lock.alpha ? 1 : 0) | (l && ["pixel", "text", "smart"].indexOf(l.kind) >= 0 ? 8 : 24)).u8(0);
        info.sized(function () {
            info.sized(function () { if (m) { info.bytes(mw.done()); } });
            info.sized(function () { const F = [[0, 0, 255, 255], [0, 0, 255, 255]], bi = l && l.bif || {}; ["k", "r", "g", "b"].slice(0, nc + 1).forEach(function (c) { (bi[c] || F).forEach(function (q) { info.bytes(q); }); }); F.forEach(function (q) { info.bytes(q); }); });
            info.pascal(l ? l.name : "</Layer group>", 4);
            const block = function (key, d) { info.text("8BIM").text(key); info.sized(function () { info.bytes(d); }, { big: big && BIG[key], pad: 2, inside: true }); }, all = function (q) { q.forEach(function (x) { block(x[0], x[1]); }); }, uni = function (s) { const w = new Writer(64); w.uni(s, false).pad(4); return w.done(); };
            if (!l) { block("lsct", word(3)); block("luni", uni("</Layer group>")); block("lyid", word(no)); return; }
            if (l.fx && l.fx.list.length) { const k = keptFor(l, "fx", l.fx); all(k || [[l.kids ? "lfxs" : "lfx2", writeFx(l.fx)]]); }
            if (l.adj) { all(keptFor(l, "adj", l.adj) || writeAdjust(l.adj)); }
            if (l.kind === "fill") { const w = new Writer(); w.u32(16); writeDesc(w, fillDesc(l.fill)); block(fillKey(l.fill), w.done()); }
            if (l.shape) { all(shapeBlocks(l, W, H)); }
            if (l.vmask) { block("vmsk", pathBlock(l.vmask.subs, (l.vmask.link === false ? 2 : 0) | (l.vmask.on ? 0 : 4), W, H)); }
            if (l.text) { block("TySh", textBlock(l, texts++)); }
            if (l.smart) { all(smartBlocks(l)); }
            if (l.kids) { const w = new Writer(16); w.u32(l.open ? 1 : 2).text("8BIM").text(l.mode); block("lsct", w.done()); }
            block("luni", uni(l.name));
            if (l.bg) { const w = new Writer(8); w.text("bgnd"); block("lnsr", w.done()); }
            block("lyid", word(no));
            const lk = l.lock;
            if (lk || l.bg) { block("lspf", word(l.bg ? 5 : lk.all ? 0x80000000 : (lk.alpha ? 1 : 0) | (lk.paint ? 2 : 0) | (lk.move ? 4 : 0))); }
            if (l.fo < 1) { block("iOpa", Uint8Array.of(Math.round(l.fo * 255), 0, 0, 0)); }
            if (l.tag) { const w = new Writer(8); w.u16(l.tag).zeros(6); block("lclr", w.done()); }
            (l.keep || []).forEach(function (k) { if (k[0] === "lnsr" && l.bg) { return; } if (ADJ_KEYS.indexOf(k[0]) >= 0 && l.adj) { return; } block(k[0], k[1]); });
        });
    }

    /* the document around them */
    const head = new Writer(1 << 14), extra = st.channels || [], count = nc + (alpha ? 1 : 0) + extra.length;
    head.text("8BPS").u16(big ? 2 : 1).zeros(6).u16(count).u32(H).u32(W).u16(deep ? 16 : 8).u16(gray ? 1 : 3).u32(0);
    head.sized(function (w) {
        const res = function (id, fn, name, sig) { w.text(sig || "8BIM").u16(id).pascal(name || "", 2); w.sized(function () { if (fn instanceof Uint8Array) { w.bytes(fn); } else { fn(); } }, { pad: 2 }); };
        res(1005, function () { const d = Math.round(st.dpi * 65536); w.u32(d).u16(1).u16(1).u32(d).u16(1).u16(1); });
        const names = (alpha ? ["Transparency"] : []).concat(extra.map(function (c) { return c.name; }));
        if (extra.length) {
            res(1006, function () { names.forEach(function (n) { w.pascal(n, 1); }); });
            res(1045, function () { names.forEach(function (n) { w.uni(n); }); });
            res(1077, function () { w.u32(1); if (alpha) { w.u16(0).zeros(8).u16(100).u8(0); } extra.forEach(function (c) { const k = c.color || [255, 0, 0]; w.u16(0).u16(k[0] * 257).u16(k[1] * 257).u16(k[2] * 257).u16(0).u16(Math.round((c.a || 0.5) * 100)).u8(c.spot ? 2 : 0); }); });
        }
        res(1037, function () { w.i32(Math.round(st.light === undefined ? 120 : st.light)); });
        res(1049, function () { w.i32(Math.round(st.alt === undefined ? 30 : st.alt)); });
        res(1032, function () { w.u32(1).u32(576).u32(576).u32(st.guides.length); st.guides.forEach(function (g) { w.u32(Math.max(0, Math.round(g.at * 32))).u8(g.v ? 0 : 1); }); });
        const act = recs.filter(function (e) { return e.l && st.active.indexOf(e.l.id) >= 0; }), li = recs.findIndex(function (e) { return e.l && e.l.id === st.active[st.active.length - 1]; });
        res(1024, function () { w.u16(Math.max(0, li)); });
        res(1026, function () { recs.forEach(function () { w.u16(0); }); });
        res(1069, function () { w.u16(act.length); act.forEach(function (e) { w.u32(e.no); }); });
        if (st.icc) { res(1039, st.icc); }
        if (o.thumb) { res(1036, function () { const t = o.thumb, row = (t.w * 24 + 31 >> 5) * 4; w.u32(1).u32(t.w).u32(t.h).u32(row).u32(row * t.h).u32(t.d.length).u16(24).u16(1).bytes(t.d); }); }
        res(1057, function () { w.u32(1).u8(1).uni("ArozOS Photo Studio").uni("ArozOS Photo Studio").u32(1); });
        let n = 2000;
        (st.paths || []).forEach(function (p) { const q = new Writer(); writePath(q, p.subs, W, H); res(p.work ? 1025 : n++, q.done(), p.work ? "" : p.name); });
        file.res.forEach(function (e) { res(e[0], e[2], e[1], e[3]); });
    });

    const lsize = info.p + data.reduce(function (s, d) { return s + d.length; }, 0), lpad = (4 - lsize % 4) % 4, tail = new Writer(1 << 12);
    const block = function (key, fn, pad) { tail.text("8BIM").text(key); tail.sized(fn, { big: big && BIG[key], pad: pad || 4 }); };
    if (deep && alpha) { block("Mt16", function () { }); }
    // patterns: those of the file as they were, then new ones
    const kept = file.blocks.filter(function (b) { return /^Pat[t23]$/.test(b[0]); }), fresh = Object.values(need).filter(function (p) { return !file.pats[p.id]; });
    if (kept.length || fresh.length) { block("Patt", function () { kept.forEach(function (b) { tail.bytes(b[1]).pad(4, tail.p - b[1].length); }); fresh.forEach(function (p) { writePattern(tail, p); }); }); }
    const files = Object.values(file.links).filter(function (f) { return linked.has(f.id) && (f.raw || f.data); });
    if (files.length) { block("lnk2", function () { files.forEach(function (f) { if (f.raw) { tail.u64(f.raw.length).bytes(f.raw).pad(4, tail.p - f.raw.length); return; } tail.sized(function () { tail.text("liFD").u32(2).pascal(f.id, 1).uni(f.name).text((f.type + "    ").slice(0, 4)).zeros(4).u64(f.data.length).u8(0).bytes(f.data); }, { big: true, pad: 4 }); }); }); }
    file.blocks.forEach(function (b) { if (/^(Pat[t23]|lnk[23DE])$/.test(b[0]) || (b[0] === "Txt2" && !textsKept(st, file))) { return; } block(b[0], function () { tail.bytes(b[1]); }); });

    const out = [head.done()], n = new Writer(64), len = function (v) { if (big) { n.u64(v); } else { n.u32(v); } }, bw = big ? 8 : 4, bl = lsize + lpad;
    const layers = [info.done()].concat(data, [new Uint8Array(lpad)]);
    if (deep) {
        len(bw + 4 + 8 + bw + bl + tail.p); len(0); n.u32(0).text("8BIM").text("Lr16"); len(bl);
        out.push(n.done()); layers.forEach(function (d) { out.push(d); });
    } else { len(bw + bl + 4 + tail.p); len(bl); out.push(n.done()); layers.forEach(function (d) { out.push(d); }); out.push(new Uint8Array(4)); }
    out.push(tail.done());

    /* the finished picture, on white where it is see-through */
    const comp = o.comp || new (deep ? Uint16Array : Uint8ClampedArray)(W * H * 4), p = split(comp, alpha ? 4 : 3), planes = p.slice(0, nc);
    if (alpha) { const a = p[3]; planes.forEach(function (d) { for (let i = 0; i < d.length; i++) { if (a[i] < max) { d[i] = d[i] * a[i] / max + max - a[i] + 0.5; } } }); planes.push(a); }
    extra.forEach(function (c) { planes.push(c.r.readRect(0, 0, W, H)); });
    const lens = [Uint8Array.of(0, 1)], rows = [];
    planes.forEach(function (d) { const q = rle(bytesOf(d, deep), W, H, big, true); lens.push(q[0]); rows.push(q[1]); });
    return out.concat(lens, rows);
}
// the shared text data of a document fits only as long as no text changed
function textsKept(st, file) { if (textKey(st) !== file.txt) { return false; } let ok = true; walk(st.layers, function (l) { if (l.text && !(l.src && l.src.text && same(l.src.text[0], l.text, "m"))) { ok = false; } }); return ok; }
export function join(parts) { let n = 0; parts.forEach(function (p) { n += p.length; }); const o = new Uint8Array(n); n = 0; parts.forEach(function (p) { o.set(p, n); n += p.length; }); return o; }
