/*
    Photo Studio - Layer Style: blending options and the effects of a layer,
    global light, scaling effects and turning them into layers
*/

import { app, T, now, commit, live, emit } from "../state.js";
import { el, dialog, form, numField, slider, select, check, well, dial, radio, iconBtn, hold, showPop, closePop } from "../ui.js";
import { patch, lead, put, layer, insert, extent, ALL } from "../../core/model.js";
import { Raster, meet, outer, grow } from "../../core/raster.js";
import { spline } from "../../core/adjust.js";
import { EFFECTS, CONTOURS } from "../../core/factory.js";
import { gradientButton, gradients } from "../tools/fill.js";
import { fxPicture } from "../preview.js";
import { newStyle, styleGrid } from "../panels/adjust.js";
import { modeList, patternPick } from "./basic.js";
import { TYPES } from "./fills.js";
import { scaleFx } from "../render.js";
import { canvasBox, picture, stop } from "../ops.js";

const clone = function (o) { return typeof structuredClone === "function" ? structuredClone(o) : o; };
const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
const LINEAR = CONTOURS[0];

/* ---------- contours ---------- */

function contourPic(c, n) {
    const v = el("canvas", { width: n, height: n }), g = v.getContext("2d"), f = curve(c || LINEAR);
    g.fillStyle = "#e4e4e4"; g.fillRect(0, 0, n, n);
    g.fillStyle = "#5b5b5b"; g.beginPath(); g.moveTo(0, n);
    for (let x = 0; x <= n; x++) { g.lineTo(x, n - f(x / n * 255) / 255 * n); }
    g.lineTo(n, n); g.fill();
    return v;
}
function curve(c) {
    if (c.smooth) { return spline(c.pts); }
    const p = c.pts;
    return function (x) { for (let i = 1; i < p.length; i++) { if (x <= p[i][0]) { const d = p[i][0] - p[i - 1][0]; return d > 0 ? p[i - 1][1] + (p[i][1] - p[i - 1][1]) * (x - p[i - 1][0]) / d : p[i][1]; } } return p[p.length - 1][1]; };
}
function contourButton(value, put1) {
    const b = el("button.ct-pic", { type: "button", title: T("Click to edit the contour") }), show = function () { b.replaceChildren(contourPic(value(), 32)); }, take = function (c) { put1(c); show(); };
    const d = iconBtn("down", T("Click to open the Contour picker"), function () { showPop(d, el("div.ct-grid", CONTOURS.map(function (c) { return el("button", { type: "button", title: T(c.name), onclick: function () { take(c === LINEAR ? null : clone(c)); closePop(); } }, contourPic(c, 40)); }))); });
    b.addEventListener("click", function () { contourDialog(value() || LINEAR, take); });
    show();
    return el("span.opt-gradbox", b, d);
}
function contourDialog(c, done) {
    const o = clone({ name: c.name, pts: c.pts, smooth: !!c.smooth }), N = 220, box = el("canvas.ct-edit", { width: N, height: N, tabindex: "0" }), was = clone(o);
    const draw = function (going) {
        const g = box.getContext("2d"), f = curve(o);
        g.fillStyle = "#3f3f3f"; g.fillRect(0, 0, N, N); g.strokeStyle = "#585858"; g.lineWidth = 1;
        for (let i = 1; i < 4; i++) { const p = i * N / 4 + 0.5; g.beginPath(); g.moveTo(p, 0); g.lineTo(p, N); g.moveTo(0, p); g.lineTo(N, p); g.stroke(); }
        g.strokeStyle = "#eee"; g.beginPath(); for (let x = 0; x <= N; x++) { g.lineTo(x, N - Math.max(0, Math.min(255, f(x / N * 255))) / 255 * N); } g.stroke();
        o.pts.forEach(function (p) { g.fillStyle = "#fff"; g.fillRect(p[0] / 255 * N - 3, N - p[1] / 255 * N - 3, 6, 6); });
        if (going) { done(clone(o)); }
    };
    box.addEventListener("pointerdown", function (e) {
        const r = box.getBoundingClientRect(), at = function (ev) { return [Math.round(Math.max(0, Math.min(255, (ev.clientX - r.left) / r.width * 255))), Math.round(Math.max(0, Math.min(255, 255 - (ev.clientY - r.top) / r.height * 255)))]; }, p = at(e);
        let q = o.pts.find(function (z) { return Math.hypot(z[0] - p[0], z[1] - p[1]) < 11; });
        if (!q) { q = p; o.pts.push(q); o.pts.sort(function (a, b) { return a[0] - b[0]; }); }
        o.name = "Custom"; draw(true);
        let off = false;
        hold(function (ev) {
            const v = at(ev), i = o.pts.indexOf(q), y = ev.clientY < r.top - 30 || ev.clientY > r.bottom + 30;
            if (y && o.pts.length > 2 && i > 0 && i < o.pts.length - 1) { o.pts.splice(i, 1); off = true; draw(true); return; }
            if (off) { if (y) { return; } off = false; o.pts.push(q); o.pts.sort(function (a, b) { return a[0] - b[0]; }); }
            const k = o.pts.indexOf(q);
            q[0] = k === 0 ? 0 : k === o.pts.length - 1 ? 255 : Math.max(o.pts[k - 1][0] + 1, Math.min(o.pts[k + 1][0] - 1, v[0])); q[1] = v[1]; draw(true);
        });
    });
    draw();
    dialog({ title: T("Contour Editor"), clear: true, side: true, body: el("div.form", box, check(T("Smooth"), o.smooth, function (v) { o.smooth = v; draw(true); })), cancel: function () { done(was.name === "Linear" ? null : was); }, buttons: [{ label: T("OK"), main: true }, { label: T("Cancel"), cancel: true }] });
}

/* ---------- the dialog ---------- */

export function styleDialog(key) {
    const st = now(), l0 = lead(st), t = app.tab;
    if (!l0) { stop("No layer is selected."); }
    if (l0.bg) { stop("Styles cannot be applied to the background. Make it a normal layer first."); }
    const o = { op: l0.op, fo: l0.fo, mode: l0.mode, bif: l0.bif ? clone(l0.bif) : null, list: l0.fx ? clone(l0.fx.list) : [], on: !l0.fx || l0.fx.on !== false, light: st.light === undefined ? 120 : st.light, alt: st.alt === undefined ? 30 : st.alt };
    let show = true, page = key || "blend", over = app.sampler;
    const get = function (k) { return o.list.find(function (f) { return f.t === k; }); };
    const made = function () { const list = Object.keys(EFFECTS).map(get).filter(Boolean); return Object.assign(put(patch(st, l0.id, { op: o.op, fo: o.fo, mode: o.mode, bif: o.bif, fx: list.length ? { on: o.on || list.some(function (f) { return f.on; }), list: list.map(function (f) { return Object.assign({}, f); }), open: l0.fx ? l0.fx.open : true } : null }), { light: o.light, alt: o.alt })); };
    const pic = el("div.ls-pic"), fresh = function () { live(show ? made() : null); clearTimeout(fresh.t); fresh.t = setTimeout(function () { pic.replaceChildren(fxPicture({ fx: { on: true, list: o.list.filter(function (f) { return f.on; }).map(function (f) { return Object.assign({}, f, f.global ? { global: false, angle: o.light, alt: o.alt } : null); }) }, op: o.op, fo: o.fo }, 72)); }, 60); };
    const add = function (k) { let f = get(k); if (!f) { const own = (app.prefs.fxDef || {})[k]; f = own ? Object.assign(clone(own), { t: k, on: true }) : EFFECTS[k].def(app.patterns[0]); if (k === "pover" && !f.pat) { f.pat = app.patterns[0] || null; } if (k === "gover") { f.g = clone(gradients()[0]); f.g.stops.forEach(function (s) { s.c = s.c === "fg" ? app.fg.slice() : s.c === "bg" ? app.bg.slice() : s.c; }); } o.list.push(f); } return f; };

    // the parts most effects have
    // slider and number that follow each other
    const line = function (f, k, label, min, max, unit, kx, bend) { kx = kx || 1; const num = numField({ value: f[k] * kx, min: min, max: max, unit: unit, width: 54, put: function (v) { f[k] = v / kx; s.set(v); fresh(); } }), s = slider({ min: min, max: max, value: f[k] * kx, curve: bend, put: function (v) { v = Math.round(v); f[k] = v / kx; num.set(v); fresh(); } }); return el("div.ls-line", el("span.form-label", T(label)), s, num); };
    const mode = function (f, k, c) { return row(T("Blend Mode:"), select(modeList(), f[k || "mode"], function (v) { f[k || "mode"] = v; fresh(); }), c ? well(f[c], function (v) { f[c] = v; fresh(); }, T("Set color")) : null); };
    const tick = function (f, k, label) { return check(T(label), !!f[k], function (v) { f[k] = v; fresh(); }); };
    const pickOf = function (f, k, label, l) { return row(T(label), select(l.map(function (q) { return [q[0], T(q[1])]; }), f[k], function (v) { f[k] = v; fresh(); })); };
    const box = function (title) { return el("fieldset", el("legend", T(title)), el("div.form", Array.from(arguments).slice(1))); };
    const angle = function (f, alt) {
        const g = function () { return f.global !== false; }, a0 = g() ? o.light : f.angle, a = numField({ value: a0, min: -180, max: 180, unit: "\u00B0", width: 54, put: function (v) { setA(v); } }), d = dial(a0, function (v) { setA(v); }), h = alt ? numField({ value: g() ? o.alt : f.alt, min: 0, max: 90, unit: "\u00B0", width: 54, put: function (v) { f.alt = v; if (g()) { o.alt = v; } fresh(); } }) : null;
        const setA = function (v) { f.angle = v; if (g()) { o.light = v; } a.set(v); d.set(v); fresh(); };
        turned = setA;
        return [row(T("Angle:"), d, a, check(T("Use Global Light"), g(), function (v) { f.global = v; if (v) { setA(o.light); if (h) { f.alt = o.alt; h.set(o.alt); } } fresh(); })), alt ? row(T("Altitude:"), h) : null];
    };
    let turned = null;
    const contour = function (f, extra) { return row(T("Contour:"), contourButton(function () { return f.cont; }, function (c) { f.cont = c; fresh(); }), extra); };
    // colour or gradient, for glows
    const paint = function (f) {
        const u = "ls" + Math.random(), pickC = el("input", { type: "radio", name: u, checked: !f.g, onchange: function () { f.keep = f.g; f.g = null; fresh(); } }), pickG = el("input", { type: "radio", name: u, checked: !!f.g, onchange: function () { f.g = f.keep || { name: "Custom", stops: [{ p: 0, c: f.c || [255, 255, 190], m: 0.5 }, { p: 1, c: f.c || [255, 255, 190], m: 0.5 }], alphas: [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 0, m: 0.5 }], smooth: 1 }; b.fresh(); fresh(); } });
        const b = gradientButton(function () { return f.g || f.keep || gradients()[1]; }, function (g) { f.g = clone(g); f.g.stops.forEach(function (s) { s.c = s.c === "fg" ? app.fg : s.c === "bg" ? app.bg : s.c; }); pickG.checked = true; b.fresh(); fresh(); });
        return el("div.form-row", el("span.form-label"), pickC, well(f.c || [255, 255, 190], function (c) { f.c = c; f.g = null; pickC.checked = true; fresh(); }), pickG, b);
    };
    const gradientRows = function (f) { const b = gradientButton(function () { return f.g; }, function (g) { f.g = clone(g); f.g.stops.forEach(function (s) { s.c = s.c === "fg" ? app.fg : s.c === "bg" ? app.bg : s.c; }); b.fresh(); fresh(); }); turned = null; return [row(T("Gradient:"), b, tick(f, "rev", "Reverse")), row(T("Style:"), select(TYPES.map(function (q) { return [q[0], T(q[1])]; }), f.type || "linear", function (v) { f.type = v; fresh(); }), check(T("Align with Layer"), f.align !== false, function (v) { f.align = v; fresh(); })), (function () { const a = numField({ value: f.angle || 0, min: -180, max: 180, unit: "\u00B0", width: 54, put: function (v) { f.angle = v; d.set(v); fresh(); } }), d = dial(f.angle || 0, function (v) { f.angle = v; a.set(v); fresh(); }); return row(T("Angle:"), d, a); }()), line(f, "scale", "Scale:", 10, 150, "%")]; };
    const patternRows = function (f) { return [row(T("Pattern:"), patternPick(f.pat, function (p) { f.pat = p; fresh(); }), el("button.btn", { type: "button", onclick: function () { f.ox = f.oy = 0; fresh(); } }, T("Snap to Origin"))), line(f, "scale", "Scale:", 1, 1000, "%", 1, 3), check(T("Link with Layer"), f.link !== false, function (v) { f.link = v; fresh(); })]; };
    const foot = function (k, f) { return el("div.ls-def", el("button.btn", { type: "button", onclick: function () { app.prefs.fxDef = app.prefs.fxDef || {}; const c = clone(f); delete c.pat; app.prefs.fxDef[k] = c; emit("prefs"); } }, T("Make Default")), el("button.btn", { type: "button", onclick: function () { const d = EFFECTS[k].def(app.patterns[0]); Object.keys(f).forEach(function (q) { delete f[q]; }); Object.assign(f, d); open(k); fresh(); } }, T("Reset to Default"))); };
    const PAGES = {
        styles: function () { return box("Styles", styleGrid(function (s) { o.list = clone(s.fx.list); ["op", "fo", "mode"].forEach(function (k) { if (s[k] !== undefined) { o[k] = s[k]; } }); names(); fresh(); })); },
        blend: function () {
            const list = modeList(l0.kind === "group");
            return [box("General Blending", row(T("Blend Mode:"), select(list, o.mode, function (v) { o.mode = v; fresh(); })), line(o, "op", "Opacity:", 0, 100, "%", 100)), box("Advanced Blending", line(o, "fo", "Fill Opacity:", 0, 100, "%", 100)), box("Blend If", blendIf())];
        },
        drop: function (f) { return [box("Structure", mode(f, "mode", "c"), line(f, "op", "Opacity:", 0, 100, "%", 100), angle(f), line(f, "dist", "Distance:", 0, 250, "px", 1, 2), line(f, "spread", "Spread:", 0, 100, "%"), line(f, "size", "Size:", 0, 250, "px", 1, 2)), box("Quality", contour(f), line(f, "noise", "Noise:", 0, 100, "%")), check(T("Layer Knocks Out Drop Shadow"), f.knock !== false, function (v) { f.knock = v; fresh(); })]; },
        ishadow: function (f) { return [box("Structure", mode(f, "mode", "c"), line(f, "op", "Opacity:", 0, 100, "%", 100), angle(f), line(f, "dist", "Distance:", 0, 250, "px", 1, 2), line(f, "spread", "Choke:", 0, 100, "%"), line(f, "size", "Size:", 0, 250, "px", 1, 2)), box("Quality", contour(f), line(f, "noise", "Noise:", 0, 100, "%"))]; },
        oglow: function (f) { return [box("Structure", mode(f), line(f, "op", "Opacity:", 0, 100, "%", 100), line(f, "noise", "Noise:", 0, 100, "%"), paint(f)), box("Elements", row(T("Technique:"), select([[false, T("Softer")], [true, T("Precise")]], !!f.exact, function (v) { f.exact = v; fresh(); })), line(f, "spread", "Spread:", 0, 100, "%"), line(f, "size", "Size:", 0, 250, "px", 1, 2)), box("Quality", contour(f), line(f, "range", "Range:", 1, 100, "%"))]; },
        iglow: function (f) { return [box("Structure", mode(f), line(f, "op", "Opacity:", 0, 100, "%", 100), line(f, "noise", "Noise:", 0, 100, "%"), paint(f)), box("Elements", row(T("Technique:"), select([[false, T("Softer")], [true, T("Precise")]], !!f.exact, function (v) { f.exact = v; fresh(); })), row(T("Source:"), radio("igsource", [[true, T("Center")], [false, T("Edge")]], !!f.center, function (v) { f.center = v; fresh(); })), line(f, "spread", "Choke:", 0, 100, "%"), line(f, "size", "Size:", 0, 250, "px", 1, 2)), box("Quality", contour(f), line(f, "range", "Range:", 1, 100, "%"))]; },
        satin: function (f) { const a = numField({ value: f.angle, min: -180, max: 180, unit: "\u00B0", width: 54, put: function (v) { f.angle = v; d.set(v); fresh(); } }), d = dial(f.angle, function (v) { f.angle = v; a.set(v); fresh(); }); turned = function (v) { f.angle = v; a.set(v); d.set(v); }; return box("Structure", mode(f, "mode", "c"), line(f, "op", "Opacity:", 0, 100, "%", 100), row(T("Angle:"), d, a), line(f, "dist", "Distance:", 1, 250, "px", 1, 2), line(f, "size", "Size:", 0, 250, "px", 1, 2), contour(f, check(T("Invert"), f.inv !== false, function (v) { f.inv = v; fresh(); }))); },
        cover: function (f) { return box("Color", mode(f, "mode", "c"), line(f, "op", "Opacity:", 0, 100, "%", 100)); },
        gover: function (f) { return box("Gradient", mode(f), line(f, "op", "Opacity:", 0, 100, "%", 100), gradientRows(f)); },
        pover: function (f) { return box("Pattern", mode(f), line(f, "op", "Opacity:", 0, 100, "%", 100), patternRows(f)); },
        stroke: function (f) {
            const F = f.fill, part = function () { return F.t === "color" ? row(T("Color:"), well(F.c || [0, 0, 0], function (c) { F.c = c; fresh(); })) : F.t === "gradient" ? gradientRows(F) : patternRows(F); };
            return [box("Structure", line(f, "size", "Size:", 1, 250, "px", 1, 2), pickOf(f, "pos", "Position:", [["out", "Outside"], ["in", "Inside"], ["mid", "Center"]]), mode(f), line(f, "op", "Opacity:", 0, 100, "%", 100)), el("fieldset", el("legend", T("Fill Type:")), el("div.form", select([["color", T("Color")], ["gradient", T("Gradient")], ["pattern", T("Pattern")]], F.t, function (v) { f.fill = v === "color" ? { t: "color", c: F.c || [0, 0, 0] } : v === "gradient" ? Object.assign(EFFECTS.gover.def(), { t: "gradient", c: F.c }) : { t: "pattern", pat: app.patterns[0] || null, scale: 100, ox: 0, oy: 0, link: true, c: F.c }; open("stroke"); fresh(); }), part()))];
        },
        bevel: function (f) {
            return [box("Structure", pickOf(f, "style", "Style:", [["outer", "Outer Bevel"], ["inner", "Inner Bevel"], ["emboss", "Emboss"], ["pillow", "Pillow Emboss"]]), pickOf(f, "tech", "Technique:", [["smooth", "Smooth"], ["hard", "Chisel Hard"], ["chisel", "Chisel Soft"]]), line(f, "depth", "Depth:", 1, 1000, "%", 1, 2), row(T("Direction:"), radio("bdir", [[false, T("Up")], [true, T("Down")]], !!f.down, function (v) { f.down = v; fresh(); })), line(f, "size", "Size:", 0, 250, "px", 1, 2), line(f, "soft", "Soften:", 0, 16, "px")),
                box("Shading", angle(f, true), row(T("Gloss Contour:"), contourButton(function () { return f.cont; }, function (c) { f.cont = c; fresh(); })), row(T("Highlight Mode:"), select(modeList(), f.hmode, function (v) { f.hmode = v; fresh(); }), well(f.hc, function (c) { f.hc = c; fresh(); })), line(f, "hop", "Opacity:", 0, 100, "%", 100), row(T("Shadow Mode:"), select(modeList(), f.smode, function (v) { f.smode = v; fresh(); }), well(f.sc, function (c) { f.sc = c; fresh(); })), line(f, "sop", "Opacity:", 0, 100, "%", 100))];
        }
    };
    // the two bars of Blend If; Alt pulls the halves of a mark apart
    function blendIf() {
        let ch = "k";
        const def = function () { return [[0, 0, 255, 255], [0, 0, 255, 255]]; }, val = function () { return o.bif && o.bif[ch] || def(); }, hosts = [0, 1].map(function () { return el("div.bif"); }), nums = [0, 1].map(function () { return el("span.bif-nums"); });
        const draw = function () {
            const v = val(), col = { k: "#fff", r: "#f00", g: "#0f0", b: "#00f" }[ch];
            hosts.forEach(function (h, i) {
                const r = v[i], mark = function (k, white) { const j = [k, k + 1], one = r[k] === r[k + 1]; return (one ? [[k, "both"]] : [[k, "a"], [k + 1, "b"]]).map(function (q) { return el("i.bm." + q[1] + (white ? ".w" : ""), { style: "left:" + r[q[0]] / 2.55 + "%", onpointerdown: function (e) { drag(i, j, q[0], q[1] === "both" && !e.altKey); }, title: T("Alt+drag splits the slider") }); }); };
                h.replaceChildren(el("div.bif-bar", { style: "background:linear-gradient(90deg,#000," + col + ")" }), mark(0, false)[0], mark(0, false)[1] || "", mark(2, true)[0], mark(2, true)[1] || "");
                nums[i].textContent = [0, 2].map(function (k) { return r[k] === r[k + 1] ? r[k] : r[k] + " / " + r[k + 1]; }).join("    ");
            });
        };
        const drag = function (i, j, k, both) {
            const b = hosts[i].getBoundingClientRect(); let pick = both ? null : k;
            hold(function (e) {
                const x = Math.round(Math.max(0, Math.min(255, (e.clientX - b.left) / b.width * 255))), all = clone(o.bif || {}), v = all[ch] = all[ch] || def(), r = v[i];
                if (both) { r[j[0]] = r[j[1]] = j[0] === 0 ? Math.min(x, r[2]) : Math.max(x, r[1]); } else { if (pick === k && r[j[0]] === r[j[1]]) { pick = x < r[j[0]] ? j[0] : j[1]; } r[pick] = Math.max(pick ? r[pick - 1] : 0, Math.min(pick < 3 ? r[pick + 1] : 255, x)); }
                const plain = ["k", "r", "g", "b"].every(function (c) { return !all[c] || JSON.stringify(all[c]) === JSON.stringify(def()); });
                ["k", "r", "g", "b"].forEach(function (c) { all[c] = all[c] || def(); });
                o.bif = plain ? null : all; draw(); fresh();
            });
        };
        draw();
        return [select([["k", T("Gray")], ["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]], ch, function (v) { ch = v; draw(); }), el("div.form-line", el("span", T("This Layer:")), nums[0]), hosts[0], el("div.form-line", el("span", T("Underlying Layer:")), nums[1]), hosts[1]];
    }

    const list = el("div.ls-list"), main = el("div.ls-main"), title = el("div.ls-title");
    function names() {
        const item = function (k, name, box1) { return el("div.ls-item" + (page === k ? ".on" : ""), box1, el("button", { type: "button", onclick: function () { if (EFFECTS[k]) { const had = get(k); add(k).on = true; if (!had) { fresh(); } } open(k); fresh(); } }, T(name))); };
        list.replaceChildren(item("styles", "Styles"), item("blend", "Blending Options"), el("hr"));
        Object.keys(EFFECTS).forEach(function (k) { const f = get(k); list.appendChild(item(k, EFFECTS[k].name, el("input", { type: "checkbox", checked: !!(f && f.on), onchange: function () { add(k).on = this.checked; o.on = true; if (this.checked) { open(k); } fresh(); } }))); });
    }
    function open(k) {
        page = k; turned = null;
        const f = EFFECTS[k] ? add(k) : null;
        title.textContent = T(k === "blend" ? "Blending Options" : k === "styles" ? "Styles" : EFFECTS[k].name);
        const p = PAGES[k](f);
        main.replaceChildren.apply(main, [title].concat(p, f ? [foot(k, f)] : []).filter(Boolean));
        names();
    }
    if (EFFECTS[page]) { add(page).on = true; }
    open(page);
    fresh();
    // shadows, overlays and satin follow the mouse over the picture
    let from = null;
    app.sampler = {
        id: "style", cursor: function () { return /drop|ishadow|satin|gover|pover/.test(page) ? "move" : "default"; },
        down: function (p) { const f = get(page); if (!f || !/drop|ishadow|satin|gover|pover/.test(page)) { from = null; return; } const a = (f.global !== false && page !== "satin" ? o.light : f.angle) * Math.PI / 180, e = extent(l0); from = { x: p.x, y: p.y, dx: -Math.cos(a) * f.dist, dy: Math.sin(a) * f.dist, ox: f.ox || 0, oy: f.oy || 0, w: e && e !== ALL ? e.w : st.w, h: e && e !== ALL ? e.h : st.h }; },
        move: function (p) {
            const f = get(page);
            if (!from || !f) { return; }
            const dx = p.x - from.x, dy = p.y - from.y;
            if (page === "gover") { f.ox = from.ox + dx / from.w * 100; f.oy = from.oy + dy / from.h * 100; } else if (page === "pover") { f.ox = Math.round(from.ox + dx); f.oy = Math.round(from.oy + dy); } else { const x = from.dx + dx, y = from.dy + dy; f.dist = Math.min(30000, Math.round(Math.hypot(x, y))); const a = Math.round(Math.atan2(y, -x) * 180 / Math.PI); f.angle = a; if (f.global !== false && page !== "satin") { o.light = a; } }
            fresh();
        },
        up: function () { if (from) { from = null; open(page); } }
    };
    dialog({
        title: T("Layer Style"), side: true, clear: true, cls: "layerstyle", body: el("div.ls", list, main),
        gone: function () { app.sampler = over; clearTimeout(fresh.t); }, cancel: function () { live(null); },
        foot: [el("button.btn", { type: "button", onclick: function () { const l = o.list.filter(function (f) { return f.on; }); newStyle({ on: true, list: l }, o); } }, T("New Style...")), check(T("Preview"), true, function (v) { show = v; fresh(); }), pic],
        buttons: [{ label: T("OK"), main: true, run: function () { live(null); if (app.tab === t) { const s = made(); commit(EFFECTS[page] ? EFFECTS[page].name : "Blending Options", s); } return true; } }, { label: T("Cancel"), cancel: true }]
    });
}

/* ---------- for all effects of a layer ---------- */

export function lightDialog() {
    const st = now(), set = function (v) { return put(st, { light: v.a, alt: v.h }); };
    form(T("Global Light"), [{ key: "a", label: T("Angle:"), type: "angle", value: st.light === undefined ? 120 : st.light, min: -180, max: 180, unit: "\u00B0" }, { key: "h", label: T("Altitude:"), value: st.alt === undefined ? 30 : st.alt, min: 0, max: 90, unit: "\u00B0" }], function (v) { live(null); commit("Global Light", set(v)); }, { preview: function (v, on1, off) { live(on1 && !off ? set(v) : null); } });
}
export function scaleDialog() {
    const st = now(), l = lead(st), set = function (v) { return patch(st, l.id, { fx: scaleFx(l.fx, v.k / 100) }); };
    form(T("Scale Layer Effects"), [{ key: "k", label: T("Scale:"), type: "slide", value: 100, min: 1, max: 1000, unit: "%", curve: 3 }], function (v) { live(null); commit("Scale Effects", set(v)); }, { preview: function (v, on1, off) { live(on1 && !off ? set(v) : null); } });
}
// every effect as pixels on a layer of its own: those outside go below, the others are clipped to the layer
export function layersFromStyle() {
    const st = now(), l = lead(st), e = l && extent(l);
    if (!l || !l.fx || !e || e === ALL) { stop("This layer has no effects that can become layers."); }
    const r = meet(outer(e), grow(canvasBox(st), 400));
    if (!r) { stop("There are no pixels here to change."); }
    const under = [], over = [], list = l.fx.list.filter(function (f) { return f.on; });
    list.forEach(function (f) {
        const outside = f.t === "drop" || f.t === "oglow" || f.t === "stroke" && f.pos !== "in" || f.t === "bevel" && f.style === "outer", name = T("%1's %2", l.name, T(EFFECTS[f.t].name)), q = Object.assign({}, f, { mode: "norm", op: 1, knock: true });
        // alone on a layer whose own pixels do not show
        const at = put(st, { layers: [Object.assign({}, l, { fo: 0, op: 1, mode: "norm", clip: false, fx: { on: true, list: [q] } })] });
        let d = null;
        if (f.t === "cover" || f.t === "gover" || f.t === "pover") { const fill = f.t === "cover" ? { t: "color", c: f.c } : f.t === "gover" ? Object.assign({}, f, { t: "gradient" }) : Object.assign({}, f, { t: "pattern" }); over.push(layer("fill", { name: name, fill: fill, clip: true, op: f.op, mode: f.mode || "norm" })); return; }
        d = picture(at, r, {});
        const m = layer("pixel", { name: name, r: Raster.fromRect(4, st.max, 0, 0, r.w, r.h, d).trim(), x: r.x, y: r.y, op: f.op === undefined ? 1 : f.op, mode: f.t === "bevel" ? "norm" : f.mode || "norm", clip: !outside });
        (outside ? under : over).push(m);
    });
    let s = patch(st, l.id, { fx: null });
    if (under.length) { s = insertBelow(s, under, l.id); }
    if (over.length) { s = insert(s, over, l.id); }
    commit("Create Layers", put(s, { active: [l.id] }));
}
function insertBelow(st, list, id) {
    const go = function (a) { const i = a.findIndex(function (q) { return q.id === id; }); return i >= 0 ? a.slice(0, i).concat(list, a.slice(i)) : a.map(function (q) { return q.kids ? Object.assign({}, q, { kids: go(q.kids) }) : q; }); };
    return put(st, { layers: go(st.layers) });
}
