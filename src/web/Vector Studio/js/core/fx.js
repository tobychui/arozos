/*
    Vector Studio - live effects

    node.fx is a list of { type, on, ...settings }, applied in order.
    "shape" effects change the outline before it is painted and work on
    paths; "look" effects are SVG filters and work on every object.
*/

import { segsOf, segPoint, segLength, tAtLength, splitSeg, subFromSegs, subsBox, pt, hasIn, hasOut, cloneSubs, markSmooth } from "./geom.js";

// name, kind, and the settings with [label, default, min, max, unit]
export const EFFECTS = {
    round: { name: "Round Corners", kind: "shape", set: { r: ["Radius", 10, 0, 2000, "len"] } },
    zigzag: { name: "Zig Zag", kind: "shape", set: { size: ["Size", 5, 0, 500, "len"], n: ["Ridges per segment", 4, 1, 100, ""], smooth: ["Smooth", 0, 0, 1, "bool"] } },
    roughen: { name: "Roughen", kind: "shape", set: { size: ["Size", 3, 0, 500, "len"], n: ["Detail per segment", 6, 1, 60, ""], smooth: ["Smooth", 1, 0, 1, "bool"], seed: ["Variation", 1, 1, 999, ""] } },
    pucker: { name: "Pucker & Bloat", kind: "shape", set: { k: ["Pucker - Bloat", 30, -200, 200, "%"] } },
    twist: { name: "Twist", kind: "shape", set: { a: ["Angle", 45, -3600, 3600, "deg"] } },
    warp: {
        name: "Warp", kind: "shape", set: {
            style: ["Style", "arc", 0, 0, ["arc", "arch", "bulge", "flag", "wave", "fish", "rise", "inflate", "squeeze"]],
            bend: ["Bend", 50, -100, 100, "%"], h: ["Horizontal distortion", 0, -100, 100, "%"], v: ["Vertical distortion", 0, -100, 100, "%"]
        }
    },
    shadow: {
        name: "Drop Shadow", kind: "look", set: {
            dx: ["X offset", 7, -1000, 1000, "len"], dy: ["Y offset", 7, -1000, 1000, "len"],
            blur: ["Blur", 5, 0, 500, "len"], a: ["Opacity", 75, 0, 100, "%"], c: ["Color", "#000000", 0, 0, "color"]
        }
    },
    glow: { name: "Outer Glow", kind: "look", set: { blur: ["Blur", 8, 0, 500, "len"], a: ["Opacity", 75, 0, 100, "%"], c: ["Color", "#ffd24a", 0, 0, "color"] } },
    inner: { name: "Inner Glow", kind: "look", set: { blur: ["Blur", 8, 0, 500, "len"], a: ["Opacity", 75, 0, 100, "%"], c: ["Color", "#ffffff", 0, 0, "color"] } },
    feather: { name: "Feather", kind: "look", set: { blur: ["Radius", 8, 0, 500, "len"] } },
    blur: { name: "Gaussian Blur", kind: "look", set: { blur: ["Radius", 5, 0, 500, "len"] } }
};

export function newEffect(type) {
    const e = { type: type, on: 1 }, set = EFFECTS[type].set;
    Object.keys(set).forEach(function (k) { e[k] = set[k][1]; });
    return e;
}

// keep only known settings within their limits (values come from files too)
export function cleanEffect(e) {
    const def = e && Object.prototype.hasOwnProperty.call(EFFECTS, e.type) ? EFFECTS[e.type] : null;
    if (!def) { return null; }
    const out = { type: e.type, on: e.on ? 1 : 0 };
    Object.keys(def.set).forEach(function (k) {
        const d = def.set[k], v = e[k];
        if (d[4] === "color") { out[k] = /^#[0-9a-fA-F]{6}$/.test(v) ? v : d[1]; }
        else if (Array.isArray(d[4])) { out[k] = d[4].indexOf(v) >= 0 ? v : d[1]; }
        else { out[k] = isFinite(parseFloat(v)) ? Math.max(d[2], Math.min(d[3], parseFloat(v))) : d[1]; }
    });
    return out;
}

// lengths grow with the object
export function scaleEffect(e, k) {
    const def = EFFECTS[e.type], out = Object.assign({}, e);
    if (def) { Object.keys(def.set).forEach(function (n) { if (def.set[n][4] === "len") { out[n] = e[n] * k; } }); }
    return out;
}

export function shapeEffects(node) {
    return (node.fx || []).filter(function (e) { return e.on && EFFECTS[e.type] && EFFECTS[e.type].kind === "shape"; });
}
export function lookEffects(node) {
    return (node.fx || []).filter(function (e) { return e.on && EFFECTS[e.type] && EFFECTS[e.type].kind === "look"; });
}

// how far look effects paint beyond the object
export function effectMargin(node) {
    return lookEffects(node).reduce(function (m, e) {
        return m + (e.blur || 0) * 1.6 + Math.max(Math.abs(e.dx || 0), Math.abs(e.dy || 0));
    }, 0);
}

/* ---------- shape effects ---------- */

function roundCorners(subs, r) {
    return subs.map(function (s) {
        const n = s.pts.length;
        if (n < 3 || r <= 0) { return s; }
        const segs = segsOf(s), lens = segs.map(function (g) { return segLength(g); }), out = [];
        s.pts.forEach(function (p, i) {
            const inner = s.closed || (i > 0 && i < n - 1), prev = segs[(i - 1 + segs.length) % segs.length], next = segs[i % segs.length];
            if (!inner || p.s) { out.push(Object.assign({}, p)); return; }
            const lp = lens[(i - 1 + segs.length) % segs.length], ln = lens[i % segs.length], d = Math.min(r, lp / 2, ln / 2);
            if (d < 1e-6) { out.push(Object.assign({}, p)); return; }
            const a = splitSeg(prev, tAtLength(prev, lp - d, lp)), b = splitSeg(next, tAtLength(next, d, ln));
            const ax = a[0][6], ay = a[0][7], bx = b[1][0], by = b[1][1], k = 0.5522847498;
            const straightIn = !hasOut(s.pts[(i - 1 + n) % n]) && !hasIn(p), straightOut = !hasOut(p) && !hasIn(s.pts[(i + 1) % n]);
            out.push(pt(ax, ay, straightIn ? ax : a[0][4], straightIn ? ay : a[0][5], ax + (p.x - ax) * k, ay + (p.y - ay) * k));
            out.push(pt(bx, by, bx + (p.x - bx) * k, by + (p.y - by) * k, straightOut ? bx : b[1][2], straightOut ? by : b[1][3]));
        });
        return markSmooth({ closed: s.closed, pts: out });
    });
}

// replace every segment by points moved along its normal
function displaced(subs, count, smooth, shift) {
    return subs.map(function (s) {
        const segs = segsOf(s), pts = [];
        if (!segs.length) { return s; }
        let k = 0;
        segs.forEach(function (g, i) {
            const last = i === segs.length - 1, len = segLength(g);
            for (let j = 0; j < count + (last && !s.closed ? 1 : 0); j++) {
                const t = j === count ? 1 : tAtLength(g, len * j / count, len), p = segPoint(g, t), a = segPoint(g, Math.max(0, t - 0.01)), b = segPoint(g, Math.min(1, t + 0.01));
                const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
                const q = shift(p, (b.y - a.y) / l, -(b.x - a.x) / l, k++);
                pts.push(q);
            }
        });
        const n = pts.length;
        const out = pts.map(function (p, i) {
            if (!smooth || (!s.closed && (i === 0 || i === n - 1))) { return pt(p.x, p.y); }
            const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n], h = 0.18;
            return pt(p.x, p.y, p.x - (b.x - a.x) * h, p.y - (b.y - a.y) * h, p.x + (b.x - a.x) * h, p.y + (b.y - a.y) * h, 1);
        });
        return { closed: s.closed, pts: out };
    });
}

function seeded(seed) {
    let s = Math.floor(seed) * 2654435761 >>> 0;
    return function () {
        s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9E3779B9) >>> 0;
        return ((s ^ (s >>> 13)) >>> 0) / 4294967296 * 2 - 1;
    };
}

// cut every segment into parts and move all of its points
function mapped(subs, parts, f) {
    return subs.map(function (s) {
        const segs = [];
        segsOf(s).forEach(function (g) {
            let rest = g;
            for (let i = parts; i > 1; i--) {
                const h = splitSeg(rest, 1 / i);
                segs.push(h[0]);
                rest = h[1];
            }
            segs.push(rest);
        });
        if (!segs.length) { return s; }
        return subFromSegs(segs.map(function (g) {
            // straight inner points become thirds, so that lines can bend
            const line = Math.hypot(g[2] - g[0], g[3] - g[1]) + Math.hypot(g[4] - g[6], g[5] - g[7]) < 1e-9;
            const q = line ? [g[0], g[1], g[0] + (g[6] - g[0]) / 3, g[1] + (g[7] - g[1]) / 3, g[0] + (g[6] - g[0]) * 2 / 3, g[1] + (g[7] - g[1]) * 2 / 3, g[6], g[7]] : g;
            const a = f(q[0], q[1]), b = f(q[2], q[3]), c = f(q[4], q[5]), d = f(q[6], q[7]);
            return [a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y];
        }), s.closed);
    });
}

function warpPoint(e, u, v, k) {
    // u, v run from -1 to 1 across the box, k is its height by its width; returns the moved point
    const b = e.bend / 100, top = (1 - v) / 2;
    let x = u, y = v;
    const c = Math.cos(u * Math.PI / 2);
    switch (e.style) {
        case "arc": {
            if (Math.abs(b) < 1e-4) { break; }
            // a part of a ring; the middle line keeps its width
            const a = b * Math.PI / 2, r = 1 / Math.sin(a), rr = b > 0 ? Math.max(0, r - v * k) : Math.min(0, r - v * k);
            x = rr * Math.sin(u * a);
            y = (r - rr * Math.cos(u * a)) / k;
            break;
        }
        case "arch": y = v - b * c; break;
        case "bulge": y = v * (1 + b * c); break;
        case "flag": y = v - b * 0.6 * Math.sin(u * Math.PI); break;
        case "wave": y = v - b * 0.6 * Math.sin(u * Math.PI) * (1 - v * v); break;
        case "fish": y = v * (1 + b * Math.sin(u * Math.PI)); break;
        case "rise": y = v - b * Math.sin(u * Math.PI / 2); break;
        case "inflate": x = u * (1 + b * 0.5 * Math.cos(v * Math.PI / 2)); y = v * (1 + b * 0.5 * c); break;
        case "squeeze": x = u * (1 - b * 0.6 * Math.cos(v * Math.PI / 2)); y = v * (1 + b * 0.3 * c); break;
    }
    if (e.h) { y *= 1 + e.h / 100 * x; }
    if (e.v) { x *= 1 + e.v / 100 * (1 - 2 * top); }
    return { x: x, y: y };
}

export function applyShapeEffect(subs, e) {
    const b = subsBox(subs);
    if (!(b.x1 >= b.x0)) { return subs; }
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, w = Math.max(1e-6, (b.x1 - b.x0) / 2), h = Math.max(1e-6, (b.y1 - b.y0) / 2);
    switch (e.type) {
        case "round": return roundCorners(subs, e.r);
        case "zigzag": return displaced(subs, Math.round(e.n) * 2, e.smooth, function (p, nx, ny, k) {
            const d = k % 2 ? e.size : -e.size;
            return { x: p.x + nx * d, y: p.y + ny * d };
        });
        case "roughen": {
            const r = seeded(e.seed);
            return displaced(subs, Math.round(e.n), e.smooth, function (p) { return { x: p.x + r() * e.size, y: p.y + r() * e.size }; });
        }
        case "pucker": {
            const k = e.k / 100;
            return cloneSubs(subs).map(function (s) {
                s.pts = s.pts.map(function (p, i) {
                    const n = s.pts.length, a = s.pts[(i - 1 + n) % n], c = s.pts[(i + 1) % n];
                    // anchors move one way, the middles of the segments the other
                    const ax = p.x + (cx - p.x) * k, ay = p.y + (cy - p.y) * k;
                    const q = function (o, hx, hy, has) {
                        const mx = has ? hx : p.x + (o.x - p.x) / 3, my = has ? hy : p.y + (o.y - p.y) / 3;
                        return { x: mx - (cx - mx) * k, y: my - (cy - my) * k };
                    };
                    const i1 = q(a, p.ix, p.iy, hasIn(p)), o1 = q(c, p.ox, p.oy, hasOut(p));
                    return pt(ax, ay, i1.x, i1.y, o1.x, o1.y);
                });
                if (!s.closed && s.pts.length) {
                    const f = s.pts[0], l = s.pts[s.pts.length - 1];
                    f.ix = f.x; f.iy = f.y; l.ox = l.x; l.oy = l.y;
                }
                return s;
            });
        }
        case "twist": {
            const R = Math.hypot(w, h), a = e.a * Math.PI / 180;
            return mapped(subs, Math.max(4, Math.min(24, Math.ceil(Math.abs(e.a) / 30))), function (x, y) {
                const dx = x - cx, dy = y - cy, t = a * (1 - Math.hypot(dx, dy) / R), c = Math.cos(t), s = Math.sin(t);
                return { x: cx + dx * c - dy * s, y: cy + dx * s + dy * c };
            });
        }
        case "warp": return mapped(subs, 6, function (x, y) {
            const q = warpPoint(e, (x - cx) / w, (y - cy) / h, h / w);
            return { x: cx + q.x * w, y: cy + q.y * h };
        });
    }
    return subs;
}

export function applyShapeEffects(subs, list) {
    return list.reduce(applyShapeEffect, subs);
}
