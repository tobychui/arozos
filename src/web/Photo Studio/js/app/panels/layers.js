/*
    Photo Studio - Layers, Channels and Paths

    The rows of the lists are kept as long as their layer object is the same,
    so a brush stroke only redraws the row of its layer.
*/

import { app, T, now, commit, swap, choose, on, emit, tabOf, setTab } from "../state.js";
import { el, clear, icon, iconBtn, slideField, select, showMenu, hold, ask, form, toast } from "../ui.js";
import { panel, showPanel } from "../dock.js";
import { item, run, fail, onKey } from "../commands.js";
import { put, patch, find, lead, walk, parentOf, chosen, mapAll, newId, visible } from "../../core/model.js";
import { modeList, TAGS } from "../dialogs/basic.js";
import { layerPic, thumb, thumbSize, pathPic, canvasOf } from "../thumbs.js";
import { opOf, layerSelection, loadSelection, luminosity, newChannel, saveSelection } from "../docops.js";
import { fxMenu, adjustMenu, fillMenu } from "../menus.js";
import { Raster } from "../../core/raster.js";
import { redraw } from "../stage.js";
import { active as activePath } from "../paths.js";
import { makePath } from "../tools/select.js";
import { fillSubs } from "../../core/select.js";
import * as O from "../ops.js";

const COLORS = ["", "#b04a45", "#c07a3a", "#b7a23a", "#5c9450", "#4b79b0", "#8361a5", "#7c7c7c"];
const NAMES = { drop: "Drop Shadow", ishadow: "Inner Shadow", oglow: "Outer Glow", iglow: "Inner Glow", bevel: "Bevel & Emboss", satin: "Satin", cover: "Color Overlay", gover: "Gradient Overlay", pover: "Pattern Overlay", stroke: "Stroke" };
export { NAMES as FX_NAMES, COLORS };
const size = function () { return app.prefs.thumb || 32; };
const doing = function (fn) { return function () { try { const r = fn.apply(null, arguments); if (r && r.catch) { r.catch(fail); } } catch (e) { fail(e); } }; };
const lazy = function (file, fn, a) { return import("../dialogs/" + file + ".js").then(function (m) { return m[fn](a); }).catch(fail); };

/* ---------- the filter row ---------- */

const F = { on: false, by: "kind", kinds: new Set(), text: "", val: "" };
const FILT = [["pixel", "layers", "Pixel layers"], ["adjust", "adjust", "Adjustment layers"], ["text", "type", "Type layers"], ["shape", "shape", "Shape layers"], ["smart", "smart", "Smart objects"]];
function match(l) {
    if (F.by === "kind") { return !F.kinds.size || F.kinds.has(l.kind === "fill" ? "adjust" : l.kind); }
    if (F.by === "name") { return !F.text || l.name.toLowerCase().includes(F.text.toLowerCase()); }
    if (F.by === "effect") { return !F.val || !!(l.fx && l.fx.list.some(function (e) { return e.t === F.val && e.on !== false; })); }
    if (F.by === "mode") { return !F.val || l.mode === F.val; }
    if (F.by === "color") { return String(l.tag || 0) === String(F.val || 0); }
    const v = { on: l.on, locked: !!l.lock, empty: l.kind === "pixel" && !(l.r && l.r.bounds()), linked: !!l.link, clip: l.clip, mask: !!l.mask, vmask: !!l.vmask, fx: !!l.fx };
    return !F.val || !!v[F.val];
}
function filterRow(refresh) {
    const box = el("div.lfilter"), rest = el("span.lf-rest");
    const by = select([["kind", T("Kind")], ["name", T("Name")], ["effect", T("Effect")], ["mode", T("Mode")], ["attr", T("Attribute")], ["color", T("Color")]], F.by, function (v) { F.by = v; F.val = ""; F.text = ""; F.kinds.clear(); draw(); refresh(); }, T("Pick a filter type"));
    const sw = el("button.lf-switch", { type: "button", title: T("Turn layer filtering on or off"), onclick: function () { F.on = !F.on; sw.classList.toggle("on", F.on); refresh(); } });
    const go = function () { F.on = true; sw.classList.add("on"); refresh(); };
    const draw = function () {
        clear(rest);
        if (F.by === "kind") { FILT.forEach(function (q) { const b = iconBtn(q[1], T(q[2]), function () { if (F.kinds.has(q[0])) { F.kinds.delete(q[0]); } else { F.kinds.add(q[0]); } b.classList.toggle("on", F.kinds.has(q[0])); F.on = F.kinds.size > 0; sw.classList.toggle("on", F.on); refresh(); }); rest.appendChild(b); }); } else if (F.by === "name") { const i = el("input.field.wide", { type: "text", value: F.text, spellcheck: "false", oninput: function () { F.text = this.value; go(); } }); rest.appendChild(i); if (draw.focus) { i.focus(); } } else {
            const l = F.by === "effect" ? Object.keys(NAMES).map(function (k) { return [k, T(NAMES[k])]; }) : F.by === "mode" ? modeList(true) : F.by === "color" ? TAGS.map(function (t) { return [String(t[0]), T(t[1])]; }) : [["on", T("Visible")], ["locked", T("Locked")], ["empty", T("Empty")], ["linked", T("Linked")], ["clip", T("Clipped")], ["mask", T("Layer Mask")], ["vmask", T("Vector Mask")], ["fx", T("Layer Effects")]];
            rest.appendChild(select(F.by === "color" ? l : [["", "-"]].concat(l), F.val, function (v) { F.val = v; go(); }));
        }
    };
    draw();
    on("find", function () { F.by = "name"; by.set("name"); draw.focus = true; draw(); draw.focus = false; F.on = true; sw.classList.add("on"); });
    box.append(icon("search"), by, rest, sw);
    return box;
}

/* ---------- layers ---------- */

const rows = new Map();
let listBox = null, anchorId = null, editing = null;

function select1(l, e) {
    const st = now();
    let a = st.active.slice();
    if (e.shiftKey && anchorId && find(st, anchorId)) {
        const ids = Array.from(listBox.querySelectorAll(".lrow")).map(function (r) { return +r.dataset.id; }), i = ids.indexOf(anchorId), j = ids.indexOf(l.id);
        if (i >= 0 && j >= 0) { a = ids.slice(Math.min(i, j), Math.max(i, j) + 1); if (i > j) { a.reverse(); } } else { a = [l.id]; }
    } else if (e.ctrlKey || e.metaKey) { a = a.includes(l.id) ? a.filter(function (q) { return q !== l.id; }) : a.concat([l.id]); anchorId = l.id; } else { a = [l.id]; anchorId = l.id; }
    choose(a, a.length === 1 && a[0] === l.id && st.active.length === 1 && st.active[0] === l.id ? st.target : "layer");
}
function rename(l, span) {
    const i = el("input.field.lname-edit", { type: "text", value: l.name, spellcheck: "false" }), done = function (keep, next) { if (!editing) { return; } editing = null; const v = i.value.trim(); i.replaceWith(span); if (keep && v && v !== l.name) { commit("Rename Layer", patch(now(), l.id, { name: v })); } if (next) { const all = Array.from(listBox.querySelectorAll(".lrow")), n = all[all.findIndex(function (r) { return +r.dataset.id === l.id; }) + next]; if (n) { const m = find(now(), +n.dataset.id); choose([m.id]); requestAnimationFrame(function () { const r = rows.get(m.id); if (r) { rename(m, r.name); } }); } } };
    editing = i;
    span.replaceWith(i);
    i.focus(); i.select();
    i.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") { done(true); } else if (e.key === "Escape") { done(false); } else if (e.key === "Tab") { e.preventDefault(); done(true, e.shiftKey ? -1 : 1); } });
    i.addEventListener("blur", function () { done(true); });
    i.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    i.addEventListener("dblclick", function (e) { e.stopPropagation(); });
}
export function editLayer(l) {
    if (l.kind === "text") { app.editLayerText(l); return; }
    if (l.kind === "smart") { run("smartEdit"); return; }
    if (l.kind === "adjust") { showPanel("properties"); return; }
    if (l.kind === "fill" || l.kind === "shape") { lazy("fills", "editContent", l); return; }
    run("fx:");
}
function maskMenu(l, vec) {
    const m = vec ? l.vmask : l.mask, sel = function (op) { return function () { const r = vec ? l.vmask.r : m.r; loadSelection(r, vec ? 0 : m.x, vec ? 0 : m.y, op); }; };
    if (vec) { return [item("vmOn", { label: T(m.on ? "Disable Vector Mask" : "Enable Vector Mask") }), item("vmDel", { label: T("Delete Vector Mask") }), item("rasterVmask", { label: T("Rasterize Vector Mask") }), { sep: 1 }, { label: T("Add Mask To Selection"), run: sel("add") }, { label: T("Subtract Mask From Selection"), run: sel("sub") }, { label: T("Intersect Mask With Selection"), run: sel("meet") }]; }
    return [item("maskOn", { label: T(m.on ? "Disable Layer Mask" : "Enable Layer Mask") }), item("maskDel", { label: T("Delete Layer Mask") }), item("maskApply", { label: T("Apply Layer Mask") }), { sep: 1 }, { label: T("Add Mask To Selection"), run: sel("add") }, { label: T("Subtract Mask From Selection"), run: sel("sub") }, { label: T("Intersect Mask With Selection"), run: sel("meet") }, { sep: 1 }, item("refineEdge", { label: T("Refine Mask...") })];
}
function rowMenu(l) {
    return [item("layerProps"), item("fx:", { label: T("Blending Options...") }), l.kind === "smart" ? item("smartEdit") : l.kind === "adjust" ? { label: T("Edit Adjustment..."), run: function () { showPanel("properties"); } } : l.kind === "text" ? { label: T("Edit Type"), run: function () { app.editLayerText(l); } } : /fill|shape/.test(l.kind) ? item("layerContent") : null, { sep: 1 }, item("dupLayer"), item("delLayer"), { sep: 1 }, item("groupFrom"), l.kind === "group" ? item("ungroup") : null, item("toSmart"), l.kind === "smart" ? item("smartCopy") : null, l.kind === "smart" ? item("smartReplace") : null, l.kind === "smart" ? item("smartExport") : null, { sep: 1 }, item("rasterLayer", { label: T("Rasterize Layer") }), item("rasterStyle", { label: T("Rasterize Layer Style") }), { sep: 1 }, l.mask ? item("maskOn", { label: T(l.mask.on ? "Disable Layer Mask" : "Enable Layer Mask") }) : null, l.vmask ? item("vmOn", { label: T(l.vmask.on ? "Disable Vector Mask" : "Enable Vector Mask") }) : null, item("clip", { label: T(l.clip ? "Release Clipping Mask" : "Create Clipping Mask") }), { sep: 1 }, item("linkLayers"), item("selLinked"), item("similarLayers", { label: T("Select Similar Layers") }), { sep: 1 }, item("fxCopy"), item("fxPaste"), item("fxClear"), l.kind === "text" ? { sep: 1 } : null, l.kind === "text" ? item("textPath") : null, l.kind === "text" ? item("textShape") : null, l.kind === "text" ? item("textBox") : null, l.kind === "text" ? item("warpText") : null, { sep: 1 }, item("mergeDown"), item("mergeVisible"), item("flatten"), { sep: 1 }].filter(Boolean).concat(TAGS.map(function (t) { return { label: T(t[1] === "None" ? "No Color" : t[1]), on: (l.tag || 0) === t[0], run: function () { O.setProps({ tag: t[0] }, "Layer Color"); } }; }));
}
// what a drag carries over the rows: { kind: "row" | "mask" | "vmask" | "fx", ids, l }
function dragRow(e, l, what) {
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null, mark = null, to = null;
    const end = function () { if (ghost) { ghost.remove(); } if (mark) { mark.remove(); } document.querySelectorAll(".drop-on").forEach(function (n) { n.classList.remove("drop-on"); }); };
    hold(function (ev) {
        if (!ghost) {
            if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) { return; }
            if (l.bg && what === "row") { return; }
            ghost = el("div.pghost", what === "row" ? (now().active.length > 1 && now().active.includes(l.id) ? T("%1 layers", now().active.length) : l.name) : what === "fx" ? T("Layer Style") : T(what === "mask" ? "Layer Mask" : "Vector Mask"));
            mark = el("div.pmark");
            document.body.append(ghost, mark);
        }
        ghost.style.left = ev.clientX + 12 + "px"; ghost.style.top = ev.clientY + 8 + "px";
        document.querySelectorAll(".drop-on").forEach(function (n) { n.classList.remove("drop-on"); });
        mark.style.display = "none"; to = null;
        const n = document.elementFromPoint(ev.clientX, ev.clientY), btn = n && n.closest("[data-drop]"), row = n && n.closest(".lrow"), tab = n && n.closest(".tab"), list = n && n.closest(".llist");
        if (btn) { btn.classList.add("drop-on"); to = { btn: btn.dataset.drop }; return; }
        if (what === "row" && tab && tabOf(+tab.dataset.id) && tabOf(+tab.dataset.id) !== app.tab) { tab.classList.add("drop-on"); to = { tab: tabOf(+tab.dataset.id) }; return; }
        const st = now();
        if (row) {
            const q = find(st, +row.dataset.id), r = row.getBoundingClientRect(), f = (ev.clientY - r.top) / r.height, p = parentOf(st, q.id), kids = p ? p.kids : st.layers;
            if (what !== "row") { if (q !== l && !q.bg) { row.classList.add("drop-on"); to = { on: q.id }; } return; }
            if (q.kids && f > 0.3 && (f < 0.7 || q.open)) { row.classList.add("drop-on"); to = { into: q.id, at: q.kids.length }; return; }
            const up = f < 0.5;
            if (q.bg && !up) { return; }
            to = { into: p ? p.id : null, at: kids.indexOf(q) + (up ? 1 : 0) };
            Object.assign(mark.style, { display: "", left: r.left + "px", width: r.width + "px", top: (up ? r.top : r.bottom) - 1 + "px", height: "2px" });
        } else if (list && what === "row") { to = { into: null, at: st.layers[0] && st.layers[0].bg ? 1 : 0 }; }
    }, doing(function (ev) {
        const go = to, moved = !!ghost;
        end();
        if (!moved || ev.type === "pointercancel" || !go) { return; }
        const st = now(), ids = st.active.includes(l.id) ? chosen(st).map(function (q) { return q.id; }).reverse() : [l.id], alt = ev.altKey;
        if (what === "row") {
            if (go.tab) { O.copyTo(ids.map(function (i) { return find(st, i); }).reverse(), go.tab); setTab(go.tab); return; }
            if (go.btn === "trash") { O.deleteLayers(ids); return; }
            if (go.btn === "new") { choose(ids); O.duplicate(); return; }
            if (go.btn === "group") { choose(ids); O.groupLayers(); return; }
            if (!go.btn) { O.moveLayers(ids, go.into, go.at, alt); }
            return;
        }
        if (go.btn === "trash") { choose([l.id]); if (what === "fx") { run("fxClear"); } else if (what === "vmask") { O.removeVmask(false); } else { askMask(); } return; }
        if (!go.on) { return; }
        const t = find(st, go.on), o = {};
        if (what === "fx") { o.fx = l.fx; } else { if (t[what]) { toast(T("The layer already has a mask."), true); return; } o[what] = l[what]; }
        commit(alt ? "Copy" : what === "fx" ? "Move Layer Style" : "Move Mask", put(patch(alt ? st : patch(st, l.id, { [what]: null }), t.id, o), { active: [t.id], target: "layer" }));
    }));
}
function askMask() { ask("Photo Studio", T("Apply the mask to the layer before it is removed?"), T("Apply"), function () { O.removeMask(true); }, { also: { label: T("Delete"), run: function () { O.removeMask(false); } } }); }

function buildRow(st, l, depth, sel) {
    const row = el("div.lrow", { "data-id": l.id }), eye = el("button.leye" + (l.on ? "" : ".hid"), { type: "button", tabindex: "-1", title: T("Shows or hides the layer") }, l.on ? icon("eye") : null), n = size();
    if (l.tag) { eye.style.background = COLORS[l.tag]; }
    eye.addEventListener("pointerdown", function (e) {
        if (e.button) { return; }
        e.preventDefault(); e.stopPropagation();
        if (e.altKey) { doing(O.toggleEye)(l.id, true); return; }
        const want = !l.on, seen = new Set([l.id]);
        doing(O.toggleEye)(l.id);
        // the eyes the pointer passes over follow
        hold(function (ev) { const q = document.elementFromPoint(ev.clientX, ev.clientY), r = q && q.closest(".leye") && q.closest(".lrow"), id = r && +r.dataset.id; if (id && !seen.has(id)) { seen.add(id); const m = find(now(), id); if (m && m.on !== want) { O.toggleEye(id); } } });
    });
    eye.addEventListener("contextmenu", function (e) { e.preventDefault(); e.stopPropagation(); showMenu([{ label: T(l.on ? "Hide this layer" : "Show this layer"), run: function () { O.toggleEye(l.id); } }, { label: T("Show/Hide all other layers"), run: function () { O.toggleEye(l.id, true); } }, { sep: 1 }].concat(TAGS.map(function (t) { return { label: T(t[1] === "None" ? "No Color" : t[1]), on: (l.tag || 0) === t[0], run: function () { commit("Layer Color", patch(now(), l.id, { tag: t[0] })); } }; })), e.clientX, e.clientY); });
    row.appendChild(eye);
    const main = el("div.lmain", { style: "padding-left:" + (4 + depth * 14) + "px" });
    if (l.clip) { main.appendChild(el("span.lclip", icon("clip"))); }
    if (l.kind === "group") { main.appendChild(el("button.lfold" + (l.open ? ".open" : ""), { type: "button", tabindex: "-1", title: T("Open or close the group"), onpointerdown: function (e) { e.stopPropagation(); }, onclick: function (e) { e.stopPropagation(); const v = !l.open, all = e.altKey; swap(put(now(), { layers: mapAll(now().layers, function (q) { return q.kids && (q.id === l.id || all) ? Object.assign({}, q, { open: v }) : q; }) })); } }, icon("right"))); }
    const pic = el("span.lthumb." + l.kind, layerPic(st, l, n));
    if (l.kind === "smart") { pic.appendChild(el("i.badge", icon("smart"))); }
    pic.addEventListener("pointerdown", function (e) { if (e.button === 0 && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); doing(layerSelection)(l, opOf(e)); return; } if (e.button === 0) { row.picked = "layer"; } });
    pic.addEventListener("dblclick", function (e) { e.stopPropagation(); if (!l.bg) { editLayer(l); } else { run("bgLayer"); } });
    pic.addEventListener("contextmenu", function (e) { e.preventDefault(); e.stopPropagation(); if (!now().active.includes(l.id)) { choose([l.id]); } showMenu([{ label: T("Select Pixels"), run: function () { layerSelection(l, "new"); } }, { label: T("Add Transparency Mask"), run: function () { layerSelection(l, "add"); } }, { label: T("Subtract Transparency Mask"), run: function () { layerSelection(l, "sub"); } }, { label: T("Intersect Transparency Mask"), run: function () { layerSelection(l, "meet"); } }, { sep: 1 }, { label: T("No Thumbnails"), run: function () { thumbs(0); } }, { label: T("Small Thumbnails"), on: n === 20, run: function () { thumbs(20); } }, { label: T("Medium Thumbnails"), on: n === 32, run: function () { thumbs(32); } }, { label: T("Large Thumbnails"), on: n === 56, run: function () { thumbs(56); } }], e.clientX, e.clientY); });
    main.appendChild(pic);
    if (sel.lead && st.target === "layer" && (l.mask || l.vmask)) { pic.classList.add("aim"); }
    ["mask", "vmask"].forEach(function (k) {
        const m = l[k];
        if (!m) { return; }
        const s = thumbSize(st, n), b = { x: 0, y: 0, w: st.w, h: st.h };
        main.appendChild(el("button.lchain" + (m.link === false ? ".off" : ""), { type: "button", tabindex: "-1", title: T("Links the mask to its layer"), onpointerdown: function (e) { e.stopPropagation(); }, onclick: function (e) { e.stopPropagation(); commit(m.link === false ? "Link Mask" : "Unlink Mask", patch(now(), l.id, { [k]: Object.assign({}, m, { link: m.link === false }) })); } }, m.link === false ? null : icon("link")));
        const p = el("span.lthumb.mask" + (m.on === false ? ".off" : "") + (sel.lead && st.target === k ? ".aim" : ""), k === "mask" ? thumb(m.r, m.x, m.y, b, s[0], s[1]) : pathPic(st, m.subs.inverse && !m.subs.length ? [] : m.subs, n));
        if (k === "vmask" && m.subs.inverse && !m.subs.length) { p.firstChild.getContext("2d").fillStyle = "#fff"; p.firstChild.getContext("2d").fillRect(0, 0, s[0], s[1]); }
        p.addEventListener("pointerdown", function (e) {
            if (e.button) { return; }
            if (e.ctrlKey || e.metaKey) { e.preventDefault(); e.stopPropagation(); loadSelection(k === "mask" ? m.r : m.r, k === "mask" ? m.x : 0, k === "mask" ? m.y : 0, opOf(e)); return; }
            e.stopPropagation(); e.preventDefault();
            if (k === "mask" && e.altKey) { const t = app.tab, v = e.shiftKey; t.peek = t.peek && t.peek.id === l.id && t.peek.veil === v ? null : { id: l.id, veil: v }; choose([l.id], "mask"); redraw(); return; }
            if (e.shiftKey) { commit(m.on === false ? "Enable Mask" : "Disable Mask", patch(now(), l.id, { [k]: Object.assign({}, m, { on: m.on === false }) })); return; }
            choose([l.id], k);
            if (k === "vmask") { swap(put(now(), { path: null })); }
            dragRow(e, l, k);
        });
        p.addEventListener("dblclick", function (e) { e.stopPropagation(); showPanel("properties"); });
        p.addEventListener("contextmenu", function (e) { e.preventDefault(); e.stopPropagation(); choose([l.id], k); showMenu(maskMenu(find(now(), l.id), k === "vmask"), e.clientX, e.clientY); });
        main.appendChild(p);
    });
    const name = el("span.lname" + (l.bg ? ".bg" : ""), l.name);
    name.title = l.name;
    name.addEventListener("dblclick", function (e) { e.stopPropagation(); if (l.bg) { run("bgLayer"); } else { rename(find(now(), l.id), name); } });
    main.appendChild(name);
    if (l.link) { main.appendChild(el("span.lmark", icon("link"))); }
    if (l.lock) { main.appendChild(el("span.lmark" + (l.lock.all ? "" : ".part"), { title: T("Locked") }, icon(l.lock.all ? "lock" : "lockopen"))); }
    if (l.bg) { main.appendChild(el("span.lmark.part", icon("lock"))); }
    if (l.fx && l.fx.list.length) {
        const f = el("button.lfx", { type: "button", tabindex: "-1", title: T("Layer effects") }, el("span", "fx"), el("i" + (l.fx.open ? ".open" : ""), icon("down")));
        f.addEventListener("pointerdown", function (e) { if (e.button) { return; } e.stopPropagation(); e.preventDefault(); if (e.target.closest("i")) { return; } dragRow(e, l, "fx"); });
        f.addEventListener("click", function (e) { e.stopPropagation(); if (e.target.closest("i")) { swap(patch(now(), l.id, { fx: Object.assign({}, l.fx, { open: !l.fx.open }) })); } });
        f.addEventListener("dblclick", function (e) { e.stopPropagation(); if (!e.target.closest("i")) { choose([l.id]); run("fx:"); } });
        f.addEventListener("contextmenu", function (e) { e.preventDefault(); e.stopPropagation(); choose([l.id]); showMenu([item("fxHide", { label: T(l.fx.on ? "Disable Layer Effects" : "Enable Layer Effects"), run: function () { commit("Layer Effects", patch(now(), l.id, { fx: Object.assign({}, l.fx, { on: !l.fx.on }) })); } }), item("fx:"), { sep: 1 }].concat(fxMenu().slice(2), [{ sep: 1 }, item("fxCopy"), item("fxPaste"), item("fxClear"), { sep: 1 }, item("fxLight"), item("fxLayers"), item("fxScale")]), e.clientX, e.clientY); });
        main.appendChild(f);
    }
    row.appendChild(main);
    main.addEventListener("pointerdown", function (e) {
        if (e.button) { return; }
        e.preventDefault();
        if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
        const top1 = row.picked;
        row.picked = null;
        // Alt on the line between two rows clips them
        const r = row.getBoundingClientRect();
        if (e.altKey && !top1 && (e.clientY - r.top < 5 || r.bottom - e.clientY < 5)) { let q = l; if (r.bottom - e.clientY >= 5) { const p = parentOf(st, l.id), k = p ? p.kids : now().layers; q = k[k.findIndex(function (z) { return z.id === l.id; }) + 1]; } if (q && !q.bg) { choose([q.id]); doing(O.clipLayers)(); } return; }
        const was = now().active;
        if (!was.includes(l.id) || e.shiftKey || e.ctrlKey || e.metaKey) { select1(l, e); } else if (was.length === 1 && now().target !== "layer" && top1) { choose([l.id], "layer"); } else if (was.length > 1) { const up = function (ev) { removeEventListener("pointerup", up); if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 5) { select1(l, {}); } }; addEventListener("pointerup", up); }
        if (now().path && now().path !== "none") { swap(put(now(), { path: null })); }
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) { dragRow(e, l, "row"); }
    });
    main.addEventListener("dblclick", function () { if (l.bg) { run("bgLayer"); } else { run("fx:"); } });
    row.addEventListener("contextmenu", function (e) { e.preventDefault(); if (!now().active.includes(l.id)) { choose([l.id]); } showMenu(rowMenu(find(now(), l.id)), e.clientX, e.clientY); });
    const all = el("div.litem", row);
    if (l.fx && l.fx.open && l.fx.list.length) {
        const fl = el("div.lfxs", { style: "padding-left:" + (34 + depth * 14 + n * 0.6) + "px" });
        const line = function (label, on1, eyeRun, dbl, k) { const b = el("div.lfxrow", el("button.leye2" + (on1 ? "" : ".hid"), { type: "button", tabindex: "-1", onclick: eyeRun }, on1 ? icon("eye") : null), el("span", label)); b.addEventListener("dblclick", dbl); if (k !== undefined) { b.addEventListener("pointerdown", function (e) { if (e.button || e.target.closest("button")) { return; } e.preventDefault(); hold(function () { }, function (ev) { const t = document.elementFromPoint(ev.clientX, ev.clientY), d = t && t.closest("[data-drop=trash]"); if (d) { const list = l.fx.list.filter(function (q, i) { return i !== k; }); commit("Delete Layer Effect", patch(now(), l.id, { fx: list.length ? Object.assign({}, l.fx, { list: list }) : null })); } }); }); } fl.appendChild(b); };
        line(T("Effects"), l.fx.on, function () { commit("Layer Effects", patch(now(), l.id, { fx: Object.assign({}, l.fx, { on: !l.fx.on }) })); }, function () { choose([l.id]); run("fx:"); });
        l.fx.list.forEach(function (q, i) { line(T(NAMES[q.t] || q.t), q.on !== false, function () { commit("Layer Effects", patch(now(), l.id, { fx: Object.assign({}, l.fx, { list: l.fx.list.map(function (z, j) { return j === i ? Object.assign({}, z, { on: z.on === false }) : z; }) }) })); }, function () { choose([l.id]); run("fx:" + q.t); }, i); });
        all.appendChild(fl);
    }
    return { node: all, row: row, name: name };
}
function thumbs(n) { app.prefs.thumb = n || 1; rows.clear(); emit("prefs"); emit("doc", {}); }

panel({
    id: "layers", name: "Layers", icon: "layers", key: "F7", on: "doc tab find lang", grow: true,
    menu: function () { return [item("newLayer", { label: T("New Layer...") }), item("dupLayer"), item("delLayer"), item("delHidden", { label: T("Delete Hidden Layers") }), { sep: 1 }, item("newGroup", { label: T("New Group...") }), item("groupFrom", { label: T("New Group from Layers...") }), { sep: 1 }, item("lockAll"), { sep: 1 }, item("toSmart"), item("smartEdit"), { sep: 1 }, item("fx:", { label: T("Blending Options...") }), item("clip"), { sep: 1 }, item("linkLayers"), item("selLinked"), { sep: 1 }, item("mergeDown"), item("mergeVisible"), item("flatten"), { sep: 1 }, { label: T("Small Thumbnails"), on: size() === 20, run: function () { thumbs(20); } }, { label: T("Medium Thumbnails"), on: size() === 32, run: function () { thumbs(32); } }, { label: T("Large Thumbnails"), on: size() === 56, run: function () { thumbs(56); } }]; },
    build: function (body) {
        body.classList.add("column");
        const mode = select(modeList(true), "norm", function (v) { O.setProps({ mode: v }, "Blending Change"); }, T("Set the blending mode for the layer")), join = function (k) { return "prop" + k + (now() ? now().active.join() : ""); };
        const num = function (k, name) { return slideField({ value: 100, min: 0, max: 100, unit: "%", width: 46, title: T(name), put: function (v) { O.setProps({ [k]: v / 100 }, name + " Change", join(k)); } }); };
        const op = num("op", "Opacity"), fo = num("fo", "Fill");
        op.field.id = "layer-opacity";
        const lk = [["alpha", "checker", "Lock transparent pixels"], ["paint", "brush", "Lock image pixels"], ["move", "move", "Lock position"], ["all", "lock", "Lock all"]].map(function (q) { const b = iconBtn(q[1], T(q[2]), function () { const l = lead(now()); O.lockLayers(q[0], !(l.lock && l.lock[q[0]])); }, "small"); b._k = q[0]; return b; });
        const filter = filterRow(function () { fresh(); });
        listBox = el("div.llist");
        const none = el("div.lnone");
        none.addEventListener("pointerdown", function (e) { if (e.button === 0 && now()) { choose([]); } });
        const foot = el("div.pfoot"), fb = {}, add = function (id, pic, title, fn, drop) { fb[id] = iconBtn(pic, T(title), doing(fn)); if (drop) { fb[id].dataset.drop = drop; } foot.appendChild(fb[id]); }, menuAt = function (items) { return function (e) { showMenu(items(), 0, 0, e.currentTarget); }; };
        add("link", "link", "Link layers", function () { run("linkLayers"); });
        add("fx", "fx", "Add a layer style", menuAt(fxMenu));
        add("mask", "mask", "Add a mask (Alt hides everything)", function (e) { O.maskButton(e.altKey); });
        add("adj", "adjust", "Create new fill or adjustment layer", menuAt(function () { return fillMenu().concat([{ sep: 1 }], adjustMenu()); }));
        add("group", "folder", "Create a new group", function (e) { if (e.altKey) { run("newGroup"); } else { O.newGroup(); } }, "group");
        add("new", "newitem", "Create a new layer", function (e) { if (e.altKey) { run("newLayer"); } else { O.newLayer(); } }, "new");
        add("trash", "trash", "Delete the layer", function (e) { const st = now(), l = lead(st); if (l && st.target === "mask" && l.mask) { if (e.altKey) { O.removeMask(false); } else { askMask(); } return; } if (l && st.target === "vmask" && l.vmask) { O.removeVmask(false); return; } O.deleteLayers(); }, "trash");
        const top = el("div.ltop", el("div.prow", mode, el("span.grow"), el("span", T("Opacity:")), op), el("div.prow", el("span", T("Lock:")), lk, el("span.grow"), el("span", T("Fill:")), fo));
        body.append(filter, top, listBox, foot);
        let shownLead = null;
        const fresh = function () {
            const st = now(), l = st && lead(st), v = l && !l.bg ? l : null, many = st ? st.active.length : 0;
            [op, fo].forEach(function (f) { f.lock(!v); });
            mode.disabled = !v;
            if (l) { mode.set(l.mode); op.set(Math.round(l.op * 100)); fo.set(Math.round(l.fo * 100)); }
            if (v && v.kind !== "group" && l.mode === "pass") { mode.set("norm"); }
            const plain = l && /pixel/.test(l.kind);
            lk.forEach(function (b) { b.disabled = !v; b.classList.toggle("on", !!(l && l.lock && (l.lock[b._k] || l.lock.all))); if (b._k !== "all" && b._k !== "move" && l && !plain) { b.disabled = true; } });
            fb.link.disabled = many < 2 && !(l && l.link); fb.fx.disabled = !v; fb.mask.disabled = !l || (l.mask && l.vmask); fb.trash.disabled = !many; ["adj", "group", "new"].forEach(function (k) { fb[k].disabled = !st; });
            if (editing) { return; }
            if (!st) { clear(listBox); rows.clear(); return; }
            const act = new Set(st.active), used = new Set(), nodes = [], tid = app.tab.id;
            walk(st.layers, function (q, p) {
                const depth = p ? p._d + 1 : 0, sel = { on: act.has(q.id), lead: l && l.id === q.id && many === 1 };
                q._d = depth;
                if (F.on) { if (!match(q)) { return true; } } 
                const key = [tid, F.on ? 0 : depth, sel.lead ? st.target : "", size(), st.w, st.h].join("|");
                let r = rows.get(q.id);
                if (!r || r.l !== q || r.key !== key) { r = buildRow(st, q, F.on ? 0 : depth, sel); r.l = q; r.key = key; rows.set(q.id, r); }
                r.row.classList.toggle("on", sel.on);
                r.row.classList.toggle("dimmed", !visible(st, q));
                used.add(q.id); nodes.push(r.node);
                return F.on || !q.kids || q.open;
            });
            Array.from(rows.keys()).forEach(function (k) { if (!used.has(k)) { rows.delete(k); } });
            nodes.push(none);
            // only what changed place is touched
            nodes.forEach(function (n, i) { if (listBox.children[i] !== n) { listBox.insertBefore(n, listBox.children[i] || null); } });
            while (listBox.children.length > nodes.length) { listBox.lastChild.remove(); }
            if (l && shownLead !== l.id) { shownLead = l.id; const r = rows.get(l.id); if (r) { r.row.scrollIntoView({ block: "nearest" }); } }
        };
        return fresh;
    }
});
// digits set the opacity of the layer when no painting tool takes them
on("digit", function (d) { if (app.tool && app.tool.strength) { return; } const l = now() && lead(now()); if (l && !l.bg) { O.setProps(d.shift ? { fo: d.v / 100 } : { op: d.v / 100 }, d.shift ? "Fill Change" : "Opacity Change", "digit"); } });
onKey(function (e, k) { if (k === "F2" && now() && lead(now()) && rows.get(lead(now()).id)) { const l = lead(now()); rename(l, rows.get(l.id).name); return true; } return false; });

/* ---------- channels ---------- */

const CH = ["Red", "Green", "Blue"];
function chanPic(st, i, n) {
    const s = thumbSize(st, n), W = s[0], H = s[1];
    if (!app.tab.mini || app.tab.mini.st !== st || app.tab.mini.n !== n) { let d; try { d = O.look8(st, { x: 0, y: 0, w: st.w, h: st.h }, true); } catch (e) { d = null; } const o = new Uint8ClampedArray(W * H * 4); if (d) { const sw = Math.round(d.length / 4 / st.h) === st.w ? st.w : 0; if (sw) { for (let y = 0, p = 0; y < H; y++) { const v = Math.floor((y + 0.5) * st.h / H); for (let x = 0; x < W; x++, p += 4) { const q = (v * st.w + Math.floor((x + 0.5) * st.w / W)) * 4, a = d[q + 3] / 255; o[p] = 255 + (d[q] - 255) * a; o[p + 1] = 255 + (d[q + 1] - 255) * a; o[p + 2] = 255 + (d[q + 2] - 255) * a; o[p + 3] = 255; } } } } app.tab.mini = { st: st, n: n, d: o }; }
    const d = app.tab.mini.d;
    if (i < 0) { return canvasOf(new Uint8ClampedArray(d), W, H); }
    const o = new Uint8ClampedArray(d.length);
    for (let p = 0; p < d.length; p += 4) { o[p] = o[p + 1] = o[p + 2] = d[p + i]; o[p + 3] = 255; }
    return canvasOf(o, W, H);
}
function chanOptions(c) {
    const st = now();
    form(T("Channel Options"), [{ key: "name", label: T("Name:"), type: "text", value: c.name }, { key: "color", label: T("Color:"), type: "color", value: c.color || [255, 0, 0] }, { key: "a", label: T("Opacity:"), type: "slide", min: 0, max: 100, value: Math.round((c.a === undefined ? 0.5 : c.a) * 100), unit: "%" }], function (v) { commit("Channel Options", put(now(), { channels: st.channels.map(function (q) { return q.id === c.id ? Object.assign({}, q, { name: v.name || c.name, color: v.color, a: v.a / 100 }) : q; }) })); });
}
export function dropChannel(id) { const st = now(); commit("Delete Channel", put(st, { channels: st.channels.filter(function (q) { return q.id !== id; }), target: st.target === id ? "layer" : st.target, comp: st.target === id ? [true, true, true] : st.comp })); }
panel({
    id: "channels", name: "Channels", icon: "channels", on: "doc tab", calm: true, grow: true,
    menu: function () { const st = now(), c = st && st.channels.find(function (q) { return q.id === st.target; }); return [{ label: T("New Channel..."), off: !st, run: function () { addChannel(true); } }, { label: T("Duplicate Channel..."), off: !st, run: dupChannel }, { label: T("Delete Channel"), off: !c, run: function () { dropChannel(c.id); } }, { sep: 1 }, { label: T("Channel Options..."), off: !c, run: function () { chanOptions(c); } }, { sep: 1 }, item("chan2")]; },
    build: function (body) {
        body.classList.add("column");
        const list = el("div.llist"), foot = el("div.pfoot"), b = {}, add = function (k, pic, title, fn, d) { b[k] = iconBtn(pic, T(title), doing(fn)); if (d) { b[k].dataset.drop = d; } foot.appendChild(b[k]); };
        add("load", "selfrom", "Load channel as selection", function (e) { loadChan(now().target, opOf(e)); });
        add("save", "mask", "Save selection as channel", function () { saveSelection(0); });
        add("new", "newitem", "Create new channel", function (e) { addChannel(e.altKey); }, "new");
        add("trash", "trash", "Delete current channel", function () { const st = now(); if (typeof st.target === "number") { dropChannel(st.target); } else if (st.target === "mask") { askMask(); } }, "trash");
        body.append(list, foot);
        return function () {
            const st = now(), n = size() < 20 ? 20 : size();
            clear(list);
            b.load.disabled = !st; b.save.disabled = !st || !st.sel; b.new.disabled = !st; b.trash.disabled = !st || !(typeof st.target === "number" || (st.target === "mask"));
            if (!st) { return; }
            const line = function (o) {
                const r = el("div.lrow.crow" + (o.on ? ".on" : ""), el("button.leye" + (o.eye ? "" : ".hid"), { type: "button", tabindex: "-1", onclick: function (e) { e.stopPropagation(); o.see(); } }, o.eye ? icon("eye") : null), el("div.lmain", el("span.lthumb", o.pic), el("span.lname", o.name), el("span.lkey", o.key || "")));
                r.querySelector(".lmain").addEventListener("pointerdown", function (e) { if (e.button) { return; } if (e.ctrlKey || e.metaKey) { doing(o.load)(opOf(e)); return; } o.pick(e); });
                if (o.edit) { r.addEventListener("dblclick", o.edit); }
                if (o.menu) { r.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu(o.menu(), e.clientX, e.clientY); }); }
                list.appendChild(r);
            };
            const comp = st.comp, all = comp.every(Boolean), plain = typeof st.target !== "number", show1 = function (c, t) { const s = now(); swap(put(s, { comp: c, target: t === undefined ? (typeof s.target === "number" ? "layer" : s.target) : t })); };
            if (st.mode === "gray") { line({ name: T("Gray"), key: "Ctrl+2", pic: chanPic(st, -1, n), on: plain, eye: all, see: function () { show1(all ? [false, false, false] : [true, true, true], st.target); }, pick: function () { run("chan2"); }, load: function (op) { luminosity(-1, op); } }); } else {
                line({ name: "RGB", key: "Ctrl+2", pic: chanPic(st, -1, n), on: plain && all, eye: all, see: function () { show1([true, true, true], st.target); }, pick: function () { run("chan2"); }, load: function (op) { luminosity(-1, op); } });
                CH.forEach(function (c, i) { line({ name: T(c), key: "Ctrl+" + (i + 3), pic: chanPic(st, i, n), on: plain && comp[i], eye: comp[i], see: function () { const q = comp.slice(); q[i] = !q[i]; if (q.some(Boolean) || st.channels.some(function (z) { return z.on; })) { show1(q, st.target); } }, pick: function (e) { if (e.shiftKey && plain) { const q = comp.slice(); q[i] = !q[i]; if (q.some(Boolean)) { show1(q); } } else { run("chan" + (i + 3)); } }, load: function (op) { luminosity(i, op); } }); });
            }
            const l = lead(st);
            if (l && l.mask) { const m = l.mask, s = thumbSize(st, n), pk = app.tab.peek && app.tab.peek.id === l.id; line({ name: T("%1 Mask", l.name), key: "Ctrl+\\", pic: thumb(m.r, m.x, m.y, { x: 0, y: 0, w: st.w, h: st.h }, s[0], s[1]), on: st.target === "mask", eye: pk, see: function () { app.tab.peek = pk ? null : { id: l.id, veil: true }; redraw(); emit("doc", {}); }, pick: function () { choose([l.id], "mask"); }, load: function (op) { loadSelection(m.r, m.x, m.y, op); } }); }
            if (st.quick) { const s = thumbSize(st, n); line({ name: T("Quick Mask"), pic: thumb(st.quick, 0, 0, { x: 0, y: 0, w: st.w, h: st.h }, s[0], s[1]), on: true, eye: true, see: function () { return null; }, pick: function () { return null; }, load: function (op) { loadSelection(st.quick, 0, 0, op); } }); }
            st.channels.forEach(function (c, i) { const s = thumbSize(st, n); line({ name: c.name, key: i < 4 ? "Ctrl+" + (i + 6) : "", pic: thumb(c.r, 0, 0, { x: 0, y: 0, w: st.w, h: st.h }, s[0], s[1]), on: st.target === c.id, eye: c.on, see: function () { const q = now(); swap(put(q, { channels: q.channels.map(function (z) { return z.id === c.id ? Object.assign({}, z, { on: !z.on }) : z; }) })); }, pick: function () { pickChannel(c.id); }, load: function (op) { loadChan(c.id, op); }, edit: function () { chanOptions(c); }, menu: function () { pickChannel(c.id); return [{ label: T("Duplicate Channel..."), run: dupChannel }, { label: T("Delete Channel"), run: function () { dropChannel(c.id); } }, { label: T("Channel Options..."), run: function () { chanOptions(c); } }]; } }); });
        };
    }
});
export function pickChannel(id) { const s = now(); swap(put(s, { target: id, comp: [false, false, false], channels: s.channels.map(function (z) { return z.on === (z.id === id) ? z : Object.assign({}, z, { on: z.id === id }); }) })); }
function loadChan(t, op) { const st = now(), c = st.channels.find(function (q) { return q.id === t; }), l = lead(st); if (c) { loadSelection(c.r, 0, 0, op); } else if (t === "mask" && l && l.mask) { loadSelection(l.mask.r, l.mask.x, l.mask.y, op); } else { const i = st.comp.indexOf(true); luminosity(st.comp.every(Boolean) ? -1 : i, op); } }
function addChannel(asked) { const st = now(), c = newChannel(st), go = function (o) { const n = Object.assign(c, o, { on: true }); commit("New Channel", put(st, { channels: st.channels.map(function (q) { return q.on ? Object.assign({}, q, { on: false }) : q; }).concat([n]), target: n.id, comp: [false, false, false] })); }; if (!asked) { go(); return; } form(T("New Channel"), [{ key: "name", label: T("Name:"), type: "text", value: c.name }, { key: "color", label: T("Color:"), type: "color", value: [255, 0, 0] }, { key: "a", label: T("Opacity:"), type: "slide", min: 0, max: 100, value: 50, unit: "%" }], function (v) { go({ name: v.name || c.name, color: v.color, a: v.a / 100 }); }); }
function dupChannel() {
    const st = now(), c = st.channels.find(function (q) { return q.id === st.target; });
    let r = c && c.r, name = c ? c.name : "";
    if (!c) { const i = st.comp.indexOf(true), k = st.comp.every(Boolean) ? -1 : i, d = O.look8(st, { x: 0, y: 0, w: st.w, h: st.h }, true), m = new Uint8ClampedArray(st.w * st.h); for (let q = 0, p = 0; q < m.length; q++, p += 4) { const a = d[p + 3] / 255, v = k < 0 ? 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2] : d[p + k]; m[q] = 255 + (v - 255) * a; } r = Raster.fromRect(1, 255, 0, 0, st.w, st.h, m); name = k < 0 ? T("Gray") : T(CH[k]); }
    form(T("Duplicate Channel"), [{ key: "name", label: T("As:"), type: "text", value: T("%1 copy", name) }, { key: "inv", label: T("Invert"), type: "check", value: false }], function (v) { const n = newChannel(st, v.inv ? inverted(r) : r, v.name); n.on = true; commit("Duplicate Channel", put(st, { channels: st.channels.map(function (q) { return q.on ? Object.assign({}, q, { on: false }) : q; }).concat([n]), target: n.id, comp: [false, false, false] })); });
}
const inverted = function (r) { const q = r.map(function (d) { return d.map(function (v) { return 255 - v; }); }); q.fill = 255 - r.fill; return q; };
onKey(function (e, k) {
    const st = now(), m = /^Ctrl\+([6-9])$/.exec(k);
    if (m && st && st.channels[+m[1] - 6]) { pickChannel(st.channels[+m[1] - 6].id); return true; }
    const l = st && lead(st);
    if (k === "Ctrl+\\" && l && l.mask) { choose([l.id], st.target === "mask" ? "layer" : "mask"); return true; }
    if (k === "\\" && l && l.mask) { const t = app.tab; t.peek = t.peek ? null : { id: l.id, veil: true }; redraw(); emit("doc", {}); return true; }
    return false;
});

/* ---------- paths ---------- */

const pathOfNow = function () { const st = now(); return st && st.paths.find(function (q) { return q.id === st.path; }); };
function savePath(p) { form(T("Save Path"), [{ key: "name", label: T("Name:"), type: "text", value: T("Path %1", now().paths.filter(function (q) { return !q.work; }).length + 1) }], function (v) { const st = now(); commit("Save Path", put(st, { paths: st.paths.map(function (q) { return q.id === p.id ? Object.assign({}, q, { name: v.name || q.name, work: false }) : q; }) })); }); }
function pathSelDialog() { const a = activePath(now()); if (!a) { return; } form(T("Make Selection"), [{ key: "fea", label: T("Feather Radius:"), type: "num", value: 0, min: 0, max: 250, digits: 1, unit: "px" }, { key: "aa", label: T("Anti-aliased"), type: "check", value: true }, { key: "op", label: T("Operation:"), type: "pick", value: "new", options: [["new", T("New Selection")]].concat(now().sel ? [["add", T("Add to Selection")], ["sub", T("Subtract from Selection")], ["meet", T("Intersect with Selection")]] : []) }], function (v) { pathToSel(v.op, v.aa, v.fea); }); }
export async function pathToSel(op, aa, fea) { const a = activePath(now()); if (!a) { return; } const st = now(); let r = fillSubs(a.subs, { x: 0, y: 0, w: st.w, h: st.h }, aa === false, a.subs.inverse); if (fea) { r = (await import("../../core/select.js")).feather(r, st.w, st.h, fea); } loadSelection(r, 0, 0, op || "new", "Selection from Path"); swap(put(now(), { path: "none" })); }
app.pathToSel = pathToSel;
app.pathAction = pathAction;
async function fillPath(o) { const st = now(), a = activePath(st); if (!a) { return; } const r = fillSubs(a.subs, { x: 0, y: 0, w: st.w, h: st.h }, false, a.subs.inverse); app.onPath = r; try { if (o) { await O.fillArea(Object.assign({ sel: r }, o)); } else { await lazy("basic", "fillDialog", { sel: r, title: "Fill Path" }); } } finally { app.onPath = null; } }
export function pathAction(k, e) { doing(function () { if (k === "pathSel") { pathSelDialog(); } else if (k === "pathFill") { fillPath(e && e.quick ? { what: "fg" } : null); } else if (k === "pathStroke") { return import("../tools/paint.js").then(function (m) { return m.strokePathDialog(e && e.quick); }); } })(); }
panel({
    id: "paths", name: "Paths", icon: "paths", on: "doc tab", grow: true,
    menu: function () { const p = pathOfNow(), st = now(); return [{ label: T("New Path..."), off: !st, run: function () { newPath(true); } }, { label: T("Save Path..."), off: !(p && p.work), run: function () { savePath(p); } }, { label: T("Duplicate Path"), off: !p, run: function () { dupPath(p); } }, { label: T("Delete Path"), off: !p, run: function () { dropPath(p); } }, { sep: 1 }, { label: T("Make Work Path..."), off: !(st && st.sel), run: function () { makePath(); } }, { label: T("Make Selection..."), off: !(st && activePath(st)), run: function () { pathAction("pathSel"); } }, { label: T("Fill Path..."), off: !(st && activePath(st)), run: function () { pathAction("pathFill"); } }, { label: T("Stroke Path..."), off: !(st && activePath(st)), run: function () { pathAction("pathStroke"); } }]; },
    build: function (body) {
        body.classList.add("column");
        const list = el("div.llist"), foot = el("div.pfoot"), b = {}, add = function (k, pic, title, fn, d) { b[k] = iconBtn(pic, T(title), doing(fn)); if (d) { b[k].dataset.drop = d; } foot.appendChild(b[k]); };
        add("fill", "pathfill", "Fill path with foreground color", function (e) { pathAction("pathFill", { quick: !e.altKey }); });
        add("stroke", "pathstroke", "Stroke path with brush", function (e) { pathAction("pathStroke", { quick: !e.altKey }); });
        add("sel", "selfrom", "Load path as a selection", function (e) { if (e.altKey) { pathSelDialog(); } else { return pathToSel("new"); } });
        add("make", "pen", "Make work path from selection", function () { makePath(); });
        add("mask", "mask", "Add layer mask", function () { O.maskButton(false); });
        add("new", "newitem", "Create new path", function (e) { newPath(e.altKey); }, "new");
        add("trash", "trash", "Delete current path", function () { const p = pathOfNow(); if (p) { dropPath(p); } }, "trash");
        body.append(list, foot);
        list.addEventListener("pointerdown", function (e) { if (e.target === list && now()) { swap(put(now(), { path: "none" })); } });
        return function () {
            const st = now(), a = st && activePath(st), n = size() < 20 ? 20 : size();
            clear(list);
            b.fill.disabled = b.stroke.disabled = b.sel.disabled = !a; b.make.disabled = !st || !st.sel; b.mask.disabled = !st || !lead(st); b.new.disabled = !st; b.trash.disabled = !pathOfNow();
            if (!st) { return; }
            const line = function (name, subs, on1, it, pick, dbl, menu) { const nm = el("span.lname" + (it ? ".bg" : ""), name), r = el("div.lrow.prow2" + (on1 ? ".on" : ""), el("div.lmain", el("span.lthumb", pathPic(st, subs, n)), nm)); r.addEventListener("pointerdown", function (e) { if (e.button) { return; } if (e.ctrlKey || e.metaKey) { pick(); pathToSel(opOf(e)); return; } pick(); }); r.addEventListener("dblclick", function () { dbl(nm); }); r.addEventListener("contextmenu", function (e) { e.preventDefault(); pick(); showMenu(menu(), e.clientX, e.clientY); }); list.appendChild(r); };
            const more = function (p) { return function () { return [p ? { label: T("Duplicate Path"), run: function () { dupPath(p); } } : null, p ? { label: T("Delete Path"), run: function () { dropPath(p); } } : null, p ? { sep: 1 } : null, { label: T("Make Selection..."), run: function () { pathAction("pathSel"); } }, { label: T("Fill Path..."), run: function () { pathAction("pathFill"); } }, { label: T("Stroke Path..."), run: function () { pathAction("pathStroke"); } }].filter(Boolean); }; };
            st.paths.forEach(function (p) { line(p.work ? T("Work Path") : p.name, p.subs, st.path === p.id, p.work, function () { swap(put(now(), { path: p.id })); }, function (nm) { if (p.work) { savePath(p); } else { renamePath(p, nm); } }, more(p)); });
            const l = lead(st);
            if (l && l.vmask) { line(T("%1 Vector Mask", l.name), l.vmask.subs, a && a.kind === "vmask", true, function () { swap(put(now(), { path: null, target: "vmask" })); }, function () { return null; }, more(null)); } else if (l && l.kind === "shape") { line(T("%1 Shape Path", l.name), l.shape.subs.map(function (s) { return Object.assign({}, s, { pts: s.pts.map(function (q) { return Object.assign({}, q, { x: q.x + l.x, y: q.y + l.y, ax: q.ax + l.x, ay: q.ay + l.y, bx: q.bx + l.x, by: q.by + l.y }); }) }); }), a && a.kind === "shape", true, function () { swap(put(now(), { path: null, target: "layer" })); }, function () { return null; }, more(null)); }
        };
    }
});
function renamePath(p, span) { const i = el("input.field.lname-edit", { type: "text", value: p.name, spellcheck: "false" }); let over = false; const done = function (keep) { if (over) { return; } over = true; const v = i.value.trim(), st = now(); if (keep && v && v !== p.name) { commit("Rename Path", put(st, { paths: st.paths.map(function (q) { return q.id === p.id ? Object.assign({}, q, { name: v }) : q; }) })); } else { i.replaceWith(span); } }; span.replaceWith(i); i.focus(); i.select(); i.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") { done(true); } else if (e.key === "Escape") { done(false); } }); i.addEventListener("blur", function () { done(true); }); i.addEventListener("pointerdown", function (e) { e.stopPropagation(); }); }
function newPath(asked) { const st = now(), go = function (n) { const p = { id: newId(), name: n, subs: [], work: false }; commit("New Path", put(st, { paths: st.paths.concat([p]), path: p.id })); }, n = T("Path %1", st.paths.filter(function (q) { return !q.work; }).length + 1); if (asked) { form(T("New Path"), [{ key: "name", label: T("Name:"), type: "text", value: n }], function (v) { go(v.name || n); }); } else { go(n); } }
function dupPath(p) { const st = now(), n = Object.assign({}, p, { id: newId(), name: T("%1 copy", p.work ? T("Work Path") : p.name), work: false }); commit("Duplicate Path", put(st, { paths: st.paths.concat([n]), path: n.id })); }
function dropPath(p) { const st = now(); commit("Delete Path", put(st, { paths: st.paths.filter(function (q) { return q.id !== p.id; }), path: null })); }
