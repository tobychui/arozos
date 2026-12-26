/*
    Vector Studio - picking objects: selection, direct selection, group
    selection, magic wand and lasso
*/

import { app, sel, setSel, toggleSel, freeze, live, commit, emit, T, doc } from "../state.js";
import { toScreen, px, hit, whole, inFrame, square, dot, lineTo, overlay, colorOf } from "../stage.js";
import { cursor } from "../icons.js";
import { form } from "../ui.js";
import * as snap from "../snap.js";
import { touch, walk, isWithin, usable, bounds, leaves } from "../../core/model.js";
import { hasIn, hasOut, nearestOnSubs, segAt, inBox, insideSubs, polySub, movePt } from "../../core/geom.js";
import { rgbOf } from "../../core/color.js";
import { tool, setTool, remember } from "./kit.js";
import { grip, gripCursor, drawFrame, startScale, startTurn, startMove, moveDialog } from "./xform.js";

let job = null, band = null;

function boxOfDrag(ev) { return { x0: Math.min(ev.from.x, ev.x), y0: Math.min(ev.from.y, ev.y), x1: Math.max(ev.from.x, ev.x), y1: Math.max(ev.from.y, ev.y) }; }
export function drawBand(b) {
    if (!b) { return; }
    const p = toScreen(b.x0, b.y0), q = toScreen(b.x1, b.y1), c = overlay();
    c.setLineDash([3, 2]);
    c.strokeStyle = "#e6e6e6";
    c.strokeRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(q.x - p.x), Math.round(q.y - p.y));
    c.lineDashOffset = 2.5;
    c.strokeStyle = "#333";
    c.strokeRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(q.x - p.x), Math.round(q.y - p.y));
    c.setLineDash([]);
}

/* ---------- isolation ---------- */

export function isolate(n) {
    const t = app.tab;
    t.iso = n && (n.type === "group" || n.type === "layer") ? n : null;
    setSel([]);
    emit("view");
    emit("iso");
}
export function isoUp() { const t = app.tab, p = t.iso && t.iso._p; isolate(p && p.type === "group" ? p : null); }

/* ---------- selection tool ---------- */

tool({
    id: "select", name: "Selection Tool", icon: "select", key: "V", cursor: cursor("select", 6, 3),
    pointer: function (ev) {
        if (!ev || !app.tab) { return this.cursor; }
        const g = app.prefs.box && grip(ev);
        if (g) { return gripCursor(g); }
        return this.cursor;
    },
    setup: moveDialog,
    down: function (ev) {
        job = null;
        this.g = app.prefs.box ? grip(ev) : null;
        this.fresh = false;
        if (this.g) { return; }
        const leaf = hit(ev.x, ev.y), n = leaf && whole(leaf);
        this.n = n;
        if (!n) { return; }
        const was = sel().some(function (s) { return isWithin(n, s) || s === n; });
        if (ev.shift) { if (!was) { toggleSel(n); this.fresh = true; } return; }
        if (!was) { setSel([n]); this.fresh = true; }
    },
    click: function (ev) {
        if (this.g) { return; }
        if (!this.n) { if (!ev.shift) { setSel([]); } return; }
        if (ev.shift && !this.fresh) { toggleSel(this.n); return; }
        // a click on one of several selected objects picks that one
        if (!ev.shift && !this.fresh && sel().length > 1) { setSel([this.n]); }
    },
    drag: function (ev) {
        if (!job) {
            if (this.g) { job = this.g.turn ? startTurn(ev.from) : startScale(this.g); }
            else if (this.n && sel().length) { job = startMove(ev.from); }
            else { job = "band"; }
        }
        if (job === "band") { band = boxOfDrag(ev); return; }
        job.move(ev);
    },
    drop: function (ev) {
        if (job === "band") {
            const l = inFrame(boxOfDrag(ev), false);
            band = null;
            setSel(ev.shift ? sel().filter(function (n) { return !l.includes(n); }).concat(l.filter(function (n) { return !sel().includes(n); })) : l);
        } else if (job) { job.end(ev); }
        job = null;
    },
    dbl: function (ev) {
        const leaf = hit(ev.x, ev.y), n = leaf && whole(leaf);
        if (!leaf) { if (app.tab.iso) { isoUp(); } return; }
        if (n.type === "group") { isolate(n); setSel([whole(leaf)]); return; }
        if (n.type === "text") { setTool("type"); app.tool.edit(n, ev); return; }
        if (n.type === "path") { setSel([n]); setTool("direct"); }
    },
    cancel: function () { if (job && job !== "band") { job.stop(); job = null; return true; } job = null; band = null; return false; },
    draw: function () { if (app.prefs.box) { drawFrame(); } drawBand(band); if (job && job.draw) { job.draw(); } }
});

/* ---------- anchors ---------- */

export function picks() {
    const out = [];
    if (app.tab) { app.tab.pts.forEach(function (set, n) { set.forEach(function (k) { const a = k.split(":"), s = n.subs[+a[0]], p = s && s.pts[+a[1]]; if (p) { out.push({ n: n, si: +a[0], i: +a[1], p: p, s: s }); } }); }); }
    return out;
}
export function setPick(n, keys2, more) {
    const t = app.tab, m = more ? t.pts : new Map();
    m.set(n, new Set(more && m.has(n) ? Array.from(m.get(n)).concat(keys2) : keys2));
    t.pts = m;
    if (!sel().some(function (s) { return isWithin(n, s); })) { setSel((more ? sel() : []).concat([n]), true); } else { emit("sel"); }
}
export function dropPicks() { if (app.tab) { app.tab.pts = new Map(); emit("sel"); } }
export function isPicked(n, si, i) { const s = app.tab.pts.get(n); return !!s && s.has(si + ":" + i); }

// paths whose anchors show
export function openPaths() { return leaves(sel()).filter(function (n) { return n.type === "path" && usable(n); }); }

// handles show on chosen anchors and on the sides next to them
export function shownHandles(n) {
    const out = [];
    n.subs.forEach(function (s, si) {
        const c = s.pts.length;
        s.pts.forEach(function (p, i) {
            const me = isPicked(n, si, i), before = (i > 0 || s.closed) && isPicked(n, si, (i - 1 + c) % c), after = (i < c - 1 || s.closed) && isPicked(n, si, (i + 1) % c);
            if ((me || before) && hasIn(p)) { out.push({ n: n, si: si, i: i, p: p, side: "i" }); }
            if ((me || after) && hasOut(p)) { out.push({ n: n, si: si, i: i, p: p, side: "o" }); }
        });
    });
    return out;
}
export function drawAnchors(list) {
    (list || openPaths()).forEach(function (n) {
        const color = colorOf(n);
        shownHandles(n).forEach(function (h) {
            const a = toScreen(h.p.x, h.p.y), b = h.side === "i" ? toScreen(h.p.ix, h.p.iy) : toScreen(h.p.ox, h.p.oy);
            lineTo(a, b, color);
            dot(b.x, b.y, 3, color);
        });
        let count = 0;
        n.subs.forEach(function (s, si) { s.pts.forEach(function (p, i) { if (count++ > 6000) { return; } const a = toScreen(p.x, p.y); if (isPicked(n, si, i)) { square(a.x, a.y, 3, color, color); } else { square(a.x, a.y, 2.5, "#fff", color); } }); });
    });
}

// what of the shown paths lies under the pointer
export function anchorAt(ev, list, tol) {
    const t = px(tol || 6);
    let best = null, bd = t;
    (list || openPaths()).forEach(function (n) {
        if (!list) { shownHandles(n).forEach(function (h) { const x = h.side === "i" ? h.p.ix : h.p.ox, y = h.side === "i" ? h.p.iy : h.p.oy, d = Math.hypot(x - ev.x, y - ev.y); if (d < bd) { bd = d; best = Object.assign({ kind: "handle" }, h); } }); }
        n.subs.forEach(function (s, si) { s.pts.forEach(function (p, i) { const d = Math.hypot(p.x - ev.x, p.y - ev.y); if (d < bd * 0.999 || (d < bd + 1e-9 && best && best.kind === "handle")) { bd = d; best = { kind: "anchor", n: n, si: si, i: i, p: p }; } }); });
    });
    return best;
}

export function moveHandle(p, side, x, y, broken) {
    const o = side === "i" ? "o" : "i";
    p[side + "x"] = x;
    p[side + "y"] = y;
    if (p.s && !broken) {
        // the other handle keeps its length and stays in line
        const l = Math.hypot(p[o + "x"] - p.x, p[o + "y"] - p.y), d = Math.hypot(x - p.x, y - p.y);
        if (l > 1e-9 && d > 1e-9) { p[o + "x"] = p.x - (x - p.x) / d * l; p[o + "y"] = p.y - (y - p.y) / d * l; }
    } else if (broken) { p.s = 0; }
}

/* ---------- direct selection ---------- */

const direct = {
    id: "direct", name: "Direct Selection Tool", icon: "direct", key: "A", cursor: cursor("direct", 6, 4),
    pointer: function (ev) { const a = ev && app.tab && anchorAt(ev); return a ? cursor("direct", 6, 4, "solidp") : cursor("direct", 6, 4); },
    down: function (ev) {
        job = null;
        this.what = null;
        const a = anchorAt(ev);
        if (a) {
            this.what = a;
            if (a.kind === "anchor") {
                const on = isPicked(a.n, a.si, a.i), key = a.si + ":" + a.i;
                this.late = null;
                if (ev.shift) { if (on) { this.late = key; } else { setPick(a.n, [key], true); } } else if (!on) { setPick(a.n, [key]); }
            }
            return;
        }
        const leaf = hit(ev.x, ev.y);
        if (!leaf) { return; }
        if (ev.alt) { this.what = { kind: "object", n: leaf }; setSel(ev.shift ? sel().concat([whole(leaf)]) : [whole(leaf)]); allPoints(); return; }
        const near = leaf.type === "path" && nearestOnSubs(leaf.subs, ev.x, ev.y, px(4));
        if (near) {
            const s = leaf.subs[near.sub], b = (near.seg + 1) % s.pts.length;
            this.what = { kind: "segment", n: leaf, si: near.sub, seg: near.seg, t: near.t };
            if (!isPicked(leaf, near.sub, near.seg) || !isPicked(leaf, near.sub, b)) { setPick(leaf, ev.shift ? [near.sub + ":" + near.seg, near.sub + ":" + b] : [], ev.shift); }
            return;
        }
        // the middle of a filled shape: all of its anchors
        this.what = { kind: "object", n: leaf };
        if (leaf.type === "path") { const l = []; leaf.subs.forEach(function (s, si) { s.pts.forEach(function (p, i) { l.push(si + ":" + i); }); }); if (!l.every(function (k) { return app.tab.pts.has(leaf) && app.tab.pts.get(leaf).has(k); })) { setPick(leaf, l, ev.shift); } }
        else if (!sel().includes(leaf)) { setSel(ev.shift ? sel().concat([leaf]) : [leaf]); }
    },
    click: function (ev) {
        const w = this.what;
        if (!w) { if (!ev.shift) { setSel([]); } return; }
        if (w.kind === "anchor" && this.late) { app.tab.pts.get(w.n).delete(this.late); emit("sel"); }
    },
    drag: function (ev) {
        const w = this.what;
        if (!w) { band = boxOfDrag(ev); return; }
        if (!job) { job = this.begin(w, ev); }
        job.move(ev);
    },
    begin: function (w, ev) {
        const from = ev.from;
        if (w.kind === "handle") {
            const f = freeze([w.n]), side = w.side;
            snap.begin([]);
            return {
                move: function (e) {
                    f.back();
                    const p = w.n.subs[w.si].pts[w.i], q = snap.point(e.x, e.y, { shift: e.shift, from: p });
                    moveHandle(p, side, q.x, q.y, e.alt);
                    touch(w.n);
                    live();
                },
                end: function () { snap.end(); commit(T("Move Handle")); }, stop: function () { snap.end(); f.back(); live(); }, draw: snap.draw
            };
        }
        if (w.kind === "segment") {
            const s = w.n.subs[w.si], g = segAt(s, w.seg), curved = hasOut(s.pts[w.seg]) || hasIn(s.pts[(w.seg + 1) % s.pts.length]);
            if (curved) {
                const f = freeze([w.n]), t = Math.max(0.1, Math.min(0.9, w.t));
                return {
                    move: function (e) {
                        f.back();
                        // pull both handles so that the grabbed place follows the pointer
                        const S = w.n.subs[w.si], a = S.pts[w.seg], b = S.pts[(w.seg + 1) % S.pts.length], k1 = 3 * (1 - t) * (1 - t) * t, k2 = 3 * (1 - t) * t * t, d = k1 * k1 + k2 * k2;
                        const dx = e.x - from.x, dy = e.y - from.y;
                        const o = [g[2] + dx * k1 / d, g[3] + dy * k1 / d], i = [g[4] + dx * k2 / d, g[5] + dy * k2 / d];
                        moveHandle(a, "o", o[0], o[1]);
                        moveHandle(b, "i", i[0], i[1]);
                        touch(w.n);
                        live();
                    },
                    end: function () { commit(T("Reshape Segment")); }, stop: function () { f.back(); live(); }
                };
            }
            const b = (w.seg + 1) % s.pts.length;
            if (!isPicked(w.n, w.si, w.seg) || !isPicked(w.n, w.si, b)) { setPick(w.n, [w.si + ":" + w.seg, w.si + ":" + b]); }
        }
        // chosen anchors move together; without any, whole objects do
        const list = picks();
        if (!list.length || list.length === leaves(sel()).reduce(function (c, n) { return c + (n.type === "path" ? n.subs.reduce(function (x, s) { return x + s.pts.length; }, 0) : 1e9); }, 0)) { return startMove(from); }
        const nodes = Array.from(new Set(list.map(function (p) { return p.n; }))), f = freeze(nodes), ref = w.kind === "anchor" ? { x: w.p.x, y: w.p.y } : null;
        snap.begin(nodes);
        // its own other anchors are good places to line up with
        const own = [];
        nodes.forEach(function (n) { n.subs.forEach(function (s, si) { s.pts.forEach(function (p, i) { if (!isPicked(n, si, i)) { own.push({ x: p.x, y: p.y }); } }); }); });
        let last = null;
        return {
            move: function (e) {
                let dx = e.x - from.x, dy = e.y - from.y;
                if (ref) { const q = snap.point(ref.x + dx, ref.y + dy, { own: own, shift: e.shift, from: ref }); dx = q.x - ref.x; dy = q.y - ref.y; } else if (e.shift) { const q = snap.hold({ x: 0, y: 0 }, dx, dy); dx = q.x; dy = q.y; }
                f.back();
                picks().forEach(function (k) { movePt(k.p, dx, dy); });
                nodes.forEach(touch);
                last = { dx: dx, dy: dy, ev: e };
                live();
            },
            end: function () { snap.end(); commit(T("Move Anchor")); }, stop: function () { snap.end(); f.back(); live(); },
            draw: function () { snap.draw(); if (last && app.prefs.smart) { snap.moveTag(last.ev, last.dx, last.dy); } }
        };
    },
    drop: function (ev) {
        if (job) { job.end(ev); job = null; return; }
        if (!band) { return; }
        const b = band, list = inFrame(b, true), m = ev.shift ? app.tab.pts : new Map();
        band = null;
        const paths = [];
        list.forEach(function (n) {
            paths.push(n);
            if (n.type !== "path") { return; }
            const s = m.get(n) || new Set();
            n.subs.forEach(function (q, si) { q.pts.forEach(function (p, i) { if (inBox(b, p.x, p.y, 0)) { s.add(si + ":" + i); } }); });
            m.set(n, s);
        });
        app.tab.pts = m;
        setSel(ev.shift ? sel().concat(paths) : paths, true);
    },
    dbl: function (ev) { const leaf = hit(ev.x, ev.y); if (leaf && leaf.type === "text") { setTool("type"); app.tool.edit(leaf, ev); } else if (!leaf && app.tab.iso) { isoUp(); } },
    cancel: function () { band = null; if (job) { job.stop(); job = null; return true; } return false; },
    draw: function () { drawAnchors(); drawBand(band); if (job && job.draw) { job.draw(); } }
};
tool(direct);

function allPoints() { const m = new Map(); openPaths().forEach(function (n) { const s = new Set(); n.subs.forEach(function (q, si) { q.pts.forEach(function (p, i) { s.add(si + ":" + i); }); }); m.set(n, s); }); app.tab.pts = m; emit("sel"); }

// each click on the same object takes one more group around it
tool({
    id: "group", name: "Group Selection Tool", icon: "group", key: "", cursor: cursor("group", 5, 4),
    down: function (ev) {
        job = null;
        const leaf = hit(ev.x, ev.y);
        this.n = leaf;
        if (!leaf) { return; }
        let n = leaf;
        const now = sel().find(function (s) { return isWithin(leaf, s); });
        if (now && now._p.type === "group") { this.up = now._p; } else { this.up = null; }
        if (!now) { setSel(ev.shift ? sel().concat([n]) : [n]); this.up = null; }
    },
    click: function (ev) { if (!this.n) { if (!ev.shift) { setSel([]); } } else if (this.up) { setSel(ev.shift ? sel().concat([this.up]) : [this.up]); } },
    drag: function (ev) { if (!job) { job = this.n ? startMove(ev.from) : "band"; } if (job === "band") { band = boxOfDrag(ev); } else { job.move(ev); } },
    drop: function (ev) { if (job === "band") { const l = inFrame(band, true); band = null; setSel(ev.shift ? sel().concat(l) : l); } else if (job) { job.end(ev); } job = null; },
    cancel: function () { band = null; if (job && job !== "band") { job.stop(); job = null; return true; } job = null; return false; },
    draw: function () { drawAnchors(); drawBand(band); if (job && job.draw) { job.draw(); } }
});

/* ---------- magic wand ---------- */

function apart(a, b) {
    if (!a || !b) { return a || b ? 999 : 0; }
    if (a.t !== b.t) { return 999; }
    if (a.t !== "solid") { return JSON.stringify(a.stops) === JSON.stringify(b.stops) ? 0 : 999; }
    const p = rgbOf(a.c), q = rgbOf(b.c);
    return Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));
}
// objects like one of the given ones: by fill, stroke, weight, opacity, blend
export function alike(refs, by, tol) {
    const out = [];
    walk(app.tab.iso || doc().root, function (n) {
        if (n.hidden || n.locked) { return false; }
        if (n.children) { return true; }
        const ok = refs.some(function (r) {
            return (!by.fill || apart(r.fill, n.fill) <= tol) && (!by.stroke || apart(r.sw > 0 ? r.stroke : null, n.sw > 0 ? n.stroke : null) <= tol) &&
                (!by.sw || Math.abs((r.stroke ? r.sw : 0) - (n.stroke ? n.sw : 0)) < 0.01) && (!by.opacity || Math.abs((r.opacity === undefined ? 1 : r.opacity) - (n.opacity === undefined ? 1 : n.opacity)) < 0.005) &&
                (!by.blend || (r.blend || "normal") === (n.blend || "normal")) && (!by.type || r.type === n.type) && (!by.fx || JSON.stringify(r.fx || []) === JSON.stringify(n.fx || []));
        });
        if (ok) { out.push(n); }
        return true;
    });
    return out;
}
tool({
    id: "wand", name: "Magic Wand Tool", icon: "wand", key: "Y", cursor: cursor("wand", 14, 8),
    setup: function () {
        const w = app.prefs.wand || { fill: true, stroke: false, sw: false, opacity: false, blend: false, tol: 20 };
        form(T("Magic Wand"), [{ key: "tol", label: T("Tolerance"), value: w.tol, min: 0, max: 255 }, { key: "fill", label: T("Fill Color"), type: "check", value: w.fill }, { key: "stroke", label: T("Stroke Color"), type: "check", value: w.stroke }, { key: "sw", label: T("Stroke Weight"), type: "check", value: w.sw }, { key: "opacity", label: T("Opacity"), type: "check", value: w.opacity }, { key: "blend", label: T("Blending Mode"), type: "check", value: w.blend }],
            function (v) { remember("wand", Object.assign({}, v)); });
    },
    click: function (ev) {
        const n = hit(ev.x, ev.y), w = app.prefs.wand || { fill: true, tol: 20 };
        if (!n) { if (!ev.shift && !ev.alt) { setSel([]); } return; }
        const l = alike([n], w, w.tol);
        setSel(ev.alt ? sel().filter(function (s) { return !l.includes(s); }) : ev.shift ? sel().concat(l) : l);
    }
});

/* ---------- lasso ---------- */

let rope = null;
tool({
    id: "lasso", name: "Lasso Tool", icon: "lasso", key: "Q", cursor: cursor("lasso", 7, 17),
    down: function (ev) { rope = [{ x: ev.x, y: ev.y }]; },
    fine: function (ev) { rope.push({ x: ev.x, y: ev.y }); },
    drag: function (ev) { rope.push({ x: ev.x, y: ev.y }); },
    drop: function (ev) {
        const area = [polySub(rope, true)], m = ev.shift || ev.alt ? app.tab.pts : new Map(), found = [];
        rope = null;
        walk(app.tab.iso || doc().root, function (n) {
            if (n.hidden || n.locked) { return false; }
            if (n.type === "path") {
                const s = m.get(n) || new Set();
                let any = false;
                n.subs.forEach(function (q, si) { q.pts.forEach(function (p, i) { if (insideSubs(area, "nonzero", p.x, p.y)) { any = true; if (ev.alt) { s.delete(si + ":" + i); } else { s.add(si + ":" + i); } } }); });
                if (any) { m.set(n, s); if (!ev.alt) { found.push(n); } }
            } else if (!n.children) { const b = bounds(n); if (insideSubs(area, "nonzero", (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2)) { found.push(n); } }
            return true;
        });
        app.tab.pts = m;
        setSel(ev.shift || ev.alt ? sel().concat(found) : found, true);
    },
    click: function () { rope = null; setSel([]); },
    cancel: function () { rope = null; return false; },
    draw: function (c) {
        drawAnchors();
        if (!rope) { return; }
        c.beginPath();
        rope.forEach(function (p, i) { const s = toScreen(p.x, p.y); if (i) { c.lineTo(s.x, s.y); } else { c.moveTo(s.x, s.y); } });
        c.strokeStyle = "#fff"; c.lineWidth = 2; c.stroke();
        c.strokeStyle = "#333"; c.lineWidth = 1; c.stroke();
    }
});
