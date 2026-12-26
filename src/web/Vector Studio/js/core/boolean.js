/*
    Vector Studio - combining shapes

    All pathfinder commands, the shape builder, the eraser and the clean-up of
    stroke outlines use one method:

    1. every outline is cut into pieces that turn less than a quarter circle;
    2. pieces are split where they meet another piece (crossings, touching
       ends, and the ends of stretches they share);
    3. for each piece, the winding of every shape is measured just left and
       just right of its middle;
    4. a result is any rule "is a point with these windings inside?". The
       outline of the result is made of the pieces whose two sides differ.

    So curves stay curves, self-crossing outlines and shared edges need no
    special cases, and one arrangement answers many rules (divide).
*/

import {
    segBox, segPoint, segDeriv, segTangent, segLength, splitSeg, subSeg, revSeg, extrema, isLine, lineSeg,
    segsOf, segWinding, nearestOnSeg, subFromSegs, subArea, subsBox, emptyBox, addBox, boxOk, windingOf
} from "./geom.js";

/* ---------- meeting points of two pieces ---------- */

function lineLine(a, b) {
    const ax = a[6] - a[0], ay = a[7] - a[1], bx = b[6] - b[0], by = b[7] - b[1];
    const d = ax * by - ay * bx;
    if (Math.abs(d) < 1e-14 * (Math.hypot(ax, ay) * Math.hypot(bx, by) + 1e-300)) { return null; }
    const cx = b[0] - a[0], cy = b[1] - a[1];
    return [(cx * by - cy * bx) / d, (cx * ay - cy * ax) / d];
}

// Newton steps that pull a pair of parameters onto the crossing
function refine(a, b, ta, tb) {
    for (let i = 0; i < 12; i++) {
        const p = segPoint(a, ta), q = segPoint(b, tb), dx = q.x - p.x, dy = q.y - p.y;
        if (Math.abs(dx) + Math.abs(dy) < 1e-13) { break; }
        const u = segDeriv(a, ta), v = segDeriv(b, tb), d = u.x * v.y - u.y * v.x;
        if (Math.abs(d) < 1e-14 * (Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y) + 1e-300)) { break; }
        const sa = (dx * v.y - dy * v.x) / d, sb = (dx * u.y - dy * u.x) / d;
        ta += Math.max(-0.2, Math.min(0.2, sa));
        tb += Math.max(-0.2, Math.min(0.2, sb));
        ta = Math.max(-0.05, Math.min(1.05, ta));
        tb = Math.max(-0.05, Math.min(1.05, tb));
    }
    return [ta, tb];
}

function ctrlBox(s) {
    return {
        x0: Math.min(s[0], s[2], s[4], s[6]), x1: Math.max(s[0], s[2], s[4], s[6]),
        y0: Math.min(s[1], s[3], s[5], s[7]), y1: Math.max(s[1], s[3], s[5], s[7])
    };
}

function flatness(s) {
    return Math.max(
        Math.hypot(s[0] - 2 * s[2] + s[4], s[1] - 2 * s[3] + s[5]),
        Math.hypot(s[2] - 2 * s[4] + s[6], s[3] - 2 * s[5] + s[7]));
}

function meet(a, b, a0, a1, b0, b1, tol, out, depth, budget) {
    if (budget.n-- <= 0) { return; }
    const p = ctrlBox(a), q = ctrlBox(b);
    if (p.x0 > q.x1 + tol || q.x0 > p.x1 + tol || p.y0 > q.y1 + tol || q.y0 > p.y1 + tol) { return; }
    const fa = flatness(a), fb = flatness(b);
    const la = Math.hypot(a[6] - a[0], a[7] - a[1]), lb = Math.hypot(b[6] - b[0], b[7] - b[1]);
    const da = fa < 0.02 * la || fa < tol, db = fb < 0.02 * lb || fb < tol;
    if ((da && db) || depth > 22) {
        const r = lineLine(a, b);
        if (!r) { return; }
        if (r[0] < -0.15 || r[0] > 1.15 || r[1] < -0.15 || r[1] > 1.15) { return; }
        out.push([a0 + (a1 - a0) * r[0], b0 + (b1 - b0) * r[1]]);
        return;
    }
    if (!da && (fa * lb >= fb * la || db)) {
        const h = splitSeg(a, 0.5), m = (a0 + a1) / 2;
        meet(h[0], b, a0, m, b0, b1, tol, out, depth + 1, budget);
        meet(h[1], b, m, a1, b0, b1, tol, out, depth + 1, budget);
    } else {
        const h = splitSeg(b, 0.5), m = (b0 + b1) / 2;
        meet(a, h[0], a0, a1, b0, m, tol, out, depth + 1, budget);
        meet(a, h[1], a0, a1, m, b1, tol, out, depth + 1, budget);
    }
}

// pairs of parameters where two segments meet; tol is the merge distance
export function crossings(a, b, tol) {
    const hits = [];
    function add(ta, tb) {
        const p = segPoint(a, ta);
        for (let i = 0; i < hits.length; i++) {
            const q = segPoint(a, hits[i][0]);
            if (Math.hypot(p.x - q.x, p.y - q.y) < tol) { return; }
        }
        hits.push([ta, tb]);
    }
    // ends lying on the other segment (this finds shared stretches too)
    let ends = 0;
    [0, 1].forEach(function (e) {
        const n = nearestOnSeg(b, a[e * 6], a[e * 6 + 1]);
        if (n.d < tol) { add(e, n.t); ends++; }
    });
    [0, 1].forEach(function (e) {
        const n = nearestOnSeg(a, b[e * 6], b[e * 6 + 1]);
        if (n.d < tol) { add(n.t, e); ends++; }
    });
    if (ends >= 2 && hits.length >= 2) {
        // the stretch between two shared points: the same curve?
        const ts = hits.map(function (h) { return h[0]; });
        const lo = Math.min.apply(null, ts), hi = Math.max.apply(null, ts);
        let same = true;
        for (let k = 1; k < 6 && same; k++) {
            const p = segPoint(a, lo + (hi - lo) * k / 6);
            if (nearestOnSeg(b, p.x, p.y).d > tol) { same = false; }
        }
        if (same) { return hits; }
    }
    if (isLine(a) && isLine(b)) {
        const r = lineLine(a, b);
        if (r && r[0] >= 0 && r[0] <= 1 && r[1] >= 0 && r[1] <= 1) {
            // lineLine speaks of fractions of the chord
            const x = a[0] + (a[6] - a[0]) * r[0], y = a[1] + (a[7] - a[1]) * r[0];
            add(nearestOnSeg(a, x, y).t, nearestOnSeg(b, x, y).t);
        }
        return hits;
    }
    const raw = [];
    meet(a, b, 0, 1, 0, 1, tol * 0.1, raw, 0, { n: 4000 });
    raw.forEach(function (r) {
        const h = refine(a, b, r[0], r[1]);
        const ta = Math.max(0, Math.min(1, h[0])), tb = Math.max(0, Math.min(1, h[1]));
        const p = segPoint(a, ta), q = segPoint(b, tb);
        if (Math.hypot(p.x - q.x, p.y - q.y) < tol) { add(ta, tb); }
    });
    return hits;
}

/* ---------- the arrangement ---------- */

// buckets boxes on a grid so that only neighbours are compared
function neighbourPairs(items, box, visit) {
    const n = items.length;
    if (n < 40) {
        for (let i = 0; i < n; i++) { for (let j = i + 1; j < n; j++) { visit(i, j); } }
        return;
    }
    const cells = Math.max(4, Math.min(256, Math.ceil(Math.sqrt(n))));
    const w = (box.x1 - box.x0) / cells || 1, h = (box.y1 - box.y0) / cells || 1;
    const grid = new Map(), seen = new Set();
    items.forEach(function (it, i) {
        const b = it.box;
        for (let cx = Math.floor((b.x0 - box.x0) / w - 1e-6); cx <= Math.floor((b.x1 - box.x0) / w + 1e-6); cx++) {
            for (let cy = Math.floor((b.y0 - box.y0) / h - 1e-6); cy <= Math.floor((b.y1 - box.y0) / h + 1e-6); cy++) {
                const k = cx * 4096 + cy, list = grid.get(k);
                if (!list) { grid.set(k, [i]); continue; }
                for (let q = 0; q < list.length; q++) {
                    const key = list[q] * n + i;
                    if (!seen.has(key)) { seen.add(key); visit(list[q], i); }
                }
                list.push(i);
            }
        }
    });
}

/*
    arrange(shapes): shapes is a list of { subs, rule }. Open subpaths count
    as closed by a straight line. Returns the pieces with the windings of
    every shape on both sides.
*/
export function arrange(shapes) {
    const all = emptyBox();
    shapes.forEach(function (s) { addBox(all, subsBox(s.subs)); });
    if (!boxOk(all)) { return { shapes: shapes, pieces: [], tol: 1e-6, size: 1 }; }
    const size = Math.max(all.x1 - all.x0, all.y1 - all.y0, 1e-3);
    const tol = size * 2e-7;

    // 1. quarter-turn pieces
    const items = [];
    const sources = [];
    shapes.forEach(function (sh, owner) {
        sh.subs.forEach(function (sub) {
            if (sub.pts.length < 2) { return; }
            segsOf(sub, true).forEach(function (g) {
                const line = isLine(g);
                if (line && Math.hypot(g[6] - g[0], g[7] - g[1]) < tol) { return; }
                const src = sources.length;
                sources.push(g);
                const ts = line ? [] : extrema(g, 0).concat(extrema(g, 1)).sort(function (a, b) { return a - b; });
                const cuts = [0].concat(ts, [1]);
                for (let i = 1; i < cuts.length; i++) {
                    if (cuts[i] - cuts[i - 1] < 1e-7) { cuts[i] = cuts[i - 1]; continue; }
                    const s = line ? g : subSeg(g, cuts[i - 1], cuts[i]);
                    if (Math.hypot(s[6] - s[0], s[7] - s[1]) < tol && segLength(s) < tol) { continue; }
                    items.push({ s: s, src: src, owner: owner, t0: cuts[i - 1], t1: cuts[i], box: segBox(s), cuts: [] });
                }
            });
        });
    });

    // 2. split where pieces meet
    neighbourPairs(items, all, function (i, j) {
        const a = items[i], b = items[j], p = a.box, q = b.box;
        if (p.x0 > q.x1 + tol || q.x0 > p.x1 + tol || p.y0 > q.y1 + tol || q.y0 > p.y1 + tol) { return; }
        crossings(a.s, b.s, tol * 4).forEach(function (h) {
            a.cuts.push(h[0]);
            b.cuts.push(h[1]);
        });
    });

    // shared vertices: ends closer than the tolerance become one point
    const verts = [], cell = tol * 16, hash = new Map();
    function vertex(x, y) {
        const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
        for (let i = -1; i <= 1; i++) {
            for (let j = -1; j <= 1; j++) {
                const l = hash.get((cx + i) + "," + (cy + j));
                if (!l) { continue; }
                for (let k = 0; k < l.length; k++) {
                    const v = verts[l[k]];
                    if (Math.hypot(v.x - x, v.y - y) < tol * 8) { return l[k]; }
                }
            }
        }
        const key = cx + "," + cy, id = verts.length;
        verts.push({ x: x, y: y });
        if (hash.has(key)) { hash.get(key).push(id); } else { hash.set(key, [id]); }
        return id;
    }
    const pieces = [], twins = new Map();
    items.forEach(function (it) {
        const cuts = [0].concat(it.cuts.sort(function (a, b) { return a - b; }), [1]);
        let prev = 0, pv = vertex(it.s[0], it.s[1]);
        for (let i = 1; i < cuts.length; i++) {
            const t = cuts[i], p = segPoint(it.s, t), v = vertex(p.x, p.y);
            if (t - prev < 1e-12) { continue; }
            const s = prev === 0 && t === 1 ? it.s.slice() : subSeg(it.s, prev, t);
            if (v === pv && segLength(s) < tol * 40) {
                if (t === 1) { break; }
                continue;
            }
            // pin the ends to the shared points
            const a = verts[pv], b = verts[v];
            s[2] += a.x - s[0]; s[3] += a.y - s[1];
            s[4] += b.x - s[6]; s[5] += b.y - s[7];
            s[0] = a.x; s[1] = a.y; s[6] = b.x; s[7] = b.y;
            const m = segPoint(s, 0.5);
            const range = it.t1 - it.t0;
            const piece = { s: s, a: pv, b: v, src: it.src, t0: it.t0 + prev * range, t1: it.t0 + t * range, m: m };
            // a second piece over the same stretch adds nothing
            const key = Math.min(pv, v) + ":" + Math.max(pv, v);
            const list = twins.get(key) || [];
            let twin = false;
            for (let k = 0; k < list.length; k++) {
                if (nearestOnSeg(list[k].s, m.x, m.y).d < tol * 12) { twin = true; break; }
            }
            if (!twin) {
                list.push(piece);
                twins.set(key, list);
                pieces.push(piece);
            }
            prev = t;
            pv = v;
        }
    });

    // 3. windings on both sides of every piece
    const owned = shapes.map(function () { return []; });
    items.forEach(function (it) { owned[it.owner].push(it); });
    const h0 = tol * 30;
    pieces.forEach(function (p) {
        const d = segTangent(p.s, 0.5), h = Math.min(h0, Math.max(tol * 14, segLength(p.s) * 0.02));
        p.l = [];
        p.r = [];
        const lx = p.m.x + d.y * h, ly = p.m.y - d.x * h, rx = p.m.x - d.y * h, ry = p.m.y + d.x * h;
        owned.forEach(function (list) {
            let wl = 0, wr = 0;
            for (let i = 0; i < list.length; i++) {
                const b = list[i].box;
                if (ly >= b.y0 && ly <= b.y1 && lx < b.x1) { wl += segWinding(list[i].s, lx, ly); }
                if (ry >= b.y0 && ry <= b.y1 && rx < b.x1) { wr += segWinding(list[i].s, rx, ry); }
            }
            p.l.push(wl);
            p.r.push(wr);
        });
    });
    return { shapes: shapes, pieces: pieces, sources: sources, tol: tol, size: size };
}

function flagsOf(arr, w) {
    return w.map(function (v, i) { return arr.shapes[i].rule === "evenodd" ? (v & 1) !== 0 : v !== 0; });
}

/* ---------- reading a result out of the arrangement ---------- */

// inside(flags, windings) -> bool; returns closed subpaths, holes reversed
export function extract(arr, inside) {
    const edges = [];
    arr.pieces.forEach(function (p) {
        const l = !!inside(flagsOf(arr, p.l), p.l), r = !!inside(flagsOf(arr, p.r), p.r);
        if (l === r) { return; }
        // run so that the inside is on the right hand (clockwise on screen)
        if (r) { edges.push({ s: p.s, a: p.a, b: p.b, src: p.src, t0: p.t0, t1: p.t1 }); }
        else { edges.push({ s: revSeg(p.s), a: p.b, b: p.a, src: p.src, t0: p.t1, t1: p.t0 }); }
    });
    const from = new Map();
    edges.forEach(function (e, i) {
        if (!from.has(e.a)) { from.set(e.a, []); }
        from.get(e.a).push(i);
    });
    const used = new Uint8Array(edges.length), loops = [];
    function heading(s, atEnd) {
        const l = segLength(s), reach = Math.min(0.5, Math.max(1e-3, arr.size * 1e-4 / (l || 1)));
        if (atEnd) {
            const p = segPoint(s, 1 - reach);
            return Math.atan2(s[7] - p.y, s[6] - p.x);
        }
        const p = segPoint(s, reach);
        return Math.atan2(p.y - s[1], p.x - s[0]);
    }
    for (let i = 0; i < edges.length; i++) {
        if (used[i]) { continue; }
        const loop = [];
        let at = i;
        for (;;) {
            used[at] = 1;
            loop.push(edges[at]);
            const e = edges[at];
            if (e.b === loop[0].a && loop.length > 0) {
                const others = (from.get(e.b) || []).filter(function (k) { return !used[k]; });
                if (!others.length) { break; }
            }
            const list = (from.get(e.b) || []).filter(function (k) { return !used[k]; });
            const home = e.b === loop[0].a;
            if (!list.length) { break; }
            const h = heading(e.s, true);
            let best = -1, bestTurn = -Infinity;
            // the sharpest turn towards the inside keeps loops apart at touching points
            const options = home ? list.concat([-1]) : list;
            options.forEach(function (k) {
                const g = k < 0 ? loop[0] : edges[k];
                let turn = heading(g.s, false) - h;
                while (turn <= -Math.PI) { turn += 2 * Math.PI; }
                while (turn > Math.PI) { turn -= 2 * Math.PI; }
                if (turn > Math.PI - 1e-6) { turn = -Math.PI; }
                if (turn > bestTurn) { bestTurn = turn; best = k; }
            });
            if (best < 0) { break; }
            at = best;
        }
        if (loop[loop.length - 1].b !== loop[0].a && loop.length < 2) { continue; }
        loops.push(loop);
    }
    const out = [];
    loops.forEach(function (loop) {
        const segs = joinPieces(arr, loop);
        if (!segs.length) { return; }
        const sub = subFromSegs(segs, true);
        if (Math.abs(subArea(sub)) < arr.size * arr.tol * 50) { return; }
        out.push(sub);
    });
    return out;
}

// pieces of one source segment, and straight runs, become one segment again
function joinPieces(arr, loop) {
    const n = loop.length;
    function follows(a, b) {
        return a.src === b.src && Math.abs(a.t1 - b.t0) < 1e-9 && (a.t1 > a.t0) === (b.t1 > b.t0);
    }
    function inLine(a, b) {
        if (!isLine(a) || !isLine(b)) { return false; }
        const ax = a[6] - a[0], ay = a[7] - a[1], bx = b[6] - b[0], by = b[7] - b[1];
        const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
        return Math.abs(ax * by - ay * bx) < 1e-6 * la * lb && ax * bx + ay * by > 0;
    }
    // start where a new source begins, so that nothing is merged across it
    let start = 0;
    for (let i = 0; i < n; i++) {
        const p = loop[(i + n - 1) % n];
        if (!follows(p, loop[i]) && !inLine(p.s, loop[i].s)) { start = i; break; }
    }
    const runs = [];
    for (let i = 0; i < n; i++) {
        const e = loop[(start + i) % n], l = runs[runs.length - 1];
        if (l && follows(l, e)) { l.t1 = e.t1; l.end = e.s; l.many = true; continue; }
        runs.push({ src: e.src, t0: e.t0, t1: e.t1, first: e.s, end: e.s, many: false });
    }
    const segs = runs.map(function (r) {
        if (!r.many) { return r.first.slice(); }
        const s = subSeg(arr.sources[r.src], r.t0, r.t1).slice();
        // keep the pinned ends
        s[2] += r.first[0] - s[0]; s[3] += r.first[1] - s[1];
        s[4] += r.end[6] - s[6]; s[5] += r.end[7] - s[7];
        s[0] = r.first[0]; s[1] = r.first[1]; s[6] = r.end[6]; s[7] = r.end[7];
        return s;
    });
    const out = [];
    segs.forEach(function (s) {
        const l = out[out.length - 1];
        if (l && inLine(l, s)) { out[out.length - 1] = lineSeg(l[0], l[1], s[6], s[7]); return; }
        out.push(isLine(s) ? lineSeg(s[0], s[1], s[6], s[7]) : s);
    });
    return out;
}

/* ---------- the usual questions ---------- */

export function unite(shapes) {
    return extract(arrange(shapes), function (f) { return f.some(Boolean); });
}

export function intersect(shapes) {
    return extract(arrange(shapes), function (f) { return f.every(Boolean); });
}

// the first shape without the others
export function subtract(shapes) {
    return extract(arrange(shapes), function (f) { return f[0] && !f.slice(1).some(Boolean); });
}

export function exclude(shapes) {
    return extract(arrange(shapes), function (f) {
        let n = 0;
        f.forEach(function (v) { if (v) { n++; } });
        return (n & 1) === 1;
    });
}

// a single shape without self-crossings
export function simplifyRegion(subs, rule) {
    return extract(arrange([{ subs: subs, rule: rule || "nonzero" }]), function (f) { return f[0]; });
}

// every distinct overlap of the shapes: [{ flags, subs }]
export function faces(shapes) {
    const arr = arrange(shapes), kinds = new Map();
    arr.pieces.forEach(function (p) {
        [p.l, p.r].forEach(function (w) {
            const f = flagsOf(arr, w);
            if (f.some(Boolean)) { kinds.set(f.map(Number).join(""), f); }
        });
    });
    const out = [];
    kinds.forEach(function (flags, key) {
        const subs = extract(arr, function (f) { return f.map(Number).join("") === key; });
        islands(subs).forEach(function (part) { out.push({ flags: flags, subs: part }); });
    });
    return out;
}

// split a region into its connected parts, each with its own holes
export function islands(subs) {
    const outer = [], holes = [];
    subs.forEach(function (s) { (subArea(s) >= 0 ? outer : holes).push(s); });
    const parts = outer.map(function (s) { return { subs: [s], area: Math.abs(subArea(s)) }; });
    holes.forEach(function (h) {
        const segs = segsOf(h);
        const seg = segs[0], m = segPoint(seg, 0.5), d = segTangent(seg, 0.5);
        const e = Math.max(1e-6, segLength(seg) * 1e-3);
        // the inside lies on the right hand of a hole's outline
        const x = m.x - d.y * e, y = m.y + d.x * e;
        let best = null;
        parts.forEach(function (p) {
            if (windingOf([p.subs[0]], x, y) !== 0 && (!best || p.area < best.area)) { best = p; }
        });
        if (best) { best.subs.push(h); }
    });
    return parts.map(function (p) { return p.subs; });
}
