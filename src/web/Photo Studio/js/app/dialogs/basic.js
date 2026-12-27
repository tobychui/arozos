/*
    Photo Studio - dialogs of the Image, Edit, Layer and Select menus that
    only ask for a few values
*/

import { app, T, now, commit, live, keepPrefs, pref, emit } from "../state.js";
import { el, form, dialog, numField, select, check, toast, perUnit, UNITS, fmt, toggles, icon, well, radio, slider, message } from "../ui.js";
import { MODES } from "../../core/blend.js";
import { put, find, lead, chosen, freeName, patch, maskBox } from "../../core/model.js";
import * as O from "../ops.js";
import * as D from "../docops.js";
import { signed } from "../../core/blur.js";
import { stage } from "../stage.js";
import { colorRange, refine, combine, invert, clean } from "../../core/select.js";
import { Raster, meet, grow } from "../../core/raster.js";
import { addTab } from "../state.js";
import { baseOf } from "../images.js";

export const modeList = function (pass) { return (pass ? [["pass", T("Pass Through")], null] : []).concat(MODES.map(function (m) { return m && [m[0], T(m[1])]; })); };
const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
const OKC = function (run) { return [{ label: T("OK"), main: true, run: run }, { label: T("Cancel"), cancel: true }]; };
export const HOW = [["", "Bicubic Automatic"], ["nearest", "Nearest Neighbor (preserve hard edges)"], ["bilinear", "Bilinear"], ["bicubic", "Bicubic (best for smooth gradients)"], ["smoother", "Bicubic Smoother (best for enlargement)"], ["sharper", "Bicubic Sharper (best for reduction)"]];

/* ---------- image ---------- */

export function imageSizeDialog() {
    const st = now(), o = { w: st.w, h: st.h, dpi: st.dpi, how: app.prefs.resample || "", keep: true, re: true, fx: true };
    let u1 = "px", u2 = app.prefs.units === "px" ? "cm" : app.prefs.units;
    const len = function (px, u) { return u === "%" ? null : px / perUnit(u, o.dpi); }, bytes = function (w, h) { const n = w * h * (st.mode === "gray" ? 1 : 3) * (st.max > 255 ? 2 : 1); return n > 1048576 ? fmt(n / 1048576, 2) + "M" : fmt(n / 1024, 1) + "K"; };
    const head = el("legend"), f = function (put, dig) { return numField({ value: 1, min: 0.01, max: 300000, digits: dig, width: 72, put: put }); };
    const setW = function (px, k) { o.w = Math.max(1, Math.min(30000, px)); if (o.keep) { o.h = Math.max(1, Math.min(30000, o.w * st.h / st.w)); } fresh(k); }, setH = function (px, k) { o.h = Math.max(1, Math.min(30000, px)); if (o.keep) { o.w = Math.max(1, Math.min(30000, o.h * st.w / st.h)); } fresh(k); };
    const pw = f(function (v) { setW(u1 === "%" ? st.w * v / 100 : v); }, 2), ph = f(function (v) { setH(u1 === "%" ? st.h * v / 100 : v); }, 2);
    // without resampling the size on paper and the resolution change together
    const dw = f(function (v) { const px = u2 === "%" ? st.w * v / 100 : v * perUnit(u2, o.dpi); if (o.re) { setW(px); } else { o.dpi = o.dpi * st.w / px; fresh(); } }, 2), dh = f(function (v) { const px = u2 === "%" ? st.h * v / 100 : v * perUnit(u2, o.dpi); if (o.re) { setH(px); } else { o.dpi = o.dpi * st.h / px; fresh(); } }, 2);
    const res = numField({ value: o.dpi, min: 1, max: 9999, digits: 3, width: 72, put: function (v) { if (o.re) { const k = v / o.dpi; o.w = Math.min(30000, o.w * k); o.h = Math.min(30000, o.h * k); } o.dpi = v; fresh(); } });
    const unitPx = [0, 1].map(function () { return select([["px", T("Pixels")], ["%", T("Percent")]], "px", function (v) { u1 = v; unitPx.forEach(function (s) { s.set(v); }); fresh(); }); }), docU = [["%", T("Percent")]].concat(Object.keys(UNITS).filter(function (u) { return u !== "px"; }).map(function (u) { return [u, T(UNITS[u])]; })), unitDoc = [0, 1].map(function () { return select(docU, u2, function (v) { u2 = v; unitDoc.forEach(function (s) { s.set(v); }); fresh(); }); });
    const fresh = function () {
        pw.set(u1 === "%" ? o.w / st.w * 100 : Math.round(o.w)); ph.set(u1 === "%" ? o.h / st.h * 100 : Math.round(o.h));
        dw.set(u2 === "%" ? o.w / st.w * 100 : len(o.w, u2)); dh.set(u2 === "%" ? o.h / st.h * 100 : len(o.h, u2)); res.set(o.dpi);
        const w = Math.round(o.w), h = Math.round(o.h);
        head.textContent = T("Pixel Dimensions:") + " " + bytes(w, h) + (w !== st.w || h !== st.h ? " (" + T("was %1", bytes(st.w, st.h)) + ")" : "");
        [pw, ph].concat(unitPx).forEach(function (n) { n.disabled = !o.re; }); how.disabled = !o.re; cFx.box.disabled = cKeep.box.disabled = !o.re;
    };
    const how = select(HOW.map(function (q) { return [q[0], T(q[1])]; }), o.how, function (v) { o.how = v; app.prefs.resample = v; keepPrefs(); }), cFx = check(T("Scale Styles"), true, function (v) { o.fx = v; }), cKeep = check(T("Constrain Proportions"), true, function (v) { o.keep = v; if (v) { o.h = o.w * st.h / st.w; fresh(); } });
    const cRe = check(T("Resample Image:"), true, function (v) { o.re = v; if (!v) { o.w = st.w; o.h = st.h; o.keep = true; cKeep.set(true); } fresh(); });
    dialog({ title: T("Image Size"), side: true, body: el("div.form", el("fieldset", head, el("div.form", row(T("Width:"), pw, unitPx[0]), row(T("Height:"), ph, unitPx[1]))), el("fieldset", el("legend", T("Document Size:")), el("div.form", row(T("Width:"), dw, unitDoc[0]), row(T("Height:"), dh, unitDoc[1]), row(T("Resolution:"), res, el("span", T("Pixels/Inch"))))), cFx, cKeep, cRe, how), buttons: OKC(function () { const w = Math.max(1, Math.round(o.w)), h = Math.max(1, Math.round(o.h)); if (w * h > 4e8) { toast(T("The picture is too large"), true); return false; } if (w !== st.w || h !== st.h || o.dpi !== st.dpi) { setTimeout(function () { app.slow(T("Image Size"), function () { D.imageSize(w, h, o.dpi, { how: o.how, styles: o.fx }); }); }, 0); } return true; }) });
    fresh();
}
export function anchorGrid(v, put) {
    const g = el("div.anchor"), draw = function () { Array.from(g.children).forEach(function (b, i) { const dx = i % 3 - v[0] * 2, dy = (i / 3 | 0) - v[1] * 2; b.textContent = !dx && !dy ? "\u25CF" : Math.abs(dx) < 2 && Math.abs(dy) < 2 ? { "-1,-1": "\u2196", "0,-1": "\u2191", "1,-1": "\u2197", "-1,0": "\u2190", "1,0": "\u2192", "-1,1": "\u2199", "0,1": "\u2193", "1,1": "\u2198" }[dx + "," + dy] : ""; b.classList.toggle("on", !dx && !dy); }); };
    for (let i = 0; i < 9; i++) { g.appendChild(el("button", { type: "button", onclick: function () { v = [i % 3 / 2, (i / 3 | 0) / 2]; put(v); draw(); } })); }
    draw();
    return g;
}
export function canvasSizeDialog() {
    const st = now(), o = { w: st.w, h: st.h, rel: false, a: [0.5, 0.5], ext: "bg", c: [255, 255, 255] };
    let u = app.prefs.units;
    const wf = el("span"), hf = el("span"), cur = [st.w, st.h].map(function (v) { return fmt(v / perUnit(u), u === "px" ? 0 : 2) + " " + T(UNITS[u]); });
    const fields = function () {
        const mk = function (k, n) { return numField({ value: u === "%" ? (o.rel ? (o[k] - n) / n * 100 : o[k] / n * 100) : (o.rel ? o[k] - n : o[k]) / perUnit(u), min: o.rel ? -1e5 : 0.01, max: 1e5, digits: u === "px" ? 0 : 2, width: 72, put: function (v) { const px = u === "%" ? n * v / 100 : v * perUnit(u); o[k] = Math.max(1, Math.min(30000, Math.round(px + (o.rel ? n : 0)))); } }); };
        wf.replaceChildren(mk("w", st.w)); hf.replaceChildren(mk("h", st.h));
    };
    const us = [0, 1].map(function () { return select([["%", T("Percent")]].concat(Object.keys(UNITS).map(function (q) { return [q, T(UNITS[q])]; })), u, function (v) { u = v; us.forEach(function (s) { s.set(v); }); fields(); }); }), w = well(o.c, function (c) { o.ext = "c"; ext.set("c"); o.c = c; }, T("Canvas extension color")), solid = st.layers[0].bg;
    const ext = select([["fg", T("Foreground")], ["bg", T("Background")], ["white", T("White")], ["black", T("Black")], ["gray", T("Gray")], ["c", T("Other...")]], o.ext, function (v) { o.ext = v; w.set(col()); }), col = function () { return { fg: app.fg, bg: app.bg, white: [255, 255, 255], black: [0, 0, 0], gray: [128, 128, 128], c: o.c }[o.ext]; };
    w.set(col()); ext.disabled = w.disabled = !solid;
    fields();
    dialog({ title: T("Canvas Size"), side: true, body: el("div.form", el("fieldset", el("legend", T("Current Size:")), el("div.form", row(T("Width:"), cur[0]), row(T("Height:"), cur[1]))), el("fieldset", el("legend", T("New Size:")), el("div.form", row(T("Width:"), wf, us[0]), row(T("Height:"), hf, us[1]), el("div.form-row.solo", check(T("Relative"), false, function (v) { o.rel = v; fields(); })), row(T("Anchor:"), anchorGrid(o.a, function (a) { o.a = a; })))), row(T("Canvas extension color:"), ext, w)), buttons: OKC(function () { if (o.w * o.h > 4e8) { toast(T("The picture is too large"), true); return false; } const go = function () { if (o.w !== st.w || o.h !== st.h) { D.canvasSize(o.w, o.h, o.a[0], o.a[1], col()); } }; if (o.w < st.w || o.h < st.h) { setTimeout(function () { O.stopless(T("The new canvas size is smaller than the current canvas size; some clipping will occur."), T("Proceed"), go); }, 0); } else { go(); } return true; }) });
}
export function rotateDialog() { form(T("Rotate Canvas"), [{ key: "a", label: T("Angle:"), value: Math.abs(app.rulerAngle || 0), min: -359.99, max: 359.99, digits: 2, unit: "\u00B0" }, { key: "d", label: T("Direction:"), type: "pick", value: (app.rulerAngle || 0) < 0 ? -1 : 1, options: [[1, "\u00B0" + T("CW")], [-1, "\u00B0" + T("CCW")]] }], function (v) { app.rulerAngle = 0; if (v.a) { app.slow(T("Rotate Canvas"), function () { D.rotateCanvas(v.a * v.d); }); } }); }
export function trimDialog() {
    const st = now(), clear = !st.layers[0].bg, o = { by: clear ? "alpha" : "top", t: true, l: true, b: true, r: true }, k = function (l, q) { return check(T(l), true, function (v) { o[q] = v; }); };
    dialog({ title: T("Trim"), side: true, body: el("div.form", el("fieldset", el("legend", T("Based On")), radio("trim", [["alpha", T("Transparent Pixels")], ["top", T("Top Left Pixel Color")], ["bottom", T("Bottom Right Pixel Color")]], o.by, function (v) { o.by = v; })), el("fieldset", el("legend", T("Trim Away")), el("div.form.two", k("Top", "t"), k("Left", "l"), k("Bottom", "b"), k("Right", "r")))), buttons: OKC(function () { D.trim(o); }) });
}

/* ---------- edit ---------- */

export function patternPick(value, put) { const l = app.patterns, i = Math.max(0, l.findIndex(function (p) { return value && p.id === value.id; })); return select(l.length ? l.map(function (p, k) { return [k, T(p.name)]; }) : [[-1, T("None")]], l.length ? i : -1, function (v) { put(l[v]); }); }
export function fillDialog(to) {
    const st = now(), o = Object.assign({ what: "fg", mode: "norm", op: 100, keep: false, color: app.fg }, app.prefs.fillOpt);
    if (st.sel && st.layers[0] && lead(st) && lead(st).bg && o.what !== "color") { o.what = "aware"; }
    let pat = app.patterns[0];
    const pr = row(T("Custom Pattern:"), patternPick(pat, function (p) { pat = p; })), show = function () { pr.style.display = o.what === "pattern" ? "" : "none"; const a = o.what === "aware"; mode.disabled = a; };
    const mode = select(modeList(), o.mode, function (v) { o.mode = v; });
    const use = select([["fg", T("Foreground Color")], ["bg", T("Background Color")], ["color", T("Color...")], null, ["aware", T("Content-Aware")], ["pattern", T("Pattern")], ["history", T("History")], null, ["black", T("Black")], ["gray", T("50% Gray")], ["white", T("White")]], o.what, function (v) { o.what = v; show(); if (v === "color") { import("./color.js").then(function (m) { m.colorPicker(T("Choose a color:"), o.color, function (c) { o.color = c; }); }); } });
    dialog({ title: T(to && to.title || "Fill"), side: true, body: el("div.form", el("fieldset", el("legend", T("Contents")), el("div.form", row(T("Use:"), use), pr)), el("fieldset", el("legend", T("Blending")), el("div.form", row(T("Mode:"), mode), row(T("Opacity:"), numField({ value: o.op, min: 1, max: 100, unit: "%", put: function (v) { o.op = v; } })), check(T("Preserve Transparency"), o.keep, function (v) { o.keep = v; })))), buttons: OKC(function () { app.prefs.fillOpt = { what: o.what === "aware" ? "fg" : o.what, mode: o.mode, op: o.op, keep: o.keep, color: o.color }; keepPrefs(); O.fillArea({ sel: to && to.sel, what: o.what, color: o.color, pat: pat, op: o.op / 100, mode: o.mode, keep: o.keep }).catch(app.fail); }) });
    show();
}
export function strokeDialog() {
    const o = Object.assign({ w: 1, color: app.fg, pos: "mid", mode: "norm", op: 100, keep: false }, app.prefs.strokeOpt);
    o.color = app.fg;
    dialog({ title: T("Stroke"), side: true, body: el("div.form", el("fieldset", el("legend", T("Stroke")), el("div.form", row(T("Width:"), numField({ value: o.w, min: 1, max: 250, unit: "px", put: function (v) { o.w = v; } })), row(T("Color:"), well(o.color, function (c) { o.color = c; })))), el("fieldset", el("legend", T("Location")), radio("strokepos", [["in", T("Inside")], ["mid", T("Center")], ["out", T("Outside")]], o.pos, function (v) { o.pos = v; })), el("fieldset", el("legend", T("Blending")), el("div.form", row(T("Mode:"), select(modeList(), o.mode, function (v) { o.mode = v; })), row(T("Opacity:"), numField({ value: o.op, min: 1, max: 100, unit: "%", put: function (v) { o.op = v; } })), check(T("Preserve Transparency"), o.keep, function (v) { o.keep = v; })))), buttons: OKC(function () { app.prefs.strokeOpt = { w: o.w, pos: o.pos, mode: o.mode, op: o.op, keep: o.keep }; keepPrefs(); O.strokeArea({ w: o.w, color: o.color, pos: o.pos, op: o.op / 100, mode: o.mode, keep: o.keep }, signed); }) });
}

/* ---------- layers ---------- */

export const TAGS = [[0, "None"], [1, "Red"], [2, "Orange"], [3, "Yellow"], [4, "Green"], [5, "Blue"], [6, "Violet"], [7, "Gray"]];
export function newLayerDialog(kind) {
    const st = now(), l = lead(st), g = kind === "group";
    form(g ? T("New Group") : T("New Layer"), [{ key: "name", label: T("Name:"), type: "text", value: freeName(st, g ? T("Group") : T("Layer")) }, { key: "clip", label: T("Use Previous Layer to Create Clipping Mask"), type: "check", value: false }, { key: "tag", label: T("Color:"), type: "pick", value: 0, options: TAGS.map(function (t) { return [t[0], T(t[1])]; }) }, { key: "mode", label: T("Mode:"), type: "pick", value: g ? "pass" : "norm", options: modeList(g) }, { key: "op", label: T("Opacity:"), type: "slide", value: 100, min: 0, max: 100, unit: "%" }], function (v) {
        const o = { name: v.name || freeName(st, T("Layer")), clip: v.clip && !!l && !l.bg, tag: v.tag || 0, mode: v.mode, op: v.op / 100 };
        if (kind === "bg") { O.backgroundLayer({ name: v.name, tag: o.tag, mode: v.mode, op: o.op }); } else if (g) { delete o.clip; O.newGroup(o); } else if (kind === "fromsel") { O.groupLayers(o); } else { O.newLayer(o); }
    });
}
export function groupPropsDialog() { const st = now(), l = lead(st); if (!l) { return; } form(T("Layer Properties"), [{ key: "name", label: T("Name:"), type: "text", value: l.name }, { key: "tag", label: T("Color:"), type: "pick", value: l.tag || 0, options: TAGS.map(function (t) { return [t[0], T(t[1])]; }) }], function (v) { commit("Layer Properties", patch(now(), l.id, { name: v.name || l.name, tag: v.tag || 0 })); }); }
export function duplicateDialog() {
    const st = now(), l = chosen(st);
    if (!l.length) { return; }
    const tabs = app.tabs.map(function (t) { return [t.id, t.file.name]; }).concat([[0, T("New")]]);
    form(l.length > 1 ? T("Duplicate Layers") : l[0].kind === "group" ? T("Duplicate Group") : T("Duplicate Layer"), [l.length === 1 ? { key: "name", label: T("As:"), type: "text", value: T("%1 copy", l[0].name) } : null, { key: "to", label: T("Document:"), type: "pick", value: app.tab.id, options: tabs }], function (v) {
        if (v.to === app.tab.id) { O.duplicate(l.length === 1 ? [v.name] : null); return; }
        O.copyTo(l, v.to ? app.tabs.find(function (t) { return t.id === v.to; }) : null, l.length === 1 ? v.name : null);
    });
}
export function guideDialog() { const u = app.prefs.units; form(T("New Guide"), [{ key: "v", label: T("Orientation"), type: "pick", value: false, options: [[false, T("Horizontal")], [true, T("Vertical")]] }, { key: "at", label: T("Position:"), value: 0, digits: 2, unit: u }], function (v) { const st = now(); commit("New Guide", put(st, { guides: st.guides.concat([{ v: v.v, at: v.at * perUnit(u) }]) })); }); }
export function mattingDialog() { form(T("Defringe"), [{ key: "w", label: T("Width:"), value: 1, min: 1, max: 200, unit: "px" }], function (v) { O.matting("defringe", v.w); }); }

/* ---------- selection ---------- */

export function selNumber(kind) {
    const t = { feather: ["Feather Selection", "Feather Radius:", 5, 0.1, 1000, 1], border: ["Border Selection", "Width:", 5, 1, 200, 0], smooth: ["Smooth Selection", "Sample Radius:", 5, 1, 100, 0], expand: ["Expand Selection", "Expand By:", 5, 1, 500, 0], contract: ["Contract Selection", "Contract By:", 5, 1, 500, 0] }[kind], last = app.prefs.selNum = app.prefs.selNum || {};
    form(T(t[0]), [{ key: "n", label: T(t[1]), value: last[kind] || t[2], min: t[3], max: t[4], digits: t[5], unit: "px" }, kind === "contract" ? { key: "edge", label: T("Apply effect at canvas bounds"), type: "check", value: true } : null], function (v) { last[kind] = v.n; keepPrefs(); if (D.modify(kind, v.n, v.edge) === "faint") { message("Photo Studio", T("No pixels are more than 50% selected. The selection edges will not be visible.")); } });
}
export function loadSelDialog() {
    const st = now(), l = lead(st), src = st.channels.map(function (c) { return ["c" + c.id, c.name]; });
    if (l && l.r && !l.bg) { src.push(["alpha", T("%1 Transparency", l.name)]); }
    if (l && l.mask) { src.push(["mask", T("%1 Mask", l.name)]); }
    if (!src.length) { O.stop("There is no channel, mask or transparency to load."); }
    const ops = [["new", T("New Selection")]].concat(st.sel ? [["add", T("Add to Selection")], ["sub", T("Subtract from Selection")], ["meet", T("Intersect with Selection")]] : []);
    form(T("Load Selection"), [{ key: "from", label: T("Channel:"), type: "pick", value: src[0][0], options: src }, { key: "inv", label: T("Invert"), type: "check", value: false }, { key: "op", label: T("Operation"), type: "pick", value: "new", options: ops }], function (v) { const c = st.channels.find(function (q) { return "c" + q.id === v.from; }); if (c) { D.loadSelection(c.r, 0, 0, v.op, null, v.inv); } else if (v.from === "mask") { D.loadSelection(l.mask.r, l.mask.x, l.mask.y, v.op, null, v.inv); } else { D.loadSelection(l.r, l.x, l.y, v.op, null, v.inv); } });
}
export function saveSelDialog() { const st = now(); form(T("Save Selection"), [{ key: "to", label: T("Channel:"), type: "pick", value: 0, options: [[0, T("New")]].concat(st.channels.map(function (c) { return [c.id, c.name]; })) }, { key: "name", label: T("Name:"), type: "text", value: "" }, { key: "op", label: T("Operation"), type: "pick", value: "new", options: [["new", T("Replace Channel")], ["add", T("Add to Channel")], ["sub", T("Subtract from Channel")], ["meet", T("Intersect with Channel")]] }], function (v) { D.saveSelection(v.to, v.name, v.op); }); }

// Color Range: a small picture shows what is selected; clicks on the canvas take colours
export function colorRangeDialog() {
    const st = now(), c = O.canvasBox(st), k = Math.min(1, 1200 / Math.max(st.w, st.h)), o = { kind: "sampled", colors: [app.fg.slice()], fuzz: app.prefs.fuzz || 40, invert: false }, all8 = O.look8(st, c, true);
    const cv = el("canvas.range"), w = Math.round(st.w * Math.min(1, 280 / st.w, 210 / st.h)) || 1, h = Math.round(st.h * w / st.w) || 1, mini = new Uint8ClampedArray(w * h * 4);
    void k;
    cv.width = w; cv.height = h;
    for (let y = 0, i = 0; y < h; y++) { for (let x = 0; x < w; x++, i += 4) { const p = ((y * st.h / h | 0) * st.w + (x * st.w / w | 0)) * 4; mini[i] = all8[p]; mini[i + 1] = all8[p + 1]; mini[i + 2] = all8[p + 2]; mini[i + 3] = all8[p + 3]; } }
    let show = "sel", mode = "new", prev = "none";
    const mask = function (d, W, H) { return colorRange(d, W, H, { kind: o.kind, colors: o.colors, fuzz: o.fuzz, invert: o.invert }); };
    const fresh = function () {
        const g = cv.getContext("2d"), im = g.createImageData(w, h);
        if (show === "sel") { const m = mask(mini, w, h); for (let i = 0; i < m.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = m[i]; im.data[i * 4 + 3] = 255; } } else { im.data.set(mini); }
        g.putImageData(im, 0, 0);
        fuzz.node.disabled = o.kind !== "sampled";
        if (prev === "none") { live(null); } else { const m = Raster.fromRect(1, 255, 0, 0, st.w, st.h, mask(all8, st.w, st.h)); live(put(st, { sel: null, quick: m, quickOpt: prev === "quick" ? { c: [255, 0, 0], a: 0.5, inv: true } : { c: prev === "white" ? [255, 255, 255] : [0, 0, 0], a: 1, inv: true } })); }
    };
    const take = function (x, y, e) { const q = O.pixelAt(st, x, y, true, 1); if (!q) { return; } const col = q.slice(0, 3), m = e.shiftKey ? "add" : e.altKey ? "sub" : mode; if (m === "add") { o.colors.push(col); } else if (m === "sub") { o.colors = o.colors.filter(function (z) { return Math.hypot(z[0] - col[0], z[1] - col[1], z[2] - col[2]) > o.fuzz * 0.7; }); } else { o.colors = [col]; } o.kind = "sampled"; kind.set("sampled"); fresh(); };
    cv.addEventListener("pointerdown", function (e) { const r = cv.getBoundingClientRect(); take((e.clientX - r.left) / r.width * st.w, (e.clientY - r.top) / r.height * st.h, e); });
    const kind = select([["sampled", T("Sampled Colors")], null, ["r", T("Reds")], ["y", T("Yellows")], ["g", T("Greens")], ["c", T("Cyans")], ["b", T("Blues")], ["m", T("Magentas")], null, ["high", T("Highlights")], ["mid", T("Midtones")], ["shadow", T("Shadows")], null, ["skin", T("Skin Tones")]], o.kind, function (v) { o.kind = v; fresh(); });
    const fz = numField({ value: o.fuzz, min: 0, max: 200, put: function (v) { o.fuzz = v; fs.set(v); fresh(); } }), fs = slider({ min: 0, max: 200, value: o.fuzz, put: function (v) { o.fuzz = v; fz.set(v); fresh(); } }), fuzz = { node: fz };
    const old = app.sampler;
    app.sampler = { id: "range", cursor: "icon:eyedropper,2,21", down: function (p, e) { take(p.x, p.y, e); }, move: function () { }, up: function () { } };
    dialog({ title: T("Color Range"), clear: true, side: true, gone: function () { app.sampler = old; }, cancel: function () { live(null); }, body: el("div.form", row(T("Select:"), kind), el("div.form-row.slide", el("div.form-line", T("Fuzziness:"), fz), fs), el("div.range-box", cv), radio("rangeshow", [["sel", T("Selection")], ["img", T("Image")]], show, function (v) { show = v; fresh(); }), row(T("Selection Preview:"), select([["none", T("None")], ["black", T("Black Matte")], ["white", T("White Matte")], ["quick", T("Quick Mask")]], prev, function (v) { prev = v; fresh(); })), el("div.form-line", toggles([["new", "eyedropper", T("Eyedropper")], ["add", "pickadd", T("Add to Sample")], ["sub", "picksub", T("Subtract from Sample")]], mode, function (v) { mode = v; }), check(T("Invert"), false, function (v) { o.invert = v; fresh(); }))), buttons: OKC(function () { app.prefs.fuzz = o.fuzz; keepPrefs(); live(null); const m = Raster.fromRect(1, 255, 0, 0, st.w, st.h, mask(all8, st.w, st.h)).trim(), s = clean(st.sel ? combine(st.sel, m, "meet") : m); if (!s) { O.stop("No pixels are selected."); } D.select(s, "Color Range"); }) });
    fresh();
}

// Refine Edge, for a selection or a layer mask
export function refineDialog() {
    const st = now(), l = lead(st), onMask = st.target === "mask" && l && l.mask, src = onMask ? Raster.fromRect(1, 255, 0, 0, st.w, st.h, l.mask.r.readRect(-l.mask.x, -l.mask.y, st.w, st.h)) : st.sel;
    if (!src || !src.bounds()) { return; }
    const o = { radius: 0, smart: false, smooth: 0, feather: 0, contrast: 0, shift: 0 }, V = [["ants", "Marching Ants"], ["veil", "Overlay"], ["black", "On Black"], ["white", "On White"], ["bw", "Black & White"], ["layers", "On Layers"]], keepOut = { v: onMask ? "mask" : "sel" };
    let view = app.prefs.refineView || "white", made = src, timer = 0, dec = false;
    const px = function (r) { return O.look8(st, r); };
    const make = function () { made = refine(src, st.w, st.h, { radius: o.radius, smooth: o.smooth, feather: o.feather, contrast: o.contrast, shift: o.shift }, px) || new Raster(1, 255, 0); };
    const show = function () {
        if (view === "ants") { live(put(st, { sel: onMask ? st.sel : made })); return; }
        const base = put(st, { sel: null });
        if (view === "bw") { live(put(base, { quick: made, quickOpt: { c: [0, 0, 0], a: 1, inv: true, bw: true } })); return; }
        if (view === "layers") { live(put(patch(base, l.id, function (q) { return { mask: { x: 0, y: 0, r: made, on: true, link: true, den: 1, fea: 0 }, bg: undefined, x: q.x }; }), {})); return; }
        live(put(base, { quick: made, quickOpt: { c: view === "veil" ? [255, 0, 0] : view === "black" ? [0, 0, 0] : [255, 255, 255], a: view === "veil" ? 0.5 : 1, inv: true } }));
    };
    const fresh = function () { clearTimeout(timer); timer = setTimeout(function () { make(); show(); }, 60); };
    const sl = function (k, label, lo, hi, unit, dig, curve) { const n = numField({ value: o[k], min: lo, max: hi, unit: unit, digits: dig, put: function (v) { o[k] = v; s.set(v); fresh(); } }), s = slider({ min: lo, max: hi, value: o[k], curve: curve, digits: dig, put: function (v) { o[k] = v; n.set(v); fresh(); } }); return el("div.form-row.slide", el("div.form-line", T(label), n), s); };
    const out = select([["sel", T("Selection")], ["mask", T("Layer Mask")], ["new", T("New Layer")], ["newmask", T("New Layer with Layer Mask")], ["doc", T("New Document")], ["docmask", T("New Document with Layer Mask")]], keepOut.v, function (v) { keepOut.v = v; });
    dialog({ title: onMask ? T("Refine Mask") : T("Refine Edge"), clear: true, cancel: function () { clearTimeout(timer); live(null); }, body: el("div.form", el("fieldset", el("legend", T("View Mode")), el("div.form", row(T("View:"), select(V.map(function (q) { return [q[0], T(q[1])]; }), view, function (v) { view = v; app.prefs.refineView = v; keepPrefs(); show(); })))), el("fieldset", el("legend", T("Edge Detection")), sl("radius", "Radius:", 0, 250, "px", 1, 2)), el("fieldset", el("legend", T("Adjust Edge")), el("div.form", sl("smooth", "Smooth:", 0, 100, "", 0), sl("feather", "Feather:", 0, 250, "px", 1, 2), sl("contrast", "Contrast:", 0, 100, "%", 0), sl("shift", "Shift Edge:", -100, 100, "%", 0))), el("fieldset", el("legend", T("Output")), el("div.form", check(T("Decontaminate Colors"), false, function (v) { dec = v; if (v && keepOut.v === "sel") { keepOut.v = "newmask"; out.set("newmask"); } }), row(T("Output To:"), out)))), buttons: OKC(function () { clearTimeout(timer); make(); live(null); O.refined(st, made, keepOut.v, dec, onMask); }) });
    make(); show();
}

/* ---------- view ---------- */

export function preferencesDialog(page) {
    const p = app.prefs, own = JSON.parse(JSON.stringify(p));
    const F = {
        General: function () { return el("div.form", check(T("Zoom with Scroll Wheel"), own.wheelZoom, function (v) { own.wheelZoom = v; }), check(T("Dynamic Color Sliders"), own.dynSliders, function (v) { own.dynSliders = v; }), row(T("Image Interpolation:"), select(HOW.map(function (q) { return [q[0], T(q[1])]; }), own.resample || "", function (v) { own.resample = v; }))); },
        "File Handling": function () { return el("div.form", check(T("Automatically Save Recovery Information"), own.autosave, function (v) { own.autosave = v; }), row(T("Every"), numField({ value: own.autosaveMinutes, min: 1, max: 60, unit: T("min"), put: function (v) { own.autosaveMinutes = v; } })), el("div", el("button.btn", { type: "button", onclick: function () { own.recent = []; toast(T("The list of recent files will be cleared.")); } }, T("Clear Recent Files")))); },
        Performance: function () { return el("div.form", row(T("History States:"), numField({ value: own.states, min: 1, max: 1000, put: function (v) { own.states = v; } })), el("p.note", T("Every state only keeps the parts of the picture that changed. Old states are dropped earlier when they need too much memory."))); },
        Cursors: function () { return el("div.form", el("fieldset", el("legend", T("Painting Cursors")), radio("curs", [["normal", T("Brush Tip")], ["cross", T("Brush Tip with Crosshair")], ["precise", T("Precise")]], own.brushCursor, function (v) { own.brushCursor = v; }))); },
        "Transparency & Canvas": function () { return el("div.form", row(T("Grid Size:"), select([[4, T("Small")], [8, T("Medium")], [16, T("Large")]], own.checker, function (v) { own.checker = v; })), row(T("Grid Colors:"), well(own.checkerA, function (c) { own.checkerA = c; }), well(own.checkerB, function (c) { own.checkerB = c; })), row(T("Around the canvas:"), well(own.canvasColor, function (c) { own.canvasColor = c; }))); },
        "Units & Rulers": function () { return el("div.form", row(T("Rulers:"), select(Object.keys(UNITS).map(function (u) { return [u, T(UNITS[u])]; }), own.units, function (v) { own.units = v; }))); },
        "Guides & Grid": function () { return el("div.form", row(T("Guides:"), well(own.guideColor, function (c) { own.guideColor = c; })), row(T("Grid:"), well(own.gridColor, function (c) { own.gridColor = c; })), row(T("Gridline Every:"), numField({ value: own.gridEvery, min: 1, max: 5000, unit: "px", put: function (v) { own.gridEvery = v; } })), row(T("Subdivisions:"), numField({ value: own.gridParts, min: 1, max: 100, put: function (v) { own.gridParts = v; } }))); }
    }, names = Object.keys(F), body = el("div.pref-body"), list = el("div.pref-list");
    const show = function (n) { body.replaceChildren(F[n]()); Array.from(list.children).forEach(function (b, i) { b.classList.toggle("on", names[i] === n); }); };
    names.forEach(function (n) { list.appendChild(el("button", { type: "button", onclick: function () { show(n); } }, T(n))); });
    dialog({ title: T("Preferences"), side: true, cls: "prefs", body: el("div.pref", list, body), buttons: OKC(function () { ["wheelZoom", "dynSliders", "resample", "autosave", "autosaveMinutes", "recent", "states", "brushCursor", "checker", "checkerA", "checkerB", "canvasColor", "units", "guideColor", "gridColor", "gridEvery", "gridParts"].forEach(function (k) { p[k] = own[k]; }); emit("prefs"); emit("file"); keepPrefs(); }) });
    show(F[page] ? page : names[0]);
}
export function quickMaskDialog() { const st = now(), q = Object.assign({ c: [255, 0, 0], a: 0.5, inv: true }, app.prefs.quickOpt); form(T("Quick Mask Options"), [{ key: "inv", label: T("Color Indicates:"), type: "pick", value: q.inv, options: [[true, T("Masked Areas")], [false, T("Selected Areas")]] }, { key: "c", label: T("Color:"), type: "color", value: q.c }, { key: "a", label: T("Opacity:"), type: "slide", value: Math.round(q.a * 100), min: 0, max: 100, unit: "%" }], function (v) { app.prefs.quickOpt = { c: v.c, a: v.a / 100, inv: v.inv }; keepPrefs(); if (st && st.quick) { commit("Quick Mask Options", put(now(), { quickOpt: app.prefs.quickOpt })); } }); }
export { find, stage, icon, invert, grow, meet, maskBox, addTab, baseOf, pref };
