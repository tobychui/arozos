/*
    Vector Studio - outlines of the drawing tools' shapes. Every function
    returns a list of subpaths (see geom.js).
*/

import { pt, polySub, KAPPA, segsOf, isLine, subsBox, subFromSegs, fitCurve } from "./geom.js";

export function rect(x, y, w, h) {
    return [polySub([{ x: x, y: y }, { x: x + w, y: y }, { x: x + w, y: y + h }, { x: x, y: y + h }], true)];
}

export function roundRect(x, y, w, h, rx, ry) {
    rx = Math.min(Math.abs(rx), w / 2);
    ry = Math.min(Math.abs(ry === undefined ? rx : ry), h / 2);
    if (rx < 1e-6 || ry < 1e-6) { return rect(x, y, w, h); }
    const kx = rx * (1 - KAPPA), ky = ry * (1 - KAPPA), r = x + w, b = y + h, p = [];
    p.push(pt(x + rx, y, x + kx, y, x + rx, y), pt(r - rx, y, r - rx, y, r - kx, y));
    p.push(pt(r, y + ry, r, y + ky, r, y + ry), pt(r, b - ry, r, b - ry, r, b - ky));
    p.push(pt(r - rx, b, r - kx, b, r - rx, b), pt(x + rx, b, x + rx, b, x + kx, b));
    p.push(pt(x, b - ry, x, b - ky, x, b - ry), pt(x, y + ry, x, y + ry, x, y + ky));
    return [{ closed: true, pts: p }];
}

export function ellipse(cx, cy, rx, ry) {
    const kx = rx * KAPPA, ky = ry * KAPPA;
    return [{
        closed: true, pts: [
            pt(cx, cy - ry, cx - kx, cy - ry, cx + kx, cy - ry, 1),
            pt(cx + rx, cy, cx + rx, cy - ky, cx + rx, cy + ky, 1),
            pt(cx, cy + ry, cx + kx, cy + ry, cx - kx, cy + ry, 1),
            pt(cx - rx, cy, cx - rx, cy + ky, cx - rx, cy - ky, 1)
        ]
    }];
}

export function polygon(cx, cy, r, sides, rotDeg) {
    const p = [];
    for (let i = 0; i < sides; i++) {
        const a = (rotDeg || 0) * Math.PI / 180 - Math.PI / 2 + i * 2 * Math.PI / sides;
        p.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    }
    return [polySub(p, true)];
}

export function star(cx, cy, r1, r2, points, rotDeg) {
    const p = [];
    for (let i = 0; i < points * 2; i++) {
        const a = (rotDeg || 0) * Math.PI / 180 - Math.PI / 2 + i * Math.PI / points, r = i % 2 ? r2 : r1;
        p.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    }
    return [polySub(p, true)];
}

// decay: how much of the radius is left after a full turn (percent)
export function spiral(cx, cy, r, decay, segments, cw, rotDeg) {
    const k = Math.pow(Math.max(5, Math.min(99.9, decay)) / 100, 1 / 4), pts = [], dir = cw ? 1 : -1;
    const n = Math.max(1, Math.min(400, segments)), steps = 12;
    for (let i = 0; i <= n * steps; i++) {
        const q = i / steps, a = (rotDeg || 0) * Math.PI / 180 + dir * q * Math.PI / 2, rr = r * Math.pow(k, q);
        pts.push({ x: cx + rr * Math.cos(a), y: cy + rr * Math.sin(a) });
    }
    const segs = [];
    for (let i = 0; i < n; i++) {
        const part = pts.slice(i * steps, (i + 1) * steps + 1), l = part.length - 1;
        const t = function (at, sign) {
            const g = i * steps + at, a = pts[Math.max(0, g - 1)], b = pts[Math.min(pts.length - 1, g + 1)];
            const h = Math.hypot(b.x - a.x, b.y - a.y) || 1;
            return { x: sign * (b.x - a.x) / h, y: sign * (b.y - a.y) / h };
        };
        fitCurve(part, r * 0.02, t(0, 1), t(l, -1)).forEach(function (s) { segs.push(s); });
    }
    return [subFromSegs(segs, false)];
}

// a quarter arc from corner to corner; slope -100 (concave) to 100 (convex)
export function arc(x0, y0, x1, y1, slope, flip, closed) {
    const k = 0.5 + (slope || 0) / 200 * 0.9 + 0.05;
    const w = x1 - x0, h = y1 - y0;
    const a = flip ? pt(x0, y0, x0, y0, x0, y0 + h * k) : pt(x0, y0, x0, y0, x0 + w * k, y0);
    const b = flip ? pt(x1, y1, x1 - w * k, y1, x1, y1) : pt(x1, y1, x1, y1 - h * k, x1, y1);
    const p = [a, b];
    if (closed) { p.push(flip ? pt(x0, y1) : pt(x0, y1)); }
    return [{ closed: !!closed, pts: p }];
}

export function lines(list) {
    return list.map(function (l) { return polySub([{ x: l[0], y: l[1] }, { x: l[2], y: l[3] }], false); });
}

// the inner lines of a grid; skew moves them towards one side (percent)
export function gridLines(x, y, w, h, rows, cols) {
    const out = [];
    for (let i = 1; i <= rows; i++) { const v = y + h * i / (rows + 1); out.push([x, v, x + w, v]); }
    for (let i = 1; i <= cols; i++) { const v = x + w * i / (cols + 1); out.push([v, y, v, y + h]); }
    return lines(out);
}

export function polarLines(cx, cy, rx, ry, radial) {
    const out = [];
    for (let i = 0; i < radial; i++) {
        const a = i * 2 * Math.PI / radial;
        out.push([cx, cy, cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
    return lines(out);
}

/* ---------- recognising plain shapes (for tidy files and numbers) ---------- */

// { kind: "rect" | "ellipse", x, y, w, h } or null
export function plainShape(subs) {
    if (subs.length !== 1 || !subs[0].closed || subs[0].pts.length !== 4) { return null; }
    const p = subs[0].pts, b = subsBox(subs), w = b.x1 - b.x0, h = b.y1 - b.y0, tol = 1e-4 * Math.max(1, w, h);
    if (w < tol || h < tol) { return null; }
    const at = function (v, a) { return Math.abs(v - a) < tol; };
    if (segsOf(subs[0]).every(isLine)) {
        const ok = p.every(function (q, i) {
            const n = p[(i + 1) % 4];
            return (at(q.x, b.x0) || at(q.x, b.x1)) && (at(q.y, b.y0) || at(q.y, b.y1)) && (at(q.x, n.x) !== at(q.y, n.y));
        });
        return ok ? { kind: "rect", x: b.x0, y: b.y0, w: w, h: h } : null;
    }
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    const e = ellipse(cx, cy, w / 2, h / 2)[0].pts;
    const same = e.every(function (q) {
        return p.some(function (r) {
            if (!at(q.x, r.x) || !at(q.y, r.y)) { return false; }
            const ht = 1e-3 * Math.max(w, h);
            const near = function (ax, ay, bx, by) { return Math.hypot(ax - bx, ay - by) < ht; };
            return (near(q.ix, q.iy, r.ix, r.iy) && near(q.ox, q.oy, r.ox, r.oy)) ||
                (near(q.ix, q.iy, r.ox, r.oy) && near(q.ox, q.oy, r.ix, r.iy));
        });
    });
    return same ? { kind: "ellipse", x: b.x0, y: b.y0, w: w, h: h } : null;
}
