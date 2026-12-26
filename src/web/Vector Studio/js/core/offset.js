/*
    Vector Studio - strokes as shapes

    Dashes, stroke outlines (with width profiles and calligraphic nibs),
    offset paths and arrowheads. A stroke outline is first drawn as raw,
    overlapping contours - both sides of every segment, joins and caps - and
    then cleaned by the same arrangement that combines shapes.
*/

import {
    cloneSubs, segsOf, segPoint, segTangent, segLength, tAtLength, subSeg, splitSeg, isLine, lineSeg,
    revSeg, arcSegs, subFromSegs, subLength, pointAtLength, fitCurve, mapSubs, parseD, polySub, pt
} from "./geom.js";
import { simplifyRegion, unite, subtract } from "./boolean.js";

/* ---------- dashes ---------- */

// cut subpaths into dashes; pattern is a list of on and off lengths
export function dashSubs(subs, pattern, offset) {
    let dash = (pattern || []).map(function (v) { return Math.max(0, +v || 0); });
    const total = dash.reduce(function (a, b) { return a + b; }, 0);
    if (!dash.length || total < 1e-6) { return cloneSubs(subs); }
    if (dash.length % 2) { dash = dash.concat(dash); }
    const period = dash.reduce(function (a, b) { return a + b; }, 0);
    const out = [];
    subs.forEach(function (sub) {
        const segs = segsOf(sub);
        if (!segs.length) { return; }
        const lens = segs.map(function (s) { return segLength(s); });
        const whole = lens.reduce(function (a, b) { return a + b; }, 0);
        if (whole / period > 20000) { out.push(cloneSubs([sub])[0]); return; }
        let pos = (((offset || 0) % period) + period) % period, k = 0;
        while (pos >= dash[k] && (pos > 0 || dash[k] === 0)) {
            pos -= dash[k];
            k = (k + 1) % dash.length;
            if (pos <= 0 && dash[k] > 0) { break; }
        }
        let left = dash[k] - pos, on = k % 2 === 0, run = [], first = null;
        const startsOn = on;
        segs.forEach(function (s, i) {
            let at = 0;
            const len = lens[i];
            while (len - at > left + 1e-9) {
                const a = tAtLength(s, at, len), b = tAtLength(s, at + left, len);
                if (on) {
                    run.push(subSeg(s, a, b));
                    const piece = subFromSegs(run, false);
                    if (!first) { first = piece; } else { out.push(piece); }
                }
                run = [];
                at += left;
                k = (k + 1) % dash.length;
                left = dash[k];
                on = k % 2 === 0;
                if (left === 0 && on) {
                    // a dot: zero length dash drawn by its caps
                    const p = segPoint(s, b), d = segTangent(s, b);
                    const dot = { closed: false, pts: [pt(p.x, p.y), pt(p.x + d.x * 1e-4, p.y + d.y * 1e-4)] };
                    if (!first) { first = dot; } else { out.push(dot); }
                }
            }
            if (on) { run.push(at === 0 ? s : subSeg(s, tAtLength(s, at, len), 1)); }
            left -= len - at;
        });
        if (on && run.length) {
            const tail = subFromSegs(run, false);
            if (sub.closed && startsOn && first) {
                // the last dash runs into the first one
                out.push(subFromSegs(segsOf(tail).concat(segsOf(first)), false));
                first = null;
            } else { out.push(tail); }
        }
        if (first) { out.push(first); }
    });
    return out;
}

/* ---------- offset curves ---------- */

function normal(s, t) {
    const d = segTangent(s, t);
    return { x: d.y, y: -d.x };   // left hand side on screen
}

// cubics running at distance d to the left of a segment
function offsetSeg(s, d, tol, out, depth) {
    const a = normal(s, 0), b = normal(s, 1);
    if (isLine(s)) {
        out.push(lineSeg(s[0] + a.x * d, s[1] + a.y * d, s[6] + a.x * d, s[7] + a.y * d));
        return out;
    }
    const x0 = s[0] + a.x * d, y0 = s[1] + a.y * d, x3 = s[6] + b.x * d, y3 = s[7] + b.y * d;
    const c0 = Math.hypot(s[6] - s[0], s[7] - s[1]);
    const t0 = segTangent(s, 0), t1 = segTangent(s, 1), m = segPoint(s, 0.5), n = normal(s, 0.5);
    const mx = m.x + n.x * d, my = m.y + n.y * d;
    // handle lengths that make the curve pass the true middle point
    const h0 = Math.hypot(s[2] - s[0], s[3] - s[1]), h1 = Math.hypot(s[6] - s[4], s[7] - s[5]);
    const k = c0 > 1e-12 ? Math.hypot(x3 - x0, y3 - y0) / c0 : 0;
    let l0 = h0 * k, l1 = h1 * k;
    const bx = (mx * 8 - 4 * x0 - 4 * x3) / 3, by = (my * 8 - 4 * y0 - 4 * y3) / 3;
    const det = -t0.x * t1.y + t0.y * t1.x;
    if (Math.abs(det) > 1e-3) {
        const u = (-bx * t1.y + by * t1.x) / det, v = (t0.x * by - t0.y * bx) / det;
        if (u > 0 && v > 0 && u < l0 * 3 + 1e-9 && v < l1 * 3 + 1e-9) { l0 = u; l1 = v; }
    }
    const q = [x0, y0, x0 + t0.x * l0, y0 + t0.y * l0, x3 - t1.x * l1, y3 - t1.y * l1, x3, y3];
    let err = 0;
    for (let i = 1; i < 8; i++) {
        const p = segPoint(s, i / 8), o = normal(s, i / 8), ex = p.x + o.x * d, ey = p.y + o.y * d;
        // distance to the curve, looked up near the same parameter
        let best = Infinity;
        for (let j = -4; j <= 4; j++) {
            const z = segPoint(q, Math.max(0, Math.min(1, i / 8 + j * 0.025)));
            best = Math.min(best, Math.hypot(z.x - ex, z.y - ey));
        }
        err = Math.max(err, best);
    }
    const turn = Math.abs(Math.atan2(t0.x * t1.y - t0.y * t1.x, t0.x * t1.x + t0.y * t1.y));
    if ((err <= tol && turn < 1.8) || depth >= 7) { out.push(q); return out; }
    const h = splitSeg(s, 0.5);
    offsetSeg(h[0], d, tol, out, depth + 1);
    offsetSeg(h[1], d, tol, out, depth + 1);
    return out;
}

/* ---------- stroke outlines ---------- */

function pushLine(list, x, y) {
    const l = list[list.length - 1];
    if (Math.hypot(l[6] - x, l[7] - y) > 1e-9) { list.push(lineSeg(l[6], l[7], x, y)); }
}

// connect one side around an anchor
function joinSide(list, p, nrm0, nrm1, d, join, miter) {
    const cross = nrm0.x * nrm1.y - nrm0.y * nrm1.x, dot = nrm0.x * nrm1.x + nrm0.y * nrm1.y;
    const x = p.x + nrm1.x * d, y = p.y + nrm1.y * d;
    if (Math.abs(cross) < 1e-6 && dot > 0) { pushLine(list, x, y); return; }
    const outer = cross * d > 0 || (Math.abs(cross) < 1e-6 && dot < 0);
    if (!outer) {
        pushLine(list, p.x, p.y);
        pushLine(list, x, y);
        return;
    }
    if (join === "round") {
        const l = list[list.length - 1];
        arcSegs(l[6], l[7], Math.abs(d), Math.abs(d), 0, false, d > 0, x, y).forEach(function (g) { list.push(g); });
        return;
    }
    if (join !== "bevel") {
        const c = Math.sqrt(Math.max(0, (1 + dot) / 2));   // cosine of half the turn
        if (c > 1e-6 && 1 / c <= miter) {
            const mx = nrm0.x + nrm1.x, my = nrm0.y + nrm1.y, l = Math.hypot(mx, my), r = d / c / l;
            pushLine(list, p.x + mx * r, p.y + my * r);
        }
    }
    pushLine(list, x, y);
}

function capEnd(list, p, tan, r, cap, x, y) {
    if (cap === "round") {
        const l = list[list.length - 1];
        const tip = { x: p.x + tan.x * r, y: p.y + tan.y * r };
        arcSegs(l[6], l[7], r, r, 0, false, true, tip.x, tip.y).forEach(function (g) { list.push(g); });
        arcSegs(tip.x, tip.y, r, r, 0, false, true, x, y).forEach(function (g) { list.push(g); });
        return;
    }
    if (cap === "square") {
        const l = list[list.length - 1];
        pushLine(list, l[6] + tan.x * r, l[7] + tan.y * r);
        pushLine(list, x + tan.x * r, y + tan.y * r);
    }
    pushLine(list, x, y);
}

function rawOutline(sub, r, o, tol, out) {
    const segs = segsOf(sub).filter(function (s) { return segLength(s) > 1e-7; });
    if (!segs.length) {
        const p = sub.pts[0];
        if (!p || o.cap === "butt" || !o.cap) { return; }
        const d = o.cap === "round" ? parseD("M" + (p.x - r) + " " + p.y + "a" + r + " " + r + " 0 1 1 " + 2 * r + " 0a" + r + " " + r + " 0 1 1 " + -2 * r + " 0z")
            : [polySub([{ x: p.x - r, y: p.y - r }, { x: p.x + r, y: p.y - r }, { x: p.x + r, y: p.y + r }, { x: p.x - r, y: p.y + r }], true)];
        d.forEach(function (s) { out.push(s); });
        return;
    }
    const n = segs.length, closed = sub.closed && n > 0;
    function side(list, dir) {
        const seq = dir > 0 ? segs : segs.slice().reverse().map(revSeg);
        seq.forEach(function (s, i) {
            const part = offsetSeg(s, r, tol, [], 0);
            if (i > 0) { joinSide(list, { x: s[0], y: s[1] }, normal(seq[i - 1], 1), normal(s, 0), r, o.join, o.miter || 4); }
            part.forEach(function (g) { list.push(g); });
        });
        return seq;
    }
    if (closed) {
        [1, -1].forEach(function (dir) {
            const list = [], seq = side(list, dir), f = seq[0], l = seq[n - 1];
            joinSide(list, { x: f[0], y: f[1] }, normal(l, 1), normal(f, 0), r, o.join, o.miter || 4);
            out.push(subFromSegs(list, true));
        });
        return;
    }
    const list = [];
    side(list, 1);
    const end = segs[n - 1], start = segs[0];
    const te = segTangent(end, 1), ts = segTangent(start, 0), ne = normal(end, 1), ns = normal(start, 0);
    capEnd(list, { x: end[6], y: end[7] }, te, r, o.cap, end[6] - ne.x * r, end[7] - ne.y * r);
    side(list, -1);
    capEnd(list, { x: start[0], y: start[1] }, { x: -ts.x, y: -ts.y }, r, o.cap, start[0] + ns.x * r, start[1] + ns.y * r);
    out.push(subFromSegs(list, true));
}

/* ---------- width profiles and nibs ---------- */

// each profile gives the share of the full width at a place along the path
export const PROFILES = {
    uniform: null,
    lens: function (u) { return Math.sin(Math.PI * u); },
    taperEnd: function (u) { return 1 - u; },
    taperStart: function (u) { return u; },
    leaf: function (u) { return Math.sin(Math.PI * Math.pow(u, 0.6)); },
    hourglass: function (u) { return 0.2 + 0.8 * Math.pow(Math.abs(2 * u - 1), 1.6); },
    wave: function (u) { return 0.55 + 0.45 * Math.cos(6 * Math.PI * u); }
};

// custom widths: [{ u, w }] with w relative to the stroke width
export function profileFn(prof) {
    if (!prof || prof === "uniform") { return null; }
    if (typeof prof === "string") { return PROFILES[prof] || null; }
    const p = prof.slice().sort(function (a, b) { return a.u - b.u; });
    if (!p.length) { return null; }
    return function (u) {
        if (u <= p[0].u) { return p[0].w; }
        for (let i = 1; i < p.length; i++) {
            if (u <= p[i].u) {
                const a = p[i - 1], b = p[i], f = (u - a.u) / Math.max(1e-9, b.u - a.u), e = f * f * (3 - 2 * f);
                return a.w + (b.w - a.w) * e;
            }
        }
        return p[p.length - 1].w;
    };
}

// a stroke whose width follows a profile, or a flat nib held at an angle
function variedOutline(sub, w, o, out) {
    const segs = segsOf(sub).filter(function (s) { return segLength(s) > 1e-7; });
    if (!segs.length) { return; }
    const lens = segs.map(function (s) { return segLength(s); });
    const total = lens.reduce(function (a, b) { return a + b; }, 0);
    const width = profileFn(o.profile), nib = o.nib;
    const steps = Math.max(6, Math.min(60, Math.round(240 / segs.length)));
    let ca = 1, sa = 0, ra = 1, rb = 1;
    if (nib) {
        const a = (nib.angle || 0) * Math.PI / 180;
        ca = Math.cos(a); sa = Math.sin(a);
        rb = Math.max(0.02, (nib.round === undefined ? 100 : nib.round) / 100);
    }
    function reach(nx, ny, r) {
        if (!nib) { return { x: nx * r, y: ny * r }; }
        // the point of the nib's ellipse that lies furthest along the normal
        const u = (nx * ca + ny * sa) * ra, v = (-nx * sa + ny * ca) * rb, l = Math.hypot(u, v) || 1;
        const px = ra * u / l, py = rb * v / l;
        return { x: (px * ca - py * sa) * r, y: (px * sa + py * ca) * r };
    }
    let run = 0;
    const left = [], right = [];
    segs.forEach(function (s, i) {
        const a = [], b = [];
        for (let k = 0; k <= steps; k++) {
            const t = k / steps, p = segPoint(s, t), n = normal(s, t);
            const u = (run + segLength(s, 0, t)) / total, r = w / 2 * (width ? Math.max(0, width(u)) : 1);
            const q = reach(n.x, n.y, r);
            a.push({ x: p.x + q.x, y: p.y + q.y });
            b.push({ x: p.x - q.x, y: p.y - q.y });
        }
        run += lens[i];
        const err = Math.max(0.01, w * 0.004);
        left.push(fitCurve(a, err));
        right.push(fitCurve(b, err));
    });
    const parts = [];
    left.forEach(function (l, i) {
        const r = right[i], loop = l.slice();
        if (!l.length || !r.length) { return; }
        const re = r[r.length - 1], le = l[l.length - 1];
        loop.push(lineSeg(le[6], le[7], re[6], re[7]));
        r.slice().reverse().forEach(function (g) { loop.push(revSeg(g)); });
        loop.push(lineSeg(r[0][0], r[0][1], l[0][0], l[0][1]));
        parts.push({ subs: [subFromSegs(loop, true)] });
    });
    // the nib itself (or a round dot) covers anchors and ends
    let at = 0;
    segs.forEach(function (s, i) {
        const places = [{ x: s[0], y: s[1], u: at / total, end: i === 0 && !sub.closed }];
        at += lens[i];
        if (i === segs.length - 1 && !sub.closed) { places.push({ x: s[6], y: s[7], u: 1, end: true }); }
        places.forEach(function (p) {
            if (p.end && !nib && o.cap !== "round") { return; }
            const r = w / 2 * (width ? Math.max(0, width(p.u)) : 1);
            if (r < 1e-3) { return; }
            const m = [ca * r * ra, sa * r * ra, -sa * r * rb, ca * r * rb, p.x, p.y];
            parts.push({ subs: mapSubs(m, UNIT_CIRCLE) });
        });
    });
    if (parts.length) { unite(parts).forEach(function (s) { out.push(s); }); }
}

export const UNIT_CIRCLE = parseD("M-1 0A1 1 0 0 1 0 -1A1 1 0 0 1 1 0A1 1 0 0 1 0 1A1 1 0 0 1 -1 0Z");

/*
    strokeOutline(subs, o): the area a stroke covers, as closed subpaths.
    o: { w, cap, join, miter, dash, dashOff, profile, nib }
*/
export function strokeOutline(subs, o) {
    const w = o.w || 0;
    if (w <= 0) { return []; }
    const src = o.dash && o.dash.length ? dashSubs(subs, o.dash, o.dashOff) : subs;
    const out = [];
    if (profileFn(o.profile) || o.nib) {
        src.forEach(function (s) { variedOutline(s, w, o, out); });
        return src.length > 1 ? simplifyRegion(out, "nonzero") : out;
    }
    src.forEach(function (s) {
        const raw = [];
        rawOutline(s, w / 2, o, Math.max(0.002, Math.min(0.05, w * 0.004)), raw);
        if (!raw.length) { return; }
        simplifyRegion(raw, "nonzero").forEach(function (q) { out.push(q); });
    });
    return src.length > 1 ? simplifyRegion(out, "nonzero") : out;
}

/*
    offsetPath(subs, rule, d, join, miter): grow (d > 0) or shrink closed
    shapes. Open subpaths become the outline of a band d wide on both sides.
*/
export function offsetPath(subs, rule, d, join, miter) {
    const closed = subs.filter(function (s) { return s.closed; }), open = subs.filter(function (s) { return !s.closed; });
    const o = { w: Math.abs(d) * 2, join: join || "miter", miter: miter || 4, cap: "butt" };
    let out = [];
    if (closed.length && Math.abs(d) > 1e-9) {
        const band = strokeOutline(closed, o);
        out = d > 0 ? unite([{ subs: closed, rule: rule }, { subs: band }]) : subtract([{ subs: closed, rule: rule }, { subs: band }]);
    }
    if (open.length && d > 0) { out = out.concat(strokeOutline(open, o)); }
    return out;
}

/* ---------- arrowheads ---------- */

/*
    Drawn with the tip at 0, 0 pointing right, in units of the stroke width.
    back is how far the line itself stops before the tip.
*/
export const ARROWS = {
    none: null,
    triangle: { d: "M0 0L-4 2L-4 -2Z", back: 3.5 },
    wide: { d: "M0 0L-3 3L-3 -3Z", back: 2.5 },
    barbed: { d: "M0 0L-5 2.4L-3.6 0L-5 -2.4Z", back: 3.4 },
    curved: { d: "M0 0C-2 .5 -4 1.4 -5.4 2.8C-4.4 1 -4.4 -1 -5.4 -2.8C-4 -1.4 -2 -.5 0 0Z", back: 4.4 },
    open: { d: "M.7 0L-3.3 3L-4 2.1L-1.7 .5L-1.7 -.5L-4 -2.1L-3.3 -3Z", back: 1.2 },
    circle: { d: "M0 0A2 2 0 0 1 -4 0A2 2 0 0 1 0 0Z", back: 2 },
    square: { d: "M0 -1.8L0 1.8L-3.6 1.8L-3.6 -1.8Z", back: 2 },
    diamond: { d: "M0 0L-2.5 2L-5 0L-2.5 -2Z", back: 2.5 },
    bar: { d: "M0 -2.5L0 2.5L-1 2.5L-1 -2.5Z", back: 0.5 }
};

// shorten an open subpath at one end by a distance
function trimEnd(sub, len, atStart) {
    const total = subLength(sub);
    if (len <= 0 || total <= 0) { return sub; }
    const cut = Math.min(len, total * 0.98), segs = segsOf(sub);
    const p = pointAtLength(sub, atStart ? cut : total - cut);
    const keep = atStart
        ? [subSeg(segs[p.seg], p.t, 1)].concat(segs.slice(p.seg + 1))
        : segs.slice(0, p.seg).concat([subSeg(segs[p.seg], 0, p.t)]);
    return subFromSegs(keep, false);
}

/*
    arrowed(subs, w, start, end, scale): the shortened line and the heads.
    Heads turn to face from the point where the line now stops to the tip.
*/
export function arrowed(subs, w, start, end, scale) {
    const heads = [], k = w * (scale || 100) / 100;
    const line = subs.map(function (s) {
        if (s.closed || s.pts.length < 2) { return s; }
        let r = s;
        [[start, true], [end, false]].forEach(function (e) {
            const a = ARROWS[e[0]];
            if (!a) { return; }
            const total = subLength(s), tip = pointAtLength(s, e[1] ? 0 : total);
            if (!tip) { return; }
            const from = pointAtLength(s, e[1] ? Math.min(total, a.back * k) : Math.max(0, total - a.back * k));
            let dx = tip.x - from.x, dy = tip.y - from.y, l = Math.hypot(dx, dy);
            if (l < 1e-9) { dx = e[1] ? -tip.tx : tip.tx; dy = e[1] ? -tip.ty : tip.ty; l = 1; }
            dx /= l; dy /= l;
            heads.push.apply(heads, mapSubs([dx * k, dy * k, -dy * k, dx * k, tip.x, tip.y], parseD(a.d)));
            r = trimEnd(r, a.back * k, e[1]);
        });
        return r;
    });
    return { line: line, heads: heads };
}
