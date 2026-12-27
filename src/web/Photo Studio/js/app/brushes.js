/*
    Photo Studio - the brushes of the painting tools: their settings, the
    presets, small pictures of them and the picker in the options bar
*/

import { app, T, on, emit, setOpt, keepPrefs, opt } from "./state.js";
import { el, clear, slider, numField, icon, showMenu, showPop, iconBtn, form, toast, closePop } from "./ui.js";
import { brush, fromPreset, PRESETS, builtinTips, dab, Stroke } from "../core/brush.js";
import { Raster } from "../core/raster.js";
import { cmd, run } from "./commands.js";

/*
    Every painting tool has its own settings, kept in prefs.opts[tool] as
    { b: brush, op, flow, mode, ... }. The picture of a sampled tip is not
    kept there, only its name.
*/
export function brushOpt(id, def) {
    const o = opt(id, Object.assign({ b: null, op: 100, flow: 100, mode: "norm", air: false, preset: 0 }, def, { b0: undefined }));
    if (!o.b || typeof o.b !== "object") { o.b = brush(def && def.b0 || { size: 13, hard: 0 }); } else if (!o.b.shape || !o.b.spread || !o.b.color || !o.b.flowing) { o.b = brush(o.b); }
    if (o.b.tipName && !o.b.tip) { o.b.tip = builtinTips()[o.b.tipName] || app.tips[o.b.tipName] || null; }
    return o;
}
export function setBrush(o, v) { o.b = Object.assign({}, o.b, v); emit("opt"); keepPrefs(); }
export function toolBrush() { const t = app.tool; return t && t.opts ? t.opts() : null; }

export function presets() { return app.prefs.brushes || (app.prefs.brushes = PRESETS.map(function (p) { return { name: p.name, b: p.b }; })); }
export function usePreset(i) { const o = toolBrush(), p = presets()[i]; if (!o || !p) { return; } o.b = fromPreset(p, app.tips); o.preset = i; emit("opt"); keepPrefs(); }
export function savePreset(done) {
    const o = toolBrush();
    if (!o) { return; }
    form(T("Brush Name"), [{ key: "name", label: T("Name:"), type: "text", value: o.b.tipName ? T("Sampled Brush %1", presets().length + 1) : (o.b.hard > 50 ? T("Hard Round") : T("Soft Round")) + " " + Math.round(o.b.size) }], function (v) { const b = JSON.parse(JSON.stringify(Object.assign({}, o.b, { tip: undefined }))); presets().push({ name: v.name || T("Brush"), b: b }); o.preset = presets().length - 1; emit("presets", { kind: "brushes" }); keepPrefs(); if (done) { done(); } });
}
export function presetMenu() { return [{ label: T("New Brush Preset..."), run: function () { savePreset(); }, off: function () { return !toolBrush(); } }, { label: T("Rename Brush..."), off: function () { const o = toolBrush(); return !o || !presets()[o.preset]; }, run: function () { const p = presets()[toolBrush().preset]; form(T("Rename Brush"), [{ key: "name", label: T("Name:"), type: "text", value: T(p.name) }], function (v) { if (v.name) { p.name = v.name; emit("presets", { kind: "brushes" }); keepPrefs(); } }); } }, { label: T("Delete Brush"), off: function () { const o = toolBrush(); return !o || !presets()[o.preset]; }, run: function () { presets().splice(toolBrush().preset, 1); emit("presets", { kind: "brushes" }); keepPrefs(); } }, { sep: 1 }, { label: T("Load Brushes..."), run: function () { run("loadBrushes"); } }, { label: T("Reset Brushes"), run: function () { app.prefs.brushes = null; emit("presets", { kind: "brushes" }); keepPrefs(); } }]; }

/* ---------- pictures ---------- */

// the tip in a square of n pixels, light on dark or dark on light
export function tipPicture(b, n, light) {
    const c = el("canvas", { width: n, height: n }), g = c.getContext("2d"), r = Raster.make(1, 65535, 0), s = Math.min(b.size, n * 0.86), im = g.createImageData(n, n);
    dab(r, n / 2, n / 2, { size: Math.max(1.5, s), hard: b.hard, round: b.round / 100, angle: -b.angle * Math.PI / 180, tip: b.tip, flipX: b.flipX, flipY: b.flipY });
    const d = r.readRect(0, 0, n, n), v = light ? 235 : 20;
    for (let i = 0; i < d.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = v; im.data[i * 4 + 3] = d[i] >> 8; }
    g.putImageData(im, 0, 0);
    return c;
}
// a sample stroke
export function strokePicture(b, w, h, light, c) {
    c = c || el("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d"), k = Math.min(1, h * 0.55 / b.size), q = Object.assign({}, b, { size: Math.max(1, b.size * k), color: Object.assign({}, b.color, { on: false }) }), s = new Stroke(q, { flow: 1 }), pad = Math.min(w * 0.12, h * 0.4), im = g.createImageData(w, h);
    for (let i = 0; i <= 40; i++) { const t = i / 40; s.add(pad + (w - pad * 2) * t, h / 2 - Math.sin(t * Math.PI * 2) * h * 0.2, Math.sin(t * Math.PI) * 0.95 + 0.05, 0); }
    s.end();
    const d = s.buf.readRect(0, 0, w, h), v = light ? 235 : 20;
    for (let i = 0; i < d.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = v; im.data[i * 4 + 3] = d[i] >> 8; }
    g.putImageData(im, 0, 0);
    return c;
}
// the grid of presets; picked(i) runs after a click
export function presetGrid(host, picked, strokes) {
    clear(host);
    host.classList.toggle("strokes", !!strokes);
    const o = toolBrush();
    presets().forEach(function (p, i) {
        const b = p._b || Object.defineProperty(p, "_b", { value: fromPreset(p, app.tips), enumerable: false, configurable: true })._b, e = el("button.brush-cell" + (o && o.preset === i ? ".on" : ""), { type: "button", tabindex: "-1", title: T(p.name) + " (" + Math.round(b.size) + " px)" });
        if (strokes) { e.append(tipPicture(b, 22, true), strokePicture(b, 108, 22, true), el("span", String(Math.round(b.size)))); } else { e.append(tipPicture(b, 28, true), el("span", String(Math.round(b.size)))); }
        e.addEventListener("click", function () { usePreset(i); host.querySelectorAll(".on").forEach(function (q) { q.classList.remove("on"); }); e.classList.add("on"); if (picked) { picked(i); } });
        e.addEventListener("contextmenu", function (ev) { ev.preventDefault(); usePreset(i); showMenu(presetMenu(), ev.clientX, ev.clientY); });
        if (picked) { e.addEventListener("dblclick", closePop); }
        host.appendChild(e);
    });
}

/* ---------- the picker ---------- */

export function sizeRows() {
    const o = toolBrush(), size = numField({ value: o.b.size, min: 1, max: 5000, unit: "px", width: 66, put: function (v) { setBrush(toolBrush(), { size: v }); s1.set(v); } }), hard = numField({ value: o.b.hard, min: 0, max: 100, unit: "%", width: 66, put: function (v) { setBrush(toolBrush(), { hard: v }); s2.set(v); } });
    const s1 = slider({ min: 1, max: 5000, value: o.b.size, curve: 3, put: function (v) { size.set(v); setBrush(toolBrush(), { size: v }); } }), s2 = slider({ min: 0, max: 100, value: o.b.hard, put: function (v) { hard.set(v); setBrush(toolBrush(), { hard: v }); } });
    const box = el("div.size-rows", el("div.form-line", T("Size:"), size), s1, el("div.form-line.hardness", T("Hardness:"), hard), s2);
    box.fresh = function () { const q = toolBrush(); if (!q) { return; } size.set(q.b.size); s1.set(q.b.size); hard.set(q.b.tip ? null : q.b.hard); s2.set(q.b.hard); };
    box.fresh();
    return box;
}
export function pickBrush(anchor) {
    if (!toolBrush()) { return; }
    const rows = sizeRows(), grid = el("div.brush-grid"), box = el("div.brush-pop", el("div.brush-pop-head", rows, iconBtn("menu", T("Panel menu"), function (e) { showMenu(presetMenu(), 0, 0, e.currentTarget); })), grid);
    presetGrid(grid, function () { rows.fresh(); });
    showPop(anchor, box);
}
// at the pointer, for the right mouse button
app.brushesAt = function (x, y) { const spot = el("i", { style: "position:fixed;width:0;height:0;left:" + x + "px;top:" + y + "px" }); document.body.appendChild(spot); pickBrush(spot); setTimeout(function () { spot.remove(); }, 0); };
// the button in the options bar
export function brushButton(b) {
    const c = el("span.tip"), n = el("small"), e = el("button.opt-brush", { type: "button", title: T("Click to open the Brush Preset picker") }, el("span", c, n), icon("down"));
    e.addEventListener("click", function () { pickBrush(e); });
    let last = "";
    b.add(e);
    b.fresh(function () { const o = toolBrush(); if (!o) { return; } const key = [o.b.size, o.b.hard, o.b.round, o.b.angle, o.b.tipName, o.b.flipX, o.b.flipY].join(); if (key === last) { return; } last = key; clear(c).appendChild(tipPicture(o.b, 16, true)); n.textContent = String(Math.round(o.b.size)); });
    b.add(iconBtn("brushes", T("Toggle the Brush panel") + " (F5)", function () { run("panel:brush"); }));
}

/* ---------- keys and numbers ---------- */

const stepOf = function (s) { return s < 10 ? 1 : s < 50 ? 5 : s < 100 ? 10 : s < 200 ? 25 : s < 300 ? 50 : 100; };
export function sizeStep(d) { const o = toolBrush(); if (!o) { return; } const s = Math.round(o.b.size), st = stepOf(d > 0 ? s : s - 1); setBrush(o, { size: Math.max(1, Math.min(5000, d > 0 ? Math.floor(s / st + 1e-6) * st + st : Math.ceil(s / st - 1e-6) * st - st)) }); }
export function hardStep(d) { const o = toolBrush(); if (o) { setBrush(o, { hard: Math.max(0, Math.min(100, Math.round(o.b.hard / 25) * 25 + d * 25)) }); } }
export function initBrushes() {
    const off = function () { return !app.tab || !toolBrush(); };
    cmd("brushUp", "Increase Brush Size", "]", function () { sizeStep(1); }, { off: off, repeat: true, always: true });
    cmd("brushDown", "Decrease Brush Size", "[", function () { sizeStep(-1); }, { off: off, repeat: true, always: true });
    cmd("brushHard", "Increase Brush Hardness", "Shift+]", function () { hardStep(1); }, { off: off, always: true });
    cmd("brushSoft", "Decrease Brush Hardness", "Shift+[", function () { hardStep(-1); }, { off: off, always: true });
    cmd("brushPrev", "Previous Brush", ",", function () { const o = toolBrush(), n = presets().length; usePreset(((o.preset || 0) - 1 + n) % n); }, { off: off, always: true });
    cmd("brushNext", "Next Brush", ".", function () { const o = toolBrush(); usePreset(((o.preset || 0) + 1) % presets().length); }, { off: off, always: true });
}
on("digit", function (e) { const t = app.tool, o = toolBrush(); if (!o || (t.modal && t.modal())) { return; } if (e.shift !== !!(o.air && t.id !== "pencil") && t.hasFlow) { setOpt(o, "flow", e.v || 1); } else if (t.strength) { setOpt(o, t.strength, e.v || 1); } else { setOpt(o, "op", e.v || 1); } });
export { toast };
