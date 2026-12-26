/*
    Vector Studio - small pictures of objects for the Layers, Artboards and
    Navigator panels, painted from the paths themselves
*/

import { bounds, snapshot } from "../core/model.js";
import { displayList } from "../core/render.js";
import { boxOk } from "../core/geom.js";
import { path2d } from "./stage.js";
import { flat } from "./pick.js";
import { layoutText, fontStack } from "../core/text.js";

const pics = new Map();
let waiting = null;
// tell the panels when a picture has arrived
export function onPicture(fn) { waiting = fn; }
function picture(href) {
    if (!pics.has(href)) { if (pics.size > 60) { pics.clear(); } const i = new Image(); pics.set(href, i); i.onload = function () { if (waiting) { waiting(); } }; i.src = href; }
    const i = pics.get(href);
    return i.complete && i.naturalWidth ? i : null;
}

export function paintNode(c, n, budget) {
    if (n.hidden || budget.n <= 0) { return; }
    const o = n.opacity === undefined ? 1 : n.opacity, was = c.globalAlpha;
    c.globalAlpha = was * o;
    if (n.children) {
        const cut = n.clip && n.children.length ? n.children[n.children.length - 1] : null;
        c.save();
        if (cut && cut.type === "path") { c.clip(path2d(cut.subs), cut.rule || "nonzero"); }
        (cut ? n.children.slice(0, -1) : n.children).forEach(function (k) { paintNode(c, k, budget); });
        c.restore();
    } else if (n.type === "path") {
        budget.n--;
        displayList(n).forEach(function (it) {
            if (it.fill) { c.fillStyle = flat(it.fill); c.fill(path2d(it.subs), it.rule || "nonzero"); } else { const s = it.stroke; c.strokeStyle = flat(s.paint); c.lineWidth = s.w; c.lineCap = s.cap || "butt"; c.lineJoin = s.join || "miter"; c.setLineDash(s.dash || []); c.stroke(path2d(it.subs)); c.setLineDash([]); }
        });
    } else {
        budget.n--;
        c.save();
        c.transform(n.m[0], n.m[1], n.m[2], n.m[3], n.m[4], n.m[5]);
        if (n.type === "image") { const i = picture(n.href); if (i) { c.drawImage(i, 0, 0, n.w, n.h); } else { c.fillStyle = "#999"; c.fillRect(0, 0, n.w, n.h); } } else if (n.type === "text") {
            const l = layoutText(n);
            const put = function (t, x, y, st, fill) { const f = flat(fill === undefined ? n.fill : fill); if (!f) { return; } c.fillStyle = f; c.font = (st.italic ? "italic " : "") + st.weight + " " + st.size + "px " + fontStack(st.font); c.fillText(t, x, y); };
            if (l.glyphs) { l.glyphs.forEach(function (g) { if (g.shown) { c.save(); c.translate(g.x, g.y); c.rotate(Math.atan2(g.ty, g.tx)); put(g.ch, 0, 0, g.st, g.fill); c.restore(); } }); } else { l.lines.forEach(function (q) { if (!q.over) { q.parts.forEach(function (p) { put(p.text, p.x, q.y, p.st, p.fill); }); } }); }
        } else { c.fillStyle = "#aaa"; c.fillRect(n.box.x0, n.box.y0, n.box.x1 - n.box.x0, n.box.y1 - n.box.y0); }
        c.restore();
    }
    c.globalAlpha = was;
}

// paint nodes into a canvas so that the box fills it; returns the scale and the origin
export function paintInto(cv, nodes, box, back, pad) {
    const k = devicePixelRatio || 1, w = cv.clientWidth || cv.width, h = cv.clientHeight || cv.height, c = cv.getContext("2d");
    cv.width = Math.round(w * k);
    cv.height = Math.round(h * k);
    if (!boxOk(box)) { return null; }
    pad = pad === undefined ? 1 : pad;
    const z = Math.min((w - pad * 2) / Math.max(1e-6, box.x1 - box.x0), (h - pad * 2) / Math.max(1e-6, box.y1 - box.y0)), x = (w - (box.x1 - box.x0) * z) / 2 - box.x0 * z, y = (h - (box.y1 - box.y0) * z) / 2 - box.y0 * z;
    c.setTransform(k * z, 0, 0, k * z, k * x, k * y);
    if (back) { back(c); }
    const budget = { n: 4000 };
    nodes.forEach(function (n) { paintNode(c, n, budget); });
    return { z: z, x: x, y: y };
}

// a picture of one object, kept until the object changes
const kept = new WeakMap();
export function thumbOf(n, w, h) {
    const key = snapshot(n);
    let c = kept.get(key);
    if (!c) {
        c = document.createElement("canvas");
        c.width = w; c.height = h;
        c.style.width = w + "px"; c.style.height = h + "px";
        const b = bounds(n, true);
        if (n.type !== "image" || picture(n.href)) { kept.set(key, c); }
        if (boxOk(b)) { paintInto(c, [n], b); }
    }
    return c;
}

