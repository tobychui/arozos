/*
    Photo Studio - the canvas: showing the document, zooming and scrolling,
    rulers, guides, the edges of the selection, and passing the pointer on
    to the tool.

    Places come in two kinds: document pixels (x, y) and CSS pixels of the
    stage (sx, sy). At 100 % one document pixel is one pixel of the screen.
*/

import { app, on, emit, T, shown, now, commit, pref, opt } from "./state.js";
import { el, hold, soon, showMenu, closePop, closeMenus, perUnit, UNITS, toast, fmt, modalOpen } from "./ui.js";
import { cursorOf } from "./icons.js";
import { Renderer } from "./gl.js";
import { inverse, at } from "../core/transform.js";
import { put, walk } from "../core/model.js";
import { outline, contours } from "../core/select.js";
import { Raster, grow, union } from "../core/raster.js";

const RULE = 17;
let host, view, glc, over, ctx, rx, ry, corner, bars = {}, W = 1, H = 1, dpr = 1, R = null, dirty = 0, noGl = false;
export const stage = { R: null, keys: { space: false, ctrl: false, alt: false, shift: false }, mouse: null, hud: null, lines: null, temp: null, off: false };

/* ---------- places ---------- */

export const STEPS = [0.0033, 0.005, 0.0067, 0.01, 0.015, 0.02, 0.03, 0.04, 0.05, 0.0625, 0.0833, 0.125, 0.1667, 0.25, 0.3333, 0.5, 0.6667, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 32];
// document -> pixels of the screen
function device() {
    const v = app.tab.view, z = v.z, c = Math.cos(v.turn), s = Math.sin(v.turn), w = W * dpr / 2, h = H * dpr / 2;
    let tx = w - z * (c * v.x - s * v.y), ty = h - z * (s * v.x + c * v.y);
    if (!v.turn) { tx = Math.round(tx); ty = Math.round(ty); }
    return [z * c, -z * s, tx, z * s, z * c, ty, 0, 0, 1];
}
export function matrix() { return device().map(function (v, i) { return i < 6 ? v / dpr : v; }); }
export function toScreen(x, y) { return at(matrix(), x, y); }
export function toDoc(sx, sy) { return at(inverse(matrix()), sx, sy); }
export function zoom() { return app.tab ? app.tab.view.z : 1; }
// document pixels that n CSS pixels cover
export function reachOf(n) { return n * dpr / zoom(); }
export function viewBox() { const p = [toDoc(0, 0), toDoc(W, 0), toDoc(W, H), toDoc(0, H)], x = p.map(function (q) { return q[0]; }), y = p.map(function (q) { return q[1]; }), a = Math.min.apply(null, x), b = Math.min.apply(null, y); return { x: a, y: b, w: Math.max.apply(null, x) - a, h: Math.max.apply(null, y) - b }; }
export function viewSize() { return [W, H, dpr]; }

function keep(v) { const st = app.tab.hist.st, m = Math.min(W, H) * dpr / v.z * 0.45; v.x = Math.max(Math.min(0, m), Math.min(Math.max(st.w, st.w - m), v.x)); v.y = Math.max(Math.min(0, m), Math.min(Math.max(st.h, st.h - m), v.y)); }
export function setView(o) { if (!app.tab) { return; } const v = app.tab.view; Object.assign(v, o); v.fresh = false; keep(v); emit("view"); redraw(); }
export function zoomTo(z, sx, sy) {
    if (!app.tab) { return; }
    z = Math.max(0.0033, Math.min(32, z));
    if (sx === undefined) { sx = W / 2; sy = H / 2; }
    const v = app.tab.view, p = toDoc(sx, sy), c = Math.cos(v.turn), s = Math.sin(v.turn), k = dpr / z, dx = (sx - W / 2) * k, dy = (sy - H / 2) * k;
    setView({ z: z, x: p[0] - (c * dx + s * dy), y: p[1] - (c * dy - s * dx) });
}
export function zoomStep(n, sx, sy) { const z = zoom(), l = n > 0 ? STEPS.find(function (q) { return q > z * 1.001; }) : STEPS.slice().reverse().find(function (q) { return q < z * 0.999; }); if (l) { zoomTo(l, sx, sy); } }
export function fit(fill, box) {
    if (!app.tab) { return; }
    const st = shown(), b = box || { x: 0, y: 0, w: st.w, h: st.h }, a = (W * dpr - (box ? 0 : 24)) / b.w, c = (H * dpr - (box ? 0 : 24)) / b.h;
    setView({ z: Math.max(0.0033, Math.min(32, fill ? Math.max(a, c) : Math.min(a, c))), x: b.x + b.w / 2, y: b.y + b.h / 2, turn: box ? app.tab.view.turn : 0 });
}
export function actual() { zoomTo(1); }
export function printSize() { zoomTo(96 * dpr / shown().dpi); }
export function pan(dx, dy) { const v = app.tab.view, c = Math.cos(v.turn), s = Math.sin(v.turn), k = dpr / v.z; setView({ x: v.x - (c * dx + s * dy) * k, y: v.y - (c * dy - s * dx) * k }); }

/* ---------- what is shown ---------- */

// the channels panel and masks looked at change the picture on the screen only
export function look(st) {
    const t = app.tab, o = { comp: st.comp, veils: [] };
    let l = null;
    if (st.quick) { const q = st.quickOpt || { c: [255, 0, 0], a: 0.5, inv: true }; o.veils.push({ r: st.quick, x: 0, y: 0, c: q.c, a: q.a, inv: q.inv !== false }); }
    st.channels.forEach(function (c) { if (c.on) { o.veils.push({ r: c.r, x: 0, y: 0, c: c.color, a: c.a, inv: !c.spot }); } });
    if (t && t.peek) { walk(st.layers, function (q) { if (q.id === t.peek.id) { l = q; } }); if (l && l.mask) { if (t.peek.veil) { o.veils.push({ r: l.mask.r, x: l.mask.x, y: l.mask.y, c: [255, 0, 0], a: 0.5, inv: true }); } else { o.solo = { r: l.mask.r, x: l.mask.x, y: l.mask.y }; } } else { t.peek = null; } }
    // a channel alone is shown in grey
    const act = st.channels.filter(function (c) { return c.on; });
    if (act.length === 1 && !st.comp.some(Boolean)) { o.solo = { r: act[0].r, x: 0, y: 0 }; o.veils = []; }
    return o;
}
export function redraw(what) { dirty |= what === "over" ? 1 : 3; soon(frame); }
function frame() {
    if (!host) { return; }
    const d = dirty;
    dirty = 0;
    if (d & 2) { paint(); }
    paintOver();
}
function paint() {
    if (!R || R.lost) { return; }
    const st = shown(), bg = (app.screen === 2 ? [0, 0, 0] : app.prefs.canvasColor).map(function (v) { return v / 255; }), p = app.prefs;
    if (!st) { R.st = null; R.draw(null, 1, { bg: bg }); return; }
    R.show(st, look(st));
    R.draw(device(), app.tab.view.z, { bg: bg, ca: p.checkerA.map(function (v) { return v / 255; }), cb: p.checkerB.map(function (v) { return v / 255; }), ck: p.checker, grid: p.extras && p.pixelGrid && app.tab.view.z >= 6 });
    place();
}

/* ---------- on top of the picture ---------- */

let ants = null, phase = 0;
function antLines(st) {
    const sel = st.sel, s = zoom() >= 1 ? 1 : Math.min(32, Math.pow(2, Math.floor(Math.log2(1 / zoom())))), b = viewBox(), key = [b.x, b.y, b.w, s].join();
    if (!ants || ants.sel !== sel || ants.key !== key) { const l = outline(sel, s, grow({ x: Math.max(-2, b.x), y: Math.max(-2, b.y), w: Math.min(st.w + 4, b.w), h: Math.min(st.h + 4, b.h) }, 2)), m = matrix(), p = new Path2D(); for (let i = 0; i < l.length; i += 4) { const a = at(m, l[i], l[i + 1]), c = at(m, l[i + 2], l[i + 3]); p.moveTo(Math.round(a[0]) + 0.5, Math.round(a[1]) + 0.5); p.lineTo(Math.round(c[0]) + 0.5, Math.round(c[1]) + 0.5); } ants = { sel: sel, key: key, p: p }; }
    return ants.p;
}
setInterval(function () { const st = shown(); if (st && st.sel && app.prefs.extras && !stage.noAnts && !document.hidden && !stage.off) { phase = (phase + 1) % 8; redraw("over"); } }, 110);

export function line(c, x0, y0, x1, y1) { c.beginPath(); c.moveTo(Math.round(x0) + 0.5, Math.round(y0) + 0.5); c.lineTo(Math.round(x1) + 0.5, Math.round(y1) + 0.5); c.stroke(); }
const rgb = function (c, a) { return "rgba(" + c.join(",") + "," + (a === undefined ? 1 : a) + ")"; };

function paintOver() {
    const st = shown();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 1;
    if (!st) { rulers(); return; }
    const p = app.prefs, m = matrix(), c = function (x, y) { return at(m, x, y); };
    if (noGl) { ctx.fillStyle = "#ddd"; ctx.fillText(T("This browser has no WebGL 2, which Photo Studio needs."), 20, 30); }
    // the edge of the canvas
    const q = [c(0, 0), c(st.w, 0), c(st.w, st.h), c(0, st.h)];
    ctx.strokeStyle = "#1c1c1c"; ctx.beginPath(); q.forEach(function (e, i) { ctx[i ? "lineTo" : "moveTo"](Math.round(e[0]) + (i === 0 || i === 3 ? -0.5 : 0.5), Math.round(e[1]) + (i < 2 ? -0.5 : 0.5)); }); ctx.closePath(); ctx.stroke();
    if (p.extras) {
        if (p.grid) { gridLines(st, c); }
        if (p.guides) { ctx.strokeStyle = rgb(p.guideColor); st.guides.concat(stage.newGuide || []).forEach(function (g) { const a = viewBox(), u = g.v ? c(g.at, a.y) : c(a.x, g.at), v = g.v ? c(g.at, a.y + a.h) : c(a.x + a.w, g.at); line(ctx, u[0], u[1], v[0], v[1]); }); }
        if (st.sel && !stage.noAnts) { const l = antLines(st); ctx.strokeStyle = "#fff"; ctx.stroke(l); ctx.strokeStyle = "#000"; ctx.setLineDash([4, 4]); ctx.lineDashOffset = -phase; ctx.stroke(l); ctx.setLineDash([]); ctx.lineDashOffset = 0; }
        extras.forEach(function (f) { ctx.save(); f(ctx, c, st); ctx.restore(); });
    }
    const t = cur();
    if (t && t.draw) { ctx.save(); t.draw(ctx, c, st); ctx.restore(); }
    if (stage.temp && app.tool && app.tool.modal && app.tool.modal() && app.tool.draw) { ctx.save(); app.tool.draw(ctx, c, st); ctx.restore(); }
    if (stage.lines) { ctx.strokeStyle = "#ff2ad4"; stage.lines.forEach(function (l) { const a = c(l[0], l[1]), b = c(l[2], l[3]); line(ctx, a[0], a[1], b[0], b[1]); }); }
    ring();
    if (stage.hud && stage.mouse) { hudBox(stage.hud, stage.mouse.sx + 18, stage.mouse.sy + 22); }
    rulers();
}
const extras = [];
// something that is drawn over the picture whatever the tool: fn(ctx, toScreen, state)
export function addExtra(fn) { extras.push(fn); }

function hudBox(text, x, y) {
    const l = Array.isArray(text) ? text : [text];
    ctx.font = "11px 'Segoe UI', Arial, sans-serif";
    const w = Math.max.apply(null, l.map(function (s) { return ctx.measureText(s).width; })) + 14, h = l.length * 15 + 8;
    x = Math.min(x, W - w - 4); y = Math.min(y, H - h - 4);
    ctx.fillStyle = "rgba(20,20,20,.86)"; ctx.beginPath(); ctx.roundRect(x, y, w, h, 3); ctx.fill();
    ctx.fillStyle = "#f0f0f0"; l.forEach(function (s, i) { ctx.fillText(s, x + 7, y + 16 + i * 15); });
}
function gridLines(st, c) {
    const p = app.prefs, step = p.gridEvery, sub = step / Math.max(1, p.gridParts), show = sub * zoom() / dpr >= 5, s = show ? sub : step;
    if (s * zoom() / dpr < 4) { return; }
    const v = viewBox(), x0 = Math.max(0, v.x), y0 = Math.max(0, v.y), x1 = Math.min(st.w, v.x + v.w), y1 = Math.min(st.h, v.y + v.h);
    const run = function (main) { ctx.strokeStyle = rgb(p.gridColor, main ? 0.75 : 0.35); for (let i = Math.ceil(x0 / s); i * s <= x1; i++) { if ((Math.abs(i * s / step - Math.round(i * s / step)) < 1e-6) === main) { const a = c(i * s, y0), b = c(i * s, y1); line(ctx, a[0], a[1], b[0], b[1]); } } for (let i = Math.ceil(y0 / s); i * s <= y1; i++) { if ((Math.abs(i * s / step - Math.round(i * s / step)) < 1e-6) === main) { const a = c(x0, i * s), b = c(x1, i * s); line(ctx, a[0], a[1], b[0], b[1]); } } };
    if (show) { run(false); }
    run(true);
}

/* ---------- the mouse pointer ---------- */

// what the pointer works with; while a dialog is open that is only its own picker (app.sampler)
function cur() { return stage.temp || (modalOpen() ? app.sampler : app.tool) || null; }

let tipPath = null;
// the outline of a sampled brush tip, -0.5 .. 0.5 of its longer side
function tipLines(t) {
    if (tipPath && tipPath.t === t) { return tipPath.p; }
    const n = Math.max(t.w, t.h), k = Math.max(1, n / 96), w = Math.ceil(t.w / k), h = Math.ceil(t.h / k), d = new Uint8Array(w * h), p = new Path2D(), s = Math.max(w, h);
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { d[y * w + x] = t.d[Math.min(t.h - 1, y * k | 0) * t.w + Math.min(t.w - 1, x * k | 0)] > 100 ? 255 : 0; } }
    contours(Raster.fromRect(1, 255, 0, 0, w, h, d)).forEach(function (l) { l.forEach(function (q, i) { p[i ? "lineTo" : "moveTo"]((q[0] - w / 2) / s, (q[1] - h / 2) / s); }); p.closePath(); });
    tipPath = { t: t, p: p };
    return p;
}
function ring() {
    const t = cur(), m = stage.mouse;
    if (!m || !t || !t.ring || stage.off || !m.inside && !stage.sizing) { return; }
    const r = t.ring(), kind = app.prefs.brushCursor;
    if (!r || kind === "precise") { return; }
    const x = stage.sizing ? stage.sizing.x : m.sx, y = stage.sizing ? stage.sizing.y : m.sy, d = r.size * zoom() / dpr, turn = (app.tab.view.turn - (r.angle || 0) * Math.PI / 180), rd = Math.max(0.03, (r.round || 100) / 100), draw = function () { ctx.beginPath(); if (r.box) { ctx.rect(x - d / 2, y - d / 2, d, d); } else { ctx.ellipse(x, y, Math.max(0.5, d / 2), Math.max(0.5, d / 2 * rd), turn, 0, 7); } ctx.stroke(); };
    if (stage.sizing) { const g = ctx.createRadialGradient(x, y, d / 2 * Math.min(0.98, r.hard / 100), x, y, d / 2); g.addColorStop(0, "rgba(255,40,40,.6)"); g.addColorStop(1, "rgba(255,40,40,0)"); ctx.fillStyle = r.hard >= 99 ? "rgba(255,40,40,.6)" : g; ctx.beginPath(); ctx.ellipse(x, y, d / 2, d / 2 * rd, turn, 0, 7); ctx.fill(); }
    if (r.tip && d > 8) { const p = tipLines(r.tip), q = new Path2D(); q.addPath(p, new DOMMatrix().translate(x, y).rotate(turn * 180 / Math.PI).scale(d, d * rd)); ctx.lineWidth = 2.2; ctx.strokeStyle = "rgba(0,0,0,.55)"; ctx.stroke(q); ctx.lineWidth = 1; ctx.strokeStyle = "#fff"; ctx.stroke(q); }
    else if (d >= 5) { ctx.lineWidth = 2.4; ctx.strokeStyle = "rgba(0,0,0,.5)"; draw(); ctx.lineWidth = 1; ctx.strokeStyle = "#fff"; draw(); }
    if (d < 9 || kind === "cross") { [["rgba(0,0,0,.7)", 3], ["#fff", 1]].forEach(function (s) { ctx.strokeStyle = s[0]; ctx.lineWidth = s[1]; const a = d < 9 ? 5 + d / 2 : 0; ctx.beginPath(); ctx.moveTo(x - a - 4, y + 0.5); ctx.lineTo(x - a, y + 0.5); ctx.moveTo(x + a, y + 0.5); ctx.lineTo(x + a + 4, y + 0.5); ctx.moveTo(x + 0.5, y - a - 4); ctx.lineTo(x + 0.5, y - a); ctx.moveTo(x + 0.5, y + a); ctx.lineTo(x + 0.5, y + a + 4); ctx.stroke(); }); ctx.lineWidth = 1; }
}
export function setCursor() {
    const t = cur(), m = stage.mouse;
    let c = "default";
    if (t && app.tab) { c = t.ring && t.ring() && app.prefs.brushCursor !== "precise" ? "none" : typeof t.cursor === "function" ? t.cursor(m || { x: 0, y: 0, sx: 0, sy: 0 }) : t.cursor || "crosshair"; }
    if (overGuide && !(t && t.ring)) { c = overGuide.v ? "col-resize" : "row-resize"; }
    if (c.slice(0, 5) === "icon:") { const n = c.slice(5).split(","); c = cursorOf(n[0], n[1] || 1, n[2] || 1); }
    if (view.style.cursor !== c) { view.style.cursor = c; }
}

/* ---------- rulers ---------- */

function rulers() {
    const onR = app.prefs.rulers && !!app.tab;
    if (!onR) { return; }
    const v = app.tab.view, u = app.prefs.units, per = perUnit(u, shown().dpi), k = v.z / dpr, o = app.tab.origin || [0, 0], a = v.turn ? null : toScreen(o[0], o[1]);
    [[rx, W, 0], [ry, H, 1]].forEach(function (q) {
        const c = q[0].getContext("2d"), n = q[1], up = q[2];
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.fillStyle = "#535353"; c.fillRect(0, 0, up ? RULE : n, up ? n : RULE);
        c.fillStyle = c.strokeStyle = "#bdbdbd";
        c.font = "9px 'Segoe UI', Arial, sans-serif";
        c.fillRect(up ? RULE - 1 : 0, up ? 0 : RULE - 1, up ? 1 : n, up ? n : 1);
        if (!a) { return; }
        const px = per * k, base = u === "in" ? [1, 2, 4, 8, 16] : [1, 2, 5, 10, 20, 50];
        let step = 1;
        // the distance between numbers: 1, 2, 5, 10 ...
        const want = 62 / px;
        step = Math.pow(10, Math.floor(Math.log10(want)));
        [1, 2, 5, 10].some(function (f) { if (step * f >= want) { step *= f; return true; } return false; });
        void base;
        const parts = 10, s = step / parts, off = a[up], i0 = Math.floor(-off / (s * px)), i1 = Math.ceil((n - off) / (s * px));
        for (let i = i0; i <= i1; i++) {
            const at0 = Math.round(off + i * s * px) , main = i % parts === 0, mid = i % 5 === 0, l = main ? RULE : mid ? 7 : 4;
            if (up) { c.fillRect(RULE - l, at0, l, 1); } else { c.fillRect(at0, RULE - l, 1, l); }
            if (main) { const t = fmt(Math.abs(i / parts * step), 3); if (up) { for (let j = 0; j < t.length; j++) { c.fillText(t[j], 2, at0 + 9 + j * 8); } } else { c.fillText(t, at0 + 2, 8); } }
        }
        const m = stage.mouse;
        if (m && m.inside) { c.fillStyle = "#fff"; const w = Math.round(up ? m.sy : m.sx); for (let i = 0; i < RULE; i += 2) { if (up) { c.fillRect(i, w, 1, 1); } else { c.fillRect(w, i, 1, 1); } } }
    });
}
let overGuide = null;
// is the pointer on a guide that may be moved?
function guideAt(p) { const st = now(); if (!st || !app.prefs.extras || !app.prefs.guides || app.prefs.lockGuides) { return null; } const n = reachOf(4); return st.guides.find(function (g) { return Math.abs((g.v ? p.x : p.y) - g.at) < n; }) || null; }
function dragGuide(e, g, isNew) {
    const st = now(), move = function (ev) {
        const p = place2(ev), out = p.sx < 0 || p.sy < 0 || p.sx > W || p.sy > H;
        let v = ev.altKey && isNew ? !isNew.v : g.v, a = v ? p.x : p.y;
        if (ev.shiftKey) { const s = perUnit(app.prefs.units) * (app.prefs.units === "px" ? Math.max(1, Math.round(10 / zoom())) : 0.25); a = Math.round(a / s) * s; } else { a = Math.round(a); }
        stage.newGuide = out ? [] : [{ v: v, at: a }];
        stage.hud = out ? null : (v ? "X: " : "Y: ") + fmt(a / perUnit(app.prefs.units), 2) + " " + app.prefs.units;
        stage.mouse = p;
        redraw("over");
    };
    app.tab.live = put(st, { guides: st.guides.filter(function (q) { return q !== g; }) });
    move(e);
    hold(move, function () {
        const n = stage.newGuide;
        stage.newGuide = stage.hud = null;
        const l = st.guides.filter(function (q) { return q !== g; }).concat(n);
        if (isNew && !n.length) { app.tab.live = null; redraw(); } else { commit(isNew ? "New Guide" : n.length ? "Move Guide" : "Delete Guide", put(st, { guides: l })); }
    });
}

/* ---------- scroll bars ---------- */

function place() {
    const st = shown(), v = app.tab.view;
    [["x", W, st.w], ["y", H, st.h]].forEach(function (q) {
        const b = bars[q[0]], n = q[1] * dpr / v.z, lo = Math.min(0, v[q[0]] - n / 2), hi = Math.max(q[2], v[q[0]] + n / 2), all = hi - lo, t = b.firstChild;
        const a = (v[q[0]] - n / 2 - lo) / all * 100, l = Math.max(5, n / all * 100), full = n >= q[2] && Math.abs(v[q[0]] - q[2] / 2) < q[2] * 0.02 + 1;
        t.style[q[0] === "x" ? "left" : "top"] = Math.min(a, 100 - l) + "%"; t.style[q[0] === "x" ? "width" : "height"] = l + "%"; t.style.visibility = full ? "hidden" : "";
        b._k = all;
    });
}
function scroller(k) {
    const t = el("i"), b = el("div.scroll." + k, t);
    b.addEventListener("pointerdown", function (e) {
        if (!app.tab || e.button) { return; }
        e.preventDefault();
        const r = b.getBoundingClientRect(), n = k === "x" ? r.width : r.height, all = b._k, from = app.tab.view[k], s = k === "x" ? e.clientX : e.clientY;
        if (e.target !== t) { const f = t.getBoundingClientRect(), dir = (k === "x" ? e.clientX < f.left : e.clientY < f.top) ? -1 : 1; const o = {}; o[k] = from + dir * (k === "x" ? W : H) * dpr / zoom() * 0.9; setView(o); return; }
        hold(function (ev) { const o = {}; o[k] = from + ((k === "x" ? ev.clientX : ev.clientY) - s) / n * all; setView(o); });
    });
    return b;
}
export function scrollX() { return bars.x; }

/* ---------- the pointer ---------- */

function place2(e) {
    const r = view.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, p = app.tab ? toDoc(sx, sy) : [0, 0];
    return { x: p[0], y: p[1], sx: sx, sy: sy, pr: e.pointerType === "pen" ? e.pressure : 1, pen: e.pointerType === "pen", tilt: Math.min(1, Math.hypot(e.tiltX || 0, e.tiltY || 0) / 60), alt: e.altKey, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, inside: sx >= 0 && sy >= 0 && sx < W && sy < H, e: e, button: e.button };
}
export function pointer(e) { return place2(e); }
// a point after something that is not a pointer event changed the view
export function mouseNow() { const m = stage.mouse; if (!m || !app.tab) { return m; } const p = toDoc(m.sx, m.sy); return Object.assign({}, m, { x: p[0], y: p[1] }); }

const temps = {};
// hand, zoom and the like while a key is held; { hand: tool, zoomin, zoomout, move }
export function setTemps(o) { Object.assign(temps, o); }
export function pickTemp() {
    const k = stage.keys, t = app.tool;
    let q = null;
    if (!app.tab || drag) { return; }
    if (k.space) { q = k.alt ? temps.zoomout : k.ctrl ? temps.zoomin : temps.hand; } else if (t && t.temp) { q = t.temp(k); if (q === "move") { q = temps.move; } else if (q === "pick") { q = temps.pick; } }
    if (q !== stage.temp) { if (stage.temp && stage.temp.drop) { stage.temp.drop(); } stage.temp = q || null; redraw("over"); }
    setCursor();
}

// a key let go while another window had the focus is noticed at the next move of the pointer
function sync(e) { const k = stage.keys, c = e.ctrlKey || e.metaKey; if (k.ctrl !== c || k.alt !== e.altKey || k.shift !== e.shiftKey) { k.ctrl = c; k.alt = e.altKey; k.shift = e.shiftKey; pickTemp(); } }

let drag = null, fingers = new Map(), pinch = null;
export function dragging() { return !!drag; }
// a tool that cannot go on says why and lets go
function tell(t, what, p, e, l) { try { t[what](p, e, l); return true; } catch (x) { drag = null; if (what !== "abort" && t.abort) { tell(t, "abort"); } app.fail(x); return false; } }
function down(e) {
    closePop();
    if (e.pointerType === "touch") { fingers.set(e.pointerId, e); if (fingers.size === 2) { startPinch(); return; } if (fingers.size > 2) { return; } }
    if (!app.tab || app.busy) { return; }
    if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
    sync(e);
    const p = place2(e);
    stage.mouse = p;
    let t = cur();
    if (e.button === 1) { t = temps.hand; e.preventDefault(); }
    if (e.button === 2) {
        // Alt and the right button change the size of a brush
        if (e.altKey && t && t.ring && t.ring() && t.resize) { const r = t.ring(), s0 = r.size, h0 = r.hard; stage.sizing = { x: p.sx, y: p.sy }; view.setPointerCapture(e.pointerId); hold(function (ev) { t.resize(Math.max(1, Math.round(s0 + (ev.clientX - e.clientX) * dpr / zoom())), Math.max(0, Math.min(100, Math.round(h0 - (ev.clientY - e.clientY) / 2)))); const q = t.ring(); stage.hud = [T("Diameter:") + " " + q.size + " px", T("Hardness:") + " " + q.hard + "%"]; redraw("over"); }, function () { stage.sizing = stage.hud = null; redraw("over"); }); }
        return;
    }
    if (!t || (e.button && e.button !== 1)) { return; }
    const g = !t.ring && !stage.temp && t.guides !== false && guideAt(p);
    if (g && !modalOpen() && (t.id === "move" || e.ctrlKey)) { dragGuide(e, g); return; }
    view.setPointerCapture(e.pointerId);
    drag = { t: t, id: e.pointerId, p: p };
    if (t.down) { tell(t, "down", p, e); }
    setCursor();
}
function moved(e) {
    if (e.pointerType === "touch") { if (fingers.has(e.pointerId)) { fingers.set(e.pointerId, e); } if (pinch) { doPinch(); return; } }
    sync(e);
    const p = place2(e);
    stage.mouse = p;
    if (drag && drag.id === e.pointerId) {
        const l = drag.t.fine && e.getCoalescedEvents ? e.getCoalescedEvents() : null;
        if (drag.t.move) { tell(drag.t, "move", p, e, l && l.length > 1 ? l.map(place2) : [p]); }
        if (drag) { drag.p = p; }
    } else if (app.tab && !drag) {
        const t = cur(), g = t && !t.ring && (t.id === "move" || e.ctrlKey) ? guideAt(p) : null;
        overGuide = g;
        if (t && t.hover) { tell(t, "hover", p, e); }
    }
    setCursor();
    redraw("over");
    emit("pointer", p);
}
function up(e) {
    fingers.delete(e.pointerId);
    if (pinch) { if (fingers.size < 2) { pinch = null; } return; }
    if (!drag || drag.id !== e.pointerId) { return; }
    const d = drag, p = place2(e);
    drag = null;
    if (e.type === "pointercancel" && d.t.abort) { d.t.abort(); } else if (d.t.up) { tell(d.t, "up", p, e); }
    pickTemp();
    redraw("over");
}
function startPinch() { if (drag) { const d = drag; drag = null; if (d.t.abort) { d.t.abort(); } } const l = Array.from(fingers.values()), a = place2(l[0]), b = place2(l[1]), v = app.tab && app.tab.view; if (v) { pinch = { d: Math.hypot(a.sx - b.sx, a.sy - b.sy), z: v.z, x: (a.sx + b.sx) / 2, y: (a.sy + b.sy) / 2 }; } }
function doPinch() { const l = Array.from(fingers.values()); if (l.length < 2 || !app.tab) { return; } const a = place2(l[0]), b = place2(l[1]), x = (a.sx + b.sx) / 2, y = (a.sy + b.sy) / 2; pan(x - pinch.x, y - pinch.y); pinch.x = x; pinch.y = y; zoomTo(pinch.z * Math.hypot(a.sx - b.sx, a.sy - b.sy) / Math.max(10, pinch.d), x, y); }

function wheel(e) {
    e.preventDefault();
    if (!app.tab || drag) { return; }
    closeMenus();
    const p = place2(e), unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? H : 1, dy = e.deltaY * unit, dx = e.deltaX * unit, fast = e.shiftKey ? 3 : 1;
    // a pinch on a touch pad comes as Ctrl and the wheel without the key
    if (e.ctrlKey && !stage.keys.ctrl) { zoomTo(zoom() * Math.exp(-dy / 110), p.sx, p.sy); return; }
    if (e.altKey !== !!app.prefs.wheelZoom && !(app.prefs.wheelZoom && e.ctrlKey)) { zoomTo(zoom() * Math.pow(1.0025, -Math.max(-120, Math.min(120, dy || dx))), p.sx, p.sy); return; }
    if (e.ctrlKey || e.metaKey) { pan(-(dy + dx) * fast, 0); } else { pan(-dx * fast, -dy * fast); }
}

function menu(e) {
    e.preventDefault();
    if (!app.tab || e.altKey || drag || app.busy || modalOpen()) { return; }
    const t = app.tool, p = place2(e);
    // a tool with a brush shows its brushes
    if (t && t.ring && t.ring() && !t.menu) { app.brushesAt(e.clientX, e.clientY); return; }
    if (t && t.menu) { const l = t.menu(p, e); if (l && l.length) { showMenu(l, e.clientX, e.clientY); } }
}

/* ---------- start ---------- */

function resize() {
    if (!host) { return; }
    const r = view.getBoundingClientRect(), n = devicePixelRatio || 1;
    if (r.width < 1 || r.height < 1) { return; }
    if (r.width === W && r.height === H && n === dpr) { return; }
    W = r.width; H = r.height; dpr = n;
    [glc, over].forEach(function (c) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); });
    rx.width = Math.round(W * dpr); rx.height = Math.round(RULE * dpr); ry.width = Math.round(RULE * dpr); ry.height = Math.round(H * dpr);
    ants = null;
    if (app.tab && app.tab.view.fresh) { firstView(); }
    dirty = 3; frame();
    emit("view");
}
function firstView() { const v = app.tab.view, st = shown(), a = Math.min((W * dpr - 40) / st.w, (H * dpr - 40) / st.h); v.x = st.w / 2; v.y = st.h / 2; v.z = Math.min(1, a >= 1 ? 1 : STEPS.slice().reverse().find(function (q) { return q <= a; }) || a); }

export function initStage() {
    host = document.getElementById("stage");
    glc = el("canvas.glc"); over = el("canvas.over"); rx = el("canvas.rule.x"); ry = el("canvas.rule.y");
    corner = el("div.rule-corner", { title: T("Drag to move the zero point, double-click to put it back") });
    bars = { x: scroller("x"), y: scroller("y") };
    view = el("div.view", glc, over);
    host.append(corner, rx, ry, view, bars.y);
    ctx = over.getContext("2d");
    try { R = new Renderer(glc); stage.R = R; R.onrestore = function () { redraw(); }; } catch (e) { noGl = true; toast(T("This browser has no WebGL 2, which Photo Studio needs."), true); }
    view.addEventListener("pointerdown", down);
    view.addEventListener("pointermove", moved);
    view.addEventListener("pointerup", up);
    view.addEventListener("pointercancel", up);
    view.addEventListener("pointerleave", function () { if (stage.mouse) { stage.mouse = Object.assign({}, stage.mouse, { inside: false }); } redraw("over"); emit("pointer", null); });
    view.addEventListener("wheel", wheel, { passive: false });
    view.addEventListener("contextmenu", menu);
    view.addEventListener("dblclick", function (e) { const t = cur(); if (app.tab && t && t.dbl) { tell(t, "dbl", place2(e), e); } });
    host.addEventListener("auxclick", function (e) { e.preventDefault(); });
    view.addEventListener("mousedown", function (e) { if (e.button === 1) { e.preventDefault(); } });
    [[rx, false], [ry, true]].forEach(function (q) {
        q[0].addEventListener("pointerdown", function (e) { if (e.button || !app.tab) { return; } e.preventDefault(); if (!app.prefs.guides || !app.prefs.extras) { pref("guides", true); pref("extras", true); } dragGuide(e, { v: q[1], at: 0 }, { v: q[1] }); });
        q[0].addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu(Object.keys(UNITS).map(function (u) { return { label: T(UNITS[u]), on: app.prefs.units === u, run: function () { pref("units", u); } }; }), e.clientX, e.clientY); });
        q[0].addEventListener("dblclick", function () { emit("ask", "units"); });
    });
    corner.addEventListener("pointerdown", function (e) { if (!app.tab) { return; } e.preventDefault(); const go = function (ev) { const p = place2(ev); if (p.inside) { app.tab.origin = [Math.round(p.x), Math.round(p.y)]; stage.lines = [[p.x, -1e5, p.x, 1e5], [-1e5, p.y, 1e5, p.y]]; } redraw("over"); }; hold(go, function () { stage.lines = null; redraw("over"); }); });
    corner.addEventListener("dblclick", function () { if (app.tab) { app.tab.origin = null; redraw("over"); } });
    new ResizeObserver(resize).observe(view);
    on("doc", function () { redraw(); });
    on("tab", function () { ants = null; overGuide = null; host.classList.toggle("none", !app.tab); requestAnimationFrame(resize); if (app.tab && app.tab.view.fresh) { firstView(); app.tab.view.fresh = false; } redraw(); setCursor(); emit("view"); });
    on("tool opt", function () { pickTemp(); redraw("over"); });
    on("prefs", function () { host.classList.toggle("ruled", !!app.prefs.rulers); redraw(); });
    host.classList.toggle("ruled", !!app.prefs.rulers);
    host.classList.add("none");
    resize();
}
export { union, opt };
