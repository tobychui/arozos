/*
    Vector Studio - the pen and its helpers

    Click for a corner, drag for a curve. While a path is open, tab.pen
    points at it: { n, si }. The path lies in the document from its first
    anchor on, so every click is one step of undo.
*/

import { app, sel, setSel, live, commit, T, on, add, create, remove, freeze } from "../state.js";
import { px, hit, inDoc, path2d, colorOf, keys, lastHover } from "../stage.js";
import { cursor } from "../icons.js";
import * as snap from "../snap.js";
import { newLook } from "../paint.js";
import { touch } from "../../core/model.js";
import { pt, hasIn, hasOut, nearestOnSubs, insertAnchor, removeAnchor, reverseSub } from "../../core/geom.js";
import { joinEnds } from "../../core/ops.js";
import { tool } from "./kit.js";
import { drawAnchors, openPaths, anchorAt, setPick, moveHandle } from "./select.js";

let drag = null;

function open() {
    const t = app.tab, p = t && t.pen;
    if (!p) { return null; }
    const s = p.n._p && p.n.subs && p.n.subs[p.si];
    if (!s || s.closed || !s.pts.length) { t.pen = null; return null; }
    return { n: p.n, si: p.si, s: s, last: s.pts[s.pts.length - 1] };
}
export function endPen() { if (app.tab) { app.tab.pen = null; } }
on("change", function (e) {
    // undo may have taken away anchors of the open path, or the path
    if (e.undo && app.tab && app.tab.pen) { const l = openPaths(), n = l.find(function (q) { return q.id === app.tab.pen.n.id; }); if (n) { app.tab.pen = { n: n, si: Math.min(app.tab.pen.si, n.subs.length - 1) }; } open(); }
});

// what a click would do here: close, continue, join, add, delete or nothing special
function plan(ev) {
    const o = open(), a = anchorAt(ev, null, 7);
    if (a && a.kind === "anchor") {
        const s = a.n.subs[a.si], end = !s.closed && (a.i === 0 || a.i === s.pts.length - 1);
        if (o && a.n === o.n && a.si === o.si) {
            if (a.i === 0 && s.pts.length > 1) { return { t: "close", a: a }; }
            if (a.i === s.pts.length - 1) { return { t: "corner", a: a }; }
        }
        if (end) { return { t: o ? "join" : "go", a: a }; }
        if (!o) { return { t: "del", a: a }; }
    }
    if (o || !sel().length) {
        // ends of other open paths can be continued without selecting them
        const n = hit(ev.x, ev.y, px(6));
        if (n && n.type === "path") {
            const b = anchorAt(ev, [n], 7);
            if (b && !n.subs[b.si].closed && (b.i === 0 || b.i === n.subs[b.si].pts.length - 1) && !(o && n === o.n)) { return { t: o ? "join" : "go", a: b }; }
        }
        return null;
    }
    let best = null;
    openPaths().forEach(function (n) { const q = nearestOnSubs(n.subs, ev.x, ev.y, px(5)); if (q && (!best || q.d < best.q.d)) { best = { n: n, q: q }; } });
    return best ? { t: "add", n: best.n, q: best.q } : null;
}

const MARK = { close: "rotate", corner: "penconv", join: "join", go: "minus", del: "minus", add: "plus" };

function place(ev) {
    const o = open(), own = o ? o.s.pts : [];
    return snap.point(ev.x, ev.y, { own: own, shift: ev.shift && !!o, from: o && o.last, skip: o ? [o.n] : [] });
}

tool({
    id: "pen", name: "Pen Tool", icon: "pen", key: "P", ownEdges: false,
    pointer: function (ev) { const p = ev && app.tab && !drag && plan(ev); return cursor("pen", 10, 2, p ? MARK[p.t] : open() ? null : "close"); },
    leave: function () { endPen(); snap.end(); },
    enter: function () { snap.end(); },
    hover: function () { snap.end(); },
    down: function (ev) {
        const p = plan(ev), o = open();
        drag = null;
        if (p && p.t === "add") { const i = insertAnchor(p.n.subs[p.q.sub], p.q.seg, p.q.t); touch(p.n); setPick(p.n, [p.q.sub + ":" + i]); commit(T("Add Anchor Point")); return; }
        if (p && p.t === "del") { deleteAnchor(p.a); return; }
        if (p && p.t === "go") {
            // carry on from the end that was clicked
            const n = p.a.n;
            if (p.a.i === 0 && n.subs[p.a.si].pts.length > 1) { n.subs[p.a.si] = reverseSub(n.subs[p.a.si]); touch(n); }
            app.tab.pen = { n: n, si: p.a.si };
            const s = n.subs[p.a.si];
            setPick(n, [p.a.si + ":" + (s.pts.length - 1)]);
            drag = { t: "corner", n: n, si: p.a.si, i: s.pts.length - 1, label: T("Pen") };
            return;
        }
        if (p && p.t === "corner") { const q = o.last; q.ox = q.x; q.oy = q.y; q.s = 0; touch(o.n); drag = { t: "corner", n: o.n, si: o.si, i: o.s.pts.length - 1, label: T("Convert Anchor Point") }; live(); return; }
        if (p && p.t === "close") { o.s.closed = true; touch(o.n); drag = { t: "close", n: o.n, si: o.si, i: 0, label: T("Close Path") }; setPick(o.n, [o.si + ":0"]); live(); return; }
        if (p && p.t === "join") {
            const e = p.a.i === 0 ? 0 : 1, n = joinEnds(app.tab.doc, { n: o.n, s: o.si, end: 1 }, { n: p.a.n, s: p.a.si, end: e });
            endPen();
            setSel([n]);
            commit(T("Join"));
            return;
        }
        const q = place(ev);
        if (!o) {
            const n = add(create("path", newLook([{ closed: false, pts: [pt(q.x, q.y)] }])));
            app.tab.pen = { n: n, si: 0 };
            setPick(n, ["0:0"]);
            drag = { t: "new", n: n, si: 0, i: 0, label: T("Pen") };
        } else {
            o.s.pts.push(pt(q.x, q.y));
            touch(o.n);
            setPick(o.n, [o.si + ":" + (o.s.pts.length - 1)]);
            drag = { t: "new", n: o.n, si: o.si, i: o.s.pts.length - 1, label: T("Pen") };
        }
        live();
    },
    drag: function (ev) {
        if (!drag) { return; }
        const s = drag.n.subs[drag.si], p = s.pts[drag.i], q = ev.shift ? snap.hold(p, ev.x, ev.y) : { x: ev.x, y: ev.y };
        if (keys.space) { return; }
        if (drag.t === "corner") { p.ox = q.x; p.oy = q.y; p.s = hasIn(p) && !ev.alt && Math.abs((p.x - p.ix) * (p.oy - p.y) - (p.y - p.iy) * (p.ox - p.x)) < 1e-3 ? 1 : 0; }
        else if (drag.t === "close") { p.ix = 2 * p.x - q.x; p.iy = 2 * p.y - q.y; if (!ev.alt && !hasOut(p)) { p.s = 0; } else if (!ev.alt) { p.ox = q.x; p.oy = q.y; p.s = 1; } }
        else { p.ox = q.x; p.oy = q.y; if (!ev.alt) { p.ix = 2 * p.x - q.x; p.iy = 2 * p.y - q.y; p.s = 1; } else { p.s = 0; } }
        touch(drag.n);
        live();
    },
    drop: function () { this.click(); },
    click: function () {
        if (!drag) { return; }
        const d = drag;
        drag = null;
        snap.end();
        if (d.t === "close") { endPen(); }
        commit(d.label);
    },
    press: function (e) {
        if (e.key === "Enter" || e.key === "Escape") { if (open()) { finish(); return true; } }
        return false;
    },
    cancel: function () { drag = null; return false; },
    draw: function () {
        drawAnchors();
        const o = open(), ev = lastHover();
        if (!o || !ev || drag) { snap.draw(); return; }
        // a preview of the next segment
        const q = place(ev), l = o.last;
        inDoc(function (x, u) { x.lineWidth = u; x.strokeStyle = colorOf(o.n); x.globalAlpha = 0.7; x.stroke(path2d([{ closed: false, pts: [Object.assign({}, l), pt(q.x, q.y)] }])); });
        snap.draw();
    }
});
function finish() {
    const o = open();
    endPen();
    // a single point is no path
    if (o && o.s.pts.length < 2) { remove(o.n); setSel([]); commit(T("Pen")); }
    live();
}

export function deleteAnchor(a) {
    const s = a.n.subs[a.si];
    removeAnchor(s, a.i);
    if (s.pts.length < 2) { a.n.subs.splice(a.si, 1); }
    app.tab.pts = new Map();
    if (!a.n.subs.length) { remove(a.n); setSel([]); } else { touch(a.n); setSel([a.n]); }
    commit(T("Delete Anchor Point"));
}

/* ---------- add, delete, convert ---------- */

function pathAt(ev) {
    let best = null;
    openPaths().concat([hit(ev.x, ev.y, px(6))]).forEach(function (n) { if (!n || n.type !== "path") { return; } const q = nearestOnSubs(n.subs, ev.x, ev.y, px(7)); if (q && (!best || q.d < best.q.d)) { best = { n: n, q: q }; } });
    return best;
}
tool({
    id: "penadd", name: "Add Anchor Point Tool", icon: "penadd", key: "+", cursor: cursor("pen", 10, 2, "plus"), draw: function () { drawAnchors(); },
    down: function (ev) { const p = pathAt(ev); if (!p) { return; } const i = insertAnchor(p.n.subs[p.q.sub], p.q.seg, p.q.t); touch(p.n); setPick(p.n, [p.q.sub + ":" + i]); commit(T("Add Anchor Point")); }
});
tool({
    id: "pendel", name: "Delete Anchor Point Tool", icon: "pendel", key: "-", cursor: cursor("pen", 10, 2, "minus"), draw: function () { drawAnchors(); },
    down: function (ev) { const n = hit(ev.x, ev.y, px(6)), a = anchorAt(ev, openPaths().concat(n && n.type === "path" ? [n] : []), 8); if (a) { deleteAnchor(a); } }
});

let turn = null;
tool({
    id: "penconv", name: "Convert Anchor Point Tool", icon: "penconv", key: "Shift+C", cursor: cursor("penconv", 10, 4), draw: function () { drawAnchors(); },
    down: function (ev) {
        turn = null;
        const n = hit(ev.x, ev.y, px(6)), a = anchorAt(ev, null, 7) || anchorAt(ev, n && n.type === "path" ? [n] : [], 7);
        if (!a) { return; }
        turn = Object.assign({ f: freeze([a.n]) }, a);
        if (a.kind === "anchor") { setPick(a.n, [a.si + ":" + a.i]); }
    },
    click: function () {
        if (!turn || turn.kind !== "anchor") { return; }
        const p = turn.n.subs[turn.si].pts[turn.i];
        Object.assign(p, { ix: p.x, iy: p.y, ox: p.x, oy: p.y, s: 0 });
        touch(turn.n);
        commit(T("Convert Anchor Point"));
    },
    drag: function (ev) {
        if (!turn) { return; }
        turn.f.back();
        const p = turn.n.subs[turn.si].pts[turn.i];
        if (turn.kind === "handle") { moveHandle(p, turn.side, ev.x, ev.y, true); }
        else { const q = ev.shift ? snap.hold(p, ev.x, ev.y) : ev; Object.assign(p, { ox: q.x, oy: q.y, ix: 2 * p.x - q.x, iy: 2 * p.y - q.y, s: 1 }); }
        touch(turn.n);
        live();
    },
    drop: function () { if (turn) { turn = null; commit(T("Convert Anchor Point")); } },
    cancel: function () { if (turn) { turn.f.back(); turn = null; live(); return true; } return false; }
});
