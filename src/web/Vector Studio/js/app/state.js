/*
    Vector Studio - the state of the app

    app      what is shared by all windows of the app: open documents, the
             active tool, the paint for new objects, settings
    a tab    one open document: { doc, hist, sel, pts, view, file, iso, layer }

    Parts of the app do not call each other to refresh; they say what
    happened with emit() and listen with on():
        tab      another document became active, or none
        change   the document changed (also during a drag; e.live is set then)
        sel      the selection changed
        view     zoom or scroll changed
        tool     another tool
        paint    the paint for new objects or the active well changed
        prefs    settings changed
        file     name, place or saved state changed
*/

import { newDoc, History, addLayer, walk, find, usable, isWithin, layerOf, make, insert, detach, touch, boundsOf, byOrder, leaves, restore, snapshot } from "../core/model.js";
import { solid } from "../core/color.js";
import { NEW_KIND } from "../io/formats.js";

const listeners = {};
export function on(names, fn) { names.split(" ").forEach(function (n) { (listeners[n] = listeners[n] || []).push(fn); }); }
export function emit(name, data) { (listeners[name] || []).forEach(function (fn) { fn(data || {}); }); }

export const app = {
    tabs: [], tab: null, tool: null, which: "fill",
    paint: { fill: solid("#ffffff"), stroke: solid("#000000"), sw: 1 },
    lastPaint: { solid: solid("#ff0000"), grad: null },
    clip: null,
    prefs: {
        scaleStrokes: true, smart: true, snapPoint: true, snapGrid: false, grid: false, guides: true, lockGuides: false, rulers: false, box: true, edges: true, transGrid: false,
        artboards: true, nudge: 1, previewBounds: false, corner: 12, textOpen: "auto", autosave: true, autosaveMinutes: 2, recent: [], toolbar: 2, brush: { size: 5, angle: 0, round: 100, smooth: 4 },
        blob: { size: 10, smooth: 4 }, eraser: 12, pencil: { smooth: 4, fill: false }, colorMode: "HSB", star: { r1: 60, r2: 30, n: 5 }, polygon: { r: 50, n: 6 }, round: 12,
        spiral: { r: 50, decay: 80, n: 10, cw: 0 }, grid2: { rows: 5, cols: 5 }, polar: { rings: 5, spokes: 8 }, font: "Arial", fontSize: 24, fonts: [], dock: null, sameSpan: 20,
        exportScale: 1, hotkeys: {}
    }
};
export function doc() { return app.tab ? app.tab.doc : null; }

/* ---------- words ---------- */

let words = null;
export function setWords(fn) { words = fn; }
// T("Text %1", value): the text in the user's language
export function T(text) {
    let s = words ? words(text) : text;
    // "Name..." uses the text of "Name"
    if (words && s === text && /\.\.\.$/.test(text)) { s = words(text.slice(0, -3)) + "..."; }
    for (let i = 1; i < arguments.length; i++) { s = s.split("%" + i).join(arguments[i]); }
    return s;
}

/* ---------- documents ---------- */

let tabId = 1;
export function addTab(d, file) {
    const t = {
        id: tabId++, doc: d, hist: new History(d), sel: [], pts: new Map(), view: { z: 1, x: 0, y: 0, fresh: true }, iso: null, board: 0, outline: false,
        layer: d.root.children[d.root.children.length - 1], file: Object.assign({ path: "", name: d.name, kind: NEW_KIND, native: true }, file)
    };
    app.tabs.push(t);
    setTab(t);
    return t;
}
export function setTab(t) {
    if (app.tool && app.tool.leave && app.tab) { app.tool.leave(); }
    app.tab = t;
    if (app.tool && app.tool.enter && t) { app.tool.enter(); }
    emit("tab");
    emit("sel");
}
export function dropTab(t) {
    const i = app.tabs.indexOf(t);
    if (i < 0) { return; }
    app.tabs.splice(i, 1);
    if (app.tab === t) { setTab(app.tabs[Math.min(i, app.tabs.length - 1)] || null); } else { emit("tab"); }
}
export function blank(o) { return newDoc(o); }

/* ---------- selection ---------- */

/*
    tab.sel holds the selected objects in no fixed order; tab.pts maps paths
    to the anchors chosen with the direct selection tool: Set of "sub:point".
*/
export function sel() { return app.tab ? app.tab.sel : []; }
export function sorted() { return sel().slice().sort(byOrder); }

export function setSel(list, keepPoints) {
    const t = app.tab;
    if (!t) { return; }
    const seen = new Set();
    t.sel = list.filter(function (n) { if (!n || seen.has(n) || !n._p) { return false; } seen.add(n); return true; })
        .filter(function (n) { for (let p = n._p; p; p = p._p) { if (seen.has(p)) { return false; } } return true; });
    if (!keepPoints) { t.pts = new Map(); }
    else { Array.from(t.pts.keys()).forEach(function (n) { if (!t.sel.includes(n) && !t.sel.some(function (s) { return isWithin(n, s); })) { t.pts.delete(n); } }); }
    const l = t.sel.length ? layerOf(t.sel[t.sel.length - 1]) : null;
    if (l) { t.layer = nearLayer(t.sel[t.sel.length - 1]) || l; }
    emit("sel");
}
function nearLayer(n) { while (n && n.type !== "layer") { n = n._p; } return n; }
export function toggleSel(n) { const s = sel(); setSel(s.includes(n) ? s.filter(function (x) { return x !== n; }) : s.concat([n])); }

// paths, texts and pictures inside the selection
export function selLeaves() { return leaves(sel()); }

// where new objects go
export function target() {
    const t = app.tab;
    if (t.iso && t.iso._p) { return t.iso; }
    let l = t.layer;
    if (!l || !l._p || !usable(l)) {
        const list = [];
        walk(t.doc.root, function (n) { if (n.type === "layer" && usable(n)) { list.push(n); } return n.type === "root" || n.type === "layer"; });
        l = list[list.length - 1];
        if (!l) { l = addLayer(t.doc); }
        t.layer = l;
    }
    return l;
}

export function add(node, parent, at) {
    const p = parent || target();
    // the cutting shape of a clip group stays on top
    if (at === undefined && p.clip) { at = p.children.length - 1; }
    insert(p, node, at);
    return node;
}
export function create(type, props) { return make(doc(), type, props); }

export function remove(node) {
    const p = node._p;
    detach(node);
    // groups do not stay behind empty
    if (p && p.type === "group" && !p.children.length) { remove(p); }
}

/* ---------- changes and undo ---------- */

export function live() { emit("change", { live: true }); }
export function commit(label) {
    const t = app.tab;
    if (!t) { return; }
    if (t.hist.commit(label, t.sel.map(function (n) { return n.id; }))) { t.changed = Date.now(); emit("file"); }
    emit("change", { label: label });
}
export function undo() { step("undo"); }
export function redo() { step("redo"); }
function step(way) {
    const t = app.tab;
    if (!t) { return; }
    if (app.tool && app.tool.cancel && app.tool.cancel()) { return; }
    const r = t.hist[way]();
    if (r) { after(r); }
}
export function goHistory(i) { const r = app.tab.hist.go(i); if (r) { after(r); } }
function after(r) {
    const t = app.tab, ids = new Set(r.sel), list = [];
    walk(t.doc.root, function (n) { if (ids.has(n.id)) { list.push(n); } });
    if (t.iso && !find(t.doc, t.iso.id)) { t.iso = null; }
    if (t.board >= t.doc.artboards.length) { t.board = 0; }
    if (t.layer && !find(t.doc, t.layer.id)) { t.layer = t.doc.root.children[t.doc.root.children.length - 1]; }
    t.changed = Date.now();
    setSel(list.filter(usable));
    emit("file");
    emit("change", { undo: true });
}
export function revert() { app.tab.hist.revert(); emit("change", { undo: true }); }

/*
    A drag works on a frozen copy: before() remembers the objects, and every
    move starts from it again, so that errors do not add up.
*/
export function freeze(nodes) {
    const list = nodes.map(function (n) { return { n: n, s: snapshot(n) }; });
    return { nodes: nodes, back: function () { list.forEach(function (e) { restore(e.n, e.s); for (let p = e.n; p; p = p._p) { mark(p); } }); } };
}
function mark(n) { ["_box", "_vbox", "_snap"].forEach(function (k) { if (k !== "_snap" || n.children) { Object.defineProperty(n, k, { value: null, enumerable: false, configurable: true, writable: true }); } }); Object.defineProperty(n, "_below", { value: true, enumerable: false, configurable: true, writable: true }); }

// change every selected object that takes part in the change
export function each(fn, label, isLive) {
    const l = selLeaves();
    l.forEach(function (n) { fn(n); touch(n); });
    if (isLive) { live(); } else { commit(label); }
    return l.length;
}
export function selBox(visual) { return boundsOf(sel(), visual); }

/* ---------- settings ---------- */

let saver = null, prefTimer = 0;
export function setPrefSaver(fn) { saver = fn; }
export function pref(k, v) {
    app.prefs[k] = v;
    keepPrefs();
    emit("prefs", { key: k });
}
export function keepPrefs() {
    clearTimeout(prefTimer);
    prefTimer = setTimeout(function () { if (saver) { saver(app.prefs); } }, 800);
}
