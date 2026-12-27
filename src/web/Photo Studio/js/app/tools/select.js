/*
    Photo Studio - tools that select: marquees, lassos, Quick Selection and
    the Magic Wand
*/

import { app, T, now, opt, setOpt, on, commit } from "../state.js";
import { numField } from "../ui.js";
import { tool } from "../bars.js";
import { stage, reachOf, redraw } from "../stage.js";
import { num, yes, choice, kinds, button, snapSpots, Dragger, sizeHud, noLines, label } from "./kit.js";
import { put } from "../../core/model.js";
import { Raster, meet } from "../../core/raster.js";
import * as S from "../../core/select.js";
import { fillSubs, contours } from "../../core/select.js";
import { select, opOf, shiftSelection } from "../docops.js";
import { look8, stop, canvasBox } from "../ops.js";
import { addSubs } from "../paths.js";
import { brushOpt, brushButton } from "../brushes.js";
import { run, item } from "../commands.js";
import { ellipse, fit } from "../../core/path.js";
import { flowEdge } from "./wire.js";

const OPS = [["new", "selnew", "New selection"], ["add", "seladd", "Add to selection"], ["sub", "selsub", "Subtract from selection"], ["meet", "selmeet", "Intersect with selection"]];
// the keys win over the buttons once there is a selection
const opFor = function (o, p) { const k = opOf({ shiftKey: p.shift, altKey: p.alt }); return now().sel && k !== "new" ? k : o.op === "new" || now().sel ? o.op : "new"; };
// ends a selection: feathered and joined with the one there is
export function finish(m, op, name, fea) {
    const st = now();
    if (fea && m) { m = S.feather(m, st.w, st.h, fea); if (m) { let top = 0; m.each(function (d) { for (let i = 0; i < d.length; i++) { if (d[i] > top) { top = d[i]; } } }); if (top < 128) { stop("No pixels are more than 50% selected. The selection edges will not be visible."); } } }
    select(S.combine(st.sel, m || new Raster(1, 255, 0), op), name);
}
export function menu() {
    const st = now();
    return st.sel ? [item("deselect"), item("inverse", { label: T("Select Inverse") }), item("mod:feather"), item("refineEdge"), { sep: 1 }, item("saveSel"), { label: T("Make Work Path..."), run: makePath }, { sep: 1 }, item("viaCopy"), item("viaCut"), item("newLayer"), { sep: 1 }, item("freeTransform"), item("transformSel"), { sep: 1 }, item("fill"), item("stroke"), { sep: 1 }, item("lastFilter"), item("fade")] : [item("all"), item("reselect"), item("colorRange"), item("loadSel"), { sep: 1 }, item("lastFilter"), item("fade")];
}
export function makePath() {
    import("../ui.js").then(function (u) { u.form(T("Make Work Path"), [{ key: "t", label: T("Tolerance:"), value: app.prefs.pathTol || 2, min: 0.5, max: 10, digits: 1, unit: "px" }], function (v) { app.prefs.pathTol = v.t; pathFromSelection(v.t); }); });
}
export function pathFromSelection(tol) {
    const st = now();
    if (!st.sel) { return; }
    const l = contours(st.sel).map(function (c) { const p = fit(c, tol || 2, 50); p.closed = true; return p; }).filter(function (s) { return s && s.pts.length > 1; });
    // holes and shapes together: overlapping areas are left out
    l.forEach(function (s, i) { if (i) { s.op = "xor"; } });
    commit("Make Work Path", put(addSubs(st, l, true), { sel: null }));
}
const within = function (p) { const s = now().sel; return s && s.pixel(Math.floor(p.x), Math.floor(p.y)) > 127; };

/* ---------- parts all of them share ---------- */

let slide = null;
function base(id, t) {
    const down = t.down, move = t.move, up = t.up;
    return tool(Object.assign({
        id: id,
        temp: function (k) { return k.ctrl ? "move" : null; },
        menu: menu
    }, t, {
        cursor: function (p) { if (slide) { return "default"; } const o = t.opts ? t.opts() : {}; if (!t.plain && now().sel && !stage.keys.shift && !stage.keys.alt && (o.op || "new") === "new" && within(p)) { return "icon:selmove,3,2"; } return t.cursor || "crosshair"; },
        down: function (p, e) {
            const o = t.opts();
            // inside the selection its outline is moved
            if (!t.plain && !(t.busy && t.busy()) && now().sel && opFor(o, p) === "new" && within(p)) { slide = { p: p, dx: 0, dy: 0, st: now() }; return; }
            down.call(this, p, e);
        },
        move: function (p, e, l) {
            if (!slide) { if (move) { move.call(this, p, e, l); } return; }
            slide.dx = Math.round(p.x - slide.p.x); slide.dy = Math.round(p.y - slide.p.y);
            if (p.shift) { if (Math.abs(slide.dx) > Math.abs(slide.dy)) { slide.dy = 0; } else { slide.dx = 0; } }
            stage.hud = ["\u2192: " + slide.dx + " px", "\u2193: " + slide.dy + " px"];
            app.tab.live = put(slide.st, { sel: slide.st.sel.shifted(slide.dx, slide.dy) });
            redraw("over");
        },
        up: function (p, e) {
            if (!slide) { if (up) { up.call(this, p, e); } return; }
            const s = slide;
            slide = null; stage.hud = null; app.tab.live = null;
            if (s.dx || s.dy) { shiftSelection(s.dx, s.dy); } else if (t.click) { t.click(p); } else { run("deselect"); }
        },
        abort: function () { slide = null; if (app.tab) { app.tab.live = null; } if (t.abort) { t.abort.call(this); } noLines(); },
        key: function (e, k) {
            if (t.key && t.key.call(this, e, k)) { return true; }
            const a = /^(Shift\+)?Arrow(Left|Right|Up|Down)$/.exec(k);
            if (!a || !now().sel) { return false; }
            const n = a[1] ? 10 : 1;
            shiftSelection({ Left: -n, Right: n }[a[2]] || 0, { Up: -n, Down: n }[a[2]] || 0);
            return true;
        }
    }));
}
function common(b, get, aa) { kinds(b, get, "op", OPS); b.sep(); num(b, get, "fea", { label: "Feather:", min: 0, max: 1000, unit: "px", digits: 1, slide: false, width: 52 }); if (aa) { yes(b, get, "aa", "Anti-alias"); } }
function edgeButton(b) { button(b, "Refine Edge...", function () { run("refineEdge"); }, { off: function () { return !now() || !now().sel; } }); }

/* ---------- marquees ---------- */

function marquee(id, name, round) {
    const get = function () { return opt(id, { op: "new", fea: 0, aa: true, style: "normal", rw: 1, rh: 1, w: 64, h: 64 }); };
    let g = null, r = null;
    base(id, {
        name: name, icon: round ? "ellipsesel" : "marquee", opts: get, cursor: "crosshair",
        hint: "Hold Shift for equal sides, Alt to draw from the middle, the space bar to move it while dragging.",
        down: function (p) { const o = get(), st = now(); g = new Dragger(p, snapSpots(st, { sel: true, layers: [] }), { ratio: o.style === "ratio" ? o.rw / o.rh : 0, size: o.style === "size" ? [o.w, o.h] : null }); g.op = opFor(o, p); if (!st.sel) { g.shift0 = g.alt0 = false; } r = o.style === "size" ? g.to(p) : null; redraw("over"); },
        move: function (p) { if (!g) { return; } r = g.to(p); sizeHud(r); redraw("over"); },
        up: function () {
            if (!g) { return; }
            const o = get(), st = now(), q = g, b = r;
            g = r = null;
            noLines();
            if (o.style !== "size" && (!q.moved || !b || b.w < 0.5 || b.h < 0.5)) { if (q.op === "new") { run("deselect"); } return; }
            const c = meet(b, canvasBox(st));
            finish(!c ? null : round ? fillSubs([ellipse(b.x, b.y, b.w, b.h)], canvasBox(st), !o.aa) : Raster.fromRect(1, 255, c.x, c.y, c.w, c.h, new Uint8ClampedArray(c.w * c.h).fill(255)), q.op, name.replace(" Tool", ""), o.fea);
        },
        abort: function () { g = r = null; },
        draw: function (c, s) { if (!r || slide) { return; } const go = function () { c.beginPath(); if (round) { for (let i = 0; i <= 72; i++) { const a = i / 36 * Math.PI, q = s(r.x + r.w / 2 + Math.cos(a) * r.w / 2, r.y + r.h / 2 + Math.sin(a) * r.h / 2); c[i ? "lineTo" : "moveTo"](q[0], q[1]); } } else { [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(function (k, i) { const q = s(r.x + r.w * k[0], r.y + r.h * k[1]); c[i ? "lineTo" : "moveTo"](Math.round(q[0]) + 0.5, Math.round(q[1]) + 0.5); }); c.closePath(); } c.stroke(); }; dashes(c, go); },
        bar: function (b) {
            common(b, get, round ? 1 : 0);
            b.sep();
            choice(b, get, "style", "Style:", [["normal", "Normal"], ["ratio", "Fixed Ratio"], ["size", "Fixed Size"]]);
            const f = function (k) { const n = numField({ value: 1, min: k.length > 1 ? 0.01 : 1, max: 30000, digits: 2, width: 54, title: T(/w/.test(k) ? "Width" : "Height"), put: function (v) { const o = get(); setOpt(o, o.style === "ratio" ? "r" + k : k, v); } }); b.fresh(function () { const o = get(); n.disabled = o.style === "normal"; n.set(o.style === "normal" ? null : o.style === "ratio" ? o["r" + k] : o[k]); }); return n; };
            b.add(label("Width:"), f("w"), label("Height:"), f("h"));
            b.sep();
            edgeButton(b);
        }
    });
}
function dashes(c, go) { c.lineWidth = 1; c.strokeStyle = "#fff"; go(); c.strokeStyle = "#000"; c.setLineDash([4, 4]); go(); c.setLineDash([]); }
marquee("marquee", "Rectangular Marquee Tool", false);
marquee("ellipsesel", "Elliptical Marquee Tool", true);
function lineSel(id, name, row) {
    const get = function () { return opt(id, { op: "new", fea: 0 }); };
    let g = null;
    const at = function (p) { const st = now(); return row ? { x: 0, y: Math.floor(p.y), w: st.w, h: 1 } : { x: Math.floor(p.x), y: 0, w: 1, h: st.h }; };
    base(id, {
        name: name, icon: id, opts: get, cursor: "crosshair",
        down: function (p) { g = { op: opFor(get(), p), r: at(p) }; redraw("over"); },
        move: function (p) { if (g) { g.r = at(p); redraw("over"); } },
        up: function () { const q = g, st = now(); g = null; const c = q && meet(q.r, canvasBox(st)); if (c) { finish(Raster.fromRect(1, 255, c.x, c.y, c.w, c.h, new Uint8ClampedArray(c.w * c.h).fill(255)), q.op, name.replace(" Tool", ""), get().fea); } },
        abort: function () { g = null; },
        draw: function (c, s) { if (g) { const a = s(g.r.x, g.r.y), b = s(g.r.x + g.r.w, g.r.y + g.r.h); dashes(c, function () { c.strokeRect(Math.round(a[0]) + 0.5, Math.round(a[1]) + 0.5, Math.max(1, b[0] - a[0]), Math.max(1, b[1] - a[1])); }); } },
        bar: function (b) { common(b, get, 0); b.sep(); edgeButton(b); }
    });
}
lineSel("rowsel", "Single Row Marquee Tool", true);
lineSel("colsel", "Single Column Marquee Tool", false);

/* ---------- lassos ---------- */

const cursors = { lasso: "icon:lasso,4,16", polylasso: "icon:polylasso,3,17", maglasso: "icon:maglasso,3,17" };
function lineOf(c, s, pts, end) { dashes(c, function () { c.beginPath(); pts.forEach(function (q, i) { const a = s(q[0], q[1]); c[i ? "lineTo" : "moveTo"](a[0], a[1]); }); if (end) { const a = s(end[0], end[1]); c.lineTo(a[0], a[1]); } c.stroke(); }); }
function closeLasso(pts, op, name, o) { const st = now(); if (pts.length < 3) { if (op === "new") { run("deselect"); } return; } finish(S.polygon(pts, st.w, st.h, o.aa), op, name, o.fea); }
(function () {
    const get = function () { return opt("lasso", { op: "new", fea: 0, aa: true }); };
    let g = null;
    base("lasso", {
        name: "Lasso Tool", icon: "lasso", opts: get, cursor: cursors.lasso, fine: true, hint: "Draw around what you want. Hold Alt for straight lines between clicks.",
        busy: function () { return !!g; },
        down: function (p) { if (g) { g.pts.push([p.x, p.y]); return; } g = { op: opFor(get(), p), pts: [[p.x, p.y]], alt0: p.alt && !!now().sel }; },
        move: function (p, e, l) { if (!g) { return; } if (!p.alt) { g.alt0 = false; } l.forEach(function (q) { const a = g.pts[g.pts.length - 1]; if (Math.hypot(q.x - a[0], q.y - a[1]) >= Math.min(1, reachOf(1))) { g.pts.push([q.x, q.y]); } }); redraw("over"); },
        up: function (p) { if (!g) { return; } if (p.alt && !g.alt0) { g.poly = true; return; } const q = g; g = null; closeLasso(q.pts, q.op, "Lasso", get()); },
        hover: function (p) { if (g) { g.end = [p.x, p.y]; if (!stage.keys.alt) { const q = g; g = null; closeLasso(q.pts, q.op, "Lasso", get()); } redraw("over"); } },
        keyup: function (e) { if (e.key === "Alt" && g && g.poly) { const q = g; g = null; closeLasso(q.pts, q.op, "Lasso", get()); } },
        key: function (e, k) { if (g && /Escape$/.test(k)) { g = null; redraw("over"); return true; } return false; },
        leave: function () { g = null; }, abort: function () { g = null; },
        draw: function (c, s) { if (g) { lineOf(c, s, g.pts, g.poly ? g.end : null); } },
        bar: function (b) { common(b, get, 1); b.sep(); edgeButton(b); }
    });
})();
(function () {
    const get = function () { return opt("polylasso", { op: "new", fea: 0, aa: true }); };
    let g = null, end = null;
    const fix = function (p) { let q = [p.x, p.y]; const a = g && g.pts[g.pts.length - 1]; if (a && p.shift && g.pts.length) { const t = Math.round(Math.atan2(q[1] - a[1], q[0] - a[0]) / (Math.PI / 4)) * Math.PI / 4, l = Math.hypot(q[0] - a[0], q[1] - a[1]); q = [a[0] + Math.cos(t) * l, a[1] + Math.sin(t) * l]; } return q; }, near = function (p) { return g && g.pts.length > 2 && Math.hypot(p.x - g.pts[0][0], p.y - g.pts[0][1]) < reachOf(7); }, close = function () { const q = g; g = end = null; if (q) { closeLasso(q.pts, q.op, "Polygonal Lasso", get()); } redraw("over"); };
    base("polylasso", {
        name: "Polygonal Lasso Tool", icon: "polylasso", opts: get, hint: "Click the corners. Double-click, press Enter or click the first point to close it; Delete takes the last point back.",
        cursor: cursors.polylasso, busy: function () { return !!g; }, modal: function () { return !!g; }, commit: close, cancel: function () { g = end = null; redraw("over"); },
        down: function (p) { if (g && near(p)) { close(); return; } if (!g) { g = { op: opFor(get(), p), pts: [] }; } g.pts.push(fix(p)); end = null; redraw("over"); },
        move: function (p) { if (g && g.pts.length) { const a = g.pts[g.pts.length - 1]; if (Math.hypot(p.x - a[0], p.y - a[1]) > reachOf(3)) { end = fix(p); redraw("over"); } } },
        up: function () { if (g && end) { g.pts.push(end); end = null; } },
        hover: function (p) { if (g) { end = fix(p); redraw("over"); } },
        dbl: function () { if (g && g.pts.length > 2) { g.pts.pop(); } close(); },
        key: function (e, k) { if (!g) { return false; } if (k === "Escape") { g = end = null; redraw("over"); return true; } if (k === "Enter") { close(); return true; } if (k === "Delete") { g.pts.pop(); if (!g.pts.length) { g = null; } redraw("over"); return true; } return false; },
        leave: function () { g = end = null; }, abort: function () { g = end = null; },
        draw: function (c, s) { if (g) { lineOf(c, s, g.pts, end); if (end && near({ x: end[0], y: end[1] })) { const a = s(g.pts[0][0], g.pts[0][1]); c.beginPath(); c.arc(a[0], a[1], 5, 0, 7); c.strokeStyle = "#fff"; c.stroke(); } } },
        bar: function (b) { common(b, get, 1); b.sep(); edgeButton(b); }
    });
})();
(function () {
    const get = function () { return opt("maglasso", { op: "new", fea: 0, aa: true, width: 10, contrast: 10, freq: 57 }); };
    let g = null;
    const all = function () { return g.done.concat(g.live); }, close = function (straight) { const q = g; if (!q) { return; } if (!straight && q.done.length > 2) { const w = q.edge.line(q.done[q.done.length - 1], q.done[0]); q.done = q.done.concat(w); } g = null; closeLasso(q.done, q.op, "Magnetic Lasso", get()); redraw("over"); };
    const follow = function (p) {
        if (!g) { return; }
        const a = g.done[g.done.length - 1], o = get(), e = g.edge.near(p.x, p.y, o.width, o.contrast);
        g.live = g.edge.line(a, e);
        // points settle on their own after a while
        const far = 10 + (100 - o.freq) * 0.8;
        if (g.live.length > far * 1.5) { const n = Math.floor(far); g.done = g.done.concat(g.live.slice(0, n)); g.knots.push(g.done.length - 1); g.live = g.live.slice(n); }
        redraw("over");
    };
    base("maglasso", {
        name: "Magnetic Lasso Tool", icon: "maglasso", opts: get, cursor: cursors.maglasso, hint: "Click on an edge and follow it with the pointer. Click to set points yourself, Delete takes the last one back, Enter closes it.",
        busy: function () { return !!g; }, modal: function () { return !!g; }, commit: function () { close(); }, cancel: function () { g = null; redraw("over"); },
        down: function (p) { const st = now(); if (!g) { const edge = flowEdge(st, look8(st, canvasBox(st), true)), o = get(), s = edge.near(p.x, p.y, o.width, o.contrast); g = { op: opFor(o, p), edge: edge, done: [s], live: [], knots: [0] }; return; } const f = g.done[0]; if (g.done.length > 6 && Math.hypot(p.x - f[0], p.y - f[1]) < reachOf(8)) { close(); return; } g.done = all(); g.live = []; g.knots.push(g.done.length - 1); redraw("over"); },
        move: follow, hover: follow, up: function () { },
        dbl: function () { close(); },
        key: function (e, k) { if (!g) { return false; } if (k === "Escape") { g = null; redraw("over"); return true; } if (k === "Enter" || k === "Alt+Enter") { close(k !== "Enter"); return true; } if (k === "Delete") { g.knots.pop(); if (!g.knots.length) { g = null; } else { g.done = g.done.slice(0, g.knots[g.knots.length - 1] + 1); g.live = []; } redraw("over"); return true; } return false; },
        leave: function () { g = null; }, abort: function () { g = null; },
        draw: function (c, s) { if (!g) { return; } lineOf(c, s, all()); g.knots.forEach(function (i) { const q = g.done[i]; if (q) { const a = s(q[0], q[1]); c.fillStyle = "#fff"; c.strokeStyle = "#000"; c.fillRect(a[0] - 2.5, a[1] - 2.5, 5, 5); c.strokeRect(a[0] - 2.5, a[1] - 2.5, 5, 5); } }); },
        bar: function (b) { common(b, get, 1); b.sep(); num(b, get, "width", { label: "Width:", min: 1, max: 256, unit: "px", slide: false, title: "How far from the pointer an edge is looked for" }); num(b, get, "contrast", { label: "Contrast:", min: 1, max: 100, unit: "%", slide: false, title: "How clear an edge has to be" }); num(b, get, "freq", { label: "Frequency:", min: 0, max: 100, slide: false, title: "How often points are set" }); b.sep(); edgeButton(b); }
    });
})();

/* ---------- by colour ---------- */

(function () {
    const get = function () { const o = brushOpt("quicksel", { op: "new", every: false, soft: false, b0: { size: 30, hard: 100 } }); return o; };
    let g = null;
    // a large picture is looked at in half or quarter size
    const look = function (st) { const d = look8(st, canvasBox(st), get().every), k = Math.max(1, Math.ceil(Math.max(st.w, st.h) / 1400)); if (k === 1) { return { d: d, w: st.w, h: st.h, k: 1 }; } const w = Math.ceil(st.w / k), h = Math.ceil(st.h / k), o = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { const X = Math.min(st.w - k, x * k), Y = Math.min(st.h - k, y * k); for (let c = 0; c < 4; c++) { let s = 0; for (let j = 0; j < k; j++) { for (let i = 0; i < k; i++) { s += d[((Y + j) * st.w + X + i) * 4 + c]; } } o[(y * w + x) * 4 + c] = s / k / k; } } } return { d: o, w: w, h: h, k: k }; };
    const paint = function (p) { const L = g.look, r = Math.max(0.6, get().b.size / 2 / L.k), x = p.x / L.k, y = p.y / L.k, from = g.last || [x, y], n = Math.max(1, Math.ceil(Math.hypot(x - from[0], y - from[1]) / Math.max(1, r / 2))); for (let i = 0; i <= n; i++) { const cx = from[0] + (x - from[0]) * i / n, cy = from[1] + (y - from[1]) * i / n; for (let v = Math.max(0, Math.floor(cy - r)); v <= Math.min(L.h - 1, cy + r); v++) { for (let u = Math.max(0, Math.floor(cx - r)); u <= Math.min(L.w - 1, cx + r); u++) { if ((u + 0.5 - cx) * (u + 0.5 - cx) + (v + 0.5 - cy) * (v + 0.5 - cy) <= r * r) { g.seed[v * L.w + u] = 1; } } } } g.last = [x, y]; };
    const grown = function () {
        const L = g.look, st = g.st, m = S.quick(L.d, L.w, L.h, g.seed, get().b.size / L.k);
        let o = m;
        if (L.k > 1) { o = new Uint8ClampedArray(st.w * st.h); for (let y = 0, i = 0; y < st.h; y++) { const v = Math.max(0, Math.min(L.h - 1.001, (y + 0.5) / L.k - 0.5)), y0 = Math.floor(v), f = v - y0; for (let x = 0; x < st.w; x++, i++) { const u = Math.max(0, Math.min(L.w - 1.001, (x + 0.5) / L.k - 0.5)), x0 = Math.floor(u), e = u - x0, a = y0 * L.w + x0, q = (m[a] * (1 - e) + m[a + 1] * e) * (1 - f) + (m[a + L.w] * (1 - e) + m[a + L.w + 1] * e) * f; o[i] = (q - 127.5) * 1.6 + 127.5; } } }
        return Raster.fromRect(1, 255, 0, 0, st.w, st.h, o);
    };
    const show = function () { if (g) { g.wait = 0; g.sel = S.combine(g.base, grown(), g.op === "sub" ? "sub" : "add"); app.tab.live = put(g.st, { sel: g.sel }); redraw("over"); } };
    base("quicksel", {
        name: "Quick Selection Tool", icon: "quicksel", opts: get, plain: true, hint: "Paint over what you want; the selection grows to its edges. Hold Alt to take parts away.",
        ring: function () { return get().b; }, resize: function (s) { get().b.size = s; },
        down: function (p) { const o = get(), st = now(), op = p.alt ? "sub" : p.shift ? "add" : o.op; g = { op: op, st: st, base: op === "new" ? null : st.sel, look: look(st), last: null }; g.seed = new Uint8Array(g.look.w * g.look.h); paint(p); show(); },
        move: function (p) { if (!g) { return; } paint(p); if (!g.wait) { g.wait = requestAnimationFrame(show); } },
        up: function () { if (!g) { return; } cancelAnimationFrame(g.wait); show(); let s = g.sel; const st = g.st, o = get(); g = null; app.tab.live = null; if (o.soft && s) { s = S.refine(s, st.w, st.h, { radius: 2, smooth: 6, feather: 0.4, contrast: 10, shift: 0 }, function (r) { return look8(st, r, true); }); } select(s, "Quick Selection"); if (o.op === "new") { setOpt(o, "op", "add"); } },
        abort: function () { if (g) { cancelAnimationFrame(g.wait); } g = null; },
        bar: function (b) { kinds(b, get, "op", [["new", "quicksel", "New selection"], ["add", "pickadd", "Add to selection"], ["sub", "picksub", "Subtract from selection"]]); brushButton(b); b.sep(); yes(b, get, "every", "Sample All Layers"); yes(b, get, "soft", "Auto-Enhance", { title: "Makes the edge smoother" }); b.sep(); edgeButton(b); }
    });
    // without a selection there is nothing to add to
    on("doc", function (e) { if (!e.live && app.tool && app.tool.id === "quicksel" && !now().sel && get().op !== "new") { setOpt(get(), "op", "new"); } });
})();
(function () {
    const get = function () { return opt("wand", { op: "new", size: 1, tol: 32, aa: true, near: true, every: false }); };
    const go = function (p, op) { const st = now(), o = get(), x = Math.floor(p.x), y = Math.floor(p.y); if (x < 0 || y < 0 || x >= st.w || y >= st.h) { if (op === "new") { run("deselect"); } return; } finish(Raster.fromRect(1, 255, 0, 0, st.w, st.h, S.wand(look8(st, canvasBox(st), o.every), st.w, st.h, x, y, o.tol, o.near, o.aa, o.size)), op, "Magic Wand", 0); };
    base("wand", {
        name: "Magic Wand Tool", icon: "wand", opts: get, cursor: "icon:wand,4,4", hint: "Selects areas of a similar color.",
        down: function (p) { go(p, opFor(get(), p)); }, click: function (p) { go(p, "new"); }, up: function () { },
        bar: function (b) { kinds(b, get, "op", OPS); b.sep(); sizes(b, get); num(b, get, "tol", { label: "Tolerance:", min: 0, max: 255, slide: false, width: 44 }); yes(b, get, "aa", "Anti-alias"); yes(b, get, "near", "Contiguous"); yes(b, get, "every", "Sample All Layers"); b.sep(); edgeButton(b); }
    });
})();
export function sizes(b, get) { return choice(b, get, "size", "Sample Size:", [[1, "Point Sample"], [3, "3 by 3 Average"], [5, "5 by 5 Average"], [11, "11 by 11 Average"], [31, "31 by 31 Average"], [51, "51 by 51 Average"], [101, "101 by 101 Average"]]); }
