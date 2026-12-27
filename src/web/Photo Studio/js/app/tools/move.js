/*
    Photo Studio - the Move tool: layers, selected pixels, copies with Alt,
    and which layer is under the pointer
*/

import { app, T, now, commit, live, swap, opt, setOpt, setTab } from "../state.js";
import { tool, tools } from "../bars.js";
import { iconBtn } from "../ui.js";
import { item, run } from "../commands.js";
import { stage, redraw } from "../stage.js";
import { yes, choice, snapSpots, snapBox, noLines, knob } from "./kit.js";
import { put, patch, find, walk, box, ALL, visible, pathOf, chosen, insert, copyLayer } from "../../core/model.js";
import { union, Raster, TS } from "../../core/raster.js";
import { lay } from "../../core/blend.js";
import * as O from "../ops.js";

const opts = function () { return opt("move", { auto: false, kind: "layer", box: false }); };

/* ---------- layers under the pointer ---------- */

function cover(l, x, y) {
    x = Math.floor(x); y = Math.floor(y);
    let a = 1;
    if (l.mask && l.mask.on) { a *= l.mask.r.pixel(x - l.mask.x, y - l.mask.y) / 255; }
    if (l.vmask && l.vmask.on !== false && l.vmask.r) { a *= l.vmask.r.pixel(x, y) / 255; }
    if (l.kind === "fill") { return a; }
    if (!l.r) { return 0; }
    return a * l.r.pixel(x - l.x, y - l.y)[3] / l.r.max;
}
// all layers with something at a place, from the top
export function layersAt(st, x, y) {
    const out = [];
    if (x < 0 || y < 0 || x >= st.w || y >= st.h) { return out; }
    walk(st.layers, function (l) { if (!l.on) { return false; } if (l.kids) { return !l.mask || !l.mask.on || cover(Object.assign({}, l, { kind: "fill" }), x, y) > 0.02; } if (l.kind !== "adjust" && l.op > 0.01 && cover(l, x, y) > 0.05) { out.push(l); } return true; });
    return out;
}
export function layerMenu(st, x, y) {
    const l = layersAt(st, x, y), done = new Set(), list = [];
    l.forEach(function (q) { list.push({ label: q.name, on: st.active.includes(q.id), run: function () { swap(put(now(), { active: [q.id], target: "layer" })); } }); pathOf(st, q.id).reverse().forEach(function (g) { if (!done.has(g.id)) { done.add(g.id); list.push({ label: g.name, icon: "folder", on: st.active.includes(g.id), run: function () { swap(put(now(), { active: [g.id], target: "layer" })); } }); } }); });
    return list;
}
function choosePointed(st, p, groups) {
    const l = layersAt(st, p.x, p.y)[0];
    if (!l) { return st; }
    const path = pathOf(st, l.id), q = groups && path.length ? path[0] : l;
    if (p.shift) { const on = st.active.includes(q.id); return put(st, { active: on ? st.active.filter(function (i) { return i !== q.id; }) : st.active.concat(q.id), target: "layer" }); }
    // a press on one of several chosen layers moves all of them
    if (st.active.includes(q.id) || path.some(function (g) { return st.active.includes(g.id); })) { return st; }
    return put(st, { active: [q.id], target: "layer" });
}

/* ---------- moving ---------- */

// b laid over a at dx, dy
export function stamp(a, b, dx, dy, lock) {
    const e = b.bounds(), r = a.edit();
    if (!e) { return a; }
    if (a.ch === 1) { const d = b.readRect(e.x, e.y, e.w, e.h), w = r.readRect(e.x + dx, e.y + dy, e.w, e.h); for (let i = 0; i < d.length; i++) { w[i] = Math.max(w[i], d[i]); } r.writeRect(e.x + dx, e.y + dy, e.w, e.h, w); return r; }
    Raster.cover(e.x + dx, e.y + dy, e.w, e.h, function (tx, ty, x0, y0, x1, y1) {
        const w = x1 - x0, h = y1 - y0, X = tx * TS + x0, Y = ty * TS + y0, s = b.readRect(X - dx, Y - dy, w, h), d = r.readRect(X, Y, w, h);
        lay(d, a.max, s, function () { return 1; }, "norm", lock);
        r.writeRect(X, Y, w, h, d);
    });
    return r;
}
/*
    Pixels lifted out of a layer with a selection. As long as nothing else
    happened they stay loose, so a second move does not cut again.
*/
export function lift(st, copy) {
    const f = app.tab.float;
    if (f && f.st === st && !copy) { return f; }
    const t = O.target(st), b = O.pick(t.r, t.x, t.y, st.sel);
    if (b.empty) { O.stop("The selected area is empty."); }
    return { id: t.l ? t.l.id : 0, t: t, base: copy ? t.r : O.erase(st, t), r: b, x: 0, y: 0, sel: st.sel, copy: copy };
}
// the state with the loose pixels at x, y; showing only lays them over the layer
export function drop(st, f, x, y, showing) {
    const s = put(st, { sel: f.sel.shifted(x - f.x0, y - f.y0) }), t = f.t;
    if (showing && t.kind === "layer") { return patch(s, f.id, { r: f.base, over: { r: f.r, x: x, y: y } }); }
    return t.set(stamp(f.base, f.r, x - t.x, y - t.y, t.l && t.l.lock && t.l.lock.alpha), s);
}
let d = null;
function begin(p) {
    let st = now();
    const o = opts(), auto = !stage.temp && p.ctrl !== !!o.auto;
    if (st.sel) { const f = lift(st, p.alt); if (f.x0 === undefined) { f.x0 = f.y0 = 0; f.base0 = f.sel; } return { kind: "float", st: st, f: f, x: f.x, y: f.y, box: st.sel.bounds(), label: p.alt ? "Duplicate" : "Move" }; }
    const was = st;
    if (auto) { st = choosePointed(st, p, o.kind === "group"); }
    if (st !== was) { swap(st); }
    if (st.target === "mask") { const l = find(st, st.active[st.active.length - 1]); if (l && l.mask && !l.mask.link) { return { kind: "mask", st: st, l: l, box: null, label: "Move" }; } }
    let l = O.linked(st);
    const m = O.movable(st, l);
    if (!l.length) { return null; }
    if (!m.length) { return { kind: "stuck", why: l[0].bg ? "The Background layer cannot be moved. Double-click it in the Layers panel to turn it into a normal layer." : "The layer is locked." }; }
    l = m;
    if (p.alt) { let s = st; const ids = []; l.forEach(function (q) { const c = copyLayer(q, T("%1 copy", q.name)); ids.push(c.id); s = insert(s, c, q.id); }); st = put(s, { active: ids }); l = ids.map(function (i) { return find(st, i); }); }
    return { kind: "layers", st: st, l: l, box: l.reduce(function (a, q) { const b = box(q); return b && b !== ALL ? union(a, b) : a; }, null), label: p.alt ? "Duplicate Layer" : "Move", copy: p.alt };
}
function shift(p) {
    let dx = Math.round(p.x - d.p.x), dy = Math.round(p.y - d.p.y), only = null;
    if (p.shift && !d.shift) { const a = Math.abs(dx), b = Math.abs(dy); if (a > b * 2.4) { dy = 0; only = "x"; } else if (b > a * 2.4) { dx = 0; only = "y"; } else { const n = Math.max(a, b); dx = n * (dx < 0 ? -1 : 1); dy = n * (dy < 0 ? -1 : 1); only = "both"; } }
    if (!p.shift) { d.shift = false; }
    if (d.g.box && only !== "both") { const s = snapBox(d.spots, { x: d.g.box.x + dx, y: d.g.box.y + dy, w: d.g.box.w, h: d.g.box.h }, p.ctrl && !stage.temp, only); dx += Math.round(s[0]); dy += Math.round(s[1]); }
    return [dx, dy];
}
function result(g, dx, dy, showing) {
    if (g.kind === "float") { return drop(g.st, g.f, g.x + dx, g.y + dy, showing); }
    if (g.kind === "mask") { return patch(g.st, g.l.id, { mask: Object.assign({}, g.l.mask, { x: g.l.mask.x + dx, y: g.l.mask.y + dy }) }); }
    return O.moveIn(g.st, g.l, dx, dy);
}
export function nudge(dx, dy, copy) {
    const st = now();
    if (st.sel && st.layers.length) { const f = lift(st, copy); if (f.x0 === undefined) { f.x0 = f.y0 = 0; } keepLoose(st, f, f.x + dx, f.y + dy, copy ? "Duplicate" : "Nudge", "nudge"); return; }
    O.nudge(dx, dy, copy);
}
function keepLoose(st, f, x, y, label, join) {
    const s = drop(st, f, x, y);
    commit(label, s, { join: join });
    app.tab.float = Object.assign({}, f, { st: s, x: x, y: y });
}

tool({
    id: "move", name: "Move Tool", icon: "move", hint: "Drag to move layers or the selected pixels, with Alt a copy. Hold Ctrl to use it from any other tool.", opts: null, modes: false,
    cursor: function (p) { return !d && opts().box && app.tool === this && app.overBox && app.overBox(p) || (d ? "icon:move,3,2" : stage.keys.alt ? "copy" : "icon:move,3,2"); },
    down: function (p) {
        const g = begin(p);
        if (!g) { return; }
        if (g.kind === "stuck") { d = { stuck: g.why, p: p }; return; }
        d = { p: p, g: g, shift: p.shift, spots: snapSpots(g.st, { sel: g.kind === "float", layers: g.kind === "layers" ? g.l.map(function (l) { return l.id; }) : [] }), dx: 0, dy: 0 };
    },
    move: function (p) {
        if (!d) { return; }
        if (!d.far && Math.hypot(p.sx - d.p.sx, p.sy - d.p.sy) < 3) { return; }
        d.far = true;
        if (d.stuck) { const w = d.stuck; d = null; O.stop(w); }
        const s = shift(p);
        d.dx = s[0]; d.dy = s[1];
        stage.hud = ["\u2192: " + s[0] + " px", "\u2193: " + s[1] + " px"];
        live(result(d.g, d.dx, d.dy, true));
    },
    up: function (p) {
        const q = d;
        d = null;
        noLines();
        if (!q || !q.far) { live(null); return; }
        // onto the tab of another document: a copy there
        const at = document.elementFromPoint(p.e.clientX, p.e.clientY), tab = at && at.closest && at.closest(".tab");
        if (tab && q.g.kind === "layers") { const i = Array.from(tab.parentNode.children).indexOf(tab), t = app.tabs[i]; live(null); if (t && t !== app.tab) { O.copyTo(q.g.l, t); setTab(t); } return; }
        if (!q.dx && !q.dy) { live(null); return; }
        if (q.g.kind === "float") { keepLoose(q.g.st, q.g.f, q.g.x + q.dx, q.g.y + q.dy, q.g.label); } else { commit(q.g.label, result(q.g, q.dx, q.dy)); }
    },
    abort: function () { d = null; live(null); noLines(); },
    key: function (e, k) {
        if (k === "Escape" && d) { this.abort(); return true; }
        const m = /^(?:Ctrl\+)?(Alt\+)?(Shift\+)?Arrow(Left|Right|Up|Down)$/.exec(k);
        if (!m) { return false; }
        const n = m[2] ? 10 : 1, dir = { Left: [-n, 0], Right: [n, 0], Up: [0, -n], Down: [0, n] }[m[3]];
        try { nudge(dir[0], dir[1], !!m[1] && !e.repeat); } catch (x) { if (!x.quiet) { throw x; } }
        return true;
    },
    menu: function (p) { const st = now(), l = layerMenu(st, p.x, p.y); return l.length ? l : [{ label: T("No layer here"), off: true }]; },
    draw: function (c, s, st) {
        if (!opts().box || d || !st.active.length || (app.tool !== this)) { return; }
        const b = chosen(st).reduce(function (a, q) { const e = !q.bg && box(q); return e && e !== ALL ? union(a, e) : a; }, null);
        if (!b) { return; }
        const q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(function (k) { return s(b.x + b.w * k[0], b.y + b.h * k[1]); });
        c.strokeStyle = "rgba(0,0,0,.55)"; c.beginPath(); q.forEach(function (e, i) { c[i ? "lineTo" : "moveTo"](Math.round(e[0]) + 0.5, Math.round(e[1]) + 0.5); }); c.closePath(); c.stroke(); c.strokeStyle = "#ddd"; c.setLineDash([3, 3]); c.stroke(); c.setLineDash([]);
        for (let i = 0; i < 4; i++) { const a = q[i], e = q[(i + 1) % 4]; knob(c, a[0], a[1]); knob(c, (a[0] + e[0]) / 2, (a[1] + e[1]) / 2); }
    },
    bar: function (b) {
        yes(b, opts, "auto", "Auto-Select:", { title: "A press chooses the layer under the pointer. Ctrl switches this for one press." });
        choice(b, opts, "kind", "", [["group", "Group"], ["layer", "Layer"]], { title: "What a press chooses" });
        yes(b, opts, "box", "Show Transform Controls");
        b.sep();
        const btn = function (pic, id) { const n = iconBtn(pic, item(id).label, function () { run(id); }); b.add(n); b.fresh(function () { n.disabled = item(id).off(); }); };
        [["atop", "align:top"], ["avcenter", "align:middle"], ["abottom", "align:bottom"], ["aleft", "align:left"], ["ahcenter", "align:center"], ["aright", "align:right"]].forEach(function (q) { btn(q[0], q[1]); });
        b.sep();
        [["dtop", "dist:top"], ["dvc", "dist:middle"], ["dbottom", "dist:bottom"], ["dleft", "dist:left"], ["dhc", "dist:center"], ["dright", "dist:right"]].forEach(function (q) { btn(q[0], q[1]); });
    }
});
// the handles of Show Transform Controls start a transformation
const mv = tools().move, own = { down: mv.down, move: mv.move, up: mv.up };
let given = false;
mv.down = function (p, e) { given = app.tool === mv && opts().box && !!app.grabBox && app.grabBox(p, e); if (!given) { own.down.call(mv, p, e); } };
["move", "up"].forEach(function (k) { mv[k] = function (p, e) { if (given) { tools().xform[k](p, e); if (k === "up") { given = false; } } else { own[k].call(mv, p, e); } }; });
export { visible, setOpt, redraw };
