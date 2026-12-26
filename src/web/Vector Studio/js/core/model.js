/*
    Vector Studio - the document

    A document is
        { name, units, artboards, swatches, guides, grid, root, nextId }
    root holds layers, layers hold objects; the last child is on top.

    Objects:
        layer   { name, color, children }
        group   { children, clip }        clip: the top child cuts the others
        path    { subs, rule, fill, stroke, sw, cap, join, miter, dash, dashOff,
                  sal, arrS, arrE, arrK, prof, nib }
        text    see text.js
        image   { href, w, h, m }
        raw     { svg, box, m }           markup kept as it was found
    and any of them: id, name, opacity, blend, fx, hidden, locked.

    Every change goes through touch(node): it drops what was cached about the
    object and its parents, and tells the screen what to draw again. Names
    starting with an underscore are such caches and are never saved.
*/

import {
    mapSubs, cloneSubs, subsBox, emptyBox, addBox, growBox, boxOk, mapBox, mul, meanScale
} from "./geom.js";
import { clonePaint, mapPaint, solid, SWATCHES, GRADIENTS } from "./color.js";
import { scaleEffect, effectMargin, shapeEffects, applyShapeEffects } from "./fx.js";
import { textBox } from "./text.js";
import { ARROWS } from "./offset.js";

export const UNITS = { px: 1, pt: 1, "in": 72, mm: 72 / 25.4, cm: 72 / 2.54, pc: 12 };
export const LAYER_COLORS = ["#4f80ff", "#ff4f4f", "#4fff4f", "#4f4fff", "#ffff4f", "#ff4fff", "#4fffff", "#808080", "#ff8000", "#ac7339"];
export const BLENDS = ["normal", "darken", "multiply", "color-burn", "lighten", "screen", "color-dodge", "overlay", "soft-light",
    "hard-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];

// what new layers and artboards are called; the app puts in the user's language
export const NAMES = { layer: "Layer", board: "Artboard" };

export function newDoc(o) {
    o = o || {};
    const doc = {
        name: o.name || "Untitled-1", units: o.units || "px", nextId: 1,
        artboards: [], swatches: [], guides: [], grid: { size: 72, sub: 8 }, root: null
    };
    doc.root = { id: 0, type: "root", children: [] };
    const n = Math.max(1, Math.min(100, o.count || 1)), w = o.width || 800, h = o.height || 600, cols = Math.ceil(Math.sqrt(n)), gap = o.gap === undefined ? 20 : o.gap;
    for (let i = 0; i < n; i++) {
        doc.artboards.push({ id: doc.nextId++, name: NAMES.board + " " + (i + 1), x: (i % cols) * (w + gap), y: Math.floor(i / cols) * (h + gap), w: w, h: h });
    }
    defaultSwatches(doc);
    addLayer(doc);
    return doc;
}

export function defaultSwatches(doc) {
    doc.swatches = [];
    SWATCHES.forEach(function (g) { g.colors.forEach(function (c) { doc.swatches.push(solid(c)); }); });
    GRADIENTS.forEach(function (g) { doc.swatches.push(clonePaint(g)); });
}

/* ---------- making objects ---------- */

export function make(doc, type, props) {
    const n = Object.assign({ id: doc.nextId++, type: type }, props);
    if (type === "group" || type === "layer") { n.children = n.children || []; adopt(n); }
    return n;
}

function hide(node, key, value) {
    Object.defineProperty(node, key, { value: value, enumerable: false, configurable: true, writable: true });
}

function adopt(parent) { parent.children.forEach(function (c) { hide(c, "_p", parent); }); }

export function addLayer(doc, name, at) {
    const n = doc.root.children.length;
    let k = n + 1;
    while (!name && doc.root.children.some(function (l) { return l.name === NAMES.layer + " " + k; })) { k++; }
    const l = make(doc, "layer", { name: name || NAMES.layer + " " + k, color: LAYER_COLORS[n % LAYER_COLORS.length] });
    insert(doc.root, l, at);
    return l;
}

export function insert(parent, node, at) {
    if (node._p) { detach(node); }
    if (at === undefined || at < 0 || at > parent.children.length) { at = parent.children.length; }
    parent.children.splice(at, 0, node);
    hide(node, "_p", parent);
    touch(parent);
    return node;
}

export function detach(node) {
    const p = node._p;
    if (!p) { return -1; }
    const i = p.children.indexOf(node);
    if (i >= 0) { p.children.splice(i, 1); }
    hide(node, "_p", null);
    touch(p);
    return i;
}

export function touch(node) {
    hide(node, "_lay", null);
    hide(node, "_dirty", true);
    for (let n = node; n; n = n._p) {
        hide(n, "_snap", null);
        hide(n, "_box", null);
        hide(n, "_vbox", null);
        hide(n, "_below", true);
    }
    return node;
}

/* ---------- walking ---------- */

export function walk(node, fn, depth) {
    if (fn(node, depth || 0) === false) { return; }
    if (node.children) { node.children.slice().forEach(function (c) { walk(c, fn, (depth || 0) + 1); }); }
}

export function leaves(nodes, out) {
    out = out || [];
    nodes.forEach(function (n) { if (n.children) { leaves(n.children, out); } else { out.push(n); } });
    return out;
}

export function find(doc, id) {
    let r = null;
    walk(doc.root, function (n) { if (n.id === id) { r = n; } return !r; });
    return r;
}

export function layerOf(node) {
    let n = node;
    while (n && n.type !== "layer") { n = n._p; }
    // sublayers belong to their top layer
    while (n && n._p && n._p.type === "layer") { n = n._p; }
    return n;
}

export function isWithin(node, parent) {
    for (let n = node; n; n = n._p) { if (n === parent) { return true; } }
    return false;
}

export function usable(node) {
    for (let n = node; n; n = n._p) { if (n.hidden || n.locked) { return false; } }
    return true;
}

// stacking order: a path of child positions from the root
export function orderKey(node) {
    const k = [];
    for (let n = node; n && n._p; n = n._p) { k.unshift(n._p.children.indexOf(n)); }
    return k;
}
export function byOrder(a, b) {
    const x = orderKey(a), y = orderKey(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (x[i] !== y[i]) { return (x[i] === undefined ? -1 : x[i]) - (y[i] === undefined ? -1 : y[i]); }
    }
    return 0;
}

/* ---------- bounds ---------- */

export function hasStroke(n) { return !!n.stroke && n.sw > 0; }

// the box of an object; visual adds strokes, arrowheads and effects
export function bounds(node, visual) {
    const key = visual ? "_vbox" : "_box";
    if (node[key]) { return node[key]; }
    let b = emptyBox();
    switch (node.type) {
        case "path": {
            const sh = shapeEffects(node);
            b = subsBox(visual && sh.length ? applyShapeEffects(node.subs, sh) : node.subs);
            if (visual && boxOk(b) && hasStroke(node)) {
                let g = node.sw / 2;
                if (node.sal === "i") { g = 0; } else if (node.sal === "o") { g = node.sw; }
                else if (node.cap === "square" || (!node.join || node.join === "miter")) { g *= sharp(node) ? Math.min(node.miter || 4, 4) : 1.42; }
                if (ARROWS[node.arrS] || ARROWS[node.arrE]) { g = Math.max(g, node.sw * 3.2 * (node.arrK || 100) / 100); }
                b = growBox(b, g);
            }
            break;
        }
        case "text": b = textBox(node); if (visual && hasStroke(node)) { b = growBox(b, node.sw / 2); } break;
        case "image": b = mapBox(node.m, { x0: 0, y0: 0, x1: node.w, y1: node.h }); break;
        case "raw": b = mapBox(node.m, node.box); break;
        default:
            if (node.clip && node.children.length) {
                b = Object.assign({}, bounds(node.children[node.children.length - 1], false));
            } else {
                node.children.forEach(function (c) { if (!c.hidden) { addBox(b, bounds(c, visual)); } });
            }
    }
    if (visual && boxOk(b)) { const m = effectMargin(node); if (m) { b = growBox(b, m); } }
    hide(node, key, b);
    return b;
}

function sharp(node) {
    return node.subs.some(function (s) { return s.pts.length > 2 && s.pts.some(function (p) { return !p.s; }); });
}

export function boundsOf(nodes, visual) {
    const b = emptyBox();
    nodes.forEach(function (n) { addBox(b, bounds(n, visual)); });
    return b;
}

/* ---------- transforming ---------- */

export function transform(node, m, opts) {
    const keep = opts && opts.keepStroke, k = meanScale(m);
    if (node.children) { node.children.forEach(function (c) { transform(c, m, opts); }); }
    if (node.type === "path") { node.subs = mapSubs(m, node.subs); }
    if (node.m) { node.m = mul(m, node.m); }
    if (node.fill) { node.fill = mapPaint(m, node.fill); }
    if (node.stroke) { node.stroke = mapPaint(m, node.stroke); }
    if (node.runs) { node.runs.forEach(function (r) { if (r.s && r.s.fill) { r.s.fill = mapPaint(m, r.s.fill); } }); }
    if (!keep && Math.abs(k - 1) > 1e-9) {
        if (node.sw) { node.sw *= k; }
        if (node.dash) { node.dash = node.dash.map(function (v) { return v * k; }); }
        if (node.dashOff) { node.dashOff *= k; }
        if (node.fx) { node.fx = node.fx.map(function (e) { return scaleEffect(e, k); }); }
    }
    touch(node);
    return node;
}

/* ---------- copies and snapshots ---------- */

function copyValue(v) {
    if (Array.isArray(v)) { return v.map(copyValue); }
    if (v && typeof v === "object") {
        const o = {};
        Object.keys(v).forEach(function (k) { o[k] = copyValue(v[k]); });
        return o;
    }
    return v;
}

// a copy with new ids
export function clone(doc, node) {
    const o = {};
    Object.keys(node).forEach(function (k) {
        if (k === "children") { o.children = node.children.map(function (c) { return clone(doc, c); }); }
        else if (k === "subs") { o.subs = cloneSubs(node.subs); }
        else { o[k] = copyValue(node[k]); }
    });
    o.id = doc.nextId++;
    if (o.children) { adopt(o); }
    return o;
}

// an unchanging picture of a node; parts that did not change are shared
export function snapshot(node) {
    if (node._snap) { return node._snap; }
    const o = {};
    Object.keys(node).forEach(function (k) {
        o[k] = k === "children" ? node.children.map(snapshot) : copyValue(node[k]);
    });
    hide(node, "_snap", o);
    return o;
}

// make a node look like a snapshot again, reusing the live children
export function restore(node, snap) {
    if (node._snap === snap) { return node; }
    const live = new Map();
    if (node.children) { walk(node, function (n) { live.set(n.id, n); }); }
    fill(node, snap, live);
    return node;
}

function fill(node, snap, live) {
    Object.keys(node).forEach(function (k) { if (!(k in snap)) { delete node[k]; } });
    Object.keys(snap).forEach(function (k) {
        if (k === "children") {
            node.children = snap.children.map(function (s) {
                let c = live.get(s.id);
                if (!c || c.type !== s.type) { c = { id: s.id, type: s.type }; if (s.children) { c.children = []; } }
                if (c._snap !== s || c._p === undefined) { fill(c, s, live); }
                hide(c, "_p", node);
                return c;
            });
        } else { node[k] = copyValue(snap[k]); }
    });
    ["_lay", "_box", "_vbox"].forEach(function (k) { hide(node, k, null); });
    hide(node, "_dirty", true);
    hide(node, "_below", true);
    hide(node, "_snap", snap);
}

const META = ["name", "units", "artboards", "swatches", "guides", "grid"];

export function docSnapshot(doc) {
    const meta = {};
    META.forEach(function (k) { meta[k] = doc[k]; });
    return { root: snapshot(doc.root), meta: JSON.stringify(meta) };
}

export function docRestore(doc, snap) {
    restore(doc.root, snap.root);
    // parents above a changed child must be drawn again too
    walk(doc.root, function (n) { if (n._dirty) { for (let p = n; p; p = p._p) { hide(p, "_below", true); hide(p, "_box", null); hide(p, "_vbox", null); } } });
    Object.assign(doc, JSON.parse(snap.meta));
}

/* ---------- undo ---------- */

export class History {
    constructor(doc, limit) {
        this.doc = doc;
        this.limit = limit || 200;
        this.items = [{ label: "Open", snap: docSnapshot(doc), sel: [] }];
        this.at = 0;
        this.saved = this.items[0].snap;
    }
    // record what changed; false when nothing did
    commit(label, sel) {
        const snap = docSnapshot(this.doc), cur = this.items[this.at];
        if (snap.root === cur.snap.root && snap.meta === cur.snap.meta) { return false; }
        this.items.length = this.at + 1;
        this.items.push({ label: label, snap: snap, sel: sel || [] });
        if (this.items.length > this.limit) { this.items.shift(); }
        this.at = this.items.length - 1;
        return true;
    }
    get canUndo() { return this.at > 0; }
    get canRedo() { return this.at < this.items.length - 1; }
    undo() { return this.go(this.at - 1); }
    redo() { return this.go(this.at + 1); }
    go(i) {
        if (i < 0 || i >= this.items.length || i === this.at) { return null; }
        const back = i < this.at, from = this.items[this.at];
        this.at = i;
        docRestore(this.doc, this.items[i].snap);
        return { label: back ? from.label : this.items[i].label, sel: this.items[i].sel };
    }
    // throw away live changes since the last commit
    revert() { docRestore(this.doc, this.items[this.at].snap); }
    markSaved(snap) { this.saved = snap || this.items[this.at].snap; }
    get dirty() { const s = this.items[this.at].snap; return s.root !== this.saved.root || s.meta !== this.saved.meta; }
}

