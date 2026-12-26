/*
    Vector Studio - snapping and smart guides

    begin() collects what a drag may snap to: anchors, edges and middles of
    other objects, artboards, guides and the grid. While dragging, point()
    or box() returns the snapped place, and draw() shows why it snapped.
*/

import { app, doc } from "./state.js";
import { stage, toScreen, toDoc, px, lineTo, tag, scope, overlay, boardBox } from "./stage.js";
import { bounds, leaves, isWithin } from "../core/model.js";
import { boxOk, boxesTouch, nearestOnSubs } from "../core/geom.js";
import { lenText } from "./ui.js";

const COLOR = "#39e639";
let xs = [], ys = [], pts = [], paths = [], hints = [], ready = false;

export function begin(skip) {
    xs = []; ys = []; pts = []; paths = []; hints = [];
    ready = true;
    const d = doc(), a = toDoc(-200, -200), b = toDoc(stage.w + 200, stage.h + 200), seen = { x0: a.x, y0: a.y, x1: b.x, y1: b.y }, p = app.prefs;
    skip = skip || [];
    if (p.guides) { d.guides.forEach(function (g) { (g.v ? xs : ys).push({ at: g.at, guide: true }); }); }
    if (p.smart) {
        if (p.artboards) { d.artboards.forEach(function (q) { edges(boardBox(q)); }); }
        const list = [];
        leaves(scope()).forEach(function (n) {
            if (list.length > 300 || n.hidden || skip.some(function (s) { return isWithin(n, s); })) { return; }
            const c = bounds(n);
            if (boxOk(c) && boxesTouch(c, seen)) { list.push(n); edges(c); }
        });
        list.forEach(function (n) { if (n.type === "path" && pts.length < 3000) { paths.push(n); n.subs.forEach(function (s) { s.pts.forEach(function (q) { pts.push({ x: q.x, y: q.y }); }); }); } });
    }
}
function edges(b) {
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    [b.x0, cx, b.x1].forEach(function (x, i) { xs.push({ at: x, lo: b.y0, hi: b.y1, mid: i === 1 }); });
    [b.y0, cy, b.y1].forEach(function (y, i) { ys.push({ at: y, lo: b.x0, hi: b.x1, mid: i === 1 }); });
    pts.push({ x: cx, y: cy, name: "center" });
}
export function end() { ready = false; hints = []; }

function near(list, v, tol) {
    let best = null, bd = tol;
    list.forEach(function (l) { const d = Math.abs(l.at - v) - (l.guide ? tol * 0.2 : 0); if (d < bd) { bd = d; best = l; } });
    return best;
}
function gridAt(v, org) { const s = doc().grid.size / doc().grid.sub; return org + Math.round((v - org) / s) * s; }

/*
    Snap one point. o: { from, shift } hold a line from "from" to steps of
    45 degrees; own: anchors of the path being drawn.
*/
export function point(x, y, o) {
    o = o || {};
    hints = [];
    const p = app.prefs, tol = px(6);
    if (o.shift && o.from) {
        const r = hold(o.from, x, y);
        hints.push({ t: "line", a: o.from, b: r });
        return r;
    }
    if (!ready) { begin(o.skip); }
    if (p.snapGrid) { const a = doc().artboards[0]; return { x: gridAt(x, a.x), y: gridAt(y, a.y) }; }
    if (p.snapPoint || p.smart) {
        let best = null, bd = px(5);
        pts.concat(o.own || []).forEach(function (q) { const d = Math.hypot(q.x - x, q.y - y); if (d < bd) { bd = d; best = q; } });
        if (best) { hints.push({ t: "point", x: best.x, y: best.y, name: best.name || "anchor" }); return { x: best.x, y: best.y, hit: best }; }
    }
    const own = o.own || [], ox = own.map(function (q) { return { at: q.x, lo: q.y, hi: q.y }; }), oy = own.map(function (q) { return { at: q.y, lo: q.x, hi: q.x }; });
    const a = near(xs.concat(ox), x, tol), b = near(ys.concat(oy), y, tol), r = { x: a ? a.at : x, y: b ? b.at : y };
    if (a && !a.guide) { hints.push({ t: "line", a: { x: a.at, y: Math.min(a.lo, r.y) }, b: { x: a.at, y: Math.max(a.hi, r.y) } }); }
    if (b && !b.guide) { hints.push({ t: "line", a: { x: Math.min(b.lo, r.x), y: b.at }, b: { x: Math.max(b.hi, r.x), y: b.at } }); }
    if (!a && !b && p.smart) {
        for (const n of paths) {
            const c = bounds(n);
            if (x < c.x0 - tol || x > c.x1 + tol || y < c.y0 - tol || y > c.y1 + tol) { continue; }
            const q = nearestOnSubs(n.subs, x, y, px(4));
            if (q) { hints.push({ t: "point", x: q.x, y: q.y, name: "path" }); return { x: q.x, y: q.y }; }
        }
    }
    return r;
}

// steps of 45 degrees around a point
export function hold(from, x, y, step) {
    const s = (step || 45) * Math.PI / 180, a = Math.round(Math.atan2(y - from.y, x - from.x) / s) * s, d = (x - from.x) * Math.cos(a) + (y - from.y) * Math.sin(a);
    return { x: from.x + Math.cos(a) * d, y: from.y + Math.sin(a) * d };
}

// Snap a moving box; returns the corrected dx, dy
export function box(b, dx, dy, free) {
    hints = [];
    const p = app.prefs, tol = px(5), X = [b.x0 + dx, (b.x0 + b.x1) / 2 + dx, b.x1 + dx], Y = [b.y0 + dy, (b.y0 + b.y1) / 2 + dy, b.y1 + dy];
    if (p.snapGrid) { const a = doc().artboards[0]; return { x: free === "y" ? dx : dx + gridAt(X[0], a.x) - X[0], y: free === "x" ? dy : dy + gridAt(Y[0], a.y) - Y[0] }; }
    const pick = function (list, vals) {
        let best = null, bd = tol;
        vals.forEach(function (v) { const l = near(list, v, tol); if (l && Math.abs(l.at - v) < bd) { bd = Math.abs(l.at - v); best = { l: l, d: l.at - v }; } });
        return best;
    };
    const a = free === "y" ? null : pick(xs, X), c = free === "x" ? null : pick(ys, Y);
    if (a) { dx += a.d; }
    if (c) { dy += c.d; }
    if (a && !a.l.guide) { hints.push({ t: "line", a: { x: a.l.at, y: Math.min(a.l.lo, b.y0 + dy) }, b: { x: a.l.at, y: Math.max(a.l.hi, b.y1 + dy) } }); }
    if (c && !c.l.guide) { hints.push({ t: "line", a: { x: Math.min(c.l.lo, b.x0 + dx), y: c.l.at }, b: { x: Math.max(c.l.hi, b.x1 + dx), y: c.l.at } }); }
    return { x: dx, y: dy };
}

export function draw() {
    if (!app.prefs.smart && !app.prefs.snapPoint) { return; }
    hints.forEach(function (h) {
        if (h.t === "line") { lineTo(toScreen(h.a.x, h.a.y), toScreen(h.b.x, h.b.y), COLOR); return; }
        const p = toScreen(h.x, h.y), c = overlay();
        c.strokeStyle = COLOR;
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(p.x - 4, p.y - 4); c.lineTo(p.x + 4, p.y + 4); c.moveTo(p.x + 4, p.y - 4); c.lineTo(p.x - 4, p.y + 4);
        c.stroke();
    });
}
export function clearHints() { hints = []; }
export function sizeTag(ev, w, h) { tag(ev.sx + 14, ev.sy + 14, ["W: " + lenText(w, null, 2), "H: " + lenText(h, null, 2)]); }
export function moveTag(ev, dx, dy) { tag(ev.sx + 14, ev.sy + 14, ["dX: " + lenText(dx, null, 2), "dY: " + lenText(dy, null, 2)]); }
