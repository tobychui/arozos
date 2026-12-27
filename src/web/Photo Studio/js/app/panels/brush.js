/*
    Photo Studio - the Brush, Brush Presets and Clone Source panels
*/

import { app, T, on, emit, setOpt, keepPrefs } from "../state.js";
import { el, clear, icon, iconBtn, slideRow, select, check, toggles, toggle, numField, dragOn } from "../ui.js";
import { panel, showPanel } from "../dock.js";
import { run } from "../commands.js";
import { toolBrush, setBrush, presetGrid, presetMenu, presets, usePreset, savePreset, strokePicture, tipPicture, sizeRows } from "../brushes.js";
import { builtinTips, brush } from "../../core/brush.js";
import { loadKind, saveKind, resetKind, kept } from "../presets.js";
import { redraw } from "../stage.js";

const BY = [["off", "Off"], ["fade", "Fade"], ["pressure", "Pen Pressure"], ["tilt", "Pen Tilt"]], ABY = BY.concat([["initial", "Initial Direction"], ["direction", "Direction"]]);
const PARTS = [["shape", "Shape Dynamics"], ["spread", "Scattering"], ["color", "Color Dynamics"], ["flowing", "Transfer"]], FLAGS = [["noise", "Noise"], ["wet", "Wet Edges"], ["air", "Build-up"], ["smooth", "Smoothing"]];
let part = "tip";

panel({
    id: "brush", name: "Brush", icon: "brush", key: "F5", on: "opt tool presets color", grow: true,
    menu: function () { return [{ label: T("New Brush Preset..."), off: !toolBrush(), run: function () { savePreset(); } }, { label: T("Clear Brush Controls"), off: !toolBrush(), run: function () { const o = toolBrush(), b = o.b; o.b = Object.assign(brush({ size: b.size, hard: b.hard, round: b.round, angle: b.angle, space: b.space }), { tip: b.tip, tipName: b.tipName }); emit("opt"); keepPrefs(); } }]; },
    build: function (body) {
        const nav = el("div.br-nav"), main = el("div.br-main"), pre = el("canvas.br-pre"), foot = el("div.prop-foot", iconBtn("newitem", T("Create new brush"), function () { if (toolBrush()) { savePreset(); } }));
        body.append(el("div.br-top", el("button.btn.small", { type: "button", onclick: function () { showPanel("brushes"); } }, T("Brush Presets"))), el("div.br-body", nav, main), pre, foot);
        let drawn = "", set = [], picture = "";
        const o = function () { return toolBrush(); }, b = function () { return o().b; };
        const row = function (label, lo, hi, get, put, x) { const r = slideRow(Object.assign({ label: T(label), min: lo, max: hi, value: 0, put: function (v) { if (o()) { put(v); } } }, x)); set.push(function () { r.set(get()); }); main.appendChild(r); return r; };
        const drop = function (list, get, put) { const s = select(list.map(function (q) { return [q[0], T(q[1])]; }), "off", put, T("Control")); set.push(function () { s.set(get()); }); main.appendChild(el("div.arow", el("span", T("Control:")), s)); };
        const sub = function (k, v) { setBrush(o(), { [k]: Object.assign({}, b()[k], v) }); };
        const line = function (k, key, label, lo, hi, x) { return row(label, lo, hi, function () { return b()[k][key]; }, function (v) { sub(k, { [key]: v }); }, x); };
        const pages = {
            tip: function () {
                const tips = el("div.br-tips"), names = [null].concat(Object.keys(builtinTips()), Object.keys(app.tips)), ball = el("div.br-ball", el("i")), fx = check(T("Flip X"), false, function (v) { setBrush(o(), { flipX: v }); }), fy = check(T("Flip Y"), false, function (v) { setBrush(o(), { flipY: v }); });
                names.forEach(function (n) { const t = n ? builtinTips()[n] || app.tips[n] : null, p = brush({ size: 40, hard: 90 }); p.tip = t; const e = el("button", { type: "button", title: n ? T(n) : T("Round") }, tipPicture(p, 28, true)); e.onclick = function () { setBrush(o(), { tip: t, tipName: n || undefined }); }; e._n = n; tips.appendChild(e); });
                set.push(function () { Array.from(tips.children).forEach(function (e) { e.classList.toggle("on", (b().tipName || null) === e._n && (!!e._n || !b().tip)); }); });
                main.appendChild(tips);
                row("Size", 1, 5000, function () { return b().size; }, function (v) { setBrush(o(), { size: v }); }, { unit: "px", curve: 4 });
                main.appendChild(el("div.arow", fx, fy));
                set.push(function () { fx.set(b().flipX); fy.set(b().flipY); ball.firstChild.style.transform = "rotate(" + -b().angle + "deg) scaleY(" + b().round / 100 + ")"; });
                main.appendChild(ball);
                dragOn(ball, function (e) { if (!o()) { return; } const r = ball.getBoundingClientRect(), x = e.clientX - r.left - r.width / 2, y = r.top + r.height / 2 - e.clientY; setBrush(o(), { angle: Math.round(Math.atan2(y, x) * 180 / Math.PI) }); });
                row("Angle", -180, 180, function () { return b().angle; }, function (v) { setBrush(o(), { angle: v }); }, { unit: "\u00b0" });
                row("Roundness", 1, 100, function () { return b().round; }, function (v) { setBrush(o(), { round: v }); }, { unit: "%" });
                const h = row("Hardness", 0, 100, function () { return b().hard; }, function (v) { setBrush(o(), { hard: v }); }, { unit: "%" });
                set.push(function () { h.lock(!!b().tip); });
                const c = check(T("Spacing"), true, function (v) { setBrush(o(), { spaceOn: v }); });
                main.appendChild(c); set.push(function () { c.set(b().spaceOn); });
                row("Spacing", 1, 1000, function () { return b().space; }, function (v) { setBrush(o(), { space: v }); }, { unit: "%", curve: 3 });
            },
            shape: function () {
                line("shape", "size", "Size Jitter", 0, 100, { unit: "%" }); drop(BY, function () { return b().shape.sizeBy; }, function (v) { sub("shape", { sizeBy: v }); });
                line("shape", "fade", "Fade", 1, 9999, { curve: 3 }); line("shape", "min", "Minimum Diameter", 0, 100, { unit: "%" });
                line("shape", "angle", "Angle Jitter", 0, 100, { unit: "%" }); drop(ABY, function () { return b().shape.angleBy; }, function (v) { sub("shape", { angleBy: v }); });
                line("shape", "round", "Roundness Jitter", 0, 100, { unit: "%" }); line("shape", "rmin", "Minimum Roundness", 1, 100, { unit: "%" });
            },
            spread: function () {
                line("spread", "amount", "Scatter", 0, 1000, { unit: "%", curve: 2 });
                const c = check(T("Both Axes"), true, function (v) { sub("spread", { both: v }); }); main.appendChild(c); set.push(function () { c.set(b().spread.both); });
                line("spread", "count", "Count", 1, 16); line("spread", "countJ", "Count Jitter", 0, 100, { unit: "%" });
            },
            color: function () { line("color", "mix", "Foreground/Background Jitter", 0, 100, { unit: "%" }); line("color", "hue", "Hue Jitter", 0, 100, { unit: "%" }); line("color", "sat", "Saturation Jitter", 0, 100, { unit: "%" }); line("color", "bri", "Brightness Jitter", 0, 100, { unit: "%" }); line("color", "pure", "Purity", -100, 100, { unit: "%" }); },
            flowing: function () { line("flowing", "op", "Opacity Jitter", 0, 100, { unit: "%" }); drop(BY, function () { return b().flowing.opBy; }, function (v) { sub("flowing", { opBy: v }); }); line("flowing", "flow", "Flow Jitter", 0, 100, { unit: "%" }); drop(BY, function () { return b().flowing.flowBy; }, function (v) { sub("flowing", { flowBy: v }); }); line("flowing", "fade", "Fade", 1, 9999, { curve: 3 }); }
        };
        const build = function () {
            clear(nav); clear(main); set = [];
            nav.appendChild(el("button" + (part === "tip" ? ".on" : ""), { type: "button", onclick: function () { part = "tip"; drawn = ""; fresh(); } }, T("Brush Tip Shape")));
            PARTS.forEach(function (q) {
                const i = el("input", { type: "checkbox", onchange: function () { if (o()) { sub(q[0], { on: i.checked }); } } }), r = el("div" + (part === q[0] ? ".on" : ""), i, el("button", { type: "button", onclick: function () { part = q[0]; if (o() && !b()[q[0]].on) { sub(q[0], { on: true }); } drawn = ""; fresh(); } }, T(q[1])));
                set.push(function () { i.checked = !!b()[q[0]].on; }); nav.appendChild(r);
            });
            FLAGS.forEach(function (q) { const c = check(T(q[1]), false, function (v) { if (!o()) { return; } if (q[0] === "air") { setOpt(o(), "air", v); } else { setBrush(o(), { [q[0]]: v }); } }); set.push(function () { c.set(q[0] === "air" ? o().air : b()[q[0]]); }); nav.appendChild(c); });
            pages[part]();
        };
        const fresh = function () {
            const has = !!(o() && o().b), key = part + Object.keys(app.tips).length;
            if (drawn !== key) { drawn = key; build(); }
            body.classList.toggle("off", !has);
            if (!has) { pre.getContext("2d").clearRect(0, 0, pre.width, pre.height); picture = ""; return; }
            set.forEach(function (f) { f(); });
            const w = Math.max(120, body.clientWidth - 14), sig = JSON.stringify(b(), function (k, v) { return k === "tip" ? undefined : v; }) + w;
            if (sig !== picture) { picture = sig; strokePicture(b(), w, 64, true, pre); }
        };
        return fresh;
    }
});
panel({
    id: "brushes", name: "Brush Presets", icon: "brushes", on: "presets tool", grow: true,
    menu: function () {
        const s = app.prefs.brushStrokes !== false, v = function (k, n) { return { label: T(n), on: s === k, run: function () { app.prefs.brushStrokes = k; keepPrefs(); emit("presets", { kind: "brushes" }); } }; };
        return presetMenu().concat([{ sep: 1 }, v(false, "Small Thumbnail"), v(true, "Stroke Thumbnail"), { sep: 1 }, { label: T("Preset Manager..."), run: function () { run("presetManager", "brushes"); } }, { sep: 1 }, { label: T("Reset Brushes..."), run: function () { resetKind("brushes"); } }, { label: T("Load Brushes..."), run: function () { loadKind("brushes"); } }, { label: T("Save Brushes..."), run: function () { saveKind("brushes"); } }, { label: T("Replace Brushes..."), run: function () { loadKind("brushes", true); } }]);
    },
    build: function (body) {
        const rows = el("div"), grid = el("div.brush-grid"), foot = el("div.prop-foot", iconBtn("brush", T("Toggle the Brush panel"), function () { showPanel("brush"); }), iconBtn("newitem", T("Create new brush"), function () { if (toolBrush()) { savePreset(); } }), iconBtn("trash", T("Delete Brush"), function () { const o = toolBrush(); if (o && presets()[o.preset]) { presets().splice(o.preset, 1); usePreset(Math.max(0, o.preset - 1)); kept("brushes"); } }));
        body.append(rows, grid, foot);
        return function () { clear(rows); if (toolBrush()) { rows.appendChild(sizeRows()); } presetGrid(grid, null, app.prefs.brushStrokes !== false); };
    }
});

/* ---------- Clone Source ---------- */

panel({
    id: "clonesrc", name: "Clone Source", icon: "clonesrc", on: "clone tab",
    build: function (body) {
        const C = app.clone, cur = function () { return C.list[C.at]; }, put = function (o) { Object.assign(cur(), o); emit("clone"); redraw("over"); };
        const five = toggles([0, 1, 2, 3, 4].map(function (i) { return [i, "stamp", T("Clone source %1", i + 1)]; }), C.at, function (v) { C.at = v; emit("clone"); redraw("over"); });
        const n = function (k, x) { return numField(Object.assign({ value: 0, min: -30000, max: 30000, digits: 1, width: 62, put: function (v) { put({ [k]: v }); } }, x)); }, F = { ox: n("ox", { unit: "px", put: function (v) { put({ off: [v, (cur().off || [0, 0])[1]] }); } }), oy: n("oy", { unit: "px", put: function (v) { put({ off: [(cur().off || [0, 0])[0], v] }); } }), w: n("w", { unit: "%", min: 1, max: 400, put: function (v) { put(link ? { w: v, h: v } : { w: v }); } }), h: n("h", { unit: "%", min: 1, max: 400, put: function (v) { put(link ? { w: v, h: v } : { h: v }); } }), angle: n("angle", { unit: "\u00b0", min: -180, max: 180 }) };
        let link = true;
        const lk = toggle("link", T("Maintain aspect ratio"), true, function (v) { link = v; }), fx = toggle("fliph", T("Flip horizontal"), false, function (v) { put({ flipX: v }); }), fy = toggle("flipv", T("Flip vertical"), false, function (v) { put({ flipY: v }); });
        const show = check(T("Show Overlay"), C.show, function (v) { C.show = v; redraw("over"); }), clip = check(T("Clipped"), C.clip, function (v) { C.clip = v; redraw("over"); }), hide = check(T("Auto-Hide"), C.auto, function (v) { C.auto = v; redraw("over"); }), inv = check(T("Invert"), C.inv, function (v) { C.inv = v; redraw("over"); }), op = slideRow({ label: T("Opacity:"), min: 0, max: 100, unit: "%", value: C.op, put: function (v) { C.op = v; redraw("over"); } });
        const from = el("div.dim");
        body.append(el("div.ch-btns", five), from, el("div.ch-grid", el("label.ch-f", "X:", F.ox), el("label.ch-f", "W:", F.w), el("label.ch-f", "Y:", F.oy), el("label.ch-f", "H:", F.h)), el("div.ch-row", lk, icon("angle"), F.angle, iconBtn("reset", T("Reset transform"), function () { put({ w: 100, h: 100, angle: 0, flipX: false, flipY: false }); }), fx, fy), el("hr"), show, op, el("div.arow", clip, hide), inv);
        return function () { const q = cur(); five.set(C.at); F.ox.set(q.off ? q.off[0] : null); F.oy.set(q.off ? q.off[1] : null); F.w.set(q.w); F.h.set(q.h); F.angle.set(q.angle); fx.set(q.flipX); fy.set(q.flipY); const t = app.tabs.find(function (z) { return z === q.tab || z.id === q.tab; }); from.textContent = t ? t.file.name : T("Alt+click with the Clone Stamp Tool to set a source."); };
    }
});
on("tab", function () { emit("clone"); });
