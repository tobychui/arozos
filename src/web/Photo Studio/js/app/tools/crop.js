/*
    Photo Studio - Crop and Perspective Crop
*/

import { app, T, now, opt, setOpt, on, emit } from "../state.js";
import { el, numField, select, iconBtn, showMenu, form } from "../ui.js";
import { tool } from "../bars.js";
import { fail } from "../commands.js";
import { stage, toScreen, redraw, reachOf } from "../stage.js";
import { label, finish, knob, snapSpots, snapPoint, snapBox, Dragger, sizeHud, noLines, yes, choice } from "./kit.js";
import { crop, cropQuad } from "../docops.js";

const RATIOS = [["free", "Unconstrained"], ["orig", "Original Ratio"], null, ["1:1", "1 x 1 (Square)"], ["4:5", "4 x 5 (8 x 10)"], ["8.5:11", "8.5 x 11"], ["3:4", "4 x 3"], ["5:7", "5 x 7"], ["2:3", "2 x 3 (4 x 6)"], ["9:16", "16 x 9"], null, ["size", "Size & Resolution..."]];
const VIEWS = [["thirds", "Rule of Thirds"], ["grid", "Grid"], ["diag", "Diagonal"], ["tri", "Triangle"], ["golden", "Golden Ratio"], ["none", "None"]];
const get = function () { return opt("crop", { ratio: "free", rw: 0, rh: 0, w: 0, h: 0, dpi: 0, drop: true, view: "thirds", shield: true, dark: 75 }); };
const H8 = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
let C = null, G = null, level = false;
const whole = function () { const s = now(); return { x: 0, y: 0, w: s.w, h: s.h, a: 0 }; };
const ratio = function () { const o = get(); return o.rw > 0 && o.rh > 0 ? o.rw / o.rh : 0; };
const turned = function (b, u, v) { const c = Math.cos(b.a), s = Math.sin(b.a), x = (u - 0.5) * b.w, y = (v - 0.5) * b.h; return [b.x + b.w / 2 + x * c - y * s, b.y + b.h / 2 + x * s + y * c]; };
const local = function (b, x, y) { const c = Math.cos(b.a), s = Math.sin(b.a), dx = x - b.x - b.w / 2, dy = y - b.y - b.h / 2; return [dx * c + dy * s, dy * c - dx * s]; };
const same = function () { const w = whole(); return !C || (C.x === w.x && C.y === w.y && C.w === w.w && C.h === w.h && !C.a); };
function fitRatio() { const k = ratio(); if (!k || !C) { return; } const cx = C.x + C.w / 2, cy = C.y + C.h / 2; let w = C.w, h = C.h; if (w / h > k) { w = h * k; } else { h = w / k; } C = { x: cx - w / 2, y: cy - h / 2, w: w, h: h, a: C.a }; }
function setRatio(v) {
    const o = get(), st = now();
    if (v === "size") { form(T("Crop Image Size & Resolution"), [{ key: "w", label: T("Width:"), value: o.w || (st ? st.w : 100), min: 1, max: 30000, unit: "px" }, { key: "h", label: T("Height:"), value: o.h || (st ? st.h : 100), min: 1, max: 30000, unit: "px" }, { key: "dpi", label: T("Resolution:"), value: o.dpi || (st ? st.dpi : 72), min: 1, max: 10000, digits: 2, unit: "ppi" }], function (r) { Object.assign(o, { ratio: "size", w: Math.round(r.w), h: Math.round(r.h), dpi: r.dpi, rw: r.w, rh: r.h }); fitRatio(); emit("opt"); redraw("over"); }, { gone: function () { emit("opt"); } }); return; }
    o.w = o.h = o.dpi = 0;
    if (v === "free") { o.rw = o.rh = 0; } else if (v === "orig") { o.rw = st.w; o.rh = st.h; } else { const p = v.split(":").map(Number), wide = st && st.w > st.h; o.rw = wide ? p[1] : p[0]; o.rh = wide ? p[0] : p[1]; }
    setOpt(o, "ratio", v);
    fitRatio();
    redraw("over");
}
function spot(p) { let n = -1, d = 9; H8.forEach(function (h, i) { const q = turned(C, h[0], h[1]), s = toScreen(q[0], q[1]), e = Math.hypot(s[0] - p.sx, s[1] - p.sy); if (e < d) { d = e; n = i; } }); return n; }
function where(p) { if (!C) { return "new"; } const n = spot(p); if (n >= 0) { return n; } const l = local(C, p.x, p.y); if (Math.abs(l[0]) < C.w / 2 && Math.abs(l[1]) < C.h / 2) { return same() ? "new" : "move"; } return "turn"; }
const ARROW = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"];
function shade(c, s) {
    const o = get(), W = c.canvas.width, H = c.canvas.height, q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(function (k) { const p = turned(C, k[0], k[1]); return s(p[0], p[1]); });
    if (o.shield) { c.fillStyle = "rgba(35,35,35," + (G ? o.dark * 0.7 : o.dark) / 100 + ")"; c.beginPath(); c.rect(0, 0, W, H); q.forEach(function (p, i) { c[i ? "lineTo" : "moveTo"](p[0], p[1]); }); c.closePath(); c.fill("evenodd"); }
    const L = function (u0, v0, u1, v1) { const a = turned(C, u0, v0), b = turned(C, u1, v1), A = s(a[0], a[1]), B = s(b[0], b[1]); c.moveTo(A[0], A[1]); c.lineTo(B[0], B[1]); };
    c.lineWidth = 1; c.strokeStyle = "rgba(255,255,255,.55)"; c.beginPath();
    if (G && G.k === "turn") { for (let i = 1; i < 10; i++) { L(i / 10, 0, i / 10, 1); L(0, i / 10, 1, i / 10); } } else if (o.view === "thirds" || o.view === "golden" || o.view === "grid") { (o.view === "thirds" ? [1 / 3, 2 / 3] : o.view === "golden" ? [0.382, 0.618] : [1, 2, 3, 4, 5, 6, 7].map(function (i) { return i / 8; })).forEach(function (t) { L(t, 0, t, 1); L(0, t, 1, t); }); } else if (o.view === "diag") { const k = Math.min(C.w, C.h), u = k / C.w, v = k / C.h; L(0, 0, u, v); L(1, 0, 1 - u, v); L(0, 1, u, 1 - v); L(1, 1, 1 - u, 1 - v); } else if (o.view === "tri") { L(0, 1, 1, 0); const n = C.w * C.w + C.h * C.h, t = C.h * C.h / n, t2 = C.w * C.w / n; L(0, 0, t, 1 - t); L(1, 1, t2, 1 - t2); }
    c.stroke();
    c.strokeStyle = "#fff"; c.beginPath(); q.forEach(function (p, i) { c[i ? "lineTo" : "moveTo"](p[0], p[1]); }); c.closePath(); c.stroke();
    // corner brackets and side bars, as in a viewfinder
    const u = [Math.cos(C.a), Math.sin(C.a)], n = 14;
    c.lineWidth = 3.5; c.strokeStyle = "#fff"; c.beginPath();
    H8.forEach(function (h) { const p = turned(C, h[0], h[1]), a = s(p[0], p[1]), dx = h[0] === 0 ? 1 : h[0] === 1 ? -1 : 0, dy = h[1] === 0 ? 1 : h[1] === 1 ? -1 : 0, go = function (x, y, X, Y) { c.moveTo(a[0] + x * u[0] - y * u[1], a[1] + x * u[1] + y * u[0]); c.lineTo(a[0] + X * u[0] - Y * u[1], a[1] + X * u[1] + Y * u[0]); }; if (dx && dy) { go(dx * n, 0, 0, 0); go(0, 0, 0, dy * n); } else if (dx) { go(0, -n / 2, 0, n / 2); } else { go(-n / 2, 0, n / 2, 0); } });
    c.stroke();
}
const cropTool = tool({
    id: "crop", name: "Crop Tool", icon: "crop", opts: get, guides: false, hint: "Drag the edges of the box or draw a new one. Drag outside of it to turn it. Press Enter to crop.",
    cursor: function (p) { if (level) { return "icon:ruler,2,18"; } const k = G ? G.k : where(p); return typeof k === "number" ? ARROW[((Math.round(Math.atan2((H8[k][1] - 0.5), (H8[k][0] - 0.5)) / (Math.PI / 4) + C.a / (Math.PI / 4)) % 4) + 4) % 4] : k === "move" ? "icon:move,3,2" : k === "turn" ? "icon:rotate,10,10" : "icon:crop,5,5"; },
    enter: function () { G = null; C = now() ? now().sel && now().sel.bounds() ? Object.assign({ a: 0 }, now().sel.bounds()) : whole() : null; if (C && !now().sel) { fitRatio(); } },
    leave: function () { C = G = null; level = false; },
    modal: function () { return !!C && !same(); },
    commit: function () { try { const o = get(), c = C; if (!c) { return; } C = null; crop(c, { angle: c.a * 180 / Math.PI, drop: o.drop, w: o.w, h: o.h, dpi: o.dpi }); C = whole(); emit("opt"); } catch (e) { C = whole(); fail(e); } },
    cancel: function () { G = null; C = whole(); fitRatio(); noLines(); emit("opt"); },
    down: function (p) {
        const spots = snapSpots(now(), { layers: [] });
        if (level) { G = { k: "level", a: [p.x, p.y], b: [p.x, p.y] }; return; }
        const k = where(p);
        G = { k: k, p: p, c: Object.assign({}, C), spots: spots };
        if (k === "new") { G.drag = new Dragger(p, spots, { ratio: ratio(), free: true }); }
        if (k === "turn") { G.a = Math.atan2(p.y - C.y - C.h / 2, p.x - C.x - C.w / 2); }
    },
    move: function (p) {
        const g = G;
        if (!g) { return; }
        if (g.k === "level") { g.b = [p.x, p.y]; stage.hud = (Math.round(-Math.atan2(g.b[1] - g.a[1], g.b[0] - g.a[0]) * 1800 / Math.PI) / 10) + "\u00B0"; redraw("over"); return; }
        if (g.k === "new") { const r = g.drag.to(p); if (g.drag.moved && r.w > 0 && r.h > 0) { C = Object.assign(r, { a: 0 }); sizeHud(C); } }
        else if (g.k === "move") { let dx = p.x - g.p.x, dy = p.y - g.p.y; if (p.shift) { if (Math.abs(dx) > Math.abs(dy)) { dy = 0; } else { dx = 0; } } const b = { x: g.c.x + dx, y: g.c.y + dy, w: g.c.w, h: g.c.h }, s = g.c.a ? [0, 0] : snapBox(g.spots, b, p.ctrl); C = Object.assign({}, g.c, { x: b.x + s[0], y: b.y + s[1] }); if (!C.a) { C.x = Math.round(C.x); C.y = Math.round(C.y); } }
        else if (g.k === "turn") { let a = g.c.a + Math.atan2(p.y - g.c.y - g.c.h / 2, p.x - g.c.x - g.c.w / 2) - g.a; a = Math.atan2(Math.sin(a), Math.cos(a)); if (p.shift) { a = Math.round(a / (Math.PI / 12)) * Math.PI / 12; } C = Object.assign({}, g.c, { a: a }); stage.hud = (Math.round(a * 1800 / Math.PI) / 10) + "\u00B0"; }
        else {
            const h = H8[g.k], q = g.c.a ? [p.x, p.y] : snapPoint(g.spots, p.x, p.y, p.ctrl), l = local(g.c, q[0], q[1]), mid = p.alt, k = ratio() || (p.shift ? g.c.w / g.c.h : 0);
            let w = g.c.w, H = g.c.h;
            if (h[0] !== 0.5) { w = Math.max(1, (h[0] === 1 ? l[0] : -l[0]) * (mid ? 2 : 1) + (mid ? 0 : g.c.w / 2)); }
            if (h[1] !== 0.5) { H = Math.max(1, (h[1] === 1 ? l[1] : -l[1]) * (mid ? 2 : 1) + (mid ? 0 : g.c.h / 2)); }
            if (k) { if (h[0] === 0.5) { w = H * k; } else if (h[1] === 0.5) { H = w / k; } else if (w / H > k) { H = w / k; } else { w = H * k; } }
            if (!g.c.a) { w = Math.round(w); H = Math.round(H); }
            const cx = mid ? 0 : (h[0] === 1 ? w - g.c.w : h[0] === 0 ? g.c.w - w : 0) / 2, cy = mid ? 0 : (h[1] === 1 ? H - g.c.h : h[1] === 0 ? g.c.h - H : 0) / 2, c = Math.cos(g.c.a), s = Math.sin(g.c.a), X = g.c.x + g.c.w / 2 + cx * c - cy * s, Y = g.c.y + g.c.h / 2 + cx * s + cy * c;
            C = { x: X - w / 2, y: Y - H / 2, w: w, h: H, a: g.c.a };
            sizeHud(C);
        }
        redraw("over");
    },
    up: function () {
        const g = G;
        G = null;
        if (g && g.k === "level" && Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1]) > 3) { let a = Math.atan2(g.b[1] - g.a[1], g.b[0] - g.a[0]); if (Math.abs(a) > Math.PI / 2) { a -= Math.sign(a) * Math.PI; } if (Math.abs(a) > Math.PI / 4) { a -= Math.sign(a) * Math.PI / 2; } level = false; upright(a); }
        noLines(); emit("opt");
    },
    abort: function () { G = null; }, dbl: function () { if (!same()) { this.commit(); } },
    menu: function () { return RATIOS.map(function (r) { return r ? { label: T(r[1]), on: get().ratio === r[0], run: function () { setRatio(r[0]); } } : { sep: 1 }; }).concat([{ sep: 1 }, { label: T("Reset Crop"), run: function () { cropTool.cancel(); } }]); },
    key: function (e, k) {
        if (k === "X" && ratio()) { const o = get(), w = o.rw; o.rw = o.rh; o.rh = w; if (o.w) { const v = o.w; o.w = o.h; o.h = v; } fitRatio(); emit("opt"); redraw("over"); return true; }
        if (k === "O") { const l = VIEWS.map(function (v) { return v[0]; }), o = get(); setOpt(o, "view", l[(l.indexOf(o.view) + 1) % l.length]); redraw("over"); return true; }
        if (k === "Escape" && level) { level = false; emit("opt"); return true; }
        const a = /^(Shift\+)?Arrow(Left|Right|Up|Down)$/.exec(k);
        if (a && C && !same()) { const n = a[1] ? 10 : 1; C = Object.assign({}, C, { x: C.x + ({ Left: -n, Right: n }[a[2]] || 0), y: C.y + ({ Up: -n, Down: n }[a[2]] || 0) }); redraw("over"); return true; }
        return false;
    },
    draw: function (c, s) { if (!C || (G && G.k === "new" && !G.drag.moved)) { return; } shade(c, s); if (G && G.k === "level") { const a = s(G.a[0], G.a[1]), b = s(G.b[0], G.b[1]); c.lineWidth = 1; c.strokeStyle = "#fff"; c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); knob(c, a[0], a[1]); knob(c, b[0], b[1]); } },
    bar: function (b) {
        const s = select(RATIOS.map(function (r) { return r && [r[0], T(r[1])]; }), get().ratio, setRatio), f = function (k, t) { const n = numField({ value: null, min: 0, max: 30000, digits: 2, width: 56, title: T(t), put: function (v) { const o = get(); o[k] = v; o.w = o.h = o.dpi = 0; o.ratio = "own"; fitRatio(); emit("opt"); redraw("over"); } }); b.fresh(function () { const v = get()[k]; n.set(v > 0 ? v : null); }); return n; };
        b.add(s, f("rw", "Width"), iconBtn("swapcol", T("Swap height and width"), function () { cropTool.key(null, "X"); }), f("rh", "Height"));
        b.sep();
        const l = iconBtn("ruler", T("Straighten the image by drawing a line on it"), function () { level = !level; emit("opt"); });
        b.add(l, label("Straighten"));
        b.sep();
        choice(b, get, "view", "View:", VIEWS);
        b.add(iconBtn("gear", T("Set additional crop options"), function (e) { const o = get(); showMenu([{ label: T("Enable Crop Shield"), on: o.shield, run: function () { setOpt(o, "shield", !o.shield); redraw("over"); } }].concat([50, 65, 75, 90, 100].map(function (n) { return { label: T("Opacity: %1%", n), on: o.dark === n, off: !o.shield, run: function () { setOpt(o, "dark", n); redraw("over"); } }; })), 0, 0, e.currentTarget); }));
        yes(b, get, "drop", "Delete Cropped Pixels", { title: "Off: the pixels outside stay in the layers and can be moved back in" });
        b.end(iconBtn("reset", T("Reset the crop box, rotation and aspect ratio"), function () { setRatio("free"); cropTool.cancel(); }));
        finish(b, function () { cropTool.commit(); }, function () { cropTool.cancel(); });
        b.fresh(function () { const o = get(); s.set(o.ratio === "own" ? "free" : o.ratio); l.classList.toggle("on", level); });
    }
});
// turned so that the line drawn lies level, and as large as fits
function upright(a) { const st = now(), c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a)), k = ratio() || st.w / st.h, h = Math.min(st.w / (k * c + s), st.h / (k * s + c)), w = h * k; C = { x: (st.w - w) / 2, y: (st.h - h) / 2, w: w, h: h, a: a }; redraw("over"); }
on("doc", function (e) { if (app.tool === cropTool && !e.live && C && !G && !e.soft) { const st = now(); if (st && cropTool.size !== st.w + "x" + st.h) { C = whole(); fitRatio(); } } if (now()) { cropTool.size = now().w + "x" + now().h; } });

/* ---------- Perspective Crop ---------- */

(function () {
    const get = function () { return opt("perspcrop", { w: 0, h: 0, grid: true }); };
    let q = null, g = null, end = null;
    const at = function (p) { return q ? q.findIndex(function (c) { const s = toScreen(c[0], c[1]); return Math.hypot(s[0] - p.sx, s[1] - p.sy) < 9; }) : -1; };
    const t = tool({
        id: "perspcrop", name: "Perspective Crop Tool", icon: "perspcrop", opts: get, guides: false, hint: "Click the four corners of a surface seen at an angle, or drag a box and move its corners.",
        cursor: function (p) { return q && q.length === 4 ? (at(p) >= 0 ? "icon:direct,4,3" : "icon:move,3,2") : "icon:perspcrop,3,3"; },
        modal: function () { return !!q; }, cancel: function () { q = g = end = null; redraw("over"); emit("opt"); }, leave: function () { q = g = end = null; },
        commit: function () { if (!q || q.length < 4) { return; } const o = get(), L = function (a, b) { return Math.hypot(q[a][0] - q[b][0], q[a][1] - q[b][1]); }, w = o.w || Math.max(1, Math.round(Math.max(L(0, 1), L(3, 2)))), h = o.h || Math.max(1, Math.round(Math.max(L(0, 3), L(1, 2)))), c = q; q = null; try { cropQuad(c, w, h); } catch (e) { fail(e); } emit("opt"); },
        down: function (p) { if (q && q.length === 4) { const i = at(p); g = { i: i, p: p, q: q.map(function (c) { return c.slice(); }) }; return; } if (!q) { q = []; g = { drag: new Dragger(p, snapSpots(now(), { layers: [] }), { free: true }), p: p }; } else { g = { p: p }; } q.push([p.x, p.y]); if (q.length === 4) { sort(); emit("opt"); } redraw("over"); },
        move: function (p) { if (!g) { return; } if (g.q) { const dx = p.x - g.p.x, dy = p.y - g.p.y; q = g.q.map(function (c, i) { return g.i < 0 || g.i === i ? [c[0] + dx, c[1] + dy] : c; }); } else if (g.drag) { const r = g.drag.to(p); if (g.drag.moved && r.w > 1 && r.h > 1) { g.box = r; q = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]]; } } redraw("over"); },
        up: function () { g = null; emit("opt"); noLines(); }, abort: function () { g = null; },
        hover: function (p) { if (q && q.length < 4) { end = [p.x, p.y]; redraw("over"); } },
        dbl: function () { if (q && q.length === 4) { t.commit(); } },
        key: function (e, k) { if (q && k === "Delete" && q.length < 4) { q.pop(); if (!q.length) { q = null; } redraw("over"); return true; } return false; },
        draw: function (c, s) {
            if (!q) { return; }
            const l = q.length === 4 ? q : q.concat(end ? [end] : []);
            c.lineWidth = 1; c.strokeStyle = "#fff"; c.beginPath(); l.forEach(function (p, i) { const a = s(p[0], p[1]); c[i ? "lineTo" : "moveTo"](a[0], a[1]); }); if (q.length === 4) { c.closePath(); } c.stroke();
            if (q.length === 4 && get().grid) { c.strokeStyle = "rgba(255,255,255,.5)"; c.beginPath(); const m = function (a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }; for (let i = 1; i < 6; i++) { [[0, 1, 3, 2], [0, 3, 1, 2]].forEach(function (k) { const a = m(q[k[0]], q[k[1]], i / 6), b = m(q[k[2]], q[k[3]], i / 6), A = s(a[0], a[1]), B = s(b[0], b[1]); c.moveTo(A[0], A[1]); c.lineTo(B[0], B[1]); }); } c.stroke(); }
            q.forEach(function (p) { const a = s(p[0], p[1]); knob(c, a[0], a[1]); });
        },
        bar: function (b) { const f = function (k, t) { const n = numField({ value: null, min: 0, max: 30000, unit: "px", width: 70, title: T(t), put: function (v) { setOpt(get(), k, Math.round(v)); } }); b.fresh(function () { n.set(get()[k] || null); }); return n; }; b.add(label("W:"), f("w", "Width of the new image"), label("H:"), f("h", "Height of the new image"), el("button.btn.small", { type: "button", onclick: function () { const s = now(); setOpt(get(), "w", s.w); setOpt(get(), "h", s.h); } }, T("Front Image")), el("button.btn.small", { type: "button", onclick: function () { setOpt(get(), "w", 0); setOpt(get(), "h", 0); } }, T("Clear"))); b.sep(); yes(b, get, "grid", "Show Grid"); finish(b, function () { t.commit(); }, function () { t.cancel(); }); }
    });
    // clicked in any order: brought into top left, top right, bottom right, bottom left
    function sort() { const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4; q.sort(function (a, b) { return Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx); }); let k = 0, best = Infinity; q.forEach(function (c, i) { if (c[0] + c[1] < best) { best = c[0] + c[1]; k = i; } }); q = q.slice(k).concat(q.slice(0, k)); void reachOf; }
})();
