/*
    Vector Studio - commands on objects

    Everything here works on the document alone, without the screen: it takes
    objects, changes the tree and returns the objects that should be selected
    afterwards. Lists of objects are ordered from back to front.
*/

import {
    subsBox, boxOk, segsOf, segCount, segAt, segPoint, subSeg, subFromSegs, cloneSubs, reverseSub, insideSubs, flattenSub, fitSub, polySub, subLength, segLength, insertAnchor, pointAtLength,
    markSmooth, pt, growBox, translate
} from "./geom.js";
import { unite, intersect, subtract, exclude, faces, islands, crossings, simplifyRegion } from "./boolean.js";
import { offsetPath, strokeOutline } from "./offset.js";
import { shapeEffects, lookEffects, applyShapeEffects } from "./fx.js";
import { displayList } from "./render.js";
import { make, insert, detach, touch, leaves, bounds, transform, walk, hasStroke, usable } from "./model.js";
import { clonePaint, mix, isGradient, solid, stopAt, rgbOf, hex, rgbToHsb, hsbToRgb } from "./color.js";
import { textOf } from "./text.js";

const LOOKS = ["rule", "fill", "stroke", "sw", "cap", "join", "miter", "dash", "dashOff", "sal", "arrS", "arrE", "arrK", "prof", "nib", "opacity", "blend"];

// a new path that looks like another object
export function pathLike(doc, subs, like, extra) {
    const o = { subs: subs, fill: null, stroke: null, sw: 1 };
    LOOKS.forEach(function (k) {
        if (like[k] === undefined) { return; }
        o[k] = k === "fill" || k === "stroke" ? clonePaint(like[k]) : like[k] && typeof like[k] === "object" ? JSON.parse(JSON.stringify(like[k])) : like[k];
    });
    if (like.fx && lookEffects(like).length) { o.fx = JSON.parse(JSON.stringify(like.fx.filter(function (e) { return lookEffects({ fx: [e] }).length; }))); }
    return make(doc, "path", Object.assign(o, extra));
}

// take objects out and put others where the topmost (or lowest) one was
export function replace(nodes, list, low) {
    const ref = low ? nodes[0] : nodes[nodes.length - 1], parent = ref._p;
    let at = parent.children.indexOf(ref);
    nodes.forEach(function (n) { if (n._p === parent && parent.children.indexOf(n) < at) { at--; } });
    nodes.forEach(function (n) { const p = n._p; detach(n); prune(p, parent); });
    list.forEach(function (n, i) { insert(parent, n, at + i); });
    return list;
}
// groups that became empty disappear
function prune(p, keep) { while (p && p.type === "group" && !p.children.length && p !== keep && p._p) { const q = p._p; detach(p); p = q; } }

/* ---------- areas ---------- */

// the area an object covers, or null for type and pictures
export function areaOf(n) {
    if (n.type === "path") { const sh = shapeEffects(n); return { subs: sh.length ? applyShapeEffects(n.subs, sh) : n.subs, rule: n.rule || "nonzero" }; }
    if (!n.children) { return null; }
    const kids = n.clip ? n.children.slice(-1) : n.children.filter(function (c) { return !c.hidden; });
    const list = kids.map(areaOf);
    if (!list.length || list.indexOf(null) >= 0) { return null; }
    return list.length === 1 ? list[0] : { subs: unite(list), rule: "nonzero" };
}
function lookOf(n) { while (n.children && n.children.length) { n = n.children[n.children.length - 1]; } return n; }

/* ---------- pathfinder ---------- */

/*
    kinds: unite, front (minus front), inter, excl, divide, trim, merge,
    crop, outline, back (minus back). null when something is no shape.
*/
export function pathfinder(doc, nodes, kind) {
    if (kind === "divide" || kind === "trim" || kind === "merge" || kind === "crop" || kind === "outline") {
        // these keep every shape's own colour
        const parts = leaves(nodes).filter(function (n) { return !n.hidden; });
        return pieces(doc, nodes, parts, kind);
    }
    const areas = nodes.map(areaOf);
    if (nodes.length < (kind === "unite" ? 1 : 2) || areas.indexOf(null) >= 0) { return null; }
    const top = lookOf(nodes[nodes.length - 1]), low = lookOf(nodes[0]);
    let subs, like = top, below = false;
    switch (kind) {
        case "unite": subs = unite(areas); break;
        case "inter": subs = intersect(areas); break;
        case "excl": subs = exclude(areas); break;
        case "front": subs = subtract(areas); like = low; below = true; break;
        case "back": subs = subtract([areas[areas.length - 1]].concat(areas.slice(0, -1))); break;
        default: return null;
    }
    if (!subs.length) { return []; }
    return replace(nodes, [pathLike(doc, subs, like, { rule: "nonzero", fx: undefined })], below);
}

function pieces(doc, nodes, parts, kind) {
    const areas = parts.map(areaOf);
    if (areas.indexOf(null) >= 0 || parts.length < 2) { return null; }
    const out = [], plain = { stroke: null, sw: 1, rule: "nonzero" };
    if (kind === "divide") {
        faces(areas).forEach(function (f) {
            // the topmost painted shape gives its colour
            let k = f.flags.length - 1;
            while (k >= 0 && !(f.flags[k] && parts[k].fill)) { k--; }
            if (k < 0) { k = f.flags.lastIndexOf(true); }
            out.push({ k: k, n: pathLike(doc, f.subs, parts[k], parts[k].fill ? plain : { rule: "nonzero" }) });
        });
        out.sort(function (a, b) { return a.k - b.k; });
    } else if (kind === "outline") {
        const edges = [];
        parts.forEach(function (p, i) {
            const others = areas.filter(function (a, j) { return j !== i; });
            areas[i].subs.forEach(function (s) {
                splitAt(s, others.reduce(function (l, a) { return l.concat(a.subs); }, [])).forEach(function (q) { edges.push(q); });
            });
            edges.splice(0).forEach(function (s) { out.push({ k: i, n: make(doc, "path", { subs: [s], fill: null, stroke: clonePaint(p.fill || p.stroke) || solid("#000000"), sw: 1 }) }); });
        });
    } else {
        const last = areas.length - 1, end = kind === "crop" ? last : areas.length;
        for (let i = 0; i < end; i++) {
            if (!parts[i].fill) { continue; }
            const over = areas.slice(i + 1, end).filter(function (a, j) { return parts[i + 1 + j].fill; });
            let subs = over.length ? subtract([areas[i]].concat(over)) : simplifyRegion(areas[i].subs, areas[i].rule);
            if (kind === "crop" && subs.length) { subs = intersect([{ subs: subs, rule: "nonzero" }, areas[last]]); }
            if (!subs.length) { continue; }
            const same = kind === "merge" && out.find(function (o) { return JSON.stringify(o.n.fill) === JSON.stringify(parts[i].fill) && !isGradient(parts[i].fill); });
            if (same) { same.n.subs = unite([{ subs: same.n.subs, rule: "nonzero" }, { subs: subs, rule: "nonzero" }]); } else { out.push({ k: i, n: pathLike(doc, subs, parts[i], plain) }); }
        }
    }
    if (!out.length) { return []; }
    const g = make(doc, "group", { children: out.map(function (o) { return o.n; }) });
    return replace(nodes, [g]);
}

/* ---------- cutting ---------- */

// where a subpath meets others: [{ i, t }] in order
function meets(sub, others) {
    const cuts = [], b = growBox(subsBox([sub]), 1e-3);
    const segs = [];
    others.forEach(function (o) { segsOf(o, true).forEach(function (g) { segs.push(g); }); });
    segsOf(sub).forEach(function (g, i) {
        segs.forEach(function (h) {
            if (Math.min(h[0], h[2], h[4], h[6]) > b.x1 || Math.max(h[0], h[2], h[4], h[6]) < b.x0 || Math.min(h[1], h[3], h[5], h[7]) > b.y1 || Math.max(h[1], h[3], h[5], h[7]) < b.y0) { return; }
            crossings(g, h, 1e-5).forEach(function (c) { cuts.push({ i: i, t: Math.max(0, Math.min(1, c[0])) }); });
        });
    });
    cuts.sort(function (p, q) { return p.i + p.t - q.i - q.t; });
    const n = segCount(sub);
    return cuts.filter(function (c, k) {
        if (!sub.closed && (c.i + c.t < 1e-5 || c.i + c.t > n - 1e-5)) { return false; }
        return k === 0 || c.i + c.t - cuts[k - 1].i - cuts[k - 1].t > 1e-5;
    });
}

// split a subpath into open pieces at places { i, t }
export function cutSub(sub, cuts) {
    if (!cuts.length) { return [sub]; }
    const segs = segsOf(sub), out = [];
    let cur = [], k = 0;
    segs.forEach(function (g, i) {
        let t0 = 0;
        while (k < cuts.length && cuts[k].i === i) {
            const t = cuts[k].t;
            if (t - t0 > 1e-6) { cur.push(subSeg(g, t0, t)); }
            if (cur.length || out.length === 0) { out.push(cur); }
            cur = [];
            t0 = t;
            k++;
        }
        if (1 - t0 > 1e-6) { cur.push(t0 ? subSeg(g, t0, 1) : g); }
    });
    if (sub.closed) { out[0] = cur.concat(out[0]); } else { out.push(cur); }
    return out.filter(function (l) { return l.length; }).map(function (l) { return subFromSegs(l, false); });
}
function splitAt(sub, others) { return cutSub(sub, meets(sub, others)); }

/*
    erase(doc, node, region): take a region away from a path. Filled shapes
    lose area, open lines lose pieces. Returns the paths that are left, or
    null when nothing was touched.
*/
export function erase(doc, node, region) {
    const rb = subsBox(region);
    if (node.type !== "path" || !boxOk(rb)) { return null; }
    const sh = shapeEffects(node), src = sh.length ? applyShapeEffects(node.subs, sh) : node.subs, b = growBox(subsBox(src), (node.sw || 0) / 2);
    if (b.x0 > rb.x1 || b.x1 < rb.x0 || b.y0 > rb.y1 || b.y1 < rb.y0) { return null; }
    const open = src.filter(function (s) { return !s.closed; }), closed = src.filter(function (s) { return s.closed; });
    const drop = sh.length ? { fx: node.fx.filter(function (e) { return sh.indexOf(e) < 0; }) } : {};
    let made = [], touched = false;
    if (node.fill || closed.length) {
        const area = node.fill ? src : closed, hit = intersect([{ subs: area, rule: node.rule || "nonzero" }, { subs: region, rule: "nonzero" }]);
        if (hit.length) {
            touched = true;
            const left = subtract([{ subs: area, rule: node.rule || "nonzero" }, { subs: region, rule: "nonzero" }]);
            islands(left).forEach(function (s) { made.push(pathLike(doc, s, node, Object.assign({ rule: "nonzero" }, drop))); });
        } else if (area.length) { made.push(pathLike(doc, area, node, drop)); }
    }
    if (open.length && !node.fill) {
        open.forEach(function (s) {
            const list = splitAt(s, region).filter(function (q) {
                const m = pointAtLength(q, subLength(q) / 2), inside = m && insideSubs(region, "nonzero", m.x, m.y);
                if (inside) { touched = true; }
                return !inside;
            });
            list.forEach(function (q) { made.push(pathLike(doc, [q], node, drop)); });
        });
    }
    if (!touched) { return null; }
    return made;
}

// one side of a cutting line: the line runs on straight and is closed far away
function halfOf(line, box) {
    const b = growBox(box, Math.max(box.x1 - box.x0, box.y1 - box.y0) + 50), far = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) * 2;
    const n = line.length, dir = function (a, c) { const l = Math.hypot(a.x - c.x, a.y - c.y) || 1; return { x: a.x + (a.x - c.x) / l * far, y: a.y + (a.y - c.y) / l * far }; };
    const k = Math.min(n - 1, 4), s = dir(line[0], line[k]), e = dir(line[n - 1], line[n - 1 - k]);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, a1 = Math.atan2(e.y - cy, e.x - cx);
    let a0 = Math.atan2(s.y - cy, s.x - cx);
    while (a0 < a1) { a0 += 2 * Math.PI; }
    const pts = [s].concat(line, [e]);
    for (let i = 0; i <= 12; i++) { const a = a1 + (a0 - a1) * i / 12; pts.push({ x: cx + Math.cos(a) * far * 1.5, y: cy + Math.sin(a) * far * 1.5 }); }
    return [polySub(pts, true)];
}

// cut a shape along a drawn line; null when the line misses it
export function knife(doc, node, line) {
    if (node.type !== "path" || line.length < 2) { return null; }
    const b = subsBox(node.subs), cutter = polySub(line, false);
    if (!node.subs.some(function (s) { return meets(cutter, [s]).length; })) { return null; }
    if (!node.fill && !node.subs.some(function (s) { return s.closed; })) {
        const list = node.subs.reduce(function (l, s) { return l.concat(cutSub(s, meets(s, [cutter]).filter(function () { return true; }))); }, []);
        return list.length > node.subs.length ? list.map(function (s) { return pathLike(doc, [s], node); }) : null;
    }
    const side = { subs: halfOf(line, b), rule: "nonzero" }, area = { subs: node.subs, rule: node.rule || "nonzero" };
    const list = islands(intersect([area, side])).concat(islands(subtract([area, side])));
    return list.length > 1 ? list.map(function (s) { return pathLike(doc, s, node, { rule: "nonzero" }); }) : null;
}

// open a path at a place, or split it in two
export function scissors(doc, node, si, seg, t) {
    const sub = node.subs[si], n = sub.pts.length;
    let i = seg, open;
    if (t > 1e-4 && t < 1 - 1e-4) { i = insertAnchor(sub, seg, t); } else if (t >= 1 - 1e-4) { i = (seg + 1) % n; }
    if (sub.closed) {
        const p = sub.pts.slice(i).concat(sub.pts.slice(0, i)), f = p[0], l = Object.assign({}, f);
        f.ix = f.x; f.iy = f.y; l.ox = l.x; l.oy = l.y; f.s = 0; l.s = 0;
        p[0] = f;
        sub.pts = p.concat([l]);
        sub.closed = false;
        touch(node);
        return [node];
    }
    if (i <= 0 || i >= sub.pts.length - 1) { return null; }
    open = { closed: false, pts: sub.pts.slice(i).map(function (p) { return Object.assign({}, p); }) };
    sub.pts = sub.pts.slice(0, i + 1);
    const a = sub.pts[i], b = open.pts[0];
    a.ox = a.x; a.oy = a.y; a.s = 0; b.ix = b.x; b.iy = b.y; b.s = 0;
    if (node.subs.length > 1) { node.subs.splice(si + 1, 0, open); touch(node); return [node]; }
    const other = pathLike(doc, [open], node);
    insert(node._p, other, node._p.children.indexOf(node) + 1);
    touch(node);
    return [node, other];
}

// Divide Objects Below: the shape cuts everything under it and is used up
export function divideBelow(doc, node) {
    const area = areaOf(node), top = node._p;
    if (!area) { return null; }
    const cut = area.subs.some(function (s) { return !s.closed; }) && area.subs.length === 1 && !area.subs[0].closed ? flattenSub(area.subs[0], 0.2) : null, made = [];
    let below = true;
    walk(top, function (n) {
        if (n === node) { below = false; }
        if (!below || !usable(n)) { return false; }
        if (n.children) { return true; }
        let list = null;
        if (cut) { list = knife(doc, n, cut); }
        else if (n.type === "path" && n.fill) {
            const a = { subs: n.subs, rule: n.rule || "nonzero" }, inn = intersect([a, area]), out = subtract([a, area]);
            if (inn.length && out.length) { list = islands(out).concat(islands(inn)).map(function (s) { return pathLike(doc, s, n, { rule: "nonzero" }); }); }
        } else if (n.type === "path") { list = n.subs.reduce(function (l, s) { return l.concat(splitAt(s, area.subs)); }, []); list = list.length > n.subs.length ? list.map(function (s) { return pathLike(doc, [s], n); }) : null; }
        if (list && list.length) { replace([n], list); made.push.apply(made, list); }
        return true;
    });
    if (!made.length) { return null; }
    detach(node);
    return made;
}

/* ---------- strokes, offsets, tidying ---------- */

// the areas a path paints, as paths of their own
export function expandPath(doc, node, strokesOnly) {
    const out = [];
    displayList(node).forEach(function (it) {
        const bare = { opacity: undefined, blend: undefined, fx: undefined };
        if (it.fill && it.part !== "stroke") {
            out.push(strokesOnly ? pathLike(doc, node.subs, node, Object.assign({ stroke: null, arrS: undefined, arrE: undefined, prof: undefined, nib: undefined, dash: undefined, sal: undefined }, bare)) : make(doc, "path", { subs: cloneSubs(it.subs), rule: it.rule, fill: clonePaint(it.fill), stroke: null, sw: 1 }));
            return;
        }
        let subs = it.subs;
        const paint = it.fill || it.stroke.paint;
        if (it.stroke) {
            const s = it.stroke;
            subs = strokeOutline(it.subs, { w: s.w, cap: s.cap, join: s.join, miter: s.miter, dash: s.dash, dashOff: s.dashOff });
            if (it.clip) { subs = (it.clip === "i" ? intersect : subtract)([{ subs: subs, rule: "nonzero" }, { subs: it.shape, rule: it.rule }]); }
        }
        const last = out[out.length - 1];
        if (last && last.fromStroke) { last.subs = unite([{ subs: last.subs, rule: "nonzero" }, { subs: subs, rule: "nonzero" }]); return; }
        const p = make(doc, "path", { subs: cloneSubs(subs), rule: "nonzero", fill: clonePaint(paint), stroke: null, sw: 1 });
        Object.defineProperty(p, "fromStroke", { value: true, enumerable: false });
        out.push(p);
    });
    return out.filter(function (p) { return p.subs.length; });
}

function wrap(doc, node, list) {
    const keep = {};
    ["opacity", "blend", "name"].forEach(function (k) { if (node[k] !== undefined) { keep[k] = node[k]; } });
    const look = lookEffects(node);
    if (look.length) { keep.fx = JSON.parse(JSON.stringify(look)); }
    if (list.length === 1) { return Object.assign(list[0], keep); }
    return make(doc, "group", Object.assign({ children: list }, keep));
}

// Outline Stroke / Expand Appearance on every path inside the objects
export function expandAll(doc, nodes, kind) {
    const done = [];
    nodes.forEach(function (n) {
        let self = n;
        leaves([n]).forEach(function (p) {
            if (p.type !== "path") { return; }
            const need = kind === "stroke" ? hasStroke(p) : kind === "look" ? shapeEffects(p).length || (hasStroke(p) && ((p.prof && p.prof !== "uniform") || p.nib)) : (hasStroke(p) || shapeEffects(p).length);
            if (!need) { return; }
            const list = expandPath(doc, p, kind === "stroke" && !shapeEffects(p).length);
            if (!list.length) { return; }
            const r = wrap(doc, p, list);
            replace([p], [r]);
            if (p === n) { self = r; }
        });
        done.push(self);
    });
    return done;
}

export function offsetNodes(doc, nodes, d, join, miter) {
    const made = [];
    leaves(nodes).forEach(function (n) {
        const a = areaOf(n);
        if (n.type !== "path" || !a) { return; }
        const subs = offsetPath(a.subs, a.rule, d, join, miter);
        if (!subs.length) { return; }
        const p = pathLike(doc, subs, n, { rule: "nonzero" });
        if (!p.fill && n.subs.some(function (s) { return !s.closed; })) { p.fill = null; }
        // a larger copy goes below, a smaller one above
        insert(n._p, p, n._p.children.indexOf(n) + (d > 0 ? 0 : 1));
        made.push(p);
    });
    return made;
}

// fewer anchors: err is the allowed distance, corner the angle that stays sharp
export function simplify(node, err, corner, straight) {
    const before = node.subs.reduce(function (n, s) { return n + s.pts.length; }, 0);
    node.subs = node.subs.map(function (s) {
        if (s.pts.length < 3) { return s; }
        if (straight) { return polySub(s.pts, s.closed); }
        // go along the path in small steps, corners included
        const pts = [], n = segCount(s), len = subLength(s) || 1;
        for (let i = 0; i < n; i++) {
            const g = segAt(s, i), k = Math.max(2, Math.min(60, Math.ceil(segLength(g) / Math.max(len / 600, err * 0.8))));
            for (let j = 0; j < k; j++) { pts.push(segPoint(g, j / k)); }
        }
        if (!s.closed) { pts.push({ x: s.pts[s.pts.length - 1].x, y: s.pts[s.pts.length - 1].y }); }
        const r = fitSub(pts, err, { closed: s.closed, corner: corner, reach: Math.max(err * 2, len / 300) });
        return r.pts.length < s.pts.length ? r : s;
    });
    touch(node);
    return { before: before, after: node.subs.reduce(function (n, s) { return n + s.pts.length; }, 0) };
}

export function addAnchors(node) {
    node.subs.forEach(function (s) { for (let i = segCount(s) - 1; i >= 0; i--) { insertAnchor(s, i, 0.5); } });
    touch(node);
}
export function reversePath(node) { node.subs = node.subs.map(reverseSub); touch(node); }

/* ---------- joining ---------- */

function endsOf(node) {
    const l = [];
    node.subs.forEach(function (s, i) { if (!s.closed && s.pts.length) { l.push({ n: node, s: i, end: 0, p: s.pts[0] }); if (s.pts.length > 1) { l.push({ n: node, s: i, end: 1, p: s.pts[s.pts.length - 1] }); } } });
    return l;
}

// connect two ends; both given as { n, s, end }. Returns the path that is left
export function joinEnds(doc, a, b) {
    const A = a.n.subs[a.s], B = b.n.subs[b.s];
    const meet = function (l, r) {
        // ends in the same place become one anchor
        const p = l[l.length - 1], q = r[0];
        if (l.length + r.length > 2 && Math.hypot(p.x - q.x, p.y - q.y) < 0.01) { const m = pt(p.x, p.y, p.ix, p.iy, q.ox, q.oy); return l.slice(0, -1).concat([m], r.slice(1)); }
        return l.concat(r);
    };
    if (A === B) {
        const p = A.pts, f = p[0], l = p[p.length - 1];
        if (p.length > 2 && Math.hypot(f.x - l.x, f.y - l.y) < 0.01) { f.ix = l.ix; f.iy = l.iy; p.pop(); }
        A.closed = true;
        markSmooth(A);
        touch(a.n);
        return a.n;
    }
    const first = a.end ? A.pts : reverseSub(A).pts, second = b.end ? reverseSub(B).pts : B.pts;
    const sub = markSmooth({ closed: false, pts: meet(first, second) });
    if (a.n === b.n) {
        a.n.subs = a.n.subs.filter(function (s) { return s !== A && s !== B; }).concat([sub]);
        touch(a.n);
        return a.n;
    }
    a.n.subs = a.n.subs.map(function (s) { return s === A ? sub : s; });
    const rest = b.n.subs.filter(function (s) { return s !== B; });
    touch(a.n);
    if (rest.length) { b.n.subs = rest; touch(b.n); } else { const p = b.n._p; detach(b.n); prune(p); }
    return a.n;
}

// join all open paths end to end, always the nearest ends first
export function joinAll(doc, nodes) {
    let list = leaves(nodes).filter(function (n) { return n.type === "path" && n.subs.some(function (s) { return !s.closed; }); });
    if (!list.length) { return null; }
    if (list.length === 1 && endsOf(list[0]).length === 2) { const e = endsOf(list[0]); return [joinEnds(doc, e[0], e[1])]; }
    for (let guard = 0; guard < 500; guard++) {
        const ends = list.reduce(function (l, n) { return l.concat(endsOf(n)); }, []);
        let best = null;
        for (let i = 0; i < ends.length; i++) {
            for (let j = i + 1; j < ends.length; j++) {
                if (ends[i].n === ends[j].n && ends[i].s === ends[j].s) { continue; }
                const d = Math.hypot(ends[i].p.x - ends[j].p.x, ends[i].p.y - ends[j].p.y);
                if (!best || d < best.d) { best = { d: d, a: ends[i], b: ends[j] }; }
            }
        }
        if (!best) { break; }
        joinEnds(doc, best.a, best.b);
        list = list.filter(function (n) { return n._p; });
    }
    return list;
}

// move anchors to their common middle: axis "x", "y" or "both"
export function average(picks, axis) {
    let x = 0, y = 0;
    picks.forEach(function (k) { x += k.p.x; y += k.p.y; });
    x /= picks.length;
    y /= picks.length;
    picks.forEach(function (k) { const p = k.p, dx = axis === "y" ? 0 : x - p.x, dy = axis === "x" ? 0 : y - p.y; p.x += dx; p.ix += dx; p.ox += dx; p.y += dy; p.iy += dy; p.oy += dy; touch(k.n); });
}

/* ---------- groups, compound paths, masks ---------- */

export function group(doc, nodes) { const g = make(doc, "group", {}); replace(nodes, [g]); nodes.forEach(function (n) { insert(g, n); }); return [g]; }

export function ungroup(nodes) {
    const out = [];
    nodes.forEach(function (g) {
        if (g.type !== "group") { out.push(g); return; }
        const kids = g.children.slice(), a = g.opacity;
        kids.forEach(function (k) { if (a !== undefined && a < 1) { k.opacity = (k.opacity === undefined ? 1 : k.opacity) * a; touch(k); } });
        const p = g._p, at = p.children.indexOf(g);
        detach(g);
        kids.forEach(function (k, i) { insert(p, k, at + i); out.push(k); });
    });
    return out;
}

export function makeCompound(doc, nodes) {
    const list = leaves(nodes);
    if (list.length < 2 || list.some(function (n) { return n.type !== "path"; })) { return null; }
    const subs = list.reduce(function (l, n) { return l.concat(cloneSubs(n.subs)); }, []);
    return replace(nodes, [pathLike(doc, subs, list[0], { rule: "evenodd" })]);
}
export function releaseCompound(doc, nodes) {
    let any = false;
    const out = [];
    nodes.forEach(function (n) {
        if (n.type !== "path" || n.subs.length < 2) { out.push(n); return; }
        any = true;
        replace([n], n.subs.map(function (s) { return pathLike(doc, [s], n); })).forEach(function (p) { out.push(p); });
    });
    return any ? out : null;
}

export function makeClip(doc, nodes) {
    const top = nodes[nodes.length - 1];
    if (nodes.length < 2 || !(top.type === "path" || top.type === "text" || top.children)) { return null; }
    leaves([top]).forEach(function (n) { if (n.type === "path") { n.fill = null; n.stroke = null; touch(n); } });
    const g = group(doc, nodes)[0];
    g.clip = 1;
    touch(g);
    return [g];
}
export function releaseClip(nodes) {
    const list = nodes.filter(function (n) { return n.type === "group" && n.clip; });
    if (!list.length) { return null; }
    list.forEach(function (g) { delete g.clip; touch(g); });
    return nodes.reduce(function (l, n) { return l.concat(list.indexOf(n) >= 0 ? ungroup([n]) : [n]); }, []);
}

/* ---------- order ---------- */

export function arrangeOrder(nodes, how) {
    const list = how === "forward" || how === "back" ? nodes.slice().reverse() : nodes;
    const set = new Set(nodes);
    list.forEach(function (n) {
        const p = n._p, c = p.children, i = c.indexOf(n), top = p.clip ? c.length - 2 : c.length - 1;
        if (p.clip && i === c.length - 1) { return; }
        if (how === "front") { if (i !== top) { insert(p, n, top); } }
        else if (how === "back") { if (i) { insert(p, n, 0); } }
        else if (how === "forward") { if (i < top && !set.has(c[i + 1])) { insert(p, n, i + 1); } }
        else if (i > 0 && !set.has(c[i - 1])) { insert(p, n, i - 1); }
    });
}

/* ---------- align and distribute ---------- */

// how: al ac ar at am ab; box is what to align to, key stays where it is
export function align(nodes, how, box, opts) {
    const vis = opts && opts.visual, key = opts && opts.key;
    nodes.forEach(function (n) {
        if (n === key) { return; }
        const b = bounds(n, vis);
        let dx = 0, dy = 0;
        switch (how) {
            case "al": dx = box.x0 - b.x0; break;
            case "ac": dx = (box.x0 + box.x1 - b.x0 - b.x1) / 2; break;
            case "ar": dx = box.x1 - b.x1; break;
            case "at": dy = box.y0 - b.y0; break;
            case "am": dy = (box.y0 + box.y1 - b.y0 - b.y1) / 2; break;
            default: dy = box.y1 - b.y1;
        }
        if (dx || dy) { transform(n, translate(dx, dy)); }
    });
}

// how: dt dm db dl dc dr (edges or middles), sv sh (equal gaps, or a given gap)
export function distribute(nodes, how, opts) {
    const vis = opts && opts.visual, gap = opts && opts.gap, box = opts && opts.box;
    const y = how === "dt" || how === "dm" || how === "db" || how === "sv", lo = y ? "y0" : "x0", hi = y ? "y1" : "x1";
    const items = nodes.map(function (n) { const b = bounds(n, vis); return { n: n, a: b[lo], b: b[hi] }; });
    const at = function (i) { return how === "dt" || how === "dl" ? i.a : how === "db" || how === "dr" ? i.b : (i.a + i.b) / 2; };
    items.sort(function (p, q) { return at(p) - at(q); });
    const move = function (i, d) { if (Math.abs(d) > 1e-9) { transform(i.n, y ? translate(0, d) : translate(d, 0)); } }, n = items.length;
    if (how === "sv" || how === "sh") {
        if (gap !== undefined && gap !== null) {
            const key = Math.max(0, items.findIndex(function (i) { return i.n === opts.key; }));
            let e = items[key].b;
            for (let i = key + 1; i < n; i++) { const w = items[i].b - items[i].a; move(items[i], e + gap - items[i].a); e += gap + w; }
            e = items[key].a;
            for (let i = key - 1; i >= 0; i--) { const w = items[i].b - items[i].a; move(items[i], e - gap - w - items[i].a); e -= gap + w; }
            return;
        }
        if (n < (box ? 2 : 3)) { return; }
        const from = box ? box[lo] : items[0].a, to = box ? box[hi] : Math.max.apply(null, items.map(function (i) { return i.b; }));
        const used = items.reduce(function (s, i) { return s + i.b - i.a; }, 0), g = (to - from - used) / (n - 1);
        let e = from;
        items.forEach(function (i) { move(i, e - i.a); e += i.b - i.a + g; });
        return;
    }
    if (n < (box ? 2 : 3)) { return; }
    const f = items[0], l = items[n - 1];
    const from = box ? box[lo] + at(f) - f.a : at(f), to = box ? box[hi] - (l.b - at(l)) : at(l);
    items.forEach(function (i, k) { move(i, from + (to - from) * k / (n - 1) - at(i)); });
}

/* ---------- blends ---------- */

// give a subpath n segments by splitting its longest ones
function toCount(sub, n) {
    const s = cloneSubs([sub])[0];
    while (segCount(s) < n && segCount(s) > 0) {
        let best = 0, len = -1;
        segsOf(s).forEach(function (g, i) { const l = segLength(g); if (l > len) { len = l; best = i; } });
        insertAnchor(s, best, 0.5);
    }
    return s;
}
function lerp(a, b, t) { return a + (b - a) * t; }

// turn a closed subpath so that it starts nearest to the start of another
function startNear(s, o) {
    if (!s.closed || !o.closed) { return s; }
    const a = subsBox([s]), b = subsBox([o]), n = s.pts.length;
    const q = { x: (o.pts[0].x - (b.x0 + b.x1) / 2) / Math.max(1e-6, b.x1 - b.x0), y: (o.pts[0].y - (b.y0 + b.y1) / 2) / Math.max(1e-6, b.y1 - b.y0) };
    let best = 0, bd = Infinity;
    s.pts.forEach(function (p, i) {
        const d = Math.hypot((p.x - (a.x0 + a.x1) / 2) / Math.max(1e-6, a.x1 - a.x0) - q.x, (p.y - (a.y0 + a.y1) / 2) / Math.max(1e-6, a.y1 - a.y0) - q.y);
        if (d < bd - 1e-6) { bd = d; best = i; }
    });
    return { closed: true, pts: s.pts.slice(best, n).concat(s.pts.slice(0, best)) };
}

function area2(s) { let a = 0; s.pts.forEach(function (p, i) { const q = s.pts[(i + 1) % s.pts.length]; a += p.x * q.y - q.x * p.y; }); return a; }

export function mixPaint(a, b, t) {
    if (!a || !b) { return clonePaint(t < 0.5 ? a : b); }
    if (a.t === "solid" && b.t === "solid") { return solid(mix(a.c, b.c, t), lerp(a.a === undefined ? 1 : a.a, b.a === undefined ? 1 : b.a, t)); }
    const g = isGradient(a) ? a : b, o = clonePaint(g), A = isGradient(a) && isGradient(b) && a.t === b.t;
    const at = function (p, x) { return p.t === "solid" ? { c: p.c, a: p.a === undefined ? 1 : p.a } : stopAt(p.stops, x); };
    o.stops = o.stops.map(function (s) { const p = at(a, s.o), q = at(b, s.o); return { o: s.o, c: mix(p.c, q.c, t), a: lerp(p.a, q.a, t) }; });
    if (A && a.m && b.m) { o.m = a.m.map(function (v, i) { return lerp(v, b.m[i], t); }); }
    return o;
}

/*
    blendPaths(doc, a, b, steps): the shapes between two paths. Anchors are
    paired in order, so the outlines are first given the same number of them.
*/
export function blendPaths(doc, a, b, steps) {
    const n = Math.max(a.subs.length, b.subs.length), A = [], B = [];
    for (let i = 0; i < n; i++) {
        let s = a.subs[Math.min(i, a.subs.length - 1)], o = b.subs[Math.min(i, b.subs.length - 1)];
        if (!s.pts.length || !o.pts.length) { continue; }
        if (s.closed && o.closed && area2(s) * area2(o) < 0) { o = reverseSub(o); }
        const k = Math.max(segCount(s), segCount(o));
        s = toCount(s, k);
        o = startNear(toCount(o, k), s);
        const m = Math.min(s.pts.length, o.pts.length);
        A.push({ closed: s.closed && o.closed, pts: s.pts.slice(0, m) });
        B.push({ closed: s.closed && o.closed, pts: o.pts.slice(0, m) });
    }
    const out = [];
    for (let i = 1; i <= steps; i++) {
        const t = i / (steps + 1);
        const subs = A.map(function (s, k) {
            return {
                closed: s.closed, pts: s.pts.map(function (p, j) {
                    const q = B[k].pts[j];
                    return pt(lerp(p.x, q.x, t), lerp(p.y, q.y, t), lerp(p.ix, q.ix, t), lerp(p.iy, q.iy, t), lerp(p.ox, q.ox, t), lerp(p.oy, q.oy, t), p.s && q.s ? 1 : 0);
                })
            };
        });
        const like = pathLike(doc, subs, t < 0.5 ? a : b, { fill: mixPaint(a.fill, b.fill, t), stroke: mixPaint(hasStroke(a) ? a.stroke : null, hasStroke(b) ? b.stroke : null, t), sw: lerp(hasStroke(a) ? a.sw : b.sw || 1, hasStroke(b) ? b.sw : a.sw || 1, t), fx: undefined });
        const oa = a.opacity === undefined ? 1 : a.opacity, ob = b.opacity === undefined ? 1 : b.opacity;
        if (oa !== 1 || ob !== 1) { like.opacity = lerp(oa, ob, t); }
        out.push(like);
    }
    return out;
}

// steps for a smooth change of colour or shape
export function smoothSteps(a, b) {
    const p = a.fill && b.fill && a.fill.t === "solid" && b.fill.t === "solid" ? [a.fill.c, b.fill.c] : null;
    const d = p ? Math.max.apply(null, rgbOf(p[0]).map(function (v, i) { return Math.abs(v - rgbOf(p[1])[i]); })) : 0;
    const x = bounds(a), y = bounds(b), far = Math.hypot(x.x0 + x.x1 - y.x0 - y.x1, x.y0 + x.y1 - y.y0 - y.y1) / 2;
    return Math.max(4, Math.min(200, Math.round(d ? Math.min(d, far) : far / 4)));
}

/* ---------- colours ---------- */

// change every colour of the objects with fn("#rrggbb") -> "#rrggbb"
export function recolor(nodes, fn) {
    const paint = function (p) {
        if (!p) { return p; }
        const o = clonePaint(p);
        if (o.t === "solid") { o.c = fn(o.c); } else { o.stops.forEach(function (s) { s.c = fn(s.c); }); }
        return o;
    };
    leaves(nodes).forEach(function (n) {
        if (n.fill) { n.fill = paint(n.fill); }
        if (n.stroke) { n.stroke = paint(n.stroke); }
        if (n.runs) { n.runs.forEach(function (r) { if (r.s && r.s.fill) { r.s.fill = paint(r.s.fill); } }); }
        touch(n);
    });
}
export const COLOR_EDITS = {
    gray: function (c) { const v = rgbOf(c), g = Math.round(0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]); return hex(g, g, g); },
    invert: function (c) { const v = rgbOf(c); return hex(255 - v[0], 255 - v[1], 255 - v[2]); }
};
// hue in degrees, the others in percent
export function shiftColor(c, dh, ds, db) {
    const v = rgbToHsb.apply(null, rgbOf(c)), r = hsbToRgb((v[0] + dh + 720) % 360, Math.max(0, Math.min(100, v[1] + ds)), Math.max(0, Math.min(100, v[2] + db)));
    return hex(r[0], r[1], r[2]);
}

/* ---------- cleaning up ---------- */

// remove what nobody can see: { points, paints, texts } say what to look for
export function cleanUp(doc, what) {
    let n = 0;
    walk(doc.root, function (o) {
        if (!usable(o) || o.type === "root" || o.type === "layer") { return; }
        const cut = o._p && o._p.clip && o._p.children[o._p.children.length - 1] === o;
        const lone = what.points && o.type === "path" && o.subs.every(function (s) { return s.pts.length < 2; });
        const bare = what.paints && !cut && o.type === "path" && !o.fill && !hasStroke(o) && !lone;
        const empty = what.texts && o.type === "text" && !textOf(o).trim();
        const hollow = o.type === "group" && !o.children.length;
        if (lone || bare || empty || hollow) { detach(o); n++; }
    });
    return n;
}
