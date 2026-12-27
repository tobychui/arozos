/*
    Photo Studio - Image > Adjustments: the settings in a dialog, changes to
    the pixels of the chosen layer, and the automatic corrections

    While a dialog is open the layer carries its settings (layer.pre) and the
    graphics card shows the result. OK works the pixels out.
*/

import { app, T, now, commit, live } from "../state.js";
import { el, dialog, check } from "../ui.js";
import { ADJUST, applyTo, histogram, autoLevels, equalize, neutral } from "../../core/adjust.js";
import { patch } from "../../core/model.js";
import { editor, savePreset, hasPresets } from "../adjustui.js";
import * as O from "../ops.js";

const last = {};
// the target's pixels in the part that changes, 8 bit, thinned out for a histogram
function looked(st, t) { const r = O.region(st, t); if (!r) { return null; } const d = t.r.toMax(255), n = Math.max(1, Math.floor(Math.sqrt(r.w * r.h / 400000))), out = new Uint8ClampedArray(Math.ceil(r.w / n) * Math.ceil(r.h / n) * 4); let p = 0; const W = Math.ceil(r.w / n); for (let y = 0; y < r.h; y += n) { const row = d.readRect(r.x, r.y + y, r.w, 1), sel = st.sel && t.kind !== "quick" ? st.sel.readRect(r.x + t.x, r.y + y + t.y, r.w, 1) : null; for (let i = 0; i < W; i++, p += 4) { const x = i * n; if (t.ch === 1) { out[p] = out[p + 1] = out[p + 2] = row[x]; out[p + 3] = 255; } else { out[p] = row[x * 4]; out[p + 1] = row[x * 4 + 1]; out[p + 2] = row[x * 4 + 2]; out[p + 3] = row[x * 4 + 3]; } if (sel && sel[x] < 128) { out[p + 3] = 0; } } } return out; }
// a correction worked into the target
function worked(st, t, type, p) {
    const r = O.region(st, t);
    if (!r) { O.stop("There are no pixels here to change."); }
    // everything of a layer without a selection goes tile by tile
    if (t.ch === 4 && !st.sel) { return t.set(t.r.map(function (d) { return applyTo(d.slice(), t.max, type, p, t.chan); })); }
    const d = O.readRGBA(t, r);
    applyTo(d, t.max, type, p, t.chan);
    return t.set(O.mixIn(st, t, r, d));
}
export function bake(type, p, label) {
    return app.slow(label, function () { const st = now(), t = O.target(st, { again: function () { bake(type, p, label); } }), s = worked(st, t, type, p); app.tab.fade = { st: st, label: label }; commit(label, s); });
}
export function adjustDialog(o) {
    const type = o.t, st = now(), t = O.target(st, { again: function () { adjustDialog(o); } }), name = ADJUST[type].name, h = looked(st, t), old = app.sampler;
    if (!h) { O.stop("There are no pixels here to change."); }
    const hist = histogram(h, 255, 1);
    let p = o.last && last[type] ? JSON.parse(JSON.stringify(last[type])) : ADJUST[type].def(), show = true;
    if (o.last && last[type] && last[type].data) { p.data = last[type].data; }
    const preview = function () { if (!show) { live(null); return; } if (t.ch === 1) { live(worked(st, t, type, p)); } else { live(patch(st, t.l.id, { pre: { t: type, p: p, sel: st.sel } })); } };
    const ed = editor(type, {
        put: function (q) { p = q; preview(); }, histo: function () { return hist; },
        grab: function (tool) { app.sampler = tool ? Object.assign({ up: function () { }, move: function () { } }, tool) : old; },
        below: function (x, y) { x = Math.floor(x) - t.x; y = Math.floor(y) - t.y; const c = t.r.pixel(x, y), k = 255 / t.max; return t.ch === 1 ? [c, c, c] : c[3] ? [c[0] * k, c[1] * k, c[2] * k] : null; }
    });
    ed.show(p);
    preview();
    dialog({
        title: T(name), side: true, clear: true, cls: "adjust", body: ed.node,
        foot: [hasPresets(type) ? el("button.btn", { type: "button", onclick: function () { savePreset(type, p); } }, T("Save Preset...")) : null, el("button.btn", { type: "button", onclick: function () { p = ADJUST[type].def(); ed.show(p); preview(); } }, T("Reset")), check(T("Preview"), true, function (v) { show = v; preview(); })],
        gone: function () { app.sampler = old; }, cancel: function () { live(null); },
        buttons: [{ label: T("OK"), main: true, run: function () { live(null); last[type] = p; if (neutral(type, p)) { return true; } app.slow(name, function () { app.tab.fade = { st: st, label: name }; commit(name, worked(st, t, type, p)); }); return true; } }, { label: T("Cancel"), cancel: true }]
    });
}
export function auto(kind, label) {
    return app.slow(label, function () { const st = now(), t = O.target(st, { again: function () { auto(kind, label); } }), d = looked(st, t); if (!d) { O.stop("There are no pixels here to change."); } app.tab.fade = { st: st, label: label }; commit(label, worked(st, t, "levels", autoLevels(histogram(d, 255, 1), kind))); });
}
export function equal() {
    return app.slow("Equalize", function () {
        const st = now(), t = O.target(st, { again: equal }), d = looked(st, t);
        if (!d) { O.stop("There are no pixels here to change."); }
        const map = equalize(histogram(d, 255, 1)), p = ADJUST.curves.def();
        p.maps = { m: map };
        app.tab.fade = { st: st, label: "Equalize" };
        commit("Equalize", worked(st, t, "curves", p));
    });
}
