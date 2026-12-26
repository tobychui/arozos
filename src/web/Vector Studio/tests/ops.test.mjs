/*
    Vector Studio - commands on objects: pathfinder, cutting, joining,
    order, align, blends, and undo of all of them
*/

import { check, near, done } from "./check.mjs";
import { newDoc, make, insert, bounds, boundsOf, History, transform, clone, snapshot, walk, layerOf, usable } from "../js/core/model.js";
import { rect, ellipse } from "../js/core/shapes.js";
import { solid, SWATCHES } from "../js/core/color.js";
import { subArea, polySub, insideSubs, scaleAt, rotateAt, subLength } from "../js/core/geom.js";
import * as O from "../js/core/ops.js";

function sheet() {
    const d = newDoc({ width: 400, height: 300 }), l = d.root.children[0];
    return {
        d: d, l: l,
        box: function (x, y, w, h, c, o) { return insert(l, make(d, "path", Object.assign({ subs: rect(x, y, w, h), fill: solid(c || "#ff0000"), stroke: null, sw: 1 }, o))); },
        oval: function (x, y, a, b, c, o) { return insert(l, make(d, "path", Object.assign({ subs: ellipse(x, y, a, b), fill: solid(c || "#00ff00"), stroke: null, sw: 1 }, o))); },
        line: function (p, o) { return insert(l, make(d, "path", Object.assign({ subs: [polySub(p.map(function (q) { return { x: q[0], y: q[1] }; }), false)], fill: null, stroke: solid("#000000"), sw: 2 }, o))); }
    };
}
const area = function (n) { return n.children ? n.children.reduce(function (s, c) { return s + area(c); }, 0) : Math.abs(n.subs.reduce(function (s, q) { return s + subArea(q); }, 0)); };

/* pathfinder: areas of two overlapping squares are known */
for (const [kind, want, color] of [["unite", 17500, "#0000ff"], ["front", 7500, "#ff0000"], ["inter", 2500, "#0000ff"], ["excl", 15000, "#0000ff"], ["back", 7500, "#0000ff"]]) {
    const s = sheet(), a = s.box(0, 0, 100, 100, "#ff0000"), b = s.box(50, 50, 100, 100, "#0000ff");
    const r = O.pathfinder(s.d, [a, b], kind);
    near(kind + " area", area(r[0]), want, 0.01);
    check(kind + " colour", r[0].fill.c === color, r[0].fill.c);
    check(kind + " leaves one object", s.l.children.length === 1 && s.l.children[0] === r[0]);
}
{
    const s = sheet(), a = s.box(0, 0, 100, 100, "#ff0000"), b = s.box(50, 50, 100, 100, "#0000ff");
    const g = O.pathfinder(s.d, [a, b], "divide")[0];
    check("divide gives three parts in a group", g.type === "group" && g.children.length === 3);
    near("divide keeps the area", area(g), 17500, 0.01);
    check("the overlap takes the colour in front", g.children.filter(function (n) { return n.fill.c === "#0000ff"; }).length === 2);
}
{
    const s = sheet(), a = s.box(0, 0, 100, 100, "#ff0000"), b = s.box(50, 0, 100, 100, "#ff0000"), c = s.box(120, 0, 100, 100, "#00ff00");
    const g = O.pathfinder(s.d, [a, b, c], "merge")[0];
    check("merge joins equal colours", g.children.length === 2);
    near("merge area", area(g), 22000, 0.01);
}
{
    const s = sheet(), a = s.box(0, 0, 100, 100, "#ff0000"), b = s.box(50, 0, 100, 100, "#00ff00"), c = s.box(25, 25, 50, 50, "#000000");
    const g = O.pathfinder(s.d, [a, b, c], "crop")[0];
    near("crop keeps what lies in the top shape", area(g), 2500, 0.01);
    check("crop drops the top shape", g.children.every(function (n) { return n.fill.c !== "#000000"; }));
}
{
    const s = sheet(), a = s.box(0, 0, 100, 100), b = s.box(50, 50, 100, 100);
    const g = O.pathfinder(s.d, [a, b], "outline")[0];
    check("outline cuts the edges at the crossings", g.children.length === 4 && g.children.every(function (n) { return n.stroke && !n.fill; }), g.children.length);
    near("outline length", g.children.reduce(function (l, n) { return l + subLength(n.subs[0]); }, 0), 800, 0.01);
}
check("type is no shape for the pathfinder", (function () { const s = sheet(), a = s.box(0, 0, 9, 9), t = insert(s.l, make(s.d, "text", { kind: "point", m: [1, 0, 0, 1, 0, 0], align: "left", style: { size: 10 }, runs: [{ t: "a" }] })); return O.pathfinder(s.d, [a, t], "unite") === null; })());

/* eraser */
{
    const s = sheet(), a = s.box(0, 0, 100, 100), parts = O.erase(s.d, a, rect(40, -10, 20, 200));
    check("erasing across a square leaves two parts", parts.length === 2);
    near("and the right area", parts.reduce(function (t, n) { return t + area(n); }, 0), 8000, 0.01);
    check("erasing beside it does nothing", O.erase(s.d, a, rect(200, 0, 10, 10)) === null);
    const l = s.line([[0, 0], [100, 0]]), q = O.erase(s.d, l, rect(40, -5, 20, 10));
    check("a line loses its middle", q.length === 2 && Math.abs(subLength(q[0].subs[0]) - 40) < 0.01 && Math.abs(subLength(q[1].subs[0]) - 40) < 0.01);
    check("a shape under the region vanishes", O.erase(s.d, a, rect(-5, -5, 120, 120)).length === 0);
}
/* knife */
{
    const s = sheet(), a = s.box(0, 0, 100, 100), r = O.knife(s.d, a, [{ x: -10, y: 30 }, { x: 50, y: 30 }, { x: 110, y: 30 }]);
    check("the knife makes two parts", r && r.length === 2);
    const p = r.map(area).sort(function (x, y) { return x - y; });
    near("knife part 1", p[0], 3000, 0.1);
    near("knife part 2", p[1], 7000, 0.1);
    check("a cut that misses does nothing", O.knife(s.d, a, [{ x: 200, y: 0 }, { x: 200, y: 90 }]) === null);
    const o = s.oval(200, 100, 50, 40), v = O.knife(s.d, o, [{ x: 200, y: 20 }, { x: 205, y: 100 }, { x: 200, y: 180 }]);
    near("curved shapes keep their area", v.reduce(function (t, n) { return t + area(n); }, 0), area(o), 0.05);
}
/* scissors */
{
    const s = sheet(), a = s.box(0, 0, 100, 100);
    O.scissors(s.d, a, 0, 0, 0.5);
    check("scissors open a closed path", !a.subs[0].closed && a.subs[0].pts.length === 6);
    near("at the place", a.subs[0].pts[0].x, 50, 1e-9);
    const r = O.scissors(s.d, a, 0, 2, 0.5);
    check("and split an open one", r.length === 2 && s.l.children.length === 2);
    near("nothing is lost", subLength(r[0].subs[0]) + subLength(r[1].subs[0]), 400, 1e-6);
    check("the end of a path cannot be cut", O.scissors(s.d, r[0], 0, 0, 0) === null);
}
/* join and average */
{
    const s = sheet(), a = s.line([[0, 0], [50, 0]]), b = s.line([[50, 40], [0, 40]]), c = s.line([[50, 0], [50, 40]]);
    const r = O.joinAll(s.d, [a, b, c]);
    check("joining leaves one path", r.length === 1 && s.l.children.length === 1);
    check("ends in one place become one anchor", r[0].subs[0].pts.length === 4 && !r[0].subs[0].closed, r[0].subs[0].pts.length);
    O.joinAll(s.d, r);
    check("joining once more closes it", r[0].subs[0].closed);
    near("area of the closed path", area(r[0]), 2000, 1e-6);
    O.average([{ n: r[0], p: r[0].subs[0].pts[0] }, { n: r[0], p: r[0].subs[0].pts[1] }], "x");
    near("average", r[0].subs[0].pts[0].x, r[0].subs[0].pts[1].x, 1e-9);
}
/* compound paths and masks */
{
    const s = sheet(), a = s.box(0, 0, 100, 100), b = s.box(25, 25, 50, 50, "#0000ff");
    const c = O.makeCompound(s.d, [a, b])[0];
    check("a compound path has a hole", !insideSubs(c.subs, c.rule, 50, 50) && insideSubs(c.subs, c.rule, 10, 10));
    check("and the colour of the lowest shape", c.fill.c === "#ff0000");
    check("release gives two paths", O.releaseCompound(s.d, [c]).length === 2 && s.l.children.length === 2);
}
{
    const s = sheet(), a = s.box(0, 0, 100, 100), b = s.oval(50, 50, 20, 20);
    const g = O.makeClip(s.d, [a, b])[0];
    check("a mask is a clip group", g.clip === 1 && g.children.length === 2 && g.children[1] === b && !b.fill);
    near("its size is that of the mask", bounds(g).x1 - bounds(g).x0, 40, 1e-9);
    const r = O.releaseClip([g]);
    check("release returns the parts", r.length === 2 && s.l.children.length === 2);
}
/* order */
{
    const s = sheet(), n = [s.box(0, 0, 9, 9), s.box(1, 0, 9, 9), s.box(2, 0, 9, 9), s.box(3, 0, 9, 9)];
    const order = function () { return s.l.children.map(function (c) { return n.indexOf(c); }).join(""); };
    O.arrangeOrder([n[0], n[1]], "front"); check("to front", order() === "2301", order());
    O.arrangeOrder([n[0], n[1]], "back"); check("to back", order() === "0123", order());
    O.arrangeOrder([n[0], n[1]], "forward"); check("forward", order() === "2013", order());
    O.arrangeOrder([n[0], n[1]], "backward"); check("backward", order() === "0123", order());
    O.arrangeOrder([n[2], n[3]], "forward"); check("the front stays the front", order() === "0123", order());
}
/* align */
{
    const s = sheet(), a = s.box(0, 0, 10, 10), b = s.box(30, 40, 20, 20), c = s.box(100, 100, 30, 10), all = [a, b, c];
    O.align(all, "al", boundsOf(all));
    check("align left", all.every(function (n) { return Math.abs(bounds(n).x0) < 1e-9; }));
    O.align(all, "am", { x0: 0, y0: 0, x1: 100, y1: 100 });
    check("align to the middle", all.every(function (n) { return Math.abs(bounds(n).y0 + bounds(n).y1 - 100) < 1e-9; }));
}
{
    const s = sheet(), a = s.box(0, 0, 10, 10), b = s.box(12, 0, 20, 10), c = s.box(90, 0, 10, 10);
    O.distribute([a, b, c], "sh");
    near("equal gaps", bounds(b).x0 - 10, 90 - bounds(b).x1, 1e-9);
    O.distribute([a, b, c], "sh", { gap: 5, key: b });
    near("a given gap before", bounds(b).x0 - bounds(a).x1, 5, 1e-9);
    near("a given gap after", bounds(c).x0 - bounds(b).x1, 5, 1e-9);
}
/* strokes and offsets */
{
    const s = sheet(), a = s.box(10, 10, 100, 100, "#ff0000", { stroke: solid("#0000ff"), sw: 10 }), r = O.expandAll(s.d, [a], "stroke");
    check("outline stroke makes fill and stroke", r[0].type === "group" && r[0].children.length === 2);
    near("area of the outlined stroke", area(r[0].children[1]), 4000, 0.5);
    const i = s.box(10, 10, 100, 100, "#ff0000", { stroke: solid("#0000ff"), sw: 10, sal: "i", fill: null }), q = O.expandAll(s.d, [i], "stroke");
    near("a stroke inside", area(q[0]), 3600, 0.5);
    const b = s.box(0, 0, 100, 100), o = O.offsetNodes(s.d, [b], 10, "miter", 4);
    near("offset grows", area(o[0]), 14400, 0.5);
    check("the larger copy lies below", s.l.children.indexOf(o[0]) < s.l.children.indexOf(b));
}
/* simplify and add anchors */
{
    const s = sheet(), e = s.oval(100, 100, 80, 60), before = area(e);
    O.addAnchors(e); O.addAnchors(e); O.addAnchors(e);
    check("adding anchors doubles them", e.subs[0].pts.length === 32);
    near("and keeps the shape", area(e), before, 1e-3);
    const r = O.simplify(e, 0.3, 50);
    check("simplify removes most of them", r.after <= 12, r.after);
    near("and stays close", area(e), before, before * 0.005);
    const b = s.box(0, 0, 50, 50);
    O.addAnchors(b);
    O.simplify(b, 0.2, 50);
    check("corners survive", b.subs[0].pts.length === 4, b.subs[0].pts.length);
}
/* blends */
{
    const s = sheet(), a = s.box(0, 0, 20, 20, "#ff0000"), b = s.oval(210, 10, 10, 10, "#0000ff"), r = O.blendPaths(s.d, a, b, 3);
    check("three steps", r.length === 3);
    near("evenly placed", (bounds(r[1]).x0 + bounds(r[1]).x1) / 2, 110, 0.5);
    check("colours in between", /^#(7f|80)00(7f|80)$/.test(r[1].fill.c), r[1].fill.c);
    near("sizes in between", bounds(r[1]).x1 - bounds(r[1]).x0, 20, 0.5);
}
/* divide objects below */
{
    const s = sheet(), a = s.box(0, 0, 100, 100), k = s.oval(100, 50, 30, 30), r = O.divideBelow(s.d, k);
    check("the cutter is used up", r.length === 2 && s.l.children.length === 2 && !k._p);
    near("nothing is lost", r.reduce(function (t, n) { return t + area(n); }, 0), 10000, 0.05);
    check("the old shape is gone", !a._p);
}
/* colours and cleaning */
{
    const s = sheet(), a = s.box(0, 0, 9, 9, "#ff8000");
    O.recolor([a], O.COLOR_EDITS.invert);
    check("invert", a.fill.c === "#007fff", a.fill.c);
    check("no shift keeps a colour", O.shiftColor("#3366cc", 0, 0, 0) === "#3366cc", O.shiftColor("#3366cc", 0, 0, 0));
    s.box(0, 0, 5, 5, "#000000", { fill: null });
    insert(s.l, make(s.d, "path", { subs: [polySub([{ x: 1, y: 1 }], false)], fill: null, stroke: solid("#000000"), sw: 1 }));
    check("clean up finds both", O.cleanUp(s.d, { points: 1, paints: 1, texts: 1 }) === 2 && s.l.children.length === 1);
}
/* undo: every command goes back exactly */
{
    const s = sheet(), a = s.box(0, 0, 100, 100), b = s.oval(100, 100, 50, 50), c = s.box(200, 0, 30, 30), h = new History(s.d);
    const look = function () { return JSON.stringify(snapshot(s.d.root)); }, states = [look()], live = function () { return s.l.children.slice(); };
    const steps = [
        function () { O.pathfinder(s.d, [a, b], "unite"); }, function () { transform(live()[0], rotateAt(30, 50, 50)); }, function () { O.group(s.d, live()); },
        function () { transform(live()[0], scaleAt(2, 0.5, 10, 10)); }, function () { O.ungroup(live()); }, function () { O.arrangeOrder([live()[0]], "front"); },
        function () { insert(s.l, clone(s.d, live()[0])); }, function () { O.expandAll(s.d, live(), "all"); }, function () { live()[0].hidden = 1; O.recolor(live(), O.COLOR_EDITS.gray); }
    ];
    steps.forEach(function (f, i) { f(); if (h.commit("s" + i, [])) { states.push(look()); } });
    const top = h.at;
    let ok = true;
    for (let i = top - 1; i >= 0; i--) { h.undo(); if (look() !== states[i]) { ok = false; } }
    check("undo returns every state", ok && !h.canUndo);
    check("undone to the saved state is not dirty", !h.dirty);
    ok = true;
    for (let i = 1; i <= top; i++) { h.redo(); if (look() !== states[i]) { ok = false; } }
    check("redo too", ok && !h.canRedo && h.dirty);
    let links = true;
    walk(s.d.root, function (n) { if (n.children) { n.children.forEach(function (k) { if (k._p !== n) { links = false; } }); } });
    check("parents are right after undo", links && layerOf(live()[0]) === s.l && usable(live()[live().length - 1]));
    check("no change, no undo step", h.commit("nothing", []) === false);
    h.go(1);
    transform(live()[0], rotateAt(5, 0, 0));
    h.revert();
    check("revert drops a live change", look() === states[1]);
    transform(live()[0], rotateAt(5, 0, 0));
    h.commit("new way", []);
    check("a new change drops what was undone", !h.canRedo && h.items.length === 3);
    check("swatches exist", SWATCHES.length > 2 && c);
}
done("commands and undo");
