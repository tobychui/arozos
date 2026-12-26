/*
    Vector Studio - tools that draw a finished shape in one drag: lines,
    arcs, spirals, grids, rectangles, ellipses, polygons and stars.
    Shift keeps proportions, alt draws from the middle, the space bar moves
    the shape while drawing, and the arrow keys change sides, points,
    corners, rows and columns. A click asks for the numbers.
*/

import { app, live, commit, setSel, T, add, create, remove } from "../state.js";
import { px, keys, tag } from "../stage.js";
import { form, fmt } from "../ui.js";
import * as snap from "../snap.js";
import { newLook } from "../paint.js";
import { touch, make } from "../../core/model.js";
import { polySub } from "../../core/geom.js";
import * as S from "../../core/shapes.js";
import { tool, remember } from "./kit.js";

let work = null;

// frame of a drag after shift, alt and the space bar
function dragBox(ev, square) {
    let w = work.to.x - work.from.x, h = work.to.y - work.from.y;
    if (ev.shift && square) { const k = Math.max(Math.abs(w), Math.abs(h)); w = (w < 0 ? -1 : 1) * k; h = (h < 0 ? -1 : 1) * k; }
    const x0 = ev.alt ? work.from.x - w : Math.min(work.from.x, work.from.x + w), y0 = ev.alt ? work.from.y - h : Math.min(work.from.y, work.from.y + h);
    return { x: x0, y: y0, w: Math.abs(w) * (ev.alt ? 2 : 1), h: Math.abs(h) * (ev.alt ? 2 : 1) };
}
function polar(ev) {
    const dx = work.to.x - work.from.x, dy = work.to.y - work.from.y;
    let a = Math.atan2(dy, dx) * 180 / Math.PI + 90;
    if (ev.shift) { a = 0; }
    return { r: Math.hypot(dx, dy), a: a };
}

/*
    draws(def): build(ev) returns { subs } or { group: [{ subs, props }] },
    size(ev) the text beside the pointer, ask(x, y) the dialog.
*/
function draws(def) {
    tool(Object.assign({
        cursor: "crosshair",
        enter: function () { snap.end(); },
        leave: function () { snap.end(); },
        down: function (ev) { snap.begin([]); const p = snap.point(ev.x, ev.y); work = { from: { x: p.x, y: p.y }, to: { x: p.x, y: p.y }, node: null }; },
        hover: function (ev) { snap.point(ev.x, ev.y); },
        drag: function (ev) {
            if (!work) { return; }
            const p = snap.point(ev.x, ev.y, { shift: def.line && ev.shift, from: work.from });
            if (keys.space) { work.from.x += p.x - work.to.x; work.from.y += p.y - work.to.y; }
            work.to = { x: p.x, y: p.y };
            work.ev = ev;
            this.show();
        },
        show: function () {
            if (!work || !work.ev) { return; }
            const r = def.build(work.ev);
            if (work.node) { const p = work.node._p; p.children.splice(p.children.indexOf(work.node), 1); touch(p); }
            work.node = null;
            if (r) { work.node = add(nodeOf(r)); }
            live();
        },
        drop: function () {
            const w = work;
            work = null;
            snap.end();
            if (w && w.node) { setSel([w.node]); commit(T(def.what)); }
        },
        click: function (ev) { work = null; snap.end(); def.ask(ev.x, ev.y); },
        cancel: function () { if (!work) { return false; } if (work.node) { remove(work.node); } work = null; snap.end(); live(); return true; },
        press: function (e) {
            if (!def.step || !work || !/^Arrow/.test(e.key)) { return false; }
            def.step(e.key.slice(5));
            this.show();
            return true;
        },
        draw: function () { snap.draw(); if (work && work.ev && work.node) { const t = def.size && def.size(work.ev); if (t) { tag(work.ev.sx + 14, work.ev.sy + 14, t); } } }
    }, def));
}
function nodeOf(r) {
    if (r.subs) { return create("path", newLook(r.subs, r.props)); }
    return make(app.tab.doc, "group", { children: r.group.map(function (g) { return create("path", newLook(g.subs, g.props)); }) });
}
function put(r, what) { const n = add(nodeOf(r)); setSel([n]); commit(T(what)); }
const len = function (v) { return fmt(v, 1); };
const wh = function (sq) { return function (ev) { const b = dragBox(ev, sq); return ["W: " + len(b.w), "H: " + len(b.h)]; }; };

function sized(title, what, make2, extra) {
    return function (x, y) {
        const last = app.prefs.lastSize || { w: 100, h: 100 };
        form(T(title), [{ key: "w", label: T("Width"), type: "len", value: last.w, min: 0 }, { key: "h", label: T("Height"), type: "len", value: last.h, min: 0 }].concat(extra ? extra() : []), function (v) {
            remember("lastSize", { w: v.w, h: v.h });
            if (v.w > 0 || v.h > 0) { put(make2(x, y, v.w, v.h, v), what); }
        });
    };
}

draws({
    id: "rect", name: "Rectangle Tool", icon: "rect", key: "M", what: "Rectangle",
    build: function (ev) { const b = dragBox(ev, true); return { subs: S.rect(b.x, b.y, b.w, b.h) }; }, size: wh(true),
    ask: sized("Rectangle", "Rectangle", function (x, y, w, h) { return { subs: S.rect(x, y, w, h) }; })
});
draws({
    id: "round", name: "Rounded Rectangle Tool", icon: "round", key: "", what: "Rounded Rectangle",
    build: function (ev) { const b = dragBox(ev, true), r = Math.min(app.prefs.round, b.w / 2, b.h / 2); return { subs: S.roundRect(b.x, b.y, b.w, b.h, r, r) }; }, size: wh(true),
    step: function (k) { app.prefs.round = k === "Left" ? 0 : k === "Right" ? 1e4 : Math.max(0, Math.min(1e4, app.prefs.round + (k === "Up" ? 1 : -1) * Math.max(1, px(2)))); },
    ask: sized("Rounded Rectangle", "Rounded Rectangle", function (x, y, w, h, v) { remember("round", v.r); return { subs: S.roundRect(x, y, w, h, v.r, v.r) }; }, function () { return [{ key: "r", label: T("Corner Radius"), type: "len", value: Math.min(app.prefs.round, 1000), min: 0 }]; })
});
draws({
    id: "ellipse", name: "Ellipse Tool", icon: "ellipse", key: "L", what: "Ellipse",
    build: function (ev) { const b = dragBox(ev, true); return { subs: S.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2) }; }, size: wh(true),
    ask: sized("Ellipse", "Ellipse", function (x, y, w, h) { return { subs: S.ellipse(x + w / 2, y + h / 2, w / 2, h / 2) }; })
});
draws({
    id: "polygon", name: "Polygon Tool", icon: "polygon", key: "", what: "Polygon",
    build: function (ev) { const p = polar(ev); return { subs: S.polygon(work.from.x, work.from.y, p.r, app.prefs.polygon.n, p.a) }; },
    size: function (ev) { const p = polar(ev); return ["R: " + len(p.r), T("Sides") + ": " + app.prefs.polygon.n]; },
    step: function (k) { const o = app.prefs.polygon; if (k === "Up") { o.n = Math.min(200, o.n + 1); } if (k === "Down") { o.n = Math.max(3, o.n - 1); } },
    ask: function (x, y) {
        const o = app.prefs.polygon;
        form(T("Polygon"), [{ key: "r", label: T("Radius"), type: "len", value: o.r, min: 0.01 }, { key: "n", label: T("Sides"), value: o.n, min: 3, max: 200 }], function (v) { v.n = Math.round(v.n); remember("polygon", { r: v.r, n: v.n }); put({ subs: S.polygon(x, y, v.r, v.n, 0) }, "Polygon"); });
    }
});
draws({
    id: "star", name: "Star Tool", icon: "star", key: "", what: "Star",
    build: function (ev) {
        const p = polar(ev), o = app.prefs.star;
        // ctrl holds the inner radius while the outer one grows
        if (ev.ctrl) { if (work.inner === undefined) { work.inner = p.r * o.r2 / o.r1; } o.r1 = p.r; o.r2 = work.inner; } else { work.inner = undefined; }
        const k = ev.alt ? Math.cos(2 * Math.PI / o.n) / Math.cos(Math.PI / o.n) : o.r2 / o.r1;
        return { subs: S.star(work.from.x, work.from.y, p.r, p.r * (k > 0 ? k : 0.4), o.n, p.a) };
    },
    size: function (ev) { return ["R: " + len(polar(ev).r), T("Points") + ": " + app.prefs.star.n]; },
    step: function (k) { const o = app.prefs.star; if (k === "Up") { o.n = Math.min(200, o.n + 1); } if (k === "Down") { o.n = Math.max(3, o.n - 1); } },
    ask: function (x, y) {
        const o = app.prefs.star;
        form(T("Star"), [{ key: "r1", label: T("Radius 1"), type: "len", value: o.r1, min: 0.01 }, { key: "r2", label: T("Radius 2"), type: "len", value: o.r2, min: 0 }, { key: "n", label: T("Points"), value: o.n, min: 3, max: 200 }], function (v) { v.n = Math.round(v.n); remember("star", { r1: v.r1, r2: v.r2, n: v.n }); put({ subs: S.star(x, y, v.r1, v.r2, v.n, 0) }, "Star"); });
    }
});
draws({
    id: "line", name: "Line Segment Tool", icon: "line", key: "\\", what: "Line", line: true,
    build: function (ev) { const a = work.from, b = work.to; return { subs: [polySub([ev.alt ? { x: 2 * a.x - b.x, y: 2 * a.y - b.y } : a, b], false)], props: { fill: null } }; },
    size: function () { const dx = work.to.x - work.from.x, dy = work.to.y - work.from.y; return [len(Math.hypot(dx, dy)), fmt(-Math.atan2(dy, dx) * 180 / Math.PI, 1) + "\u00b0"]; },
    ask: function (x, y) { form(T("Line Segment"), [{ key: "l", label: T("Length"), type: "len", value: 100, min: 0.01 }, { key: "a", label: T("Angle"), value: 0, unit: "\u00b0" }], function (v) { const a = -v.a * Math.PI / 180; put({ subs: [polySub([{ x: x, y: y }, { x: x + Math.cos(a) * v.l, y: y + Math.sin(a) * v.l }], false)], props: { fill: null } }, "Line"); }); }
});
draws({
    id: "arc", name: "Arc Tool", icon: "arc", key: "", what: "Arc",
    build: function (ev) { const a = work.from, b = work.to; let x = b.x, y = b.y; if (ev.shift) { const k = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)); x = a.x + Math.sign(b.x - a.x || 1) * k; y = a.y + Math.sign(b.y - a.y || 1) * k; } const o = app.prefs.arc || { slope: 0, flip: 0 }; return { subs: S.arc(ev.alt ? 2 * a.x - x : a.x, ev.alt ? 2 * a.y - y : a.y, x, y, o.slope, o.flip, false), props: { fill: null } }; },
    size: wh(true),
    step: function (k) { const o = app.prefs.arc = app.prefs.arc || { slope: 0, flip: 0 }; if (k === "Up") { o.slope = Math.min(100, o.slope + 5); } if (k === "Down") { o.slope = Math.max(-100, o.slope - 5); } if (k === "Left" || k === "Right") { o.flip = o.flip ? 0 : 1; } },
    ask: function (x, y) { const o = app.prefs.arc || { slope: 0 }; form(T("Arc"), [{ key: "w", label: T("Width"), type: "len", value: 100 }, { key: "h", label: T("Height"), type: "len", value: 100 }, { key: "slope", label: T("Slope"), value: o.slope, min: -100, max: 100 }, { key: "closed", label: T("Closed"), type: "check", value: false }], function (v) { put({ subs: S.arc(x, y, x + v.w, y + v.h, v.slope, false, v.closed), props: v.closed ? {} : { fill: null } }, "Arc"); }); }
});
draws({
    id: "spiral", name: "Spiral Tool", icon: "spiral", key: "", what: "Spiral",
    build: function (ev) { const p = polar(ev), o = app.prefs.spiral; return { subs: S.spiral(work.from.x, work.from.y, p.r, o.decay, o.n, o.cw, p.a - 90), props: { fill: null } }; },
    size: function (ev) { return ["R: " + len(polar(ev).r), T("Segments") + ": " + app.prefs.spiral.n]; },
    step: function (k) { const o = app.prefs.spiral; if (k === "Up") { o.n = Math.min(200, o.n + 1); } if (k === "Down") { o.n = Math.max(2, o.n - 1); } if (k === "Left") { o.decay = Math.max(5, o.decay - 1); } if (k === "Right") { o.decay = Math.min(99, o.decay + 1); } },
    ask: function (x, y) { const o = app.prefs.spiral; form(T("Spiral"), [{ key: "r", label: T("Radius"), type: "len", value: o.r, min: 0.01 }, { key: "decay", label: T("Decay"), value: o.decay, min: 5, max: 99.9, unit: "%" }, { key: "n", label: T("Segments"), value: o.n, min: 1, max: 200 }, { key: "cw", label: T("Clockwise"), type: "check", value: !!o.cw }], function (v) { v.n = Math.round(v.n); remember("spiral", { r: v.r, decay: v.decay, n: v.n, cw: v.cw ? 1 : 0 }); put({ subs: S.spiral(x, y, v.r, v.decay, v.n, v.cw, 0), props: { fill: null } }, "Spiral"); }); }
});
function gridOf(x, y, w, h, o) { const l = S.gridLines(x, y, w, h, o.rows - 1, o.cols - 1); return { group: [{ subs: S.rect(x, y, w, h) }].concat(l.map(function (s) { return { subs: [s], props: { fill: null } }; })) }; }
draws({
    id: "grid", name: "Rectangular Grid Tool", icon: "grid", key: "", what: "Rectangular Grid",
    build: function (ev) { const b = dragBox(ev, true); return gridOf(b.x, b.y, b.w, b.h, app.prefs.grid2); },
    size: function () { return app.prefs.grid2.cols + " \u00d7 " + app.prefs.grid2.rows; },
    step: function (k) { const o = app.prefs.grid2; if (k === "Up") { o.rows = Math.min(200, o.rows + 1); } if (k === "Down") { o.rows = Math.max(1, o.rows - 1); } if (k === "Right") { o.cols = Math.min(200, o.cols + 1); } if (k === "Left") { o.cols = Math.max(1, o.cols - 1); } },
    ask: sized("Rectangular Grid", "Rectangular Grid", function (x, y, w, h, v) { const o = { rows: Math.round(v.rows), cols: Math.round(v.cols) }; remember("grid2", o); return gridOf(x, y, w, h, o); }, function () { return [{ key: "rows", label: T("Rows"), value: app.prefs.grid2.rows, min: 1, max: 200 }, { key: "cols", label: T("Columns"), value: app.prefs.grid2.cols, min: 1, max: 200 }]; })
});
function polarOf(x, y, w, h, o) {
    const cx = x + w / 2, cy = y + h / 2, g = [];
    for (let i = o.rings; i >= 1; i--) { g.push({ subs: S.ellipse(cx, cy, w / 2 * i / o.rings, h / 2 * i / o.rings), props: i === o.rings ? {} : { fill: null } }); }
    S.polarLines(cx, cy, w / 2, h / 2, o.spokes).forEach(function (s) { g.push({ subs: [s], props: { fill: null } }); });
    return { group: g };
}
draws({
    id: "polar", name: "Polar Grid Tool", icon: "polar", key: "", what: "Polar Grid",
    build: function (ev) { const b = dragBox(ev, true); return polarOf(b.x, b.y, b.w, b.h, app.prefs.polar); },
    size: function () { return T("Rings") + ": " + app.prefs.polar.rings + ", " + T("Spokes") + ": " + app.prefs.polar.spokes; },
    step: function (k) { const o = app.prefs.polar; if (k === "Up") { o.rings = Math.min(100, o.rings + 1); } if (k === "Down") { o.rings = Math.max(1, o.rings - 1); } if (k === "Right") { o.spokes = Math.min(200, o.spokes + 1); } if (k === "Left") { o.spokes = Math.max(0, o.spokes - 1); } },
    ask: sized("Polar Grid", "Polar Grid", function (x, y, w, h, v) { const o = { rings: Math.round(v.rings), spokes: Math.round(v.spokes) }; remember("polar", o); return polarOf(x, y, w, h, o); }, function () { return [{ key: "rings", label: T("Rings"), value: app.prefs.polar.rings, min: 1, max: 100 }, { key: "spokes", label: T("Spokes"), value: app.prefs.polar.spokes, min: 0, max: 200 }]; })
});

export function drawing() { return !!work; }
