/*
    Photo Studio - the shape tools, and the part of the options bar they
    share with the pen: Shape, Path or Pixels, fill, stroke, combining
*/

import { app, T, now, live, commit, opt, setOpt, swap } from "../state.js";
import { tool } from "../bars.js";
import { el, showPop, closePop, showMenu, iconBtn, icon, numField, select, toggles, well, pickColor, form } from "../ui.js";
import { stage, toScreen, redraw } from "../stage.js";
import { choice, num, yes, label, snapSpots, Dragger, sizeHud, noLines } from "./kit.js";
import { put, patch, insert, layer, lead, freeName } from "../../core/model.js";
import { Raster } from "../../core/raster.js";
import * as P from "../../core/path.js";
import { css } from "../../core/color.js";
import { renderShape, redraw as again, fillPixels } from "../render.js";
import { active, addSubs } from "../paths.js";
import { gradientGrid } from "./fill.js";
import { GRADIENTS } from "../../core/gradient.js";
import { patternPick } from "../dialogs/basic.js";
import { toolShapes } from "./custom.js";
import * as O from "../ops.js";

// the pens keep their own settings: they draw paths until told otherwise
export const look = function () { const pen = app.tool && /pen$|point$|^convert$/.test(app.tool.id); return opt(pen ? "penlook" : "shape", { how: pen ? "path" : "shape", fill: { t: "fg" }, fillOn: true, stroke: { on: false, w: 3, pos: "in", cap: "butt", join: "miter", dash: null, fill: { t: "color", c: [0, 0, 0] } }, op: "new", mode: "norm", opac: 100, aa: true }); };
const real = function (f) { return !f || f.t === "fg" ? { t: "color", c: app.fg.slice() } : f.t === "pattern" && !f.pat ? { t: "pattern", pat: app.patterns[0] || null, scale: 100, link: true } : JSON.parse(JSON.stringify(Object.assign({}, f, { pat: undefined }))); };
const withPat = function (f) { const r = real(f); if (f && f.pat) { r.pat = f.pat; } return r; };
export const styleOf = function () { const o = look(); return { fill: withPat(o.fill), fillOn: o.fillOn !== false, stroke: o.stroke && o.stroke.on ? Object.assign({}, o.stroke, { fill: withPat(o.stroke.fill) }) : null }; };
const shapeLayer = function () { const st = now(), l = st && st.active.length === 1 && lead(st); return l && l.kind === "shape" ? l : null; };
// what the bar shows: the chosen shape layer, else what the next shape gets
const shown = function () { const l = shapeLayer(), o = look(); return l && o.how === "shape" ? { fill: l.shape.fill, fillOn: l.shape.fillOn !== false, stroke: l.shape.stroke || Object.assign({}, o.stroke, { on: false }) } : { fill: real(o.fill), fillOn: o.fillOn !== false, stroke: o.stroke }; };
function change(o, join) {
    const l = shapeLayer(), k = look();
    if (l && k.how === "shape") { const s = Object.assign({}, l.shape, o); commit("Change Shape", patch(now(), l.id, function (q) { return again(q, now(), { shape: s }); }), { join: join ? "shapelook" : null }); }
    Object.keys(o).forEach(function (q) { k[q] = o[q]; });
    setOpt(k, "fillOn", k.fillOn);
}
// a small picture of a fill
function preview(c, f, on) {
    c.width = 26; c.height = 14;
    const x = c.getContext("2d");
    if (!on || !f) { x.fillStyle = "#fff"; x.fillRect(0, 0, 26, 14); x.strokeStyle = "#e02020"; x.lineWidth = 2; x.beginPath(); x.moveTo(0, 14); x.lineTo(26, 0); x.stroke(); return; }
    if (f.t === "color") { x.fillStyle = css(f.c); x.fillRect(0, 0, 26, 14); return; }
    if (f.t === "pattern" && !f.pat) { return; }
    const d = fillPixels(Object.assign({ fg: app.fg, bg: app.bg }, f, f.t === "gradient" ? { type: "linear", angle: 0 } : { scale: 30 }), { x: 0, y: 0, w: 26, h: 14 }, { x: 0, y: 0, w: 26, h: 14 }, 255);
    x.putImageData(new ImageData(Uint8ClampedArray.from(d), 26, 14), 0, 0);
}
export function paintPop(anchor, get, set) {
    const body = el("div.paint-pop"), rows = el("div");
    const build = function () {
        const v = get(), f = v.f, kind = !v.on ? "none" : f.t;
        rows.textContent = "";
        body.textContent = "";
        const kinds = el("span.toggles"), add = function (id, pic, title, run) { kinds.appendChild(iconBtn(pic, T(title), function () { run(); build(); }, kind === id ? "on" : "")); };
        add("none", "cancel", "No Color", function () { set(f, false); });
        add("color", "fill", "Solid Color", function () { set(f && f.t === "color" ? f : { t: "color", c: app.fg.slice() }, true); });
        add("gradient", "gradient", "Gradient", function () { set(f && f.t === "gradient" ? f : { t: "gradient", g: GRADIENTS[0].stops[0].c === "fg" ? Object.assign({}, GRADIENTS[0], { stops: [{ p: 0, c: app.fg.slice(), m: 0.5 }, { p: 1, c: app.bg.slice(), m: 0.5 }] }) : GRADIENTS[0], type: "linear", angle: 90, scale: 100, ox: 0, oy: 0, rev: false, dith: true, align: true }, true); });
        add("pattern", "patstamp", "Pattern", function () { set(f && f.t === "pattern" ? f : { t: "pattern", pat: app.patterns[0], scale: 100, link: true, ox: 0, oy: 0 }, true); });
        body.append(el("div.paint-head", kinds, kind === "color" ? iconBtn("color", T("Color Picker"), function () { pickColor(T("Color Picker"), f.c, function (c) { set({ t: "color", c: c }, true); }); }) : null), rows);
        if (kind === "color") {
            const g = el("div.swatch-grid"), l = (app.prefs.colorRecent || []).slice(0, 12).map(function (c) { return { c: c }; }).concat(app.swatches ? app.swatches() : []);
            l.forEach(function (s) { g.appendChild(el("button", { type: "button", tabindex: "-1", title: s.n || "", style: "background:" + css(s.c), onclick: function () { set({ t: "color", c: s.c.slice() }, true); build(); } })); });
            rows.append(el("div.form-line", well(f.c, function (c) { set({ t: "color", c: c }, true); }), el("span", T("Click a swatch"))), g);
        } else if (kind === "gradient") {
            rows.append(gradientGrid(function (g) { set(Object.assign({}, get().f, { g: solid(g) }), true); build(); }), el("div.form-line", select([["linear", T("Linear")], ["radial", T("Radial")], ["angle", T("Angle")], ["reflected", T("Reflected")], ["diamond", T("Diamond")]], f.type, function (t) { set(Object.assign({}, get().f, { type: t }), true); }), numField({ value: f.angle, min: -180, max: 180, unit: "\u00B0", width: 56, title: T("Angle"), put: function (a) { set(Object.assign({}, get().f, { angle: a }), true); } }), numField({ value: f.scale || 100, min: 10, max: 150, unit: "%", width: 56, title: T("Scale"), put: function (a) { set(Object.assign({}, get().f, { scale: a }), true); } }), iconBtn("flip", T("Reverse"), function () { set(Object.assign({}, get().f, { rev: !get().f.rev }), true); })));
        } else if (kind === "pattern") { rows.append(el("div.form-line", patternPick(f.pat, function (p) { set(Object.assign({}, get().f, { pat: p }), true); }), numField({ value: f.scale || 100, min: 1, max: 1000, unit: "%", width: 60, title: T("Scale"), put: function (a) { set(Object.assign({}, get().f, { scale: a }), true); } }))); }
    };
    build();
    showPop(anchor, body);
}
// colours of the moment instead of "foreground" and "background"
export function solid(g) { return Object.assign({}, g, { stops: g.stops.map(function (s) { return Object.assign({}, s, { c: s.c === "fg" ? app.fg.slice() : s.c === "bg" ? app.bg.slice() : s.c }); }) }); }
function strokePop(anchor) {
    const s = function () { return shown().stroke; }, set = function (o) { change({ stroke: Object.assign({}, s(), o) }, true); };
    const dash = [[null, "Solid"], [[4, 2], "Dashed"], [[0, 2], "Dotted"]], d = s().dash, at = !d ? 0 : d[0] === 0 ? 2 : 1;
    showPop(anchor, el("div.stroke-pop",
        el("div.form-line", el("span", T("Align:")), toggles([["in", "strokein", T("Inside")], ["mid", "strokemid", T("Center")], ["out", "strokeout", T("Outside")]], s().pos || "mid", function (v) { set({ pos: v }); })),
        el("div.form-line", el("span", T("Caps:")), select([["butt", T("Butt")], ["round", T("Round")], ["square", T("Square")]], s().cap || "butt", function (v) { set({ cap: v }); })),
        el("div.form-line", el("span", T("Corners:")), select([["miter", T("Miter")], ["round", T("Round")], ["bevel", T("Bevel")]], s().join || "miter", function (v) { set({ join: v }); })),
        el("div.form-line", el("span", T("Line:")), select(dash.map(function (q, i) { return [i, T(q[1])]; }), at, function (v) { set({ dash: dash[+v][0], cap: +v === 2 ? "round" : s().cap }); })),
        el("div.form-line", el("span", T("Dash:")), numField({ value: d ? d[0] : 4, min: 0, max: 100, digits: 1, width: 50, put: function (v) { set({ dash: [v, (s().dash || [4, 2])[1]] }); } }), el("span", T("Gap:")), numField({ value: d ? d[1] : 2, min: 0, max: 100, digits: 1, width: 50, put: function (v) { set({ dash: [(s().dash || [4, 2])[0], v] }); } }))));
}
const COMBINE = [["new", "New Layer"], ["add", "Combine Shapes"], ["sub", "Subtract Front Shape"], ["meet", "Intersect Shape Areas"], ["xor", "Exclude Overlapping Shapes"]];
// the front part of the bar; pixels: a tool that may also paint
export function shapeBar(b, pixels, onlyLook) {
    if (!onlyLook) { choice(b, look, "how", "", [["shape", "Shape"], ["path", "Path"]].concat(pixels ? [["pixels", "Pixels"]] : []), { title: "Pick tool mode" }); b.sep(); }
    const c1 = el("canvas.paint-pic"), f = el("button.opt-paint", { type: "button", title: T("Set shape fill type") }, c1), c2 = el("canvas.paint-pic"), s = el("button.opt-paint", { type: "button", title: T("Set shape stroke type") }, c2);
    f.addEventListener("click", function () { paintPop(f, function () { const q = shown(); return { f: q.fill, on: q.fillOn }; }, function (v, on) { change({ fill: v, fillOn: on }, true); }); });
    s.addEventListener("click", function () { paintPop(s, function () { const q = shown().stroke; return { f: q.fill, on: q.on }; }, function (v, on) { change({ stroke: Object.assign({}, shown().stroke, { fill: v, on: on }) }, true); }); });
    const w = numField({ value: 3, min: 0, max: 1000, digits: 2, unit: "px", width: 62, title: T("Set shape stroke width"), put: function (v) { change({ stroke: Object.assign({}, shown().stroke, { w: v, on: v > 0 }) }, true); } }), more = iconBtn("stroke", T("Set shape stroke options"), function () { strokePop(more); }), part = el("span.opt-pair", label("Fill:"), f, label("Stroke:"), s, w, more);
    b.add(part);
    const px = el("span.opt-pair");
    if (pixels) { b.add(px); }
    if (pixels) { const q = { add: function () { Array.from(arguments).forEach(function (n) { if (n) { px.appendChild(n); } }); }, fresh: b.fresh, sep: function () { } }; num(q, look, "opac", { label: "Opacity:", min: 1, max: 100, unit: "%" }); }
    b.sep();
    const op = iconBtn("pathops", T("Path operations"), function () { showMenu(COMBINE.map(function (q) { return { label: T(q[1]), on: look().op === q[0], off: q[0] === "new" && look().how !== "shape", run: function () { setOpt(look(), "op", q[0]); const a = active(now()); if (app.pathParts && a && app.pathParts(a).length && q[0] !== "new") { commit("Path Operations", a.set(withInv(a.subs.map(function (z, i) { return app.pathParts(a).includes(i) ? Object.assign({}, z, { op: q[0] }) : z; }), a.subs))); } } }; }).concat([{ sep: 1 }, { label: T("Merge Shape Components"), off: !active(now()), run: mergeParts }]), 0, 0, op); });
    b.add(op);
    // the size of the chosen shape; a new value scales it from its corner
    const size = function (k) { return numField({ value: null, min: 1, max: 30000, digits: 1, unit: "px", width: 62, title: T(k === "w" ? "Shape width" : "Shape height"), put: function (v) { const a = active(now()), r = a && a.subs.length && P.bounds(a.subs); if (!r || !r[k]) { return; } const f = v / r[k], x = k === "w" ? f : 1, y = k === "h" ? f : 1; commit("Resize Shape", a.set(withInv(P.mapSubs(a.subs, function (u, w2) { return [r.x + (u - r.x) * x, r.y + (w2 - r.y) * y]; }), a.subs))); } }); }, fw = size("w"), fh = size("h");
    b.add(el("span.opt-pair", label("W:"), fw, label("H:"), fh));
    b.fresh(function () { const st = now(), a = st && active(st), r = a && a.subs.length ? P.bounds(a.subs) : null; [[fw, "w"], [fh, "h"]].forEach(function (q) { q[0].set(r ? Math.round(r[q[1]] * 10) / 10 : null); q[0].disabled = !r; }); });
    b.fresh(function () { const q = shown(), pix = look().how === "pixels", path = look().how === "path"; preview(c1, q.fill, q.fillOn); preview(c2, q.stroke.fill, q.stroke.on); w.set(q.stroke.on ? q.stroke.w : 0); part.style.display = pix || path ? "none" : ""; px.style.display = pix ? "" : "none"; });
}
const withInv = function (s, from) { s.inverse = from.inverse; return s; };
export { withInv };
function mergeParts() {
    // all parts become one outline, drawn from what they cover together
    const st = now(), a = active(st);
    if (!a) { return; }
    import("../../core/select.js").then(function (S) { const m = S.fillSubs(a.subs, O.canvasBox(st), false, a.subs.inverse), l = S.contours(m).map(function (c) { const p = P.fit(c, 0.9, 40); p.closed = true; return p; }).filter(function (s) { return s.pts.length > 2; }); l.forEach(function (s, i) { if (i) { s.op = "xor"; } }); commit("Merge Shape Components", a.set(l)); });
}
/*
    One finished outline in document pixels: a new shape layer, a part of the
    chosen one, a path or pixels.
*/
export function place(st, subs, name) {
    const o = look();
    if (o.how === "pixels") {
        const t = O.target(st), s = Object.assign(styleOf(), { fill: { t: "color", c: app.fg }, fillOn: true, stroke: null }), r = renderShape({ subs: subs, fill: s.fill, fillOn: true, stroke: null }, t.max, O.canvasBox(st)), b = r.bounds();
        if (!b) { return st; }
        const box = { x: b.x - t.x, y: b.y - t.y, w: b.w, h: b.h }, d = r.readRect(b.x, b.y, b.w, b.h);
        if (t.ch === 1) { const was = t.r.readRect(box.x, box.y, b.w, b.h); for (let i = 0, p = 0; i < was.length; i++, p += 4) { const v = 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2]; d[p] = was[i] + (v - was[i]) * d[p + 3] / t.max; } }
        return t.set(O.mixIn(st, t, box, d, { op: o.opac / 100, over: t.ch === 4 }));
    }
    const op = o.op === "new" ? "add" : o.op, l = lead(st), part = subs.map(function (s, i) { return Object.assign({}, s, { op: i ? s.op : op }); });
    if (o.how === "path") { const a = active(st); return a && a.kind === "path" ? a.set(withInv(a.subs.concat(part), a.subs), st) : addSubs(st, subs.map(function (s, i) { return Object.assign({}, s, { op: i ? s.op : "add" }); })); }
    if (o.op !== "new" && l && l.kind === "shape" && st.active.length === 1) { const a = active(st); if (a && a.kind === "shape") { return a.set(withInv(a.subs.concat(part), a.subs), st); } }
    const n = layer("shape", { name: freeName(st, T(name)), r: new Raster(4, st.max), shape: Object.assign(styleOf(), { subs: subs }) }), s = insert(st, again(n, st), st.active[st.active.length - 1] || null);
    return put(s, { active: [n.id], target: "layer", path: null });
}

/* ---------- the tools ---------- */

function shapeTool(id, name, d) {
    const get = function () { return opt(id, Object.assign({ size: "free", w: 100, h: 100, mid: false }, d.def)); };
    let g = null;
    const make = function (st) { return place(st, d.make(g.r, get(), g), d.label); };
    const show = function () { g.wait = 0; if (g && g.r && g.r.w > 0 && g.r.h > 0) { live(make(g.st)); } };
    tool({
        id: id, name: name, icon: d.icon || id, opts: get, cursor: "crosshair", hint: d.hint || "Drag to draw. Shift keeps the proportions, Alt draws from the middle, the space bar moves it while dragging.",
        temp: function (k) { return k.ctrl ? "pathsel" : null; },
        down: function (p) {
            const st = now(), o = get();
            if (look().how === "pixels") { O.target(st); }
            g = { st: st, p: p, d: new Dragger(p, snapSpots(st, { layers: [] }), { free: true, ratio: o.size === "ratio" ? o.w / o.h : o.size === "square" ? 1 : 0, size: o.size === "size" ? [o.w, o.h] : null }), r: null };
        },
        move: function (p) {
            if (!g) { return; }
            g.r = d.line ? lineBox(g, p) : g.d.to(p);
            if (d.line) { stage.hud = [T("L:") + " " + Math.round(Math.hypot(g.b[0] - g.a[0], g.b[1] - g.a[1])) + " px", (Math.round(-Math.atan2(g.b[1] - g.a[1], g.b[0] - g.a[0]) * 1800 / Math.PI) / 10) + "\u00B0"]; } else { sizeHud(g.r); }
            if (look().how === "shape" || look().how === "path") { if (!g.wait) { g.wait = requestAnimationFrame(show); } } else { redraw("over"); }
        },
        up: function (p) {
            const q = g;
            if (!q) { return; }
            cancelAnimationFrame(q.wait);
            noLines();
            if (!q.d.moved && !d.line || (d.line && (!q.a || Math.hypot(q.a[0] - q.b[0], q.a[1] - q.b[1]) < 1))) { g = null; live(null); if (!d.line) { ask(p, name, get(), function (w, h, mid) { g = { st: now(), p: p, r: { x: Math.round(mid ? p.x - w / 2 : p.x), y: Math.round(mid ? p.y - h / 2 : p.y), w: w, h: h } }; const s = make(g.st); g = null; commit(name, s); }); } return; }
            if (!q.r || q.r.w < 0.5 && q.r.h < 0.5) { g = null; live(null); return; }
            const s = make(q.st);
            g = null;
            commit(name, s);
        },
        abort: function () { if (g) { cancelAnimationFrame(g.wait); } g = null; live(null); noLines(); },
        key: function (e, k) { if (k === "Enter" || k === "Escape") { const st = now(); if (st && st.path && st.path !== "none") { live(null); swap(put(st, { path: "none" })); return true; } } return false; },
        draw: function (c) { if (g && g.r && look().how === "pixels") { const s = d.make(g.r, get(), g); c.lineWidth = 1; [["#000", 2.6], ["#fff", 1]].forEach(function (z) { c.strokeStyle = z[0]; c.lineWidth = z[1]; c.beginPath(); P.trace(P.mapSubs(s, function (x, y) { return toScreen(x, y); }), c); c.stroke(); }); } },
        bar: function (b) {
            shapeBar(b, true);
            if (!d.line) { const m = iconBtn("gear", T("Geometry options"), function () { const o = get(); showPop(m, el("div.stroke-pop", el("div.form-line", select([["free", T("Unconstrained")], ["square", T(id === "ellipse" ? "Circle" : "Square")], ["size", T("Fixed Size")], ["ratio", T("Proportional")]], o.size, function (v) { setOpt(get(), "size", v); })), el("div.form-line", el("span", T("W:")), numField({ value: o.w, min: 0.1, max: 30000, digits: 1, width: 60, put: function (v) { setOpt(get(), "w", v); } }), el("span", T("H:")), numField({ value: o.h, min: 0.1, max: 30000, digits: 1, width: 60, put: function (v) { setOpt(get(), "h", v); } })))); }); b.add(m); }
            if (d.bar) { b.sep(); d.bar(b, get); }
        }
    });
}
// a click without dragging asks for the size
function ask(p, name, o, go) { form(T("Create %1", T(name.replace(" Tool", ""))), [{ key: "w", label: T("Width:"), value: o.w, min: 1, max: 30000, unit: "px" }, { key: "h", label: T("Height:"), value: o.h, min: 1, max: 30000, unit: "px" }, { key: "mid", type: "check", label: T("From Center"), value: o.mid }], function (v) { o.w = v.w; o.h = v.h; o.mid = v.mid; go(v.w, v.h, v.mid); }); }
function lineBox(g, p) { const q = g.d.fix(g.d.spots, p); let a = g.d.a, b = q; if (stage.keys.space && g.at) { g.d.a = a = [a[0] + q[0] - g.at[0], a[1] + q[1] - g.at[1]]; } g.at = q; if (p.shift) { const t = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) * Math.PI / 4, l = Math.hypot(b[0] - a[0], b[1] - a[1]); b = [a[0] + Math.cos(t) * l, a[1] + Math.sin(t) * l]; } g.a = a; g.b = b; g.d.moved = true; return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]) || 0.01, h: Math.abs(a[1] - b[1]) || 0.01 }; }
shapeTool("rect", "Rectangle Tool", { label: "Rectangle", make: function (r) { return [P.rect(r.x, r.y, r.w, r.h)]; } });
shapeTool("roundrect", "Rounded Rectangle Tool", { label: "Rounded Rectangle", def: { r: 10 }, make: function (r, o) { return [P.roundRect(r.x, r.y, r.w, r.h, o.r)]; }, bar: function (b, get) { num(b, get, "r", { label: "Radius:", min: 0, max: 1000, unit: "px" }); } });
shapeTool("ellipse", "Ellipse Tool", { label: "Ellipse", make: function (r) { return [P.ellipse(r.x, r.y, r.w, r.h)]; } });
shapeTool("polygon", "Polygon Tool", {
    label: "Polygon", def: { n: 5, star: false, dent: 50, round: false }, hint: "Drag from the middle outwards; the direction turns the shape.",
    make: function (r, o, g) { const a = g.d ? g.d.a : [r.x + r.w / 2, r.y + r.h / 2], b = g.d ? g.d.b : [a[0], r.y], q = Math.hypot(b[0] - a[0], b[1] - a[1]) || Math.max(r.w, r.h) / 2; return [P.polygon(a[0], a[1], q, Math.round(o.n), Math.atan2(b[1] - a[1], b[0] - a[0]), o.star ? o.dent : 0, o.round)]; },
    bar: function (b, get) { num(b, get, "n", { label: "Sides:", min: 3, max: 100, slide: false }); yes(b, get, "star", "Star"); num(b, get, "dent", { label: "Indent Sides By:", min: 1, max: 99, unit: "%", off: function () { return !get().star; } }); yes(b, get, "round", "Smooth Corners"); }
});
shapeTool("line", "Line Tool", {
    label: "Shape", line: true, def: { weight: 1, start: false, end: false, width: 500, len: 1000, dent: 0 }, hint: "Drag to draw a line. Shift keeps to steps of 45 degrees.",
    make: function (r, o, g) { return [P.line(g.a[0], g.a[1], g.b[0], g.b[1], o.weight, o.start || o.end ? { start: o.start, end: o.end, len: o.len, width: o.width, dent: o.dent } : null)]; },
    bar: function (b, get) { num(b, get, "weight", { label: "Weight:", min: 0.5, max: 1000, digits: 1, unit: "px" }); const m = iconBtn("gear", T("Arrowheads"), function () { const o = get(), f = function (k, t, lo, hi) { return el("div.form-line", el("span", T(t)), numField({ value: o[k], min: lo, max: hi, unit: "%", width: 64, put: function (v) { setOpt(get(), k, v); } })); }, c = function (k, t) { const i = el("input", { type: "checkbox" }); i.checked = o[k]; i.addEventListener("change", function () { setOpt(get(), k, i.checked); }); return el("label.check", i, T(t)); }; showPop(m, el("div.stroke-pop", el("div.form-line", c("start", "Start"), c("end", "End")), f("width", "Width:", 10, 1000), f("len", "Length:", 10, 5000), f("dent", "Concavity:", -50, 50))); }); b.add(m); }
});
shapeTool("shape", "Custom Shape Tool", {
    label: "Shape", def: { pick: "heart" }, hint: "Drag to draw the shape chosen in the options bar.",
    make: function (r, o) { const s = toolShapes().find(function (q) { return q.id === o.pick; }) || toolShapes()[0]; return P.mapSubs(s.subs, function (x, y) { return [r.x + x * r.w, r.y + y * r.h]; }); },
    bar: function (b, get) {
        const pic = el("span.shape-pic"), e = el("button.opt-shape", { type: "button", title: T("Click to open the Custom Shape picker") }, pic, icon("down"));
        e.addEventListener("click", function () { const g = el("div.shape-grid"); toolShapes().forEach(function (s) { const q = el("button", { type: "button", title: T(s.name), class: s.id === get().pick ? "on" : "" }, shapePic(s, 34)); q.addEventListener("click", function () { setOpt(get(), "pick", s.id); closePop(); }); g.appendChild(q); }); showPop(e, g); });
        b.add(label("Shape:"), e);
        b.fresh(function () { const s = toolShapes().find(function (q) { return q.id === get().pick; }) || toolShapes()[0]; pic.replaceChildren(shapePic(s, 20)); });
    }
});
export function shapePic(s, n) { const p = new Path2D(), c = el("canvas", { width: n * 2, height: n * 2, style: "width:" + n + "px;height:" + n + "px" }), k = s.k || 1, w = k > 1 ? n * 1.8 : n * 1.8 * k, h = k > 1 ? n * 1.8 / k : n * 1.8, g = c.getContext("2d"); P.trace(P.mapSubs(s.subs, function (x, y) { return [n + (x - 0.5) * w, n + (y - 0.5) * h]; }), p); g.fillStyle = "#e4e4e4"; g.fill(p, "evenodd"); return c; }
