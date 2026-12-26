/*
    Vector Studio - gradient, eyedropper, measure, blend, shape builder,
    artboard, hand and zoom
*/

import { app, on, emit, sel, setSel, sorted, live, commit, T, add, freeze, doc } from "../state.js";
import { toScreen, hit, dot, square, lineTo, tag, inDoc, path2d, lastHover, grab, zoomStep, zoomTo, fitBox, boardBox } from "../stage.js";
import { cursor } from "../icons.js";
import { form, message, fmt, lenText } from "../ui.js";
import * as snap from "../snap.js";
import { painted, setPaint, look, setMany } from "../paint.js";
import { make, insert, touch, leaves, transform, bounds, usable, isWithin, clone, NAMES } from "../../core/model.js";
import { mul, apply, translate, boxOk, boxesTouch, inBox, insideSubs } from "../../core/geom.js";
import { isGradient, clonePaint, paintAt, solid, GRADIENTS } from "../../core/color.js";
import { faces, unite, subtract } from "../../core/boolean.js";
import { areaOf, pathLike, replace, blendPaths, smoothSteps } from "../../core/ops.js";
import { styleRange, textOf } from "../../core/text.js";
import { tool, remember, setTool } from "./kit.js";
import { drawBand } from "./select.js";

/* ---------- gradient ---------- */

let gd = null;
const which = function () { return app.which; };
function gradientOf(n) { const p = which() === "stroke" ? n.stroke : n.fill; return isGradient(p) && p.m ? p : null; }
function ends(p) { const a = apply(p.m, 0, 0), b = apply(p.m, 1, 0); return { a: a, b: b, c: p.t === "rad" ? apply(p.m, 0, 1) : null }; }
tool({
    id: "gradient", name: "Gradient Tool", icon: "gradient", key: "G", cursor: "crosshair",
    grab: function (ev) {
        const l = painted(), p = l.length && gradientOf(l[0]);
        if (!p) { return null; }
        const e = ends(p), near = function (q, r) { const s = toScreen(q.x, q.y); return Math.hypot(s.x - ev.sx, s.y - ev.sy) < (r || 7); };
        if (near(e.b)) { return { t: "end" }; }
        if (e.c && near(e.c)) { return { t: "side" }; }
        for (let i = 0; i < p.stops.length; i++) { const o = p.stops[i].o, q = { x: e.a.x + (e.b.x - e.a.x) * o, y: e.a.y + (e.b.y - e.a.y) * o }; if (o > 0.001 && o < 0.999 && near(q, 6)) { return { t: "stop", i: i }; } }
        if (near(e.a)) { return { t: "start" }; }
        return null;
    },
    down: function (ev) { gd = { g: this.grab(ev), f: freeze(painted()), nodes: painted() }; snap.begin([]); },
    drag: function (ev) {
        if (!gd || !gd.nodes.length) { return; }
        gd.f.back();
        const l = gd.nodes, old = gradientOf(l[0]);
        const p = clonePaint(old || (isGradient(app.paint[which()]) ? app.paint[which()] : app.lastPaint.grad || GRADIENTS[0]));
        const q = snap.point(ev.x, ev.y, { shift: ev.shift, from: gd.g && old ? apply(old.m, 0, 0) : ev.from });
        if (gd.g && old) {
            const e = ends(old);
            if (gd.g.t === "stop") { const d = Math.hypot(e.b.x - e.a.x, e.b.y - e.a.y) || 1, o = ((ev.x - e.a.x) * (e.b.x - e.a.x) + (ev.y - e.a.y) * (e.b.y - e.a.y)) / d / d; p.stops[gd.g.i].o = Math.max(0, Math.min(1, Math.round(o * 1000) / 1000)); p.stops.sort(function (a, b) { return a.o - b.o; }); }
            else if (gd.g.t === "start") { p.m = mul(translate(q.x - e.a.x, q.y - e.a.y), p.m); }
            else if (gd.g.t === "side") { p.m = [p.m[0], p.m[1], ev.x - e.a.x, ev.y - e.a.y, p.m[4], p.m[5]]; }
            else { p.m = line(e.a, q, p.t, old); }
        } else { p.m = line(ev.from, q, p.t, null); }
        setPaint(which(), p, true, true);
        gd.done = true;
    },
    drop: function () { snap.end(); if (gd && gd.done) { commit(T("Gradient")); } gd = null; },
    click: function (ev) {
        snap.end();
        const g = gd;
        gd = null;
        if (g && g.g) { return; }
        // a click lays the last gradient over the object
        const n = hit(ev.x, ev.y);
        if (n && !sel().some(function (s) { return isWithin(n, s); })) { setSel([n]); return; }
        if (painted().length && !gradientOf(painted()[0])) { setPaint(which(), Object.assign(clonePaint(app.lastPaint.grad || GRADIENTS[0]), { angle: 0 })); }
    },
    cancel: function () { snap.end(); if (gd && gd.done) { gd.f.back(); gd = null; live(); return true; } gd = null; return false; },
    draw: function (c) {
        snap.draw();
        painted().slice(0, 30).forEach(function (n, k) {
            const p = gradientOf(n);
            if (!p) { return; }
            const e = ends(p), a = toScreen(e.a.x, e.a.y), b = toScreen(e.b.x, e.b.y);
            if (p.t === "rad") { c.save(); c.setLineDash([4, 3]); inDoc(function (x, u) { x.beginPath(); x.save(); x.transform(p.m[0], p.m[1], p.m[2], p.m[3], p.m[4], p.m[5]); x.arc(0, 0, 1, 0, Math.PI * 2); x.restore(); x.lineWidth = u; x.strokeStyle = "#333"; x.stroke(); }); c.restore(); }
            lineTo(a, b, "#fff", null, 5);
            lineTo(a, b, "#222", null, 3);
            if (k) { return; }
            p.stops.forEach(function (s) { const q = { x: a.x + (b.x - a.x) * s.o, y: a.y + (b.y - a.y) * s.o }; dot(q.x, q.y, 5, s.c, "#fff"); c.beginPath(); c.arc(q.x, q.y, 6, 0, 7); c.strokeStyle = "#222"; c.lineWidth = 1; c.stroke(); });
            square(b.x, b.y, 4, "#fff", "#222");
            if (e.c) { const s = toScreen(e.c.x, e.c.y); dot(s.x, s.y, 4, "#fff", "#222"); }
        });
    }
});
function line(a, b, type, old) {
    let dx = b.x - a.x, dy = b.y - a.y;
    if (Math.hypot(dx, dy) < 1e-3) { dx = 1e-3; }
    // a round gradient keeps its shape when it is turned or pulled
    const k = old ? Math.hypot(old.m[2], old.m[3]) / (Math.hypot(old.m[0], old.m[1]) || 1) : 1;
    return [dx, dy, -dy * k, dx * k, a.x, a.y];
}

/* ---------- eyedropper and measure ---------- */

tool({
    id: "eyedrop", name: "Eyedropper Tool", icon: "eyedrop", key: "I", cursor: cursor("eyedrop", 4, 16),
    click: function (ev) {
        const n = hit(ev.x, ev.y);
        if (!n) { return; }
        if (ev.alt) {
            // the other way round: give the current look to what is clicked
            const l = look(), was = sel();
            setSel([n]);
            setMany({ fill: l.fill, stroke: l.stroke, sw: l.sw || 1 }, T("Eyedropper"));
            setSel(was);
            return;
        }
        if (n.type === "image" || n.type === "raw") { return; }
        if (ev.shift) { const c = paintAt(n.fill || n.stroke, ev.x, ev.y); if (c) { setPaint(app.which, solid(c)); } return; }
        const targets = painted().filter(function (t) { return t !== n; });
        app.paint.fill = clonePaint(n.fill);
        app.paint.stroke = n.sw > 0 ? clonePaint(n.stroke) : null;
        app.paint.sw = n.sw || 1;
        const keep = ["cap", "join", "miter", "dash", "dashOff", "sal", "arrS", "arrE", "arrK", "prof", "nib"];
        targets.forEach(function (t) {
            const from = bounds(n), to = bounds(t), fit = function (p) { return isGradient(p) && boxOk(from) && boxOk(to) ? Object.assign(clonePaint(p), { m: mul([(to.x1 - to.x0) / (from.x1 - from.x0 || 1), 0, 0, (to.y1 - to.y0) / (from.y1 - from.y0 || 1), to.x0 - from.x0 * (to.x1 - to.x0) / (from.x1 - from.x0 || 1), to.y0 - from.y0 * (to.y1 - to.y0) / (from.y1 - from.y0 || 1)], p.m) }) : clonePaint(p); };
            if (t.type === "text") { styleRange(t, 0, textOf(t).length, { fill: fit(n.fill) }); if (n.type === "text") { styleRange(t, 0, textOf(t).length, Object.assign({}, n.style)); t.align = n.align; } } else { t.fill = fit(n.fill); }
            t.stroke = n.sw > 0 ? fit(n.stroke) : null;
            t.sw = n.sw || 1;
            keep.forEach(function (k) { if (n[k] === undefined) { delete t[k]; } else { t[k] = JSON.parse(JSON.stringify(n[k])); } });
            ["opacity", "blend"].forEach(function (k) { if (n[k] === undefined) { delete t[k]; } else { t[k] = n[k]; } });
            touch(t);
        });
        if (n.type === "text") { app.typeNext = Object.assign({}, n.style); app.prefs.font = n.style.font; app.prefs.fontSize = n.style.size; }
        if (targets.length) { commit(T("Eyedropper")); }
        emit("paint");
    }
});

let rule = null;
tool({
    id: "measure", name: "Measure Tool", icon: "measure", key: "", cursor: "crosshair",
    leave: function () { rule = null; },
    down: function (ev) { snap.begin([]); const p = snap.point(ev.x, ev.y); rule = { a: p, b: p }; },
    drag: function (ev) { rule.b = snap.point(ev.x, ev.y, { shift: ev.shift, from: rule.a }); app.measure = rule; emit("measure"); },
    drop: function () { snap.end(); }, click: function () { snap.end(); rule = null; app.measure = null; emit("measure"); },
    draw: function () {
        snap.draw();
        if (!rule) { return; }
        const a = toScreen(rule.a.x, rule.a.y), b = toScreen(rule.b.x, rule.b.y), dx = rule.b.x - rule.a.x, dy = rule.b.y - rule.a.y;
        lineTo(a, b, "#fff", null, 3); lineTo(a, b, "#e8554d", null, 1.5);
        dot(a.x, a.y, 3, "#e8554d", "#fff"); dot(b.x, b.y, 3, "#e8554d", "#fff");
        tag(b.x + 12, b.y + 12, [lenText(Math.hypot(dx, dy), null, 2), "W: " + lenText(Math.abs(dx), null, 2), "H: " + lenText(Math.abs(dy), null, 2), fmt(-Math.atan2(dy, dx) * 180 / Math.PI, 1) + "\u00b0"]);
    }
});

/* ---------- blend ---------- */

let first = null;
export function blendDialog() {
    const b = app.prefs.blend || { how: "smooth", steps: 8, dist: 20 };
    form(T("Blend Options"), [{ key: "how", label: T("Spacing"), type: "select", value: b.how, options: [["smooth", T("Smooth Color")], ["steps", T("Specified Steps")], ["dist", T("Specified Distance")]] }, { key: "steps", label: T("Steps"), value: b.steps, min: 1, max: 500 }, { key: "dist", label: T("Distance"), type: "len", value: b.dist, min: 0.1 }],
        function (v) { remember("blend", { how: v.how, steps: Math.round(v.steps), dist: v.dist }); });
}
export function blendNodes(list) {
    const bad = function () { message(T("Blend"), T("A blend needs two or more paths.")); };
    if (list.length < 2 || list.some(function (n) { return n.type !== "path"; })) { bad(); return; }
    const o = app.prefs.blend || { how: "smooth" }, all = [list[0]];
    for (let i = 1; i < list.length; i++) {
        const a = list[i - 1], b = list[i], x = bounds(a), y = bounds(b), far = Math.hypot(x.x0 + x.x1 - y.x0 - y.x1, x.y0 + x.y1 - y.y0 - y.y1) / 2;
        const n = o.how === "steps" ? o.steps : o.how === "dist" ? Math.max(1, Math.min(500, Math.round(far / Math.max(0.1, o.dist)) - 1)) : smoothSteps(a, b);
        blendPaths(doc(), a, b, n).forEach(function (p) { all.push(p); });
        all.push(b);
    }
    const g = make(doc(), "group", { name: T("Blend") });
    replace(list, [g]);
    all.forEach(function (n) { insert(g, n); });
    setSel([g]);
    commit(T("Blend"));
}
tool({
    id: "blend", name: "Blend Tool", icon: "blend", key: "W", cursor: cursor("blend", 4, 14), setup: blendDialog,
    leave: function () { first = null; },
    click: function (ev) {
        const n = hit(ev.x, ev.y);
        if (!n || n.type !== "path") { first = null; if (!n) { setSel([]); } return; }
        if (!first || first === n || !first._p) { first = n; setSel([n]); return; }
        const a = first;
        first = null;
        blendNodes([a, n]);
    }
});

/* ---------- shape builder ---------- */

let build = null;
function parts() {
    const l = leaves(sorted()).filter(function (n) { return n.type === "path" && usable(n); });
    if (l.length < 2 || l.length > 60) { return null; }
    const key = l.map(function (n) { return n.id; }).join() + app.tab.hist.at;
    if (!build || build.key !== key) { build = { key: key, nodes: l, faces: faces(l.map(areaOf)), hit: new Set() }; }
    return build;
}
on("change", function (e) { if (!e.live) { build = null; } });
function faceAt(b, x, y) { return b.faces.findIndex(function (f) { return insideSubs(f.subs, "nonzero", x, y); }); }
tool({
    id: "build", name: "Shape Builder Tool", icon: "build", key: "Shift+M",
    pointer: function (ev) { return cursor("select", 6, 3, ev && ev.alt ? "minus" : "plus"); },
    down: function (ev) { const b = parts(); if (!b) { return; } b.hit = new Set(); const i = faceAt(b, ev.x, ev.y); if (i >= 0) { b.hit.add(i); } },
    fine: function (ev) { this.drag(ev); },
    drag: function (ev) { const b = parts(); if (b) { const i = faceAt(b, ev.x, ev.y); if (i >= 0) { b.hit.add(i); } } },
    drop: function (ev) { this.apply(ev); },
    click: function (ev) {
        if (!parts()) { const n = hit(ev.x, ev.y); if (n) { setSel(ev.shift ? sel().concat([n]) : [n]); } else { setSel([]); } if (n && sel().length < 2) { app.status(T("Select two or more overlapping paths, then drag across the areas to join.")); } return; }
        this.apply(ev);
    },
    apply: function (ev) {
        const b = parts();
        if (!b || !b.hit.size) { return; }
        const got = Array.from(b.hit).map(function (i) { return b.faces[i]; }), region = unite(got.map(function (f) { return { subs: f.subs, rule: "nonzero" }; }));
        // everything under the region is cut away, then the region comes back as one shape
        const top = got[0].flags.lastIndexOf(true), like = b.nodes[top], keep = [], d = doc();
        let last = like;
        b.nodes.forEach(function (n, i) {
            if (!got.some(function (f) { return f.flags[i]; })) { keep.push(n); return; }
            const left = subtract([areaOf(n), { subs: region, rule: "nonzero" }]);
            if (n === like) { last = left.length ? n : null; }
            if (left.length) { n.subs = left; n.rule = "nonzero"; touch(n); keep.push(n); } else if (n === like && !ev.alt) { const p = pathLike(d, region, n, { rule: "nonzero" }); replace([n], [p]); keep.push(p); } else { const p = n._p; p.children.splice(p.children.indexOf(n), 1); touch(p); }
        });
        if (!ev.alt && last) { const p = pathLike(d, region, like, { rule: "nonzero" }); add(p, last._p, last._p.children.indexOf(last) + 1); keep.push(p); }
        build = null;
        setSel(keep);
        commit(ev.alt ? T("Remove Area") : T("Merge Areas"));
    },
    cancel: function () { if (build) { build.hit = new Set(); } return false; },
    draw: function () {
        const b = parts(), ev = lastHover();
        if (!b) { return; }
        const show = new Set(b.hit);
        if (ev) { const i = faceAt(b, ev.x, ev.y); if (i >= 0) { show.add(i); } }
        inDoc(function (c, u) { show.forEach(function (i) { if (!b.faces[i]) { return; } const p = path2d(b.faces[i].subs); c.fillStyle = ev && ev.alt ? "rgba(232,85,77,.35)" : "rgba(120,120,120,.45)"; c.fill(p); c.lineWidth = 2 * u; c.strokeStyle = ev && ev.alt ? "#e8554d" : "#d0021b"; c.stroke(p); }); });
    }
});

/* ---------- artboards ---------- */

let bd = null;
const SPOT = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]], CUR = ["nwse-resize", "ns-resize", "nesw-resize", "ew-resize", "nwse-resize", "ns-resize", "nesw-resize", "ew-resize"];
function gripOf(ev) {
    const a = doc().artboards[app.tab.board];
    return SPOT.findIndex(function (s) { const p = toScreen(a.x + a.w * s[0], a.y + a.h * s[1]); return Math.hypot(p.x - ev.sx, p.y - ev.sy) < 7; });
}
function boardAt(ev) { const l = doc().artboards; if (inBox(boardBox(l[app.tab.board]), ev.x, ev.y, 0)) { return app.tab.board; } return l.findIndex(function (a) { return inBox(boardBox(a), ev.x, ev.y, 0); }); }
function withArt(a) {
    // what lies mostly on an artboard moves with it
    const b = boardBox(a), l = [];
    doc().root.children.forEach(function (y) { if (y.hidden || y.locked) { return; } y.children.forEach(function (n) { const c = bounds(n); if (!n.hidden && !n.locked && boxOk(c) && boxesTouch(b, c) && inBox(b, (c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2, 0)) { l.push(n); } }); });
    return l;
}
tool({
    id: "artboard", name: "Artboard Tool", icon: "artboard", key: "Shift+O", ownEdges: true,
    pointer: function (ev) { if (!ev || !app.tab) { return "default"; } const g = gripOf(ev); return g >= 0 ? CUR[g] : boardAt(ev) >= 0 ? "move" : "crosshair"; },
    enter: function () { setSel([]); },
    down: function (ev) {
        const g = gripOf(ev), i = boardAt(ev), l = doc().artboards;
        snap.begin([]);
        if (g >= 0) { bd = { t: "size", g: g, was: Object.assign({}, l[app.tab.board]) }; }
        else if (i >= 0) { app.tab.board = i; bd = { t: "move", was: Object.assign({}, l[i]) }; emit("view"); emit("board"); } else { bd = { t: "new" }; }
    },
    drag: function (ev) {
        if (!bd) { return; }
        const l = doc().artboards, a = l[app.tab.board];
        if (bd.t === "new") {
            const p = snap.point(ev.from.x, ev.from.y);
            bd.from = { x: Math.round(p.x), y: Math.round(p.y) };
            if (l.length >= 1000) { return; }
            l.push({ id: doc().nextId++, name: nextName(), x: bd.from.x, y: bd.from.y, w: 1, h: 1 });
            app.tab.board = l.length - 1;
            bd.t = "size";
            bd.g = 4;
            bd.was = Object.assign({}, l[app.tab.board]);
            bd.fresh = true;
            live();
            return;
        }
        if (bd.t === "move") {
            let dx = ev.x - ev.from.x, dy = ev.y - ev.from.y;
            if (ev.shift) { const q = snap.hold({ x: 0, y: 0 }, dx, dy); dx = q.x; dy = q.y; }
            if (!bd.art && !bd.copied) {
                const list = app.prefs.moveArt === false ? [] : withArt(a);
                bd.art = freeze(list);
                if (ev.alt) { bd.copied = true; l.push(Object.assign({}, bd.was, { id: doc().nextId++, name: nextName() })); app.tab.board = l.length - 1; bd.art = freeze(copyArt(list)); }
            }
            const b = l[app.tab.board];
            bd.art.back();
            b.x = Math.round(bd.was.x + dx);
            b.y = Math.round(bd.was.y + dy);
            bd.art.nodes.forEach(function (n) { transform(n, translate(b.x - bd.was.x, b.y - bd.was.y)); });
            live();
            return;
        }
        const p = snap.point(ev.x, ev.y), s = SPOT[bd.g], w = bd.was;
        let x0 = w.x, y0 = w.y, x1 = w.x + w.w, y1 = w.y + w.h;
        if (s[0] === 0) { x0 = p.x; } if (s[0] === 1) { x1 = p.x; } if (s[1] === 0) { y0 = p.y; } if (s[1] === 1) { y1 = p.y; }
        if (ev.shift && s[0] !== 0.5 && s[1] !== 0.5 && !bd.fresh) { const k = Math.max((x1 - x0) / w.w, (y1 - y0) / w.h); if (s[0]) { x1 = x0 + w.w * k; } else { x0 = x1 - w.w * k; } if (s[1]) { y1 = y0 + w.h * k; } else { y0 = y1 - w.h * k; } }
        a.x = Math.round(Math.min(x0, x1)); a.y = Math.round(Math.min(y0, y1)); a.w = Math.max(1, Math.round(Math.abs(x1 - x0))); a.h = Math.max(1, Math.round(Math.abs(y1 - y0)));
        live();
    },
    drop: function () { snap.end(); if (bd) { const f = bd.fresh; bd = null; commit(f ? T("New Artboard") : T("Edit Artboard")); emit("board"); } },
    click: function () { snap.end(); bd = null; },
    press: function (e) {
        if (e.key === "Delete" || e.key === "Backspace") { removeBoard(app.tab.board); return true; }
        if (e.key === "Escape" || e.key === "Enter") { setTool("select"); return true; }
        const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (d) { const a = doc().artboards[app.tab.board], k = e.shiftKey ? 10 : 1; a.x += d[0] * k; a.y += d[1] * k; commit(T("Edit Artboard")); return true; }
        return false;
    },
    cancel: function () { snap.end(); bd = null; return false; },
    draw: function (c) {
        snap.draw();
        const l = doc().artboards;
        c.font = "11px 'Segoe UI', Arial, sans-serif";
        l.forEach(function (a, i) {
            const p = toScreen(a.x, a.y), w = a.w * app.tab.view.z, h = a.h * app.tab.view.z, on2 = i === app.tab.board;
            const text = (i + 1 < 10 ? "0" : "") + (i + 1) + " - " + a.name, tw = c.measureText(text).width + 12;
            c.fillStyle = on2 ? "#1a1a1a" : "#3c3c3c"; c.fillRect(Math.round(p.x), Math.round(p.y) - 19, tw, 18); c.fillStyle = "#fff"; c.fillText(text, Math.round(p.x) + 6, Math.round(p.y) - 6);
            if (!on2) { return; }
            c.setLineDash([4, 3]); c.strokeStyle = "#111"; c.lineWidth = 1; c.strokeRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(w), Math.round(h)); c.setLineDash([]);
            SPOT.forEach(function (s) { square(p.x + w * s[0], p.y + h * s[1], 4, "#fff", "#111"); });
            const x = p.x + w / 2, y = p.y + h / 2; lineTo({ x: x - 6, y: y }, { x: x + 6, y: y }, "#1a1a1a"); lineTo({ x: x, y: y - 6 }, { x: x, y: y + 6 }, "#1a1a1a");
            if (bd) { const ev = lastHover(); if (ev) { tag(ev.sx + 14, ev.sy + 14, ["W: " + lenText(a.w, null, 2), "H: " + lenText(a.h, null, 2)]); } }
        });
    }
});
function copyArt(list) { const d = doc(); return list.map(function (n) { const c = clone(d, n), p = n._p; insert(p, c, p.children.indexOf(n) + 1); return c; }); }
export function nextName() { const l = doc().artboards; let k = l.length + 1; while (l.some(function (a) { return a.name === NAMES.board + " " + k; })) { k++; } return NAMES.board + " " + k; }
export function addBoard() {
    const l = doc().artboards, a = l[app.tab.board] || l[0], right = Math.max.apply(null, l.map(function (b) { return b.x + b.w; }));
    l.push({ id: doc().nextId++, name: nextName(), x: right + 20, y: a.y, w: a.w, h: a.h });
    app.tab.board = l.length - 1;
    commit(T("New Artboard"));
    emit("board");
}
export function removeBoard(i) {
    const l = doc().artboards;
    if (l.length < 2) { app.status(T("A document needs at least one artboard.")); return; }
    l.splice(i, 1);
    app.tab.board = Math.max(0, Math.min(l.length - 1, i));
    commit(T("Delete Artboard"));
    emit("board");
}

/* ---------- hand and zoom ---------- */

tool({
    id: "hand", name: "Hand Tool", icon: "hand", key: "H", cursor: cursor("hand", 10, 10),
    down: function (ev) { grab(ev.raw); }, setup: function () { emit("fit"); }
});
let zoomBox = null;
tool({
    id: "zoom", name: "Zoom Tool", icon: "zoom", key: "Z",
    pointer: function (ev) { return ev && ev.alt ? "zoom-out" : "zoom-in"; },
    setup: function () { zoomTo(1); },
    click: function (ev) { zoomStep(ev.alt ? -1 : 1, ev.sx, ev.sy); },
    drag: function (ev) { zoomBox = { x0: Math.min(ev.from.x, ev.x), y0: Math.min(ev.from.y, ev.y), x1: Math.max(ev.from.x, ev.x), y1: Math.max(ev.from.y, ev.y) }; },
    drop: function () { const b = zoomBox; zoomBox = null; if (b && (b.x1 - b.x0) * app.tab.view.z > 8) { fitBox(b, 0); } },
    cancel: function () { zoomBox = null; return false; },
    draw: function () { drawBand(zoomBox); }
});
