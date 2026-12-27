/*
    Photo Studio - the preset manager, and brushes, patterns and shapes made
    from the picture
*/

import { app, T, now, emit } from "../state.js";
import { el, form, dialog, select, ask, showMenu } from "../ui.js";
import { KINDS, addBrush, addPreset, kept, loadKind, saveKind, resetKind } from "../presets.js";
import { usePreset, presets } from "../brushes.js";
import { shapeOf } from "../tools/custom.js";
import { lead } from "../../core/model.js";
import { bounds, shiftSubs } from "../../core/path.js";
import { resizeRect } from "../../core/transform.js";
import { meet } from "../../core/raster.js";
import { guid } from "../../io/psdwrite.js";
import { canvasBox, picture, stop } from "../ops.js";

const NAME = function (title, value, ok) { form(T(title), [{ key: "n", label: T("Name:"), type: "text", value: value }], function (v) { ok(v.n || value); }); };
// what is selected, 8 bit; the selection cuts it out
function part(st) {
    const r = meet(st.sel ? st.sel.bounds() : canvasBox(st), canvasBox(st));
    if (!r) { stop("The selected area is empty."); }
    return { r: r, d: picture(st, r, { max: 255 }), sel: st.sel ? st.sel.readRect(r.x, r.y, r.w, r.h) : null };
}
// dark is paint, light is not
export function defineBrush() {
    const st = now(), p = part(st);
    let w = p.r.w, h = p.r.h, a = new Uint8ClampedArray(w * h);
    for (let i = 0, k = 0; i < a.length; i++, k += 4) { a[i] = (255 - (0.3 * p.d[k] + 0.59 * p.d[k + 1] + 0.11 * p.d[k + 2])) * p.d[k + 3] / 255 * (p.sel ? p.sel[i] / 255 : 1); }
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0, i = 0; y < h; y++) { for (let x = 0; x < w; x++, i++) { if (a[i] > 1) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } } }
    if (x1 < 0) { stop("A brush needs dark pixels: white becomes transparent."); }
    const W = x1 - x0 + 1, H = y1 - y0 + 1, c = new Uint8ClampedArray(W * H);
    for (let y = 0; y < H; y++) { c.set(a.subarray((y + y0) * w + x0, (y + y0) * w + x0 + W), y * W); }
    w = W; h = H; a = c;
    if (Math.max(w, h) > 2500) { const k = 2500 / Math.max(w, h), n = Math.round(w * k), m = Math.round(h * k); a = resizeRect(a, w, h, n, m, 1, 255, "bilinear"); w = n; h = m; }
    NAME("Brush Name", T("Sampled Brush %1", presets().length + 1), function (n) { const i = addBrush(n, { tip: { w: w, h: h, d: a }, size: Math.max(w, h), space: 25, angle: 0, round: 100, hard: 100 }); kept("brushes"); usePreset(i); });
}
export function definePattern() {
    const st = now(), p = part(st);
    if (p.r.w * p.r.h > 4e6) { stop("A pattern may have 4 million pixels at most."); }
    NAME("Pattern Name", T("Pattern %1", app.patterns.length + 1), function (n) { addPreset("patterns", { id: guid(), name: n, w: p.r.w, h: p.r.h, d: p.d }); });
}
export function defineShape() {
    const st = now(), l = lead(st), q = st.paths.find(function (z) { return z.id === st.path; }), subs = q ? q.subs : l && l.kind === "shape" ? shiftSubs(l.shape.subs, l.x, l.y) : l && l.vmask ? l.vmask.subs : null, b = subs && bounds(subs);
    if (!b || !(b.w > 0) || !(b.h > 0)) { stop("There is no path to make a shape from."); }
    NAME("Shape Name", T("Shape %1", app.shapes.length + 1), function (n) { addPreset("shapes", shapeOf(guid(), n, subs)); });
}
export function loadBrushes() { return loadKind("brushes"); }

export function manager(kind) {
    kind = KINDS[kind] ? kind : "brushes";
    let chosen = new Set(), from = -1;
    const grid = el("div.pm-grid"), K = function () { return KINDS[kind]; };
    const draw = function () {
        const l = K().list();
        grid.replaceChildren.apply(grid, l.map(function (v, i) {
            const b = K().item(v);
            b.classList.toggle("on", chosen.has(v));
            b.addEventListener("click", function (e) { if (e.shiftKey && from >= 0) { for (let k = Math.min(from, i); k <= Math.max(from, i); k++) { chosen.add(l[k]); } } else if (e.ctrlKey || e.metaKey) { if (chosen.has(v)) { chosen.delete(v); } else { chosen.add(v); } } else { chosen = new Set([v]); } from = i; mark(l); });
            b.addEventListener("dblclick", rename);
            return b;
        }));
        mark(l);
    };
    const mark = function (l) { Array.from(grid.children).forEach(function (b, i) { b.classList.toggle("on", chosen.has(l[i])); }); const fixed = K().own && Array.from(chosen).some(function (v) { return !K().own(v); }); del.disabled = !chosen.size || fixed; ren.disabled = chosen.size !== 1 || fixed; };
    const rename = function () { const v = Array.from(chosen)[0], k = K().key || "name"; if (!v || (K().own && !K().own(v))) { return; } NAME("Rename", T(v[k]), function (n) { v[k] = n; kept(kind); draw(); }); };
    const btn = function (label, run) { return el("button.btn", { type: "button", onclick: run }, T(label)); };
    const del = btn("Delete", function () { const l = K().list().filter(function (v) { return !chosen.has(v); }); K().set(l); chosen.clear(); kept(kind); draw(); }), ren = btn("Rename...", rename);
    const more = btn("Reset...", function () { showMenu([{ label: T("Reset %1", T(K().name)), run: function () { ask("Photo Studio", T("Replace the present set with the one that comes with the app?"), T("OK"), function () { resetKind(kind); chosen.clear(); draw(); }); } }, { label: T("Replace %1...", T(K().name)), run: function () { loadKind(kind, true).then(function () { chosen.clear(); draw(); }); } }], 0, 0, more); });
    dialog({ title: T("Preset Manager"), side: true, cls: "presets", body: el("div.form", el("div.form-row", el("span.form-label", T("Preset Type:")), select(Object.keys(KINDS).map(function (k) { return [k, T(KINDS[k].name)]; }), kind, function (v) { kind = v; chosen.clear(); from = -1; draw(); })), grid), buttons: [{ label: T("Done"), main: true }], foot: [btn("Load...", function () { loadKind(kind).then(draw); }), btn("Save Set...", function () { saveKind(kind, Array.from(chosen)); }), ren, del, more] });
    draw();
    emit("tool");
}
