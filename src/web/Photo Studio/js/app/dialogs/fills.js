/*
    Photo Studio - fill layers (colour, gradient, pattern), the content of
    shape layers, and a second copy of a smart object that is not linked
*/

import { app, T, now, commit, live, emit } from "../state.js";
import { form, pickColor, el } from "../ui.js";
import { patch, lead, put, insert, copyLayer } from "../../core/model.js";
import { gradientButton, gradients } from "../tools/fill.js";
import { patternPick } from "./basic.js";
import { redraw } from "../render.js";
import { guid } from "../../io/psdwrite.js";
import * as O from "../ops.js";

export const TYPES = [["linear", "Linear"], ["radial", "Radial"], ["angle", "Angle"], ["reflected", "Reflected"], ["diamond", "Diamond"]];
const NAMES = { color: "Color Fill", gradient: "Gradient Fill", pattern: "Pattern Fill" };
const start = function (k) { return k === "color" ? { t: "color", c: app.fg } : k === "gradient" ? { t: "gradient", g: gradients()[0], type: "linear", angle: 90, scale: 100, ox: 0, oy: 0, rev: false, dith: false, align: true } : { t: "pattern", pat: app.patterns[0] || null, scale: 100, link: true, ox: 0, oy: 0 }; };
// foreground and background are taken as they are now, a layer keeps its colours
const fixed = function (g) { return JSON.parse(JSON.stringify(Object.assign({}, g, { stops: g.stops.map(function (s) { return Object.assign({}, s, { c: s.c === "fg" ? app.fg : s.c === "bg" ? app.bg : s.c }); }) }))); };
// a fill in a dialog; put(fill, going), done(ok)
function ask(f, put1, done) {
    if (f.t === "color") { pickColor(T("Color Picker (Solid Color)"), f.c, function (c) { put1({ t: "color", c: c }); done(true); }, function (c) { if (c) { put1({ t: "color", c: c }); } else { done(false); } }); return; }
    const o = Object.assign({}, f), now1 = function (v) { return Object.assign({}, o, v, { t: f.t }); };
    if (f.t === "gradient") {
        o.g = fixed(o.g);
        const b = gradientButton(function () { return o.g; }, function (g) { o.g = fixed(g); b.fresh(); d.fresh(); });
        const d = form(T("Gradient Fill"), [{ type: "node", node: el("div.form-row", el("span.form-label", T("Gradient:")), b) }, { key: "type", label: T("Style:"), type: "pick", value: o.type || "linear", options: TYPES.map(function (t) { return [t[0], T(t[1])]; }) }, { key: "angle", label: T("Angle:"), type: "angle", value: o.angle || 0, min: -180, max: 180, unit: "\u00B0" }, { key: "scale", label: T("Scale:"), type: "slide", value: o.scale || 100, min: 10, max: 150, unit: "%" }, { key: "rev", label: T("Reverse"), type: "check", value: !!o.rev }, { key: "dith", label: T("Dither"), type: "check", value: !!o.dith }, { key: "align", label: T("Align with layer"), type: "check", value: o.align !== false }], function () { done(true); }, { preview: function (v, on, off) { if (!off) { put1(now1(v)); } }, cancel: function () { done(false); } });
        return;
    }
    const d = form(T("Pattern Fill"), [{ type: "node", node: el("div.form-row", el("span.form-label", T("Pattern:")), patternPick(o.pat, function (p) { o.pat = p; d.fresh(); })) }, { key: "scale", label: T("Scale:"), type: "slide", value: o.scale || 100, min: 1, max: 1000, unit: "%", curve: 3 }, { key: "link", label: T("Link with Layer"), type: "check", value: o.link !== false }], function () { done(true); }, { preview: function (v, on, off) { if (!off) { put1(now1(v)); } }, cancel: function () { done(false); } });
}
export function newFillLayer(kind) {
    const was = now(), f = start(kind);
    if (kind === "pattern" && !f.pat) { O.stop("There are no patterns. Define one first."); }
    if (f.g) { f.g = fixed(f.g); }
    O.newFill(f, T(NAMES[kind]));
    const id = lead(now()).id, t = app.tab, made = now();
    let last = made;
    ask(f, function (q) { last = patch(made, id, { fill: q }); live(last); }, function (ok) { live(null); if (ok) { t.hist.swap(last); emit("doc", {}); } else { t.hist.go(t.hist.at - 1); t.hist.items.length = t.hist.at + 1; emit("doc", {}); } });
    return was;
}
// the settings of a fill layer, or the fill of a shape
export function editContent(l) {
    const st = now(), shape = l.kind === "shape", f = shape ? l.shape.fill || start("color") : l.fill;
    let last = null;
    ask(f, function (q) { last = shape ? patch(st, l.id, function (k) { const n = Object.assign({}, k, { shape: Object.assign({}, k.shape, { fill: q, fillOn: true }) }); return redraw(n, st) || n; }) : patch(st, l.id, { fill: q }); live(last); }, function (ok) { live(null); if (ok && last) { commit("Layer Content", last); } });
}
// a smart object with contents of its own, unlike a duplicate, which shares them
export function smartViaCopy() {
    const st = now(), l = lead(st), src = st.file && st.file.links && st.file.links[l.smart.id];
    if (!src) { O.stop("The contents of this smart object are missing."); }
    const id = guid(), c = copyLayer(l, T("%1 copy", l.name)), links = Object.assign({}, st.file.links);
    links[id] = Object.assign({}, src, { id: id, raw: null });
    c.smart = Object.assign({}, l.smart, { id: id });
    commit("New Smart Object via Copy", put(insert(st, [c], l.id), { active: [c.id], file: Object.assign({}, st.file, { links: links }) }));
}
