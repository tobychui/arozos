/*
    Photo Studio - changes to the whole document (size, canvas, depth,
    colours) and to the selection
*/

import { app, T, now, commit, swap } from "./state.js";
import { Raster, meet, union, grow, outer } from "../core/raster.js";
import { put, patch, walk, lead, mapAll, box, extent, insert, newId, layer, find, ALL } from "../core/model.js";
import * as S from "../core/select.js";
import { transformLayer, vmaskRaster, scaleFx, redraw, moved } from "./render.js";
import { move, scale, turn, mul, at, resample, resizeRect, quadOf, boxOf, toQuad, inverse as inverseOf } from "../core/transform.js";
import { mapSubs } from "../core/path.js";
import { canvasBox, stop, merged, picture, look8, flattenIn } from "./ops.js";
import { applyTo } from "../core/adjust.js";
import { readProfile, convert, toSRGB } from "../core/icc.js";
import { working } from "./ui.js";

/* ---------- everything through a matrix ---------- */

// st through m onto a canvas of w x h; the finished picture of nothing is lost unless cut is set
export function mapDoc(st, m, w, h, o) {
    o = Object.assign({ whole: true, w: w, h: h, how: "bicubic" }, o);
    const flat = moved(m), dx = Math.round(m[2]), dy = Math.round(m[5]), mask = function (r) { if (!r) { return r; } const q = flat ? r.shifted(dx, dy) : resample(r, m, o.how); return r.fill ? q : q.cropTo(0, 0, w, h).trim(); };
    const layers = st.layers.map(function (l) {
        let n = o.one ? o.one(l) : transformLayer(l, m, st, o);
        // the background always fills the canvas
        if (n.bg) {
            const bg = app.bg.map(function (v) { return st.max > 255 ? v * 257 : v; }), d = n.r.readRect(-n.x, -n.y, w, h);
            for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; if (a < st.max) { for (let c = 0; c < 3; c++) { d[i + c] = (d[i + c] * a + bg[c] * (st.max - a)) / st.max + 0.5 | 0; } d[i + 3] = st.max; } }
            n = Object.assign({}, n, { r: Raster.fromRect(4, st.max, 0, 0, w, h, d), x: 0, y: 0 });
        }
        return n;
    });
    const path = function (s) { const q = mapSubs(s, function (x, y) { return at(m, x, y); }); q.inverse = s.inverse; return q; };
    return put(st, {
        w: w, h: h, layers: layers, sel: st.sel ? S.clean(mask(st.sel)) : null, quick: mask(st.quick), channels: st.channels.map(function (c) { return Object.assign({}, c, { r: mask(c.r) }); }), paths: st.paths.map(function (p) { return Object.assign({}, p, { subs: path(p.subs) }); }),
        guides: Math.abs(m[1]) + Math.abs(m[3]) < 1e-6 ? st.guides.map(function (g) { return { v: g.v, at: g.v ? g.at * m[0] + m[2] : g.at * m[4] + m[5] }; }) : Math.abs(m[0]) + Math.abs(m[4]) < 1e-6 ? st.guides.map(function (g) { return { v: !g.v, at: g.v ? g.at * m[3] + m[5] : g.at * m[1] + m[2] }; }) : st.guides
    });
}
export function rotateCanvas(a) {
    const st = now();
    if (a === 180) { commit("Rotate Canvas", mapDoc(st, [-1, 0, st.w, 0, -1, st.h, 0, 0, 1], st.w, st.h)); return; }
    if (a === 90) { commit("Rotate Canvas", mapDoc(st, [0, -1, st.h, 1, 0, 0, 0, 0, 1], st.h, st.w)); return; }
    if (a === -90) { commit("Rotate Canvas", mapDoc(st, [0, 1, 0, -1, 0, st.w, 0, 0, 1], st.h, st.w)); return; }
    const m = mul(turn(a * Math.PI / 180), move(-st.w / 2, -st.h / 2)), b = boxOf(quadOf(m, canvasBox(st))), w = Math.round(b.w), h = Math.round(b.h);
    commit("Rotate Canvas", mapDoc(st, mul(move(w / 2, h / 2), m), w, h));
}
export function flipCanvas(vertical) { const st = now(); commit("Flip Canvas", mapDoc(st, vertical ? [1, 0, 0, 0, -1, st.h, 0, 0, 1] : [-1, 0, st.w, 0, 1, 0, 0, 0, 1], st.w, st.h)); }

// Image Size
export function sizeIn(st, w, h, dpi, o) {
    o = o || {};
    if (w === st.w && h === st.h) { return put(st, { dpi: dpi }); }
    const kx = w / st.w, ky = h / st.h, m = scale(kx, ky), how = o.how === "nearest" ? "nearest" : o.how === "bilinear" ? "bilinear" : o.how || (kx * ky > 1 ? "smoother" : "sharper");
    // pixels are resized on a grid that starts at the canvas, so layers stay in line
    const fit = function (r, x, y) {
        const b = r.bounds();
        if (!b) { return new Raster(r.ch, r.max, r.fill); }
        const ax = Math.floor((b.x + x) / st.w), ay = Math.floor((b.y + y) / st.h), bx = Math.ceil((b.x + x + b.w) / st.w), by = Math.ceil((b.y + y + b.h) / st.h), nx = bx - ax, ny = by - ay;
        if (nx * ny * w * h > 2.5e8 || nx * ny * st.w * st.h > 2.5e8) { return resample(r, mul(m, move(x, y)), how === "nearest" ? "nearest" : "bicubic"); }
        const d = r.readRect(ax * st.w - x, ay * st.h - y, nx * st.w, ny * st.h);
        return Raster.fromRect(r.ch, r.max, ax * w, ay * h, nx * w, ny * h, resizeRect(d, nx * st.w, ny * st.h, nx * w, ny * h, r.ch, r.max, how), r.fill);
    };
    const one = function (l) {
        let n;
        if (l.kids) { n = Object.assign({}, l, { kids: l.kids.map(one) }); } else if (l.kind === "pixel") { n = Object.assign({}, l, { r: fit(l.r, l.x, l.y), x: 0, y: 0 }); } else { n = transformLayer(l, m, st, { whole: true, w: w, h: h }); }
        if (l.mask) { n.mask = Object.assign({}, l.mask, { r: fit(l.mask.r, l.mask.x, l.mask.y), x: 0, y: 0 }); }
        if (l.vmask) { const s = mapSubs(l.vmask.subs, function (x, y) { return at(m, x, y); }); s.inverse = l.vmask.subs.inverse; n.vmask = Object.assign({}, l.vmask, { subs: s, r: vmaskRaster(s, w, h) }); }
        if (l.fx && o.styles !== false) { n.fx = scaleFx(l.fx, Math.sqrt(kx * ky)); }
        return n;
    };
    return put(mapDoc(st, m, w, h, { one: one }), { dpi: dpi });
}
export function imageSize(w, h, dpi, o) { commit("Image Size", sizeIn(now(), w, h, dpi, o)); }
// Canvas Size: ax, ay 0..1 is where the picture is kept
export function canvasSize(w, h, ax, ay, color) {
    const st = now(), was = app.bg, dx = Math.round((w - st.w) * ax), dy = Math.round((h - st.h) * ay);
    if (color) { app.bg = color; }
    try { commit("Canvas Size", mapDoc(st, move(dx, dy), w, h)); } finally { app.bg = was; }
}
// r: the part that stays, in document pixels; angle turns it; drop: pixels outside are gone
export function crop(r, o) {
    o = o || {};
    let st = now();
    const w = Math.max(1, Math.round(r.w)), h = Math.max(1, Math.round(r.h)), a = (o.angle || 0) * Math.PI / 180;
    const m = a ? mul(move(w / 2, h / 2), mul(turn(-a), move(-(r.x + r.w / 2), -(r.y + r.h / 2)))) : move(-Math.round(r.x), -Math.round(r.y));
    // what is outside can only be kept in a layer that may be larger than the canvas
    if (!o.drop && st.layers[0] && st.layers[0].bg) { st = patch(st, st.layers[0].id, { bg: undefined, name: T("Layer 0") }); }
    let n = mapDoc(st, m, w, h);
    if (o.drop) { const c = function (q, x, y) { return q.cropTo(-x, -y, w, h).trim(); }; n = put(n, { layers: mapAll(n.layers, function (l) { return l.kind === "pixel" && l.r ? Object.assign({}, l, { r: c(l.r, l.x, l.y) }) : l; }) }); }
    if (o.w && o.h && (o.w !== w || o.h !== h)) { n = sizeIn(n, o.w, o.h, o.dpi || st.dpi, {}); } else if (o.dpi) { n = put(n, { dpi: o.dpi }); }
    commit("Crop", put(n, { sel: null }));
}
// Perspective Crop: four corners become the new canvas
export function cropQuad(q, w, h) { const m = inverseOf(toQuad({ x: 0, y: 0, w: w, h: h }, q)); commit("Perspective Crop", put(mapDoc(now(), m, w, h), { sel: null })); }
export function cropToSelection() { const st = now(); if (!st.sel) { return; } const b = meet(st.sel.bounds(), canvasBox(st)); if (b) { crop(b, { drop: false }); } }
export function trim(o) {
    // o: { by: alpha|top|bottom, t, l, b, r }
    const st = now(), W = st.w, H = st.h, d = look8(st, canvasBox(st), true), c = o.by === "bottom" ? (W * H - 1) * 4 : 0, k = [d[c], d[c + 1], d[c + 2], d[c + 3]];
    const same = o.by === "alpha" ? function (i) { return d[i + 3] === 0; } : function (i) { return Math.abs(d[i] - k[0]) + Math.abs(d[i + 1] - k[1]) + Math.abs(d[i + 2] - k[2]) + Math.abs(d[i + 3] - k[3]) < 3; };
    const row = function (y) { for (let x = 0; x < W; x++) { if (!same((y * W + x) * 4)) { return false; } } return true; }, col = function (x) { for (let y = 0; y < H; y++) { if (!same((y * W + x) * 4)) { return false; } } return true; };
    let t = 0, b = H, l = 0, r = W;
    if (o.t) { while (t < b - 1 && row(t)) { t++; } }
    if (o.b) { while (b > t + 1 && row(b - 1)) { b--; } }
    if (o.l) { while (l < r - 1 && col(l)) { l++; } }
    if (o.r) { while (r > l + 1 && col(r - 1)) { r--; } }
    if (t || l || b < H || r < W) { commit("Trim", put(mapDoc(st, move(-l, -t), r - l, b - t), { sel: st.sel })); const n = now(); if (n.sel === st.sel && st.sel) { swap(put(n, { sel: S.clean(st.sel.shifted(-l, -t).cropTo(0, 0, r - l, b - t).trim()) })); } }
}
export function revealAll() { const st = now(); let b = canvasBox(st); walk(st.layers, function (l) { const e = l.kids ? null : box(l); if (e && e !== ALL) { b = union(b, outer(e)); } }); if (b.w !== st.w || b.h !== st.h) { commit("Reveal All", mapDoc(st, move(-b.x, -b.y), b.w, b.h)); } }

/* ---------- mode ---------- */

export function setDepth(max) {
    const st = now(), f = function (r) { return r ? r.toMax(max) : r; };
    if (st.max === max) { return; }
    commit(max > 255 ? "16 Bits/Channel" : "8 Bits/Channel", put(st, { max: max, layers: mapAll(st.layers, function (l) { return l.r ? Object.assign({}, l, { r: f(l.r) }) : l; }) }));
}
// every colour a document uses through one([r, g, b]), every picture through pixels(samples)
function recolor(st, one, pixels) {
    const deep = function (o) { if (Array.isArray(o)) { return o.map(deep); } if (o && typeof o === "object" && !ArrayBuffer.isView(o)) { const n = {}; Object.keys(o).forEach(function (k) { n[k] = (k === "c" || k === "hc" || k === "sc" || k === "color") && Array.isArray(o[k]) && o[k].length === 3 ? one(o[k]) : deep(o[k]); }); return n; } return o; };
    return mapAll(st.layers, function (l) {
        const n = Object.assign({}, l, { src: undefined });
        if (l.r) { n.r = l.r.map(function (d) { return pixels(d.slice()); }); }
        ["fill", "fx", "text", "shape"].forEach(function (k) { if (l[k]) { const s = k === "shape" ? l.shape.subs : null; n[k] = deep(s ? Object.assign({}, l.shape, { subs: [] }) : l[k]); if (s) { n.shape.subs = s; } } });
        return n;
    });
}
export function toGray(on) {
    const st = now();
    if (!on) { commit("RGB Color", put(st, { mode: undefined })); return; }
    const P = { r: 30, y: 89, g: 59, c: 70, b: 11, m: 41, tint: false, color: [0, 0, 0] };
    commit("Grayscale", put(st, { mode: "gray", comp: [true, true, true], layers: recolor(st, function (c) { const v = Math.round(0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]); return [v, v, v]; }, function (d) { return applyTo(d, st.max, "bw", P); }) }));
}
// what the embedded profile means becomes sRGB
export function convertProfile() {
    const st = now(), pr = st.icc && readProfile(st.icc);
    if (!pr) { stop("This document has no color profile."); }
    if (!pr.m) { stop("This color profile cannot be converted."); }
    return working(T("Converting colors..."), async function () { commit("Convert to sRGB", put(st, { icc: null, layers: pr.srgb ? st.layers : recolor(st, function (c) { return convert(pr, c.map(function (q) { return q / 255; })).map(function (q) { return Math.round(q * 255); }); }, function (d) { return toSRGB(d, st.max, pr); }) })); });
}
app.convertProfile = convertProfile;
export function assign(o, label) { commit(label, put(now(), o)); }
export { flattenIn, merged, picture };

/* ---------- selection ---------- */

export function select(sel, label, join) { const st = now(); sel = sel ? S.clean(sel.bounds() ? sel.cropTo(0, 0, st.w, st.h).trim() : null) : null; if (sel || st.sel) { if (st.sel && !sel) { app.tab.lastSel = st.sel; } commit(label, put(st, { sel: sel }), { join: join }); } }
export function selectAll() { const st = now(); select(S.all(st.w, st.h), "Select All"); }
export function deselect() { const st = now(); if (st.sel) { app.tab.lastSel = st.sel; commit("Deselect", put(st, { sel: null })); } }
export function reselect() { if (app.tab.lastSel && !now().sel) { select(app.tab.lastSel, "Reselect"); } }
export function inverse() { const st = now(); if (!st.sel) { return; } const s = S.invert(st.sel, st.w, st.h); if (!s) { stop("No pixels are selected."); } select(s, "Inverse"); }
export function modify(kind, n, edge) { const st = now(); if (!st.sel) { return; } const s = kind === "contract" ? S.contract(st.sel, st.w, st.h, n, edge) : S[kind](st.sel, st.w, st.h, n); if (!s || s.bounds() === null) { stop("No pixels are selected."); } if (kind === "feather") { let top = 0; s.each(function (d) { for (let i = 0; i < d.length; i += 3) { if (d[i] > top) { top = d[i]; } } }); if (top < 128) { select(s, "Feather"); return "faint"; } } select(s, { feather: "Feather", border: "Border", smooth: "Smooth", expand: "Expand", contract: "Contract" }[kind]); }
// Grow and Similar: colours like those selected, next to it or anywhere
export function growSel(near, tol) {
    const st = now();
    if (!st.sel) { return; }
    const W = st.w, H = st.h, d = look8(st, canvasBox(st)), m = st.sel.readRect(0, 0, W, H), lo = [255, 255, 255], hi = [0, 0, 0], o = new Uint8ClampedArray(W * H);
    for (let i = 0; i < m.length; i++) { if (m[i] > 127) { for (let c = 0; c < 3; c++) { const v = d[i * 4 + c]; if (v < lo[c]) { lo[c] = v; } if (v > hi[c]) { hi[c] = v; } } } }
    const ok = function (i) { const p = i * 4; return d[p] >= lo[0] - tol && d[p] <= hi[0] + tol && d[p + 1] >= lo[1] - tol && d[p + 1] <= hi[1] + tol && d[p + 2] >= lo[2] - tol && d[p + 2] <= hi[2] + tol; };
    if (near) { for (let y = 0, i = 0; y < H; y++) { for (let x = 0; x < W; x++, i++) { if (m[i] > 127 && !o[i] && (x === 0 || m[i - 1] < 128 || x === W - 1 || m[i + 1] < 128 || y === 0 || m[i - W] < 128 || y === H - 1 || m[i + W] < 128)) { S.flood(W, H, x, y, o, ok); } } } for (let i = 0; i < o.length; i++) { o[i] = Math.max(o[i], m[i]); } } else { for (let i = 0; i < o.length; i++) { o[i] = ok(i) ? 255 : m[i]; } }
    select(Raster.fromRect(1, 255, 0, 0, W, H, S.soften(o, W, H)), near ? "Grow" : "Similar");
}
// the pixels of a layer, a mask, a channel or a path as a selection
export function loadSelection(r, x, y, op, label, inv) {
    const st = now();
    let m;
    if (r.ch === 1) { m = Raster.fromRect(1, 255, 0, 0, st.w, st.h, r.readRect(-x, -y, st.w, st.h)); } else { const d = r.readRect(-x, -y, st.w, st.h), o = new Uint8ClampedArray(st.w * st.h), k = r.max > 255 ? 257 : 1; for (let i = 0; i < o.length; i++) { o[i] = d[i * 4 + 3] / k; } m = Raster.fromRect(1, 255, 0, 0, st.w, st.h, o); }
    if (inv) { m = S.invert(m, st.w, st.h) || new Raster(1, 255, 0); }
    const s = S.combine(st.sel, m, op || "new");
    if (!s || !s.bounds()) { stop("No pixels are selected."); }
    select(s, label || "Load Selection");
}
export function opOf(e) { return e.shiftKey && e.altKey ? "meet" : e.shiftKey ? "add" : e.altKey ? "sub" : "new"; }
export function layerSelection(l, op) {
    const st = now();
    if (l.kind === "group") { const b = canvasBox(st); loadSelection(merged(put(st, { layers: [Object.assign({}, l, { op: 1, mode: "norm", on: true, clip: false })] }), b), 0, 0, op); return; }
    if (l.r) { loadSelection(l.r, l.x, l.y, op); }
}
// brightness as a selection (Ctrl+Alt+2)
export function luminosity(ch, op) { const st = now(), d = look8(st, canvasBox(st), true), o = new Uint8ClampedArray(st.w * st.h); for (let i = 0, p = 0; i < o.length; i++, p += 4) { o[i] = (ch === undefined || ch < 0 ? 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2] : d[p + ch]) * d[p + 3] / 255; } loadSelection(Raster.fromRect(1, 255, 0, 0, st.w, st.h, o), 0, 0, op); }
export function saveSelection(id, name, op) {
    const st = now();
    if (!st.sel) { return; }
    if (id) { commit("Save Selection", put(st, { channels: st.channels.map(function (c) { return c.id === id ? Object.assign({}, c, { r: S.combine(c.r, st.sel, op || "new") || new Raster(1, 255, 0) }) : c; }) })); return; }
    commit("Save Selection", put(st, { channels: st.channels.concat(newChannel(st, st.sel, name)) }));
}
export function newChannel(st, r, name) { let n = st.channels.length + 1; const has = function (s) { return st.channels.some(function (c) { return c.name === s; }); }; while (has(T("Alpha %1", n))) { n++; } return { id: newId(), name: name || T("Alpha %1", n), r: r || new Raster(1, 255, 0), color: [255, 0, 0], a: 0.5, spot: false, on: false }; }
export function shiftSelection(dx, dy) { const st = now(); if (st.sel) { select(st.sel.shifted(dx, dy), "Move Selection", "movesel"); } }

/* ---------- quick mask ---------- */

export function quickMask() {
    const st = now();
    if (st.quick) { const q = st.quick; let s = q; if (q.fill) { s = Raster.fromRect(1, 255, 0, 0, st.w, st.h, q.readRect(0, 0, st.w, st.h)); } const full = q.fill === 255 && !q.tiles.size; commit("Exit Quick Mask", put(st, { quick: null, sel: full ? null : S.clean(s) })); return; }
    commit("Enter Quick Mask", put(st, { quick: st.sel || new Raster(1, 255, 255), quickOpt: Object.assign({ c: [255, 0, 0], a: 0.5, inv: true }, app.prefs.quickOpt), sel: null }));
}

/* ---------- placing pictures ---------- */

export function addPicture(r, w, h, name) { const st = now(), k = Math.min(1, st.w / w, st.h / h), l = layer("pixel", { name: name, r: r.toMax(st.max), x: Math.round((st.w - w) / 2), y: Math.round((st.h - h) / 2) }); commit("Place", put(insert(st, l, st.active.length ? st.active[st.active.length - 1] : null), { active: [l.id], target: "layer" })); return k; }
export { extent, lead, find, patch, redraw, grow };
