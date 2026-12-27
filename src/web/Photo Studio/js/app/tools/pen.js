/*
    Photo Studio - Pen, Freeform Pen, Add, Delete and Convert Point, Path
    Selection and Direct Selection

    pick holds what is chosen on the active path: "sub,point" for anchors, a
    number for whole parts. It is tied to the path it belongs to and empty as
    soon as another one is active.
*/

import { app, T, now, live, commit, opt, on, swap } from "../state.js";
import { tool } from "../bars.js";
import { iconBtn } from "../ui.js";
import { stage, toScreen, redraw, reachOf, addExtra } from "../stage.js";
import { num, yes, snapSpots, snapPoint, noLines } from "./kit.js";
import { put, box, visible, walk, lead, ALL } from "../../core/model.js";
import * as P from "../../core/path.js";
import { active, addSubs } from "../paths.js";
import { shapeBar, place, look, withInv } from "./shape.js";
import { item, run } from "../commands.js";
import { flowEdge } from "./wire.js";
import * as O from "../ops.js";

let pick = { key: "", pts: new Set(), subs: new Set() }, draw = null;
const keyOf = function (a) { return a ? app.tab.id + ":" + a.kind + ":" + (a.id || (a.l && a.l.id)) : ""; };
const mine = function (a) { const k = keyOf(a); if (pick.key !== k) { pick = { key: k, pts: new Set(), subs: new Set() }; } return pick; };
app.pathParts = function (a) { const p = mine(a); return Array.from(p.subs); };
const penTool = function () { const t = app.tool; return t && /^(pen|freepen|addpoint|delpoint|convert|pathsel|direct|rect|roundrect|ellipse|polygon|line|shape)$/.test(t.id); };
const near = function (x, y, p, n) { const s = toScreen(x, y); return Math.hypot(s[0] - p.sx, s[1] - p.sy) < (n || 7); };
// what lies under the pointer: { k: "pt" | "a" | "b" | "seg" | "in", s, i, t }
function hit(a, p, handles) {
    if (!a) { return null; }
    const sel = mine(a);
    if (handles) { for (let s = 0; s < a.subs.length; s++) { const l = a.subs[s].pts; for (let i = 0; i < l.length; i++) { if (!shows(a, sel, s, i)) { continue; } const q = l[i]; if ((q.ax !== q.x || q.ay !== q.y) && near(q.ax, q.ay, p, 6)) { return { k: "a", s: s, i: i }; } if ((q.bx !== q.x || q.by !== q.y) && near(q.bx, q.by, p, 6)) { return { k: "b", s: s, i: i }; } } } }
    for (let s = a.subs.length - 1; s >= 0; s--) { const l = a.subs[s].pts; for (let i = l.length - 1; i >= 0; i--) { if (near(l[i].x, l[i].y, p)) { return { k: "pt", s: s, i: i }; } } }
    const n = P.nearest(a.subs, p.x, p.y);
    if (n && n.d < reachOf(6)) { return { k: "seg", s: a.subs.indexOf(n.s), i: n.i, t: n.t }; }
    for (let s = a.subs.length - 1; s >= 0; s--) { if (within(a.subs[s], p.x, p.y)) { return { k: "in", s: s }; } }
    return null;
}
function within(s, x, y) { const l = P.flatten(s, 4); let r = false; for (let i = 0, j = l.length - 1; i < l.length; j = i++) { if ((l[i][1] > y) !== (l[j][1] > y) && x < (l[j][0] - l[i][0]) * (y - l[i][1]) / (l[j][1] - l[i][1]) + l[i][0]) { r = !r; } } return r; }
// handles show at chosen anchors and at their neighbours
function shows(a, sel, s, i) { const n = a.subs[s].pts.length, h = function (j) { return sel.pts.has(s + "," + ((j + n) % n)); }; return h(i) || h(i - 1) || h(i + 1) || (draw && draw.s === s && i >= n - 2); }
const edit = function (a, s, fn) { return withInv(a.subs.map(function (q, i) { return i === s ? fn(q) : q; }), a.subs); };
const ptAt = function (s, i, fn) { return Object.assign({}, s, { pts: s.pts.map(function (q, j) { return j === i ? fn(q) : q; }) }); };
const shift = function (q, dx, dy) { return Object.assign({}, q, { x: q.x + dx, y: q.y + dy, ax: q.ax + dx, ay: q.ay + dy, bx: q.bx + dx, by: q.by + dy }); };
const step = function (o, p) { let x = p.x, y = p.y; if (p.shift) { const a = Math.round(Math.atan2(y - o[1], x - o[0]) / (Math.PI / 4)) * Math.PI / 4, l = Math.hypot(x - o[0], y - o[1]); x = o[0] + Math.cos(a) * l; y = o[1] + Math.sin(a) * l; } return [x, y]; };

/* ---------- pen ---------- */

const penOpt = function () { return opt("pen", { auto: true, band: false }); };
// the part that is still being drawn, if it is still there
function going(st) { const a = draw && active(st); if (!a || keyOf(a) !== draw.key || !a.subs[draw.s] || a.subs[draw.s].closed) { draw = null; return null; } return a; }
export function endPath() { if (draw) { draw = null; redraw("over"); return true; } return false; }
let g = null, end = null;
const spotsOf = function () { return snapSpots(now(), { layers: [] }); };
tool({
    id: "pen", name: "Pen Tool", icon: "pen", opts: penOpt, fine: true, hint: "Click for corners, drag for curves. Click the first point to close the path; Enter ends an open one.",
    temp: function (k) { return k.ctrl ? "direct" : k.alt && !g ? "convert" : null; },
    cursor: function (p) {
        const st = now(), a = st && active(st), d = draw && going(st), h = a && !g ? hit(a, p) : null;
        if (d && h && h.k === "pt" && h.s === draw.s && h.i === 0 && d.subs[draw.s].pts.length > 1) { return "icon:penclose,3,2"; }
        if (d && h && h.k === "pt" && h.s === draw.s && h.i === d.subs[draw.s].pts.length - 1) { return "icon:convert,3,2"; }
        if (!d && h && h.k === "pt" && ends(a, h)) { return "icon:pen,3,2"; }
        if (penOpt().auto && h && h.k === "pt") { return "icon:delpoint,3,2"; }
        if (penOpt().auto && h && h.k === "seg") { return "icon:addpoint,3,2"; }
        return "icon:pen,3,2";
    },
    down: function (p) {
        const st = now(), a = active(st), d = draw && going(st), h = a ? hit(a, p) : null, q = snapPoint(spotsOf(), p.x, p.y, p.ctrl);
        if (d) {
            const s = d.subs[draw.s], n = s.pts.length;
            if (h && h.k === "pt" && h.s === draw.s && h.i === 0 && n > 1) { g = { a: d, s: draw.s, i: 0, close: true, subs: edit(d, draw.s, function (z) { return Object.assign({}, z, { closed: true }); }), p: p, at: [s.pts[0].x, s.pts[0].y] }; draw = null; live(d.set(g.subs)); return; }
            if (h && h.k === "pt" && h.s === draw.s && h.i === n - 1) { g = { a: d, s: draw.s, i: n - 1, p: p, at: [s.pts[n - 1].x, s.pts[n - 1].y], last: true, subs: edit(d, draw.s, function (z) { return ptAt(z, n - 1, function (v) { return Object.assign({}, v, { bx: v.x, by: v.y, smooth: false }); }); }) }; live(d.set(g.subs)); return; }
            if (!(penOpt().auto && h && h.k === "pt" && h.s === draw.s)) { let c = q; if (p.shift) { c = step([s.pts[n - 1].x, s.pts[n - 1].y], p); } g = { a: d, s: draw.s, i: n, p: p, at: c, subs: edit(d, draw.s, function (z) { return Object.assign({}, z, { pts: z.pts.concat([P.pt(c[0], c[1])]) }); }) }; live(d.set(g.subs)); return; }
        }
        if (a && h && h.k === "pt" && !d && ends(a, h)) {
            // goes on at the end of an open path
            let subs = a.subs;
            if (h.i === 0) { subs = edit(a, h.s, function (z) { return Object.assign({}, z, { pts: z.pts.slice().reverse().map(function (v) { return Object.assign({}, v, { ax: v.bx, ay: v.by, bx: v.ax, by: v.ay }); }) }); }); }
            draw = { key: keyOf(a), s: h.s };
            const n = subs[h.s].pts.length - 1;
            g = { a: a, s: h.s, i: n, p: p, at: [subs[h.s].pts[n].x, subs[h.s].pts[n].y], last: true, subs: subs };
            live(a.set(subs));
            return;
        }
        if (penOpt().auto && a && h && h.k === "pt") { delPoint(a, h); return; }
        if (penOpt().auto && a && h && h.k === "seg") { addPoint(a, h); g = null; return; }
        // a new part
        const first = P.sub([P.pt(q[0], q[1])], false), o = look(), how = o.how === "pixels" ? "shape" : o.how;
        let s2;
        if (how === "path") { s2 = a && a.kind === "path" ? a.set(withInv(a.subs.concat([Object.assign(first, { op: o.op === "new" ? "add" : o.op })]), a.subs)) : addSubs(st, [first], true); } else { s2 = place(st, [first], "Shape"); }
        const b = active(s2);
        g = { a: b, s: b.subs.length - 1, i: 0, p: p, at: q, subs: b.subs, base: s2, begin: true };
        live(s2);
    },
    move: function (p) {
        if (!g) { return; }
        if (!g.moved && Math.hypot(p.sx - g.p.sx, p.sy - g.p.sy) < 3) { return; }
        g.moved = true;
        const at = g.at, q = step(at, p), one = p.alt && !g.close || g.last;
        // the space bar moves the anchor instead
        if (stage.keys.space) { const l = g.prev || q, dx = q[0] - l[0], dy = q[1] - l[1]; g.at = [at[0] + dx, at[1] + dy]; }
        g.prev = q;
        const A = g.at;
        g.subs = edit({ subs: g.subs }, g.s, function (z) { return ptAt(z, g.i, function (v) { const w = { x: A[0], y: A[1], bx: q[0], by: q[1], ax: one ? v.ax : 2 * A[0] - q[0], ay: one ? v.ay : 2 * A[1] - q[1] }; if (g.close) { w.bx = v.bx; w.by = v.by; w.ax = 2 * A[0] - q[0]; w.ay = 2 * A[1] - q[1]; if (!p.alt) { w.bx = q[0]; w.by = q[1]; } } return P.pt(w.x, w.y, w.ax, w.ay, w.bx, w.by); }); });
        if (g.a.subs.inverse) { g.subs.inverse = true; }
        live(g.a.set(g.subs, g.base));
    },
    up: function () {
        const q = g;
        g = null;
        if (!q) { return; }
        const st = q.a.set(q.subs, q.base);
        commit(q.begin && look().how !== "path" ? "New Shape Layer" : q.close ? "Close Path" : "Pen Tool", st);
        const a = active(now());
        if (a && !q.close) { draw = { key: keyOf(a), s: q.s }; }
        mine(a).pts.clear();
    },
    hover: function (p) { if (draw) { end = penOpt().band ? step(lastOf(), p) : null; if (end) { redraw("over"); } } },
    abort: function () { g = null; live(null); },
    leave: function () { g = null; end = null; }, twice: endPath,
    key: function (e, k) { if (k === "Enter" || k === "Escape") { if (endPath()) { end = null; return true; } const st = now(); if (st.path !== "none" && active(st)) { swap(put(st, { path: "none" })); return true; } return false; } return pathKeys(e, k); },
    menu: pathMenu,
    draw: function (c, s) { if (draw && end && penOpt().band && now()) { const a = going(now()); if (!a) { return; } const l = a.subs[draw.s].pts, q = l[l.length - 1], o = new Path2D(); P.trace([P.sub([q, P.pt(end[0], end[1])], false)].map(function (z) { return P.mapSubs([z], function (x, y) { return s(x, y); })[0]; }), o); c.lineWidth = 1; c.strokeStyle = "#3b8ee8"; c.stroke(o); } },
    bar: function (b) { shapeBar(b, false); b.sep(); yes(b, penOpt, "auto", "Auto Add/Delete", { title: "Adds and removes points on the path under the pointer" }); yes(b, penOpt, "band", "Rubber Band", { title: "Shows the next piece while the pointer moves" }); }
});
const lastOf = function () { const a = going(now()); if (!a) { return [0, 0]; } const l = a.subs[draw.s].pts, q = l[l.length - 1]; return [q.x, q.y]; };
const ends = function (a, h) { const s = a.subs[h.s]; return !s.closed && s.pts.length > 0 && (h.i === 0 || h.i === s.pts.length - 1); };
function addPoint(a, h) { commit("Add Anchor Point", a.set(edit(a, h.s, function (s) { return P.split(s, h.i, h.t); }))); mine(a).pts = new Set([h.s + "," + (h.i + 1)]); }
function delPoint(a, h) {
    const s = a.subs[h.s], n = s.pts.length;
    if (n < 2) { dropSubs(a, [h.s], "Delete Path"); return; }
    commit("Delete Anchor Point", a.set(edit(a, h.s, function (q) { return Object.assign({}, q, { pts: q.pts.filter(function (z, i) { return i !== h.i; }) }); })));
    mine(a).pts.clear();
}
function dropSubs(a, l, name) {
    const left = withInv(a.subs.filter(function (q, i) { return !l.includes(i); }), a.subs), st = now();
    mine(a).subs.clear(); mine(a).pts.clear();
    if (!left.length) {
        if (a.kind === "path") { commit(name, put(st, { paths: st.paths.filter(function (q) { return q.id !== a.id; }), path: null })); return; }
        if (a.kind === "shape") { O.deleteLayers([a.l.id]); return; }
        O.removeVmask(false);
        return;
    }
    commit(name, a.set(left));
}

/* ---------- freeform pen ---------- */

(function () {
    const get = function () { return opt("freepen", { fit: 2, mag: false }); };
    let f = null;
    tool({
        id: "freepen", name: "Freeform Pen Tool", icon: "freepen", opts: get, cursor: "icon:freepen,3,2", fine: true, temp: function (k) { return k.ctrl ? "direct" : null; }, hint: "Draw freely; the points are set for you.",
        down: function (p) { const st = now(); f = { pts: [[p.x, p.y]], edge: get().mag ? flowEdge(st, O.look8(st, O.canvasBox(st), true)) : null }; if (f.edge) { f.pts = [f.edge.near(p.x, p.y, 10, 10)]; } },
        move: function (p, e, l) { if (!f) { return; } if (f.edge) { const a = f.pts[f.pts.length - 1]; if (Math.hypot(p.x - a[0], p.y - a[1]) > 8) { f.pts = f.pts.concat(f.edge.line(a, f.edge.near(p.x, p.y, 10, 10))); } } else { l.forEach(function (q) { f.pts.push([q.x, q.y]); }); } redraw("over"); },
        up: function () { const q = f; f = null; if (!q || q.pts.length < 3) { redraw("over"); return; } const s = P.fit(q.pts, get().fit * Math.max(0.5, reachOf(1)) * 0.8); if (look().how !== "path") { s.closed = true; } commit("Freeform Pen", place(now(), [s], "Shape")); },
        abort: function () { f = null; redraw("over"); }, key: pathKeys, menu: pathMenu,
        draw: function (c, s) { if (f) { c.lineWidth = 1; c.strokeStyle = "#3b8ee8"; c.beginPath(); f.pts.forEach(function (q, i) { const a = s(q[0], q[1]); c[i ? "lineTo" : "moveTo"](a[0], a[1]); }); c.stroke(); } },
        bar: function (b) { shapeBar(b, false); b.sep(); num(b, get, "fit", { label: "Curve Fit:", min: 0.5, max: 10, digits: 1, unit: "px", slide: false, title: "Higher values set fewer points" }); yes(b, get, "mag", "Magnetic", { title: "Follows edges in the image" }); }
    });
})();
["addpoint", "delpoint", "convert"].forEach(function (id) {
    let c = null;
    tool({
        id: id, name: { addpoint: "Add Anchor Point Tool", delpoint: "Delete Anchor Point Tool", convert: "Convert Point Tool" }[id], icon: id, opts: penOpt, fine: true, temp: function (k) { return k.ctrl ? "direct" : null; }, hint: { addpoint: "Click on a path to add a point.", delpoint: "Click a point to take it away.", convert: "Click a point for a corner, drag from it for a curve. Dragging one handle breaks it from the other." }[id],
        cursor: function (p) { const a = now() && active(now()), h = a && hit(a, p, id === "convert"); return !h || h.k === "in" ? "icon:direct,4,3" : id === "addpoint" && h.k !== "seg" ? "icon:direct,4,3" : "icon:" + id + ",3,2"; },
        down: function (p) {
            const a = active(now()), h = a && hit(a, p, id === "convert");
            if (!h) { return; }
            if (id === "addpoint") { if (h.k === "seg") { addPoint(a, h); } return; }
            if (id === "delpoint") { if (h.k === "pt") { delPoint(a, h); } return; }
            if (h.k === "pt") { c = { a: a, h: h, p: p, subs: edit(a, h.s, function (s) { return ptAt(s, h.i, function (q) { return P.pt(q.x, q.y); }); }) }; mine(a).pts = new Set([h.s + "," + h.i]); live(a.set(c.subs)); } else if (h.k === "a" || h.k === "b") { c = { a: a, h: h, p: p, subs: a.subs }; }
        },
        move: function (p) {
            if (!c) { return; }
            const h = c.h;
            c.subs = edit(c.a, h.s, function (s) { return ptAt(s, h.i, function (q) { const d = step([q.x, q.y], p); if (h.k === "pt") { return Math.hypot(p.sx - c.p.sx, p.sy - c.p.sy) < 3 ? P.pt(q.x, q.y) : P.pt(q.x, q.y, 2 * q.x - d[0], 2 * q.y - d[1], d[0], d[1]); } return Object.assign(h.k === "a" ? P.pt(q.x, q.y, d[0], d[1], q.bx, q.by) : P.pt(q.x, q.y, q.ax, q.ay, d[0], d[1]), { smooth: false }); }); });
            live(c.a.set(c.subs));
        },
        up: function () { const q = c; c = null; if (q) { commit("Convert Point", q.a.set(q.subs)); } }, abort: function () { c = null; live(null); },
        key: pathKeys, menu: pathMenu, bar: function (b) { shapeBar(b, false); }
    });
});

/* ---------- choosing and moving ---------- */

function pathMenu() {
    const st = now(), a = active(st);
    if (!a) { return null; }
    const p = mine(a);
    return [{ label: T("Delete Anchor Point"), off: p.pts.size !== 1, run: function () { const q = Array.from(p.pts)[0].split(","); delPoint(a, { s: +q[0], i: +q[1] }); } }, { label: T("Delete Path"), run: function () { dropSubs(a, p.subs.size ? Array.from(p.subs) : a.subs.map(function (q, i) { return i; }), "Delete Path"); } }, { sep: 1 }, { label: T("Create Vector Mask"), off: a.kind !== "path" || !lead(st) || !!lead(st).vmask || !!lead(st).bg, run: function () { O.addVmask("path"); } }, item("defineShape"), { sep: 1 }, { label: T("Make Selection..."), run: function () { app.pathAction("pathSel"); } }, { label: T("Fill Path..."), off: a.kind !== "path", run: function () { app.pathAction("pathFill"); } }, { label: T("Stroke Path..."), off: a.kind !== "path", run: function () { app.pathAction("pathStroke"); } }, { sep: 1 }, item("freeTransform")];
}
function pathKeys(e, k) {
    const st = now(), a = active(st), sel = a && mine(a);
    if (!a) { return false; }
    if (k === "Delete") {
        if (sel.subs.size) { dropSubs(a, Array.from(sel.subs), "Delete Path"); return true; }
        if (sel.pts.size) {
            // the pieces at chosen anchors go, the rest stays open
            const by = {};
            sel.pts.forEach(function (q) { const v = q.split(","); (by[v[0]] = by[v[0]] || []).push(+v[1]); });
            const out = [];
            a.subs.forEach(function (s, i) { if (!by[i]) { out.push(s); return; } const n = s.pts.length, gone = by[i]; let part = [], first = s.closed ? gone[0] + 1 : 0; for (let j = 0; j < n; j++) { const at = (first + j) % n; if (gone.includes(at)) { if (part.length > 1) { out.push(Object.assign({}, s, { closed: false, pts: part })); } part = []; } else { part.push(s.pts[at]); } } if (part.length > 1) { out.push(Object.assign({}, s, { closed: false, pts: part })); } });
            sel.pts.clear();
            if (!out.length) { dropSubs(a, a.subs.map(function (q, i) { return i; }), "Delete Path"); } else { commit("Delete Anchor Point", a.set(withInv(out, a.subs))); }
            return true;
        }
        // nothing chosen: Delete takes the last point, or the whole path
        if (draw && going(st)) { const s = a.subs[draw.s]; delPoint(a, { s: draw.s, i: s.pts.length - 1 }); return true; }
        if (a.kind === "path") { dropSubs(a, a.subs.map(function (q, i) { return i; }), "Delete Path"); return true; }
        return false;
    }
    const m = /^(Shift\+)?Arrow(Left|Right|Up|Down)$/.exec(k);
    if (m && (sel.pts.size || sel.subs.size)) { const n = m[1] ? 10 : 1; commit("Nudge Path", a.set(movedBy(a, sel, { Left: -n, Right: n }[m[2]] || 0, { Up: -n, Down: n }[m[2]] || 0)), { join: "nudgepath" }); return true; }
    if ((k === "Enter" || k === "Escape") && a.kind !== "none") { if (sel.pts.size || sel.subs.size) { sel.pts.clear(); sel.subs.clear(); redraw("over"); return true; } swap(put(st, { path: "none" })); return true; }
    return false;
}
function movedBy(a, sel, dx, dy) { return withInv(a.subs.map(function (s, i) { const all = sel.subs.has(i); return Object.assign({}, s, { pts: s.pts.map(function (q, j) { return all || sel.pts.has(i + "," + j) ? shift(q, dx, dy) : q; }) }); }), a.subs); }
// a press beside the active path: the shape layer under the pointer is chosen
function other(p) {
    const st = now();
    let r = null;
    walk(st.layers, function (l) { if (r || !visible(st, l)) { return false; } if (l.kind !== "shape") { return true; } const b = box(l); if (b && b !== ALL && p.x >= b.x && p.y >= b.y && p.x < b.x + b.w && p.y < b.y + b.h && l.shape.subs.some(function (s) { return within(s, p.x - l.x, p.y - l.y); })) { r = l; } return true; });
    if (r) { swap(put(st, { active: [r.id], target: "layer", path: null })); return active(now()); }
    return null;
}
function selector(id, name, whole) {
    let c = null;
    const get = function () { return opt(id, {}); };
    const sized = function (h, a, q) { return edit(a, h.s, function (s) { return ptAt(s, h.i, function (v) { if (h.k === "a") { const n = { ax: q[0], ay: q[1] }; if (v.smooth) { const l = Math.hypot(v.bx - v.x, v.by - v.y), d = Math.hypot(q[0] - v.x, q[1] - v.y) || 1; n.bx = v.x - (q[0] - v.x) / d * l; n.by = v.y - (q[1] - v.y) / d * l; } return Object.assign({}, v, n); } const n = { bx: q[0], by: q[1] }; if (v.smooth) { const l = Math.hypot(v.ax - v.x, v.ay - v.y), d = Math.hypot(q[0] - v.x, q[1] - v.y) || 1; n.ax = v.x - (q[0] - v.x) / d * l; n.ay = v.y - (q[1] - v.y) / d * l; } return Object.assign({}, v, n); }); }); };
    tool({
        id: id, name: name, icon: whole ? "pathsel" : "direct", opts: get, fine: true, cursor: whole ? "icon:pathsel,5,3" : "icon:direct,4,3", hint: whole ? "Moves whole paths. Alt+drag copies them." : "Moves single points, pieces and handles. Shift+click chooses more, Alt+click takes the whole path.",
        temp: function (k) { return k.ctrl && app.tool.id === id ? (whole ? "direct" : "pathsel") : null; },
        down: function (p) {
            let a = active(now()), h = a && hit(a, p, !whole);
            if (!h) { a = other(p) || a; h = a && hit(a, p, !whole); }
            if (!a || !h) { c = { p: p, band: null, a: a }; return; }
            const sel = mine(a), all = whole || p.alt || h.k === "in";
            if (h.k === "a" || h.k === "b") { c = { a: a, h: h, p: p, subs: a.subs }; return; }
            if (all) { if (p.shift) { if (sel.subs.has(h.s)) { sel.subs.delete(h.s); } else { sel.subs.add(h.s); } } else if (!sel.subs.has(h.s)) { sel.subs.clear(); sel.subs.add(h.s); } sel.pts.clear(); } else if (h.k === "pt") { const k = h.s + "," + h.i; sel.subs.clear(); if (p.shift) { if (sel.pts.has(k)) { sel.pts.delete(k); } else { sel.pts.add(k); } } else if (!sel.pts.has(k)) { sel.pts.clear(); sel.pts.add(k); } } else { const n = a.subs[h.s].pts.length, k1 = h.s + "," + h.i, k2 = h.s + "," + (h.i + 1) % n; sel.subs.clear(); if (!(sel.pts.has(k1) && sel.pts.has(k2))) { if (!p.shift) { sel.pts.clear(); } } const curve = curved(a.subs[h.s], h.i); c = { a: a, p: p, h: h, seg: curve ? h : null, subs: a.subs }; if (!curve) { sel.pts.add(k1); sel.pts.add(k2); } redraw("over"); return; }
            c = { a: a, p: p, h: h, move: true, copy: whole && p.alt, subs: a.subs };
            redraw("over");
        },
        move: function (p) {
            if (!c) { return; }
            if (!c.moved && Math.hypot(p.sx - c.p.sx, p.sy - c.p.sy) < 3) { return; }
            c.moved = true;
            if (!c.h) { c.band = [c.p.x, c.p.y, p.x, p.y]; redraw("over"); return; }
            const a = c.a, sel = mine(a);
            if (c.h.k === "a" || c.h.k === "b") { const v = a.subs[c.h.s].pts[c.h.i]; c.subs = sized(c.h, a, step([v.x, v.y], p)); if (p.alt) { c.subs = edit(a, c.h.s, function (s) { return ptAt(s, c.h.i, function (z) { const q = step([z.x, z.y], p); return Object.assign({}, z, c.h.k === "a" ? { ax: q[0], ay: q[1] } : { bx: q[0], by: q[1] }, { smooth: false }); }); }); } live(a.set(c.subs)); return; }
            const from = c.h.k === "pt" ? a.subs[c.h.s].pts[c.h.i] : c.p;
            let q = step([c.p.x, c.p.y], p), dx = q[0] - c.p.x, dy = q[1] - c.p.y;
            if (c.h.k === "pt") { const s = snapPoint(spotsOf(), from.x + dx, from.y + dy, p.ctrl); dx = s[0] - from.x; dy = s[1] - from.y; }
            if (c.seg) {
                // a curved piece is bent, its ends stay
                const n = a.subs[c.h.s].pts.length, t = c.h.t, w1 = 3 * (1 - t) * (1 - t) * t, w2 = 3 * (1 - t) * t * t, k = w1 * w1 + w2 * w2 || 1;
                c.subs = edit(a, c.h.s, function (s) { return Object.assign({}, s, { pts: s.pts.map(function (v, i) { if (i === c.h.i) { return Object.assign({}, v, { bx: v.bx + dx * w1 / k, by: v.by + dy * w1 / k, smooth: false }); } if (i === (c.h.i + 1) % n) { return Object.assign({}, v, { ax: v.ax + dx * w2 / k, ay: v.ay + dy * w2 / k, smooth: false }); } return v; }) }); });
            } else if (c.copy) { c.subs = withInv(a.subs.concat(a.subs.filter(function (s, i) { return sel.subs.has(i); }).map(function (s) { return P.shiftSubs([s], dx, dy)[0]; })), a.subs); } else { c.subs = movedBy(a, sel, dx, dy); }
            live(a.set(c.subs));
        },
        up: function (p) {
            const q = c;
            c = null;
            noLines();
            if (!q) { return; }
            if (!q.h) {
                const a = q.a;
                if (!a) { return; }
                const sel = mine(a);
                if (!p.shift) { sel.pts.clear(); sel.subs.clear(); }
                if (q.band) { const b = q.band, x0 = Math.min(b[0], b[2]), x1 = Math.max(b[0], b[2]), y0 = Math.min(b[1], b[3]), y1 = Math.max(b[1], b[3]); a.subs.forEach(function (s, i) { s.pts.forEach(function (v, j) { if (v.x >= x0 && v.x <= x1 && v.y >= y0 && v.y <= y1) { if (whole) { sel.subs.add(i); } else { sel.pts.add(i + "," + j); } } }); }); } else if (a.kind === "path" || a.kind === "shape" || a.kind === "vmask") { if (!p.shift) { swap(put(now(), { path: "none" })); } }
                redraw("over");
                return;
            }
            if (q.moved) { commit(q.copy ? "Copy Path" : "Move Path", q.a.set(q.subs)); if (q.copy) { const sel = mine(active(now())), n = q.a.subs.length, m = q.subs.length; sel.subs.clear(); for (let i = n; i < m; i++) { sel.subs.add(i); } } } else { live(null); }
        },
        abort: function () { c = null; live(null); noLines(); }, key: pathKeys, menu: pathMenu,
        draw: function (x, s) { if (c && c.band) { const a = s(c.band[0], c.band[1]), b = s(c.band[2], c.band[3]); x.lineWidth = 1; x.strokeStyle = "#fff"; x.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); x.setLineDash([4, 4]); x.strokeStyle = "#000"; x.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); x.setLineDash([]); } },
        bar: function (b) { shapeBar(b, false, true); if (whole) { b.sep(); [["aleft", "Align left edges", 0], ["ahcenter", "Align horizontal centers", 1], ["aright", "Align right edges", 2], ["atop", "Align top edges", 3], ["avcenter", "Align vertical centers", 4], ["abottom", "Align bottom edges", 5]].forEach(function (q) { const n = iconBtn(q[0], T(q[1]), function () { alignParts(q[2]); }); b.add(n); b.fresh(function () { const a = now() && active(now()); n.disabled = !a || mine(a).subs.size < 2; }); }); } }
    });
}
const curved = function (s, i) { const a = s.pts[i], b = s.pts[(i + 1) % s.pts.length]; return a.bx !== a.x || a.by !== a.y || b.ax !== b.x || b.ay !== b.y; };
function alignParts(k) { const a = active(now()), sel = mine(a), l = Array.from(sel.subs), bs = l.map(function (i) { return P.bounds([a.subs[i]]); }), x0 = Math.min.apply(null, bs.map(function (b) { return b.x; })), x1 = Math.max.apply(null, bs.map(function (b) { return b.x + b.w; })), y0 = Math.min.apply(null, bs.map(function (b) { return b.y; })), y1 = Math.max.apply(null, bs.map(function (b) { return b.y + b.h; })); commit("Align Paths", a.set(withInv(a.subs.map(function (s, i) { const n = l.indexOf(i); if (n < 0) { return s; } const b = bs[n], d = [[x0 - b.x, 0], [(x0 + x1) / 2 - b.x - b.w / 2, 0], [x1 - b.x - b.w, 0], [0, y0 - b.y], [0, (y0 + y1) / 2 - b.y - b.h / 2], [0, y1 - b.y - b.h]][k]; return P.shiftSubs([s], d[0], d[1])[0]; }), a.subs))); }
selector("pathsel", "Path Selection Tool", true);
selector("direct", "Direct Selection Tool", false);

/* ---------- how a path looks on the canvas ---------- */

addExtra(function (c, s, st) {
    if (app.hidePath || (!penTool() && !(st.path && st.path !== "none"))) { return; }
    const a = active(st);
    if (!a) { return; }
    const l = new Path2D(), sel = mine(a);
    P.trace(P.mapSubs(a.subs, function (x, y) { return s(x, y); }), l);
    c.lineWidth = 2.4; c.strokeStyle = "rgba(255,255,255,.55)"; c.stroke(l);
    c.lineWidth = 1; c.strokeStyle = "#4b4b4b"; c.stroke(l);
    if (!app.tool || !/^(pen|freepen|addpoint|delpoint|convert|pathsel|direct)$/.test(app.tool.id)) { return; }
    const sq = function (q, on1) { const p = s(q.x, q.y), x = Math.round(p[0]), y = Math.round(p[1]); c.fillStyle = on1 ? "#222" : "#fff"; c.strokeStyle = "#222"; c.fillRect(x - 2.5, y - 2.5, 5, 5); c.strokeRect(x - 2.5, y - 2.5, 5, 5); }, all = sel.pts.size || sel.subs.size || app.tool.id !== "direct";
    a.subs.forEach(function (z, i) {
        if (!all && a.kind === "path") { return; }
        z.pts.forEach(function (q, j) {
            if (shows(a, sel, i, j) && app.tool.id !== "pathsel") { [[q.ax, q.ay], [q.bx, q.by]].forEach(function (h) { if (h[0] === q.x && h[1] === q.y) { return; } const p = s(q.x, q.y), e = s(h[0], h[1]); c.strokeStyle = "#555"; c.lineWidth = 1; c.beginPath(); c.moveTo(p[0], p[1]); c.lineTo(e[0], e[1]); c.stroke(); c.fillStyle = "#fff"; c.beginPath(); c.arc(e[0], e[1], 2.6, 0, 7); c.fill(); c.stroke(); }); }
            sq(q, sel.subs.has(i) || sel.pts.has(i + "," + j) || (draw && draw.s === i && draw.key === keyOf(a) && j === z.pts.length - 1));
        });
    });
});
on("tool", function () { if (draw && app.tool && !/^(pen|direct|convert|pathsel)$/.test(app.tool.id)) { draw = null; } });
