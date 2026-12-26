/*
    Vector Studio - fill, stroke and look of what is selected

    The wells, the control bar and the panels all read look() and write
    through the functions here. With nothing selected they set how the next
    object will look.
*/

import { app, sel, selLeaves, live, commit, emit, T, on } from "./state.js";
import { bounds, touch } from "../core/model.js";
import { boxOk } from "../core/geom.js";
import { isGradient, clonePaint, fitGradient, solid } from "../core/color.js";
import { styleRange, styleAt, textOf, STYLE } from "../core/text.js";

const STROKE = { sw: 1, cap: "butt", join: "miter", miter: 4, dash: null, dashOff: 0, sal: null, arrS: null, arrE: null, arrK: 100, prof: null, nib: null };

// objects that take paint: paths and type, without the shape that cuts a mask
export function painted() {
    const l = selLeaves().filter(function (n) { return n.type === "path" || n.type === "text"; });
    return l.filter(function (n) { return l.length === 1 || !(n._p && n._p.clip && n._p.children[n._p.children.length - 1] === n); });
}
function range(n) { const t = app.typing; return t && t.node === n && t.a !== t.b ? [Math.min(t.a, t.b), Math.max(t.a, t.b)] : null; }

function paintOf(n, which) {
    if (which === "stroke") { return n.sw > 0 ? n.stroke : null; }
    if (n.type !== "text") { return n.fill; }
    const r = range(n), list = [];
    let at = 0;
    n.runs.forEach(function (q) { const a = at, b = at + q.t.length; at = b; if (!r || (b > r[0] && a < r[1])) { list.push(q.s && q.s.fill !== undefined ? q.s.fill : n.fill); } });
    return list.every(function (p) { return same(p, list[0]); }) ? list[0] === undefined ? n.fill : list[0] : undefined;
}
function same(a, b) {
    if (!a || !b) { return !a && !b; }
    if (a.t !== b.t) { return false; }
    return a.t === "solid" ? a.c === b.c && (a.a === undefined ? 1 : a.a) === (b.a === undefined ? 1 : b.a) : JSON.stringify(a.stops) === JSON.stringify(b.stops);
}

/*
    look() -> { n, fill, stroke, sw, cap, ... , opacity, blend, mixed: {...} }
    n is how many objects were read; mixed names what differs between them.
*/
let seen = null;
on("change sel paint tab", function () { seen = null; });
export function look() {
    if (seen) { return seen; }
    const l = painted(), o = { n: l.length, mixed: {} };
    if (!l.length) {
        Object.assign(o, STROKE, app.paint, { opacity: 1, blend: "normal" });
        o.fill = app.paint.fill;
        o.stroke = app.paint.stroke;
    } else {
        ["fill", "stroke"].forEach(function (k) {
            const a = paintOf(l[0], k);
            o[k] = a;
            if (a === undefined || l.some(function (n) { const b = paintOf(n, k); return b === undefined || !same(a, b); })) { o.mixed[k] = true; o[k] = null; }
        });
        const lined = l.filter(function (n) { return n.stroke && n.sw > 0; }), src = lined.length ? lined : l;
        Object.keys(STROKE).forEach(function (k) {
            const get = function (n) { return n[k] === undefined ? STROKE[k] : n[k]; }, a = get(src[0]);
            o[k] = k === "sw" && !lined.length ? 0 : a;
            if (src.some(function (n) { return JSON.stringify(get(n)) !== JSON.stringify(a); })) { o.mixed[k] = true; }
        });
    }
    const s = sel();
    if (s.length) {
        o.opacity = s[0].opacity === undefined ? 1 : s[0].opacity;
        o.blend = s[0].blend || "normal";
        if (s.some(function (n) { return (n.opacity === undefined ? 1 : n.opacity) !== o.opacity; })) { o.mixed.opacity = true; }
        if (s.some(function (n) { return (n.blend || "normal") !== o.blend; })) { o.mixed.blend = true; }
    }
    seen = o;
    return o;
}

// the selection's paint becomes the paint of the next object
on("sel", function () {
    if (!painted().length) { return; }
    const l = look();
    if (!l.mixed.fill) { app.paint.fill = clonePaint(l.fill); }
    if (!l.mixed.stroke) { app.paint.stroke = clonePaint(l.stroke); }
    Object.keys(STROKE).forEach(function (k) { if (k !== "prof" && k !== "nib" && !l.mixed[k] && !(k === "sw" && !l.sw)) { app.paint[k] = l[k]; } });
});

export function fitted(p, n) {
    if (!isGradient(p)) { return clonePaint(p); }
    const b = bounds(n);
    return fitGradient(p, boxOk(b) ? b : { x0: 0, y0: 0, x1: 100, y1: 100 }, p.angle || 0);
}

// props of a new object with these outlines
export function newLook(subs, o) {
    const p = app.paint, r = { subs: subs, rule: "nonzero", fill: null, stroke: null, sw: p.sw > 0 ? p.sw : 1 }, probe = { type: "path", subs: subs };
    r.fill = fitted(p.fill, probe);
    r.stroke = fitted(p.stroke, probe);
    ["cap", "join", "miter", "dash", "dashOff", "sal", "arrS", "arrE", "arrK"].forEach(function (k) { if (p[k] !== undefined && p[k] !== null && p[k] !== STROKE[k]) { r[k] = Array.isArray(p[k]) ? p[k].slice() : p[k]; } });
    return Object.assign(r, o);
}

/*
    setPaint(which, paint, live, exact): exact keeps the place of a gradient
    (paint.m) as it is; otherwise gradients are laid over each object, or
    keep the place of the gradient they replace.
*/
export function setPaint(which, p, isLive, exact) {
    const l = painted();
    app.paint[which] = clonePaint(p);
    if (p) { if (p.t === "solid") { app.lastPaint.solid = clonePaint(p); } else { app.lastPaint.grad = clonePaint(p); } }
    if (which === "stroke" && p && !(app.paint.sw > 0)) { app.paint.sw = 1; }
    l.forEach(function (n) {
        const old = which === "stroke" ? n.stroke : n.fill;
        let q = clonePaint(p);
        if (isGradient(q) && !exact) {
            if (isGradient(old) && old.t === q.t && old.m && p.angle === undefined) { q.m = old.m.slice(); if (old.fx || old.fy) { q.fx = old.fx; q.fy = old.fy; } } else { q = fitted(q, n); }
        }
        if (q) { delete q.angle; }
        if (which === "stroke") { n.stroke = q; if (q && !(n.sw > 0)) { n.sw = 1; } }
        else if (n.type === "text") { const r = range(n); if (r) { styleRange(n, r[0], r[1], { fill: q }); } else { styleRange(n, 0, textOf(n).length, { fill: q }); } }
        else { n.fill = q; }
        touch(n);
    });
    seen = null;
    finish(l.length, isLive, which === "fill" ? T("Fill") : T("Stroke"));
}
function finish(n, isLive, label) {
    if (n) { if (isLive) { live(); } else { commit(label); } }
    emit("paint");
}

// strokes: { sw, cap, join, ... }; undefined or a default value removes a setting
export function setStroke(props, isLive) {
    const l = painted();
    Object.keys(props).forEach(function (k) {
        const v = props[k], plain = JSON.stringify(v) === JSON.stringify(STROKE[k]) && k !== "sw";
        if (k !== "prof" && k !== "nib") { app.paint[k] = v; }
        l.forEach(function (n) {
            if (plain) { delete n[k]; } else { n[k] = v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v; }
            if (k === "sw") { if (v > 0 && !n.stroke) { n.stroke = solid("#000000"); } }
            touch(n);
        });
        if (k === "sw" && v > 0 && !l.length && !app.paint.stroke) { app.paint.stroke = solid("#000000"); }
    });
    seen = null;
    finish(l.length, isLive, T("Stroke"));
}

export function setOpacity(v, isLive) { const l = sel(); l.forEach(function (n) { if (v >= 1) { delete n.opacity; } else { n.opacity = Math.max(0, v); } touch(n); }); seen = null; finish(l.length, isLive, T("Opacity")); }
export function setBlend(v) { const l = sel(); l.forEach(function (n) { if (v === "normal") { delete n.blend; } else { n.blend = v; } touch(n); }); seen = null; finish(l.length, false, T("Blending Mode")); }

export function swapPaints() {
    const l = painted(), p = app.paint, f = p.fill;
    p.fill = p.stroke;
    p.stroke = f;
    l.forEach(function (n) { const a = n.fill; n.fill = n.sw > 0 ? n.stroke : null; n.stroke = a; if (a && !(n.sw > 0)) { n.sw = 1; } touch(n); });
    seen = null;
    finish(l.length, false, T("Swap Fill and Stroke"));
}
export function defaultPaints() {
    app.which = "fill";
    setMany({ fill: solid("#ffffff"), stroke: solid("#000000"), sw: 1 }, T("Default Fill and Stroke"));
}
export function setMany(o, label) {
    const l = painted();
    Object.assign(app.paint, { fill: clonePaint(o.fill), stroke: clonePaint(o.stroke), sw: o.sw });
    l.forEach(function (n) { n.fill = fitted(o.fill, n); if (n.runs) { n.runs.forEach(function (r) { if (r.s) { delete r.s.fill; } }); } n.stroke = fitted(o.stroke, n); n.sw = o.sw; touch(n); });
    seen = null;
    finish(l.length, false, label);
}
export function setWhich(w) { app.which = w; emit("paint"); }

/* ---------- type ---------- */

// the texts the character and paragraph settings apply to
export function texts() { return app.typing ? [app.typing.node] : selLeaves().filter(function (n) { return n.type === "text"; }); }

export function typeLook() {
    const l = texts(), out = { n: l.length, mixed: {} };
    if (!l.length) { return Object.assign(out, STYLE, { font: app.prefs.font, size: app.prefs.fontSize, align: "left" }, app.typeNext); }
    let first = true;
    l.forEach(function (n) {
        const r = range(n), text = textOf(n);
        let at = 0;
        const add = function (st) { Object.keys(STYLE).forEach(function (k) { if (first) { out[k] = st[k]; } else if (out[k] !== st[k]) { out.mixed[k] = true; } }); first = false; };
        if (app.typing && !r && app.typing.node === n) { add(Object.assign(styleAt(n, app.typing.b), app.typeNext)); }
        else if (!text) { add(styleAt(n, 0)); }
        else { n.runs.forEach(function (q) { const a = at, b = at + q.t.length; at = b; if (q.t && (!r || (b > r[0] && a < r[1]))) { add(styleAt(n, a + 1)); } }); }
    });
    out.align = l[0].align || "left";
    return out;
}
export function setType(props, isLive) {
    const l = texts();
    if (props.font) { app.prefs.font = props.font; }
    if (props.size) { app.prefs.fontSize = props.size; }
    if (!l.length || (app.typing && !range(app.typing.node))) { app.typeNext = Object.assign({}, app.typeNext, props); }
    l.forEach(function (n) {
        const r = range(n);
        if (app.typing && !r && textOf(n)) { return; }
        styleRange(n, r ? r[0] : 0, r ? r[1] : textOf(n).length, props);
        touch(n);
    });
    finish(l.length, isLive, T("Character"));
    emit("type");
}
export function setAlign(a) { const l = texts(); l.forEach(function (n) { n.align = a; touch(n); }); app.typeNext = Object.assign({}, app.typeNext, { align: a }); finish(l.length, false, T("Paragraph")); emit("type"); }
