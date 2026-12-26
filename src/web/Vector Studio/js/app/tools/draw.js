/*
    Vector Studio - drawing by hand and taking away: paintbrush, pencil,
    smooth, path eraser, blob brush, eraser, scissors, knife and the width
    tool
*/

import { app, sel, setSel, live, commit, T, add, create, freeze, remove, emit } from "../state.js";
import { px, hit, toScreen, inDoc, overlay, lastHover, scope } from "../stage.js";
import { cursor } from "../icons.js";
import { form, message, fmt } from "../ui.js";
import { newLook } from "../paint.js";
import { touch, leaves, usable } from "../../core/model.js";
import { fitSub, nearestOnSubs, polySub, pointAtLength, subLength, segsOf, segLength, subSeg, insideSubs, hasIn, hasOut, reverseSub } from "../../core/geom.js";
import { strokeOutline, profileFn } from "../../core/offset.js";
import { unite } from "../../core/boolean.js";
import { solid, clonePaint } from "../../core/color.js";
import { erase, knife, scissors, cutSub, replace } from "../../core/ops.js";
import { tool, remember } from "./kit.js";
import { drawAnchors, openPaths, setPick } from "./select.js";

let trail = null;
function start(ev) { trail = [{ x: ev.x, y: ev.y, p: ev.pressure }]; }
function more(ev) { const l = trail && trail[trail.length - 1]; if (l && Math.hypot(ev.x - l.x, ev.y - l.y) > px(0.7)) { trail.push({ x: ev.x, y: ev.y, p: ev.pressure }); } }

// smooth: 0 follows the hand closely, 20 is very smooth
function fit(points, smooth, closed) { return fitSub(points, px(0.4 + smooth * 0.35), { closed: closed, corner: 50 + smooth * 3, reach: px(6 + smooth) }); }

function showTrail(color, width, ends) {
    if (!trail || trail.length < 2) { return; }
    inDoc(function (c, u) {
        c.beginPath();
        trail.forEach(function (p, i) { if (i) { c.lineTo(p.x, p.y); } else { c.moveTo(p.x, p.y); } });
        c.strokeStyle = color;
        c.lineWidth = Math.max(u, width || u);
        c.lineJoin = "round";
        c.lineCap = ends || "round";
        c.stroke();
    });
}
function ring(size) {
    const ev = lastHover();
    if (!ev) { return; }
    const c = overlay(), r = Math.max(1, size / 2 * app.tab.view.z);
    c.beginPath();
    c.arc(ev.sx, ev.sy, r, 0, Math.PI * 2);
    c.strokeStyle = "#fff"; c.lineWidth = 2.5; c.stroke();
    c.strokeStyle = "#111"; c.lineWidth = 1; c.stroke();
}
// [ and ] change the size of the brush in hand
function sizes(key, get, set) { return function (e) { if (e.key !== "[" && e.key !== "]") { return false; } const v = get(); set(Math.max(0.5, Math.min(1000, e.key === "]" ? v + Math.max(1, v * 0.1) : v - Math.max(1, v * 0.1)))); emit("paint"); emit("view"); return true; }; }
const paintColor = function (p) { return p && p.t === "solid" ? p.c : p ? p.stops[0].c : "#000"; };

/* ---------- paintbrush ---------- */

tool({
    id: "brush", name: "Paintbrush Tool", icon: "brush", key: "B", cursor: cursor("brush", 5, 15),
    setup: function () {
        const b = app.prefs.brush;
        form(T("Paintbrush"), [{ key: "size", label: T("Size"), type: "len", value: b.size, min: 0.1, max: 500 }, { key: "angle", label: T("Angle"), value: b.angle, min: -180, max: 180, unit: "\u00b0" }, { key: "round", label: T("Roundness"), value: b.round, min: 2, max: 100, unit: "%" }, { key: "smooth", label: T("Smoothness"), value: b.smooth, min: 0, max: 20 }, { key: "pen", label: T("Pen pressure changes the size"), type: "check", value: b.pen !== false }],
            function (v) { remember("brush", { size: v.size, angle: v.angle, round: v.round, smooth: v.smooth, pen: v.pen }); emit("paint"); });
    },
    press: sizes("brush", function () { return app.prefs.brush.size; }, function (v) { app.prefs.brush.size = v; }),
    down: start, fine: more, drag: more,
    drop: function (ev) {
        more(ev);
        const b = app.prefs.brush, t = trail, closed = ev.alt && t.length > 3;
        trail = null;
        if (t.length < 2) { return; }
        const s = fit(t, b.smooth, closed), o = newLook([s], { fill: null, sw: b.size, cap: "round", join: "round" });
        delete o.dash; delete o.sal; delete o.arrS; delete o.arrE;
        if (!o.stroke) { o.stroke = clonePaint(app.paint.fill) || solid("#000000"); }
        const press = b.pen !== false && ev.raw.pointerType === "pen" ? pressure(t) : null;
        if (press) { o.prof = press; } else if (b.round < 100) { o.nib = { angle: b.angle, round: b.round }; }
        const n = add(create("path", o));
        setSel([n]);
        commit(T("Paintbrush"));
    },
    click: function () { trail = null; },
    cancel: function () { trail = null; return false; },
    draw: function () { const p = app.paint.stroke || app.paint.fill; showTrail(paintColor(p), app.prefs.brush.size); }
});
// pressure along the stroke as a width profile with few points
function pressure(t) {
    let len = 0;
    const at = t.map(function (p, i) { if (i) { len += Math.hypot(p.x - t[i - 1].x, p.y - t[i - 1].y); } return len; });
    if (!len) { return null; }
    const out = [];
    for (let k = 0; k <= 10; k++) {
        const u = k / 10, i = Math.max(0, at.findIndex(function (a) { return a >= u * len - 1e-9; }));
        let s = 0, c = 0;
        for (let j = Math.max(0, i - 2); j <= Math.min(t.length - 1, i + 2); j++) { s += t[j].p; c++; }
        out.push({ u: u, w: Math.round(Math.max(0.05, Math.min(1, s / c * 1.4)) * 1000) / 1000 });
    }
    return out;
}

/* ---------- pencil, smooth, path eraser ---------- */

let grow = null;
tool({
    id: "pencil", name: "Pencil Tool", icon: "pencil", key: "N", cursor: cursor("pencil", 3, 17),
    setup: function () { const b = app.prefs.pencil; form(T("Pencil"), [{ key: "smooth", label: T("Smoothness"), value: b.smooth, min: 0, max: 20 }, { key: "fill", label: T("Fill new pencil strokes"), type: "check", value: b.fill }], function (v) { remember("pencil", { smooth: v.smooth, fill: v.fill }); }); },
    down: function (ev) {
        start(ev);
        // starting on the end of a selected path carries it on; starting on its line redraws that part
        grow = null;
        openPaths().forEach(function (n) {
            n.subs.forEach(function (s, si) {
                if (s.closed || !s.pts.length) { return; }
                [[0, s.pts[0]], [1, s.pts[s.pts.length - 1]]].forEach(function (e) { if (Math.hypot(e[1].x - ev.x, e[1].y - ev.y) < px(8)) { grow = { n: n, si: si, end: e[0] }; } });
            });
            if (!grow) { const q = nearestOnSubs(n.subs, ev.x, ev.y, px(6)); if (q) { grow = { n: n, si: q.sub, on: q }; } }
        });
    },
    fine: more, drag: more,
    drop: function (ev) {
        more(ev);
        const t = trail, b = app.prefs.pencil, f = t[0], l = t[t.length - 1];
        trail = null;
        if (t.length < 2) { return; }
        if (grow && grow.n._p) {
            const s = grow.n.subs[grow.si];
            if (grow.on) {
                const back = nearestOnSubs([s], l.x, l.y, px(8));
                if (back && redraw(s, grow.on, back, fit(t, b.smooth, false))) { touch(grow.n); commit(T("Pencil")); return; }
            } else {
                const add2 = fit(t, b.smooth, false), base = grow.end ? s : reverseSub(s), a = base.pts[base.pts.length - 1];
                a.ox = add2.pts[0].ox + a.x - add2.pts[0].x; a.oy = add2.pts[0].oy + a.y - add2.pts[0].y;
                const pts = base.pts.concat(add2.pts.slice(1)), z = pts[pts.length - 1], closed = pts.length > 2 && Math.hypot(z.x - pts[0].x, z.y - pts[0].y) < px(8);
                if (closed) { pts[0].ix = z.ix; pts[0].iy = z.iy; pts.pop(); }
                grow.n.subs[grow.si] = { closed: closed, pts: pts };
                touch(grow.n);
                commit(T("Pencil"));
                return;
            }
        }
        const closed = ev.alt || (t.length > 8 && Math.hypot(f.x - l.x, f.y - l.y) < px(8));
        const o = newLook([fit(t, b.smooth, closed)]);
        if (!b.fill) { o.fill = null; }
        if (!o.fill && !o.stroke) { o.stroke = solid("#000000"); }
        setSel([add(create("path", o))]);
        commit(T("Pencil"));
    },
    click: function () { trail = null; }, cancel: function () { trail = null; return false; },
    draw: function () { drawAnchors(); showTrail(paintColor(app.paint.stroke), app.paint.stroke ? app.paint.sw : 0); }
});

// replace the part of a path between two places by a new piece
function redraw(s, a, b, piece) {
    const segs = segsOf(s), n = segs.length, pa = a.seg + a.t, pb = b.seg + b.t;
    if (Math.abs(pa - pb) < 0.02) { return false; }
    const run = function (from, to) { const out = []; let i = Math.floor(from), t = from - i; for (let g = 0; g <= n + 1; g++) { const last = i === Math.min(n - 1, Math.floor(to)) && (to >= from || g > 0) && t <= to - i + 1e-9; const e = last ? Math.min(1, to - i) : 1; if (e - t > 1e-6) { out.push(subSeg(segs[i], t, e)); } if (last) { break; } i = (i + 1) % n; t = 0; if (!s.closed && i === 0) { break; } } return out; };
    const list = function (l) { return l.reduce(function (r, g, i) { if (!i) { r.push([g[0], g[1]]); } r.push([g[6], g[7]]); return r; }, []); };
    const mid = segsOf(piece);
    let all;
    if (s.closed) {
        // keep the longer way round
        const one = run(pb, pa), two = run(pa, pb), L = function (l) { return l.reduce(function (x, g) { return x + segLength(g); }, 0); };
        all = L(one) >= L(two) ? mid.concat(one) : segsOf(reverseSub(piece)).concat(two);
    } else if (pa < pb) { all = run(0, pa).concat(mid, run(pb, n)); } else { all = run(0, pb).concat(segsOf(reverseSub(piece)), run(pa, n)); }
    if (!all.length || !list(all).length) { return false; }
    for (let i = 1; i < all.length; i++) { const p = all[i - 1], q = all[i], dx = q[0] - p[6], dy = q[1] - p[7]; p[4] += dx; p[5] += dy; p[6] = q[0]; p[7] = q[1]; }
    const r = polySub(all.map(function (g) { return { x: g[0], y: g[1] }; }).concat(s.closed ? [] : [{ x: all[all.length - 1][6], y: all[all.length - 1][7] }]), s.closed);
    all.forEach(function (g, i) { const p = r.pts[i], q = r.pts[(i + 1) % r.pts.length]; p.ox = g[2]; p.oy = g[3]; q.ix = g[4]; q.iy = g[5]; });
    s.pts = r.pts;
    return true;
}

function nearestPath(ev, tol) {
    let best = null;
    const l = openPaths(), n = hit(ev.x, ev.y, px(tol));
    l.concat(!l.length && n && n.type === "path" ? [n] : []).forEach(function (p) { const q = nearestOnSubs(p.subs, ev.x, ev.y, px(tol)); if (q && (!best || q.d < best.q.d)) { best = { n: p, q: q }; } });
    return best;
}

tool({
    id: "smooth", name: "Smooth Tool", icon: "smooth", key: "", cursor: cursor("smooth", 3, 14),
    setup: function () { form(T("Smooth"), [{ key: "s", label: T("Smoothness"), value: app.prefs.smoothBy || 8, min: 1, max: 40 }], function (v) { remember("smoothBy", v.s); }); },
    down: start, fine: more, drag: more,
    drop: function (ev) {
        more(ev);
        const t = trail, a = nearestPath(t[0], 25), b = nearestPath(t[t.length - 1], 40);
        trail = null;
        if (!a) { return; }
        const n = a.n, s = n.subs[a.q.sub], total = subLength(s), segs = segsOf(s);
        const place = function (q) { let l = 0; for (let i = 0; i < q.seg; i++) { l += segLength(segs[i]); } return l + segLength(segs[q.seg], 0, q.t); };
        let from = place(a.q), to = b && b.n === n && b.q.sub === a.q.sub ? place(b.q) : from;
        if (from > to) { const x = from; from = to; to = x; }
        const whole = to - from > total * 0.85 || to - from < px(4), pts = [], steps = 160, wrap = s.closed && !whole && to - from > total / 2;
        if (whole) { from = 0; to = total; } else if (wrap) { const x = from; from = to; to = x + total; }
        for (let i = 0; i <= steps; i++) { const p = pointAtLength(s, (from + (to - from) * i / steps) % (total + 1e-9)); pts.push(p); }
        // average the points, then fit fewer curves through them
        let q = pts;
        const k = app.prefs.smoothBy || 8, loop = whole && s.closed;
        for (let r = 0; r < k; r++) { q = q.map(function (p, i) { if (!loop && (i === 0 || i === q.length - 1)) { return p; } const c = q.length, u = q[(i - 1 + c) % c], v = q[(i + 1) % c]; return { x: p.x * 0.5 + (u.x + v.x) * 0.25, y: p.y * 0.5 + (u.y + v.y) * 0.25 }; }); }
        const piece = fitSub(loop ? q.slice(0, -1) : q, px(0.4 + k * 0.12), { closed: loop, corner: 80 });
        if (whole) { n.subs[a.q.sub] = piece; } else {
            const A = pointAtLength(s, from % total), B = pointAtLength(s, to % total);
            if (!redraw(s, { seg: A.seg, t: A.t }, { seg: B.seg, t: B.t }, piece)) { return; }
        }
        touch(n);
        setSel(sel().length ? sel() : [n]);
        commit(T("Smooth"));
    },
    cancel: function () { trail = null; return false; },
    draw: function () { drawAnchors(); showTrail("rgba(61,142,230,.8)", px(2)); }
});

tool({
    id: "patherase", name: "Path Eraser Tool", icon: "patherase", key: "", cursor: cursor("patherase", 3, 13),
    down: start, fine: more, drag: more,
    drop: function (ev) {
        more(ev);
        const t = trail, a = nearestPath(t[0], 15);
        trail = null;
        if (!a) { return; }
        const n = a.n, s = n.subs[a.q.sub], near = t.map(function (p) { return nearestOnSubs([s], p.x, p.y, px(30)); }).filter(Boolean);
        if (near.length < 2) { return; }
        const first = near[0], last = near[near.length - 1], mid = near[near.length >> 1], v = function (q) { return q.seg + q.t; };
        const cuts = [first, last].map(function (q) { return { i: q.seg, t: q.t }; }).sort(function (x, y) { return x.i + x.t - y.i - y.t; });
        if (Math.abs(v(first) - v(last)) < 1e-3) { return; }
        const lo = cuts[0].i + cuts[0].t, hi = cuts[1].i + cuts[1].t, inner = v(mid) > lo && v(mid) < hi;
        const parts = cutSub(s, cuts), keep = s.closed ? [parts[inner ? 0 : 1]] : inner ? parts.filter(function (p, i) { return !(i === (lo > 1e-6 ? 1 : 0)); }) : [parts[lo > 1e-6 ? 1 : 0]];
        const list = keep.filter(function (p) { return p && subLength(p) > 1e-6; });
        n.subs.splice.apply(n.subs, [a.q.sub, 1].concat(list));
        if (!n.subs.length) { remove(n); setSel([]); } else { touch(n); setSel([n]); }
        commit(T("Path Eraser"));
    },
    cancel: function () { trail = null; return false; },
    draw: function () { drawAnchors(); showTrail("rgba(232,85,77,.8)", px(2)); }
});

/* ---------- blob brush ---------- */

function sweep(points, size, nib) {
    const s = points.length > 1 ? fitSub(points, Math.max(px(0.5), size * 0.03), { corner: 60, reach: Math.max(px(4), size * 0.3) }) : polySub([points[0], { x: points[0].x + 0.001, y: points[0].y }], false);
    return strokeOutline([s], { w: size, cap: "round", join: "round", nib: nib });
}
tool({
    id: "blob", name: "Blob Brush Tool", icon: "blob", key: "Shift+B",
    pointer: function () { return "none"; },
    setup: function () { const b = app.prefs.blob; form(T("Blob Brush"), [{ key: "size", label: T("Size"), type: "len", value: b.size, min: 0.5, max: 1000 }, { key: "round", label: T("Roundness"), value: b.round || 100, min: 5, max: 100, unit: "%" }, { key: "angle", label: T("Angle"), value: b.angle || 0, unit: "\u00b0" }, { key: "only", label: T("Merge only with selection"), type: "check", value: !!b.only }], function (v) { remember("blob", { size: v.size, round: v.round, angle: v.angle, only: v.only, smooth: 4 }); emit("paint"); }); },
    press: sizes("blob", function () { return app.prefs.blob.size; }, function (v) { app.prefs.blob.size = v; }),
    down: start, fine: more, drag: more,
    drop: function (ev) { more(ev); this.click(); },
    click: function () {
        const t = trail, b = app.prefs.blob, color = clonePaint(app.paint.stroke || app.paint.fill) || solid("#000000");
        trail = null;
        let subs = sweep(t, b.size, b.round && b.round < 100 ? { angle: b.angle || 0, round: b.round } : null);
        if (!subs.length) { return; }
        // shapes of the same colour that it touches grow together
        const key = JSON.stringify(color), same = [], parent = app.tab.iso || app.tab.layer;
        (parent.children || []).forEach(function (n) {
            if (n.type !== "path" || !n.fill || (n.stroke && n.sw > 0) || !usable(n) || JSON.stringify(n.fill) !== key || (n.opacity !== undefined && n.opacity < 1) || n.fx || (b.only && !sel().includes(n))) { return; }
            const near = subs.some(function (s) { return s.pts.some(function (p) { return insideSubs(n.subs, n.rule || "nonzero", p.x, p.y); }); }) || n.subs.some(function (s) { return s.pts.some(function (p) { return insideSubs(subs, "nonzero", p.x, p.y); }); });
            if (near) { same.push(n); }
        });
        if (same.length) { subs = unite(same.map(function (n) { return { subs: n.subs, rule: n.rule || "nonzero" }; }).concat([{ subs: subs, rule: "nonzero" }])); }
        const o = newLook(subs, { fill: color, stroke: null, rule: "nonzero" });
        ["dash", "sal", "arrS", "arrE", "cap", "join"].forEach(function (k) { delete o[k]; });
        const n = create("path", o);
        if (same.length) { replace(same, [n]); } else { add(n); }
        setSel(b.only || sel().length ? [n] : []);
        commit(T("Blob Brush"));
    },
    cancel: function () { trail = null; return false; },
    draw: function () { showTrail(paintColor(app.paint.stroke || app.paint.fill), app.prefs.blob.size); ring(app.prefs.blob.size); }
});

/* ---------- eraser ---------- */

tool({
    id: "eraser", name: "Eraser Tool", icon: "eraser", key: "Shift+E",
    pointer: function () { return "none"; },
    setup: function () { form(T("Eraser"), [{ key: "size", label: T("Size"), type: "len", value: app.prefs.eraser, min: 0.5, max: 1000 }], function (v) { remember("eraser", v.size); emit("paint"); }); },
    press: sizes("eraser", function () { return app.prefs.eraser; }, function (v) { app.prefs.eraser = v; }),
    down: start, fine: more, drag: function (ev) { more(ev); },
    drop: function (ev) { more(ev); this.click(ev); },
    click: function (ev) {
        const t = trail, f = t[0], l = t[t.length - 1];
        trail = null;
        let region;
        if (ev.alt) { region = [polySub([{ x: f.x, y: f.y }, { x: l.x, y: f.y }, { x: l.x, y: l.y }, { x: f.x, y: l.y }], true)]; } else { region = sweep(ev.shift && t.length > 1 ? [f, l] : t, app.prefs.eraser); }
        const only = sel().length ? leaves(sel()) : leaves(scope()), keep = [];
        let any = false;
        only.forEach(function (n) {
            if (n.type !== "path" || !usable(n) || (n._p.clip && n._p.children[n._p.children.length - 1] === n)) { return; }
            const r = erase(app.tab.doc, n, region);
            if (!r) { return; }
            any = true;
            const was = sel().includes(n);
            if (r.length) { replace([n], r); } else { remove(n); }
            if (was) { r.forEach(function (x) { keep.push(x); }); }
        });
        if (!any) { return; }
        setSel(sel().filter(function (n) { return n._p; }).concat(keep));
        commit(T("Eraser"));
    },
    cancel: function () { trail = null; return false; },
    draw: function () {
        const h = lastHover();
        if (trail && h && h.alt) {
            const a = toScreen(trail[0].x, trail[0].y), c = overlay();
            c.fillStyle = "rgba(255,255,255,.55)";
            c.fillRect(a.x, a.y, h.sx - a.x, h.sy - a.y);
            return;
        }
        showTrail("rgba(255,255,255,.75)", app.prefs.eraser);
        ring(app.prefs.eraser);
    }
});

/* ---------- scissors and knife ---------- */

tool({
    id: "scissors", name: "Scissors Tool", icon: "scissors", key: "C", cursor: cursor("scissors", 10, 10), draw: function () { drawAnchors(); },
    click: function (ev) {
        const p = nearestPath(ev, 8);
        if (!p) { message(T("Scissors"), T("Click on the outline of a path to cut it.")); return; }
        const r = scissors(app.tab.doc, p.n, p.q.sub, p.q.seg, p.q.t);
        if (!r) { message(T("Scissors"), T("The end of an open path cannot be cut.")); return; }
        const l = r[r.length - 1];
        setSel(r);
        setPick(l, ["0:0"], true);
        commit(T("Scissors"));
    }
});
tool({
    id: "knife", name: "Knife Tool", icon: "knife", key: "", cursor: cursor("knife", 3, 14),
    down: start, fine: more, drag: function (ev) { if (ev.alt) { trail = [trail[0], { x: ev.x, y: ev.y }]; } else { more(ev); } },
    drop: function () {
        let t = trail;
        trail = null;
        if (t.length < 2) { return; }
        const s = fitSub(t, px(1), { corner: 60, reach: px(8) }), line = [];
        // the cut follows the smoothed line
        segsOf(s).forEach(function (g, i) { const straight = !hasOut(s.pts[i]) && !hasIn(s.pts[i + 1]), k = straight ? 1 : 10; for (let j = i ? 1 : 0; j <= k; j++) { const u = j / k, a = 1 - u; line.push({ x: a * a * a * g[0] + 3 * a * a * u * g[2] + 3 * a * u * u * g[4] + u * u * u * g[6], y: a * a * a * g[1] + 3 * a * a * u * g[3] + 3 * a * u * u * g[5] + u * u * u * g[7] }); } });
        t = line;
        const made = [], list = sel().length ? leaves(sel()) : leaves(scope());
        list.forEach(function (n) { if (n.type !== "path" || !usable(n)) { return; } const r = knife(app.tab.doc, n, t); if (r) { replace([n], r); made.push.apply(made, r); } });
        if (!made.length) { return; }
        setSel(made);
        commit(T("Knife"));
    },
    click: function () { trail = null; },
    cancel: function () { trail = null; return false; },
    draw: function () { showTrail("#e8554d", px(1.2)); }
});

/* ---------- width tool ---------- */

let wide = null;
function spotOf(ev) {
    let best = null;
    const n = hit(ev.x, ev.y, px(6));
    openPaths().concat(n && n.type === "path" ? [n] : []).forEach(function (p) {
        if (!p.stroke || !(p.sw > 0)) { return; }
        const q = nearestOnSubs(p.subs, ev.x, ev.y, Math.max(px(8), p.sw));
        if (q && (!best || q.d < best.q.d)) { best = { n: p, q: q }; }
    });
    if (!best) { return null; }
    const s = best.n.subs[best.q.sub], segs = segsOf(s), total = subLength(s) || 1;
    let l = 0;
    for (let i = 0; i < best.q.seg; i++) { l += segLength(segs[i]); }
    best.u = (l + segLength(segs[best.q.seg], 0, best.q.t)) / total;
    return best;
}
function widths(n) { if (Array.isArray(n.prof)) { return n.prof.map(function (p) { return { u: p.u, w: p.w }; }); } const f = profileFn(n.prof); if (!f) { return [{ u: 0, w: 1 }, { u: 1, w: 1 }]; } const l = []; for (let i = 0; i <= 8; i++) { l.push({ u: i / 8, w: Math.round(f(i / 8) * 1000) / 1000 }); } return l; }
tool({
    id: "width", name: "Width Tool", icon: "width", key: "Shift+W", cursor: "crosshair",
    down: function (ev) { wide = spotOf(ev); if (wide) { wide.f = freeze([wide.n]); const l = widths(wide.n), near = l.findIndex(function (p) { return Math.abs(p.u - wide.u) < 0.02; }); wide.base = near >= 0 ? l[near] : null; wide.was = profileAt(wide.n, wide.u); setSel([wide.n]); } },
    drag: function (ev) {
        if (!wide) { return; }
        wide.f.back();
        const n = wide.n, l = widths(n).filter(function (p) { return !wide.base || p.u !== wide.base.u; }), d = Math.hypot(ev.x - wide.q.x, ev.y - wide.q.y);
        const w = Math.max(0, d * 2 / n.sw), u = wide.base ? wide.base.u : wide.u;
        l.push({ u: u, w: Math.round(Math.min(w, 200) * 1000) / 1000 });
        l.sort(function (a, b) { return a.u - b.u; });
        n.prof = l;
        delete n.nib;
        wide.now = w * n.sw;
        touch(n);
        live();
    },
    drop: function () { if (wide) { wide = null; commit(T("Width")); } },
    dbl: function (ev) {
        const p = spotOf(ev);
        if (!p) { return; }
        const l = widths(p.n), near = l.findIndex(function (q) { return Math.abs(q.u - p.u) < 0.03; });
        form(T("Width"), [{ key: "w", label: T("Width"), type: "len", value: profileAt(p.n, p.u) * p.n.sw, min: 0 }].concat(near > 0 && near < l.length - 1 ? [{ key: "del", label: T("Remove this width point"), type: "check", value: false }] : []), function (v) {
            const u = near >= 0 ? l[near].u : p.u, r = l.filter(function (q) { return q.u !== u; });
            if (!v.del) { r.push({ u: u, w: v.w / p.n.sw }); }
            p.n.prof = r.sort(function (a, b) { return a.u - b.u; });
            touch(p.n);
            commit(T("Width"));
        });
    },
    cancel: function () { if (wide) { wide.f.back(); wide = null; live(); return true; } return false; },
    draw: function (c) {
        const ev = lastHover();
        openPaths().forEach(function (n) {
            if (!Array.isArray(n.prof) || !n.stroke) { return; }
            const s = n.subs[0], total = subLength(s);
            n.prof.forEach(function (p) { const q = pointAtLength(s, p.u * total); if (q) { bar(c, q, p.w * n.sw / 2, "#4f80ff"); } });
        });
        const p = wide || (ev && spotOf(ev));
        if (!p) { return; }
        const q = pointAtLength(p.n.subs[p.q.sub], p.u * subLength(p.n.subs[p.q.sub]));
        if (q) { bar(c, q, (wide && wide.now !== undefined ? wide.now : profileAt(p.n, p.u) * p.n.sw) / 2, "#ff8a00"); if (ev && wide && wide.now !== undefined) { const t = T("Width") + ": " + fmt(wide.now, 2); c.font = "11px 'Segoe UI', Arial"; c.fillStyle = "#222"; c.fillRect(ev.sx + 12, ev.sy + 12, c.measureText(t).width + 10, 19); c.fillStyle = "#fff"; c.fillText(t, ev.sx + 17, ev.sy + 26); } }
    }
});
function profileAt(n, u) { const f = profileFn(n.prof); return f ? f(u) : 1; }
function bar(c, q, r, color) {
    const a = toScreen(q.x - q.ty * r, q.y + q.tx * r), b = toScreen(q.x + q.ty * r, q.y - q.tx * r), m = toScreen(q.x, q.y);
    c.strokeStyle = color; c.lineWidth = 1; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
    [a, b, m].forEach(function (p) { c.beginPath(); c.arc(p.x, p.y, 3, 0, 7); c.fillStyle = p === m ? "#fff" : color; c.fill(); c.stroke(); });
}

