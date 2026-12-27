/*
    Photo Studio - the document

    A state is a plain object that is never changed once it is shown or in
    the history; every edit makes a new one that shares what stayed the same:

        w, h, dpi, max     size in pixels, resolution, 255 or 65535 per channel
        layers             bottom to top; a group has its own layers in kids
        active             ids of the chosen layers, the last one leads
        target             "layer", "mask", "vmask", "quick" or the id of a channel
        sel                selection, a mask Raster, or null
        channels           [{ id, name, r, color, a, on }] saved selections
        quick              quick mask Raster or null
        paths              [{ id, name, subs, work }], path is the id of the chosen one
        guides             [{ v: vertical?, at }]
        comp               which of the red, green and blue channels show and are edited

    A layer:
        id, kind           pixel, text, shape, fill, adjust, smart, group
        name, on, op, fo   visible, opacity and fill opacity 0..1
        mode, clip         blend mode key ("pass" for groups), clipped to the one below
        lock               { alpha, paint, move, all }
        x, y, r            place and pixels
        mask               { x, y, r, on, link, den, fea }
        vmask              { subs, on, link, r } a path and its picture
        fx                 { on, list: [{ t, on, ... }] } layer style
        kids, open         groups
        text, shape, fill, adj, smart     what the special kinds are made of
        keep               parts of a file that are not understood but kept
*/

import { Raster, changed, union, meet, grow } from "./raster.js";

let last = 1;
export function newId() { return last++; }
export function seen(id) { if (id >= last) { last = id + 1; } }

export function layer(kind, o) {
    return Object.assign({ id: newId(), kind: kind, name: "Layer", on: true, op: 1, fo: 1, mode: kind === "group" ? "pass" : "norm", clip: false, lock: null, x: 0, y: 0, r: null, mask: null, vmask: null, fx: null, tag: 0 }, kind === "group" ? { kids: [], open: true } : null, o);
}
export function document(o) {
    return Object.assign({ w: 100, h: 100, dpi: 72, max: 255, layers: [], active: [], target: "layer", sel: null, channels: [], quick: null, paths: [], path: null, guides: [], comp: [true, true, true], notes: [] }, o);
}

/* ---------- the tree ---------- */

// visit(layer, parent, index, list); return false to leave a group closed
export function walk(list, fn, parent) { for (let i = list.length - 1; i >= 0; i--) { const l = list[i]; if (fn(l, parent || null, i, list) !== false && l.kids) { walk(l.kids, fn, l); } } }
export function find(st, id) { let r = null; walk(st.layers, function (l) { if (l.id === id) { r = l; } return !r; }); return r; }
export function parentOf(st, id) { let r = null; walk(st.layers, function (l, p) { if (l.id === id) { r = p; } }); return r; }
export function pathOf(st, id) { const out = []; for (let p = parentOf(st, id); p; p = parentOf(st, p.id)) { out.unshift(p); } return out; }
export function lead(st) { return st.active.length ? find(st, st.active[st.active.length - 1]) : null; }
export function flat(st) { const l = []; walk(st.layers, function (q) { l.push(q); }); return l; }
// the chosen layers top to bottom, without those inside a chosen group
export function chosen(st) { const out = [], s = new Set(st.active); walk(st.layers, function (l) { if (s.has(l.id)) { out.push(l); return false; } return true; }); return out; }

export function put(st, o) { return Object.assign({}, st, o); }
function mapList(list, id, fn) {
    let hit = false;
    const out = [];
    list.forEach(function (l) {
        if (l.id === id) { hit = true; const n = fn(l); if (Array.isArray(n)) { n.forEach(function (q) { out.push(q); }); } else if (n) { out.push(n); } return; }
        if (l.kids && !hit) { const k = mapList(l.kids, id, fn); if (k !== l.kids) { hit = true; out.push(Object.assign({}, l, { kids: k })); return; } }
        out.push(l);
    });
    return hit ? out : list;
}
// fn(layer) -> the new layer, a list of layers, or null to take it away
export function alter(st, id, fn) { const l = mapList(st.layers, id, fn); return l === st.layers ? st : put(st, { layers: l }); }
export function patch(st, id, o) { return alter(st, id, function (l) { return Object.assign({}, l, typeof o === "function" ? o(l) : o); }); }
export function patchAll(st, ids, o) { ids.forEach(function (id) { st = patch(st, id, o); }); return st; }
export function mapAll(list, fn) { return list.map(function (l) { const n = fn(l); return n.kids ? Object.assign({}, n, { kids: mapAll(n.kids, fn) }) : n; }); }
export function remove(st, ids) { ids.forEach(function (id) { st = alter(st, id, function () { return null; }); }); return st; }
// put layers right above another one, or on top of a group or the document
export function insert(st, list, above, into) {
    list = Array.isArray(list) ? list : [list];
    if (above) { return alter(st, above, function (l) { return [l].concat(list); }); }
    if (into) { return patch(st, into, function (g) { return { kids: g.kids.concat(list), open: true }; }); }
    return put(st, { layers: st.layers.concat(list) });
}
export function copyLayer(l, name) { return Object.assign({}, l, { id: newId(), name: name || l.name }, l.kids ? { kids: l.kids.map(function (k) { return copyLayer(k); }) } : null); }
export function freeName(st, base) { let n = 0; walk(st.layers, function (l) { const m = l.name.indexOf(base + " ") === 0 ? parseInt(l.name.slice(base.length + 1), 10) : NaN; if (m > n) { n = m; } }); return base + " " + (n + 1); }

/* ---------- what may be changed ---------- */

export function locked(st, l, what) { for (let q = l; q; q = parentOf(st, q.id)) { if (q.lock && (q.lock.all || (what && q.lock[what]))) { return true; } } return false; }
export function visible(st, l) { for (let q = l; q; q = parentOf(st, q.id)) { if (!q.on) { return false; } } return true; }

/* ---------- where layers are ---------- */

export const ALL = { x: -1e6, y: -1e6, w: 2e6, h: 2e6 };
// how far a layer style reaches past the layer
export function reach(l) {
    if (!l.fx || !l.fx.on) { return 0; }
    let n = 0;
    l.fx.list.forEach(function (f) {
        if (!f.on) { return; }
        if (f.t === "drop") { n = Math.max(n, f.size + f.dist + 2); } else if (f.t === "oglow") { n = Math.max(n, f.size + 2); } else if (f.t === "stroke") { n = Math.max(n, f.pos === "in" ? 1 : f.size + 2); } else if (f.t === "bevel") { n = Math.max(n, (f.size + (f.soft || 0)) + 2); }
    });
    return Math.ceil(n * 1.25);
}
export function maskBox(m) { if (!m || !m.on || (m.den !== undefined && m.den < 1)) { return ALL; } if (m.r.fill) { return ALL; } const b = m.r.bounds(); return b ? grow({ x: b.x + m.x, y: b.y + m.y, w: b.w, h: b.h }, Math.ceil((m.fea || 0) * 3)) : null; }
// pixels that are being moved lie over their layer: over = { r, x, y }
function looseBox(l) { const b = l.over && l.over.r.bounds(); return b ? { x: b.x + l.over.x, y: b.y + l.over.y, w: b.w, h: b.h } : null; }
// the box of the pixels, without style and mask
export function box(l) {
    if (l.kind === "group") { return l.kids.reduce(function (b, k) { return union(b, box(k)); }, null); }
    if (l.kind === "adjust" || l.kind === "fill") { return ALL; }
    if (l.xf) { return l.xf.box; }
    const b = l.r && l.r.bounds();
    return union(b ? { x: b.x + l.x, y: b.y + l.y, w: b.w, h: b.h } : null, looseBox(l));
}
// everything a layer can change on the canvas
export function extent(l) {
    let b = l.kind === "group" ? l.kids.reduce(function (q, k) { return union(q, extent(k)); }, null) : box(l);
    if (b && l.mask) { b = meet(b, maskBox(l.mask)); }
    if (b && l.vmask && l.vmask.on && l.vmask.r && !l.vmask.r.fill) { const v = l.vmask.r.bounds(); b = v ? meet(b, v) : null; }
    const n = reach(l);
    return b && n ? grow(b, n) : b;
}

/* ---------- what differs between two states ---------- */

// every field of a layer that js/app/gl.js draws from; what is missing here is not redrawn
export const LOOK = ["on", "op", "fo", "mode", "clip", "x", "y", "fx", "adj", "fill", "vmask", "bif", "xf", "kind", "kids", "mask", "r", "over", "pre"];
function shift(list, dx, dy, n, out) { list.forEach(function (r) { out.push({ x: r.x + dx - n, y: r.y + dy - n, w: r.w + 2 * n, h: r.h + 2 * n }); }); }
function diffLayer(a, b, out) {
    if (a === b || (!a.on && !b.on)) { return; }
    const d = LOOK.filter(function (k) { return a[k] !== b[k]; });
    if (!d.length) { return; }
    const both = function () { [extent(a), extent(b)].forEach(function (e) { if (e) { out.push(e); } }); };
    if (d.every(function (k) { return k === "r" || k === "over"; }) && a.r && b.r) {
        const l = changed(a.r, b.r);
        if (l) { shift(l, a.x, a.y, reach(a), out); if (a.over !== b.over) { shift([looseBox(a), looseBox(b)].filter(Boolean), 0, 0, reach(a), out); } return; }
    }
    if (d.length === 1 && d[0] === "mask" && a.mask && b.mask && ["x", "y", "on", "den", "fea"].every(function (k) { return a.mask[k] === b.mask[k]; })) { const l = changed(a.mask.r, b.mask.r); if (l) { shift(l, a.mask.x, a.mask.y, reach(a) + Math.ceil((a.mask.fea || 0) * 3), out); return; } }
    if (d.length === 1 && d[0] === "kids") { const own = []; diffList(a.kids, b.kids, own); shift(own, 0, 0, Math.max(reach(a), reach(b)), out); return; }
    both();
}
function diffList(a, b, out) {
    if (a === b) { return; }
    let i = 0, p = a.length - 1, q = b.length - 1;
    while (i <= p && i <= q && a[i].id === b[i].id) { diffLayer(a[i], b[i], out); i++; }
    while (p >= i && q >= i && a[p].id === b[q].id) { diffLayer(a[p], b[q], out); p--; q--; }
    for (let k = i; k <= p; k++) { if (a[k].on) { const e = extent(a[k]); if (e) { out.push(e); } } }
    for (let k = i; k <= q; k++) { if (b[k].on) { const e = extent(b[k]); if (e) { out.push(e); } } }
}
// rectangles of the canvas that look different, or null when everything may
export function diff(a, b) {
    if (a === b) { return []; }
    if (!a || !b || a.w !== b.w || a.h !== b.h || a.max !== b.max) { return null; }
    const out = [], full = { x: 0, y: 0, w: b.w, h: b.h };
    diffList(a.layers, b.layers, out);
    return out.map(function (r) { return meet(r, full); }).filter(Boolean);
}

/* ---------- history ---------- */

export class History {
    constructor(st, label, limit) { this.items = [{ label: label, st: st }]; this.at = 0; this.limit = limit || 50; this.saved = this.brush = this.items[0]; this.snaps = [{ label: label, st: st }]; }
    get st() { return this.items[this.at].st; }
    push(label, st, o) {
        o = o || {};
        const top = this.items[this.at];
        this.items.length = this.at + 1;
        // steps like nudging with the arrow keys run together
        if (o.join && top.join === o.join && Date.now() - top.time < 900 && this.at > 0) { this.put(Object.assign({}, top, { st: st, time: Date.now() })); if (this.saved === this.items[this.at]) { this.saved = null; } return; }
        this.items.push({ label: label, st: st, join: o.join, time: Date.now() });
        while (this.items.length > this.limit + 1) { this.items.shift(); }
        this.at = this.items.length - 1;
    }
    // replaces the present state without a step (choosing layers, closing groups)
    swap(st) { this.put(Object.assign({}, this.items[this.at], { st: st })); }
    // another item in the place of the present one, which the marks follow
    put(it) { const was = this.items[this.at]; this.items[this.at] = it; if (this.saved === was) { this.saved = it; } if (this.saving === was) { this.saving = it; } if (this.brush === was) { this.brush = it; } }
    go(i) { this.at = Math.max(0, Math.min(this.items.length - 1, i)); return this.st; }
    get dirty() { return this.items[this.at] !== this.saved; }
}

/* ---------- pixels in and out ---------- */

export function maskFrom(sel, w, h) { return { x: 0, y: 0, r: sel ? sel : new Raster(1, 255, 255), on: true, link: true, den: 1, fea: 0, w: w, h: h }; }
// the mask of a layer as 0..255 samples of a rectangle of the document
export function maskRect(l, x, y, w, h) {
    let d = null;
    if (l.mask && l.mask.on) { d = l.mask.r.readRect(x - l.mask.x, y - l.mask.y, w, h); if (l.mask.den < 1) { const k = l.mask.den; for (let i = 0; i < d.length; i++) { d[i] = 255 - (255 - d[i]) * k; } } }
    if (l.vmask && l.vmask.on && l.vmask.r) { const v = l.vmask.r.readRect(x, y, w, h); if (d) { for (let i = 0; i < d.length; i++) { d[i] = d[i] * v[i] / 255; } } else { d = v; } }
    return d;
}
// numbers for the status bar and the history limit: bytes held by a set of states
export function weight(states) {
    const s = new Set();
    let n = 0;
    const add = function (r) { if (r) { r.tiles.forEach(function (t) { if (!s.has(t)) { s.add(t); n += t.d.byteLength; } }); } };
    states.forEach(function (st) { add(st.sel); add(st.quick); st.channels.forEach(function (c) { add(c.r); }); walk(st.layers, function (l) { add(l.r); if (l.mask) { add(l.mask.r); } if (l.vmask) { add(l.vmask.r); } }); });
    return n;
}
