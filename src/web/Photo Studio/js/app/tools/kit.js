/*
    Photo Studio - what several tools share: fields of the options bar,
    snapping and dragging out a rectangle
*/

import { app, T, on, emit, setOpt, shown, now } from "../state.js";
import { el, numField, slideField, scrub, select, check, iconBtn, toggles, fmt, perUnit, lenText } from "../ui.js";
import { MODES } from "../../core/blend.js";
import { stage, reachOf, redraw } from "../stage.js";
import { walk, box, visible, ALL } from "../../core/model.js";

/* ---------- options bar; get() gives the option object of the tool ---------- */

export function label(text) { return el("span.opt-label", T(text)); }
export function num(b, get, k, o) {
    const f = Object.assign({ min: 0, max: 100, width: 50 }, o, { title: T(o.title || o.label || ""), value: get()[k], put: function (v) { setOpt(get(), k, v); } }), n = o.slide === false ? numField(f) : slideField(f);
    if (o.slide !== false) { n.field.style.width = f.width + "px"; }
    b.add(el("span.opt-pair", o.label ? scrub(T(o.label), o.slide === false ? n : n.field, o) : null, n));
    b.fresh(function () { n.set(get()[k]); if (o.off) { const v = !!o.off(); if (n.lock) { n.lock(v); } else { n.disabled = v; } } });
    return n;
}
export function yes(b, get, k, text, o) { const c = check(T(text), get()[k], function (v) { setOpt(get(), k, v); }); if (o && o.title) { c.title = T(o.title); } b.add(c); b.fresh(function () { c.set(get()[k]); if (o && o.off) { c.box.disabled = !!o.off(); } }); return c; }
export function choice(b, get, k, text, list, o) { const s = select(list.map(function (q) { return q && [q[0], T(q[1])]; }), get()[k], function (v) { setOpt(get(), k, v); }, T(o && o.title || text || "")); b.add(el("span.opt-pair", text ? label(text) : null, s)); b.fresh(function () { s.set(get()[k]); if (o && o.off) { s.disabled = !!o.off(); } }); return s; }
export function mode(b, get, extra) { const l = MODES.map(function (m) { return m && [m[0], m[1]]; }); if (extra) { l.splice(2, 0, ["behind", "Behind"], ["clear", "Clear"]); } return choice(b, get, "mode", "Mode:", l); }
export function kinds(b, get, k, list) { const t = toggles(list.map(function (q) { return [q[0], q[1], T(q[2])]; }), get()[k], function (v) { setOpt(get(), k, v); }); b.add(t); b.fresh(function () { t.set(get()[k]); }); return t; }
export function button(b, text, run, o) { const n = el("button.btn.small", { type: "button", title: o && o.title ? T(o.title) : null, onclick: function (e) { run(e); } }, T(text)); b.add(n); if (o && o.off) { b.fresh(function () { n.disabled = !!o.off(); }); } return n; }
export function flag(b, get, k, pic, title) { const n = iconBtn(pic, T(title), function () { setOpt(get(), k, !get()[k]); }); b.add(n); b.fresh(function () { n.classList.toggle("on", !!get()[k]); }); return n; }
// the round tick and cross at the end of the bar
export function finish(b, yes1, no) { b.end(iconBtn("cancel", T("Cancel") + " (Esc)", no, "no"), iconBtn("check", T("Commit") + " (Enter)", yes1, "ok")); }

/* ---------- snapping ---------- */

let lines = null;
// the places things snap to: { x: [[at, from, to]], y: [...] }
export function snapSpots(st, skip) {
    const p = app.prefs, s = { x: [], y: [] };
    if (!p.snap) { return s; }
    const add = function (b) { s.x.push([b.x, b.y, b.y + b.h], [b.x + b.w, b.y, b.y + b.h], [b.x + b.w / 2, b.y, b.y + b.h, 1]); s.y.push([b.y, b.x, b.x + b.w], [b.y + b.h, b.x, b.x + b.w], [b.y + b.h / 2, b.x, b.x + b.w, 1]); };
    if (p.snapTo.edges) { add({ x: 0, y: 0, w: st.w, h: st.h }); }
    if (p.snapTo.guides && p.guides) { st.guides.forEach(function (g) { s[g.v ? "x" : "y"].push([g.at, null]); }); }
    if (p.snapTo.sel && st.sel && !(skip && skip.sel)) { const b = st.sel.bounds(); if (b) { add(b); } }
    if (p.snapTo.layers && skip && skip.layers) { let n = 0; walk(st.layers, function (l) { if (n > 60 || skip.layers.includes(l.id) || !visible(st, l)) { return false; } if (l.kids || l.bg || l.kind === "adjust") { return true; } const b = box(l); if (b && b !== ALL && b.w < st.w * 3) { add(b); n++; } return true; }); }
    s.grid = p.snapTo.grid && p.grid ? p.gridEvery / Math.max(1, p.gridParts) : 0;
    return s;
}
// how far one of the values v has to go to meet a spot: { d, l }
function near(list, v, n, grid) {
    let r = null;
    v.forEach(function (x) { list.forEach(function (q) { const d = q[0] - x; if (Math.abs(d) <= n && (!r || Math.abs(d) < Math.abs(r.d))) { r = { d: d, l: q }; } }); });
    if (grid) { v.forEach(function (x) { const d = Math.round(x / grid) * grid - x; if (Math.abs(d) <= n && (!r || Math.abs(d) < Math.abs(r.d))) { r = { d: d, l: null }; } }); }
    return r;
}
// moves a box: gives the extra shift [dx, dy] and shows the lines
export function snapBox(spots, b, off, only) {
    lines = [];
    if (off) { stage.lines = null; return [0, 0]; }
    const n = reachOf(6), x = only === "y" ? null : near(spots.x, [b.x, b.x + b.w / 2, b.x + b.w], n, spots.grid), y = only === "x" ? null : near(spots.y, [b.y, b.y + b.h / 2, b.y + b.h], n, spots.grid), dx = x ? x.d : 0, dy = y ? y.d : 0;
    if (app.prefs.smart) {
        if (x && x.l && x.l[1] !== null) { lines.push([x.l[0], Math.min(x.l[1], b.y + dy), x.l[0], Math.max(x.l[2], b.y + b.h + dy)]); }
        if (y && y.l && y.l[1] !== null) { lines.push([Math.min(y.l[1], b.x + dx), y.l[0], Math.max(y.l[2], b.x + b.w + dx), y.l[0]]); }
    }
    stage.lines = lines.length ? lines : null;
    return [dx, dy];
}
export function snapPoint(spots, x, y, off) { if (off) { return [x, y]; } const n = reachOf(6), a = near(spots.x.filter(function (q) { return !q[3]; }), [x], n, spots.grid), b = near(spots.y.filter(function (q) { return !q[3]; }), [y], n, spots.grid); return [a ? x + a.d : x, b ? y + b.d : y]; }
export function noLines() { stage.lines = null; stage.hud = null; redraw("over"); }

/* ---------- a rectangle dragged out ---------- */

/*
    How a rectangle comes from two points. Shift keeps it square, Alt draws
    from the middle; both only count when pressed after the drag began (at
    the start they choose what happens to an existing selection). Space
    moves it.
*/
export class Dragger {
    constructor(p, spots, o) { this.o = o || {}; this.a = this.fix(spots, p); this.b = this.a.slice(); this.spots = spots; this.shift0 = !this.o.free && p.shift; this.alt0 = !this.o.free && p.alt; this.moved = false; this.p = p; }
    fix(spots, p) { const q = snapPoint(spots, p.x, p.y, p.ctrl); return this.o.whole === false ? q : [Math.round(q[0]), Math.round(q[1])]; }
    to(p) {
        if (!p.shift) { this.shift0 = false; }
        if (!p.alt) { this.alt0 = false; }
        const q = this.fix(this.spots, p);
        if (stage.keys.space) { const d = [q[0] - this.at[0], q[1] - this.at[1]]; this.a = [this.a[0] + d[0], this.a[1] + d[1]]; this.b = [this.b[0] + d[0], this.b[1] + d[1]]; } else { this.b = q; }
        this.at = q;
        if (Math.hypot(p.sx - this.p.sx, p.sy - this.p.sy) > 2) { this.moved = true; }
        return this.rect(p.shift && !this.shift0, p.alt && !this.alt0);
    }
    rect(square, mid) {
        const a = this.a, o = this.o;
        let w = this.b[0] - a[0], h = this.b[1] - a[1];
        const k = o.ratio || (square ? 1 : 0);
        if (o.size) { return { x: this.b[0], y: this.b[1], w: o.size[0], h: o.size[1] }; }
        if (k) { if (Math.abs(w) / k > Math.abs(h)) { h = Math.abs(w) / k * (h < 0 ? -1 : 1); } else { w = Math.abs(h) * k * (w < 0 ? -1 : 1); } if (o.whole !== false) { w = Math.round(w); h = Math.round(h); } }
        const x = mid ? a[0] - Math.abs(w) : Math.min(a[0], a[0] + w), y = mid ? a[1] - Math.abs(h) : Math.min(a[1], a[1] + h);
        return { x: x, y: y, w: Math.abs(w) * (mid ? 2 : 1), h: Math.abs(h) * (mid ? 2 : 1) };
    }
}
export function sizeHud(b) { const u = app.prefs.units, k = perUnit(u, shown().dpi), d = u === "px" ? 0 : 2, s = u === "pica" ? "pc" : u; stage.hud = [T("W:") + " " + fmt(b.w / k, d) + " " + s, T("H:") + " " + fmt(b.h / k, d) + " " + s]; }
// handles
// the arrow for a handle of a box: q are three corners on the screen (top left, top
// right, bottom left), h the handle as parts of width and height. A corner of a flat
// box has the same slanted arrow as one of a square.
const ARROWS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"];
export function handleArrow(q, h) {
    const way = function (a, b) { const x = b[0] - a[0], y = b[1] - a[1], n = Math.hypot(x, y) || 1; return [x / n, y / n]; }, u = way(q[0], q[1]), v = way(q[0], q[2]), x = Math.sign(h[0] - 0.5), y = Math.sign(h[1] - 0.5);
    const a = Math.round(Math.atan2(u[1] * x + v[1] * y, u[0] * x + v[0] * y) / (Math.PI / 4));
    return ARROWS[((a % 4) + 4) % 4];
}
export function knob(ctx, x, y, on1) { ctx.fillStyle = on1 ? "#333" : "#fff"; ctx.strokeStyle = on1 ? "#fff" : "#333"; ctx.lineWidth = 1; ctx.beginPath(); ctx.rect(Math.round(x) - 3.5, Math.round(y) - 3.5, 7, 7); ctx.fill(); ctx.stroke(); }
export { el, on, emit, now, lenText };
