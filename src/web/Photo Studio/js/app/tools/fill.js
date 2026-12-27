/*
    Photo Studio - Gradient and Paint Bucket
*/

import { app, T, now, commit, opt, setOpt, on } from "../state.js";
import { tool } from "../bars.js";
import { el, showPop, closePop, showMenu, iconBtn } from "../ui.js";
import { stage, toScreen, redraw } from "../stage.js";
import { num, yes, mode, choice, kinds, snapSpots, snapPoint, noLines } from "./kit.js";
import { fillPixels } from "../render.js";
import { GRADIENTS } from "../../core/gradient.js";
import { patternPick } from "../dialogs/basic.js";
import { wand } from "../../core/select.js";
import { Raster } from "../../core/raster.js";
import { fail } from "../commands.js";
import * as O from "../ops.js";

export const gradients = function () { return app.prefs.gradients || GRADIENTS; };
// a gradient as a strip w * h
export function gradientStrip(g, w, h, rev, c) {
    c = c || el("canvas");
    c.width = w; c.height = h;
    const x = c.getContext("2d"), d = fillPixels({ t: "gradient", g: g, type: "linear", angle: 0, fg: app.fg, bg: app.bg, rev: rev, dith: false, ends: [0, 0, w, 0] }, null, { x: 0, y: 0, w: w, h: h }, 255);
    for (let i = 0; i < w; i += 4) { for (let j = 0; j < h; j += 4) { x.fillStyle = (i + j) / 4 % 2 ? "#bbb" : "#fff"; x.fillRect(i, j, 4, 4); } }
    const t = el("canvas", { width: w, height: h });
    t.getContext("2d").putImageData(new ImageData(Uint8ClampedArray.from(d), w, h), 0, 0);
    x.drawImage(t, 0, 0);
    return c;
}
// the pop-up with all gradients; picked(gradient)
export function gradientGrid(picked) {
    const box = el("div.grad-grid");
    gradients().forEach(function (g, i) {
        const b = el("button", { type: "button", tabindex: "-1", title: T(g.name) }, gradientStrip(g, 40, 24));
        b.addEventListener("click", function () { picked(g); });
        b.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu([{ label: T("Edit..."), run: function () { editor(g, picked); } }, { label: T("Delete Gradient"), run: function () { app.prefs.gradients = gradients().filter(function (q, j) { return j !== i; }); b.remove(); } }, { label: T("Reset Gradients"), run: function () { app.prefs.gradients = null; closePop(); } }], e.clientX, e.clientY); });
        box.appendChild(b);
    });
    return box;
}
function editor(g, done) { import("../dialogs/gradient.js").then(function (m) { m.gradientDialog(g, done); }).catch(fail); }
export function gradientButton(value, put) {
    const c = el("canvas.grad-strip"), b = el("button.opt-grad", { type: "button", title: T("Click to edit the gradient") }, c), d = iconBtn("down", T("Click to open the Gradient picker"), function () { showPop(d, gradientGrid(function (g) { put(g); closePop(); })); }), box = el("span.opt-gradbox", b, d);
    b.addEventListener("click", function () { editor(value(), put); });
    box.fresh = function () { const g = value(); if (g) { gradientStrip(g, 92, 16, false, c); } };
    box.fresh();
    return box;
}
export const TYPES = [["linear", "linear", "Linear Gradient"], ["radial", "radial", "Radial Gradient"], ["angle", "angle", "Angle Gradient"], ["reflected", "reflected", "Reflected Gradient"], ["diamond", "diamond", "Diamond Gradient"]];

(function () {
    const get = function () { const o = opt("gradient", { type: "linear", op: 100, mode: "norm", rev: false, dith: true, clear: true, g: null }); if (!o.g || !o.g.stops) { o.g = GRADIENTS[0]; } return o; };
    let g = null;
    tool({
        id: "gradient", name: "Gradient Tool", icon: "gradient", opts: get, strength: "op", modes: true, fine: true, cursor: "crosshair", hint: "Drag from the start to the end of the gradient. Shift keeps to steps of 45 degrees.",
        temp: function (k) { return k.ctrl ? "move" : k.alt ? "pick" : null; },
        down: function (p) { const st = now(), t = O.target(st), q = snapPoint(snapSpots(st, {}), p.x, p.y, p.ctrl); g = { t: t, st: st, a: q, b: q, spots: snapSpots(st, {}) }; },
        move: function (p) { if (!g) { return; } let q = snapPoint(g.spots, p.x, p.y, p.ctrl); if (p.shift) { const dx = q[0] - g.a[0], dy = q[1] - g.a[1], a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4, l = Math.hypot(dx, dy); q = [g.a[0] + Math.cos(a) * l, g.a[1] + Math.sin(a) * l]; } if (stage.keys.space && g.at) { g.a = [g.a[0] + q[0] - g.at[0], g.a[1] + q[1] - g.at[1]]; } g.at = q; g.b = q; stage.hud = [T("L:") + " " + Math.round(Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1])) + " px", (Math.round(-Math.atan2(g.b[1] - g.a[1], g.b[0] - g.a[0]) * 1800 / Math.PI) / 10) + "\u00B0"]; redraw("over"); },
        up: function () {
            const q = g, o = get();
            g = null; noLines();
            if (!q || Math.hypot(q.a[0] - q.b[0], q.a[1] - q.b[1]) < 1) { return; }
            const st = q.st, t = q.t, r = O.region(st, t, true), G = o.clear ? o.g : Object.assign({}, o.g, { alphas: [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }] });
            if (!r) { return; }
            const box = { x: r.x + t.x, y: r.y + t.y, w: r.w, h: r.h }, d = fillPixels({ t: "gradient", g: G, type: o.type, fg: app.fg, bg: app.bg, rev: o.rev, dith: o.dith, ends: [q.a[0], q.a[1], q.b[0], q.b[1]] }, box, box, t.max);
            let n;
            if (t.ch === 1) { const was = t.r.readRect(r.x, r.y, r.w, r.h); for (let i = 0, p = 0; i < was.length; i++, p += 4) { const v = 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2]; d[p] = was[i] + (v - was[i]) * d[p + 3] / 255; } n = O.mixIn(st, t, r, d, { op: o.op / 100 }); } else { n = O.mixIn(st, t, r, d, { op: o.op / 100, mode: o.mode, over: true }); }
            app.tab.fade = { st: st, label: "Gradient" };
            commit("Gradient", t.set(n));
        },
        abort: function () { g = null; noLines(); },
        draw: function (c) { if (!g) { return; } const a = toScreen(g.a[0], g.a[1]), b = toScreen(g.b[0], g.b[1]); [["rgba(255,255,255,.8)", 3], ["#222", 1]].forEach(function (s) { c.strokeStyle = s[0]; c.lineWidth = s[1]; c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.moveTo(a[0] - 4, a[1]); c.lineTo(a[0] + 4, a[1]); c.moveTo(a[0], a[1] - 4); c.lineTo(a[0], a[1] + 4); c.moveTo(b[0] - 4, b[1]); c.lineTo(b[0] + 4, b[1]); c.moveTo(b[0], b[1] - 4); c.lineTo(b[0], b[1] + 4); c.stroke(); }); },
        bar: function (b) { const s = gradientButton(function () { return get().g; }, function (v) { setOpt(get(), "g", v); }); b.add(s); b.fresh(s.fresh); b.sep(); kinds(b, get, "type", TYPES); b.sep(); mode(b, get, true); num(b, get, "op", { label: "Opacity:", min: 1, max: 100, unit: "%" }); b.sep(); yes(b, get, "rev", "Reverse"); yes(b, get, "dith", "Dither", { title: "Hides steps in the colors" }); yes(b, get, "clear", "Transparency", { title: "Uses the transparency of the gradient" }); }
    });
    on("color", function () { if (app.tool && app.tool.id === "gradient") { document.querySelectorAll(".opt-gradbox").forEach(function (n) { n.fresh(); }); } });
})();
(function () {
    const get = function () { return opt("bucket", { from: "fg", pat: null, mode: "norm", op: 100, tol: 32, aa: true, near: true, every: false }); };
    tool({
        id: "bucket", name: "Paint Bucket Tool", icon: "bucket", opts: get, strength: "op", modes: true, cursor: "icon:bucket,15,17", hint: "Fills an area of a similar color.",
        temp: function (k) { return k.ctrl ? "move" : k.alt ? "pick" : null; },
        down: function (p) {
            const st = now(), t = O.target(st), o = get(), x = Math.floor(p.x), y = Math.floor(p.y), b = O.canvasBox(st);
            if (x < 0 || y < 0 || x >= st.w || y >= st.h || (st.sel && !st.sel.pixel(x, y))) { return; }
            let look;
            if (t.ch === 1) { look = O.readRGBA(t, { x: -t.x, y: -t.y, w: st.w, h: st.h }); } else { look = O.look8(st, b, o.every); }
            const m = wand(look, st.w, st.h, x, y, o.tol, o.near, o.aa, 1), box = Raster.fromRect(1, 255, 0, 0, st.w, st.h, m).bounds();
            if (!box) { return; }
            const r = { x: box.x - t.x, y: box.y - t.y, w: box.w, h: box.h }, pat = o.from === "pattern" ? app.patterns.find(function (q) { return q.id === o.pat; }) || app.patterns[0] : null, d = fillPixels(pat ? { t: "pattern", pat: pat, scale: 100 } : { t: "color", c: app.fg }, box, box, t.max);
            for (let j = 0, i = 0; j < box.h; j++) { for (let e = 0; e < box.w; e++, i += 4) { d[i + 3] = d[i + 3] * m[(j + box.y) * st.w + e + box.x] / 255; } }
            if (t.ch === 1) { const was = t.r.readRect(r.x, r.y, r.w, r.h); for (let i = 0, q = 0; i < was.length; i++, q += 4) { const v = 0.3 * d[q] + 0.59 * d[q + 1] + 0.11 * d[q + 2]; d[q] = was[i] + (v - was[i]) * d[q + 3] / 255; } }
            app.tab.fade = { st: st, label: "Paint Bucket" };
            commit("Paint Bucket", t.set(O.mixIn(st, t, r, d, { op: o.op / 100, mode: o.mode, over: t.ch === 4 })));
        },
        bar: function (b) { choice(b, get, "from", "", [["fg", "Foreground"], ["pattern", "Pattern"]], { title: "Source for filling" }); b.add(patternPick(null, function (v) { setOpt(get(), "pat", v.id); })); b.sep(); mode(b, get, true); num(b, get, "op", { label: "Opacity:", min: 1, max: 100, unit: "%" }); b.sep(); num(b, get, "tol", { label: "Tolerance:", min: 0, max: 255, slide: false, width: 44 }); yes(b, get, "aa", "Anti-alias"); yes(b, get, "near", "Contiguous"); yes(b, get, "every", "All Layers"); }
    });
})();
