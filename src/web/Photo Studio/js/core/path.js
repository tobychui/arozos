/*
    Photo Studio - vector paths

    subs is a list of { closed, op, pts }, a point is { x, y, ax, ay, bx, by }:
    the anchor, the handle before it and the handle after it; smooth says that
    both handles turn together. op is how a subpath joins the ones before it:
    "add", "sub", "meet" or "xor".
*/

export function pt(x, y, ax, ay, bx, by) {
    const p = { x: x, y: y, ax: ax === undefined ? x : ax, ay: ay === undefined ? y : ay, bx: bx === undefined ? x : bx, by: by === undefined ? y : by }, u = p.ax - x, v = p.ay - y, s = p.bx - x, t = p.by - y, l = Math.hypot(u, v) * Math.hypot(s, t);
    p.smooth = l > 1e-9 && u * s + v * t < 0 && Math.abs(u * t - v * s) < l * 0.02;
    return p;
}
export function sub(pts, closed, op) { return { pts: pts, closed: closed !== false, op: op || "add" }; }
const K = 0.5522847498;

export function rect(x, y, w, h) { return sub([pt(x, y), pt(x + w, y), pt(x + w, y + h), pt(x, y + h)]); }
export function ellipse(x, y, w, h) {
    const rx = w / 2, ry = h / 2, cx = x + rx, cy = y + ry, a = rx * K, b = ry * K;
    return sub([pt(cx, y, cx - a, y, cx + a, y), pt(x + w, cy, x + w, cy - b, x + w, cy + b), pt(cx, y + h, cx + a, y + h, cx - a, y + h), pt(x, cy, x, cy + b, x, cy - b)]);
}
export function roundRect(x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    if (!r) { return rect(x, y, w, h); }
    const k = r * (1 - K), X = x + w, Y = y + h;
    return sub([pt(x + r, y, x + k, y), pt(X - r, y, X - r, y, X - k, y), pt(X, y + r, X, y + k), pt(X, Y - r, X, Y - r, X, Y - k), pt(X - r, Y, X - k, Y), pt(x + r, Y, x + r, Y, x + k, Y), pt(x, Y - r, x, Y - k), pt(x, y + r, x, y + r, x, y + k)]);
}
// polygon or star: dent 0..99 is how far the sides are pulled in
export function polygon(cx, cy, r, n, turn, dent, round) {
    const p = [], m = dent ? n * 2 : n, k = 1 - (dent || 0) / 100;
    for (let i = 0; i < m; i++) { const a = turn + i * 2 * Math.PI / m, q = dent && i % 2 ? r * Math.cos(Math.PI / n) * k : r; p.push([cx + Math.cos(a) * q, cy + Math.sin(a) * q]); }
    return sub(p.map(function (q, i) {
        if (!round) { return pt(q[0], q[1]); }
        const a = p[(i + m - 1) % m], b = p[(i + 1) % m], dx = (b[0] - a[0]) / 5, dy = (b[1] - a[1]) / 5;
        return pt(q[0], q[1], q[0] - dx, q[1] - dy, q[0] + dx, q[1] + dy);
    }));
}
export function line(x0, y0, x1, y1, w, head) {
    const l = Math.hypot(x1 - x0, y1 - y0) || 1, ux = (x1 - x0) / l, uy = (y1 - y0) / l, h = w / 2, at = function (a, b) { return pt(x0 + ux * a - uy * b, y0 + uy * a + ux * b); };
    const a0 = head && head.start ? Math.min(l, w * head.len / 100) : 0, a1 = head && head.end ? Math.min(l, w * head.len / 100) : 0, hw = head ? w * head.width / 200 : 0, c = head ? (head.dent || 0) / 100 : 0, p = [];
    if (a0) { p.push(at(0, 0), at(a0, hw), at(a0 * (1 - c), h)); } else { p.push(at(0, h)); }
    if (a1) { p.push(at(l - a1 * (1 - c), h), at(l - a1, hw), at(l, 0), at(l - a1, -hw), at(l - a1 * (1 - c), -h)); } else { p.push(at(l, h), at(l, -h)); }
    if (a0) { p.push(at(a0 * (1 - c), -h), at(a0, -hw)); } else { p.push(at(0, -h)); }
    return sub(p);
}

export function mapSubs(subs, fn) {
    return subs.map(function (s) { return Object.assign({}, s, { pts: s.pts.map(function (p) { const a = fn(p.x, p.y), b = fn(p.ax, p.ay), c = fn(p.bx, p.by); return Object.assign({}, p, { x: a[0], y: a[1], ax: b[0], ay: b[1], bx: c[0], by: c[1] }); }) }); });
}
export function shiftSubs(subs, dx, dy) { return mapSubs(subs, function (x, y) { return [x + dx, y + dy]; }); }

// fn(x0, y0, x1, y1, x2, y2, x3, y3, sub, i) for every piece
export function pieces(subs, fn) { subs.forEach(function (s) { const n = s.pts.length; for (let i = 0; i < (s.closed ? n : n - 1); i++) { const a = s.pts[i], b = s.pts[(i + 1) % n]; fn(a.x, a.y, a.bx, a.by, b.ax, b.ay, b.x, b.y, s, i); } }); }
export function flatten(s, step) {
    const out = [], n = s.pts.length;
    if (!n) { return out; }
    out.push([s.pts[0].x, s.pts[0].y]);
    for (let i = 0; i < (s.closed ? n : n - 1); i++) {
        const a = s.pts[i], b = s.pts[(i + 1) % n];
        if (a.bx === a.x && a.by === a.y && b.ax === b.x && b.ay === b.y) { out.push([b.x, b.y]); continue; }
        const l = Math.hypot(a.bx - a.x, a.by - a.y) + Math.hypot(b.ax - a.bx, b.ay - a.by) + Math.hypot(b.x - b.ax, b.y - b.ay), m = Math.max(2, Math.min(200, Math.ceil(l / (step || 3))));
        for (let k = 1; k <= m; k++) { const t = k / m, u = 1 - t, c0 = u * u * u, c1 = 3 * u * u * t, c2 = 3 * u * t * t, c3 = t * t * t; out.push([c0 * a.x + c1 * a.bx + c2 * b.ax + c3 * b.x, c0 * a.y + c1 * a.by + c2 * b.ay + c3 * b.y]); }
    }
    return out;
}
export function bounds(subs) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    subs.forEach(function (s) { flatten(s, 4).forEach(function (p) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }); });
    return x1 >= x0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
// draw into a Canvas or Path2D
export function trace(subs, to) {
    subs.forEach(function (s) {
        if (!s.pts.length) { return; }
        to.moveTo(s.pts[0].x, s.pts[0].y);
        pieces([s], function (x0, y0, x1, y1, x2, y2, x3, y3) { if (x1 === x0 && y1 === y0 && x2 === x3 && y2 === y3) { to.lineTo(x3, y3); } else { to.bezierCurveTo(x1, y1, x2, y2, x3, y3); } });
        if (s.closed) { to.closePath(); }
    });
}
// nearest place on a path: { s, i, t, d, x, y }
export function nearest(subs, x, y) {
    let best = null;
    pieces(subs, function (x0, y0, x1, y1, x2, y2, x3, y3, s, i) {
        for (let k = 0; k <= 24; k++) { const t = k / 24, q = cubic(x0, y0, x1, y1, x2, y2, x3, y3, t), d = Math.hypot(q[0] - x, q[1] - y); if (!best || d < best.d) { best = { s: s, i: i, t: t, d: d, x: q[0], y: q[1], c: [x0, y0, x1, y1, x2, y2, x3, y3] }; } }
    });
    if (best) { let a = Math.max(0, best.t - 1 / 24), b = Math.min(1, best.t + 1 / 24); for (let k = 0; k < 18; k++) { const m1 = a + (b - a) / 3, m2 = b - (b - a) / 3, p = cubic.apply(null, best.c.concat(m1)), q = cubic.apply(null, best.c.concat(m2)); if (Math.hypot(p[0] - x, p[1] - y) < Math.hypot(q[0] - x, q[1] - y)) { b = m2; } else { a = m1; } } best.t = (a + b) / 2; const q = cubic.apply(null, best.c.concat(best.t)); best.x = q[0]; best.y = q[1]; best.d = Math.hypot(q[0] - x, q[1] - y); }
    return best;
}
export function cubic(x0, y0, x1, y1, x2, y2, x3, y3, t) { const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t; return [a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3]; }
// a new anchor in the middle of a piece; the shape stays the same
export function split(s, i, t) {
    const n = s.pts.length, a = s.pts[i], b = s.pts[(i + 1) % n], m = function (p, q) { return p + (q - p) * t; };
    const ax = m(a.x, a.bx), ay = m(a.y, a.by), bx = m(a.bx, b.ax), by = m(a.by, b.ay), cx = m(b.ax, b.x), cy = m(b.ay, b.y), dx = m(ax, bx), dy = m(ay, by), ex = m(bx, cx), ey = m(by, cy);
    const p = pt(m(dx, ex), m(dy, ey), dx, dy, ex, ey), l = s.pts.slice();
    l[i] = Object.assign({}, a, { bx: ax, by: ay });
    l[(i + 1) % n] = Object.assign({}, b, { ax: cx, ay: cy });
    l.splice(i + 1, 0, p);
    return Object.assign({}, s, { pts: l });
}
// a smooth path through free hand points; sharper turns than corner (degrees) stay corners
export function fit(points, tol, corner) {
    const keep = simplify(points, tol || 2), n = keep.length, closed = n > 3 && Math.hypot(keep[0][0] - keep[n - 1][0], keep[0][1] - keep[n - 1][1]) < 6, l = closed ? keep.slice(0, n - 1) : keep, m = l.length;
    return sub(l.map(function (p, i) {
        const a = l[closed ? (i + m - 1) % m : Math.max(0, i - 1)], b = l[closed ? (i + 1) % m : Math.min(m - 1, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy) || 1, bow = Math.abs(Math.atan2((p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]), (p[0] - a[0]) * (b[0] - p[0]) + (p[1] - a[1]) * (b[1] - p[1]))) * 180 / Math.PI, la = Math.hypot(p[0] - a[0], p[1] - a[1]) / 3, lb = Math.hypot(b[0] - p[0], b[1] - p[1]) / 3;
        if (corner && bow > corner) { return pt(p[0], p[1]); }
        return pt(p[0], p[1], p[0] - dx / d * la, p[1] - dy / d * la, p[0] + dx / d * lb, p[1] + dy / d * lb);
    }), closed);
}
export function simplify(p, tol) {
    if (p.length < 3) { return p.slice(); }
    const keep = new Uint8Array(p.length), todo = [[0, p.length - 1]];
    keep[0] = keep[p.length - 1] = 1;
    while (todo.length) {
        const q = todo.pop(), a = p[q[0]], b = p[q[1]], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
        let far = 0, at = -1;
        for (let i = q[0] + 1; i < q[1]; i++) { const d = l > 1e-6 ? Math.abs((p[i][0] - a[0]) * dy - (p[i][1] - a[1]) * dx) / l : Math.hypot(p[i][0] - a[0], p[i][1] - a[1]); if (d > far) { far = d; at = i; } }
        if (far > tol) { keep[at] = 1; todo.push([q[0], at], [at, q[1]]); }
    }
    return p.filter(function (v, i) { return keep[i]; });
}
