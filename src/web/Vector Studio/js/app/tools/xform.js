/*
    Vector Studio - moving, scaling and turning the selection

    The bounding box of the selection tool and the free transform tool, and
    the tools that work around a point: rotate, reflect, scale and shear.
*/

import { app, sel, sorted, selBox, freeze, live, commit, setSel, doc, T, on } from "../state.js";
import { toScreen, px, square, dot, lineTo, tag, overlay, colorOf } from "../stage.js";
import { cursor } from "../icons.js";
import { form, message, fmt } from "../ui.js";
import * as snap from "../snap.js";
import { transform, clone, insert, touch, leaves, bounds } from "../../core/model.js";
import { boxOk, mapBox, mul, translate, rotateAt, scaleAt, shearAt, reflectAt } from "../../core/geom.js";
import { tool } from "./kit.js";

/* ---------- changing the selection ---------- */

export function opts() { return { keepStroke: !app.prefs.scaleStrokes }; }

// copies of the selected objects right above them; the copies are selected
export function duplicate() {
    const list = sorted().map(function (n) { const c = clone(doc(), n), p = n._p; insert(p, c, p.children.indexOf(n) + 1); return c; });
    setSel(list);
    return list;
}

// a finished transformation; kept for Transform Again
export function transformSel(m, label, copy) {
    if (!sel().length) { return; }
    if (copy) { duplicate(); }
    sel().forEach(function (n) { transform(n, m, opts()); });
    app.again = { m: m, copy: !!copy };
    commit(label);
}
export function again() { if (app.again && sel().length) { transformSel(app.again.m, T("Transform Again"), app.again.copy); } }

/* ---------- the box ---------- */

const SPOTS = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
const TURNS = ["nwse-resize", "ns-resize", "nesw-resize", "ew-resize", "nwse-resize", "ns-resize", "nesw-resize", "ew-resize"];

export function frame() {
    if (!sel().length || app.typing) { return null; }
    const b = selBox(app.prefs.previewBounds);
    return boxOk(b) ? b : null;
}
function spot(b, i) { const s = SPOTS[i]; return { x: b.x0 + (b.x1 - b.x0) * s[0], y: b.y0 + (b.y1 - b.y0) * s[1] }; }

// a handle under the pointer: { i } to scale, { turn } to rotate
export function grip(ev) {
    const b = frame();
    if (!b) { return null; }
    const w = (b.x1 - b.x0) * app.tab.view.z, h = (b.y1 - b.y0) * app.tab.view.z;
    let best = null, bd = 7;
    for (let i = 0; i < 8; i++) {
        if ((i % 2) && (SPOTS[i][0] === 0.5 ? w : h) < 24) { continue; }
        if (w < 1 && SPOTS[i][0] !== 0.5 && i % 2) { continue; }
        const p = spot(b, i), s = toScreen(p.x, p.y), d = Math.hypot(s.x - ev.sx, s.y - ev.sy);
        if (d < bd) { bd = d; best = { i: i }; }
    }
    if (best) { return best; }
    const inside = ev.x >= b.x0 && ev.x <= b.x1 && ev.y >= b.y0 && ev.y <= b.y1;
    if (!inside) {
        for (let i = 0; i < 8; i += 2) { const p = spot(b, i), s = toScreen(p.x, p.y); if (Math.hypot(s.x - ev.sx, s.y - ev.sy) < 22) { return { turn: true, i: i }; } }
    }
    return null;
}
export function gripCursor(g) { return g.turn ? cursor("turn", 10, 10) : TURNS[g.i]; }

export function drawFrame() {
    const b = frame();
    if (!b) { return; }
    const color = colorOf(sel()[0]), a = toScreen(b.x0, b.y0), c = toScreen(b.x1, b.y1), x = overlay();
    x.strokeStyle = color;
    x.lineWidth = 1;
    x.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(c.x - a.x), Math.round(c.y - a.y));
    const w = c.x - a.x, h = c.y - a.y;
    for (let i = 0; i < 8; i++) {
        if ((i % 2) && (SPOTS[i][0] === 0.5 ? w : h) < 24) { continue; }
        const p = spot(b, i), s = toScreen(p.x, p.y);
        square(s.x, s.y, 3.5, "#fff", color);
    }
}

// pulling the box of area type changes the area, not the letters
function stretch(n, m) {
    if (n.type !== "text" || n.kind !== "area" || Math.abs(n.m[1]) + Math.abs(n.m[2]) > 1e-9) { transform(n, m, opts()); return; }
    const b = mapBox(m, bounds(n)), sx = n.m[0], sy = n.m[3];
    n.w = Math.max(1, (b.x1 - b.x0) / Math.abs(sx));
    if (n.h) { n.h = Math.max(1, (b.y1 - b.y0) / Math.abs(sy)); }
    n.m = [sx, 0, 0, sy, sx < 0 ? b.x1 : b.x0, sy < 0 ? b.y1 : b.y0];
    touch(n);
}

/*
    One drag of the box or of the selection. start() returns an object with
    move(ev), end(ev) and stop().
*/
export function startScale(g) {
    const f = freeze(sel()), b = frame(), at = spot(b, g.i), far = spot(b, (g.i + 4) % 8), corner = g.i % 2 === 0, horiz = SPOTS[g.i][1] === 0.5;
    let m = null, last = null;
    snap.begin(sel());
    return {
        move: function (ev) {
            const p = snap.point(ev.x, ev.y), o = ev.alt ? { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 } : far;
            let sx = Math.abs(at.x - o.x) < 1e-9 ? 1 : (p.x - o.x) / (at.x - o.x), sy = Math.abs(at.y - o.y) < 1e-9 ? 1 : (p.y - o.y) / (at.y - o.y);
            if (!corner) { if (horiz) { sy = ev.shift ? Math.abs(sx) : 1; } else { sx = ev.shift ? Math.abs(sy) : 1; } }
            else if (ev.shift) {
                // the larger pull decides
                const k = Math.max(Math.abs(sx), Math.abs(sy));
                sx = (sx < 0 ? -1 : 1) * k; sy = (sy < 0 ? -1 : 1) * k;
                snap.clearHints();
            }
            if (Math.abs(sx) < 1e-4) { sx = 1e-4; }
            if (Math.abs(sy) < 1e-4) { sy = 1e-4; }
            f.back();
            m = scaleAt(sx, sy, o.x, o.y);
            f.nodes.forEach(function (n) { stretch(n, m); });
            last = { w: Math.abs((b.x1 - b.x0) * sx), h: Math.abs((b.y1 - b.y0) * sy), ev: ev };
            live();
        },
        end: function () { snap.end(); if (m) { app.again = { m: m }; commit(T("Scale")); } },
        stop: function () { snap.end(); f.back(); live(); },
        draw: function () { snap.draw(); if (last) { snap.sizeTag(last.ev, last.w, last.h); } }
    };
}

export function startTurn(from) {
    const f = freeze(sel()), b = frame(), c = { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
    let m = null, last = null;
    return {
        move: function (ev) {
            let a = (Math.atan2(ev.y - c.y, ev.x - c.x) - Math.atan2(from.y - c.y, from.x - c.x)) * 180 / Math.PI;
            if (ev.shift) { a = Math.round(a / 45) * 45; }
            f.back();
            m = rotateAt(a, c.x, c.y);
            f.nodes.forEach(function (n) { transform(n, m, opts()); });
            last = { a: ((-a + 540) % 360) - 180, ev: ev };
            live();
        },
        end: function () { if (m) { app.again = { m: m }; commit(T("Rotate")); } },
        stop: function () { f.back(); live(); },
        draw: function () { if (last) { tag(last.ev.sx + 14, last.ev.sy + 14, fmt(last.a, 1) + "\u00b0"); } }
    };
}

export function startMove(from) {
    let f = freeze(sel()), copied = false, m = null, last = null;
    const b = selBox(app.prefs.previewBounds), first = sel().slice();
    snap.begin(first);
    return {
        move: function (ev) {
            let dx = ev.x - from.x, dy = ev.y - from.y, free;
            if (ev.shift) { const p = snap.hold({ x: 0, y: 0 }, dx, dy); dx = p.x; dy = p.y; free = Math.abs(dx) < 1e-9 ? "y" : Math.abs(dy) < 1e-9 ? "x" : "none"; }
            const s = free === "none" || !boxOk(b) ? { x: dx, y: dy } : snap.box(b, dx, dy, free);
            if (free === "none") { snap.clearHints(); }
            dx = free === "y" ? 0 : s.x;
            dy = free === "x" ? 0 : s.y;
            f.back();
            if (ev.alt !== copied) {
                if (ev.alt) { duplicate(); f = freeze(sel()); }
                else { const extra = sel().slice(); setSel(first); extra.forEach(function (n) { const p = n._p; p.children.splice(p.children.indexOf(n), 1); touch(p); }); f = freeze(first); }
                copied = ev.alt;
            }
            m = translate(dx, dy);
            f.nodes.forEach(function (n) { transform(n, m, opts()); });
            last = { dx: dx, dy: dy, ev: ev };
            live();
        },
        end: function () { snap.end(); if (m) { app.again = { m: m, copy: copied }; commit(copied ? T("Copy") : T("Move")); } },
        stop: function () { snap.end(); f.back(); if (copied) { const extra = sel().slice(); setSel(first); extra.forEach(function (n) { const p = n._p; p.children.splice(p.children.indexOf(n), 1); touch(p); }); } live(); },
        draw: function () { snap.draw(); if (last && app.prefs.smart) { snap.moveTag(last.ev, last.dx, last.dy); } }
    };
}

/* ---------- free transform ---------- */

// where the corners of the box go: a projective map of all points
function quadMap(b, q) {
    const w = b.x1 - b.x0 || 1, h = b.y1 - b.y0 || 1;
    const dx1 = q[1].x - q[2].x, dx2 = q[3].x - q[2].x, sx = q[0].x - q[1].x + q[2].x - q[3].x, dy1 = q[1].y - q[2].y, dy2 = q[3].y - q[2].y, sy = q[0].y - q[1].y + q[2].y - q[3].y;
    const d = dx1 * dy2 - dx2 * dy1 || 1e-9, g = (sx * dy2 - dx2 * sy) / d, k = (dx1 * sy - sx * dy1) / d;
    const a = q[1].x - q[0].x + g * q[1].x, c = q[3].x - q[0].x + k * q[3].x, e = q[1].y - q[0].y + g * q[1].y, f = q[3].y - q[0].y + k * q[3].y;
    return function (x, y) { const u = (x - b.x0) / w, v = (y - b.y0) / h, z = g * u + k * v + 1; return { x: (a * u + c * v + q[0].x) / z, y: (e * u + f * v + q[0].y) / z }; };
}
function startDistort(i, both) {
    const f = freeze(sel()), b = frame(), corners = [0, 2, 4, 6].map(function (k) { return spot(b, k); });
    let done = false;
    return {
        move: function (ev) {
            const q = corners.map(function (c) { return { x: c.x, y: c.y }; }), k = i / 2;
            q[k] = { x: ev.x, y: ev.y };
            // with shift and alt the neighbour moves the other way
            if (both || (ev.shift && ev.alt)) {
                const o = Math.abs(ev.x - corners[k].x) > Math.abs(ev.y - corners[k].y) ? (k ^ 1) : 3 - k;
                if (o === (k ^ 1)) { q[k].y = corners[k].y; q[o].x = corners[o].x - (ev.x - corners[k].x); } else { q[k].x = corners[k].x; q[o].y = corners[o].y - (ev.y - corners[k].y); }
            }
            const fn = quadMap(b, q);
            f.back();
            leaves(f.nodes).forEach(function (n) {
                if (n.type !== "path") { return; }
                n.subs = n.subs.map(function (s) {
                    return { closed: s.closed, pts: s.pts.map(function (p) { const a = fn(p.x, p.y), c = fn(p.ix, p.iy), d = fn(p.ox, p.oy); return { x: a.x, y: a.y, ix: c.x, iy: c.y, ox: d.x, oy: d.y, s: p.s }; }) };
                });
                touch(n);
            });
            done = true;
            live();
        },
        end: function () { if (done) { commit(T("Distort")); } },
        stop: function () { f.back(); live(); }
    };
}
function startShear(i, from) {
    const f = freeze(sel()), b = frame(), far = spot(b, (i + 4) % 8), horiz = i === 1 || i === 5;
    let m = null;
    return {
        move: function (ev) {
            f.back();
            const k = horiz ? (ev.x - from.x) / ((i === 1 ? b.y0 : b.y1) - far.y || 1) : (ev.y - from.y) / ((i === 7 ? b.x0 : b.x1) - far.x || 1);
            m = horiz ? [1, 0, k, 1, -k * far.y, 0] : [1, k, 0, 1, 0, -k * far.x];
            f.nodes.forEach(function (n) { transform(n, m, opts()); });
            live();
        },
        end: function () { if (m) { app.again = { m: m }; commit(T("Shear")); } },
        stop: function () { f.back(); live(); }
    };
}

let job = null;
export function jobActive() { return !!job; }
tool({
    id: "free", name: "Free Transform Tool", icon: "free", key: "E",
    pointer: function (ev) { const g = ev && grip(ev); return g ? gripCursor(g) : cursor("free", 10, 10); },
    down: function (ev) { job = null; this.g = grip(ev); },
    drag: function (ev) {
        if (!sel().length) { return; }
        if (!job) { const g = this.g; job = !g ? startMove(ev.from) : g.turn ? startTurn(ev.from) : ev.ctrl ? (g.i % 2 ? startShear(g.i, ev.from) : startDistort(g.i)) : startScale(g); }
        job.move(ev);
    },
    drop: function (ev) { if (job) { job.end(ev); job = null; } },
    cancel: function () { if (job) { job.stop(); job = null; return true; } return false; },
    draw: function () { drawFrame(); if (job && job.draw) { job.draw(); } }
});

/* ---------- tools around a point ---------- */

let origin = null, work = null;
on("sel tab", function () { origin = null; });
on("change", function (e) { if (!e.live && !work) { origin = null; } });
export function center() { if (origin) { return origin; } const b = selBox(false); return boxOk(b) ? { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 } : { x: 0, y: 0 }; }

function around(id, name, icon, key, label, matrix, setup) {
    tool({
        id: id, name: name, icon: icon, key: key,
        pointer: function () { return "crosshair"; },
        setup: setup,
        click: function (ev) {
            if (!sel().length) { message(T(name), T("Select an object first.")); return; }
            const p = snap.point(ev.x, ev.y);
            origin = { x: p.x, y: p.y };
            if (ev.alt) { setup(); }
        },
        drag: function (ev) {
            if (!sel().length) { return; }
            if (!work) { work = { f: freeze(sel()), o: center(), first: sel().slice(), copied: false, m: null }; }
            const r = matrix(work.o, ev.from, ev);
            work.f.back();
            if (ev.alt && !work.copied) { work.copied = true; duplicate(); work.f = freeze(sel()); }
            work.m = r.m;
            work.text = r.text;
            work.ev = ev;
            work.f.nodes.forEach(function (n) { transform(n, r.m, opts()); });
            live();
        },
        drop: function () { if (work) { const w = work; app.again = { m: w.m, copy: w.copied }; commit(T(label)); const o = w.o; work = null; origin = o; } },
        cancel: function () { if (!work) { return false; } work.f.back(); if (work.copied) { const extra = sel().slice(); setSel(work.first); extra.forEach(function (n) { const p = n._p; p.children.splice(p.children.indexOf(n), 1); touch(p); }); } work = null; live(); return true; },
        draw: function () {
            if (!sel().length) { return; }
            const o = work ? work.o : center(), s = toScreen(o.x, o.y), c = colorOf(sel()[0]);
            dot(s.x, s.y, 4, "rgba(255,255,255,.6)", c);
            lineTo({ x: s.x - 7, y: s.y }, { x: s.x + 7, y: s.y }, c);
            lineTo({ x: s.x, y: s.y - 7 }, { x: s.x, y: s.y + 7 }, c);
            if (work && work.text) { tag(work.ev.sx + 14, work.ev.sy + 14, work.text); }
        }
    });
}

function ang(o, p) { return Math.atan2(p.y - o.y, p.x - o.x) * 180 / Math.PI; }
around("rotate", "Rotate Tool", "rotate", "R", "Rotate", function (o, a, b) {
    let d = ang(o, b) - ang(o, a);
    if (b.shift) { d = Math.round(d / 45) * 45; }
    return { m: rotateAt(d, o.x, o.y), text: fmt(((-d + 540) % 360) - 180, 1) + "\u00b0" };
}, rotateDialog);
around("reflect", "Reflect Tool", "reflect", "O", "Reflect", function (o, a, b) {
    let d = ang(o, b);
    if (b.shift) { d = Math.round(d / 45) * 45; }
    return { m: reflectAt(d, o.x, o.y), text: fmt(-d, 1) + "\u00b0" };
}, reflectDialog);
around("scale", "Scale Tool", "scale", "S", "Scale", function (o, a, b) {
    const f = function (p, q, c) { const d = p - c; return Math.abs(d) < px(4) ? 1 : (q - c) / d; };
    let x = f(a.x, b.x, o.x), y = f(a.y, b.y, o.y);
    if (b.shift) { const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y); if (dx > dy * 2) { y = 1; } else if (dy > dx * 2) { x = 1; } else { x = y = Math.hypot(b.x - o.x, b.y - o.y) / (Math.hypot(a.x - o.x, a.y - o.y) || 1); } }
    if (Math.abs(x) < 1e-3) { x = 1e-3; }
    if (Math.abs(y) < 1e-3) { y = 1e-3; }
    return { m: scaleAt(x, y, o.x, o.y), text: [fmt(x * 100, 1) + "%", fmt(y * 100, 1) + "%"] };
}, scaleDialog);
around("shear", "Shear Tool", "shear", "", "Shear", function (o, a, b) {
    const h = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y) || !b.shift, dy = a.y - o.y, dx = a.x - o.x;
    const k = h ? (b.x - a.x) / (Math.abs(dy) < px(8) ? px(80) : dy) : (b.y - a.y) / (Math.abs(dx) < px(8) ? px(80) : dx);
    return { m: h ? [1, 0, k, 1, -k * o.y, 0] : [1, k, 0, 1, 0, -k * o.x], text: fmt(-Math.atan(k) * 180 / Math.PI, 1) + "\u00b0" };
}, shearDialog);

/* ---------- their dialogs ---------- */

// a dialog that shows the result while it is open; make(values) -> matrix
function matrixForm(title, fields, make) {
    if (!sel().length) { message(title, T("Select an object first.")); return; }
    const f = freeze(sel()), o = center();
    let shown = false;
    const show = function (v, on2) { if (shown) { f.back(); shown = false; } if (on2) { const m = make(v, o); f.nodes.forEach(function (n) { transform(n, m, opts()); }); shown = true; } live(); };
    form(title, fields.concat([{ key: "strokes", label: T("Scale Strokes & Effects"), type: "check", value: app.prefs.scaleStrokes }, { key: "copy", label: T("Copy"), type: "check", value: false }]), function (v) {
        transformSel(make(v, o), title, v.copy);
        origin = null;
    }, { preview: function (v, s) { app.prefs.scaleStrokes = v.strokes; show(v, s); } });
}
export function rotateDialog() { matrixForm(T("Rotate"), [{ key: "a", label: T("Angle"), value: 45, unit: "\u00b0" }], function (v, o) { return rotateAt(-v.a, o.x, o.y); }); }
export function scaleDialog() {
    matrixForm(T("Scale"), [{ key: "x", label: T("Horizontal"), value: 100, unit: "%" }, { key: "y", label: T("Vertical"), value: 100, unit: "%" }], function (v, o) { return scaleAt((v.x || 0.01) / 100, (v.y || 0.01) / 100, o.x, o.y); });
}
export function reflectDialog() {
    matrixForm(T("Reflect"), [{ key: "axis", label: T("Axis"), type: "select", value: "v", options: [["v", T("Vertical")], ["h", T("Horizontal")], ["a", T("Angle")]] }, { key: "a", label: T("Angle"), value: 90, unit: "\u00b0" }], function (v, o) { return reflectAt(v.axis === "v" ? 90 : v.axis === "h" ? 0 : -v.a, o.x, o.y); });
}
export function shearDialog() {
    matrixForm(T("Shear"), [{ key: "s", label: T("Shear angle"), value: 20, min: -89, max: 89, unit: "\u00b0" }, { key: "axis", label: T("Axis"), type: "select", value: "h", options: [["h", T("Horizontal")], ["v", T("Vertical")]] }], function (v, o) { return v.axis === "h" ? shearAt(v.s, 0, o.x, o.y) : shearAt(-v.s, 90, o.x, o.y); });
}
export function moveDialog() {
    matrixForm(T("Move"), [{ key: "x", label: T("Horizontal"), type: "len", value: 0 }, { key: "y", label: T("Vertical"), type: "len", value: 0 }], function (v) { return translate(v.x, v.y); });
}
export function eachDialog() {
    if (!sel().length) { message(T("Transform Each"), T("Select an object first.")); return; }
    const f = freeze(sel()), title = T("Transform Each");
    const run = function (v, seed) {
        f.back();
        f.nodes.forEach(function (n) {
            const b = bounds(n), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, r = v.random ? seed() : 1;
            const s = function (p) { return 1 + (p / 100 - 1) * r; };
            transform(n, mul(translate(v.dx * r, v.dy * r), mul(rotateAt(-v.a * r, cx, cy), scaleAt(s(v.x) || 0.001, s(v.y) || 0.001, cx, cy))), opts());
        });
        live();
    };
    const rnd = function () { let s = 7; return function () { s = (s * 16807) % 2147483647; return s / 2147483647; }; };
    form(title, [
        { key: "x", label: T("Horizontal scale"), value: 100, unit: "%" }, { key: "y", label: T("Vertical scale"), value: 100, unit: "%" },
        { key: "dx", label: T("Move horizontally"), type: "len", value: 0 }, { key: "dy", label: T("Move vertically"), type: "len", value: 0 },
        { key: "a", label: T("Angle"), value: 0, unit: "\u00b0" }, { key: "random", label: T("Random"), type: "check", value: false }
    ], function (v) { run(v, rnd()); commit(title); }, { preview: function (v, s) { if (s) { run(v, rnd()); } else { f.back(); live(); } } });
}
