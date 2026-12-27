/*
    Photo Studio - the Adjustments, Properties and Styles panels
*/

import { app, on, T, now, shown, commit, live, swap } from "../state.js";
import { el, clear, icon, iconBtn, slideRow, showMenu, form } from "../ui.js";
import { panel, showPanel } from "../dock.js";
import { item, run } from "../commands.js";
import { ADJUST } from "../../core/adjust.js";
import { lead, patch, find, put } from "../../core/model.js";
import { editor, presetList, savePreset, dropPreset, hasPresets } from "../adjustui.js";
import { below, histOf, fxPicture } from "../preview.js";
import { stage } from "../stage.js";
import * as O from "../ops.js";
import { addPreset, kept, loadKind, saveKind, resetKind } from "../presets.js";
import { refineDialog } from "../dialogs/basic.js";
import { layerSelection, opOf } from "../docops.js";
import { layerPic } from "../thumbs.js";
import { Raster } from "../../core/raster.js";

const ROWS = [["bright", "levels", "curves", "exposure"], ["vibrance", "hue", "balance", "bw", "photo", "mixer", "lookup"], ["invert", "poster", "thresh", "select", "gmap"]];

/* ---------- Adjustments ---------- */

panel({
    id: "adjust", name: "Adjustments", icon: "adjust", on: "",
    menu: function () { return [{ label: T("Clip to Layer"), on: !!app.prefs.adjClip, run: function () { app.prefs.adjClip = !app.prefs.adjClip; } }, { label: T("Add Mask by Default"), on: app.prefs.adjMask !== false, run: function () { app.prefs.adjMask = app.prefs.adjMask === false; } }]; },
    build: function (body) {
        const name = el("div.adj-title", T("Add an adjustment"));
        body.append(name, el("div.adj-grid", ROWS.map(function (r) {
            return el("div", r.map(function (k) {
                const b = iconBtn({ mixer: "mixer2" }[k] || k, T(ADJUST[k].name), function (e) { newAdjust(k, null, e.altKey); });
                b.addEventListener("pointerenter", function () { name.textContent = T(ADJUST[k].name); });
                b.addEventListener("pointerleave", function () { name.textContent = T("Add an adjustment"); });
                return b;
            }));
        })));
    }
});
export function newAdjust(k, p, clip) {
    if (!app.tab) { return; }
    const id = O.newAdjust(k, p, clip || app.prefs.adjClip);
    if (app.prefs.adjMask === false && !now().sel) { const l = find(now(), id); if (l && l.mask && !l.mask.r.bounds()) { commit("New Adjustment Layer", patch(now(), id, { mask: null }), { join: "newadj" }); } }
    showPanel("properties");
}

/* ---------- Properties ---------- */

/*
    Shows the settings of an adjustment layer, or its masks. The controls are
    only built anew when another layer or side is shown, so that a drag on
    one of them is never cut off.
*/
let view = "", ed = null, side = "", peekSt = null;
const grabbed = { tool: null };
// a tool of the panel takes the place of the chosen one while its button is down
function grab(t) {
    if (grabbed.tool) { stage.temp = null; grabbed.tool = null; }
    if (t) { grabbed.tool = t; stage.temp = Object.assign({ name: "", up: function () { }, move: function () { } }, t); }
}
panel({
    id: "properties", name: "Properties", icon: "properties", on: "doc tab presets", grow: true,
    menu: function () {
        const l = app.tab && lead(now()), a = l && l.kind === "adjust" ? l.adj : null;
        return [a && hasPresets(a.t) ? { label: T("Save %1 Preset...", T(ADJUST[a.t].name)), run: function () { savePreset(a.t, a.p); } } : null, a && hasPresets(a.t) ? { label: T("Delete Current Preset"), off: !presetList(a.t).some(function (q) { return q[0][0] === "+" && JSON.stringify(q[2]) === JSON.stringify(a.p); }), run: function () { dropPreset(a.t, a.p); } } : null, a ? { sep: 1 } : null, item("maskOn"), { label: T("Refine Mask..."), off: !l || !l.mask, run: refineDialog }].filter(Boolean);
    },
    build: function (body) {
        const head = el("div.prop-head"), main = el("div.prop-main"), foot = el("div.prop-foot");
        body.append(head, main, foot);
        return function () {
            const st = app.tab ? shown() : null, l = st ? lead(st) : null, adj = l && l.kind === "adjust", key = !l ? "" : (adj && !(st.target === "mask" || st.target === "vmask") ? "adj:" + l.id + l.adj.t : l.mask || l.vmask ? (st.target === "vmask" && l.vmask || !l.mask ? "vmask:" : "mask:") + l.id : "none:" + l.id + l.kind);
            if (key !== view) { if (ed) { ed.stop(); ed = null; } view = key; build(head, main, foot, st, l, key.split(":")[0]); }
            if (side && l) { side(st, l); }
        };
    }
});
function build(head, main, foot, st, l, kind) {
    clear(head); clear(main); clear(foot);
    side = null;
    if (!l) { main.appendChild(el("p.empty", T("No Properties"))); return; }
    if (kind === "adj") { adjustSide(head, main, foot, l); } else if (kind === "mask" || kind === "vmask") { maskSide(head, main, foot, l); } else { plainSide(head, main, st, l); }
}
function adjustSide(head, main, foot, l) {
    const id = l.id, t = l.adj.t, half = l.mask || l.vmask;
    head.append(el("span.prop-pic", icon({ mixer: "mixer2" }[t] || t)), half ? el("button.prop-pic", { type: "button", title: T("Masks"), onclick: function () { chooseTarget("mask"); } }, icon("mask")) : el("span"), el("b", T(ADJUST[t].name)));
    const set = function (p, going) { const s = now(), n = patch(s, id, { adj: { t: t, p: p } }); if (going) { live(n); } else { commit(T("Modify %1 Layer", T(ADJUST[t].name)), n, { join: "adj" + id }); } };
    ed = editor(t, {
        put: set, grab: grab,
        histo: function () { return histOf(base(id), null, "adj"); },
        below: function (x, y) { const s = base(id); x = Math.floor(x); y = Math.floor(y); if (x < 0 || y < 0 || x >= s.w || y >= s.h) { return null; } const d = O.picture(s, { x: x, y: y, w: 1, h: 1 }, { max: 255 }); return d[3] ? [d[0], d[1], d[2]] : null; }
    });
    main.appendChild(ed.node);
    const clip = iconBtn("clip", T("This adjustment affects all layers below (click to clip to layer)"), O.clipLayers), old = iconBtn("previous", T("Press to view previous state"), function () { }), reset = iconBtn("reset", T("Reset to adjustment defaults"), function () { set(ADJUST[t].def()); }), eye = iconBtn("eye", T("Toggle layer visibility"), function () { O.toggleEye(id); }), del = iconBtn("trash", T("Delete this adjustment layer"), function () { O.deleteLayers([id]); });
    // held down, the picture shows how it was before the last change
    old.addEventListener("pointerdown", function (e) { const h = app.tab.hist, p = h.items[h.at - 1]; if (!p) { return; } e.preventDefault(); peekSt = p.st; live(peekSt); window.addEventListener("pointerup", function () { peekSt = null; live(null); }, { once: true }); });
    foot.append(clip, old, reset, eye, del);
    let was = null;
    side = function (st, q) { if (q.adj && q.adj.p !== was && !peekSt) { was = q.adj.p; ed.show(q.adj.p); } clip.classList.toggle("on", !!q.clip); eye.classList.toggle("dim", !q.on); };
}
let baseOf = {};
function base(id) { const st = now(), key = String(id); if (baseOf.key !== key || baseOf.layers !== st.layers) { const s = below(st, id), sig = signature(s); if (baseOf.key === key && baseOf.sig === sig) { baseOf.layers = st.layers; } else { baseOf = { key: key, layers: st.layers, sig: sig, s: s }; } } return baseOf.s; }
// names what lies below: a change of the layer itself must not count
const nums = new WeakMap();
let serial = 0;
function signature(s) { const num = function (o) { if (!nums.has(o)) { nums.set(o, ++serial); } return nums.get(o); }, walkOn = function (list) { return list.filter(function (l) { return l.on; }).map(function (l) { return l.kids ? "(" + l.op + l.mode + walkOn(l.kids) + ")" : num(l); }).join(); }; return walkOn(s.layers) + (s.sel ? "|" + num(s.sel) : ""); }
function chooseTarget(t) { const st = now(), l = lead(st); if (l) { swap(put(st, { target: t })); } }

function maskSide(head, main, foot, l) {
    const id = l.id, V = view.indexOf("vmask") === 0, pick = el("span.prop-masks");
    head.append(pick, el("b", T(V ? "Vector Mask" : "Layer Mask")));
    if (l.kind === "adjust") { head.insertBefore(el("button.prop-pic", { type: "button", title: T(ADJUST[l.adj.t].name), onclick: function () { chooseTarget("layer"); } }, icon({ mixer: "mixer2" }[l.adj.t] || l.adj.t)), pick); }
    pick.append(iconBtn("mask", T("Pixel Mask"), function () { if (lead(now()).mask) { chooseTarget("mask"); } else { O.addMask(); } }, V ? "" : "on"), iconBtn("vmask", T("Vector Mask"), function () { if (lead(now()).vmask) { chooseTarget("vmask"); } else { O.addVmask(); } }, V ? "on" : ""));
    const setM = V ? O.setVmask : O.setMask, m = function (q) { return V ? q.vmask : q.mask; }, den = slideRow({ label: T("Density:"), min: 0, max: 100, unit: "%", value: 100, put: function (v, going) { change("den", v / 100, going); } }), fea = slideRow({ label: T("Feather:"), min: 0, max: 250, curve: 3, digits: 1, unit: "px", value: 0, put: function (v, going) { change("fea", v, going); } });
    const change = function (k, v, going) { const s = now(), q = find(s, id), key = V ? "vmask" : "mask"; if (going) { live(patch(s, id, { [key]: Object.assign({}, q[key], { [k]: v }) })); } else { setM({ [k]: v }, k === "den" ? "Mask Density" : "Mask Feather", "mask" + k + id); } };
    main.append(den, fea);
    if (!V) { main.append(el("div.form-label", T("Refine:")), el("div.prop-btns", el("button.btn", { type: "button", onclick: refineDialog }, T("Mask Edge...")), el("button.btn", { type: "button", onclick: function () { run("colorRange"); } }, T("Color Range...")), el("button.btn", { type: "button", onclick: function () { invertMask(); } }, T("Invert")))); }
    const eye = iconBtn("eye", T("Disable/Enable Mask"), function () { const q = m(lead(now())); setM({ on: !q.on }, q.on ? "Disable Mask" : "Enable Mask"); });
    foot.append(iconBtn("selfrom", T("Load Selection from Mask"), function (e) { const q = lead(now()); layerSelection(q, opOf(e), V ? "vmask" : "mask"); }), iconBtn("apply", T("Apply Mask"), function () { if (V) { O.removeVmask(true); } else { O.removeMask(true); } }), eye, iconBtn("trash", T("Delete Mask"), function () { if (V) { O.removeVmask(); } else { O.removeMask(false); } }));
    side = function (st, q) { const k = m(q); if (!k) { return; } den.set((k.den === undefined ? 1 : k.den) * 100); fea.set(k.fea || 0); eye.classList.toggle("dim", !k.on); };
}
function invertMask() { const l = lead(now()); if (l && l.mask) { const m = l.mask.r, q = Raster.make(1, 255, 255 - m.fill); m.each(function (d, x, y) { q.putTile(x, y, d.map(function (v) { return 255 - v; })); }); O.setMask({ r: q }, "Invert Mask"); } }
function plainSide(head, main, st, l) {
    head.append(el("span.prop-pic", l.kind === "group" ? icon("folder") : layerPic(st, l, 26)), el("b", l.name));
    main.append(el("p.empty", T("No Properties")), el("div.prop-btns", el("button.btn", { type: "button", disabled: !!l.bg, onclick: function () { O.addMask(); } }, T("Add a pixel mask")), el("button.btn", { type: "button", disabled: !!l.bg || l.kind === "shape", onclick: function () { O.addVmask(); } }, T("Add a vector mask"))));
}
on("tab", function () { grab(null); });
on("tool", function () { if (grabbed.tool && ed) { ed.stop(); } });

/* ---------- Styles ---------- */

const withPat = function (o) { return typeof structuredClone === "function" ? structuredClone(o) : o; };
// a style on the chosen layers; with Shift it is added to what they have
export function applyStyle(s, add) {
    const st = now(), ids = st.active.filter(function (i) { const l = find(st, i); return l && !l.bg; });
    if (!ids.length) { O.stop("Styles cannot be applied to the background. Make it a normal layer first."); }
    let n = st;
    ids.forEach(function (i) { n = patch(n, i, function (l) { const fx = withPat(s.fx), list = add && l.fx ? l.fx.list.filter(function (f) { return !fx.list.some(function (g) { return g.t === f.t; }); }).concat(fx.list) : fx.list; return Object.assign({}, l, { fx: list.length ? { on: true, list: list, open: l.fx ? l.fx.open : false } : null }, add || !s.fx.list.length ? {} : { fo: s.fo === undefined ? l.fo : s.fo, op: s.op === undefined ? l.op : s.op, mode: s.mode && s.mode !== "pass" ? s.mode : l.mode }); }); });
    commit("Apply Style", n);
}
export function newStyle(fx, o) {
    const l = app.tab && lead(now()), q = o || (l ? { op: l.op, fo: l.fo, mode: l.mode } : {});
    fx = fx || l && l.fx;
    if (!fx || !fx.list.length) { O.stop("The layer has no effects to make a style from."); }
    form(T("New Style"), [{ key: "n", label: T("Name:"), type: "text", value: T("Style %1", app.styles.length + 1) }, { key: "f", label: T("Include Layer Effects"), type: "check", value: true }, { key: "b", label: T("Include Layer Blending Options"), type: "check", value: false }], function (v) {
        const c = withPat(fx);
        addPreset("styles", Object.assign({ name: v.n || T("Style"), fx: { on: true, list: v.f ? c.list : [] } }, v.b ? { op: q.op, fo: q.fo, mode: q.mode } : {}));
    });
}
panel({
    id: "styles", name: "Styles", icon: "styles", on: "presets", grow: true,
    menu: function () {
        const big = app.prefs.styleView || "small", v = function (k, n) { return { label: T(n), on: big === k, run: function () { app.prefs.styleView = k; kept("styles"); } }; };
        return [{ label: T("New Style..."), off: !app.tab || !lead(now()) || !lead(now()).fx, run: function () { newStyle(); } }, { sep: 1 }, v("small", "Small Thumbnail"), v("large", "Large Thumbnail"), v("list", "List"), { sep: 1 }, { label: T("Preset Manager..."), run: function () { run("presetManager", "styles"); } }, { sep: 1 }, { label: T("Reset Styles..."), run: function () { resetKind("styles"); } }, { label: T("Load Styles..."), run: function () { loadKind("styles"); } }, { label: T("Save Styles..."), run: function () { saveKind("styles"); } }, { label: T("Replace Styles..."), run: function () { loadKind("styles", true); } }];
    },
    build: function (body) {
        const grid = el("div.style-grid"), foot = el("div.prop-foot", iconBtn("none", T("Clear Style"), function () { if (app.tab) { applyStyle({ fx: { list: [] } }); } }), iconBtn("newitem", T("Create new style"), function () { if (app.tab) { newStyle(); } }), iconBtn("trash", T("Delete Style (Alt+click a style)"), function () { if (sel >= 0) { app.styles.splice(sel, 1); sel = -1; kept("styles"); } }));
        let sel = -1;
        body.append(grid, foot);
        const at = function (e) { return Array.from(grid.children).indexOf(e.target.closest(".style-grid > *")); };
        grid.addEventListener("click", function (e) { const i = at(e); if (i < 0) { if (app.tab && lead(now()) && lead(now()).fx) { newStyle(); } return; } if (e.altKey) { app.styles.splice(i, 1); kept("styles"); return; } sel = i; grid.querySelectorAll(".on").forEach(function (q) { q.classList.remove("on"); }); grid.children[i].classList.add("on"); if (app.tab) { try { applyStyle(app.styles[i], e.shiftKey); } catch (x) { app.fail(x); } } });
        grid.addEventListener("contextmenu", function (e) { const i = at(e); if (i < 0) { return; } e.preventDefault(); showMenu([{ label: T("New Style..."), off: !app.tab || !lead(now()) || !lead(now()).fx, run: function () { newStyle(); } }, { label: T("Rename Style..."), run: function () { form(T("Style Name"), [{ key: "n", label: T("Name:"), type: "text", value: T(app.styles[i].name) }], function (v) { app.styles[i] = Object.assign({}, app.styles[i], { name: v.n }); kept("styles"); }); } }, { label: T("Delete Style"), run: function () { app.styles.splice(i, 1); kept("styles"); } }], e.clientX, e.clientY); });
        return function () { const how = app.prefs.styleView || "small", n = how === "large" ? 58 : how === "list" ? 22 : 32; clear(grid); grid.className = "style-grid " + how; app.styles.forEach(function (s, i) { grid.appendChild(el("button" + (i === sel ? ".on" : ""), { type: "button", title: T(s.name) }, fxPicture(s, n), how === "list" ? el("span", T(s.name)) : null)); }); };
    }
});
// the same grid in a pop-up, for dialogs
export function styleGrid(picked) { return el("div.style-grid.small.pop-list", app.styles.map(function (s) { return el("button", { type: "button", title: T(s.name), onclick: function () { picked(s); } }, fxPicture(s, 40)); })); }
