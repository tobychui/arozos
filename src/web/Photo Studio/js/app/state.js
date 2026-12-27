/*
    Photo Studio - the state of the app

    app      what all documents share: tabs, the tool, colours, settings
    a tab    one open document: { hist, live, view, file }
             hist holds the finished states, live a state that is only shown
             (while something is dragged or a dialog is open)

    Parts of the app do not call each other to refresh; they say what
    happened with emit() and listen with on():
        tab      another document is in front, or none
        doc      the document changed; e.live is set while it is only shown
        view     zoom, place or turn of the canvas
        tool     another tool, or its options bar has to be built anew
        opt      a tool option changed
        color    foreground or background colour
        prefs    settings
        file     name, place or saved state of a document
        presets  brushes, swatches, patterns, styles ...
*/

import { History, find, lead, put, weight, walk } from "../core/model.js";

const listeners = {};
// gives a function that ends it
export function on(names, fn) { const l = names.split(" "); l.forEach(function (n) { (listeners[n] = listeners[n] || []).push(fn); }); return function () { l.forEach(function (n) { listeners[n] = listeners[n].filter(function (f) { return f !== fn; }); }); }; }
export function emit(name, data) { (listeners[name] || []).forEach(function (fn) { fn(data || {}); }); }

export const PREFS = {
    show: { notes: true, counts: true }, units: "px", rulers: true, extras: true, grid: false, guides: true, pixelGrid: true, snap: true, snapTo: { guides: true, grid: true, layers: true, edges: true, sel: true }, smart: true, lockGuides: false,
    gridEvery: 72, gridParts: 4, guideColor: [0, 255, 255], gridColor: [128, 128, 128], checker: 8, checkerA: [255, 255, 255], checkerB: [204, 204, 204], canvasColor: [40, 40, 40],
    wheelZoom: false, interpolation: "bicubic", states: 50, brushCursor: "normal", otherCursor: "standard", hideHalo: false, autosave: true, autosaveMinutes: 5, tools2: true, thumbs: 32,
    recent: [], keys: {}, dock: null, docks: {}, workspace: "Essentials", newDoc: null, jpegQuality: 90, webpQuality: 90, exports: null, opts: {}, fg: [0, 0, 0], bg: [255, 255, 255], dynSliders: true, undoVisible: false, beep: false, quickGroup: false, lastDir: "", swatches: null, styles: [], fontRecent: [], curves: [], info: 0
};
export const app = { tabs: [], tab: null, tool: null, fg: [0, 0, 0], bg: [255, 255, 255], prefs: JSON.parse(JSON.stringify(PREFS)), clip: null, tips: {}, patterns: [], shapes: [], gradients: [], screen: 0, opts: {} };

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
export function addTab(st, file, label) {
    const t = { id: tabId++, hist: new History(st, label || "Open", app.prefs.states), live: null, view: { z: 1, x: st.w / 2, y: st.h / 2, turn: 0, fresh: true }, file: Object.assign({ path: "", name: T("Untitled-%1", app.tabs.length + 1), kind: "psd", native: true }, file), last: null };
    app.tabs.push(t);
    setTab(t);
    return t;
}
export function setTab(t) {
    if (app.tab === t) { return; }
    if (app.tab && app.tool && app.tool.leave) { app.tool.leave(); }
    app.tab = t;
    emit("tab");
    if (t && app.tool && app.tool.enter) { app.tool.enter(); }
}
export function dropTab(t) {
    const i = app.tabs.indexOf(t);
    if (i < 0) { return; }
    if (app.tab === t) { if (app.tool && app.tool.leave) { app.tool.leave(); } app.tab = null; }
    app.tabs.splice(i, 1);
    if (!app.tab) { app.tab = app.tabs[Math.min(i, app.tabs.length - 1)] || null; emit("tab"); if (app.tab && app.tool && app.tool.enter) { app.tool.enter(); } } else { emit("tab"); }
}

// the finished state, and the one on the screen
export function now() { return app.tab ? app.tab.hist.st : null; }
export function shown() { return app.tab ? app.tab.live || app.tab.hist.st : null; }
export function top() { const st = now(); return st ? lead(st) : null; }

// a new step in the history; label is English, the panel translates it
export function commit(label, st, o) {
    const t = app.tab;
    if (!t || !st) { return; }
    t.live = null;
    if (st !== t.hist.st) { t.hist.limit = app.prefs.states; t.hist.push(label, st, o); lighten(t.hist); }
    emit("doc", { label: label });
}
// shows a state without keeping it; null goes back
export function live(st) { if (app.tab) { app.tab.live = st || null; emit("doc", { live: true }); } }
// a change that is no step: chosen layers, open groups
export function swap(st) { if (app.tab) { app.tab.live = null; if (st !== app.tab.hist.st) { app.tab.hist.swap(st); } emit("doc", { soft: true }); } }
export function toState(i) { const t = app.tab; if (!t) { return; } if (app.tool && app.tool.leave) { app.tool.leave(); } t.live = null; t.last = t.hist.at; t.hist.go(i); emit("doc", { history: true }); if (app.tool && app.tool.enter) { app.tool.enter(); } }

// old steps go when they hold too much memory
let count = 0;
function lighten(h) {
    if (++count % 6) { return; }
    const lim = 1.6e9;
    while (h.items.length > 6 && h.at > 3 && weight(h.items.map(function (i) { return i.st; })) > lim) { h.items.shift(); h.at--; }
}

export function choose(ids, target) { const st = now(); if (st) { swap(put(st, { active: Array.isArray(ids) ? ids : [ids], target: target || "layer" })); } }
export function byId(id) { const st = now(); return st ? find(st, id) : null; }
export function names() { const l = []; walk(now().layers, function (q) { l.push(q.name); }); return l; }

/* ---------- colours, options, settings ---------- */

export function setColor(which, c) { app[which] = c.map(function (v) { return Math.max(0, Math.min(255, v)); }); app.prefs[which] = app[which].map(Math.round); emit("color"); keepPrefs(); }
// options of a tool, kept between visits: opt("brush", { size: 10 })
export function opt(id, def) {
    const all = app.prefs.opts, o = all[id] && typeof all[id] === "object" ? all[id] : all[id] = {};
    Object.keys(def).forEach(function (k) { if (o[k] === undefined) { o[k] = def[k] && typeof def[k] === "object" ? JSON.parse(JSON.stringify(def[k])) : def[k]; } });
    return o;
}
export function setOpt(o, k, v) { o[k] = v; emit("opt"); keepPrefs(); }
export function pref(k, v) { app.prefs[k] = v; emit("prefs"); keepPrefs(); }

let store = null, timer = 0;
export function setStore(fn) { store = fn; }
export function keepPrefs() { clearTimeout(timer); timer = setTimeout(function () { timer = 0; if (store) { store(); } }, 1500); }
export function flushPrefs() { if (timer) { clearTimeout(timer); timer = 0; if (store) { store(); } } }
app.addTab = addTab;
export function tabOf(id) { return app.tabs.find(function (t) { return t.id === id; }) || null; }
