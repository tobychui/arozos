/*
    Photo Studio - tools that lay paint: brush, pencil, eraser and the like

    paintTool() is the base of every tool with a brush, the retouching tools
    too. While the button is down the stroke is worked into a copy of the
    layer once per frame and shown with live(); letting go makes it a step.
*/

import { app, T, now, live, commit, opt, setOpt } from "../state.js";
import { tool, tools } from "../bars.js";
import { iconBtn, form } from "../ui.js";
import { active } from "../paths.js";
import { flatten } from "../../core/path.js";
import { num, yes, mode, choice, kinds, flag } from "./kit.js";
import { brushOpt, brushButton } from "../brushes.js";
import { Stroke, compose, brush, dab } from "../../core/brush.js";
import { Raster, union, meet } from "../../core/raster.js";
import { find } from "../../core/model.js";
import { toHsb, fromHsb } from "../../core/color.js";
import { fail } from "../commands.js";
import * as O from "../ops.js";

let S = null;
export const gray = function (c) { return Math.round(0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]); };
/*
    paintTool(id, { name, icon, def, label, begin(s, p), over(s) -> options of
    compose, dabs: o => function(x, y, d, p) or null, done(s), bar(b, get), ... })
    s = { st, t (target), o, buf, stroke, base, live, box, fg, bg }
*/
export function paintTool(id, d) {
    const get = function () { return brushOpt(id, d.def); };
    const start = function (p) {
        if (d.ready && d.ready(p) === false) { return false; }
        const st = now(), t = O.target(st, { again: null }), o = get();
        S = { id: id, st: st, t: t, o: o, base: t.r, live: t.r, box: null, new: null, p: p, last: p, fg: app.fg.slice(), bg: app.bg.slice(), erase: false };
        if (d.begin && d.begin(S, p) === false) { S = null; return false; }
        const s = S;
        s.stroke = new Stroke(d.brush ? d.brush(o) : o.b, { flow: d.hasFlow === false ? 1 : o.flow / 100, fg: s.fg, bg: s.bg, hardEdge: d.hardEdge && d.hardEdge(o), onDab: d.dab ? function (x, y, q, pp) { return d.dab(s, x, y, q, pp); } : null });
        s.over = Object.assign({ color: t.ch === 1 ? null : s.fg, gray: t.ch === 1 ? gray(s.fg) : undefined, op: o.op / 100, mode: o.mode, lock: t.lock, sel: t.kind === "quick" ? null : st.sel, dx: t.x, dy: t.y, chan: t.chan, wet: o.b.wet }, d.over ? d.over(s) : null);
        if (t.kind === "quick" && s.over.gray !== undefined) { s.over.gray = gray(s.fg); }
        s.ends = {};
        return true;
    };
    const add = function (p) { const s = S, q = s.stroke.add(p.x - s.t.x, p.y - s.t.y, p.pr, p.tilt || 0); s.new = union(s.new, q); };
    const lay = function () {
        const s = S;
        if (!s) { return; }
        s.wait = 0;
        if (s.new) {
            const c = O.canvasBox(s.st), b = meet(s.new, { x: c.x - s.t.x, y: c.y - s.t.y, w: c.w, h: c.h });
            s.box = union(s.box, s.new);
            s.new = null;
            if (b) { s.live = d.work ? d.work(s, b) : compose(s.base, s.live, s.stroke.buf, b, Object.assign({ tint: s.stroke.tint }, s.over)); live(s.t.set(s.live)); }
        }
    };
    const spray = function () { if (!S) { return; } if (S.o.air && d.hasFlow !== false && performance.now() - S.when > 60) { S.new = union(S.new, S.stroke.put({ x: S.last.x - S.t.x, y: S.last.y - S.t.y, p: S.last.pr, t: 0 }, S.stroke.dir || 0)); lay(); } S.timer = setTimeout(spray, 60); };
    const fixed = function (p) {
        // Shift keeps to the level or upright line through the start
        if (!p.shift || !S || S.line) { if (S) { S.axis = null; } return p; }
        if (!S.axis) { const dx = Math.abs(p.sx - S.p.sx), dy = Math.abs(p.sy - S.p.sy); if (Math.max(dx, dy) < 4) { return S.p; } S.axis = dx > dy ? "x" : "y"; }
        return Object.assign({}, p, S.axis === "x" ? { y: S.p.y } : { x: S.p.x });
    };
    const last = {};
    const t = tool(Object.assign({
        id: id, name: d.name, icon: d.icon, opts: get, hasFlow: d.hasFlow !== false, modes: true, strength: "op", hint: d.hint,
        ring: function () { const b = get().b; return { size: b.size, hard: b.hard, round: b.round, angle: b.angle, tip: b.tip, box: d.boxed && d.boxed(get()) }; },
        resize: function (s, h) { const o = get(); o.b.size = Math.max(1, Math.min(5000, s)); if (h !== undefined) { o.b.hard = Math.max(0, Math.min(100, h)); } setOpt(o, "b", o.b); },
        fine: true, temp: d.pick === false ? null : function (k) { return k.ctrl ? "move" : k.alt ? "pick" : null; },
        cursor: "none",
        down: function (p) {
            const l = last[app.tab.id], line = p.shift && l && l.id === (now().active[0] || 0);
            try { if (!start(p)) { return; } } catch (err) { S = null; throw err; }
            S.when = performance.now();
            if (line) { S.line = true; S.stroke.b = Object.assign({}, S.stroke.b, { smooth: false }); add(Object.assign({}, p, { x: l.x, y: l.y })); add(p); S.new = union(S.new, S.stroke.end()); } else { add(p); }
            lay();
            spray();
        },
        move: function (p, e, pts) { if (!S) { return; } S.when = performance.now(); if (S.line && Math.hypot(p.sx - S.p.sx, p.sy - S.p.sy) < 4) { return; } S.line = false; pts.forEach(function (q) { const f = fixed(q); add(f); S.last = f; }); if (!S.wait) { S.wait = requestAnimationFrame(lay); } },
        up: function () {
            const s = S;
            if (!s) { return; }
            clearTimeout(s.timer);
            cancelAnimationFrame(s.wait);
            if (!s.line) { s.new = union(s.new, s.stroke.end()); }
            lay();
            S = null;
            last[app.tab.id] = { x: s.last.x, y: s.last.y, id: now().active[0] || 0 };
            if (d.done) { d.done(s); return; }
            if (s.box && s.live !== s.base) { app.tab.fade = { st: s.st, label: d.label || d.name.replace(" Tool", "") }; commit(d.label || d.name.replace(" Tool", ""), s.t.set(s.live)); } else { live(null); }
        },
        abort: function () { if (S) { clearTimeout(S.timer); cancelAnimationFrame(S.wait); S = null; live(null); } }
    }, d.more));
    t.bar = function (b) { d.bar(b, get); };
    // the whole of a path at once; sim lets the pressure rise and fall
    t.along = function (lines, sim, label) {
        const pt = function (q, pr) { return { x: q[0], y: q[1], sx: 0, sy: 0, pr: pr, tilt: 0, alt: false, shift: false, ctrl: false }; };
        lines = lines.filter(function (l) { return l.length > 1; });
        if (!lines.length || !start(pt(lines[0][0], 1))) { return; }
        S.line = true;
        S.stroke.b = Object.assign({}, S.stroke.b, { smooth: false });
        lines.forEach(function (l) {
            let len = 0, at = 0;
            const d1 = function (i) { return Math.hypot(l[i][0] - l[i - 1][0], l[i][1] - l[i - 1][1]); };
            for (let i = 1; i < l.length; i++) { len += d1(i); }
            S.stroke.last = null; S.stroke.left = 0; S.stroke.first = undefined;
            l.forEach(function (q, i) { if (i) { at += d1(i); } add(pt(q, sim ? Math.sin(Math.PI * Math.min(1, at / (len || 1))) : 1)); });
            S.new = union(S.new, S.stroke.end());
        });
        lay();
        const s = S;
        S = null;
        if (d.done) { d.done(s); return; }
        if (s.box) { commit(label, s.t.set(s.live)); } else { live(null); }
    };
    return t;
}
export const current = function () { return S; };
const strengths = function (b, get, o) {
    o = o || {};
    num(b, get, "op", { label: o.op || "Opacity:", min: 1, max: 100, unit: "%", width: 44 });
    if (o.press !== false) { pressure(b, get, "opBy", "Always use pressure for opacity"); }
    if (o.flow !== false) { b.sep(); num(b, get, "flow", { label: "Flow:", min: 1, max: 100, unit: "%", width: 44 }); flag(b, get, "air", "airbrush", "Enable airbrush-style build-up effects"); }
    if (o.press !== false) { b.sep(); const n = iconBtn("pressize", T("Always use pressure for size"), function () { const q = get(), s = q.b.shape, on = s.on && s.sizeBy === "pressure"; q.b = Object.assign({}, q.b, { shape: Object.assign({}, s, { on: !on, sizeBy: on ? "off" : "pressure" }) }); setOpt(q, "b", q.b); }); b.add(n); b.fresh(function () { const s = get().b.shape; n.classList.toggle("on", s.on && s.sizeBy === "pressure"); }); }
};
function pressure(b, get, k, title) { const n = iconBtn("presop", T(title), function () { const q = get(), f = q.b.flowing, on = f.on && f[k] === "pressure"; q.b = Object.assign({}, q.b, { flowing: Object.assign({}, f, { on: !on, [k]: on ? "off" : "pressure" }) }); setOpt(q, "b", q.b); }); b.add(n); b.fresh(function () { const f = get().b.flowing; n.classList.toggle("on", f.on && f[k] === "pressure"); }); }
export { strengths };
// Stroke Path: quick takes the tool in use, or the brush
export function strokePathDialog(quick) {
    const st = now(), a = active(st), all = tools(), list = Object.keys(all).filter(function (k) { return all[k].along; });
    if (!a) { return; }
    const go = function (id, sim) { all[id].along(a.subs.map(function (s) { return flatten(s, 12); }), sim, "Stroke Path"); }, cur = app.tool && app.tool.along ? app.tool.id : "brush";
    if (quick) { go(cur, false); return; }
    form(T("Stroke Path"), [{ key: "tool", label: T("Tool:"), type: "pick", value: cur, options: list.map(function (k) { return [k, T(all[k].name)]; }) }, { key: "sim", label: T("Simulate Pressure"), type: "check", value: false }], function (v) { go(v.tool, v.sim); });
}

/* ---------- brush, pencil, eraser ---------- */

paintTool("brush", { name: "Brush Tool", icon: "brush", hint: "Paints with the foreground color. Shift+click draws a straight line, Alt picks a color, the right mouse button opens the brushes.", bar: function (b, get) { brushButton(b); b.sep(); mode(b, get, true); b.sep(); strengths(b, get); } });
paintTool("pencil", {
    name: "Pencil Tool", icon: "pencil", hasFlow: false, hint: "Paints with hard edges.", def: { auto: false, b0: { size: 1, hard: 100 } }, hardEdge: function () { return true; },
    begin: function (s, p) { if (s.o.auto) { const c = O.pixelAt(s.st, p.x, p.y, false, 1), f = s.fg; if (c && c[3] > 0 && Math.abs(c[0] - f[0]) < 1.5 && Math.abs(c[1] - f[1]) < 1.5 && Math.abs(c[2] - f[2]) < 1.5) { s.fg = s.bg; } } },
    bar: function (b, get) { brushButton(b); b.sep(); mode(b, get, true); b.sep(); strengths(b, get, { flow: false }); b.sep(); yes(b, get, "auto", "Auto Erase", { title: "Paints with the background color when you start on the foreground color" }); }
});
// the state the history brush and "Erase to History" take from
export function source(st, t) {
    const h = app.tab.hist, b = h.brush, was = b && b.st ? b.st : typeof b === "number" && h.items[b] ? h.items[b].st : h.items[0].st;
    if (was.w !== st.w || was.h !== st.h) { O.stop("The history state has another image size, so it cannot be used here."); }
    let r = null, x = 0, y = 0;
    if (t.kind === "layer") { const l = find(was, t.l.id); if (l && l.r && l.kind === "pixel") { r = l.r; x = l.x; y = l.y; } else if (l && l.r) { r = l.r; x = l.x; y = l.y; } }
    if (t.kind === "mask") { const l = find(was, t.l.id); if (l && l.mask) { r = l.mask.r; x = l.mask.x; y = l.mask.y; } }
    if (t.kind === "quick") { r = was.quick; }
    if (t.kind === "channel") { const c = was.channels.find(function (q) { return q.id === st.target; }); r = c && c.r; }
    if (!r) { O.stop("The history state does not contain this layer."); }
    if (r.max !== t.max) { r = r.toMax(t.max); }
    return function (X, Y, w, h1) { return r.readRect(X + t.x - x, Y + t.y - y, w, h1); };
}
paintTool("eraser", {
    name: "Eraser Tool", icon: "eraser", def: { kind: "brush", back: false, b0: { size: 30, hard: 0 } }, hint: "Erases to transparency, on the Background to the background color. Alt erases to the history state.",
    hardEdge: function (o) { return o.kind !== "brush"; }, brush: function (o) { return o.kind === "block" ? brush({ size: 16 / Math.max(0.0625, app.tab.view.z || 1), hard: 100, tip: block(), space: 12, smooth: false }) : o.b; }, boxed: function (o) { return o.kind === "block"; },
    begin: function (s, p) { s.back = s.o.back || p.alt; if (s.back) { s.src = source(s.st, s.t); } },
    over: function (s) { if (s.back) { return { mode: "norm", src: s.src, lock: false, replace: true, color: null }; } if (s.t.ch === 1) { return { gray: s.t.kind === "mask" || s.t.kind === "quick" || s.t.kind === "channel" ? gray(s.bg) : 0, mode: "norm" }; } return s.t.lock ? { color: s.bg, mode: "norm", lock: true } : { mode: "clear", color: [0, 0, 0] }; },
    work: function (s, b) { return s.back && s.t.ch === 4 ? swapIn(s, b, s.src) : compose(s.base, s.live, s.stroke.buf, b, s.over); },
    more: { modes: false, temp: function (k) { return k.ctrl ? "move" : null; } },
    bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "kind", "Mode:", [["brush", "Brush"], ["pencil", "Pencil"], ["block", "Block"]]); b.sep(); strengths(b, get); b.sep(); yes(b, get, "back", "Erase to History"); }
});
let blockTip = null;
function block() { return blockTip || (blockTip = { w: 8, h: 8, d: new Uint8ClampedArray(64).fill(255) }); }
/*
    Pixels of another picture put in place of these, transparency included.
    src(x, y, w, h) gives samples in layer pixels.
*/
export function swapIn(s, b, src, k) {
    const r = s.live.edit(), w = b.w, h = b.h, was = s.base.readRect(b.x, b.y, w, h), n = src(b.x, b.y, w, h), m = s.stroke.buf.readRect(b.x, b.y, w, h), sel = s.over.sel ? s.over.sel.readRect(b.x + s.t.x, b.y + s.t.y, w, h) : null, op = (k === undefined ? s.over.op : k) / 65535, ch = s.t.chan;
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
        const a = m[i] * op * (sel ? sel[i] / 255 : 1);
        if (!a) { continue; }
        const w0 = was[p + 3] * (1 - a), w1 = (s.t.lock ? was[p + 3] : n[p + 3]) * a, q = w0 + w1;
        if (q > 0) { for (let c = 0; c < 3; c++) { if (!ch || ch[c]) { was[p + c] = (was[p + c] * w0 + n[p + c] * w1) / q + 0.5 | 0; } } }
        if (!ch) { was[p + 3] = q + 0.5 | 0; }
    }
    r.writeRect(b.x, b.y, w, h, was);
    return r;
}
paintTool("histbrush", {
    name: "History Brush Tool", icon: "histbrush", def: { b0: { size: 21, hard: 0 } }, hint: "Paints back what was there in the history state marked in the History panel.",
    begin: function (s) { s.src = source(s.st, s.t); }, over: function (s) { return { src: s.src, color: null }; },
    work: function (s, b) { return s.o.mode === "norm" && s.t.ch === 4 ? swapIn(s, b, s.src) : compose(s.base, s.live, s.stroke.buf, b, s.over); },
    more: { temp: function (k) { return k.ctrl ? "move" : null; } },
    bar: function (b, get) { brushButton(b); b.sep(); mode(b, get); b.sep(); strengths(b, get); }
});
paintTool("arthist", {
    name: "Art History Brush Tool", icon: "arthist", hasFlow: false, def: { style: "tightShort", area: 50, tol: 0, b0: { size: 7, hard: 50 } }, hint: "Paints curls and strokes in the colors of the history state.",
    begin: function (s) { if (s.t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } s.src = source(s.st, s.t); s.tint = Raster.make(4, 255); s.ink = Raster.make(1, 65535, 0); },
    dab: function (s, x, y, d) {
        // a few short curls around the pointer in the colours found there
        const R = Math.random, area = Math.max(1, s.o.area), k = s.t.max > 255 ? 257 : 1, kind = s.o.style, n = kind === "dab" ? 6 : 4;
        let box = null;
        for (let i = 0; i < n; i++) {
            const a = R() * 6.283, q = Math.sqrt(R()) * area, X = x + Math.cos(a) * q, Y = y + Math.sin(a) * q, c = s.src(Math.floor(X), Math.floor(Y), 1, 1);
            if (!c[3]) { continue; }
            const col = [c[0] / k, c[1] / k, c[2] / k], long = kind === "dab" ? 0 : (/Long/i.test(kind) ? 7 : /Medium/i.test(kind) ? 4.5 : 2.5) * d.size, turn = /loose/i.test(kind) ? 3 : /curl/i.test(kind) ? 6 : 1.2, steps = Math.max(1, Math.round(long / Math.max(1, d.size * 0.3)));
            let g = R() * 6.283, px = X, py = Y;
            const bend = (R() - 0.5) * turn / steps;
            for (let j = 0; j < steps; j++) { const one = Raster.make(1, 65535, 0), b = dab(one, px, py, Object.assign({}, d, { cap: 1 })); one.each(function (m, tx, ty) { const t = s.tint.tileW(tx, ty), w = s.ink.tileW(tx, ty); for (let z = 0, p = 0; z < m.length; z++, p += 4) { if (m[z]) { const v = m[z] / 65535, o = w[z] / 65535, e = v + o * (1 - v); for (let f = 0; f < 3; f++) { t[p + f] = (col[f] * v + t[p + f] * o * (1 - v)) / e; } t[p + 3] = 255; w[z] = e * 65535; } } }); box = union(box, b); g += bend; px += Math.cos(g) * d.size * 0.3; py += Math.sin(g) * d.size * 0.3; }
        }
        return box;
    },
    work: function (s, b) { return compose(s.base, s.live, s.ink, b, Object.assign({}, s.over, { tint: s.tint })); },
    more: { temp: function (k) { return k.ctrl ? "move" : null; } },
    bar: function (b, get) { brushButton(b); b.sep(); mode(b, get); b.sep(); strengths(b, get, { flow: false }); b.sep(); choice(b, get, "style", "Style:", [["tightShort", "Tight Short"], ["tightMedium", "Tight Medium"], ["tightLong", "Tight Long"], ["looseMedium", "Loose Medium"], ["looseLong", "Loose Long"], ["dab", "Dab"], ["curl", "Tight Curl"], ["curlLong", "Tight Curl Long"]]); num(b, get, "area", { label: "Area:", min: 0, max: 500, unit: "px", slide: false }); }
});

/* ---------- colour replacement, mixer, background eraser ---------- */

// how far a colour may be from the sample, from the tolerance in percent
const reach = function (tol) { return Math.max(1, tol * tol / 100 * 4.4); };
function limits(s, one, d, w, h, cx, cy, sample, tol, how) {
    // which pixels under the dab may change: like the sample, joined with the middle when asked
    const n = w * h, ok = new Uint8Array(n), k = s.t.max > 255 ? 257 : 1, far = reach(tol);
    for (let i = 0, p = 0; i < n; i++, p += 4) { const a = d[p] / k - sample[0], b = d[p + 1] / k - sample[1], c = d[p + 2] / k - sample[2], q = Math.sqrt(a * a + b * b + c * c); ok[i] = q <= far ? 255 : q < far * 1.35 ? 255 * (far * 1.35 - q) / (far * 0.35) : 0; }
    if (how === "any") { return ok; }
    const m = new Uint8Array(n), todo = [Math.max(0, Math.min(n - 1, cy * w + cx))];
    while (todo.length) { const i = todo.pop(); if (m[i] || !ok[i]) { continue; } m[i] = ok[i]; const x = i % w; if (ok[i] < 128 && how === "edges") { continue; } if (x) { todo.push(i - 1); } if (x < w - 1) { todo.push(i + 1); } if (i >= w) { todo.push(i - w); } if (i < n - w) { todo.push(i + w); } }
    return m;
}
function sampled(s, x, y, d, change) {
    const o = s.o, one = Raster.make(1, 65535, 0), b = dab(one, x, y, Object.assign({}, d, { cap: 1 })), q = O.canvasBox(s.st), c = meet(b, { x: -s.t.x, y: -s.t.y, w: q.w, h: q.h });
    if (!c) { return null; }
    const cx = Math.max(0, Math.min(c.w - 1, Math.floor(x) - c.x)), cy = Math.max(0, Math.min(c.h - 1, Math.floor(y) - c.y)), k = s.t.max > 255 ? 257 : 1, px = s.live.readRect(c.x, c.y, c.w, c.h), from = o.samp === "once" ? s.base.readRect(c.x, c.y, c.w, c.h) : px, p = (cy * c.w + cx) * 4;
    if (o.samp === "bg") { s.sample = s.bg; } else if (o.samp !== "once" || !s.sample) { if (!px[p + 3]) { return null; } s.sample = [from[p] / k, from[p + 1] / k, from[p + 2] / k]; }
    const m = one.readRect(c.x, c.y, c.w, c.h), ok = limits(s, one, px, c.w, c.h, cx, cy, s.sample, o.tol, o.limit), sel = s.over.sel ? s.over.sel.readRect(c.x + s.t.x, c.y + s.t.y, c.w, c.h) : null;
    for (let i = 0, e = 0; i < m.length; i++, e += 4) { const a = m[i] / 65535 * ok[i] / 255 * (sel ? sel[i] / 255 : 1); if (a > 0 && px[e + 3]) { change(px, e, a, k, m[i] / 65535 * ok[i] / 255); } }
    if (!s.own) { s.live = s.live.edit(); s.own = true; }
    s.live.writeRect(c.x, c.y, c.w, c.h, px);
    return b;
}
const again = function (s) { s.own = false; return s.live; };
const SAMP = [["cont", "wand", "Sampling: Continuous"], ["once", "target", "Sampling: Once"], ["bg", "swapcol", "Sampling: Background Swatch"]], LIMIT = [["any", "Discontiguous"], ["near", "Contiguous"], ["edges", "Find Edges"]];
paintTool("colorrep", {
    name: "Color Replacement Tool", icon: "colorrep", hasFlow: false, def: { mode: "colr", samp: "cont", limit: "near", tol: 30, b0: { size: 30, hard: 100, space: 12 } }, hint: "Paints a new color over the one under the cross and keeps light and shade.",
    begin: function (s) { if (s.t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } s.hsb = toHsb(s.fg); s.st0 = s.live; },
    dab: function (s, x, y, d) {
        const f = s.hsb, how = s.o.mode;
        return sampled(s, x, y, d, function (px, e, a, k) {
            const v = toHsb([px[e] / k, px[e + 1] / k, px[e + 2] / k]);
            if (how === "hue ") { v[0] = f[0]; } else if (how === "sat ") { v[1] = f[1]; } else if (how === "lum ") { v[2] = f[2]; } else { v[0] = f[0]; v[1] = f[1]; }
            const c = fromHsb(v[0], v[1], v[2]);
            if (how === "colr") { const L = function (q) { return 0.3 * q[0] + 0.59 * q[1] + 0.11 * q[2]; }, g = L([px[e] / k, px[e + 1] / k, px[e + 2] / k]) - L(s.fg); c[0] = Math.max(0, Math.min(255, s.fg[0] + g)); c[1] = Math.max(0, Math.min(255, s.fg[1] + g)); c[2] = Math.max(0, Math.min(255, s.fg[2] + g)); }
            for (let i = 0; i < 3; i++) { px[e + i] += (c[i] * k - px[e + i]) * a; }
        });
    },
    work: again,
    bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "mode", "Mode:", [["hue ", "Hue"], ["sat ", "Saturation"], ["colr", "Color"], ["lum ", "Luminosity"]]); b.sep(); kinds(b, get, "samp", SAMP); choice(b, get, "limit", "Limits:", LIMIT); num(b, get, "tol", { label: "Tolerance:", min: 1, max: 100, unit: "%" }); }
});
paintTool("bgeraser", {
    name: "Background Eraser Tool", icon: "bgeraser", hasFlow: false, def: { samp: "cont", limit: "near", tol: 50, keep: false, b0: { size: 40, hard: 100, space: 12 } }, hint: "Erases the color under the cross to transparency and leaves other colors.",
    begin: function (s) { if (s.t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } if (s.t.l.bg) { O.backgroundLayer({}); s.st = now(); s.t = O.target(s.st); s.base = s.live = s.t.r; } s.guard = s.o.keep ? s.fg : null; },
    dab: function (s, x, y, d) {
        const far = reach(s.o.tol) * 0.7;
        return sampled(s, x, y, d, function (px, e, a, k) {
            if (s.guard && Math.hypot(px[e] / k - s.guard[0], px[e + 1] / k - s.guard[1], px[e + 2] / k - s.guard[2]) < far) { return; }
            // the erased colour is taken out of half covered edges
            if (a < 1) { for (let i = 0; i < 3; i++) { px[e + i] = Math.max(0, Math.min(s.t.max, (px[e + i] - s.sample[i] * k * a * 0.5) / (1 - a * 0.5))); } }
            px[e + 3] *= 1 - a;
        });
    },
    work: again, more: { modes: false, strength: "tol", temp: function (k) { return k.ctrl ? "move" : null; } },
    bar: function (b, get) { brushButton(b); b.sep(); kinds(b, get, "samp", SAMP); choice(b, get, "limit", "Limits:", LIMIT); num(b, get, "tol", { label: "Tolerance:", min: 1, max: 100, unit: "%" }); b.sep(); yes(b, get, "keep", "Protect Foreground Color"); }
});
const MIXES = [["dry", "Dry", 0, 50, 0], ["dryL", "Dry, Light Load", 0, 5, 0], null, ["moist", "Moist", 10, 50, 50], ["moistL", "Moist, Light Mix", 10, 50, 0], null, ["wet", "Wet", 50, 50, 50], ["wetL", "Wet, Light Mix", 50, 50, 0], null, ["very", "Very Wet", 100, 50, 50], ["veryH", "Very Wet, Heavy Mix", 100, 50, 100]];
let load = null, fgWas = "";
paintTool("mixer", {
    name: "Mixer Brush Tool", icon: "mixer", def: { wet: 50, load: 50, mix: 50, flow: 100, refill: true, clean: true, every: false, combo: "wet", b0: { size: 30, hard: 60, space: 6 } }, hint: "Mixes the paint on the brush with the colors on the canvas.",
    begin: function (s) { if (s.t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } const key = s.fg.join(); if (!load || s.o.clean || (s.o.refill && fgWas !== key)) { load = { c: s.fg.slice(), n: s.o.refill ? 1 : 0, r: null }; } if (s.o.refill) { load.c = s.fg.slice(); load.n = 1; } fgWas = key; s.pool = s.o.clean ? null : load.r; s.left = load.n * (0.15 + s.o.load / 100 * 6); s.every = s.o.every ? O.picture(s.st, O.canvasBox(s.st)) : null; },
    dab: function (s, x, y, d) {
        const o = s.o, one = Raster.make(1, 65535, 0), b = dab(one, x, y, Object.assign({}, d, { cap: 1, flow: 1 })), q = O.canvasBox(s.st), c = meet(b, { x: -s.t.x, y: -s.t.y, w: q.w, h: q.h });
        if (!c) { return null; }
        const m = one.readRect(c.x, c.y, c.w, c.h), k = s.t.max > 255 ? 257 : 1, px = s.live.readRect(c.x, c.y, c.w, c.h), sel = s.over.sel ? s.over.sel.readRect(c.x + s.t.x, c.y + s.t.y, c.w, c.h) : null;
        let r = 0, g = 0, B = 0, w = 0;
        for (let i = 0, e = 0; i < m.length; i++, e += 4) { let R = px[e], G = px[e + 1], H = px[e + 2], A = px[e + 3]; if (s.every && A < s.t.max) { const z = ((Math.floor(i / c.w) + c.y + s.t.y) * s.st.w + i % c.w + c.x + s.t.x) * 4; R = s.every[z]; G = s.every[z + 1]; H = s.every[z + 2]; A = s.every[z + 3]; } const v = m[i] * A; r += R * v; g += G * v; B += H * v; w += v; }
        const wet = o.wet / 100, mix = o.mix / 100, under = w ? [r / w / k, g / w / k, B / w / k] : null;
        // the brush picks paint up and carries it on
        if (under && wet) { const p = s.pool || under, f = 0.08 + wet * 0.35; s.pool = [p[0] + (under[0] - p[0]) * f, p[1] + (under[1] - p[1]) * f, p[2] + (under[2] - p[2]) * f]; }
        const run = Math.max(0, Math.min(1, s.left)), dry = !wet || !s.pool, own = dry ? 1 : 1 - mix * (0.35 + wet * 0.65), paint = dry ? load.c : [0, 1, 2].map(function (i) { return s.pool[i] + (load.c[i] - s.pool[i]) * own * run; }), str = (dry ? run : Math.max(run * own, wet)) * d.flow * 0.55;
        s.left -= 0.012 * (1 + (1 - o.load / 100));
        for (let i = 0, e = 0; i < m.length; i++, e += 4) {
            const a = m[i] / 65535 * str * (sel ? sel[i] / 255 : 1) * (load.n || !dry ? 1 : 0);
            if (!a) { continue; }
            const a0 = px[e + 3] / s.t.max, a1 = s.t.lock ? a0 : a0 + a * (1 - a0);
            if (!a1) { continue; }
            const z = s.t.lock ? a : a / a1;
            for (let f = 0; f < 3; f++) { px[e + f] += (paint[f] * k - px[e + f]) * z; }
            px[e + 3] = a1 * s.t.max;
        }
        if (!s.own) { s.live = s.live.edit(); s.own = true; }
        s.live.writeRect(c.x, c.y, c.w, c.h, px);
        return b;
    },
    work: again,
    done: function (s) { load.r = s.pool; if (!s.o.refill) { load.n = Math.max(0, Math.min(1, s.left)); } if (s.box) { commit("Mixer Brush", s.t.set(s.live)); } else { live(null); } },
    more: { modes: false, strength: "wet" },
    bar: function (b, get) {
        brushButton(b); b.sep();
        flag(b, get, "refill", "brush", "Load the brush after each stroke"); flag(b, get, "clean", "clip", "Clean the brush after each stroke");
        choice(b, function () { return new Proxy(get(), { set: function (o, k, v) { o[k] = v; const m = MIXES.find(function (q) { return q && q[0] === v; }); if (k === "combo" && m) { o.wet = m[2]; o.load = m[3]; o.mix = m[4]; } return true; } }); }, "combo", "", MIXES.map(function (m) { return m && [m[0], m[1]]; }), { title: "Useful mixer brush combinations" });
        b.sep();
        num(b, get, "wet", { label: "Wet:", unit: "%", width: 44 }); num(b, get, "load", { label: "Load:", min: 1, unit: "%", width: 44 }); num(b, get, "mix", { label: "Mix:", unit: "%", width: 44, off: function () { return !get().wet; } }); num(b, get, "flow", { label: "Flow:", min: 1, unit: "%", width: 44 }); b.sep(); yes(b, get, "every", "Sample All Layers");
    }
});

/* ---------- Magic Eraser ---------- */

tool({
    id: "magiceraser", name: "Magic Eraser Tool", icon: "magiceraser", cursor: "icon:magiceraser,3,16", hint: "Erases an area of a similar color with one click.", strength: "op",
    opts: function () { return opt("magiceraser", { tol: 32, aa: true, near: true, every: false, op: 100 }); },
    down: function (p) {
        const o = this.opts();
        let st = now(), t = O.target(st);
        if (t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); }
        const x = Math.floor(p.x), y = Math.floor(p.y);
        if (x < 0 || y < 0 || x >= st.w || y >= st.h) { return; }
        import("../../core/select.js").then(function (sl) {
            const b = O.canvasBox(st), m = Raster.fromRect(1, 255, 0, 0, st.w, st.h, sl.wand(O.look8(st, b, o.every), st.w, st.h, x, y, o.tol, o.near, o.aa, 1)), sel = st.sel ? sl.combine(st.sel, m, "meet") : m;
            if (!sel) { return; }
            if (t.l.bg) { st = O.backgroundIn(st); t = O.target(st); }
            const r = t.r.edit(), d = t.r.readRect(-t.x, -t.y, st.w, st.h), q = sel.readRect(0, 0, st.w, st.h);
            for (let i = 0; i < q.length; i++) { if (q[i]) { const a = q[i] / 255 * o.op / 100; if (t.lock && t.l.lock) { const k = st.max > 255 ? 257 : 1; for (let c = 0; c < 3; c++) { d[i * 4 + c] += (app.bg[c] * k - d[i * 4 + c]) * a; } } else { d[i * 4 + 3] *= 1 - a; } } }
            r.writeRect(-t.x, -t.y, st.w, st.h, d);
            commit("Magic Eraser", t.set(r));
        }).catch(fail);
    },
    bar: function (b) { const get = this.opts; num(b, get, "tol", { label: "Tolerance:", min: 0, max: 255, slide: false, width: 44 }); yes(b, get, "aa", "Anti-alias"); yes(b, get, "near", "Contiguous"); yes(b, get, "every", "Sample All Layers"); b.sep(); num(b, get, "op", { label: "Opacity:", min: 1, max: 100, unit: "%" }); }
});
