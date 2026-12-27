/*
    Photo Studio - what can be done to layers and their pixels. Every
    function works on the finished state and ends in a commit(); the ones
    named ...In(st, ...) only give back a new state.
*/

import { app, T, now, commit, swap, byId, setStore, emit } from "./state.js";
import { stage } from "./stage.js";
import { toast, ask, message, dialog } from "./ui.js";
import { Raster, samples, meet, union, grow, outer, TS } from "../core/raster.js";
import { layer, find, parentOf, lead, chosen, put, patch, patchAll, alter, remove, insert, copyLayer, freeName, locked, visible, walk, box, extent, ALL, document as makeDoc, mapAll, newId, maskFrom } from "../core/model.js";
import { lay } from "../core/blend.js";
import { all, combine } from "../core/select.js";
import { fill as makeUp } from "../core/heal.js";
import { blur1, signed } from "../core/blur.js";
import { fillPixels, redraw, transformLayer, vmaskRaster, renderSmart, loadSmart, setSmartPicture, smartPicture } from "./render.js";
import { ADJUST } from "../core/adjust.js";
import { move } from "../core/transform.js";
import { writePSD, join, guid } from "../io/psdwrite.js";
import { toSRGB, wide } from "../core/icc.js";

// ends what is being done with a message
export function stop(text) { toast(Array.isArray(text) ? T.apply(null, text) : T(text), true); throw Object.assign(new Error(text), { quiet: true }); }
export const canvasBox = function (st) { return { x: 0, y: 0, w: st.w, h: st.h }; };

/* ---------- what is edited ---------- */

/*
    target(st) -> { kind, l, r, x, y, ch, max, lock, chan, set(raster) -> state }
    the raster that painting, filters and fills change: pixels of a layer, a
    mask, a saved channel or the quick mask. null and a message when there is none.
*/
export function target(st, o) {
    o = o || {};
    const no = function (t) { if (!o.quiet) { stop(t); } return null; };
    if (st.quick) { return { kind: "quick", r: st.quick, x: 0, y: 0, ch: 1, max: 255, set: function (r, s) { return put(s || st, { quick: r }); } }; }
    if (typeof st.target === "number") { const c = st.channels.find(function (q) { return q.id === st.target; }); if (c) { return { kind: "channel", r: c.r, x: 0, y: 0, ch: 1, max: 255, set: function (r, s) { s = s || st; return put(s, { channels: s.channels.map(function (q) { return q.id === c.id ? Object.assign({}, q, { r: r }) : q; }) }); } }; } }
    const l = lead(st);
    if (!l) { return no("No layer is selected."); }
    if (st.active.length > 1 && !o.many) { return no("This works on one layer at a time."); }
    if (st.target === "mask" && l.mask) { if (locked(st, l)) { return no("The layer is locked."); } return { kind: "mask", l: l, r: l.mask.r, x: l.mask.x, y: l.mask.y, ch: 1, max: 255, set: function (r, s) { return patch(s || st, l.id, function (q) { return { mask: Object.assign({}, q.mask, { r: r }) }; }); } }; }
    if (!visible(st, l) && !o.hidden) { return no("The layer is hidden."); }
    if (locked(st, l, "paint")) { return no("The layer is locked."); }
    if (l.kind !== "pixel") { if (o.quiet) { return null; } offerPixels(l, o.again); throw Object.assign(new Error("not pixels"), { quiet: true }); }
    if (!st.comp.some(Boolean)) { return no("No color channel is selected."); }
    return { kind: "layer", l: l, r: l.r, x: l.x, y: l.y, ch: 4, max: st.max, lock: !!(l.lock && l.lock.alpha) || !!l.bg, chan: st.comp.every(Boolean) ? null : st.comp, set: function (r, s) { return patch(s || st, l.id, { r: r }); } };
}
const KINDS = { text: "This type layer must be rasterized before proceeding. Its text will no longer be editable. Rasterize the type?", shape: "This shape layer must be rasterized before proceeding. It will no longer have an editable path. Rasterize the shape?", smart: "This smart object must be rasterized before proceeding. Its contents will no longer be editable. Rasterize the smart object?", fill: "This fill layer must be rasterized before proceeding. Rasterize the fill layer?" };
function offerPixels(l, again) {
    if (l.kind === "group") { toast(T("This does not work on a group."), true); return; }
    if (l.kind === "adjust") { toast(T("An adjustment layer has no pixels. Its mask can be edited."), true); return; }
    ask("Photo Studio", T(KINDS[l.kind]), T("Rasterize"), function () { rasterize([l.id]); if (again) { again(); } });
}

// RGBA samples of a part of the target; a mask as grey
export function readRGBA(t, r) {
    const d = t.r.readRect(r.x, r.y, r.w, r.h);
    if (t.ch === 4) { return d; }
    const o = new Uint8ClampedArray(d.length * 4);
    for (let i = 0, p = 0; i < d.length; i++, p += 4) { o[p] = o[p + 1] = o[p + 2] = d[i]; o[p + 3] = 255; }
    return o;
}
/*
    New samples for a part of the target, mixed with the old ones by the
    selection. o: { op, mode, over } for Fade and Fill; over lays the samples on top. Gives the new raster.
*/
export function mixIn(st, t, r, d, o) {
    o = o || {};
    const n = t.r.edit(), was = t.r.readRect(r.x, r.y, r.w, r.h), sel = st.sel && t.kind !== "quick" ? st.sel.readRect(r.x + t.x, r.y + t.y, r.w, r.h) : null, op = o.op === undefined ? 1 : o.op, max = t.max;
    if (t.ch === 1) { for (let i = 0; i < was.length; i++) { const k = (sel ? sel[i] / 255 : 1) * op; if (k) { was[i] = was[i] + (d[i * 4] - was[i]) * k + 0.5 | 0; } } n.writeRect(r.x, r.y, r.w, r.h, was); return n; }
    const ch = t.chan;
    if (o.over || (o.mode && o.mode !== "norm")) { const old = was.slice(); lay(was, max, d, function (i) { return (sel ? sel[i] / 255 : 1) * op; }, o.mode || "norm", t.lock); if (ch) { keepChannels(was, old, ch); } n.writeRect(r.x, r.y, r.w, r.h, was); return n; }
    for (let i = 0, p = 0; p < was.length; i++, p += 4) {
        const k = (sel ? sel[i] / 255 : 1) * op;
        if (!k) { continue; }
        const a0 = was[p + 3], a1 = t.lock ? a0 : d[p + 3];
        if (k === 1 || (a0 === a1 && a0 === max)) { for (let c = 0; c < 3; c++) { if (!ch || ch[c]) { was[p + c] = k === 1 ? d[p + c] : was[p + c] + (d[p + c] - was[p + c]) * k + 0.5 | 0; } } if (!ch) { was[p + 3] = k === 1 ? a1 : a0; } continue; }
        const w0 = a0 * (1 - k), w1 = (t.lock ? a0 : d[p + 3]) * k, s = w0 + w1;
        if (s > 0) { for (let c = 0; c < 3; c++) { if (!ch || ch[c]) { was[p + c] = (was[p + c] * w0 + d[p + c] * w1) / s + 0.5 | 0; } } }
        if (!ch) { was[p + 3] = s + 0.5 | 0; }
    }
    n.writeRect(r.x, r.y, r.w, r.h, was);
    return n;
}
function keepChannels(d, old, ch) { for (let i = 0; i < d.length; i += 4) { for (let c = 0; c < 3; c++) { if (!ch[c]) { d[i + c] = old[i + c]; } } d[i + 3] = old[i + 3]; } }
// the part of the target an edit can touch: inside the selection, else everything there is (or the canvas)
export function region(st, t, whole) {
    const c = canvasBox(st), b = t.r.bounds();
    let r = st.sel && t.kind !== "quick" ? meet(st.sel.bounds(), c) : whole || t.ch === 1 ? union(c, t.ch === 4 && b ? { x: b.x + t.x, y: b.y + t.y, w: b.w, h: b.h } : null) : b ? { x: b.x + t.x, y: b.y + t.y, w: b.w, h: b.h } : null;
    if (!r) { return null; }
    r = { x: r.x - t.x, y: r.y - t.y, w: r.w, h: r.h };
    return r;
}

/* ---------- pictures of the document ---------- */

// RGBA samples of the document or of some layers
export function picture(st, r, o) { if (!stage.R) { stop("This browser has no WebGL 2, which Photo Studio needs."); } return stage.R.read(put(st, { comp: [true, true, true] }), r, o); }
// the same for files and the clipboard, which know no profile: in sRGB
export function seen(st, r, o) { return toSRGB(picture(st, r, o), (o && o.max) || st.max, wide(st.icc)); }
export function merged(st, r, o) { return Raster.fromRect(4, st.max, r.x, r.y, r.w, r.h, picture(st, r, o)); }
// 8 bit samples of what the user sees, or of the chosen layer alone
export function look8(st, r, every) {
    const l = lead(st);
    let d;
    if (every || !l || l.kind === "group" || l.kind === "adjust") { d = picture(st, r, { max: 255 }); } else { d = l.r ? l.r.toMax(255).readRect(r.x - l.x, r.y - l.y, r.w, r.h) : picture(st, r, { layers: [l], max: 255 }); }
    return d instanceof Uint16Array ? Uint8ClampedArray.from(d, function (v) { return v / 257; }) : d;
}
export function pixelAt(st, x, y, every, size) {
    x = Math.floor(x); y = Math.floor(y);
    if (x < 0 || y < 0 || x >= st.w || y >= st.h) { return null; }
    const n = size || 1, h = n >> 1, r = meet({ x: x - h, y: y - h, w: n, h: n }, canvasBox(st)), l = lead(st);
    const d = !every && l && l.r && l.kind !== "group" ? l.r.readRect(r.x - l.x, r.y - l.y, r.w, r.h) : picture(st, r), k = d instanceof Uint16Array ? 257 : 1;
    let a = 0, b = 0, c = 0, e = 0;
    for (let i = 0; i < d.length; i += 4) { const w = d[i + 3]; a += d[i] * w; b += d[i + 1] * w; c += d[i + 2] * w; e += w; }
    return e ? [a / e / k, b / e / k, c / e / k, e / (d.length / 4) / st.max * 255] : null;
}

/* ---------- making and removing layers ---------- */

const above = function (st) { const l = lead(st); return l ? l.id : null; };
// where a new layer goes: right above the chosen one, or into an open group
export function addIn(st, l, o) {
    const a = o && o.above !== undefined ? o.above : above(st), t = a ? find(st, a) : null;
    let s = t && t.kind === "group" && t.open && !(o && o.above) ? insert(st, l, null, t.id) : insert(st, l, a);
    // a layer between a base and what is clipped to it joins them
    const list = Array.isArray(l) ? l : [l], p = parentOf(s, list[0].id), sib = p ? p.kids : s.layers, i = sib.indexOf(list[list.length - 1]);
    if (i >= 0 && sib[i + 1] && sib[i + 1].clip && !list[0].clip && list[0].kind !== "group") { s = patchAll(s, list.map(function (q) { return q.id; }), { clip: true }); }
    return put(s, { active: list.map(function (q) { return q.id; }), target: "layer" });
}
export function newLayer(o) { const st = now(); commit("New Layer", addIn(st, layer("pixel", Object.assign({ name: freeName(st, T("Layer")), r: new Raster(4, st.max) }, o)))); }
export function newGroup(o) { const st = now(); commit("New Group", addIn(st, layer("group", Object.assign({ name: freeName(st, T("Group")) }, o)))); }
export function groupLayers(o) {
    const st = now(), l = chosen(st).filter(function (q) { return !q.bg; });
    if (!l.length) { newGroup(o); return; }
    const g = layer("group", Object.assign({ name: freeName(st, T("Group")), kids: l.slice().reverse(), open: false }, o));
    let s = insert(st, g, l[0].id);
    // the ids inside the group must not be taken out again
    const ids = new Set(l.map(function (q) { return q.id; })), strip = function (list) { return list.filter(function (q) { return !ids.has(q.id); }).map(function (q) { return q.kids && q.id !== g.id ? Object.assign({}, q, { kids: strip(q.kids) }) : q; }); };
    s = put(s, { layers: strip(s.layers), active: [g.id], target: "layer" });
    commit("Group Layers", s);
}
export function ungroup() {
    const st = now(), l = chosen(st).filter(function (q) { return q.kind === "group"; });
    if (!l.length) { return; }
    let s = st, ids = [];
    l.forEach(function (g) { ids = ids.concat(g.kids.map(function (k) { return k.id; })); s = alter(s, g.id, function (q) { return q.on ? q.kids : q.kids.map(function (k) { return Object.assign({}, k, { on: false }); }); }); });
    commit("Ungroup Layers", put(s, { active: ids.reverse() }));
}
export function deleteLayers(ids) {
    const st = now(), l = ids ? ids.map(function (i) { return find(st, i); }) : chosen(st);
    if (!l.length) { return; }
    let n = 0;
    walk(st.layers, function (q) { n++; if (l.includes(q)) { return false; } return true; });
    if (l.length >= st.layers.length && l.every(function (q) { return st.layers.includes(q); }) && n) { stop("The last layer cannot be deleted."); }
    l.forEach(function (q) { if (locked(st, q)) { stop("The layer is locked."); } });
    // what is below is chosen next
    const f = [], gone = new Set(l.map(function (q) { return q.id; }));
    walk(st.layers, function (q) { f.push(q.id); return !gone.has(q.id); });
    const i = f.indexOf(l[l.length - 1].id), next = f.slice(i + 1).find(function (q) { return !gone.has(q); }) || f.slice(0, i).reverse().find(function (q) { return !gone.has(q); });
    commit(l.length > 1 ? "Delete Layers" : l[0].kind === "group" ? "Delete Group" : "Delete Layer", put(remove(st, Array.from(gone)), { active: next ? [next] : [], target: "layer" }));
}
export function duplicate(names, o) {
    const st = now(), l = chosen(st);
    if (!l.length) { return; }
    let s = st;
    const ids = [];
    l.forEach(function (q, i) { const c = copyLayer(q, names && names[i] || (o && o.same ? q.name : T("%1 copy", q.name))); if (c.bg) { delete c.bg; } ids.push(c.id); s = insert(s, c, q.id); });
    commit(l.length > 1 ? "Duplicate Layers" : "Duplicate Layer", put(s, { active: ids, target: st.target === "mask" ? "mask" : "layer" }));
}
// Ctrl+J: the selected pixels, or whole layers
export function viaCopy(cut) {
    const st = now();
    if (!st.sel) { if (!cut) { duplicate(); } return; }
    const l = lead(st);
    if (!l) { return; }
    if (l.kind !== "pixel" && (cut || l.kind === "group" || l.kind === "adjust")) { stop("Select a layer with pixels first."); }
    const t = l.kind === "pixel" ? { r: l.r, x: l.x, y: l.y } : { r: merged(st, canvasBox(st), { layers: [Object.assign({}, l, { op: 1, mode: "norm", fx: null, clip: false })] }), x: 0, y: 0 };
    const f = pick(t.r, t.x, t.y, st.sel);
    if (f.empty) { stop("No pixels are selected."); }
    let s = st;
    if (cut) { target(st); s = patch(s, l.id, { r: erase(st, { r: l.r, x: l.x, y: l.y, l: l, max: st.max, ch: 4 }) }); }
    s = addIn(s, layer("pixel", { name: freeName(st, T("Layer")), r: f, fx: l.fx, clip: l.clip }), { above: l.id });
    commit(cut ? "Layer Via Cut" : "Layer Via Copy", put(s, { sel: null }));
}
// the selected part of a raster in document pixels
export function pick(r, x, y, sel) {
    const b = r.bounds(), c = b && meet({ x: b.x + x, y: b.y + y, w: b.w, h: b.h }, sel ? sel.bounds() : ALL);
    if (!c) { return new Raster(r.ch, r.max); }
    const d = r.readRect(c.x - x, c.y - y, c.w, c.h);
    if (sel) { const m = sel.readRect(c.x, c.y, c.w, c.h); if (r.ch === 4) { for (let i = 0, p = 3; i < m.length; i++, p += 4) { d[p] = d[p] * m[i] / 255 + 0.5 | 0; } } else { for (let i = 0; i < m.length; i++) { d[i] = d[i] * m[i] / 255; } } }
    return Raster.fromRect(r.ch, r.max, c.x, c.y, c.w, c.h, d);
}
// a target without its selected part; the background gets the background colour
export function erase(st, t, sel) {
    sel = sel === undefined ? st.sel : sel;
    const n = t.r.edit(), k = t.max > 255 ? 257 : 1, bg = app.bg.map(function (v) { return v * k; }), solid = t.ch === 1 || t.l && t.l.bg || t.lock, c = sel ? meet(sel.bounds(), t.ch === 1 || solid ? canvasBox(st) : ALL) : canvasBox(st);
    if (!c) { return t.r; }
    Raster.cover(c.x - t.x, c.y - t.y, c.w, c.h, function (tx, ty, x0, y0, x1, y1) {
        if (!solid && !t.r.tile(tx, ty)) { return; }
        const w = x1 - x0, h = y1 - y0, m = sel ? sel.readRect(tx * TS + x0 + t.x, ty * TS + y0 + t.y, w, h) : null, d = n.tileW(tx, ty), g = 0.3 * app.bg[0] + 0.59 * app.bg[1] + 0.11 * app.bg[2];
        for (let y = 0, i = 0; y < h; y++) { for (let x = 0, p = ((y0 + y) * TS + x0) * t.ch; x < w; x++, i++, p += t.ch) { const a = m ? m[i] / 255 : 1; if (!a) { continue; } if (t.ch === 1) { d[p] = d[p] + (g - d[p]) * a + 0.5 | 0; } else if (solid) { for (let q = 0; q < 3; q++) { if (!t.chan || t.chan[q]) { d[p + q] = d[p + q] + (bg[q] - d[p + q]) * a + 0.5 | 0; } } } else if (t.chan) { for (let q = 0; q < 3; q++) { if (t.chan[q]) { d[p + q] = d[p + q] + (bg[q] - d[p + q]) * a + 0.5 | 0; } } } else { d[p + 3] = d[p + 3] * (1 - a) + 0.5 | 0; } } }
    });
    return n.trim();
}
export function clearPixels() {
    const st = now();
    if (!st.sel && st.target === "layer" && !st.quick) { deleteLayers(); return; }
    const t = target(st);
    commit("Clear", t.set(erase(st, t)));
}

/* ---------- pixels out of other kinds ---------- */

export function rasterIn(st, id, what) {
    return patch(st, id, function (l) {
        const o = {};
        if (l.kind === "group" || l.kind === "adjust") { return o; }
        if (l.kind === "fill") { const b = canvasBox(st), v = l.vmask && l.vmask.r && !l.vmask.r.fill && l.vmask.r.bounds(); o.r = Raster.fromRect(4, st.max, 0, 0, b.w, b.h, fillPixels(l.fill, v || b, b, st.max)); o.x = o.y = 0; o.fill = undefined; }
        o.kind = "pixel"; o.text = o.shape = o.smart = undefined; o.src = undefined; o.stale = false;
        if (what === "layer") { const e = extent(Object.assign({}, l, o)); if (l.fx || l.mask || l.vmask) { const r = e && meet(outer(e), union(canvasBox(st), box(Object.assign({}, l, o)))); if (r) { o.r = merged(put(st, { layers: [Object.assign({}, l, o, { op: 1, mode: "norm", clip: false, on: true })] }), r); o.x = o.y = 0; } o.fx = null; o.mask = null; o.vmask = null; o.fo = 1; } }
        return o;
    });
}
export function rasterize(ids, what) { let s = now(); const l = (ids || s.active).map(function (i) { return find(s, i); }).filter(function (q) { return q && q.kind !== "group"; }); l.forEach(function (q) { s = rasterIn(s, q.id, what); }); commit(l.length === 1 && l[0].kind === "text" ? "Rasterize Type Layer" : "Rasterize Layer", s); }
export function rasterStyle() { const st = now(), l = lead(st), e = l && extent(l); if (!l || !l.fx || !e || l.kind === "group") { return; } const r = meet(outer(e), grow(canvasBox(st), 500)); if (!r) { return; } const pic = merged(put(st, { layers: [Object.assign({}, l, { op: 1, mode: "norm", clip: false, mask: null, vmask: null })] }), r); commit("Rasterize Layer Style", patch(st, l.id, { kind: "pixel", r: pic, x: 0, y: 0, fo: 1, fx: null, text: undefined, shape: undefined, smart: undefined, fill: undefined })); }

/* ---------- merging ---------- */

const plain = function (l) { return Object.assign({}, l, { clip: false, on: true }); };
function room(st, list) { let b = null; list.forEach(function (l) { const e = l.kind === "adjust" || l.kind === "fill" ? canvasBox(st) : extent(l); if (e) { b = union(b, meet(outer(e), { x: -st.w * 2, y: -st.h * 2, w: st.w * 5, h: st.h * 5 })); } }); return b || canvasBox(st); }
export function mergeDown() {
    const st = now(), l = chosen(st);
    if (!l.length) { return; }
    if (l.length > 1) { mergeSome(l, "Merge Layers"); return; }
    const a = l[0], p = parentOf(st, a.id), sib = p ? p.kids : st.layers, i = sib.findIndex(function (q) { return q.id === a.id; });
    if (a.kind === "group") { const r = room(st, a.kids), pic = merged(put(st, { layers: a.kids.map(function (q) { return q; }) }), r); commit("Merge Group", patch(st, a.id, function () { return { kind: "pixel", kids: undefined, r: pic, x: 0, y: 0, mode: a.mode === "pass" ? "norm" : a.mode }; })); return; }
    // a base with everything clipped to it
    if (sib[i + 1] && sib[i + 1].clip && !a.clip) { let j = i + 1; while (sib[j] && sib[j].clip) { j++; } mergeSome(sib.slice(i, j).reverse(), "Merge Clipping Mask", a); return; }
    const b = sib[i - 1];
    if (!b) { stop("There is no layer below to merge with."); }
    if (!b.on || !a.on) { stop("Both layers have to be visible."); }
    if (b.kind === "group" || b.kind === "adjust") { stop("The layer below has no pixels to merge into."); }
    if (locked(st, b, "paint")) { stop("The layer is locked."); }
    mergeSome([a, b], "Merge Down", b);
}
function mergeSome(l, label, keep) {
    const st = now(), vis = l.filter(function (q) { return q.on; });
    if (!vis.length) { stop("Nothing is visible."); }
    const bottom = l[l.length - 1], bg = bottom.bg, k = keep || l[0], base = l.slice().reverse(), r = bg ? canvasBox(st) : room(st, vis);
    // blending with what lies below stays outside of the merged picture
    const pic = merged(put(st, { layers: vis.slice().reverse().map(function (q, i) { return i ? (base.indexOf(q) && q.clip && !vis.includes(base[0]) ? plain(q) : q) : Object.assign(plain(q), keep && q === bottom ? { op: 1, fo: q.fx ? q.fo : 1 } : { mode: q.kind === "group" ? q.mode : "norm" }); }) }), r);
    const n = Object.assign(layer("pixel", { name: k.name, r: pic, clip: bottom.clip, mode: keep ? bottom.mode : "norm", op: keep ? bottom.op : 1, tag: k.tag }), bg ? { bg: true, name: T("Background"), mode: "norm", op: 1 } : null);
    let s = insert(st, n, (keep || l[0]).id);
    s = remove(s, l.map(function (q) { return q.id; }));
    commit(label, put(s, { active: [n.id], target: "layer" }));
}
export function mergeVisible() {
    const st = now(), l = st.layers.filter(function (q) { return q.on; });
    if (l.length < 1) { return; }
    const bg = st.layers[0].bg && st.layers[0].on, a = lead(st), n = Object.assign(layer("pixel", { name: a && a.on ? a.name : l[0].name, r: merged(st, canvasBox(st)) }), bg ? { bg: true, name: T("Background") } : null);
    const i = st.layers.indexOf(l[0]), list = st.layers.filter(function (q) { return !q.on; });
    list.splice(st.layers.slice(0, i).length, 0, n);
    commit("Merge Visible", put(st, { layers: list, active: [n.id], target: "layer" }));
}
export function stampVisible() {
    const st = now(), l = chosen(st), only = l.length > 1, r = canvasBox(st), pic = merged(only ? put(st, { layers: l.slice().reverse() }) : st, r);
    commit(only ? "Stamp Layers" : "Stamp Visible", addIn(st, layer("pixel", { name: only ? T("%1 (merged)", l[0].name) : freeName(st, T("Layer")), r: pic })));
}
export function flattenIn(st) {
    const r = canvasBox(st), k = st.max, d = picture(st, r);
    for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; if (a < k) { for (let c = 0; c < 3; c++) { d[i + c] = (d[i + c] * a + k * (k - a)) / k + 0.5 | 0; } d[i + 3] = k; } }
    const n = Object.assign(layer("pixel", { name: T("Background"), r: Raster.fromRect(4, st.max, 0, 0, r.w, r.h, d) }), { bg: true });
    return put(st, { layers: [n], active: [n.id], target: "layer" });
}
export function flatten() {
    const st = now(), go = function () { commit("Flatten Image", flattenIn(st)); };
    let off = 0;
    walk(st.layers, function (l) { if (!l.on) { off++; } });
    if (off) { ask("Photo Studio", T("Discard hidden layers?"), T("OK"), go); } else { go(); }
}
// a Background that has to become transparent somewhere
export function backgroundIn(st) { const b = st.layers[0]; return b && b.bg ? patch(st, b.id, { bg: undefined, name: T("Layer 0") }) : st; }
export function backgroundLayer(o) {
    const st = now(), l = lead(st), b = st.layers[0];
    if (b && b.bg) { commit("New Layer", patch(st, b.id, Object.assign({ bg: undefined, name: T("Layer 0") }, o))); return; }
    // another layer becomes the background: laid over the background colour
    if (!l || l.kind === "group" || l.kind === "adjust") { return; }
    const r = canvasBox(st), k = st.max, c = app.bg.map(function (v) { return v * (k > 255 ? 257 : 1); }), d = picture(put(st, { layers: [plain(l)] }), r);
    for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; for (let q = 0; q < 3; q++) { d[i + q] = (d[i + q] * a + c[q] * (k - a)) / k + 0.5 | 0; } d[i + 3] = k; }
    const n = Object.assign(layer("pixel", { name: T("Background"), r: Raster.fromRect(4, k, 0, 0, r.w, r.h, d) }), { bg: true });
    let s = remove(st, [l.id]);
    s = put(s, { layers: [n].concat(s.layers), active: [n.id], target: "layer" });
    commit("Background From Layer", s);
}

/* ---------- order, place ---------- */

export function arrange(how) {
    const st = now(), l = chosen(st).filter(function (q) { return !q.bg; });
    if (!l.length) { return; }
    let s = st;
    const step = function (id, d) {
        const p = parentOf(s, id), list = (p ? p.kids : s.layers).slice(), i = list.findIndex(function (q) { return q.id === id; }), low = !p && list[0] && list[0].bg ? 1 : 0;
        let j = how === "front" ? list.length - 1 : how === "back" ? low : i + d;
        const it = list[i], put1 = function (nl) { s = p ? patch(s, p.id, { kids: nl }) : put(s, { layers: nl }); };
        if (how === "up" && list[i + 1] && list[i + 1].kind === "group" && list[i + 1].open && list[i + 1].id !== id) { list.splice(i, 1); put1(list); s = patch(s, list[i].id, function (g) { return { kids: [it].concat(g.kids) }; }); return; }
        if (how === "down" && list[i - 1] && list[i - 1].kind === "group" && list[i - 1].open && i - 1 >= low) { list.splice(i, 1); put1(list); s = patch(s, list[i - 1].id, function (g) { return { kids: g.kids.concat(it) }; }); return; }
        if (j < low || j >= list.length) {
            if (!p || how === "front" || how === "back") { return; }
            // out of the group
            list.splice(i, 1); put1(list);
            const q = parentOf(s, p.id), up = (q ? q.kids : s.layers).slice(), k = up.findIndex(function (e) { return e.id === p.id; });
            up.splice(how === "up" ? k + 1 : k, 0, it);
            s = q ? patch(s, q.id, { kids: up }) : put(s, { layers: up });
            return;
        }
        list.splice(i, 1); list.splice(j, 0, it); put1(list);
    };
    (how === "up" || how === "back" ? l : l.slice().reverse()).forEach(function (q) { step(q.id, how === "up" ? 1 : -1); });
    if (s !== st) { commit("Layer Order", s); }
}
export function reverseLayers() {
    const st = now(), l = chosen(st), p = l.length && parentOf(st, l[0].id), list = (p ? p.kids : st.layers).slice(), at = list.map(function (q, i) { return l.includes(q) && !q.bg ? i : -1; }).filter(function (i) { return i >= 0; });
    if (at.length < 2) { return; }
    const v = at.map(function (i) { return list[i]; }).reverse();
    at.forEach(function (i, k) { list[i] = v[k]; });
    commit("Reverse Layers", p ? patch(st, p.id, { kids: list }) : put(st, { layers: list }));
}
// drop layers at a place in a list: into is a group id or null, at the index in it
export function moveLayers(ids, into, at, copy) {
    const st = now();
    let s = st, l = ids.map(function (i) { return find(st, i); }).filter(function (q) { return q && !(q.bg && !copy); });
    if (into) { for (let g = find(st, into); g; g = parentOf(st, g.id)) { if (ids.includes(g.id)) { return; } } }
    if (!l.length) { return; }
    const list0 = into ? find(st, into).kids : st.layers, anchor = list0.slice(at).find(function (q) { return !ids.includes(q.id) || copy; });
    if (copy) { l = l.map(function (q) { const c = copyLayer(q, T("%1 copy", q.name)); delete c.bg; return c; }); } else { s = remove(s, ids); }
    const g = into ? find(s, into) : null, list = (g ? g.kids : s.layers).slice();
    let i = anchor ? list.findIndex(function (q) { return q.id === anchor.id; }) : list.length;
    if (!g && list[0] && list[0].bg) { i = Math.max(1, i); }
    list.splice.apply(list, [i, 0].concat(l));
    s = g ? patch(s, g.id, { kids: list }) : put(s, { layers: list });
    commit(copy ? "Duplicate Layer" : "Layer Order", put(s, { active: l.map(function (q) { return q.id; }) }));
}
export function linked(st) { const l = chosen(st); if (!l.some(function (q) { return q.link; })) { return l; } const s = new Set(l.map(function (q) { return q.link; }).filter(Boolean)), out = l.slice(); walk(st.layers, function (q) { if (out.includes(q)) { return false; } if (q.link && s.has(q.link)) { out.push(q); return false; } return true; }); return out; }
export function linkLayers() { const st = now(), l = chosen(st), on = l.every(function (q) { return q.link && q.link === l[0].link; }); if (on) { commit("Unlink Layers", patchAll(st, l.map(function (q) { return q.id; }), { link: undefined })); return; } if (l.length < 2) { return; } commit("Link Layers", patchAll(st, l.map(function (q) { return q.id; }), { link: newId() })); }
// may these layers be moved? the ones that may
export function movable(st, l) { return l.filter(function (q) { return !q.bg && !locked(st, q, "move"); }); }
export function moveIn(st, l, dx, dy) { let s = st; l.forEach(function (q) { s = alter(s, q.id, function (e) { return transformLayer(e, move(dx, dy), st); }); }); return s; }
export function nudge(dx, dy, copy) {
    const st = now(), l = movable(st, linked(st));
    if (!l.length) { stop("The layer is locked."); }
    if (copy) { duplicate(null, { same: false }); return nudge(dx, dy); }
    commit("Nudge", moveIn(st, l, dx, dy), { join: "nudge" });
}
const mid = { left: function (b) { return b.x; }, center: function (b) { return b.x + b.w / 2; }, right: function (b) { return b.x + b.w; }, top: function (b) { return b.y; }, middle: function (b) { return b.y + b.h / 2; }, bottom: function (b) { return b.y + b.h; } };
export function align(how) {
    const st = now(), l = linked(st).filter(function (q) { return box(q) && box(q) !== ALL; }), sel = st.sel && st.sel.bounds(), v = mid[how], x = /left|center|right/.test(how), m = movable(st, l);
    if (!m.length) { return; }
    const all1 = sel || (l.length > 1 ? l.reduce(function (b, q) { return union(b, box(q)); }, null) : canvasBox(st)), to = v(all1);
    let s = st;
    m.forEach(function (q) { const d = Math.round(to - v(box(q))); if (d) { s = moveIn(s, [q], x ? d : 0, x ? 0 : d); } });
    if (s !== st) { commit("Align", s); }
}
export function distribute(how) {
    const st = now(), l = linked(st).filter(function (q) { return box(q) && box(q) !== ALL; }), v = mid[how], x = /left|center|right/.test(how);
    if (l.length < 3) { return; }
    l.sort(function (a, b) { return v(box(a)) - v(box(b)); });
    const a = v(box(l[0])), b = v(box(l[l.length - 1]));
    let s = st;
    l.slice(1, -1).forEach(function (q, i) { const d = Math.round(a + (b - a) * (i + 1) / (l.length - 1) - v(box(q))); if (d && movable(st, [q]).length) { s = moveIn(s, [q], x ? d : 0, x ? 0 : d); } });
    if (s !== st) { commit("Distribute", s); }
}

/* ---------- properties of layers ---------- */

export function setProps(o, label, join) { const st = now(), l = st.active.filter(function (i) { const q = find(st, i); return q && !(q.bg && (o.op !== undefined || o.mode !== undefined || o.fo !== undefined)); }); if (l.length) { commit(label, patchAll(st, l, o), { join: join }); } }
export function toggleEye(id, solo) {
    const st = now(), l = find(st, id);
    if (!solo) { commit("Layer Visibility", patch(st, id, { on: !l.on }), { join: "eye" }); return; }
    // Alt: only this one, and back
    const t = app.tab, keep = new Set([id]);
    for (let p = parentOf(st, id); p; p = parentOf(st, p.id)) { keep.add(p.id); }
    if (t.solo && t.solo.id === id && t.solo.st === st) { commit("Layer Visibility", put(st, { layers: mapAll(st.layers, function (q) { return t.solo.on.has(q.id) === q.on ? q : Object.assign({}, q, { on: t.solo.on.has(q.id) }); }) })); t.solo = null; return; }
    const on = new Set(), inside = new Set();
    walk(st.layers, function (q, p) { if (q.on) { on.add(q.id); } if (p && (p.id === id || inside.has(p.id))) { inside.add(q.id); } });
    commit("Layer Visibility", put(st, { layers: mapAll(st.layers, function (q) { const v = keep.has(q.id) || (inside.has(q.id) && q.on); return v === q.on ? q : Object.assign({}, q, { on: v }); }) }));
    t.solo = { id: id, st: now(), on: on };
}
export function lockLayers(k, v) { const st = now(); commit("Lock Layers", patchAll(st, st.active.filter(function (i) { return !find(st, i).bg; }), function (l) { const o = Object.assign({}, l.lock); if (k === "all") { return { lock: v ? { all: true } : null }; } o[k] = v; delete o.all; return { lock: Object.keys(o).some(function (q) { return o[q]; }) ? o : null }; })); }
export function clipLayers() {
    const st = now(), l = chosen(st), off = l.every(function (q) { return q.clip; });
    if (!l.length) { return; }
    if (!off) { const a = l[l.length - 1], p = parentOf(st, a.id), sib = p ? p.kids : st.layers; if (sib[0].id === a.id) { return; } }
    commit(off ? "Release Clipping Mask" : "Create Clipping Mask", patchAll(st, l.filter(function (q) { return q.kind !== "group" || off; }).map(function (q) { return q.id; }), { clip: !off }));
}

/* ---------- masks ---------- */

// how: "all" | "none" | "sel" | "notsel" | "alpha"
export function addMask(how) {
    const st = now();
    let s = st, l = lead(st);
    if (!l) { return; }
    if (l.bg) { s = patch(st, l.id, { bg: undefined, name: T("Layer 0") }); l = find(s, l.id); }
    if (l.mask) { stop("The layer already has a layer mask."); }
    let r;
    if (how === "alpha") {
        if (l.kind !== "pixel" || !l.r) { stop("Select a layer with pixels first."); }
        r = Raster.make(1, 255, 0);
        const solid = l.r.edit(), k = l.r.max > 255 ? 257 : 1;
        l.r.each(function (d, tx, ty) { const m = new Uint8ClampedArray(TS * TS), q = solid.tileW(tx, ty); for (let i = 0, p = 3; i < m.length; i++, p += 4) { m[i] = d[p] / k; if (d[p]) { q[p] = l.r.max; } } r.putTile(tx, ty, m); });
        r.trim();
        s = patch(s, l.id, { r: solid, mask: { x: l.x, y: l.y, r: r, on: true, link: true, den: 1, fea: 0 } });
    } else {
        if (how === "sel" || how === "notsel") { r = st.sel || all(st.w, st.h); if (how === "notsel") { const src = r; r = src.map(function (d) { return d.map(function (v) { return 255 - v; }); }); r.fill = 255; } } else { r = new Raster(1, 255, how === "none" ? 0 : 255); }
        s = patch(s, l.id, { mask: { x: 0, y: 0, r: r, on: true, link: true, den: 1, fea: 0 } });
    }
    commit("Add Layer Mask", put(s, { target: "mask", sel: how === "sel" || how === "notsel" ? null : s.sel }));
}
export function maskButton(alt) { const st = now(), l = lead(st); if (!l) { return; } if (l.mask) { if (!l.vmask) { addVmask(alt ? "none" : "all"); } return; } addMask(st.sel ? (alt ? "notsel" : "sel") : alt ? "none" : "all"); }
export function removeMask(apply) {
    const st = now(), l = lead(st);
    if (!l || !l.mask) { return; }
    const go = function () {
        const o = { mask: null };
        if (apply) {
            if (l.kind === "group" || l.kind === "adjust") { stop("The mask of this layer cannot be applied."); }
            let s = st;
            if (l.kind !== "pixel") { s = rasterIn(st, l.id); }
            const q = find(s, l.id), b = q.r.bounds(), m = l.mask;
            if (b) { const d = q.r.readRect(b.x, b.y, b.w, b.h), k = m.r.readRect(b.x + q.x - m.x, b.y + q.y - m.y, b.w, b.h); for (let i = 0, p = 3; i < k.length; i++, p += 4) { d[p] = d[p] * k[i] / 255 + 0.5 | 0; } o.r = Raster.fromRect(4, q.r.max, b.x, b.y, b.w, b.h, d); }
            commit("Apply Layer Mask", put(patch(s, l.id, o), { target: "layer" }));
            return;
        }
        commit("Delete Layer Mask", put(patch(st, l.id, o), { target: "layer" }));
    };
    if (apply === undefined && l.kind !== "adjust" && l.kind !== "group") { dialog({ title: "Photo Studio", body: T("Apply mask to layer before removing?"), calm: true, buttons: [{ label: T("Apply"), main: true, run: function () { apply = true; go(); } }, { label: T("Cancel"), cancel: true }, { label: T("Delete"), run: function () { apply = false; go(); } }] }); } else { go(); }
}
export function setMask(o, label, join) { const st = now(), l = lead(st); if (l && l.mask) { commit(label, patch(st, l.id, { mask: Object.assign({}, l.mask, o) }), { join: join }); } }
export function setVmask(o, label, join) { const st = now(), l = lead(st); if (l && l.vmask) { commit(label, patch(st, l.id, { vmask: Object.assign({}, l.vmask, o) }), { join: join }); } }
export function addVmask(how, subs) {
    const st = now(), l = lead(st), p = st.paths.find(function (q) { return q.id === st.path; });
    if (!l || l.bg || l.vmask || l.kind === "shape") { return; }
    const s = subs || (how === "path" && p ? p.subs.slice() : []);
    if (!s.length) { s.inverse = how !== "none"; }
    commit("Add Vector Mask", put(patch(st, l.id, { vmask: { subs: s, on: true, link: true, fea: 0, r: vmaskRaster(s, st.w, st.h) } }), { target: "vmask" }));
}
export function removeVmask(bake) {
    const st = now(), l = lead(st);
    if (!l || !l.vmask) { return; }
    if (bake) { const m = l.vmask.r.readRect(0, 0, st.w, st.h), o = l.mask ? l.mask.r.readRect(-l.mask.x, -l.mask.y, st.w, st.h) : null; if (o) { for (let i = 0; i < m.length; i++) { m[i] = m[i] * o[i] / 255; } } commit("Rasterize Vector Mask", put(patch(st, l.id, { vmask: null, mask: { x: 0, y: 0, r: Raster.fromRect(1, 255, 0, 0, st.w, st.h, m), on: true, link: true, den: 1, fea: 0 } }), { target: "mask" })); return; }
    commit("Delete Vector Mask", put(patch(st, l.id, { vmask: null }), { target: "layer" }));
}

/* ---------- fill and adjustment layers ---------- */

export function newFill(f, name) { const st = now(), p = st.paths.find(function (q) { return q.id === st.path; }); const l = layer("fill", { name: freeName(st, name), fill: f }); if (st.sel) { l.mask = maskFrom(st.sel); } else if (p && p.subs.length) { l.vmask = { subs: p.subs, on: true, link: true, fea: 0, r: vmaskRaster(p.subs, st.w, st.h) }; } else { l.mask = maskFrom(null); } commit("New Fill Layer", put(addIn(st, l), { sel: null })); return l.id; }
export function newAdjust(t, p, clip) { const st = now(), l = layer("adjust", { name: freeName(st, T(ADJUST[t].name)), adj: { t: t, p: p || ADJUST[t].def() }, mask: maskFrom(st.sel) }); if (clip) { l.clip = true; } commit("New Adjustment Layer", put(addIn(st, l), { sel: null })); return l.id; }

/* ---------- filling ---------- */

/*
    o: { what: fg|bg|color|black|gray|white|pattern|history|aware, color, pat, op 0..1, mode, keep }
*/
// o.sel: another area than the selection, for paths
export async function fillArea(o) {
    const was = now(), st = o.sel ? put(was, { sel: o.sel }) : was, t = target(st, { again: function () { fillArea(o); } }), r = region(st, t, true);
    if (!r) { return; }
    if (o.keep) { t.lock = true; }
    const c = { fg: app.fg, bg: app.bg, black: [0, 0, 0], white: [255, 255, 255], gray: [128, 128, 128], color: o.color }[o.what];
    let d;
    if (o.what === "aware") { d = await aware(st, t, r); } else if (o.what === "history") { const h = app.tab.hist.brush.st, q = t.l && find(h, t.l.id), src = q && q.r && t.kind === "layer" ? q.r.toMax(t.max).readRect(r.x + t.x - q.x, r.y + t.y - q.y, r.w, r.h) : null; if (!src) { stop("The layer does not exist in the history state that is set as the source."); } d = src; } else { d = fillPixels(o.what === "pattern" ? { t: "pattern", pat: o.pat } : { t: "color", c: c }, r, { x: r.x + t.x, y: r.y + t.y, w: r.w, h: r.h }, t.max); if (t.ch === 1) { for (let i = 0; i < d.length; i += 4) { d[i] = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; } } }
    const end = function (s, sel) { commit("Fill", o.sel ? put(s, { sel: sel }) : s); };
    end(t.set(mixIn(st, t, r, d, { op: o.op, mode: o.what === "aware" ? "norm" : o.mode, over: o.what !== "aware" && o.what !== "history" })), was.sel);
}
async function aware(st, t, r) {
    if (!st.sel || t.ch === 1) { stop("Select the area to fill first."); }
    const pad = Math.max(60, Math.round(Math.max(r.w, r.h) * 0.9)), c = canvasBox(st), R = meet(grow(r, pad), { x: c.x - t.x, y: c.y - t.y, w: c.w, h: c.h }), d = t.r.readRect(R.x, R.y, R.w, R.h), m = st.sel.readRect(R.x + t.x, R.y + t.y, R.w, R.h);
    for (let i = 0; i < m.length; i++) { m[i] = m[i] > 0 ? 255 : 0; }
    const o = await app.job("makeUp", { d: d, w: R.w, h: R.h, mask: m, max: t.max }, T("Filling...")), out = Raster.fromRect(4, t.max, R.x, R.y, R.w, R.h, o);
    return out.readRect(r.x, r.y, r.w, r.h);
}
export { makeUp, samples };
// Edit > Stroke; o: { w, color, pos: in|mid|out, op, mode, keep }
export function strokeArea(o, signedOf) {
    const st = now(), t = target(st, { again: function () { strokeArea(o, signedOf); } }), l = t.l;
    let m = st.sel;
    if (!m) { if (t.ch === 1 || !l.r.bounds()) { stop("Select an area first."); } m = Raster.make(1, 255, 0); const k = l.r.max > 255 ? 257 : 1; l.r.each(function (d, tx, ty) { const q = new Uint8ClampedArray(TS * TS); for (let i = 0, p = 3; i < q.length; i++, p += 4) { q[i] = d[p] / k; } m.putTile(tx, ty, q); }); m = m.shifted(l.x, l.y); }
    const b = meet(grow(m.bounds(), o.w + 2), canvasBox(st)), s = signedOf(m.readRect(b.x, b.y, b.w, b.h), b.w, b.h), k = t.max > 255 ? 257 : 1, d = samples(t.max, b.w * b.h * 4), lo = o.pos === "in" ? -o.w : o.pos === "mid" ? -o.w / 2 : 0, hi = o.pos === "in" ? 0 : o.pos === "mid" ? o.w / 2 : o.w, g = 0.3 * o.color[0] + 0.59 * o.color[1] + 0.11 * o.color[2];
    for (let i = 0, p = 0; i < s.length; i++, p += 4) { const a = Math.max(0, Math.min(1, s[i] - lo + 0.5)) * Math.max(0, Math.min(1, hi - s[i] + 0.5)); for (let c = 0; c < 3; c++) { d[p + c] = (t.ch === 1 ? g : o.color[c]) * k; } d[p + 3] = a * t.max; }
    const r = { x: b.x - t.x, y: b.y - t.y, w: b.w, h: b.h }, n = t.r.edit(), was = t.r.readRect(r.x, r.y, r.w, r.h);
    if (t.ch === 1) { for (let i = 0; i < was.length; i++) { was[i] += (d[i * 4] - was[i]) * d[i * 4 + 3] / t.max * o.op; } } else { lay(was, t.max, d, function () { return o.op; }, o.mode, t.lock || o.keep); }
    n.writeRect(r.x, r.y, r.w, r.h, was);
    commit("Stroke", t.set(n));
}

/* ---------- clipboard ---------- */

let clipId = 0;
export function copyPixels(all1, cut) {
    const st = now();
    let r;
    if (all1) { const b = st.sel ? meet(st.sel.bounds(), canvasBox(st)) : canvasBox(st); if (!b) { return false; } r = pick(merged(st, b), 0, 0, st.sel); } else {
        const l = lead(st);
        if (!st.quick && st.target === "layer" && !l) { return false; }
        if (!st.sel) { toast(T("Select an area first."), true); return false; }
        if (st.quick || st.target !== "layer") { const t = target(st), b = meet(st.sel.bounds(), canvasBox(st)), d = readRGBA(t, { x: b.x - t.x, y: b.y - t.y, w: b.w, h: b.h }); r = pick(Raster.fromRect(4, 255, b.x, b.y, b.w, b.h, d), 0, 0, st.sel); } else if (l.kind === "pixel") { r = pick(l.r, l.x, l.y, st.sel); } else if (l.kind === "group" || l.kind === "adjust") { toast(T("Select a layer with pixels first."), true); return false; } else { const b = meet(st.sel.bounds(), canvasBox(st)); r = pick(merged(st, b, { layers: [plain(Object.assign({}, l, { op: 1, mode: "norm", fx: null }))] }), 0, 0, st.sel); }
    }
    const b = r.bounds();
    if (!b) { toast(T("No pixels are selected."), true); return false; }
    app.clip = { id: ++clipId, r: r, box: b, from: app.tab.id };
    if (cut) { const t = target(st); commit("Cut", put(t.set(erase(st, t)), { sel: null })); }
    emit("clip");
    return true;
}
// where the middle of the view is, for things that come in
export function middle(st, w, h, view) { let c = [st.w / 2, st.h / 2]; if (st.sel) { const b = st.sel.bounds(); c = [b.x + b.w / 2, b.y + b.h / 2]; } else if (view) { const v = meet(view, canvasBox(st)); if (v && (w <= v.w || h <= v.h)) { c = [v.x + v.w / 2, v.y + v.h / 2]; } } return [Math.round(c[0] - w / 2), Math.round(c[1] - h / 2)]; }
export function paste(how, view) {
    const st = now(), c = app.clip;
    if (!c || !st) { return; }
    const r = c.r.toMax(st.max), b = c.box, there = how === "place", p = there ? [b.x, b.y] : middle(st, b.w, b.h, view);
    if (st.quick || (st.target === "mask" && lead(st) && lead(st).mask) || typeof st.target === "number") {
        // into a mask: as grey
        const t = target(st), n = t.r.edit(), d = c.r.toMax(255).readRect(b.x, b.y, b.w, b.h), at = { x: p[0] - t.x, y: p[1] - t.y }, was = t.r.readRect(at.x, at.y, b.w, b.h);
        for (let i = 0; i < was.length; i++) { const q = i * 4, g = 0.3 * d[q] + 0.59 * d[q + 1] + 0.11 * d[q + 2]; was[i] += (g - was[i]) * d[q + 3] / 255; }
        n.writeRect(at.x, at.y, b.w, b.h, was);
        commit("Paste", t.set(n));
        return;
    }
    const l = layer("pixel", { name: freeName(st, T("Layer")), r: r, x: p[0] - b.x, y: p[1] - b.y });
    if ((how === "into" || how === "outside") && st.sel) { l.mask = maskFrom(how === "into" ? st.sel : null); l.mask.link = false; if (how === "outside") { const m = st.sel.map(function (d) { return d.map(function (v) { return 255 - v; }); }); m.fill = 255; l.mask.r = m; } }
    commit(how === "into" ? "Paste Into" : how === "outside" ? "Paste Outside" : "Paste", put(addIn(st, l), { sel: null }));
}

/* ---------- colours at the edge ---------- */

// colours of doubtful pixels are taken from the sure ones around them; sure and part give 0..1 for a pixel
function purify(d, w, h, max, sure, part, sigma) {
    const n = w * h, f = [0, 1, 2, 3].map(function () { return new Float32Array(n); });
    for (let i = 0; i < n; i++) { const s = sure(i); f[3][i] = s; for (let c = 0; c < 3; c++) { f[c][i] = d[i * 4 + c] * s; } }
    const b = f.map(function (q) { return blur1(q, w, h, sigma); });
    for (let i = 0; i < n; i++) { const p = part(i), k = b[3][i]; if (!p || k < 1e-4) { continue; } for (let c = 0; c < 3; c++) { const v = b[c][i] / k; d[i * 4 + c] = Math.max(0, Math.min(max, d[i * 4 + c] + (v - d[i * 4 + c]) * p)); } }
    return d;
}
export function matting(kind, n) {
    const st = now(), t = target(st, { again: function () { matting(kind, n); } }), b = t.r.bounds();
    if (t.ch === 1 || !b) { return; }
    const g = grow(b, 1), d = t.r.readRect(g.x, g.y, g.w, g.h), k = t.max;
    if (kind === "defringe") { const inn = signed(Uint8ClampedArray.from({ length: g.w * g.h }, function (_, i) { return d[i * 4 + 3] * 255 / k; }), g.w, g.h); purify(d, g.w, g.h, k, function (i) { return inn[i] < -n && d[i * 4 + 3] === k ? 1 : 0; }, function (i) { return inn[i] >= -n && d[i * 4 + 3] ? 1 : 0; }, Math.max(1, n)); } else { for (let i = 0; i < d.length; i += 4) { const a = d[i + 3] / k; if (!a || a === 1) { continue; } for (let c = 0; c < 3; c++) { d[i + c] = Math.max(0, Math.min(k, kind === "black" ? d[i + c] / a : (d[i + c] - k * (1 - a)) / a)); } } }
    const r = t.r.edit();
    r.writeRect(g.x, g.y, g.w, g.h, d);
    commit(kind === "defringe" ? "Defringe" : kind === "black" ? "Remove Black Matte" : "Remove White Matte", t.set(r));
}
// what Refine Edge gives back
export function refined(st, m, to, clean1, onMask) {
    const l = lead(st), full = m && m.bounds() ? m : new Raster(1, 255, 0), mask = function (r) { return { x: 0, y: 0, r: r, on: true, link: true, den: 1, fea: 0 }; };
    if (to === "sel") { if (onMask) { commit("Refine Mask", patch(st, l.id, { mask: mask(full) })); return; } commit("Refine Edge", put(st, { sel: full.bounds() ? full : null })); return; }
    if (!l) { stop("No layer is selected."); }
    if (to === "mask" && !clean1) { commit(onMask ? "Refine Mask" : "Refine Edge", put(patch(st, l.id, l.bg ? { bg: undefined, name: T("Layer 0"), mask: mask(full) } : { mask: mask(full) }), { sel: null, target: "mask" })); return; }
    const c = canvasBox(st), src = l.kind === "pixel" ? l.r.shifted(l.x, l.y) : merged(st, c, { layers: [Object.assign({}, l, { mask: null, fx: null, op: 1, mode: "norm", clip: false })] }), d = src.readRect(0, 0, st.w, st.h);
    if (clean1) { const a = full.readRect(0, 0, st.w, st.h); purify(d, st.w, st.h, st.max, function (i) { return a[i] > 245 ? 1 : 0; }, function (i) { return a[i] < 250 ? 1 - a[i] / 300 : 0; }, 3); }
    const pic = Raster.fromRect(4, st.max, 0, 0, st.w, st.h, d), masked = to !== "new" && to !== "doc", n = layer("pixel", { name: freeName(st, T("Layer")), r: masked ? pic : pick(pic, 0, 0, full), mask: masked ? mask(full) : null });
    if (to === "doc" || to === "docmask") { app.addTab(makeDoc({ w: st.w, h: st.h, dpi: st.dpi, max: st.max, layers: [n], active: [n.id] }), {}, "New"); return; }
    commit("Refine Edge", put(addIn(patch(st, l.id, l.bg ? {} : { on: false }), n), { sel: null }));
}
// layers into another document, or a new one
export function copyTo(l, t, name) {
    const st = now(), list = l.map(function (q) { const c = copyLayer(q, l.length === 1 && name || q.name); delete c.bg; return c; }), deep = function (max) { return mapAll(list, function (q) { return q.r ? Object.assign({}, q, { r: q.r.toMax(max) }) : q; }); };
    const links = {}, all1 = st.file && st.file.links || {};
    walk(l, function (q) { if (q.smart && all1[q.smart.id]) { links[q.smart.id] = all1[q.smart.id]; } });
    if (!t) { app.addTab(makeDoc({ w: st.w, h: st.h, dpi: st.dpi, max: st.max, mode: st.mode, layers: deep(st.max).reverse(), active: [list[0].id], file: { mode: "rgb", res: [], blocks: [], pats: st.file && st.file.pats || {}, links: links } }), {}, "Duplicate Layer"); return; }
    const was = app.tab, to = t.hist.st, file = to.file || { mode: "rgb", res: [], blocks: [], pats: {}, links: {} };
    app.tab = t;
    commit("Duplicate Layer", put(addIn(to, deep(to.max).reverse()), { file: Object.assign({}, file, { links: Object.assign({}, file.links, links) }) }));
    app.tab = was;
    emit("doc", { soft: true });
}
export function stopless(text, yes, run) { ask("Photo Studio", text, yes, run); }

/* ---------- smart objects ---------- */

export async function ensureSmart(st, id) {
    const p = await loadSmart(st, id);
    if (p && !p.r && p.doc && stage.R) { setSmartPicture(id, merged(p.doc, canvasBox(p.doc)), p.w, p.h); }
    return smartPicture(id);
}
export async function toSmart() {
    const st = now(), l = chosen(st);
    if (!l.length) { return; }
    let b = null;
    l.forEach(function (q) { const e = box(q); if (e) { b = union(b, e === ALL ? canvasBox(st) : e); } });
    b = outer(b || canvasBox(st));
    b = meet(b, grow(canvasBox(st), Math.max(st.w, st.h)));
    const kids = l.slice().reverse().map(function (q, i) { const e = transformLayer(Object.assign({}, q, { bg: undefined, clip: i ? q.clip : false }), move(-b.x, -b.y), st, { whole: true, w: b.w, h: b.h }); return e; });
    const single = l.length === 1, inner = makeDoc({ w: b.w, h: b.h, dpi: st.dpi, max: st.max, layers: single ? [Object.assign({}, kids[0], { op: 1, mode: kids[0].kind === "group" ? kids[0].mode : "norm", fx: kids[0].fx })] : kids, active: [kids[0].id], icc: st.icc, file: { mode: "rgb", res: [], blocks: [], pats: st.file && st.file.pats || {}, links: st.file && st.file.links || {} } });
    const r = merged(inner, canvasBox(inner)), id = guid(), data = join(await writePSD(inner, { comp: r.readRect(0, 0, b.w, b.h) })), name = l[0].name + ".psb";
    if (now() !== st) { return; }
    setSmartPicture(id, r, b.w, b.h);
    const n = layer("smart", { name: l[0].name, r: r, x: b.x, y: b.y, op: single ? l[0].op : 1, mode: single && l[0].mode !== "pass" ? l[0].mode : "norm", clip: l[l.length - 1].clip, tag: l[0].tag, smart: { id: id, q: [[0, 0], [b.w, 0], [b.w, b.h], [0, b.h]], w: b.w, h: b.h, res: st.dpi } });
    const file = st.file || { mode: "rgb", res: [], blocks: [], pats: {}, links: {} };
    let s = insert(st, n, l[0].id);
    s = remove(s, l.map(function (q) { return q.id; }));
    commit("Convert to Smart Object", put(s, { active: [n.id], target: "layer", file: Object.assign({}, file, { links: Object.assign({}, file.links, { [id]: { id: id, name: name, type: "8BPB", data: data } }) }) }));
}
// new contents for every layer that shows this object
export function newContents(st, id, f, pic) {
    setSmartPicture(id, pic.r, pic.w, pic.h);
    const file = Object.assign({}, st.file, { links: Object.assign({}, st.file.links, { [id]: { id: id, name: f.name, type: f.type || "8BPB", data: f.data } }) });
    const go = function (list) { return list.map(function (l) { if (l.kids) { return Object.assign({}, l, { kids: go(l.kids) }); } if (l.kind !== "smart" || l.smart.id !== id) { return l; } const s = Object.assign({}, l.smart, { w: pic.w, h: pic.h }); if (l.smart.w && l.smart.h && (pic.w !== l.smart.w || pic.h !== l.smart.h)) { const a = l.smart.q, ex = [(a[1][0] - a[0][0]) / l.smart.w, (a[1][1] - a[0][1]) / l.smart.w], ey = [(a[3][0] - a[0][0]) / l.smart.h, (a[3][1] - a[0][1]) / l.smart.h], c = [(a[0][0] + a[2][0]) / 2, (a[0][1] + a[2][1]) / 2], at = function (x, y) { return [c[0] + ex[0] * (x - pic.w / 2) + ey[0] * (y - pic.h / 2), c[1] + ex[1] * (x - pic.w / 2) + ey[1] * (y - pic.h / 2)]; }; s.q = [at(0, 0), at(pic.w, 0), at(pic.w, pic.h), at(0, pic.h)]; } s.fixed = false; const r = renderSmart(s, st.max); return Object.assign({}, l, { smart: s, r: r || l.r }); }); };
    return put(st, { file: file, layers: go(st.layers) });
}
export { redraw, message, byId, swap, setStore, combine };
