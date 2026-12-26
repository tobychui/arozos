/*
    Vector Studio - checking objects that come from files, the clipboard or
    recovery copies. Only known fields with sane values get through, so the
    rest of the app can trust an object it holds.
*/

import { make, defaultSwatches, UNITS, BLENDS, LAYER_COLORS, NAMES } from "../core/model.js";
import { cleanPaint } from "../core/color.js";
import { cleanEffect } from "../core/fx.js";
import { ARROWS, PROFILES } from "../core/offset.js";
import { STYLE } from "../core/text.js";

const LIMIT = 1e7;
export function numOr(v, d, lo, hi) {
    const n = typeof v === "number" ? v : parseFloat(v);
    if (!isFinite(n)) { return d; }
    return Math.max(lo === undefined ? -LIMIT : lo, Math.min(hi === undefined ? LIMIT : hi, n));
}
function strOr(v, d, max) { return typeof v === "string" ? v.slice(0, max || 500) : d; }
function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

export function safeImage(href) {
    return typeof href === "string" && /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml)[;,]/i.test(href) ? href : null;
}

export function cleanSubs(subs) {
    if (!Array.isArray(subs)) { return []; }
    return subs.map(function (s) {
        const pts = (s && Array.isArray(s.pts) ? s.pts : []).map(function (p) {
            const x = numOr(p.x, NaN), y = numOr(p.y, NaN), q = { x: x, y: y, ix: numOr(p.ix, x), iy: numOr(p.iy, y), ox: numOr(p.ox, x), oy: numOr(p.oy, y) };
            if (p.s) { q.s = 1; }
            return q;
        }).filter(function (p) { return isFinite(p.x) && isFinite(p.y); });
        return { closed: !!(s && s.closed), pts: pts };
    }).filter(function (s) { return s.pts.length; });
}

export function cleanMatrix(m) {
    return Array.isArray(m) && m.length === 6 && m.every(function (v) { return typeof v === "number" && isFinite(v); }) ? m.slice() : [1, 0, 0, 1, 0, 0];
}

function cleanStyle(s, whole) {
    const o = {};
    s = s && typeof s === "object" ? s : {};
    if (has(s, "font") || whole) { o.font = strOr(s.font, STYLE.font, 120); }
    if (has(s, "size") || whole) { o.size = numOr(s.size, STYLE.size, 0.1, 10000); }
    if (has(s, "weight") || whole) { o.weight = Math.round(numOr(s.weight, 400, 1, 1000)); }
    ["italic", "under", "strike"].forEach(function (k) { if (has(s, k)) { o[k] = s[k] ? 1 : 0; } });
    if (has(s, "lead")) { o.lead = numOr(s.lead, 0, 0, 10000); }
    if (has(s, "track")) { o.track = numOr(s.track, 0, -1000, 10000); }
    if (has(s, "base")) { o.base = numOr(s.base, 0, -10000, 10000); }
    if (!whole && has(s, "fill")) { o.fill = cleanPaint(s.fill); }
    return o;
}

export function cleanLook(o, n) {
    if (has(o, "fill")) { n.fill = cleanPaint(o.fill); }
    if (has(o, "stroke")) { n.stroke = cleanPaint(o.stroke); }
    if (has(o, "sw")) { n.sw = numOr(o.sw, 1, 0, 100000); }
    if (["round", "square"].indexOf(o.cap) >= 0) { n.cap = o.cap; }
    if (["round", "bevel"].indexOf(o.join) >= 0) { n.join = o.join; }
    if (has(o, "miter")) { n.miter = numOr(o.miter, 4, 1, 500); }
    if (Array.isArray(o.dash) && o.dash.length) { n.dash = o.dash.slice(0, 12).map(function (v) { return numOr(v, 0, 0); }); }
    if (o.dashOff) { n.dashOff = numOr(o.dashOff, 0); }
    if (o.sal === "i" || o.sal === "o") { n.sal = o.sal; }
    ["arrS", "arrE"].forEach(function (k) { if (typeof o[k] === "string" && has(ARROWS, o[k]) && o[k] !== "none") { n[k] = o[k]; } });
    if (has(o, "arrK")) { n.arrK = numOr(o.arrK, 100, 1, 1000); }
    if (typeof o.prof === "string" && has(PROFILES, o.prof) && o.prof !== "uniform") { n.prof = o.prof; }
    if (Array.isArray(o.prof)) { n.prof = o.prof.slice(0, 100).map(function (p) { return { u: numOr(p && p.u, 0, 0, 1), w: numOr(p && p.w, 1, 0, 100) }; }); }
    if (o.nib && typeof o.nib === "object") { n.nib = { angle: numOr(o.nib.angle, 0, -360, 360), round: numOr(o.nib.round, 100, 1, 100) }; }
    return n;
}

export function cleanCommon(o, n) {
    if (typeof o.name === "string" && o.name) { n.name = o.name.slice(0, 200); }
    if (has(o, "opacity")) { n.opacity = numOr(o.opacity, 1, 0, 1); }
    if (BLENDS.indexOf(o.blend) > 0) { n.blend = o.blend; }
    if (Array.isArray(o.fx)) { const fx = o.fx.slice(0, 40).map(cleanEffect).filter(Boolean); if (fx.length) { n.fx = fx; } }
    if (o.hidden) { n.hidden = 1; }
    if (o.locked) { n.locked = 1; }
    return n;
}

// markup(text) checks the content of raw objects (svgin.js supplies it)
export function cleanNode(doc, o, markup, depth) {
    if (!o || typeof o !== "object" || (depth || 0) > 200) { return null; }
    const n = {};
    switch (o.type) {
        case "path":
            n.subs = cleanSubs(o.subs);
            if (!n.subs.length) { return null; }
            if (o.rule === "evenodd") { n.rule = "evenodd"; }
            n.fill = null;
            n.stroke = null;
            cleanLook(o, n);
            break;
        case "text":
            n.kind = ["area", "path"].indexOf(o.kind) >= 0 ? o.kind : "point";
            n.m = cleanMatrix(o.m);
            n.align = ["center", "right", "justify"].indexOf(o.align) >= 0 ? o.align : "left";
            n.style = cleanStyle(o.style, true);
            n.fill = null;
            n.stroke = null;
            cleanLook(o, n);
            n.runs = (Array.isArray(o.runs) ? o.runs : []).slice(0, 20000).map(function (r) {
                const q = { t: strOr(r && r.t, "", 1000000).replace(/\r\n?/g, "\n") };
                if (r && r.s) { q.s = cleanStyle(r.s); }
                return q;
            });
            if (!n.runs.length) { n.runs = [{ t: "" }]; }
            if (n.kind === "area") { n.w = numOr(o.w, 100, 1); n.h = numOr(o.h, 100, 0); }
            if (n.kind === "path") {
                n.path = cleanSubs(o.path).slice(0, 1);
                n.off = numOr(o.off, 0);
                if (!n.path.length || n.path[0].pts.length < 2) { n.kind = "point"; delete n.path; delete n.off; }
            }
            break;
        case "image":
            n.href = safeImage(o.href);
            if (!n.href) { return null; }
            n.w = numOr(o.w, 1, 0.001);
            n.h = numOr(o.h, 1, 0.001);
            n.m = cleanMatrix(o.m);
            break;
        case "raw": {
            const svg = markup ? markup(strOr(o.svg, "", 50000000)) : "";
            if (!svg || !o.box) { return null; }
            n.svg = svg;
            n.m = cleanMatrix(o.m);
            n.box = { x0: numOr(o.box.x0, 0), y0: numOr(o.box.y0, 0), x1: numOr(o.box.x1, 1), y1: numOr(o.box.y1, 1) };
            break;
        }
        case "group": case "layer":
            n.children = (Array.isArray(o.children) ? o.children : []).map(function (c) { return cleanNode(doc, c, markup, (depth || 0) + 1); }).filter(Boolean);
            if (o.type === "group" && !n.children.length) { return null; }
            if (o.type === "group" && o.clip) { n.clip = 1; }
            if (o.type === "layer") { n.color = /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : LAYER_COLORS[0]; }
            break;
        default: return null;
    }
    cleanCommon(o, n);
    return make(doc, o.type, n);
}

// document settings written by the app
export function cleanMeta(doc, o) {
    o = o && typeof o === "object" ? o : {};
    if (has(UNITS, o.units)) { doc.units = o.units; }
    const boards = (Array.isArray(o.artboards) ? o.artboards : []).slice(0, 1000).map(function (a, i) {
        return {
            id: doc.nextId++, name: strOr(a && a.name, NAMES.board + " " + (i + 1), 200), x: numOr(a && a.x, 0), y: numOr(a && a.y, 0),
            w: numOr(a && a.w, 100, 1), h: numOr(a && a.h, 100, 1)
        };
    });
    if (boards.length) { doc.artboards = boards; }
    if (Array.isArray(o.swatches)) { doc.swatches = o.swatches.slice(0, 2000).map(cleanPaint).filter(Boolean); }
    if (!doc.swatches.length) { defaultSwatches(doc); }
    doc.guides = (Array.isArray(o.guides) ? o.guides : []).slice(0, 2000).map(function (g) { return { v: g && g.v ? 1 : 0, at: numOr(g && g.at, 0) }; });
    if (o.grid) { doc.grid = { size: numOr(o.grid.size, 72, 1), sub: Math.round(numOr(o.grid.sub, 8, 1, 100)) }; }
}
