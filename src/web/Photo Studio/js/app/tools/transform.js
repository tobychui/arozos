/*
    Photo Studio - Free Transform for layers, selected pixels, selections and
    paths, with Warp, Puppet Warp and Content-Aware Scale

    While it runs X holds everything: the state before, a box B around what
    is changed and the four places q its corners are moved to. The change is
    the matrix that takes B to q, so scaling, turning, skewing and distorting
    can be mixed in any order.
*/

import { app, T, now, commit, live, emit, opt, setOpt, swap } from "../state.js";
import { el, numField, select, iconBtn, check, toast, ask, busy, breathe } from "../ui.js";
import { tool, tools, setTool } from "../bars.js";
import { stage, toScreen, redraw, reachOf } from "../stage.js";
import { fail } from "../commands.js";
import { label, finish, knob, snapSpots, snapBox, snapPoint, noLines, choice, button, handleArrow } from "./kit.js";
import { put, patch, alter, find, box, ALL, chosen, layer, insert, walk, lead } from "../../core/model.js";
import { union, Raster } from "../../core/raster.js";
import { toQuad, at, inverse, mul, move, resample, quadOf, boxOf, sheet, onSheet, warp, reader } from "../../core/transform.js";
import { mapSubs, bounds } from "../../core/path.js";
import { transformLayer, redraw as rerender, vmaskRaster } from "../render.js";
import { bend, WARPS } from "../type.js";
import { pinMap, seams } from "../../core/pins.js";
import { active } from "../paths.js";
import { lift, stamp } from "./move.js";
import * as O from "../ops.js";

let X = null, G = null, back = null, pend = 0;
const opts = function () { return opt("transform", { how: "bicubic", link: false, mesh: true, rigid: "normal", skin: false }); };
const HOWS = [["nearest", "Nearest Neighbor"], ["bilinear", "Bilinear"], ["bicubic", "Bicubic"], ["smoother", "Bicubic Smoother"], ["sharper", "Bicubic Sharper"]];
const M = function () { return toQuad(X.B, X.q); };
const refAt = function () { return at(M(), X.B.x + X.B.w * X.ref[0], X.B.y + X.B.h * X.ref[1]); };
const corners = function (b) { return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]]; };

/* ---------- what is transformed ---------- */

function leaves(l) { const out = []; l.forEach(function (q) { if (q.kids) { walk(q.kids, function (k) { if (!k.kids) { out.push(k); } }); } else { out.push(q); } }); return out; }
function subject(o) {
    let st = now();
    if (o.sel) { if (!st.sel) { O.stop("There is no selection."); } return { kind: "sel", st: st, B: st.sel.bounds() }; }
    const p = active(st), pathTool = back && /^(pathsel|direct|pen|freepen|convert|addpoint|delpoint)$/.test(back);
    if (p && pathTool && !o.place && p.subs.length) { const b = bounds(p.subs); if (b && (b.w > 0 || b.h > 0)) { return { kind: "path", st: st, path: p, B: { x: b.x, y: b.y, w: Math.max(b.w, 0.01), h: Math.max(b.h, 0.01) } }; } }
    if (st.sel && !o.place) { const f = lift(st, false); if (f.x0 === undefined) { f.x0 = f.y0 = 0; } const b = f.r.bounds(); return { kind: "float", st: st, f: f, B: { x: b.x + f.x, y: b.y + f.y, w: b.w, h: b.h } }; }
    if (!st.active.length) { O.stop("No layer is selected."); }
    // the Background becomes a normal layer, as it cannot be moved
    const bg = st.layers[0].bg && st.active.includes(st.layers[0].id);
    if (bg) { st = patch(st, st.layers[0].id, { bg: undefined, name: T("Layer 0"), lock: null }); }
    if (st.target === "mask" && lead(st).mask && !lead(st).mask.link) { const m = lead(st).mask, b = m.r.bounds(); if (b) { return { kind: "mask", st: st, l: [lead(st)], B: { x: b.x + m.x, y: b.y + m.y, w: b.w, h: b.h } }; } }
    const l = O.movable(st, O.linked(st));
    if (!l.length) { O.stop("The layer is locked."); }
    const B = l.reduce(function (a, q) { const b = box(q); return b && b !== ALL ? union(a, b) : a; }, null);
    if (!B || B.w > 1e6) { O.stop("There is nothing in this layer to transform."); }
    return { kind: "layers", st: st, l: l, B: B };
}
function start(o) {
    if (X) { if (o.mode && !o.sel) { setMode(o.mode); } return true; }
    back = app.tool && app.tool.id;
    const s = subject(o), soft = /warp|puppet|seam/.test(o.mode);
    if (soft && s.kind === "layers") {
        const bad = leaves(s.l).filter(function (q) { return q.kind === "text" || q.kind === "smart"; });
        if (bad.length) { ask("Photo Studio", T("Type and smart objects must be rasterized for this. They will no longer be editable. Continue?"), T("Rasterize"), function () { O.rasterize(bad.map(function (q) { return q.id; })); app.transform(o); }); return false; }
    }
    if (soft && (s.kind === "sel" || s.kind === "path") && o.mode !== "warp") { O.stop("This works on layers and selected pixels."); }
    X = Object.assign(s, { q: corners(s.B), ref: [0.5, 0.5], mode: o.mode || "free", undo: [], place: o.place, pins: [], sheet: null, style: "warpCustom", w: { bend: 50, h: 0, v: 0, turn: false }, spots: snapSpots(s.st, { sel: true, layers: s.l ? s.l.map(function (l) { return l.id; }) : [] }) });
    if (X.mode === "warp") { X.sheet = sheet(X.B); }
    setTool("xform");
    preview();
    return true;
}
app.transform = function (o) { return start(o || {}); };
// the handle of the box the Move tool shows at a place: the arrow for it, or null
app.overBox = function (p) {
    const st = now(), l = st ? O.movable(st, chosen(st)) : [];
    if (!l.length || st.sel) { return null; }
    const B = l.reduce(function (a, q) { const b = box(q); return b && b !== ALL ? union(a, b) : a; }, null);
    if (!B) { return null; }
    const at = H8.map(function (h) { return toScreen(B.x + B.w * h[0], B.y + B.h * h[1]); });
    let n = -1, d = 8;
    at.forEach(function (q, i) { const e = Math.hypot(q[0] - p.sx, q[1] - p.sy); if (e < d) { d = e; n = i; } });
    return n < 0 ? null : handleArrow([at[0], at[2], at[6]], H8[n]);
};
app.grabBox = function (p, e) {
    if (!app.overBox(p)) { return false; }
    start({});
    tools().xform.down(p, e);
    return true;
};

/* ---------- the change, shown and made ---------- */

const bent = function () { return X.mode === "warp" || X.mode === "puppet"; };
// where a place (u, v) of the box goes
function mapping() {
    if (X.mode === "puppet") { const f = pinMap(X.pins, opts().rigid), B = X.B; return function (u, v) { return f(B.x + u * B.w, B.y + v * B.h); }; }
    if (X.style !== "warpCustom") { const f = bend(Object.assign({ style: X.style }, X.w), X.B), m = M(); return function (u, v) { const p = f(u, v); return at(m, p[0], p[1]); }; }
    const s = X.sheet;
    return function (u, v) { return onSheet(s, u, v); };
}
function xfOf(r, x, y, m, map) {
    const b = r.bounds();
    if (!b) { return null; }
    if (map) { const n = 24, p = []; for (let j = 0; j <= n; j++) { for (let i = 0; i <= n; i++) { p.push(map((b.x + x + b.w * i / n - X.B.x) / X.B.w, (b.y + y + b.h * j / n - X.B.y) / X.B.h)); } } return { src: r, mesh: { n: n, p: p }, box: roomy(boxOf(p)) }; }
    const k = mul(m, move(x, y));
    return { src: r, m: k, box: roomy(boxOf(quadOf(k, b))), near: opts().how === "nearest" };
}
function roomy(b) { return { x: Math.floor(b.x) - 1, y: Math.floor(b.y) - 1, w: Math.ceil(b.w) + 3, h: Math.ceil(b.h) + 3 }; }
function pathMap(map, m) { return map ? function (x, y) { return map((x - X.B.x) / X.B.w, (y - X.B.y) / X.B.h); } : function (x, y) { return at(m, x, y); }; }
function preview() { cancelAnimationFrame(pend); pend = requestAnimationFrame(show); }
function show() {
    if (!X) { return; }
    const st = X.st, map = bent() ? mapping() : null, m = map ? null : M();
    if (X.kind === "sel") { live(put(st, { sel: map ? warp(st.sel, X.B, map, 16) : resample(st.sel, m, "nearest") })); return; }
    if (X.kind === "path") { live(X.path.set(mapPath(X.path.subs, pathMap(map, m)))); return; }
    if (X.kind === "mask") { live(patch(st, X.l[0].id, function (l) { return { mask: maskOf(l.mask, m, map, true) }; })); return; }
    if (X.kind === "float") {
        const f = X.f, l = X.f.id && find(st, f.id), t = f.t;
        if (t.kind !== "layer") { live(put(t.set(stamp(f.base, map ? warp(f.r, X.B, map, 16) : resample(f.r, mul(m, move(f.x, f.y)), "nearest"), -t.x, -t.y)), { sel: null })); return; }
        const top = layer("pixel", { name: "", r: new Raster(4, st.max), xf: xfOf(f.r, f.x, f.y, m, map), mode: l.mode, op: l.op, clip: l.clip });
        live(put(insert(patch(st, f.id, { r: f.base }), top, f.id), { sel: null }));
        return;
    }
    let s = st;
    X.l.forEach(function (l) { s = alter(s, l.id, function (q) { return ghost(q, m, map); }); });
    live(s);
}
function maskOf(k, m, map, fast) { return Object.assign({}, k, map ? { x: 0, y: 0, r: warp(k.r.shifted(k.x, k.y), X.B, map, fast ? 14 : 0) } : { x: 0, y: 0, r: resample(k.r, mul(m, move(k.x, k.y)), fast ? "nearest" : opts().how) }); }
function mapPath(subs, f) { const s = mapSubs(subs, f); s.inverse = subs.inverse; return s; }
function ghost(l, m, map) {
    const n = Object.assign({}, l);
    if (l.mask && l.mask.link && !l.mask.r.fill) { n.mask = maskOf(l.mask, m, map, true); } else if (l.mask && l.mask.link && l.mask.r.bounds()) { n.mask = maskOf(l.mask, m, map, true); }
    if (l.vmask && l.vmask.link !== false) { const s = mapPath(l.vmask.subs, pathMap(map, m)); n.vmask = Object.assign({}, l.vmask, { subs: s, r: vmaskRaster(s, X.st.w, X.st.h) }); }
    if (l.kids) { n.kids = l.kids.map(function (k) { return ghost(k, m, map); }); return n; }
    if (l.r && l.kind !== "fill" && l.kind !== "adjust") { const x = xfOf(l.r, l.x, l.y, m, map); if (x) { n.xf = x; } }
    return n;
}
function made(l, m, map) {
    if (!map) { return transformLayer(l, m, X.st, { how: opts().how }); }
    const n = Object.assign({}, l);
    if (l.mask && l.mask.link) { n.mask = maskOf(l.mask, m, map, false); }
    if (l.vmask && l.vmask.link !== false) { const s = mapPath(l.vmask.subs, pathMap(map)); n.vmask = Object.assign({}, l.vmask, { subs: s, r: vmaskRaster(s, X.st.w, X.st.h) }); }
    if (l.kids) { n.kids = l.kids.map(function (k) { return made(k, m, map); }); return n; }
    if (l.kind === "shape") { const f = pathMap(map), s = mapSubs(l.shape.subs, function (x, y) { return f(x + l.x, y + l.y); }); s.inverse = l.shape.subs.inverse; return rerender(n, X.st, { x: 0, y: 0, shape: Object.assign({}, l.shape, { subs: s }) }); }
    if (l.kind === "pixel" && l.r.bounds()) { const b = l.r.bounds(); n.r = warp(l.r.shifted(l.x, l.y), { x: b.x + l.x, y: b.y + l.y, w: b.w, h: b.h }, function (u, v) { return map((b.x + l.x + u * b.w - X.B.x) / X.B.w, (b.y + l.y + v * b.h - X.B.y) / X.B.h); }); n.x = n.y = 0; }
    return n;
}
const still = function () { if (X.mode === "puppet") { return !X.pins.some(function (p) { return Math.hypot(p.x - p.x0, p.y - p.y0) > 0.01; }); } if (X.mode === "warp" && X.style !== "warpCustom") { return false; } const c = X.mode === "warp" ? sheet(X.B) : corners(X.B), l = X.mode === "warp" ? X.sheet : X.q; return c.every(function (p, i) { return Math.hypot(p[0] - l[i][0], p[1] - l[i][1]) < 0.01; }); };
async function done() {
    if (!X) { return; }
    const x = X, name = x.place ? "Place" : x.mode === "seam" ? "Content-Aware Scale" : x.mode === "warp" ? "Warp" : x.mode === "puppet" ? "Puppet Warp" : x.kind === "sel" ? "Transform Selection" : x.kind === "path" ? "Free Transform Path" : "Free Transform";
    if (still()) { over(); live(null); return; }
    const big = x.B.w * x.B.h > 4e6;
    if (big) { busy(T(name) + "..."); await breathe(); }
    try {
        const s = x.mode === "seam" ? carve() : result();
        if (!bent() && x.mode !== "seam") { app.lastTransform = { m: M(), how: opts().how }; }
        over();
        if (x.place) { swap(s.st); } else { commit(name, s.st); if (s.float) { app.tab.float = Object.assign({}, s.float, { st: now() }); } }
    } finally { busy(); }
}
function result() {
    const st = X.st, map = bent() ? mapping() : null, m = map ? null : M(), how = opts().how;
    if (X.kind === "sel") { const r = map ? warp(st.sel, X.B, map) : resample(st.sel, m, "bilinear"), s = r.cropTo(0, 0, st.w, st.h).trim(); return { st: put(st, { sel: s.bounds() ? s : null }) }; }
    if (X.kind === "path") { return { st: X.path.set(mapPath(X.path.subs, pathMap(map, m))) }; }
    if (X.kind === "mask") { return { st: patch(st, X.l[0].id, function (l) { return { mask: maskOf(l.mask, m, map, false) }; }) }; }
    if (X.kind === "float") {
        const f = X.f, t = f.t, go = function (r, h) { return map ? warp(r, X.B, map) : resample(r, m, h); }, r = go(f.r.shifted(f.x, f.y), how), sel = go(st.sel, "bilinear").cropTo(0, 0, st.w, st.h).trim(), s = put(st, { sel: sel.bounds() ? sel : null });
        return { st: t.set(stamp(f.base, r, -t.x, -t.y, t.l && t.l.lock && t.l.lock.alpha), s), float: sel.bounds() ? { id: f.id, t: t, base: f.base, r: r, x: 0, y: 0, x0: 0, y0: 0, sel: sel } : null };
    }
    let s = st;
    X.l.forEach(function (l) { s = alter(s, l.id, function (q) { return made(q, m, map); }); });
    return { st: s };
}
function over() { X = null; G = null; noLines(); const b = back; back = null; cancelAnimationFrame(pend); if (app.tool && app.tool.id === "xform") { setTool(b && tools()[b] ? b : "move"); } }
function cancel() {
    if (!X) { return; }
    const place = X.place, h = app.tab.hist;
    over();
    if (place && h.at > 0) { h.go(h.at - 1); h.items.length = h.at + 1; }
    live(null);
    emit("doc", { history: true });
}

/* ---------- Content-Aware Scale ---------- */

function carve() {
    const q = X.q, b = X.B, nx = Math.min(q[0][0], q[1][0]), ny = Math.min(q[0][1], q[3][1]), W = Math.max(1, Math.round(Math.abs(q[1][0] - q[0][0]))), H = Math.max(1, Math.round(Math.abs(q[3][1] - q[0][1])));
    const go = function (r) {
        let d = r.readRect(b.x, b.y, b.w, b.h), w = b.w, h = b.h;
        [0, 1].forEach(function (turn) {
            const n = turn ? H : W, len = turn ? h : w;
            if (n === len) { return; }
            // looked at in small, lengths along x
            const lw = turn ? h : w, lh = turn ? w : h, k = Math.min(1, 420 / Math.max(lw, lh)), sw = Math.max(4, Math.round(lw * k)), sh = Math.max(4, Math.round(lh * k)), g = new Float32Array(sw * sh), keep = opts().skin ? new Float32Array(sw * sh) : null, mx = r.max;
            for (let y = 0; y < sh; y++) { for (let x = 0; x < sw; x++) { const X1 = Math.min(lw - 1, (x + 0.5) / k | 0), Y1 = Math.min(lh - 1, (y + 0.5) / k | 0), p = (turn ? X1 * w + Y1 : Y1 * w + X1) * 4, R = d[p] / mx, G1 = d[p + 1] / mx, B1 = d[p + 2] / mx, a = d[p + 3] / mx; g[y * sw + x] = (0.3 * R + 0.59 * G1 + 0.11 * B1) * a + (1 - a) * 0.5; if (keep) { const c = Math.max(R, G1, B1) - Math.min(R, G1, B1); keep[y * sw + x] = a > 0.5 && R > 0.35 && R > G1 && G1 > B1 * 0.9 && c > 0.06 && c < 0.6 ? 1 : 0; } } }
            const N = Math.max(2, Math.round(n * k)), map = seams(g, sw, sh, N, keep), nw = turn ? w : n, nh = turn ? n : h, o = new d.constructor(nw * nh * 4), get = reader(d, w, h, 4, mx, "bicubic", true), px = [0, 0, 0, 0];
            for (let y = 0; y < nh; y++) { for (let x = 0; x < nw; x++) { const a = ((turn ? y : x) + 0.5) / n * N, c = Math.min(sh - 1, Math.max(0, ((turn ? x : y) + 0.5) * k - 0.5)), c0 = Math.floor(c), c1 = Math.min(sh - 1, c0 + 1), i = Math.min(N - 1, Math.floor(a)), f = a - i, line = function (j) { return map[j * (N + 1) + i] * (1 - f) + map[j * (N + 1) + i + 1] * f; }, s = (line(c0) * (1 - c + c0) + line(c1) * (c - c0)) / sw * lw; if (turn) { get(x + 0.5, s, px); } else { get(s, y + 0.5, px); } const p = (y * nw + x) * 4; for (let e = 0; e < 4; e++) { o[p + e] = px[e]; } } }
            d = o; w = nw; h = nh;
        });
        return Raster.fromRect(4, r.max, Math.round(nx), Math.round(ny), w, h, d);
    };
    if (X.kind === "float") { const f = X.f, t = f.t, m = M(), r = go(f.r.shifted(f.x, f.y)), sel = resample(X.st.sel, m, "bilinear").cropTo(0, 0, X.st.w, X.st.h).trim(); return { st: t.set(stamp(f.base, r, -t.x, -t.y), put(X.st, { sel: sel.bounds() ? sel : null })) }; }
    let s = X.st;
    X.l.forEach(function (l) { s = alter(s, l.id, function (q) { if (q.kind !== "pixel") { return transformLayer(q, M(), X.st, { how: opts().how }); } const n = Object.assign({}, transformLayer(Object.assign({}, q, { r: new Raster(4, X.st.max) }), M(), X.st, {}), { x: 0, y: 0, r: go(q.r.shifted(q.x, q.y)) }); return n; }); });
    return { st: s };
}

/* ---------- handles ---------- */

const H8 = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
function spot(h) { const p = at(M(), X.B.x + X.B.w * h[0], X.B.y + X.B.h * h[1]); return toScreen(p[0], p[1]); }
function inside(p) { let r = false; const q = X.q.map(function (c) { return toScreen(c[0], c[1]); }); for (let i = 0, j = 3; i < 4; j = i++) { if ((q[i][1] > p.sy) !== (q[j][1] > p.sy) && p.sx < (q[j][0] - q[i][0]) * (p.sy - q[i][1]) / (q[j][1] - q[i][1]) + q[i][0]) { r = !r; } } return r; }
function hit(p) {
    if (X.mode === "puppet") { const i = X.pins.findIndex(function (k) { const s = toScreen(k.x, k.y); return Math.hypot(s[0] - p.sx, s[1] - p.sy) < 9; }); return i >= 0 ? { k: "pin", i: i } : { k: "newpin" }; }
    if (X.mode === "warp" && X.style === "warpCustom") {
        const i = X.sheet.findIndex(function (k) { const s = toScreen(k[0], k[1]); return Math.hypot(s[0] - p.sx, s[1] - p.sy) < 8; });
        if (i >= 0) { return { k: "node", i: i }; }
        // anywhere on the sheet pulls the points around it
        let best = null;
        for (let v = 0; v <= 1; v += 0.05) { for (let u = 0; u <= 1; u += 0.05) { const q = onSheet(X.sheet, u, v), s = toScreen(q[0], q[1]), e = Math.hypot(s[0] - p.sx, s[1] - p.sy); if (!best || e < best.e) { best = { e: e, u: u, v: v }; } } }
        return best.e < 40 ? { k: "cloth", u: best.u, v: best.v } : { k: "" };
    }
    if (X.mode === "warp") { return { k: "bend" }; }
    let n = -1, d = 8;
    H8.forEach(function (h, i) { const s = spot(h), e = Math.hypot(s[0] - p.sx, s[1] - p.sy); if (e < d) { d = e; n = i; } });
    if (n >= 0) { return { k: "h", i: n }; }
    const r = refAt(), s = toScreen(r[0], r[1]);
    if (X.mode !== "seam" && Math.hypot(s[0] - p.sx, s[1] - p.sy) < 7 && Math.hypot(spot([0, 0])[0] - spot([1, 1])[0], spot([0, 0])[1] - spot([1, 1])[1]) > 60) { return { k: "ref" }; }
    if (inside(p)) { return { k: "move" }; }
    return X.mode === "free" || X.mode === "rotate" ? { k: "turn" } : { k: "" };
}
const keepUndo = function () { X.undo.push(JSON.stringify({ q: X.q, ref: X.ref, sheet: X.sheet, style: X.style, w: X.w, pins: X.pins })); if (X.undo.length > 60) { X.undo.shift(); } };
function drag(p) {
    const g = G, h = g.h, B = X.B, free = g.free;
    let P = [p.x, p.y];
    if (h.k === "pin") { X.pins[h.i].x = p.x; X.pins[h.i].y = p.y; return; }
    if (h.k === "node") {
        const n = h.i, dx = p.x - g.p.x, dy = p.y - g.p.y, c = n % 4, r = n >> 2;
        X.sheet = g.sheet.map(function (q) { return q.slice(); });
        X.sheet[n] = [g.sheet[n][0] + dx, g.sheet[n][1] + dy];
        // a corner takes its handles with it
        if ((c === 0 || c === 3) && (r === 0 || r === 3)) { [[c ? -1 : 1, 0], [0, r ? -1 : 1], [c ? -1 : 1, r ? -1 : 1]].forEach(function (o) { const i = (r + o[1]) * 4 + c + o[0]; X.sheet[i] = [g.sheet[i][0] + dx, g.sheet[i][1] + dy]; }); }
        return;
    }
    if (h.k === "cloth") {
        const bz = function (t) { const s = 1 - t; return [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t]; }, a = bz(h.u), b = bz(h.v), dx = p.x - g.p.x, dy = p.y - g.p.y;
        let sum = 0;
        for (let i = 0; i < 16; i++) { const k = a[i % 4] * b[i >> 2]; sum += k * k; }
        X.sheet = g.sheet.map(function (q, i) { const k = a[i % 4] * b[i >> 2] / sum; return [q[0] + dx * k, q[1] + dy * k]; });
        return;
    }
    if (h.k === "bend") { X.w.bend = Math.max(-100, Math.min(100, Math.round(g.w.bend + (g.p.y - p.y) / X.B.h * 100))); return; }
    if (h.k === "ref") { const q = at(inverse(M()), p.x, p.y); let u = (q[0] - B.x) / B.w, v = (q[1] - B.y) / B.h; H8.concat([[0.5, 0.5]]).forEach(function (k) { const s = spot(k); if (Math.hypot(s[0] - p.sx, s[1] - p.sy) < 7) { u = k[0]; v = k[1]; } }); X.ref = [u, v]; return; }
    if (h.k === "move") {
        let dx = p.x - g.p.x, dy = p.y - g.p.y;
        if (p.shift) { if (Math.abs(dx) > Math.abs(dy)) { dy = 0; } else { dx = 0; } }
        const e = boxOf(g.q), s = snapBox(X.spots, { x: e.x + dx, y: e.y + dy, w: e.w, h: e.h }, p.ctrl);
        dx += s[0]; dy += s[1];
        // whole pixels keep a layer sharp
        if (free) { dx = Math.round(dx); dy = Math.round(dy); }
        X.q = g.q.map(function (c) { return [c[0] + dx, c[1] + dy]; });
        stage.hud = ["\u2192: " + Math.round(dx) + " px", "\u2193: " + Math.round(dy) + " px"];
        return;
    }
    if (h.k === "turn") {
        const r = g.ref, a0 = Math.atan2(g.p.y - r[1], g.p.x - r[0]);
        let a = Math.atan2(p.y - r[1], p.x - r[0]) - a0;
        if (p.shift) { a = Math.round((a + g.turn) / (Math.PI / 12)) * Math.PI / 12 - g.turn; }
        const c = Math.cos(a), s = Math.sin(a);
        X.q = g.q.map(function (q) { const x = q[0] - r[0], y = q[1] - r[1]; return [r[0] + x * c - y * s, r[1] + x * s + y * c]; });
        stage.hud = (Math.round(Math.atan2(Math.sin(a + g.turn), Math.cos(a + g.turn)) * 1800 / Math.PI) / 10) + "\u00B0";
        return;
    }
    if (h.k !== "h") { return; }
    const e = H8[h.i], corner = h.i % 2 === 0, md = X.mode, ctrl = p.ctrl, skew = md === "skew" || (ctrl && p.shift && !p.alt), persp = md === "persp" || (ctrl && p.shift && p.alt), dist = md === "distort" || (ctrl && !skew && !persp);
    if (free) { P = snapPoint(X.spots, p.x, p.y, ctrl); }
    if (md === "seam" || !(skew || persp || dist)) {
        // scaling, in the space of the box as it is now
        const q = at(g.inv, P[0], P[1]), mid = p.alt, a = mid ? [B.x + B.w * X.ref[0], B.y + B.h * X.ref[1]] : [B.x + B.w * (1 - e[0]), B.y + B.h * (1 - e[1])], h0 = [B.x + B.w * e[0], B.y + B.h * e[1]];
        let sx = e[0] === 0.5 || Math.abs(h0[0] - a[0]) < 1e-6 ? 1 : (q[0] - a[0]) / (h0[0] - a[0]), sy = e[1] === 0.5 || Math.abs(h0[1] - a[1]) < 1e-6 ? 1 : (q[1] - a[1]) / (h0[1] - a[1]);
        if (corner && (p.shift !== !!opts().link)) { const k = Math.abs(sx) > Math.abs(sy) ? Math.abs(sx) : Math.abs(sy); sx = k * (sx < 0 ? -1 : 1); sy = k * (sy < 0 ? -1 : 1); }
        const small = function (s, n) { return Math.abs(s) * n < 0.5 ? (s < 0 ? -1 : 1) * 0.5 / n : s; };
        sx = small(sx, B.w); sy = small(sy, B.h);
        if (md === "seam") { sx = Math.max(0.05, Math.min(2, sx)); sy = Math.max(0.05, Math.min(2, sy)); }
        X.q = corners(B).map(function (c) { return at(g.m, a[0] + (c[0] - a[0]) * sx, a[1] + (c[1] - a[1]) * sy); });
        const L = function (i, j) { return Math.hypot(X.q[i][0] - X.q[j][0], X.q[i][1] - X.q[j][1]); };
        stage.hud = [T("W:") + " " + Math.round(L(0, 1)) + " px (" + Math.round(L(0, 1) / B.w * 1000) / 10 + "%)", T("H:") + " " + Math.round(L(0, 3)) + " px (" + Math.round(L(0, 3) / B.h * 1000) / 10 + "%)"];
        return;
    }
    const dx = P[0] - (free ? g.at[0] : g.p.x), dy = P[1] - (free ? g.at[1] : g.p.y), q = g.q.map(function (c) { return c.slice(); }), push = function (i, x, y) { q[i] = [g.q[i][0] + x, g.q[i][1] + y]; };
    const along = function (i, j) { const u = [g.q[j][0] - g.q[i][0], g.q[j][1] - g.q[i][1]], n = Math.hypot(u[0], u[1]) || 1, k = (dx * u[0] + dy * u[1]) / n / n; return [u[0] * k, u[1] * k]; };
    if (corner) {
        const i = h.i / 2, a = (i + 1) % 4, b = (i + 3) % 4;
        if (dist) { push(i, dx, dy); if (p.alt) { push((i + 2) % 4, -dx, -dy); } } else {
            const va = along(i, a), vb = along(i, b), ma = Math.hypot(va[0], va[1]), mb = Math.hypot(vb[0], vb[1]), v = ma > mb ? va : vb, o = ma > mb ? a : b;
            push(i, v[0], v[1]);
            if (persp) { push(o, -v[0], -v[1]); }
        }
    } else {
        const i = (h.i - 1) / 2, j = (i + 1) % 4, v = dist ? [dx, dy] : along(i, j);
        push(i, v[0], v[1]); push(j, v[0], v[1]);
        if (p.alt || persp) { push((i + 2) % 4, -v[0], -v[1]); push((i + 3) % 4, -v[0], -v[1]); }
    }
    // a box folded into itself cannot be shown
    if (inverse(toQuad(B, q))) { X.q = q; }
}

/* ---------- numbers in the options bar ---------- */

function parts() {
    const q = X.q, u = [q[1][0] - q[0][0], q[1][1] - q[0][1]], v = [q[3][0] - q[0][0], q[3][1] - q[0][1]], l = Math.hypot(u[0], u[1]) || 1e-9, cross = u[0] * v[1] - u[1] * v[0], dot = u[0] * v[0] + u[1] * v[1], r = refAt();
    return { x: r[0], y: r[1], w: l / X.B.w * 100, h: cross / l / X.B.h * 100, a: Math.atan2(u[1], u[0]) * 180 / Math.PI, k: Math.atan2(dot / l, Math.abs(cross / l)) * -180 / Math.PI };
}
function affine(p) {
    const a = p.a * Math.PI / 180, k = Math.tan(-p.k * Math.PI / 180), sx = p.w / 100, sy = p.h / 100, c = Math.cos(a), s = Math.sin(a), rx = X.B.x + X.B.w * X.ref[0], ry = X.B.y + X.B.h * X.ref[1], ay = Math.abs(sy);
    const m = [c * sx, c * k * ay - s * sy, 0, s * sx, s * k * ay + c * sy, 0, 0, 0, 1];
    m[2] = p.x - m[0] * rx - m[1] * ry; m[5] = p.y - m[3] * rx - m[4] * ry;
    return m;
}
function setPart(k, v) {
    const p = parts(), a = inverse(affine(p));
    if (!a) { return; }
    const n = Object.assign({}, p);
    n[k] = v;
    if (opts().link && (k === "w" || k === "h")) { const o = k === "w" ? "h" : "w"; n[o] = p[o] * v / p[k]; }
    const m = affine(n);
    if (!inverse(m)) { return; }
    keepUndo();
    X.q = X.q.map(function (c) { const e = at(a, c[0], c[1]); return at(m, e[0], e[1]); });
    preview(); emit("opt");
}
function setMode(m) {
    if (m === X.mode) { return; }
    keepUndo();
    if (m === "warp") { if (X.kind === "layers" && leaves(X.l).some(function (q) { return q.kind === "text" || q.kind === "smart"; })) { toast(T("Type and smart objects must be rasterized before they can be warped."), true); return; } X.sheet = sheet(X.B).map(function (p) { return at(M(), p[0], p[1]); }); X.style = "warpCustom"; }
    if (X.mode === "warp" && m !== "warp") { X.sheet = null; }
    X.mode = m;
    emit("tool");
    preview();
}
app.transformBy = function (k, name) {
    if (X) { keepUndo(); const r = refAt(); X.q = X.q.map(function (c) { const x = c[0] - r[0], y = c[1] - r[1]; return [r[0] + x * k[0] + y * k[1], r[1] + x * k[2] + y * k[3]]; }); if (X.sheet) { X.sheet = X.sheet.map(function (c) { const x = c[0] - r[0], y = c[1] - r[1]; return [r[0] + x * k[0] + y * k[1], r[1] + x * k[2] + y * k[3]]; }); } preview(); emit("opt"); return; }
    once(function (B) { const cx = B.x + B.w / 2, cy = B.y + B.h / 2, m = [k[0], k[1], 0, k[2], k[3], 0, 0, 0, 1]; m[2] = cx - k[0] * cx - k[1] * cy; m[5] = cy - k[2] * cx - k[3] * cy; const c = at(m, B.x, B.y), d = [Math.round(c[0]) - c[0], Math.round(c[1]) - c[1]]; if (k[0] === 0) { m[2] += d[0]; m[5] += d[1]; } return m; }, name);
};
app.transformAgain = function () { const l = app.lastTransform; if (l) { once(function () { return l.m; }, "Free Transform"); } };
function once(matrix, name) {
    back = app.tool && app.tool.id;
    X = Object.assign(subject({}), { ref: [0.5, 0.5], mode: "free" });
    const m = matrix(X.B);
    X.q = corners(X.B).map(function (c) { return at(m, c[0], c[1]); });
    let s;
    const how = opts().how, turnOnly = m.slice(0, 2).concat(m.slice(3, 5)).every(function (v) { return v === 0 || Math.abs(v) === 1; });
    try { if (turnOnly) { opts().how = "nearest"; } s = result(); } finally { opts().how = how; X = null; back = null; }
    commit(name, s.st);
    if (s.float) { app.tab.float = Object.assign({}, s.float, { st: now() }); }
}

/* ---------- the tool ---------- */

const refGrid = function () { const g = el("div.refgrid", { title: T("Reference point location") }); [0, 0.5, 1].forEach(function (y) { [0, 0.5, 1].forEach(function (x) { g.appendChild(el("button", { type: "button", tabindex: "-1", onclick: function () { X.ref = [x, y]; emit("opt"); redraw("over"); } })); }); }); g.fresh = function () { Array.from(g.children).forEach(function (b, i) { b.classList.toggle("on", !!X && X.ref[0] === i % 3 / 2 && X.ref[1] === (i / 3 | 0) / 2); }); }; return g; };
tool({
    id: "xform", name: "Transform", icon: "warp", guides: false, hidden: true,
    modal: function () { return !!X; },
    commit: function () { done().catch(fail); }, cancel: cancel,
    // another tool or document: what was done is kept
    leave: function () {
        if (!X) { return; }
        const s = still() ? null : X.mode === "seam" ? carve() : result(), place = X.place;
        X = G = null;
        cancelAnimationFrame(pend);
        noLines();
        if (!s) { live(null); } else if (place) { swap(s.st); } else { commit("Free Transform", s.st); }
    },
    enter: function () { if (!X) { setTool(back && tools()[back] ? back : "move"); } },
    cursor: function (p) {
        if (!X) { return "default"; }
        const h = G ? G.h : hit(p);
        if (h.k === "h") { if (X.mode === "distort" || X.mode === "skew" || X.mode === "persp" || stage.keys.ctrl) { return "icon:direct,4,3"; } return handleArrow([[0, 0], [1, 0], [0, 1]].map(spot), H8[h.i]); }
        return h.k === "move" ? "icon:move,3,2" : h.k === "turn" ? "icon:rotate,10,10" : h.k === "ref" ? "move" : h.k === "newpin" ? "icon:pin,3,17" : h.k === "pin" || h.k === "node" || h.k === "cloth" || h.k === "bend" ? "icon:direct,4,3" : "default";
    },
    down: function (p) {
        if (!X) { return; }
        const h = hit(p);
        if (!h.k) { return; }
        keepUndo();
        if (h.k === "newpin") { const m = pinMap(X.pins, opts().rigid), inv = findBack(m, p.x, p.y); if (!inv) { X.undo.pop(); return; } X.pins.push({ x0: inv[0], y0: inv[1], x: p.x, y: p.y }); X.pin = X.pins.length - 1; h.k = "pin"; h.i = X.pin; preview(); } else if (h.k === "pin") { if (p.alt) { X.pins.splice(h.i, 1); X.pin = -1; preview(); return; } X.pin = h.i; }
        const m = M(), q = X.q, straight = Math.abs(q[0][1] - q[1][1]) < 0.01 && Math.abs(q[0][0] - q[3][0]) < 0.01, e = h.k === "h" ? at(m, X.B.x + X.B.w * H8[h.i][0], X.B.y + X.B.h * H8[h.i][1]) : [p.x, p.y];
        G = { h: h, p: p, q: q.map(function (c) { return c.slice(); }), m: m, inv: inverse(m), free: straight, ref: refAt(), turn: Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0]), at: e, sheet: X.sheet, w: Object.assign({}, X.w) };
    },
    move: function (p) { if (!G || !X) { return; } drag(p); preview(); emit("opt"); },
    up: function () { G = null; noLines(); emit("opt"); },
    abort: function () { G = null; },
    dbl: function (p) { if (X && (bent() || inside(p))) { if (X.mode !== "puppet") { this.commit(); } } },
    menu: function () {
        const m = function (id, l) { return { label: T(l), on: X.mode === id, run: function () { setMode(id); } }; }, t = function (k, l) { return { label: T(l), run: function () { app.transformBy(k, l); } }; };
        if (X.mode === "puppet") { return [{ label: T("Delete Pin"), off: !(X.pin >= 0), run: dropPin }, { label: T("Remove All Pins"), run: function () { keepUndo(); X.pins = []; preview(); } }]; }
        return [m("free", "Free Transform"), { sep: 1 }, m("scale", "Scale"), m("rotate", "Rotate"), m("skew", "Skew"), m("distort", "Distort"), m("persp", "Perspective"), m("warp", "Warp"), { sep: 1 }, t([-1, 0, 0, -1], "Rotate 180\u00B0"), t([0, -1, 1, 0], "Rotate 90\u00B0 CW"), t([0, 1, -1, 0], "Rotate 90\u00B0 CCW"), { sep: 1 }, t([-1, 0, 0, 1], "Flip Horizontal"), t([1, 0, 0, -1], "Flip Vertical")];
    },
    key: function (e, k) {
        if (!X) { return false; }
        if (k === "Enter") { this.commit(); return true; }
        if (k === "Escape") { if (G) { G = null; } cancel(); return true; }
        if (/^Ctrl\+(Alt\+)?Z$/.test(k)) { const u = X.undo.pop(); if (u) { Object.assign(X, JSON.parse(u)); preview(); emit("opt"); } return true; }
        if (k === "Delete" && X.mode === "puppet") { dropPin(); return true; }
        const a = /^(Shift\+)?Arrow(Left|Right|Up|Down)$/.exec(k);
        if (a) { const n = a[1] ? 10 : 1, d = { Left: [-n, 0], Right: [n, 0], Up: [0, -n], Down: [0, n] }[a[2]], mv = function (c) { return [c[0] + d[0], c[1] + d[1]]; }; keepUndo(); if (X.mode === "puppet" && X.pin >= 0) { const p = X.pins[X.pin]; p.x += d[0]; p.y += d[1]; } else { X.q = X.q.map(mv); if (X.sheet) { X.sheet = X.sheet.map(mv); } } preview(); emit("opt"); return true; }
        return false;
    },
    draw: function (c, s) {
        if (!X) { return; }
        const line = function (pts, open) { const go = function () { c.beginPath(); pts.forEach(function (q, i) { const a = s(q[0], q[1]); c[i ? "lineTo" : "moveTo"](a[0], a[1]); }); if (!open) { c.closePath(); } c.stroke(); }; c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.35)"; go(); c.lineWidth = 1; c.strokeStyle = "#e8e8e8"; go(); };
        if (X.mode === "puppet") {
            const map = mapping(), n = Math.max(6, Math.min(24, Math.round(Math.max(X.B.w, X.B.h) / reachOf(26))));
            if (opts().mesh) { c.strokeStyle = "rgba(230,230,230,.4)"; c.lineWidth = 0.7; c.beginPath(); for (let i = 0; i <= n; i++) { for (let k = 0; k < 2; k++) { for (let j = 0; j <= n; j++) { const p = k ? map(i / n, j / n) : map(j / n, i / n), a = s(p[0], p[1]); c[j ? "lineTo" : "moveTo"](a[0], a[1]); } } } c.stroke(); }
            X.pins.forEach(function (p, i) { const a = s(p.x, p.y); c.beginPath(); c.arc(a[0], a[1], 5, 0, 7); c.fillStyle = "#ffd83d"; c.fill(); c.lineWidth = 1.2; c.strokeStyle = "#222"; c.stroke(); if (i === X.pin) { c.beginPath(); c.arc(a[0], a[1], 1.8, 0, 7); c.fillStyle = "#111"; c.fill(); } });
            return;
        }
        if (X.mode === "warp") {
            const map = mapping(), n = 20;
            for (let i = 0; i <= 3; i++) { const u = [], v = []; for (let j = 0; j <= n; j++) { u.push(map(j / n, i / 3)); v.push(map(i / 3, j / n)); } line(u, true); line(v, true); }
            if (X.style === "warpCustom") {
                const p = X.sheet, h = function (a, b) { const x = s(p[a][0], p[a][1]), y = s(p[b][0], p[b][1]); c.beginPath(); c.moveTo(x[0], x[1]); c.lineTo(y[0], y[1]); c.stroke(); };
                c.strokeStyle = "#e8e8e8"; c.lineWidth = 1;
                h(0, 1); h(0, 4); h(3, 2); h(3, 7); h(12, 13); h(12, 8); h(15, 14); h(15, 11);
                [1, 4, 2, 7, 13, 8, 14, 11].forEach(function (i) { const a = s(p[i][0], p[i][1]); c.beginPath(); c.arc(a[0], a[1], 3.6, 0, 7); c.fillStyle = "#ddd"; c.fill(); c.strokeStyle = "#333"; c.stroke(); });
                [0, 3, 12, 15].forEach(function (i) { const a = s(p[i][0], p[i][1]); knob(c, a[0], a[1]); });
            }
            return;
        }
        line(X.q);
        if (X.place) { line([X.q[0], X.q[2]], true); line([X.q[1], X.q[3]], true); }
        H8.forEach(function (h) { const a = spot(h); knob(c, a[0], a[1]); });
        if (X.mode !== "seam") { const r = refAt(), a = s(r[0], r[1]); c.lineWidth = 1; c.strokeStyle = "#111"; c.beginPath(); c.arc(a[0], a[1], 3.5, 0, 7); for (let i = 0; i < 4; i++) { const t = i * Math.PI / 2; c.moveTo(a[0] + Math.cos(t) * 3.5, a[1] + Math.sin(t) * 3.5); c.lineTo(a[0] + Math.cos(t) * 7, a[1] + Math.sin(t) * 7); } c.stroke(); c.strokeStyle = "#fff"; c.beginPath(); c.arc(a[0], a[1], 2.5, 0, 7); c.stroke(); }
    },
    bar: function (b) {
        finish(b, function () { tools().xform.commit(); }, cancel);
        if (!X) { return; }
        if (X.mode === "puppet") {
            choice(b, opts, "rigid", "Mode:", [["rigid", "Rigid"], ["normal", "Normal"], ["distort", "Distort"]]);
            const c = check(T("Show Mesh"), opts().mesh, function (v) { setOpt(opts(), "mesh", v); });
            b.add(c); b.sep();
            button(b, "Remove All Pins", function () { keepUndo(); X.pins = []; preview(); });
            b.fresh(preview);
            return;
        }
        if (X.mode === "warp") {
            const st = select([["warpCustom", T("Custom")]].concat(WARPS.map(function (w) { return w && [w[0], T(w[1])]; }).filter(function (w) { return !w || w[0] !== "warpNone"; })), X.style, function (v) { keepUndo(); if (v === "warpCustom") { X.sheet = sheet(X.B).map(function (p) { return at(M(), p[0], p[1]); }); } X.style = v; emit("opt"); preview(); }), f = function (k, t) { const n = numField({ value: X.w[k], min: -100, max: 100, unit: "%", width: 52, title: T(t), put: function (v) { X.w[k] = v; preview(); } }); b.fresh(function () { if (X) { n.set(X.w[k]); n.disabled = X.style === "warpCustom"; } }); return n; };
            b.add(label("Warp:"), st, iconBtn("textdir", T("Change the warp orientation"), function () { X.w.turn = !X.w.turn; preview(); }));
            b.sep();
            b.add(label("Bend:"), f("bend", "Bend"), label("H:"), f("h", "Horizontal distortion"), label("V:"), f("v", "Vertical distortion"));
            b.end(iconBtn("warp", T("Switch between free transform and warp modes"), function () { setMode("free"); }, "on"));
            b.fresh(function () { if (X) { st.set(X.style); } });
            return;
        }
        const g = refGrid(), n = {}, F = function (k, l, o) { n[k] = numField(Object.assign({ value: 0, width: 62, title: T(l), put: function (v) { if (X) { setPart(k, v); } } }, o)); return n[k]; };
        b.add(g, label("X:"), F("x", "Horizontal position of the reference point", { unit: "px", digits: 2, width: 72 }), label("Y:"), F("y", "Vertical position of the reference point", { unit: "px", digits: 2, width: 72 }));
        b.sep();
        const ln = iconBtn("link", T("Maintain aspect ratio"), function () { setOpt(opts(), "link", !opts().link); });
        b.add(label("W:"), F("w", "Horizontal scale", { unit: "%", digits: 2 }), ln, label("H:"), F("h", "Vertical scale", { unit: "%", digits: 2 }));
        if (X.mode === "seam") { const c = check(T("Protect Skin Tones"), opts().skin, function (v) { setOpt(opts(), "skin", v); }); b.sep(); b.add(c); } else { b.sep(); b.add(label("\u2220"), F("a", "Rotation", { unit: "\u00B0", digits: 2 }), label("Skew:"), F("k", "Horizontal skew", { unit: "\u00B0", digits: 2, min: -89, max: 89 })); b.sep(); choice(b, opts, "how", "Interpolation:", HOWS); if (X.kind !== "path") { b.end(iconBtn("warp", T("Switch between free transform and warp modes"), function () { setMode("warp"); })); } }
        b.fresh(function () { if (!X || bent()) { return; } const p = parts(); Object.keys(n).forEach(function (k) { if (document.activeElement !== n[k]) { n[k].set(p[k]); } }); ln.classList.toggle("on", opts().link); g.fresh(); });
    }
});
function dropPin() { if (X.pin >= 0) { keepUndo(); X.pins.splice(X.pin, 1); X.pin = -1; preview(); } }
// the place of the unbent sheet that is now at x, y
function findBack(m, x, y) { let p = [x, y]; for (let i = 0; i < 30; i++) { const q = m(p[0], p[1]); p = [p[0] + (x - q[0]) * 0.8, p[1] + (y - q[1]) * 0.8]; } const u = (p[0] - X.B.x) / X.B.w, v = (p[1] - X.B.y) / X.B.h; return u < -0.05 || v < -0.05 || u > 1.05 || v > 1.05 ? null : p; }

