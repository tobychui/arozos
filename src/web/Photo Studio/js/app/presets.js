/*
    Photo Studio - the preset libraries: brushes, patterns, custom shapes,
    styles, gradients, contours and swatches

    What the user adds is kept as one JSON file for each kind in the app's
    folder of the user (gradients, swatches and brush settings are small and
    stay in the preferences). KINDS tells the preset manager how to show, load
    and save each of them.
*/

import { app, T, emit, keepPrefs } from "./state.js";
import { el, toast } from "./ui.js";
import { factoryPatterns, factoryStyles } from "../core/factory.js";
import { GRADIENTS } from "../core/gradient.js";
import { PRESETS, fromPreset } from "../core/brush.js";
import * as IO from "../io/presets.js";
import { agi, pickFiles, saveBytes } from "./files.js";
import { toolShapes } from "./tools/custom.js";
import { presets as brushes, tipPicture } from "./brushes.js";
import { gradientStrip, gradients } from "./tools/fill.js";
import { shapePic } from "./tools/shape.js";
import { factorySwatches } from "./panels/color.js";
import { fxPicture, patternPicture } from "./preview.js";
import { css } from "../core/color.js";

/* ---------- keeping them ---------- */

const enc = function (d) { let s = ""; for (let i = 0; i < d.length; i += 8192) { s += String.fromCharCode.apply(null, d.subarray(i, i + 8192)); } return btoa(s); };
const dec = function (s, n) { const b = atob(s), d = new Uint8ClampedArray(b.length); if (b.length !== n) { throw new Error("size"); } for (let i = 0; i < b.length; i++) { d[i] = b.charCodeAt(i); } return d; };
// pixels become text in the file; everything else is plain JSON
const pack = function (o) { return JSON.stringify(o, function (k, v) { return k === "d" && v && v.BYTES_PER_ELEMENT ? { b64: enc(v) } : v; }); };
const unpack = function (s) { return JSON.parse(s, function (k, v) { return v && typeof v === "object" && typeof v.w === "number" && typeof v.h === "number" && v.d && v.d.b64 ? Object.assign(v, { d: dec(v.d.b64, v.w * v.h * (v.one ? 1 : 4)) }) : v; }); };
async function read(kind) { if (app.server) { const r = await agi("files.js", { action: "read", name: kind + ".json" }); return r && r.data ? unpack(r.data) : null; } const s = localStorage.getItem("photostudio." + kind); return s ? unpack(s) : null; }
const late = {};
function store(kind, get) {
    clearTimeout(late[kind]);
    late[kind] = setTimeout(async function () {
        const s = pack(get());
        try { if (app.server) { await agi("files.js", { action: "write", name: kind + ".json", data: s }); } else { localStorage.setItem("photostudio." + kind, s); } } catch (e) { toast(T("The presets could not be saved."), true); }
    }, 700);
}

export function initPresets() {
    app.tips = app.tips || {};
    app.patterns = factoryPatterns().slice();
    app.styles = factoryStyles();
    app.shapes = [];
}
export async function loadPresets() {
    const get = async function (kind, put) { try { const v = await read(kind); if (v) { put(v); } } catch (e) { console.warn("Photo Studio: preset file " + kind + " cannot be read", e); } };
    await Promise.all([
        get("tips", function (v) { Object.keys(v).forEach(function (k) { const t = v[k]; if (t && t.d) { app.tips[k] = { w: t.w, h: t.h, d: t.d }; } }); }),
        get("patterns", function (v) { if (Array.isArray(v)) { app.patterns = v.filter(function (p) { return p && p.d && p.d.length === p.w * p.h * 4; }); } }),
        get("shapes", function (v) { if (Array.isArray(v)) { app.shapes = v.filter(function (s) { return s && Array.isArray(s.subs); }); } }),
        get("styles", function (v) { if (Array.isArray(v)) { app.styles = v.filter(function (s) { return s && s.fx && Array.isArray(s.fx.list); }); } })
    ]);
    emit("presets", { kind: "all" });
}
export function kept(kind) {
    if (kind === "tips" || kind === "brushes") { store("tips", function () { const used = new Set(brushes().map(function (p) { return p.b.tipName; })), o = {}; Object.keys(app.tips).forEach(function (k) { if (used.has(k)) { const t = app.tips[k]; o[k] = { w: t.w, h: t.h, d: t.d, one: true }; } }); return o; }); keepPrefs(); } else if (kind === "patterns" || kind === "shapes" || kind === "styles") { store(kind, function () { return app[kind]; }); } else { keepPrefs(); }
    emit("presets", { kind: kind });
}

/* ---------- the kinds ---------- */

const uniq = function (n) { let k = 1; while (app.tips[n + " " + k]) { k++; } return n + " " + k; };
// a brush with a sampled tip: the tip goes to the library, the preset only names it
export function addBrush(name, b) { const q = JSON.parse(JSON.stringify(Object.assign({}, b, { tip: undefined }))); if (b.tip && !b.tipName) { const n = uniq(name || "tip"); app.tips[n] = b.tip; q.tipName = n; } brushes().push({ name: name, b: q }); return brushes().length - 1; }
const labelled = function (pic, name) { return el("button.preset", { type: "button", title: T(name) }, pic, el("span", T(name))); };
const newer = function (p) { return Object.assign({}, p); };
export const KINDS = {
    brushes: { name: "Brushes", ext: [".abr"], out: ".abr", list: brushes, set: function (l) { app.prefs.brushes = l; }, item: function (p) { return labelled(tipPicture(fromPreset(p, app.tips), 34, true), p.name); }, read: function (b) { return IO.readBrushes(b); }, take: function (q) { addBrush(q.name, q.b); }, write: function (l) { return IO.writeBrushes(l.map(function (p) { return { name: T(p.name), b: fromPreset(p, app.tips) }; })); }, reset: function () { app.prefs.brushes = PRESETS.map(function (p) { return { name: p.name, b: p.b }; }); } },
    swatches: { name: "Swatches", ext: [".aco", ".ase", ".act", ".gpl"], out: ".aco", key: "n", list: function () { return app.swatches(); }, set: function (l) { app.prefs.swatches = l; }, item: function (s) { return labelled(el("i.big", { style: "background:" + css(s.c) }), s.n); }, read: function (b, n) { return IO.readSwatches(b, n); }, write: function (l) { return IO.writeSwatches(l.map(function (s) { return { n: T(s.n), c: s.c }; })); }, reset: function () { app.prefs.swatches = factorySwatches(); } },
    gradients: { name: "Gradients", ext: [".grd"], out: ".grd", list: gradients, set: function (l) { app.prefs.gradients = l; }, item: function (g) { return labelled(gradientStrip(g, 44, 34), g.name); }, read: function (b) { return IO.readGradients(b); }, write: function (l) { return IO.writeGradients(l); }, reset: function () { app.prefs.gradients = GRADIENTS.map(newer); } },
    styles: { name: "Styles", ext: [".asl"], out: ".asl", list: function () { return app.styles; }, set: function (l) { app.styles = l; }, item: function (s) { return labelled(fxPicture(s, 40), s.name); }, read: function (b) { return IO.readStyles(b); }, write: function (l) { return IO.writeStyles(l); }, reset: function () { app.styles = factoryStyles(); } },
    patterns: { name: "Patterns", ext: [".pat"], out: ".pat", list: function () { return app.patterns; }, set: function (l) { app.patterns = l; }, item: function (p) { return labelled(patternPicture(p, 40), p.name); }, read: function (b) { return IO.readPatternFile(b); }, take: function (p) { if (!app.patterns.some(function (q) { return q.id === p.id; })) { app.patterns.push(p); } }, write: function (l) { return IO.writePatternFile(l); }, reset: function () { app.patterns = factoryPatterns().slice(); } },
    shapes: { name: "Custom Shapes", ext: [".csh"], out: ".csh", list: function () { return toolShapes(); }, own: function (s) { return app.shapes.includes(s); }, set: function (l) { app.shapes = l.filter(function (s) { return app.shapes.includes(s); }); }, item: function (s) { return labelled(shapePic(s, 36), s.name); }, read: function (b) { return IO.readShapes(b); }, take: function (s) { if (!app.shapes.some(function (q) { return q.id === s.id; })) { app.shapes.push(s); } }, write: function (l) { return IO.writeShapes(l); }, reset: function () { app.shapes = []; } }
};
// a file with presets, added to what is there or in its place
export async function loadKind(kind, replace) {
    const K = KINDS[kind];
    let n = 0;
    for (const f of await pickFiles(K.ext, true, "preset")) {
        let l = [];
        try { l = K.read(f.bytes, f.name); } catch (e) { console.warn(e); }
        if (!l.length) { toast(T("%1 holds no presets of this kind.", f.name), true); continue; }
        if (replace && !n) { K.set([]); }
        l.forEach(function (q) { if (K.take) { K.take(q); } else { K.list().push(q); } });
        n += l.length;
    }
    if (n) { kept(kind); toast(T("Presets loaded: %1", n)); }
    return n;
}
export async function saveKind(kind, list) { const K = KINDS[kind], l = list && list.length ? list : K.list(); if (l.length) { await saveBytes(K.write(l), T(K.name) + K.out, K.out); } }
export function resetKind(kind) { KINDS[kind].reset(); kept(kind); }
export function addPreset(kind, v) { const K = KINDS[kind]; if (K.take) { K.take(v); } else { K.list().push(v); } kept(kind); }
