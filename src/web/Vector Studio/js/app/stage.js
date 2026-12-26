/*
    Vector Studio - the canvas

    The drawing itself is live SVG: every object keeps its element, and only
    objects that changed are made again (sync). Everything that is no part of
    the drawing - outlines of the selection, handles, guides, rulers, what a
    tool shows while it works - is painted on one canvas above it (paint).
    Both happen at most once per frame.
*/

import { app, on, emit, doc, sel } from "./state.js";
import { el } from "./ui.js";
import { cursor } from "./icons.js";
import { Defs, toV, displayList, h } from "../core/render.js";
import { boxOk, boxesTouch, inBox, insideSubs, nearestOnSubs, inv, apply, toD } from "../core/geom.js";
import { bounds, layerOf, UNITS } from "../core/model.js";
import { layoutText } from "../core/text.js";
import { applyShapeEffects, shapeEffects } from "../core/fx.js";

const SVG = "http://www.w3.org/2000/svg", XLINK = "http://www.w3.org/1999/xlink", XML = "http://www.w3.org/XML/1998/namespace";
const RULER = 18;

export const stage = { w: 0, h: 0, pane: null, draws: [] };
let svg, view, boards, lines, art, over, ctx, rulers = {}, dpr = 1, parts = new Map(), shownTab = null, wantArt = true, wantPaint = true, ticking = false;

/* ---------- elements ---------- */

function build(v, ns) {
    if (typeof v === "string") { return document.createTextNode(v); }
    if (v.raw !== undefined) {
        // checked markup (cleanMarkup) of raw objects
        const d = new DOMParser().parseFromString('<svg xmlns="' + SVG + '" xmlns:xlink="' + XLINK + '">' + v.raw + "</svg>", "image/svg+xml"), f = document.createDocumentFragment();
        if (!d.querySelector("parsererror")) { Array.from(d.documentElement.childNodes).forEach(function (c) { f.appendChild(document.importNode(c, true)); }); }
        return f;
    }
    const e = document.createElementNS(ns || SVG, v.tag);
    Object.keys(v.attrs).forEach(function (k) {
        if (k === "xlink:href") { e.setAttributeNS(XLINK, k, v.attrs[k]); } else if (k === "xml:space") { e.setAttributeNS(XML, k, v.attrs[k]); } else { e.setAttribute(k, v.attrs[k]); }
    });
    v.kids.forEach(function (c) { e.appendChild(build(c)); });
    return e;
}

// bring the elements of a node and what is below it up to date
function sync(node) {
    let p = parts.get(node);
    const fresh = !p || node._dirty;
    if (!fresh && !node._below) { return p.el; }
    const isGroup = !!node.children;
    if (fresh || isGroup) {
        const defs = new Defs("s" + node.id + "-"), v = toV(node, defs, null), e = build(v);
        let host = e;
        if (isGroup) { while (host.firstChild) { host = host.firstChild; } }
        const d = defs.list.length ? build(h("defs", {}, defs.list)) : null;
        const old = p;
        p = { el: e, host: host, defs: d, kids: old ? old.kids : [] };
        if (d) { svg.appendChild(d); }
        if (old) { if (old.defs) { old.defs.remove(); } if (old.el.parentNode) { old.el.parentNode.replaceChild(e, old.el); } }
        parts.set(node, p);
    }
    if (isGroup) {
        const list = node.clip && node.children.length ? node.children.slice(0, -1) : node.children;
        const want = list.map(sync);
        let at = p.host.firstChild;
        want.forEach(function (w) { if (w === at) { at = at.nextSibling; } else { p.host.insertBefore(w, at); } });
        while (at) { const n = at.nextSibling; at.remove(); at = n; }
        // the cutting shape is only part of the definitions
        if (node.clip && node.children.length) { hush(node.children[node.children.length - 1]); }
        p.kids.forEach(function (k) { if (!node.children.includes(k) && k._p !== node) { forget(k); } });
        p.kids = node.children.slice();
    }
    quiet(node, "_dirty");
    quiet(node, "_below");
    return p.el;
}
function quiet(n, k) { Object.defineProperty(n, k, { value: false, enumerable: false, configurable: true, writable: true }); }
function hush(n) { quiet(n, "_below"); const p = parts.get(n); if (p) { forget(n); } if (n.children) { n.children.forEach(hush); } quiet(n, "_dirty"); }
function forget(n) {
    // an object that moved to another parent is made again there
    const p = parts.get(n);
    if (!p) { return; }
    let r = n;
    while (r._p) { r = r._p; }
    if (r.type === "root" && r === (doc() && doc().root) && p.el.isConnected && !n._p.clip) { return; }
    if (p.defs) { p.defs.remove(); }
    parts.delete(n);
    if (n.children) { n.children.forEach(forget); }
}

function syncAll() {
    const d = doc();
    if (shownTab !== app.tab) {
        shownTab = app.tab;
        parts = new Map();
        Array.from(svg.childNodes).forEach(function (c) { if (c !== view) { c.remove(); } });
        while (art.firstChild) { art.firstChild.remove(); }
    }
    if (!d) { while (boards.firstChild) { boards.firstChild.remove(); } return; }
    // nodes that came back through undo have lost their elements
    d.root.children.forEach(function (l) { ensure(l); });
    const want = d.root.children.map(sync);
    let at = art.firstChild;
    want.forEach(function (w) { if (w === at) { at = at.nextSibling; } else { art.insertBefore(w, at); } });
    while (at) { const n = at.nextSibling; at.remove(); at = n; }
    const key = app.prefs.artboards + JSON.stringify(d.artboards);
    if (boards._key !== key) {
        boards._key = key;
        while (boards.firstChild) { boards.firstChild.remove(); }
        d.artboards.forEach(function (a) { boards.appendChild(build(h("rect", { x: a.x, y: a.y, width: a.w, height: a.h, fill: app.prefs.transGrid ? "url(#vs-check)" : "#ffffff" }))); });
    }
}
function ensure(n) {
    if (!parts.has(n) && !(n._p && n._p.clip && n._p.children[n._p.children.length - 1] === n)) {
        quietly(n);
        return;
    }
    if (n.children) { n.children.forEach(ensure); }
}
function quietly(n) {
    Object.defineProperty(n, "_dirty", { value: true, enumerable: false, configurable: true, writable: true });
    for (let p = n._p; p; p = p._p) { Object.defineProperty(p, "_below", { value: true, enumerable: false, configurable: true, writable: true }); }
    if (n.children) { n.children.forEach(quietly); }
}

/* ---------- places ---------- */

export function toScreen(x, y) { const v = app.tab.view; return { x: x * v.z + v.x, y: y * v.z + v.y }; }
export function toDoc(x, y) { const v = app.tab.view; return { x: (x - v.x) / v.z, y: (y - v.y) / v.z }; }
export function px(n) { return n / (app.tab ? app.tab.view.z : 1); }

export const ZOOMS = [0.0313, 0.0625, 0.0833, 0.125, 0.1667, 0.25, 0.3333, 0.5, 0.6667, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 64];
export function zoomTo(z, sx, sy) {
    if (!app.tab) { return; }
    const v = app.tab.view;
    z = Math.max(0.0313, Math.min(640, z));
    if (sx === undefined) { sx = stage.w / 2; sy = stage.h / 2; }
    v.x = sx - (sx - v.x) * z / v.z;
    v.y = sy - (sy - v.y) * z / v.z;
    v.z = z;
    emit("view");
}
export function zoomStep(dir, sx, sy) {
    const z = app.tab.view.z;
    zoomTo(dir > 0 ? ZOOMS.find(function (q) { return q > z * 1.01; }) || z : ZOOMS.slice().reverse().find(function (q) { return q < z * 0.99; }) || z, sx, sy);
}
export function fitBox(b, pad) {
    if (!app.tab || !boxOk(b)) { return; }
    pad = pad === undefined ? 36 : pad;
    const r = app.prefs.rulers ? RULER : 0, v = app.tab.view, w = Math.max(1e-3, b.x1 - b.x0), hh = Math.max(1e-3, b.y1 - b.y0);
    v.z = Math.max(0.0313, Math.min(640, (stage.w - r - pad * 2) / w, (stage.h - r - pad * 2) / hh));
    v.x = r + (stage.w - r) / 2 - (b.x0 + b.x1) / 2 * v.z;
    v.y = r + (stage.h - r) / 2 - (b.y0 + b.y1) / 2 * v.z;
    v.fresh = false;
    emit("view");
}
export function boardBox(a) { return { x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h }; }
export function fitBoard(i) { const d = doc(); if (d) { app.tab.board = Math.max(0, Math.min(d.artboards.length - 1, i === undefined ? app.tab.board : i)); fitBox(boardBox(d.artboards[app.tab.board])); } }
export function fitAll() { const d = doc(); if (!d) { return; } const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; d.artboards.forEach(function (a) { b.x0 = Math.min(b.x0, a.x); b.y0 = Math.min(b.y0, a.y); b.x1 = Math.max(b.x1, a.x + a.w); b.y1 = Math.max(b.y1, a.y + a.h); }); fitBox(b); }
export function pan(dx, dy) { const v = app.tab.view; v.x += dx; v.y += dy; emit("view"); }

/* ---------- what lies under the pointer ---------- */

function outlineOf(n) { const s = shapeEffects(n); return s.length ? applyShapeEffects(n.subs, s) : n.subs; }

export function hitNode(n, x, y, tol) {
    if (n.hidden || n.locked) { return false; }
    if (n.children) { return hitLeaf(n.children, x, y, tol) !== null; }
    const b = bounds(n, true);
    if (!boxOk(b) || !inBox(b, x, y, tol + 0.5)) { return false; }
    if (n.type === "path") {
        for (const it of displayList(n)) {
            if (it.fill) { if (!app.tab.outline && insideSubs(it.subs, it.rule, x, y)) { return true; } }
            else if (nearestOnSubs(it.subs, x, y, tol + (app.tab.outline ? 0 : it.stroke.w / 2))) { return true; }
        }
        return !!nearestOnSubs(outlineOf(n), x, y, tol);
    }
    if (n.type === "text") {
        const i = inv(n.m);
        if (!i) { return false; }
        const p = apply(i, x, y), l = layoutText(n), t = tol / Math.max(1e-6, Math.sqrt(Math.abs(n.m[0] * n.m[3] - n.m[1] * n.m[2])));
        if (l.glyphs) { return l.glyphs.some(function (g) { return g.shown && Math.hypot(p.x - g.x - g.tx * g.w / 2, p.y - g.y - g.ty * g.w / 2) < g.st.size * 0.7 + t; }); }
        return l.lines.some(function (q) { return p.x >= q.x - t && p.x <= q.x + q.w + t && p.y >= q.y - q.asc - t && p.y <= q.y + q.desc + t; });
    }
    const i = inv(n.m), q = i && apply(i, x, y), bx = n.type === "image" ? { x0: 0, y0: 0, x1: n.w, y1: n.h } : n.box;
    return !!q && inBox(bx, q.x, q.y, tol / Math.max(1e-6, Math.sqrt(Math.abs(n.m[0] * n.m[3] - n.m[1] * n.m[2]))));
}

// the topmost object without children at a point, among a list of nodes
export function hitLeaf(list, x, y, tol) {
    for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        if (n.hidden || n.locked) { continue; }
        if (!n.children) { if (hitNode(n, x, y, tol)) { return n; } continue; }
        const b = bounds(n, true);
        if (boxOk(b) && !inBox(b, x, y, tol + 1)) { continue; }
        if (n.clip && n.children.length) {
            const cut = n.children[n.children.length - 1];
            if (cut.type === "path") {
                if (nearestOnSubs(cut.subs, x, y, tol)) { return cut; }
                if (!insideSubs(cut.subs, cut.rule || "nonzero", x, y)) { continue; }
            } else if (!inBox(bounds(cut), x, y, tol)) { continue; }
            const r = hitLeaf(n.children.slice(0, -1), x, y, tol);
            if (r) { return r; }
            continue;
        }
        const r = hitLeaf(n.children, x, y, tol);
        if (r) { return r; }
    }
    return null;
}
export function scope() { return app.tab.iso ? app.tab.iso.children : doc().root.children; }
export function hit(x, y, tol) { return hitLeaf(scope(), x, y, tol === undefined ? px(3) : tol); }

// from a leaf to the object the selection tool picks: the outermost group in reach
export function whole(leaf) {
    let n = leaf;
    while (n && n._p && n._p.type === "group" && n._p !== app.tab.iso) { n = n._p; }
    return n;
}

// the objects a frame touches
export function inFrame(box, deep) {
    const out = [];
    const go = function (list) {
        list.forEach(function (n) {
            if (n.hidden || n.locked) { return; }
            if (n.type === "layer" || (deep && n.children)) { go(n.children); return; }
            const b = bounds(n, false);
            if (!boxOk(b) || !boxesTouch(b, box)) { return; }
            if (touches(n, box)) { out.push(n); }
        });
    };
    go(scope());
    return out;
}
export function touches(n, f) {
    if (n.children) { return n.children.some(function (c) { return !c.hidden && touches(c, f); }); }
    const b = bounds(n, false);
    if (!boxOk(b) || !boxesTouch(b, f)) { return false; }
    if (b.x0 >= f.x0 && b.x1 <= f.x1 && b.y0 >= f.y0 && b.y1 <= f.y1) { return true; }
    if (n.type !== "path") { return true; }
    const subs = outlineOf(n), cx = (f.x0 + f.x1) / 2, cy = (f.y0 + f.y1) / 2;
    if (n.fill && insideSubs(subs, n.rule || "nonzero", cx, cy)) { return true; }
    // does the outline pass through the frame?
    for (const s of subs) {
        for (let i = 0; i < s.pts.length; i++) { if (inBox(f, s.pts[i].x, s.pts[i].y, 0)) { return true; } }
    }
    const steps = [];
    for (let k = 0; k <= 16; k++) { const t = k / 16; steps.push([f.x0 + (f.x1 - f.x0) * t, f.y0], [f.x0 + (f.x1 - f.x0) * t, f.y1], [f.x0, f.y0 + (f.y1 - f.y0) * t], [f.x1, f.y0 + (f.y1 - f.y0) * t], [f.x0 + (f.x1 - f.x0) * t, cy], [cx, f.y0 + (f.y1 - f.y0) * t]); }
    const r = Math.max(f.x1 - f.x0, f.y1 - f.y0) / 30 + px(1);
    return steps.some(function (p) { return !!nearestOnSubs(subs, p[0], p[1], r); });
}

/* ---------- painting what lies above ---------- */

export function colorOf(n) { const l = layerOf(n) || n; return l.color || "#4f80ff"; }

// draw in document space with lines of screen width
export function inDoc(fn) {
    const v = app.tab.view;
    ctx.save();
    ctx.setTransform(dpr * v.z, 0, 0, dpr * v.z, dpr * v.x, dpr * v.y);
    fn(ctx, 1 / v.z);
    ctx.restore();
}
const pathCache = new WeakMap();
export function path2d(subs) { let p = pathCache.get(subs); if (!p) { p = new Path2D(toD(subs, 6)); pathCache.set(subs, p); } return p; }

export function strokeSubs(subs, color, w) { inDoc(function (c, u) { c.lineWidth = (w || 1) * u; c.strokeStyle = color; c.stroke(path2d(subs)); }); }
export function outline(n, color) {
    if (n.children) { n.children.forEach(function (c) { if (!c.hidden) { outline(c, color); } }); return; }
    if (n.type === "path") { strokeSubs(n.subs, color); return; }
    if (n.type === "text") {
        if (n.kind === "path") { inDoc(function (c, u) { const m = n.m; c.transform(m[0], m[1], m[2], m[3], m[4], m[5]); c.lineWidth = u / Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]) || 1); c.strokeStyle = color; c.stroke(path2d(n.path)); }); return; }
        const l = layoutText(n);
        const m = n.m, at = function (x, y) { const p = apply(m, x, y); return toScreen(p.x, p.y); };
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (n.kind === "area") { quad(at(0, 0), at(n.w, 0), at(n.w, n.h || l.box.y1), at(0, n.h || l.box.y1)); }
        l.lines.forEach(function (q) { if (q.over) { return; } const a = at(q.x, q.y), b = at(q.x + q.w, q.y); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); });
        ctx.stroke();
        return;
    }
    const b = n.type === "image" ? { x0: 0, y0: 0, x1: n.w, y1: n.h } : n.box, q = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].map(function (c) { const p = apply(n.m, c[0], c[1]); return toScreen(p.x, p.y); });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    quad(q[0], q[1], q[2], q[3]);
    ctx.stroke();
}
function quad(a, b, c, d) { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.closePath(); }

export function square(x, y, r, fill, line) { const X = Math.round(x) - r, Y = Math.round(y) - r; ctx.fillStyle = fill; ctx.fillRect(X, Y, r * 2, r * 2); ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.strokeRect(X + 0.5, Y + 0.5, r * 2 - 1, r * 2 - 1); }
export function dot(x, y, r, fill, line) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill(); if (line) { ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.stroke(); } }
export function lineTo(a, b, color, dash, w) { ctx.save(); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.strokeStyle = color; ctx.lineWidth = w || 1; if (dash) { ctx.setLineDash(dash); } ctx.stroke(); ctx.restore(); }
// a small label beside the pointer
export function tag(x, y, text) {
    const list = Array.isArray(text) ? text : [text];
    ctx.save();
    ctx.font = "11px 'Segoe UI', Arial, sans-serif";
    const w = Math.max.apply(null, list.map(function (t) { return ctx.measureText(t).width; })) + 10, hh = list.length * 14 + 5;
    const X = Math.min(Math.round(x), stage.w - w - 2), Y = Math.min(Math.round(y), stage.h - hh - 2);
    ctx.fillStyle = "rgba(30,30,30,.88)";
    ctx.fillRect(X, Y, w, hh);
    ctx.fillStyle = "#fff";
    list.forEach(function (t, i) { ctx.fillText(t, X + 5, Y + 14 + i * 14); });
    ctx.restore();
}
export function overlay() { return ctx; }

function paint() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stage.w, stage.h);
    const d = doc(), v = app.tab && app.tab.view;
    grid(d, v);
    if (!d) { return; }
    ctx.save();
    if (app.prefs.artboards) {
        d.artboards.forEach(function (a, i) {
            const p = toScreen(a.x, a.y), w = a.w * v.z, hh = a.h * v.z;
            ctx.strokeStyle = i === app.tab.board && d.artboards.length > 1 ? "#111" : "#1a1a1a";
            ctx.lineWidth = 1;
            ctx.strokeRect(Math.round(p.x) - 0.5, Math.round(p.y) - 0.5, Math.round(w) + 1, Math.round(hh) + 1);
        });
    }
    if (app.prefs.guides) {
        d.guides.forEach(function (g) {
            ctx.strokeStyle = app.guideDrag === g ? "#ff4fd8" : "#28c8ff";
            ctx.lineWidth = 1;
            ctx.beginPath();
            if (g.v) { const x = Math.round(g.at * v.z + v.x) + 0.5; ctx.moveTo(x, 0); ctx.lineTo(x, stage.h); } else { const y = Math.round(g.at * v.z + v.y) + 0.5; ctx.moveTo(0, y); ctx.lineTo(stage.w, y); }
            ctx.stroke();
        });
    }
    ctx.restore();
    if (app.tab.iso && app.tab.iso._p) {
        // what is outside of the isolated group fades back
        ctx.save();
        ctx.restore();
    }
    if (app.prefs.edges && !(app.tool && app.tool.ownEdges)) { sel().forEach(function (n) { outline(n, colorOf(n)); }); }
    stage.draws.forEach(function (fn) { ctx.save(); fn(ctx); ctx.restore(); });
    if (app.tool && app.tool.draw) { ctx.save(); app.tool.draw(ctx); ctx.restore(); }
    if (app.prefs.rulers) { ruler(d, v); }
}

// the grid lies on the artboards, under the artwork
function grid(d, v) {
    const on = d && app.prefs.grid, a = on && toDoc(0, 0), b = on && toDoc(stage.w, stage.h), key = on ? [a.x, a.y, v.z, stage.w, stage.h, d.grid.size, d.grid.sub, d.artboards[0].x, d.artboards[0].y].join() : "";
    if (lines._key === key) { return; }
    lines._key = key;
    const org = on && d.artboards[0];
    [on ? d.grid.size / d.grid.sub : 0, on ? d.grid.size : 0].forEach(function (step, i) {
        const l = [];
        if (step > 0 && step * v.z >= 5) {
            for (let x = org.x + Math.ceil((a.x - org.x) / step) * step; x <= b.x; x += step) { l.push("M" + x + " " + a.y + "V" + b.y); }
            for (let y = org.y + Math.ceil((a.y - org.y) / step) * step; y <= b.y; y += step) { l.push("M" + a.x + " " + y + "H" + b.x); }
        }
        lines.childNodes[i].setAttribute("d", l.join(""));
    });
}

function ruler(d, v) {
    const u = UNITS[d.units], a = d.artboards[app.tab.board] || d.artboards[0];
    let step = 1;
    // steps of 1, 2, 5, 10 ... units, at least 50 screen pixels apart
    const list = d.units === "in" ? [0.125, 0.25, 0.5, 1, 2, 4, 8, 16, 32] : [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    step = list.find(function (s) { return s * u * v.z >= 50; }) || list[list.length - 1];
    ctx.save();
    ctx.fillStyle = "#4a4a4a";
    ctx.fillRect(0, 0, stage.w, RULER);
    ctx.fillRect(0, 0, RULER, stage.h);
    ctx.strokeStyle = "#8c8c8c";
    ctx.fillStyle = "#c8c8c8";
    ctx.font = "9px 'Segoe UI', Arial, sans-serif";
    ctx.lineWidth = 1;
    ctx.beginPath();
    const s = step * u, name = function (k) { return String(Math.round(k * step * 1000) / 1000); };
    const from = toDoc(RULER, RULER), to = toDoc(stage.w, stage.h);
    for (let k = Math.floor((from.x - a.x) / s); k * s + a.x <= to.x; k++) {
        const x = (k * s + a.x) * v.z + v.x;
        for (let t = 0; t < 10; t++) { const X = Math.round(x + t * s * v.z / 10) + 0.5; if (X < RULER) { continue; } ctx.moveTo(X, RULER); ctx.lineTo(X, t === 0 ? 0 : t === 5 ? RULER - 7 : RULER - 4); }
        if (x + 40 > RULER) { ctx.fillText(name(k), Math.round(x) + 3, 9); }
    }
    for (let k = Math.floor((from.y - a.y) / s); k * s + a.y <= to.y; k++) {
        const y = (k * s + a.y) * v.z + v.y;
        for (let t = 0; t < 10; t++) { const Y = Math.round(y + t * s * v.z / 10) + 0.5; if (Y < RULER) { continue; } ctx.moveTo(RULER, Y); ctx.lineTo(t === 0 ? 0 : t === 5 ? RULER - 7 : RULER - 4, Y); }
        if (y + 40 > RULER) { ctx.save(); ctx.translate(9, Math.round(y) + 3); ctx.rotate(-Math.PI / 2); ctx.textAlign = "right"; ctx.fillText(name(k), 0, 0); ctx.restore(); }
    }
    ctx.stroke();
    ctx.fillStyle = "#4a4a4a";
    ctx.fillRect(0, 0, RULER, RULER);
    ctx.strokeStyle = "#2f2f2f";
    ctx.strokeRect(-0.5, -0.5, RULER, RULER);
    if (rulers.x !== undefined) { ctx.strokeStyle = "#fff"; ctx.beginPath(); ctx.moveTo(rulers.x + 0.5, 0); ctx.lineTo(rulers.x + 0.5, RULER); ctx.moveTo(0, rulers.y + 0.5); ctx.lineTo(RULER, rulers.y + 0.5); ctx.stroke(); }
    ctx.restore();
}

/* ---------- frames ---------- */

function tick() {
    ticking = false;
    if (wantArt) { wantArt = false; syncAll(); }
    if (wantPaint) { wantPaint = false; const v = app.tab && app.tab.view; if (v) { view.setAttribute("transform", "matrix(" + v.z + " 0 0 " + v.z + " " + v.x + " " + v.y + ")"); } svg.classList.toggle("outline", !!(app.tab && app.tab.outline)); fade(); paint(); }
}
let faded = null;
function fade() {
    const iso = app.tab && app.tab.iso;
    if (iso === faded && !iso) { return; }
    faded = iso;
    svg.classList.toggle("iso", !!iso);
    art.querySelectorAll(".iso-on").forEach(function (e) { e.classList.remove("iso-on"); });
    if (iso) { for (let n = iso; n && n._p; n = n._p) { const p = parts.get(n); if (p) { p.el.classList.add("iso-on"); if (n === iso) { p.el.classList.add("iso-in"); } } } }
    art.querySelectorAll(".iso-in").forEach(function (e) { if (!iso || !parts.get(iso) || e !== parts.get(iso).el) { e.classList.remove("iso-in"); } });
}
function ask() { if (!ticking) { ticking = true; requestAnimationFrame(tick); } }
export function repaint() { wantPaint = true; ask(); }
export function redraw() { wantArt = true; wantPaint = true; ask(); }

function resize() {
    const r = stage.pane.getBoundingClientRect(), first = !stage.w;
    if (!r.width || !r.height) { return; }
    const dx = r.width - stage.w, dy = r.height - stage.h;
    stage.w = r.width;
    stage.h = r.height;
    dpr = devicePixelRatio || 1;
    over.width = Math.round(r.width * dpr);
    over.height = Math.round(r.height * dpr);
    if (!first) { app.tabs.forEach(function (t) { t.view.x += dx / 2; t.view.y += dy / 2; }); }
    emit("view");
}

/* ---------- pointer and keys ---------- */

let down = null, hover = null;
export const keys = { space: false, ctrl: false, alt: false, shift: false };

function eventOf(e) {
    const r = over.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, p = toDoc(sx, sy);
    return { x: p.x, y: p.y, sx: sx, sy: sy, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey, pressure: e.pointerType === "pen" ? e.pressure : 0.5, raw: e };
}
export function lastHover() { return hover; }

export function setCursor(c) { over.style.cursor = c || "default"; }
function refreshCursor(ev) {
    const t = active();
    if (!t) { setCursor("default"); return; }
    setCursor(t.pointer ? t.pointer(ev || hover) : t.cursor);
}

let temp = null;
export function tempTool(t) { temp = t; refreshCursor(); repaint(); }
export function active() { return temp || app.tool; }

export function initStage(pane) {
    stage.pane = pane;
    svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "art");
    view = document.createElementNS(SVG, "g");
    boards = document.createElementNS(SVG, "g");
    lines = document.createElementNS(SVG, "g");
    lines.setAttribute("fill", "none");
    [".28", ".6"].forEach(function (o) { const p = document.createElementNS(SVG, "path"); p.setAttribute("stroke", "#969696"); p.setAttribute("stroke-opacity", o); p.setAttribute("vector-effect", "non-scaling-stroke"); lines.appendChild(p); });
    art = document.createElementNS(SVG, "g");
    art.setAttribute("class", "nodes");
    const check = build(h("defs", { id: "vs-defs" }, [h("pattern", { id: "vs-check", width: "16", height: "16", patternUnits: "userSpaceOnUse" }, [h("rect", { width: "16", height: "16", fill: "#fff" }), h("path", { d: "M0 0h8v8H0zM8 8h8v8H8z", fill: "#ddd" })])]));
    view.appendChild(check);
    view.appendChild(boards);
    view.appendChild(lines);
    view.appendChild(art);
    svg.appendChild(view);
    over = el("canvas.over", { tabindex: "-1" });
    ctx = over.getContext("2d");
    pane.appendChild(svg);
    pane.appendChild(over);
    new ResizeObserver(resize).observe(pane);
    resize();

    over.addEventListener("pointerdown", function (e) {
        if (!app.tab) { return; }
        if (document.activeElement && document.activeElement !== document.body && !document.activeElement.classList.contains("type-input")) { document.activeElement.blur(); }
        const ev = eventOf(e);
        if (e.button === 1 || (e.button === 0 && keys.space)) { grab(e); return; }
        if (e.button === 2) { return; }
        if (e.button) { return; }
        if (app.prefs.rulers && (ev.sx < RULER || ev.sy < RULER)) { newGuide(e, ev.sx < RULER); return; }
        over.setPointerCapture(e.pointerId);
        const t = active();
        down = { ev: ev, tool: t, moved: false };
        if (e.detail === 2 && t.dbl) { t.dbl(ev); down = null; repaint(); return; }
        if (t.down) { t.down(ev); }
        repaint();
    });
    over.addEventListener("pointermove", function (e) {
        if (!app.tab) { return; }
        const ev = eventOf(e);
        hover = ev;
        rulers.x = Math.round(ev.sx);
        rulers.y = Math.round(ev.sy);
        emit("pointer", ev);
        if (down) {
            if (!down.moved && Math.hypot(ev.sx - down.ev.sx, ev.sy - down.ev.sy) < (e.pointerType === "touch" ? 8 : 3)) { return; }
            const first = !down.moved;
            down.moved = true;
            ev.first = first;
            ev.from = down.ev;
            // all points of a fast stroke, not only the last one
            if (down.tool.fine && e.getCoalescedEvents) { e.getCoalescedEvents().forEach(function (c) { const q = eventOf(c); q.from = down.ev; down.tool.fine(q); }); }
            if (down.tool.drag) { down.tool.drag(ev); }
        } else { const t = active(); if (t && t.hover) { t.hover(ev); } }
        refreshCursor(ev);
        repaint();
    });
    const up = function (e) {
        if (!down) { return; }
        const d = down, ev = eventOf(e);
        down = null;
        ev.from = d.ev;
        if (e.type === "pointercancel" && d.tool.cancel) { d.tool.cancel(); } else if (d.moved) { if (d.tool.drop) { d.tool.drop(ev); } } else if (d.tool.click) { d.tool.click(ev); }
        refreshCursor(ev);
        repaint();
    };
    over.addEventListener("pointerup", up);
    over.addEventListener("pointercancel", up);
    over.addEventListener("pointerleave", function () { if (!down) { hover = null; rulers = {}; emit("pointer", null); repaint(); } });
    over.addEventListener("wheel", function (e) {
        if (!app.tab) { return; }
        e.preventDefault();
        const ev = eventOf(e), k = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 400 : 1;
        if (e.ctrlKey || e.altKey || e.metaKey) { zoomTo(app.tab.view.z * Math.pow(1.0022, -e.deltaY * k), ev.sx, ev.sy); } else if (e.shiftKey && !e.deltaX) { pan(-e.deltaY * k, 0); } else { pan(-e.deltaX * k, -e.deltaY * k); }
    }, { passive: false });
    over.addEventListener("contextmenu", function (e) { e.preventDefault(); if (app.tab && !down) { emit("context", { e: e, ev: eventOf(e) }); } });
    touchZoom();
    on("change sel paint tool prefs tab", redraw);
    on("view", repaint);
    on("tool", function () { refreshCursor(); });
}
export function dragging() { return !!down; }

// two fingers move and zoom
function touchZoom() {
    const pts = new Map();
    let last = null;
    over.addEventListener("pointerdown", function (e) { if (e.pointerType === "touch") { pts.set(e.pointerId, [e.clientX, e.clientY]); if (pts.size === 2 && down) { if (down.tool.cancel) { down.tool.cancel(); } down = null; } last = null; } }, true);
    over.addEventListener("pointermove", function (e) {
        if (!pts.has(e.pointerId)) { return; }
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        if (pts.size !== 2) { return; }
        e.stopImmediatePropagation();
        const p = Array.from(pts.values()), r = over.getBoundingClientRect(), cx = (p[0][0] + p[1][0]) / 2 - r.left, cy = (p[0][1] + p[1][1]) / 2 - r.top, d = Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]);
        if (last) { const v = app.tab.view; v.x += cx - last[0]; v.y += cy - last[1]; zoomTo(v.z * d / last[2], cx, cy); }
        last = [cx, cy, d];
    }, true);
    const end = function (e) { pts.delete(e.pointerId); last = null; };
    over.addEventListener("pointerup", end, true);
    over.addEventListener("pointercancel", end, true);
}

function grab(e) {
    let x = e.clientX, y = e.clientY;
    e.preventDefault();
    over.setPointerCapture(e.pointerId);
    setCursor("grabbing");
    const mv = function (ev) { pan(ev.clientX - x, ev.clientY - y); x = ev.clientX; y = ev.clientY; ev.stopImmediatePropagation(); };
    const up = function () { over.removeEventListener("pointermove", mv, true); over.removeEventListener("pointerup", up, true); refreshCursor(); };
    over.addEventListener("pointermove", mv, true);
    over.addEventListener("pointerup", up, true);
}
export { grab };

function newGuide(e, v) { emit("guide", { e: e, v: v }); }

export function setKeys(e) {
    const was = JSON.stringify(keys);
    keys.ctrl = e.ctrlKey || e.metaKey;
    keys.alt = e.altKey;
    keys.shift = e.shiftKey;
    if (was !== JSON.stringify(keys)) { refreshCursor(); repaint(); }
}
export function setSpace(v) { keys.space = v; if (v) { over.style.cursor = cursor("hand", 10, 10); } else { refreshCursor(); } }
