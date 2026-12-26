/*
    Vector Studio - geometry

    Matrices are [a, b, c, d, e, f] as in SVG: x' = a x + c y + e,
    y' = b x + d y + f.

    A path is a list of subpaths ("subs"):
        { closed: bool, pts: [ { x, y, ix, iy, ox, oy, s } ] }
    x, y is the anchor, ix, iy the incoming and ox, oy the outgoing handle
    (absolute coordinates, equal to the anchor when there is no handle);
    s = 1 marks a smooth anchor whose handles move together.

    A segment is eight numbers: a cubic Bezier [x0, y0, x1, y1, x2, y2, x3, y3].
    Lines are segments whose inner points sit on their ends.

    Nothing in js/core touches the DOM, so the tests run it in Node.
*/

export const KAPPA = 0.5522847498307936;

/* ---------- matrices ---------- */

export const IDENT = [1, 0, 0, 1, 0, 0];

// mul(a, b): first b, then a
export function mul(a, b) {
    return [
        a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]
    ];
}

export function det(m) { return m[0] * m[3] - m[1] * m[2]; }

export function inv(m) {
    const d = det(m);
    if (Math.abs(d) < 1e-14) { return null; }
    return [
        m[3] / d, -m[1] / d, -m[2] / d, m[0] / d,
        (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d
    ];
}

export function apply(m, x, y) {
    return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

export function translate(x, y) { return [1, 0, 0, 1, x, y]; }

export function scaleAt(sx, sy, cx, cy) {
    return [sx, 0, 0, sy, cx - sx * cx, cy - sy * cy];
}

export function rotateAt(deg, cx, cy) {
    const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
}

// shear by an angle along an axis that is itself turned by axisDeg
export function shearAt(deg, axisDeg, cx, cy) {
    const t = Math.tan(deg * Math.PI / 180);
    const inner = mul([1, 0, -t, 1, 0, 0], rotateAt(-axisDeg, 0, 0));
    const m = mul(rotateAt(axisDeg, 0, 0), inner);
    return mul(translate(cx, cy), mul(m, translate(-cx, -cy)));
}

export function reflectAt(axisDeg, cx, cy) {
    const m = mul(rotateAt(axisDeg, 0, 0), mul([1, 0, 0, -1, 0, 0], rotateAt(-axisDeg, 0, 0)));
    return mul(translate(cx, cy), mul(m, translate(-cx, -cy)));
}

export function isIdent(m) {
    return !m || (Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9 &&
        Math.abs(m[3] - 1) < 1e-9 && Math.abs(m[4]) < 1e-9 && Math.abs(m[5]) < 1e-9);
}

// how much a matrix scales lengths on average (stroke widths)
export function meanScale(m) { return Math.sqrt(Math.abs(det(m))); }

/* ---------- boxes ---------- */

export function emptyBox() { return { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; }
export function boxOk(b) { return !!b && b.x1 >= b.x0 && b.y1 >= b.y0; }
export function addPt(b, x, y) {
    if (x < b.x0) { b.x0 = x; }
    if (x > b.x1) { b.x1 = x; }
    if (y < b.y0) { b.y0 = y; }
    if (y > b.y1) { b.y1 = y; }
    return b;
}
export function addBox(b, o) {
    if (boxOk(o)) { addPt(b, o.x0, o.y0); addPt(b, o.x1, o.y1); }
    return b;
}
export function growBox(b, d) { return { x0: b.x0 - d, y0: b.y0 - d, x1: b.x1 + d, y1: b.y1 + d }; }
export function boxesTouch(a, b, d) {
    d = d || 0;
    return a.x0 <= b.x1 + d && b.x0 <= a.x1 + d && a.y0 <= b.y1 + d && b.y0 <= a.y1 + d;
}
export function inBox(b, x, y, d) {
    d = d || 0;
    return x >= b.x0 - d && x <= b.x1 + d && y >= b.y0 - d && y <= b.y1 + d;
}
export function mapBox(m, b) {
    const o = emptyBox();
    [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].forEach(function (p) {
        const q = apply(m, p[0], p[1]);
        addPt(o, q.x, q.y);
    });
    return o;
}

/* ---------- anchors and subpaths ---------- */

export function pt(x, y, ix, iy, ox, oy, s) {
    const p = {
        x: x, y: y,
        ix: ix === undefined ? x : ix, iy: iy === undefined ? y : iy,
        ox: ox === undefined ? x : ox, oy: oy === undefined ? y : oy
    };
    if (s) { p.s = 1; }
    return p;
}

// move an anchor together with its handles
export function movePt(p, dx, dy) { p.x += dx; p.y += dy; p.ix += dx; p.iy += dy; p.ox += dx; p.oy += dy; }

export function cloneSubs(subs) {
    return subs.map(function (s) {
        return { closed: !!s.closed, pts: s.pts.map(function (p) { return Object.assign({}, p); }) };
    });
}

export function hasIn(p) { return Math.abs(p.ix - p.x) > 1e-6 || Math.abs(p.iy - p.y) > 1e-6; }
export function hasOut(p) { return Math.abs(p.ox - p.x) > 1e-6 || Math.abs(p.oy - p.y) > 1e-6; }

export function mapSubs(m, subs) {
    return subs.map(function (s) {
        return {
            closed: s.closed,
            pts: s.pts.map(function (p) {
                const a = apply(m, p.x, p.y), i = apply(m, p.ix, p.iy), o = apply(m, p.ox, p.oy);
                return pt(a.x, a.y, i.x, i.y, o.x, o.y, p.s);
            })
        };
    });
}

export function reverseSub(s) {
    return {
        closed: s.closed,
        pts: s.pts.slice().reverse().map(function (p) { return pt(p.x, p.y, p.ox, p.oy, p.ix, p.iy, p.s); })
    };
}

export function segCount(s) { return s.closed ? (s.pts.length > 1 ? s.pts.length : 0) : Math.max(0, s.pts.length - 1); }

export function segAt(s, i) {
    const a = s.pts[i], b = s.pts[(i + 1) % s.pts.length];
    return [a.x, a.y, a.ox, a.oy, b.ix, b.iy, b.x, b.y];
}

// the segments of a subpath; forceClose adds the closing line of an open one
export function segsOf(s, forceClose) {
    const out = [], n = segCount(s);
    for (let i = 0; i < n; i++) { out.push(segAt(s, i)); }
    if (forceClose && !s.closed && s.pts.length > 1) {
        const a = s.pts[s.pts.length - 1], b = s.pts[0];
        if (Math.hypot(a.x - b.x, a.y - b.y) > 1e-9) { out.push(lineSeg(a.x, a.y, b.x, b.y)); }
    }
    return out;
}

export function lineSeg(x0, y0, x1, y1) { return [x0, y0, x0, y0, x1, y1, x1, y1]; }

// a segment is straight when its inner points lie on the chord
export function isLine(s) {
    const dx = s[6] - s[0], dy = s[7] - s[1], l = Math.hypot(dx, dy);
    if (l < 1e-12) {
        return Math.hypot(s[2] - s[0], s[3] - s[1]) < 1e-9 && Math.hypot(s[4] - s[0], s[5] - s[1]) < 1e-9;
    }
    const tol = 1e-7 * Math.max(1, l) * l;
    if (Math.abs((s[2] - s[0]) * dy - (s[3] - s[1]) * dx) > tol) { return false; }
    if (Math.abs((s[4] - s[0]) * dy - (s[5] - s[1]) * dx) > tol) { return false; }
    const u = ((s[2] - s[0]) * dx + (s[3] - s[1]) * dy) / (l * l);
    const v = ((s[4] - s[0]) * dx + (s[5] - s[1]) * dy) / (l * l);
    return u >= -1e-9 && v <= 1 + 1e-9 && u <= 1 && v >= 0;
}

/* ---------- segments ---------- */

export function segPoint(s, t) {
    const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return { x: a * s[0] + b * s[2] + c * s[4] + d * s[6], y: a * s[1] + b * s[3] + c * s[5] + d * s[7] };
}

export function segDeriv(s, t) {
    const u = 1 - t, a = 3 * u * u, b = 6 * u * t, c = 3 * t * t;
    return {
        x: a * (s[2] - s[0]) + b * (s[4] - s[2]) + c * (s[6] - s[4]),
        y: a * (s[3] - s[1]) + b * (s[5] - s[3]) + c * (s[7] - s[5])
    };
}

// the unit tangent, also where a handle has no length
export function segTangent(s, t) {
    let d = segDeriv(s, t), l = Math.hypot(d.x, d.y);
    const size = Math.abs(s[6] - s[0]) + Math.abs(s[7] - s[1]) + Math.abs(s[2] - s[0]) + Math.abs(s[3] - s[1]);
    if (l < 1e-7 * (size || 1)) {
        const h = 1e-3;
        const a = segPoint(s, Math.max(0, t - h)), b = segPoint(s, Math.min(1, t + h));
        d = { x: b.x - a.x, y: b.y - a.y };
        l = Math.hypot(d.x, d.y);
        if (l < 1e-14) {
            d = { x: s[6] - s[0], y: s[7] - s[1] };
            l = Math.hypot(d.x, d.y);
            if (l < 1e-14) { return { x: 1, y: 0 }; }
        }
    }
    return { x: d.x / l, y: d.y / l };
}

export function splitSeg(s, t) {
    const u = 1 - t;
    const ax = u * s[0] + t * s[2], ay = u * s[1] + t * s[3];
    const bx = u * s[2] + t * s[4], by = u * s[3] + t * s[5];
    const cx = u * s[4] + t * s[6], cy = u * s[5] + t * s[7];
    const dx = u * ax + t * bx, dy = u * ay + t * by;
    const ex = u * bx + t * cx, ey = u * by + t * cy;
    const x = u * dx + t * ex, y = u * dy + t * ey;
    return [[s[0], s[1], ax, ay, dx, dy, x, y], [x, y, ex, ey, cx, cy, s[6], s[7]]];
}

export function subSeg(s, t0, t1) {
    if (t0 > t1) { return revSeg(subSeg(s, t1, t0)); }
    let r = s;
    if (t1 < 1) { r = splitSeg(r, t1)[0]; }
    if (t0 > 0) { r = splitSeg(r, t1 > 0 ? t0 / t1 : 0)[1]; }
    return r;
}

export function revSeg(s) { return [s[6], s[7], s[4], s[5], s[2], s[3], s[0], s[1]]; }

export function quadRoots(a, b, c) {
    if (Math.abs(a) < 1e-12 * (Math.abs(b) + Math.abs(c) + 1e-300)) {
        return Math.abs(b) < 1e-300 ? [] : [-c / b];
    }
    const d = b * b - 4 * a * c;
    if (d < 0) { return []; }
    const q = -0.5 * (b + (b < 0 ? -1 : 1) * Math.sqrt(d));
    const out = [q / a];
    if (q !== 0) { out.push(c / q); }
    return out;
}

// parameters where x (axis 0) or y (axis 1) turns around
export function extrema(s, axis) {
    const p0 = s[axis], p1 = s[2 + axis], p2 = s[4 + axis], p3 = s[6 + axis];
    const a = p3 - 3 * p2 + 3 * p1 - p0, b = 2 * (p2 - 2 * p1 + p0), c = p1 - p0;
    return quadRoots(a, b, c).filter(function (t) { return t > 1e-9 && t < 1 - 1e-9; });
}

export function segBox(s) {
    const b = emptyBox();
    addPt(b, s[0], s[1]);
    addPt(b, s[6], s[7]);
    if (!(s[2] >= b.x0 && s[2] <= b.x1 && s[4] >= b.x0 && s[4] <= b.x1)) {
        extrema(s, 0).forEach(function (t) { const p = segPoint(s, t); if (p.x < b.x0) { b.x0 = p.x; } if (p.x > b.x1) { b.x1 = p.x; } });
    }
    if (!(s[3] >= b.y0 && s[3] <= b.y1 && s[5] >= b.y0 && s[5] <= b.y1)) {
        extrema(s, 1).forEach(function (t) { const p = segPoint(s, t); if (p.y < b.y0) { b.y0 = p.y; } if (p.y > b.y1) { b.y1 = p.y; } });
    }
    return b;
}

export function subsBox(subs) {
    const b = emptyBox();
    subs.forEach(function (s) {
        if (s.pts.length === 1) { addPt(b, s.pts[0].x, s.pts[0].y); return; }
        for (let i = 0, n = segCount(s); i < n; i++) { addBox(b, segBox(segAt(s, i))); }
    });
    return b;
}

const GL_X = [-0.9602898564975363, -0.7966664774136267, -0.525532409916329, -0.1834346424956498,
    0.1834346424956498, 0.525532409916329, 0.7966664774136267, 0.9602898564975363];
const GL_W = [0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.362683783378362,
    0.362683783378362, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763];

function quadLen(s, t0, t1) {
    const h = (t1 - t0) / 2, m = (t1 + t0) / 2;
    let l = 0;
    for (let i = 0; i < 8; i++) {
        const d = segDeriv(s, m + h * GL_X[i]);
        l += GL_W[i] * Math.hypot(d.x, d.y);
    }
    return l * h;
}

export function segLength(s, t0, t1) {
    t0 = t0 || 0;
    if (t1 === undefined) { t1 = 1; }
    if (isLine(s) && t0 === 0 && t1 === 1) { return Math.hypot(s[6] - s[0], s[7] - s[1]); }
    // halve until both halves agree with the whole (tight bends need more)
    const go = function (a, b, whole, depth) {
        const m = (a + b) / 2, l = quadLen(s, a, m), r = quadLen(s, m, b);
        if (depth <= 0 || Math.abs(l + r - whole) <= 1e-6 * whole + 1e-12) { return l + r; }
        return go(a, m, l, depth - 1) + go(m, b, r, depth - 1);
    };
    return go(t0, t1, quadLen(s, t0, t1), 8);
}

// the parameter at a distance along a segment
export function tAtLength(s, len, total) {
    if (total === undefined) { total = segLength(s); }
    if (len <= 0) { return 0; }
    if (len >= total) { return 1; }
    let lo = 0, hi = 1, t = len / total;
    for (let i = 0; i < 24; i++) {
        const f = segLength(s, 0, t) - len;
        if (Math.abs(f) < 1e-7 * total) { return t; }
        if (f > 0) { hi = t; } else { lo = t; }
        const d = segDeriv(s, t), v = Math.hypot(d.x, d.y);
        let n = v > 1e-12 ? t - f / v : (lo + hi) / 2;
        if (n <= lo || n >= hi) { n = (lo + hi) / 2; }
        t = n;
    }
    return t;
}

export function subLength(s) {
    let l = 0;
    segsOf(s).forEach(function (g) { l += segLength(g); });
    return l;
}

// point and tangent at a distance along a subpath
export function pointAtLength(s, len) {
    const segs = segsOf(s);
    if (!segs.length) { return null; }
    let left = len;
    for (let i = 0; i < segs.length; i++) {
        const l = segLength(segs[i]);
        if (left <= l || i === segs.length - 1) {
            const t = tAtLength(segs[i], left, l), p = segPoint(segs[i], t), d = segTangent(segs[i], t);
            return { x: p.x, y: p.y, tx: d.x, ty: d.y, seg: i, t: t };
        }
        left -= l;
    }
    return null;
}

// nearest point of a segment: { t, x, y, d }
export function nearestOnSeg(s, x, y) {
    if (isLine(s)) {
        const dx = s[6] - s[0], dy = s[7] - s[1], l2 = dx * dx + dy * dy;
        let u = l2 > 0 ? ((x - s[0]) * dx + (y - s[1]) * dy) / l2 : 0;
        u = Math.max(0, Math.min(1, u));
        const px = s[0] + u * dx, py = s[1] + u * dy;
        // u is the fraction of the chord; find the matching parameter
        let t = u;
        if (l2 > 0 && u > 0 && u < 1) {
            let lo = 0, hi = 1;
            for (let i = 0; i < 40; i++) {
                t = (lo + hi) / 2;
                const q = segPoint(s, t);
                if ((q.x - s[0]) * dx + (q.y - s[1]) * dy < u * l2) { lo = t; } else { hi = t; }
            }
        }
        return { t: t, x: px, y: py, d: Math.hypot(px - x, py - y) };
    }
    const N = 32, d2 = [], g = 0.6180339887498949;
    const f = function (t) { const p = segPoint(s, t); return (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y); };
    for (let i = 0; i <= N; i++) { d2.push(f(i / N)); }
    let t = d2[0] <= d2[N] ? 0 : 1, ft = Math.min(d2[0], d2[N]);
    for (let i = 0; i <= N; i++) {
        // look closer at every dip
        if ((i > 0 && d2[i - 1] < d2[i]) || (i < N && d2[i + 1] < d2[i])) { continue; }
        let lo = Math.max(0, (i - 1) / N), hi = Math.min(1, (i + 1) / N);
        let a = hi - g * (hi - lo), b = lo + g * (hi - lo), fa = f(a), fb = f(b);
        for (let k = 0; k < 40; k++) {
            if (fa < fb) { hi = b; b = a; fb = fa; a = hi - g * (hi - lo); fa = f(a); }
            else { lo = a; a = b; fa = fb; b = lo + g * (hi - lo); fb = f(b); }
        }
        const m = (lo + hi) / 2, fm = f(m);
        if (fm < ft) { ft = fm; t = m; }
    }
    const p = segPoint(s, t);
    return { t: t, x: p.x, y: p.y, d: Math.hypot(p.x - x, p.y - y) };
}

// nearest point of a path: { sub, seg, t, x, y, d }
export function nearestOnSubs(subs, x, y, limit) {
    let best = null;
    subs.forEach(function (s, si) {
        for (let i = 0, n = segCount(s); i < n; i++) {
            const g = segAt(s, i);
            if (limit !== undefined || best) {
                const d = best ? Math.min(best.d, limit === undefined ? Infinity : limit) : limit;
                const x0 = Math.min(g[0], g[2], g[4], g[6]), x1 = Math.max(g[0], g[2], g[4], g[6]);
                const y0 = Math.min(g[1], g[3], g[5], g[7]), y1 = Math.max(g[1], g[3], g[5], g[7]);
                if (x < x0 - d || x > x1 + d || y < y0 - d || y > y1 + d) { continue; }
            }
            const r = nearestOnSeg(g, x, y);
            if ((limit === undefined || r.d <= limit) && (!best || r.d < best.d)) {
                best = { sub: si, seg: i, t: r.t, x: r.x, y: r.y, d: r.d };
            }
        }
        if (s.pts.length === 1) {
            const d = Math.hypot(s.pts[0].x - x, s.pts[0].y - y);
            if ((limit === undefined || d <= limit) && (!best || d < best.d)) {
                best = { sub: si, seg: 0, t: 0, x: s.pts[0].x, y: s.pts[0].y, d: d };
            }
        }
    });
    return best;
}

// crossings of a ray to the right, counted by direction
export function segWinding(s, x, y) {
    const lo = Math.min(s[1], s[3], s[5], s[7]), hi = Math.max(s[1], s[3], s[5], s[7]);
    if (hi === lo || y < lo || y > hi) { return 0; }
    const xmax = Math.max(s[0], s[2], s[4], s[6]);
    if (x >= xmax) { return 0; }
    const xmin = Math.min(s[0], s[2], s[4], s[6]);
    const ts = extrema(s, 1).sort(function (a, b) { return a - b; });
    let w = 0, t0 = 0, y0 = s[1];
    for (let i = 0; i <= ts.length; i++) {
        const t1 = i < ts.length ? ts[i] : 1;
        const y1 = i < ts.length ? segPoint(s, t1).y : s[7];
        const up = y0 <= y && y < y1, down = y1 <= y && y < y0;
        if (up || down) {
            let cx;
            if (x < xmin) { cx = xmin; }
            else {
                let a = t0, b = t1;
                for (let k = 0; k < 50 && b - a > 1e-15; k++) {
                    const m = (a + b) / 2, ym = segPoint(s, m).y;
                    if ((ym <= y) === up) { a = m; } else { b = m; }
                }
                cx = segPoint(s, (a + b) / 2).x;
            }
            if (cx > x) { w += up ? 1 : -1; }
        }
        t0 = t1;
        y0 = y1;
    }
    return w;
}

export function windingOf(subs, x, y) {
    let w = 0;
    subs.forEach(function (s) {
        if (s.pts.length < 2) { return; }
        segsOf(s, true).forEach(function (g) { w += segWinding(g, x, y); });
    });
    return w;
}

export function insideSubs(subs, rule, x, y) {
    const w = windingOf(subs, x, y);
    return rule === "evenodd" ? (w & 1) !== 0 : w !== 0;
}

// signed area (positive when the subpath runs clockwise on screen)
export function subArea(s) {
    let a = 0;
    segsOf(s, true).forEach(function (g) {
        a += 3 * ((g[7] - g[1]) * (g[2] + g[4]) - (g[6] - g[0]) * (g[3] + g[5]) +
            g[3] * (g[0] - g[4]) - g[2] * (g[1] - g[5]) +
            g[7] * (g[4] + g[0] / 3) - g[6] * (g[5] + g[1] / 3)) / 20;
    });
    return a;
}

// flatten to a polyline within a tolerance (first point not included)
export function flattenSeg(s, tol, out) {
    if (isLine(s)) { out.push({ x: s[6], y: s[7] }); return out; }
    const dd = Math.max(
        Math.hypot(s[0] - 2 * s[2] + s[4], s[1] - 2 * s[3] + s[5]),
        Math.hypot(s[2] - 2 * s[4] + s[6], s[3] - 2 * s[5] + s[7]));
    const n = Math.max(1, Math.min(400, Math.ceil(Math.sqrt(0.75 * dd / tol))));
    for (let i = 1; i <= n; i++) { out.push(segPoint(s, i / n)); }
    return out;
}

export function flattenSub(s, tol) {
    if (!s.pts.length) { return []; }
    const out = [{ x: s.pts[0].x, y: s.pts[0].y }];
    segsOf(s).forEach(function (g) { flattenSeg(g, tol, out); });
    return out;
}

/* ---------- building subpaths from segments ---------- */

export function subFromSegs(segs, closed) {
    const pts = [];
    segs.forEach(function (g, i) {
        if (i === 0) { pts.push(pt(g[0], g[1], g[0], g[1], g[2], g[3])); }
        else { const l = pts[pts.length - 1]; l.ox = g[2]; l.oy = g[3]; }
        pts.push(pt(g[6], g[7], g[4], g[5], g[6], g[7]));
    });
    if (closed && pts.length > 1) {
        const last = pts.pop();
        pts[0].ix = last.ix + (pts[0].x - last.x);
        pts[0].iy = last.iy + (pts[0].y - last.y);
    }
    const sub = { closed: !!closed, pts: pts };
    markSmooth(sub);
    return sub;
}

// flags anchors whose handles are in line as smooth
export function markSmooth(sub) {
    sub.pts.forEach(function (p) {
        delete p.s;
        const ax = p.ix - p.x, ay = p.iy - p.y, bx = p.ox - p.x, by = p.oy - p.y;
        const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
        if (la > 1e-6 && lb > 1e-6 && (ax * bx + ay * by) / (la * lb) < -0.99995) { p.s = 1; }
    });
    return sub;
}

export function polySub(points, closed) {
    return { closed: !!closed, pts: points.map(function (p) { return pt(p.x, p.y); }) };
}

// insert an anchor on segment i at t, keeping the shape
export function insertAnchor(sub, i, t) {
    const n = sub.pts.length, a = sub.pts[i], b = sub.pts[(i + 1) % n];
    const g = segAt(sub, i), straight = !hasOut(a) && !hasIn(b);
    const parts = splitSeg(g, t);
    let q;
    if (straight) {
        const p = segPoint(g, t);
        q = pt(p.x, p.y);
    } else {
        a.ox = parts[0][2]; a.oy = parts[0][3];
        b.ix = parts[1][4]; b.iy = parts[1][5];
        q = pt(parts[0][6], parts[0][7], parts[0][4], parts[0][5], parts[1][2], parts[1][3], 1);
    }
    sub.pts.splice(i + 1, 0, q);
    return i + 1;
}

// remove an anchor and refit the neighbours to the old outline
export function removeAnchor(sub, i) {
    const n = sub.pts.length;
    if (n <= 2) { sub.pts.splice(i, 1); return; }
    const inner = sub.closed || (i > 0 && i < n - 1);
    if (inner) {
        const a = sub.pts[(i - 1 + n) % n], p = sub.pts[i], b = sub.pts[(i + 1) % n];
        if (hasOut(a) || hasIn(p) || hasOut(p) || hasIn(b)) {
            const g1 = segAt(sub, (i - 1 + n) % n), g2 = segAt(sub, i);
            const poly = [{ x: a.x, y: a.y }];
            for (let k = 1; k <= 10; k++) { poly.push(segPoint(g1, k / 10)); }
            for (let k = 1; k <= 10; k++) { poly.push(segPoint(g2, k / 10)); }
            const t1 = segTangent(g1, 0), t2 = segTangent(g2, 1);
            const f = fitOne(poly, t1, { x: -t2.x, y: -t2.y });
            a.ox = f[2]; a.oy = f[3];
            b.ix = f[4]; b.iy = f[5];
        }
    }
    sub.pts.splice(i, 1);
    if (sub.pts.length < 3 && sub.closed && !hasOut(sub.pts[0]) && !hasIn(sub.pts[0])) { sub.closed = false; }
}

/* ---------- curve fitting (Schneider's algorithm) ---------- */

function chordParams(p) {
    const u = [0];
    for (let i = 1; i < p.length; i++) { u.push(u[i - 1] + Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y)); }
    const l = u[u.length - 1] || 1;
    return u.map(function (v) { return v / l; });
}

function genBezier(p, u, t1, t2) {
    const f = p[0], l = p[p.length - 1];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = 0; i < p.length; i++) {
        const t = u[i], v = 1 - t, b0 = v * v * v, b1 = 3 * t * v * v, b2 = 3 * t * t * v, b3 = t * t * t;
        const ax = t1.x * b1, ay = t1.y * b1, bx = t2.x * b2, by = t2.y * b2;
        c00 += ax * ax + ay * ay;
        c01 += ax * bx + ay * by;
        c11 += bx * bx + by * by;
        const tx = p[i].x - (f.x * (b0 + b1) + l.x * (b2 + b3)), ty = p[i].y - (f.y * (b0 + b1) + l.y * (b2 + b3));
        x0 += ax * tx + ay * ty;
        x1 += bx * tx + by * ty;
    }
    const d = c00 * c11 - c01 * c01, chord = Math.hypot(l.x - f.x, l.y - f.y);
    let a = 0, b = 0;
    if (Math.abs(d) > 1e-12 * (c00 * c11 + 1e-300)) {
        a = (x0 * c11 - x1 * c01) / d;
        b = (c00 * x1 - c01 * x0) / d;
    }
    const min = 1e-6 * chord;
    if (!(a > min) || !(b > min) || a > chord * 12 || b > chord * 12) { a = b = chord / 3; }
    return [f.x, f.y, f.x + t1.x * a, f.y + t1.y * a, l.x + t2.x * b, l.y + t2.y * b, l.x, l.y];
}

function reparam(s, p, u) {
    return u.map(function (t, i) {
        const q = segPoint(s, t), d = segDeriv(s, t), v = 1 - t;
        const ex = 6 * v * (s[4] - 2 * s[2] + s[0]) + 6 * t * (s[6] - 2 * s[4] + s[2]);
        const ey = 6 * v * (s[5] - 2 * s[3] + s[1]) + 6 * t * (s[7] - 2 * s[5] + s[3]);
        const n = (q.x - p[i].x) * d.x + (q.y - p[i].y) * d.y;
        const m = d.x * d.x + d.y * d.y + (q.x - p[i].x) * ex + (q.y - p[i].y) * ey;
        if (Math.abs(m) < 1e-12) { return t; }
        return Math.max(0, Math.min(1, t - n / m));
    });
}

function maxError(p, s, u) {
    let e = 0, at = p.length >> 1;
    for (let i = 1; i < p.length - 1; i++) {
        const q = segPoint(s, u[i]), d = (q.x - p[i].x) * (q.x - p[i].x) + (q.y - p[i].y) * (q.y - p[i].y);
        if (d > e) { e = d; at = i; }
    }
    return { e: Math.sqrt(e), at: at };
}

// one cubic through points with given end tangents
export function fitOne(points, t1, t2) {
    let u = chordParams(points), s = genBezier(points, u, t1, t2);
    for (let i = 0; i < 40; i++) { u = reparam(s, points, u); s = genBezier(points, u, t1, t2); }
    return s;
}

function dirOf(p, i, j) {
    const x = p[j].x - p[i].x, y = p[j].y - p[i].y, l = Math.hypot(x, y) || 1;
    return { x: x / l, y: y / l };
}

function fitRange(p, t1, t2, err, out, depth) {
    if (p.length === 2) {
        const d = Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y) / 3;
        out.push([p[0].x, p[0].y, p[0].x + t1.x * d, p[0].y + t1.y * d, p[1].x + t2.x * d, p[1].y + t2.y * d, p[1].x, p[1].y]);
        return;
    }
    let u = chordParams(p), s = genBezier(p, u, t1, t2), m = maxError(p, s, u);
    if (m.e <= err) { out.push(s); return; }
    if (m.e <= err * 5) {
        for (let i = 0; i < 5; i++) {
            u = reparam(s, p, u);
            s = genBezier(p, u, t1, t2);
            m = maxError(p, s, u);
            if (m.e <= err) { out.push(s); return; }
        }
    }
    if (depth > 40) { out.push(s); return; }
    const k = Math.max(1, Math.min(p.length - 2, m.at));
    let c = { x: p[k - 1].x - p[k + 1].x, y: p[k - 1].y - p[k + 1].y };
    const l = Math.hypot(c.x, c.y);
    c = l > 1e-12 ? { x: c.x / l, y: c.y / l } : { x: -dirOf(p, k - 1, k).y, y: dirOf(p, k - 1, k).x };
    fitRange(p.slice(0, k + 1), t1, c, err, out, depth + 1);
    fitRange(p.slice(k), { x: -c.x, y: -c.y }, t2, err, out, depth + 1);
}

// smooth cubics through a polyline (no corners inside)
export function fitCurve(points, err, t1, t2) {
    const p = points.filter(function (q, i) {
        return i === 0 || Math.hypot(q.x - points[i - 1].x, q.y - points[i - 1].y) > 1e-9;
    });
    if (p.length < 2) { return []; }
    const k = Math.min(p.length - 1, 2);
    const out = [];
    fitRange(p, t1 || dirOf(p, 0, k), t2 || dirOf(p, p.length - 1, p.length - 1 - k), err, out, 0);
    return out;
}

/*
    fitSub turns a drawn or traced polyline into a subpath: corners sharper
    than cornerDeg stay corners, everything between is fitted with curves.
    reach is how far to look along the line when judging a corner.
*/
export function fitSub(points, err, opts) {
    opts = opts || {};
    const closed = !!opts.closed, cornerDeg = opts.corner === undefined ? 55 : opts.corner;
    const p = points.filter(function (q, i) {
        return i === 0 || Math.hypot(q.x - points[i - 1].x, q.y - points[i - 1].y) > 1e-7;
    });
    if (closed && p.length > 2 && Math.hypot(p[0].x - p[p.length - 1].x, p[0].y - p[p.length - 1].y) < 1e-7) { p.pop(); }
    const n = p.length;
    if (n < 3) { return polySub(p, closed && n > 2); }
    const reach = opts.reach || err * 3;
    const cum = [0];
    for (let i = 1; i <= n; i++) {
        const a = p[i - 1], b = p[i % n];
        cum.push(cum[i - 1] + Math.hypot(b.x - a.x, b.y - a.y));
    }
    const total = closed ? cum[n] : cum[n - 1];
    function at(d) {
        if (closed) { d = ((d % total) + total) % total; } else { d = Math.max(0, Math.min(total, d)); }
        let lo = 0, hi = closed ? n : n - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) { lo = m; } else { hi = m; } }
        const a = p[lo], b = p[hi % n], l = cum[hi] - cum[lo] || 1, f = (d - cum[lo]) / l;
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
    // turning angle at every point, measured over the reach
    const turn = p.map(function (q, i) {
        if (!closed && (i === 0 || i === n - 1)) { return 0; }
        const r = closed ? Math.min(reach, total / 8) : Math.min(reach, cum[i], total - cum[i]);
        if (r <= 0) { return 0; }
        const a = at(cum[i] - r), b = at(cum[i] + r);
        const ax = q.x - a.x, ay = q.y - a.y, bx = b.x - q.x, by = b.y - q.y;
        return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by)) * 180 / Math.PI;
    });
    const corners = [];
    for (let i = 0; i < n; i++) {
        if (turn[i] < cornerDeg) { continue; }
        // the sharpest point within the reach wins
        let peak = true;
        for (let j = 0; j < n && peak; j++) {
            if (j === i || turn[j] < turn[i]) { continue; }
            let d = Math.abs(cum[i] - cum[j]);
            if (closed) { d = Math.min(d, total - d); }
            if (d < reach && (turn[j] > turn[i] || j < i)) { peak = false; }
        }
        if (peak) { corners.push(i); }
    }
    const segs = [];
    if (!closed) {
        const stops = [0].concat(corners.filter(function (i) { return i > 0 && i < n - 1; }), [n - 1]);
        for (let i = 1; i < stops.length; i++) {
            fitCurve(p.slice(stops[i - 1], stops[i] + 1), err).forEach(function (g) { segs.push(g); });
        }
        return tidyLines(subFromSegs(segs, false), err);
    }
    if (!corners.length) {
        // a smooth loop: one shared tangent where it closes
        const c = dirOf(p.concat(p), n - 1, n + 1);
        fitCurve(p.concat([p[0]]), err, c, { x: -c.x, y: -c.y }).forEach(function (g) { segs.push(g); });
    } else {
        for (let i = 0; i < corners.length; i++) {
            const a = corners[i], b = i + 1 < corners.length ? corners[i + 1] : corners[0] + n;
            const run = [];
            for (let j = a; j <= b; j++) { run.push(p[j % n]); }
            fitCurve(run, err).forEach(function (g) { segs.push(g); });
        }
    }
    return tidyLines(subFromSegs(segs, true), err);
}

// fitted segments that are straight anyway lose their handles
function tidyLines(sub, err) {
    const n = segCount(sub);
    for (let i = 0; i < n; i++) {
        const g = segAt(sub, i), a = sub.pts[i], b = sub.pts[(i + 1) % sub.pts.length];
        const dx = g[6] - g[0], dy = g[7] - g[1], l = Math.hypot(dx, dy);
        if (l < 1e-9) { continue; }
        const d1 = Math.abs((g[2] - g[0]) * dy - (g[3] - g[1]) * dx) / l;
        const d2 = Math.abs((g[4] - g[0]) * dy - (g[5] - g[1]) * dx) / l;
        if (Math.max(d1, d2) < err * 0.35 && !(a.s && b.s && l < err * 12)) {
            a.ox = a.x; a.oy = a.y;
            b.ix = b.x; b.iy = b.y;
        }
    }
    return markSmooth(sub);
}

/* ---------- SVG path data ---------- */

export function num(v, prec) {
    if (!isFinite(v)) { return "0"; }
    const s = v.toFixed(prec === undefined ? 3 : prec);
    if (s.indexOf(".") < 0) { return s === "-0" ? "0" : s; }
    const r = s.replace(/0+$/, "").replace(/\.$/, "");
    return r === "-0" ? "0" : r;
}

export function toD(subs, prec) {
    const f = function (v) { return num(v, prec); };
    let d = "";
    subs.forEach(function (s) {
        if (!s.pts.length) { return; }
        const p0 = s.pts[0];
        d += "M" + f(p0.x) + " " + f(p0.y);
        const n = segCount(s);
        for (let i = 0; i < n; i++) {
            const a = s.pts[i], b = s.pts[(i + 1) % s.pts.length];
            if (!hasOut(a) && !hasIn(b)) {
                if (s.closed && i === n - 1) { continue; }
                if (f(a.y) === f(b.y)) { d += "H" + f(b.x); }
                else if (f(a.x) === f(b.x)) { d += "V" + f(b.y); }
                else { d += "L" + f(b.x) + " " + f(b.y); }
            } else {
                d += "C" + f(a.ox) + " " + f(a.oy) + " " + f(b.ix) + " " + f(b.iy) + " " + f(b.x) + " " + f(b.y);
            }
        }
        if (s.pts.length === 1) { d += "h0"; }
        if (s.closed) { d += "Z"; }
    });
    return d;
}

// an elliptical arc as cubics, appended to segs
export function arcSegs(x0, y0, rx, ry, rot, large, sweep, x, y) {
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (rx < 1e-12 || ry < 1e-12) { return [lineSeg(x0, y0, x, y)]; }
    if (Math.abs(x0 - x) < 1e-12 && Math.abs(y0 - y) < 1e-12) { return []; }
    const ph = rot * Math.PI / 180, cp = Math.cos(ph), sp = Math.sin(ph);
    const dx = (x0 - x) / 2, dy = (y0 - y) / 2;
    const x1 = cp * dx + sp * dy, y1 = -sp * dx + cp * dy;
    const l = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry);
    if (l > 1) { rx *= Math.sqrt(l); ry *= Math.sqrt(l); }
    const n = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1, d = rx * rx * y1 * y1 + ry * ry * x1 * x1;
    const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, n / d));
    const cx1 = k * rx * y1 / ry, cy1 = -k * ry * x1 / rx;
    const cx = cp * cx1 - sp * cy1 + (x0 + x) / 2, cy = sp * cx1 + cp * cy1 + (y0 + y) / 2;
    const a0 = Math.atan2((y1 - cy1) / ry, (x1 - cx1) / rx);
    let da = Math.atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - a0;
    if (sweep && da < 0) { da += 2 * Math.PI; }
    if (!sweep && da > 0) { da -= 2 * Math.PI; }
    const cnt = Math.max(1, Math.ceil(Math.abs(da) / (Math.PI / 2) - 1e-6)), st = da / cnt, h = 4 / 3 * Math.tan(st / 4);
    const m = [cp * rx, sp * rx, -sp * ry, cp * ry, cx, cy];
    const out = [];
    for (let i = 0; i < cnt; i++) {
        const a = a0 + i * st, b = a + st;
        const p = [
            [Math.cos(a), Math.sin(a)], [Math.cos(a) - h * Math.sin(a), Math.sin(a) + h * Math.cos(a)],
            [Math.cos(b) + h * Math.sin(b), Math.sin(b) - h * Math.cos(b)], [Math.cos(b), Math.sin(b)]
        ].map(function (q) { return apply(m, q[0], q[1]); });
        out.push([p[0].x, p[0].y, p[1].x, p[1].y, p[2].x, p[2].y, p[3].x, p[3].y]);
    }
    const f = out[0], e = out[out.length - 1];
    f[0] = x0; f[1] = y0; e[6] = x; e[7] = y;
    return out;
}

const D_TOKEN = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
const D_ARGS = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

// flags of an arc may be written without separators ("a1 1 0 01.5.5")
function arcNumbers(text) {
    const out = [];
    const re = /[\s,]*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/y, flag = /[\s,]*([01])/y;
    let i = 0;
    for (;;) {
        const isFlag = out.length % 7 === 3 || out.length % 7 === 4, r = isFlag ? flag : re;
        r.lastIndex = i;
        const m = r.exec(text);
        if (!m) { return out; }
        out.push(parseFloat(m[1]));
        i = r.lastIndex;
    }
}

export function parseD(d) {
    const cmds = [];
    let cur = null, m;
    D_TOKEN.lastIndex = 0;
    d = String(d || "");
    while ((m = D_TOKEN.exec(d))) {
        if (m[1]) {
            cur = { c: m[1], a: [] };
            cmds.push(cur);
            if (m[1] === "a" || m[1] === "A") {
                const rest = /^[^MmLlHhVvCcSsQqTtAaZz]*/.exec(d.slice(D_TOKEN.lastIndex))[0];
                cur.a = arcNumbers(rest);
                D_TOKEN.lastIndex += rest.length;
            }
        } else if (cur) { cur.a.push(parseFloat(m[2])); }
    }
    const subs = [];
    let segs = null, x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, last = "";
    function flush(closed) {
        if (!segs) { return; }
        if (closed && segs.length && Math.hypot(x - sx, y - sy) > 1e-6) { segs.push(lineSeg(x, y, sx, sy)); }
        const dot = segs.length && segs.every(function (g) {
            return Math.hypot(g[2] - g[0], g[3] - g[1]) + Math.hypot(g[4] - g[0], g[5] - g[1]) + Math.hypot(g[6] - g[0], g[7] - g[1]) < 1e-9;
        });
        if (dot) { subs.push({ closed: closed, pts: [pt(segs[0][0], segs[0][1])] }); }
        else if (segs.length) { subs.push(subFromSegs(segs, closed)); }
        else if (last !== "m") { subs.push({ closed: closed, pts: [pt(sx, sy)] }); }
        segs = null;
    }
    function add(g) {
        if (!segs) { segs = []; sx = x; sy = y; }
        segs.push(g);
        x = g[6];
        y = g[7];
    }
    for (let k = 0; k < cmds.length; k++) {
        let c = cmds[k].c;
        const a = cmds[k].a, lc = c.toLowerCase(), n = D_ARGS[lc];
        if (lc === "z") {
            flush(true);
            x = sx; y = sy;
            last = "z";
            continue;
        }
        if (!a.length) { break; }
        for (let i = 0; i + n <= a.length; i += n) {
            const rel = c === c.toLowerCase(), ox = rel ? x : 0, oy = rel ? y : 0;
            let g, op = c.toLowerCase();
            switch (op) {
                case "m":
                    flush(false);
                    x = ox + a[i]; y = oy + a[i + 1];
                    sx = x; sy = y;
                    segs = [];
                    c = rel ? "l" : "L";
                    break;
                case "l": add(lineSeg(x, y, ox + a[i], oy + a[i + 1])); break;
                case "h": add(lineSeg(x, y, ox + a[i], y)); break;
                case "v": add(lineSeg(x, y, x, oy + a[i])); break;
                case "c":
                    g = [x, y, ox + a[i], oy + a[i + 1], ox + a[i + 2], oy + a[i + 3], ox + a[i + 4], oy + a[i + 5]];
                    px = g[4]; py = g[5];
                    add(g);
                    break;
                case "s":
                    g = [x, y, last === "c" || last === "s" ? 2 * x - px : x, last === "c" || last === "s" ? 2 * y - py : y,
                        ox + a[i], oy + a[i + 1], ox + a[i + 2], oy + a[i + 3]];
                    px = g[4]; py = g[5];
                    add(g);
                    break;
                case "q": case "t": {
                    let qx, qy, ex, ey;
                    if (op === "q") { qx = ox + a[i]; qy = oy + a[i + 1]; ex = ox + a[i + 2]; ey = oy + a[i + 3]; }
                    else {
                        const refl = last === "q" || last === "t";
                        qx = refl ? 2 * x - px : x; qy = refl ? 2 * y - py : y;
                        ex = ox + a[i]; ey = oy + a[i + 1];
                    }
                    px = qx; py = qy;
                    add([x, y, x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), ex + 2 / 3 * (qx - ex), ey + 2 / 3 * (qy - ey), ex, ey]);
                    break;
                }
                case "a": {
                    const ex = ox + a[i + 5], ey = oy + a[i + 6];
                    if (!segs) { segs = []; sx = x; sy = y; }
                    arcSegs(x, y, a[i], a[i + 1], a[i + 2], !!a[i + 3], !!a[i + 4], ex, ey).forEach(add);
                    x = ex; y = ey;
                    break;
                }
            }
            last = op;
        }
    }
    flush(false);
    return subs;
}
