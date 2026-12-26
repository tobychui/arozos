/*
    Vector Studio - panels: Color, Color Guide, Swatches, Graphic Styles,
    Stroke, Gradient, Transparency
*/

import { app, doc, sel, commit, T, pref, setSel, emit } from "../state.js";
import { el, clear, numField, select, slider, iconBtn, dragOn, showMenu, form } from "../ui.js";
import { panel } from "../dock.js";
import { look, painted, setPaint, setStroke, setOpacity, setBlend, setWhich, swapPaints, setMany, fitted } from "../paint.js";
import { showPaint, css, current, currentColor, setColor, editPaint, useGradient, putSwatch, swatchGrid, swatchMenu, addSwatch, samePaint, MODES, hexField } from "../pick.js";
import { profOptions, nibOptions, nibKey, NIBS } from "../bars.js";
import { run } from "../commands.js";
import { solid, isGradient, clonePaint, hex, harmony, HARMONIES, rgbOf, rgbToHsb, hsbToRgb, mix, clamp, gradientAngle, stopAt, cleanPaint } from "../../core/color.js";
import { BLENDS, walk, touch, defaultSwatches } from "../../core/model.js";
import { cleanEffect } from "../../core/fx.js";
import { ARROWS } from "../../core/offset.js";

const row = function () { return el.apply(null, ["div.prow"].concat(Array.from(arguments))); };
const cap = function (t) { return el("span.plabel", t); };
export function miniWells() {
    const s = el("button.well.stroke", { type: "button", onclick: function () { setWhich("stroke"); }, ondblclick: function () { editPaint("stroke"); } }), f = el("button.well.fill", { type: "button", onclick: function () { setWhich("fill"); }, ondblclick: function () { editPaint("fill"); } }), w = el("div.wells.mini", s, f, iconBtn("swap", T("Swap Fill and Stroke"), swapPaints, "swap"));
    w.show = function () { const l = look(); showPaint(f, l.fill, l.mixed.fill); showPaint(s, l.stroke, l.mixed.stroke); w.classList.toggle("front-stroke", app.which === "stroke"); };
    return w;
}

/* ---------- Color ---------- */

panel({
    id: "color", name: "Color", icon: "pcolor", on: "sel change paint tab prefs",
    menu: function () { return Object.keys(MODES).map(function (m) { return { label: T(m), on: app.prefs.colorMode === m, run: function () { pref("colorMode", m); } }; }).concat([{ sep: 1 }, { label: T("Invert"), run: function () { const v = rgbOf(currentColor()); setColor(hex(255 - v[0], 255 - v[1], 255 - v[2])); } }, { label: T("Complement"), run: function () { setColor(harmony(currentColor(), "Complementary")[3]); } }, { label: T("Color Picker"), run: function () { editPaint(app.which); } }]); },
    build: function (body) {
        const wells = miniWells(), rows = el("div.sliders"), hx = hexField("#000000", function (c) { setColor(c); }), spectrum = el("canvas.spectrum", { width: 220, height: 28 });
        let mode = "", bars = [], keep = null, busy = false;
        const make = function () {
            mode = MODES[app.prefs.colorMode] ? app.prefs.colorMode : "HSB";
            clear(rows);
            bars = MODES[mode].list.map(function (d, i) {
                const put = function (x, live) { const v = keep.slice(); v[i] = x; keep = v; const q = MODES[mode].put(v); busy = true; setColor(hex(q[0], q[1], q[2]), live); busy = false; paintBars(); };
                const s = slider(0, d[1], 0, put), n = numField({ min: 0, max: d[1], digits: 0, unit: d[2], width: 48, put: function (x) { put(x, false); } });
                rows.appendChild(row(cap(d[0]), s, n));
                return { s: s, n: n, max: d[1] };
            });
        };
        const paintBars = function () {
            bars.forEach(function (b, i) {
                const at = function (x) { const v = keep.slice(); v[i] = x; const q = MODES[mode].put(v); return hex(q[0], q[1], q[2]); }, l = [];
                for (let k = 0; k <= 6; k++) { l.push(at(b.max * k / 6)); }
                b.s.style.setProperty("--track", "linear-gradient(90deg," + l.join(",") + ")");
                b.s.set(keep[i]);
                b.n.set(keep[i]);
            });
        };
        const c = spectrum.getContext("2d"), hue = c.createLinearGradient(24, 0, 220, 0);
        for (let k = 0; k <= 6; k++) { const q = hsbToRgb(k * 60 % 360, 100, 100); hue.addColorStop(k / 6, hex(q[0], q[1], q[2])); }
        c.fillStyle = hue; c.fillRect(24, 0, 196, 28);
        const dark = c.createLinearGradient(0, 0, 0, 28);
        dark.addColorStop(0, "#fff"); dark.addColorStop(0.5, "rgba(255,255,255,0)"); dark.addColorStop(0.5, "rgba(0,0,0,0)"); dark.addColorStop(1, "#000");
        c.fillStyle = dark; c.fillRect(24, 0, 196, 28);
        c.fillStyle = "#fff"; c.fillRect(0, 0, 11, 28); c.fillStyle = "#000"; c.fillRect(12, 0, 11, 28);
        dragOn(spectrum, function (e) { const r = spectrum.getBoundingClientRect(), x = clamp(Math.round((e.clientX - r.left) / r.width * 220), 0, 219), y = clamp(Math.round((e.clientY - r.top) / r.height * 28), 0, 27), d = c.getImageData(x, y, 1, 1).data; setColor(hex(d[0], d[1], d[2]), true); }, function () { commit(app.which === "fill" ? T("Fill") : T("Stroke")); });
        body.appendChild(el("div.colorrow", wells, el("div.grow", rows, row(hx, el("span.grow"), iconBtn("nonep", T("None"), function () { putSwatch(null); }), iconBtn("plus", T("New Swatch"), function () { addSwatch(current() || solid(currentColor())); })))));
        body.appendChild(spectrum);
        return function () {
            wells.show();
            if (busy) { return; }
            if (mode !== app.prefs.colorMode || !bars.length) { make(); }
            const cc = currentColor(), q = keep && MODES[mode].put(keep);
            // greys have no hue and black no saturation: keep the old ones
            if (!q || keep.length !== bars.length || hex(q[0], q[1], q[2]) !== cc) { const v = MODES[mode].get(cc); if (mode === "HSB" && keep && keep.length === 3) { if (!v[1]) { v[0] = keep[0]; } if (!v[2]) { v[0] = keep[0]; v[1] = keep[1]; } } keep = v; }
            hx.lastChild.set(cc);
            paintBars();
            rows.classList.toggle("dim", !current());
        };
    }
});

/* ---------- Color Guide ---------- */

// the base follows the color in use, except for colors taken from the guide itself
let base = "#3d8ee6", rule = "Complementary", known = "", taken = "";
panel({
    id: "guide", name: "Color Guide", icon: "pguide", on: "paint sel tab",
    menu: function () { return [{ label: T("Save Colors as Swatches"), off: function () { return !doc(); }, run: function () { harmony(base, rule).forEach(function (c) { doc().swatches.push(solid(c)); }); commit(T("New Swatch")); } }]; },
    build: function (body) {
        const from = el("button.sw.big", { type: "button", title: T("Use the current color as the base"), onclick: function () { base = currentColor(); show(); } }), strip = el("div.hstrip"), grid = el("div.shades");
        const pick = select(Object.keys(HARMONIES).map(function (k) { return [k, T(k)]; }), rule, function (v) { rule = v; show(); });
        const chip = function (c) { const b = el("button.sw", { type: "button", title: c.toUpperCase(), onclick: function () { taken = c; setColor(c); } }); b.style.background = c; return b; };
        const show = function () {
            const now = current() ? currentColor() : "";
            if (now && now !== known && now !== taken) { base = now; }
            known = now;
            from.style.background = base;
            clear(strip);
            clear(grid);
            const l = harmony(base, rule);
            l.forEach(function (c) { strip.appendChild(chip(c)); });
            l.forEach(function (c) { const line = el("div.shade"); for (let i = -4; i <= 4; i++) { line.appendChild(chip(i < 0 ? mix(c, "#000000", -i / 5) : mix(c, "#ffffff", i / 5))); } grid.appendChild(line); });
        };
        body.appendChild(row(from, strip));
        body.appendChild(row(pick));
        body.appendChild(el("div.shadehead", el("span", T("Shades")), el("span", T("Tints"))));
        body.appendChild(grid);
        show();
        return show;
    }
});

/* ---------- Swatches ---------- */

app.selectPaint = function (p) {
    const l = [];
    walk(doc().root, function (n) { if (n.hidden || n.locked) { return false; } if ((n.type === "path" || n.type === "text") && (samePaint(n.fill, p) || (n.sw > 0 && samePaint(n.stroke, p)))) { l.push(n); } return true; });
    setSel(l);
};
panel({
    id: "swatches", name: "Swatches", icon: "pswatch", on: "paint sel tab change", calm: true,
    menu: function () {
        const off = function () { return !doc(); };
        return [{ label: T("Add Used Colors"), off: off, run: function () { walk(doc().root, function (n) { [n.fill, n.sw > 0 ? n.stroke : null].forEach(function (p) { if (p && p.t === "solid" && !doc().swatches.some(function (s) { return samePaint(s, p); })) { doc().swatches.push(clonePaint(p)); } }); return true; }); commit(T("Add Used Colors")); } },
            { label: T("Delete Unused"), off: off, run: function () { const used = []; walk(doc().root, function (n) { used.push(n.fill, n.stroke); return true; }); doc().swatches = doc().swatches.filter(function (s) { return used.some(function (u) { return u && samePaint(u, s); }); }); commit(T("Delete Swatch")); } },
            { label: T("Sort by Hue"), off: off, run: function () { const key = function (p) { const v = rgbToHsb.apply(null, rgbOf(p.t === "solid" ? p.c : p.stops[0].c)); return (p.t === "solid" ? 0 : 1e6) + (v[1] < 8 ? 0 : 1000 + v[0] * 10) + (100 - v[2]) / 10; }; doc().swatches.sort(function (a, b) { return key(a) - key(b); }); commit(T("Sort by Hue")); } },
            { label: T("Standard Swatches"), off: off, run: function () { defaultSwatches(doc()); commit(T("Standard Swatches")); } }];
    },
    build: function (body) {
        const box = el("div.swatchbox");
        body.appendChild(box);
        body.appendChild(el("div.pfoot", el("span.grow"), iconBtn("plus", T("New Swatch"), function () { addSwatch(current() || solid(currentColor())); }), iconBtn("trash", T("Delete Swatch"), function () { const p = current(), i = doc() ? doc().swatches.findIndex(function (s) { return samePaint(s, p); }) : -1; if (i >= 0) { doc().swatches.splice(i, 1); commit(T("Delete Swatch")); } })));
        return function () { const y = box.scrollTop; clear(box); if (doc()) { box.appendChild(swatchGrid(putSwatch, { menu: swatchMenu })); } box.scrollTop = y; };
    }
});

/* ---------- Graphic Styles ---------- */

const STYLES = [
    { name: "Default", fill: solid("#ffffff"), stroke: solid("#000000"), sw: 1 },
    { name: "Outline", fill: null, stroke: solid("#000000"), sw: 2 },
    { name: "Flat blue", fill: solid("#3498db"), stroke: null, sw: 1 },
    { name: "Round dashes", fill: null, stroke: solid("#e74c3c"), sw: 4, cap: "round", dash: [0, 9] },
    { name: "Dashed", fill: solid("#fdf6e3"), stroke: solid("#8c6239"), sw: 2, dash: [8, 5] },
    { name: "Soft shadow", fill: solid("#ffffff"), stroke: null, sw: 1, fx: [{ type: "shadow", on: 1, dx: 0, dy: 4, blur: 6, a: 40, c: "#000000" }] },
    { name: "Glow", fill: solid("#1b1464"), stroke: solid("#ffffff"), sw: 1, fx: [{ type: "glow", on: 1, blur: 8, a: 90, c: "#29abe2" }] },
    { name: "Sunset", fill: { t: "lin", stops: [{ o: 0, c: "#fbb03b", a: 1 }, { o: 1, c: "#ed1c24", a: 1 }], angle: -90 }, stroke: null, sw: 1 },
    { name: "Marker", fill: null, stroke: solid("#2e3192"), sw: 8, cap: "round", join: "round", opacity: 0.6 },
    { name: "Hand drawn", fill: solid("#fff2b3"), stroke: solid("#333333"), sw: 2, join: "round", fx: [{ type: "roughen", on: 1, size: 2, n: 4, smooth: 1, seed: 3 }] }
];
const KEEP = ["cap", "join", "miter", "dash", "dashOff", "sal", "arrS", "arrE", "arrK", "prof", "nib"];
function ownStyles() { return Array.isArray(app.prefs.styles) ? app.prefs.styles : []; }
function applyStyle(s) {
    const l = painted();
    if (!l.length) { setMany({ fill: s.fill, stroke: s.stroke, sw: s.sw || 1 }, T("Graphic Style")); KEEP.forEach(function (k) { app.paint[k] = s[k] === undefined ? undefined : s[k]; }); emit("paint"); return; }
    l.forEach(function (n) {
        n.fill = fitted(s.fill, n); n.stroke = fitted(s.stroke, n); n.sw = s.sw || 1;
        if (n.runs) { n.runs.forEach(function (r) { if (r.s) { delete r.s.fill; } }); }
        KEEP.concat(["opacity", "blend", "fx"]).forEach(function (k) { if (s[k] === undefined || s[k] === null) { delete n[k]; } else { n[k] = JSON.parse(JSON.stringify(s[k])); } });
        touch(n);
    });
    commit(T("Graphic Style"));
}
function saveStyle() {
    const l = painted()[0], src = l || app.paint;
    form(T("New Graphic Style"), [{ key: "name", label: T("Name"), type: "text", value: T("Style") + " " + (ownStyles().length + 1) }], function (v) {
        const s = { name: v.name, fill: clonePaint(src.fill), stroke: clonePaint(src.stroke), sw: src.sw };
        KEEP.concat(l ? ["opacity", "blend", "fx"] : []).forEach(function (k) { if (src[k] !== undefined && src[k] !== null) { s[k] = JSON.parse(JSON.stringify(src[k])); } });
        [s.fill, s.stroke].forEach(function (p) { if (isGradient(p)) { p.angle = gradientAngle(p); delete p.m; } });
        pref("styles", ownStyles().concat([s]).slice(-60));
    });
}
// settings come from storage: keep only what is well formed
export function cleanStyles(l) {
    return (Array.isArray(l) ? l : []).slice(0, 60).map(function (s) {
        if (!s || typeof s !== "object") { return null; }
        const o = { name: String(s.name || "").slice(0, 60), fill: cleanPaint(s.fill), stroke: cleanPaint(s.stroke), sw: isFinite(s.sw) ? Math.max(0, +s.sw) : 1 };
        ["fill", "stroke"].forEach(function (k) { if (isGradient(o[k])) { delete o[k].m; if (isFinite(s[k].angle)) { o[k].angle = +s[k].angle; } } });
        KEEP.concat(["opacity", "blend"]).forEach(function (k) { if (s[k] !== undefined && s[k] !== null) { o[k] = s[k]; } });
        if (Array.isArray(s.fx)) { o.fx = s.fx.map(cleanEffect).filter(Boolean); }
        return o;
    }).filter(Boolean);
}
function styleChip(s, own) {
    const i = el("i"), b = el("button.stylechip", { type: "button", title: own < 0 ? T(s.name) : s.name, onclick: function () { applyStyle(s); } }, i);
    if (s.fill) { i.style.backgroundImage = css(s.fill.t === "solid" ? s.fill : Object.assign({}, s.fill, { m: undefined })); }
    if (s.stroke) { i.style.border = Math.min(5, Math.max(1, s.sw)) + "px " + (s.dash ? (s.cap === "round" ? "dotted" : "dashed") : "solid") + " " + (s.stroke.c || s.stroke.stops[0].c); }
    if (s.opacity !== undefined) { i.style.opacity = s.opacity; }
    (s.fx || []).forEach(function (f) { if (f.type === "shadow") { i.style.boxShadow = "1px 2px 3px rgba(0,0,0,.6)"; } if (f.type === "glow") { i.style.boxShadow = "0 0 5px 1px " + f.c; } });
    if (own >= 0) { b.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu([{ label: T("Delete"), run: function () { const l = ownStyles().slice(); l.splice(own, 1); pref("styles", l); } }], e.clientX, e.clientY); }); }
    return b;
}
function styleGrid() { const g = el("div.styles"); STYLES.forEach(function (s) { g.appendChild(styleChip(s, -1)); }); ownStyles().forEach(function (s, i) { g.appendChild(styleChip(s, i)); }); return g; }
app.stylePop = function () { return el("div.stylepop", styleGrid()); };
panel({
    id: "styles", name: "Graphic Styles", icon: "fxb", on: "prefs",
    build: function (body) { const box = el("div"); body.appendChild(box); body.appendChild(el("div.pfoot", el("span.grow"), iconBtn("plus", T("New Graphic Style"), saveStyle))); return function () { clear(box).appendChild(styleGrid()); }; }
});

/* ---------- Stroke ---------- */

const ARROW_NAMES = { none: "None", triangle: "Triangle", wide: "Wide Triangle", barbed: "Barbed", curved: "Curved", open: "Open", circle: "Circle", square: "Square", diamond: "Diamond", bar: "Bar" };
panel({
    id: "stroke", name: "Stroke", icon: "pstroke", on: "sel change paint tab",
    build: function (body) {
        const pick = function (key, list) { const b = list.map(function (o) { const i = iconBtn(o[0], T(o[2]), function () { const p = {}; p[key] = o[1]; setStroke(p); }); i._v = o[1]; return i; }), s = el("span.pick", b); s.set = function (v) { b.forEach(function (i) { i.classList.toggle("on", i._v === v); }); }; return s; };
        const w = numField({ min: 0, max: 1000, unit: "pt", width: 62, put: function (v) { setStroke({ sw: v }); } });
        const caps = pick("cap", [["capb", "butt", "Butt Cap"], ["capr", "round", "Round Cap"], ["caps", "square", "Projecting Cap"]]), joins = pick("join", [["joinm", "miter", "Miter Join"], ["joinr", "round", "Round Join"], ["joinb", "bevel", "Bevel Join"]]), sal = pick("sal", [["salc", null, "Align Stroke to Center"], ["sali", "i", "Align Stroke to Inside"], ["salo", "o", "Align Stroke to Outside"]]);
        const mit = numField({ min: 1, max: 500, width: 46, title: T("Miter limit"), put: function (v) { setStroke({ miter: v }); } });
        const dashOn = el("input", { type: "checkbox", onchange: function () { const s = Math.max(1, look().sw || 1); setStroke({ dash: this.checked ? [s * 4, s * 3].map(function (v) { return Math.round(v * 10) / 10; }) : null }); } });
        const dash = [0, 1, 2, 3, 4, 5].map(function (i) { return numField({ min: 0, max: 1000, width: 36, title: i % 2 ? T("gap") : T("dash"), put: function () { let l = dash.map(function (d) { return d.get(); }); while (l.length && (l[l.length - 1] === null || l[l.length - 1] === undefined)) { l.pop(); } l = l.map(function (v) { return v || 0; }); setStroke({ dash: l.some(function (v) { return v > 0; }) ? l : null }); } }); });
        const arrows = Object.keys(ARROWS).map(function (k) { return [k === "none" ? null : k, T(ARROW_NAMES[k] || k)]; });
        const a = select(arrows, null, function (v) { setStroke({ arrS: v }); }, T("Start")), b = select(arrows, null, function (v) { setStroke({ arrE: v }); }, T("End"));
        const k = numField({ min: 10, max: 1000, digits: 0, unit: "%", width: 52, put: function (v) { setStroke({ arrK: v }); } });
        const prof = select(profOptions(null), "uniform", function (v) { if (v !== "own") { setStroke({ prof: v === "uniform" ? null : v, nib: null }); } }), nib = select(nibOptions(null), "", function (v) { const q = NIBS.find(function (n) { return n[0] === v; }); if (q) { setStroke({ nib: q[2], prof: null }); } }, T("Brush Definition"));
        [row(cap(T("Weight")), w), row(cap(T("Cap")), caps), row(cap(T("Corner")), joins, cap(T("Limit")), mit), row(cap(T("Align Stroke")), sal), row(el("label.check", dashOn, el("span", T("Dashed Line")))), el("div.dashes", dash),
            row(cap(T("Arrowheads")), a, iconBtn("swap", T("Swap start and end"), function () { const l = look(); setStroke({ arrS: l.arrE, arrE: l.arrS }); }), b), row(cap(T("Scale")), k), row(cap(T("Profile")), prof, nib)].forEach(function (r) { body.appendChild(r); });
        return function () {
            const l = look(), m = l.mixed;
            w.set(m.sw ? null : l.sw);
            caps.set(m.cap ? 0 : l.cap); joins.set(m.join ? 0 : l.join); sal.set(m.sal ? 0 : l.sal || null);
            mit.set(l.miter);
            dashOn.checked = !!l.dash;
            dash.forEach(function (d, i) { d.disabled = !l.dash; d.set(l.dash && l.dash[i] !== undefined ? l.dash[i] : null); });
            a.set(l.arrS && l.arrS !== "none" ? l.arrS : null); b.set(l.arrE && l.arrE !== "none" ? l.arrE : null); k.set(l.arrK || 100);
            prof.fill(profOptions(l.prof)); prof.set(Array.isArray(l.prof) ? "own" : l.prof || "uniform");
            nib.fill(nibOptions(l.nib)); nib.set(nibKey(l.nib));
        };
    }
});

/* ---------- Gradient ---------- */

panel({
    id: "gradient", name: "Gradient", icon: "gradient", on: "sel change paint tab",
    build: function (body) {
        const chip = el("button.well.fill.still", { type: "button", title: T("Apply a gradient"), onclick: function () { useGradient(); } }), type = select([["lin", T("Linear")], ["rad", T("Radial")]], "lin", function (v) { change(function (p) { p.t = v; delete p.m; delete p.fx; delete p.fy; }); });
        const which = select([["fill", T("Fill")], ["stroke", T("Stroke")]], "fill", setWhich);
        const angle = numField({ min: -360, max: 360, unit: "\u00b0", width: 56, digits: 1, put: function (v) { const p = clonePaint(current()); if (isGradient(p)) { delete p.m; p.angle = v; setPaint(app.which, p); } } });
        const bar = el("div.gbar"), stops = el("div.gstops"), op = numField({ min: 0, max: 100, unit: "%", digits: 0, width: 52, put: function (v) { stop(function (s) { s.a = v / 100; }); } }), loc = numField({ min: 0, max: 100, unit: "%", digits: 1, width: 56, put: function (v) { stop(function (s) { s.o = v / 100; }); } });
        const change = function (fn, live) { const p = clonePaint(isGradient(current()) ? current() : app.lastPaint.grad || { t: "lin", stops: [{ o: 0, c: "#ffffff", a: 1 }, { o: 1, c: "#000000", a: 1 }] }), had = !!p.m; fn(p); const s = p.stops[app.stop]; p.stops.sort(function (x, y) { return x.o - y.o; }); if (s) { app.stop = p.stops.indexOf(s); } setPaint(app.which, p, live, had && !!p.m); };
        const stop = function (fn, live) { if (app.stop === null || app.stop === undefined) { return; } change(function (p) { fn(p.stops[app.stop]); }, live); };
        const at = function (e) { const r = bar.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1); };
        stops.addEventListener("pointerdown", function (e) {
            const p = current();
            if (!isGradient(p) || e.button) { return; }
            const o = at(e);
            let i = e.target._i;
            if (i === undefined) { change(function (q) { const s = stopAt(q.stops, o); q.stops.push({ o: o, c: s.c, a: s.a }); app.stop = q.stops.length - 1; }, true); i = app.stop; } else { app.stop = i; emit("paint"); }
            const y = e.clientY;
            let out = null, moved = false;
            const mv = function (ev) {
                const far = Math.abs(ev.clientY - y) > 36 && (out || current().stops.length > 2);
                moved = true;
                if (far && !out) { const s = current().stops[app.stop]; out = Object.assign({}, s); change(function (q) { q.stops.splice(app.stop, 1); app.stop = null; }, true); } else if (!far && out) { const s = out; out = null; change(function (q) { q.stops.push(Object.assign(s, { o: at(ev) })); app.stop = q.stops.length - 1; }, true); } else if (!far) { stop(function (s) { s.o = Math.round(at(ev) * 1000) / 1000; }, true); }
            };
            const up = function () { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); if (moved || e.target._i === undefined) { commit(T("Gradient")); } };
            addEventListener("pointermove", mv);
            addEventListener("pointerup", up);
        });
        stops.addEventListener("dblclick", function (e) { if (e.target._i !== undefined) { app.stop = e.target._i; editPaint(app.which); } });
        [row(chip, el("div.grow", row(cap(T("Style")), type), row(cap(T("Apply to")), which))), el("div.gslider", bar, stops), row(cap(T("Angle")), angle, iconBtn("flipx", T("Reverse Gradient"), function () { change(function (p) { p.stops.forEach(function (s) { s.o = 1 - s.o; }); app.stop = null; }); }), iconBtn("trash", T("Delete Stop"), function () { if (app.stop !== null && app.stop !== undefined && current().stops.length > 2) { change(function (p) { p.stops.splice(app.stop, 1); app.stop = null; }); } })), row(cap(T("Opacity")), op, cap(T("Location")), loc)].forEach(function (r) { body.appendChild(r); });
        return function () {
            const p = current(), g = isGradient(p) ? p : null, show = g || app.lastPaint.grad;
            which.set(app.which);
            showPaint(chip, show || { t: "lin", stops: [{ o: 0, c: "#ffffff", a: 1 }, { o: 1, c: "#000000", a: 1 }] });
            type.set(g ? g.t : null);
            angle.disabled = !g || g.t !== "lin"; angle.set(g && g.t === "lin" ? gradientAngle(g) : null);
            showPaint(bar, show ? { t: "lin", stops: show.stops } : null);
            bar.style.opacity = g ? 1 : 0.4;
            clear(stops);
            (g ? g.stops : []).forEach(function (s, i) { const e = el("i.gstop" + (app.stop === i ? ".on" : ""), { title: s.c.toUpperCase() }); e._i = i; e.style.left = s.o * 100 + "%"; e.style.setProperty("--c", s.c); stops.appendChild(e); });
            const s = g && g.stops[app.stop];
            op.disabled = loc.disabled = !s;
            op.set(s ? (s.a === undefined ? 100 : s.a * 100) : null); loc.set(s ? s.o * 100 : null);
        };
    }
});

/* ---------- Transparency ---------- */

export const BLEND_NAMES = { normal: "Normal", darken: "Darken", multiply: "Multiply", "color-burn": "Color Burn", lighten: "Lighten", screen: "Screen", "color-dodge": "Color Dodge", overlay: "Overlay", "soft-light": "Soft Light", "hard-light": "Hard Light", difference: "Difference", exclusion: "Exclusion", hue: "Hue", saturation: "Saturation", color: "Color", luminosity: "Luminosity" };
export function blendSelect(put) { return select(BLENDS.map(function (b) { return [b, T(BLEND_NAMES[b])]; }), "normal", put || setBlend, T("Blending Mode")); }
panel({
    id: "opacity", name: "Transparency", icon: "popacity", on: "sel change tab",
    build: function (body) {
        const b = blendSelect(), s = slider(0, 100, 100, function (v, live) { setOpacity(v / 100, live); }), n = numField({ min: 0, max: 100, unit: "%", digits: 0, width: 50, put: function (v) { setOpacity(v / 100); } });
        const mk = el("button.btn", { type: "button", onclick: function () { run(sel().some(function (g) { return g.clip; }) ? "unclip" : "clip"); } });
        [row(cap(T("Mode")), b), row(cap(T("Opacity")), s, n), row(mk)].forEach(function (r) { body.appendChild(r); });
        return function () { const l = look(), off = !sel().length; b.disabled = s.disabled = n.disabled = off; b.set(l.mixed.blend ? null : l.blend); s.set((l.opacity === undefined ? 1 : l.opacity) * 100); n.set(off || l.mixed.opacity ? null : l.opacity * 100); mk.textContent = sel().some(function (g) { return g.clip; }) ? T("Release Clipping Mask") : T("Make Clipping Mask"); mk.disabled = off || (sel().length < 2 && !sel()[0].clip); };
    }
});

export { row, cap };
