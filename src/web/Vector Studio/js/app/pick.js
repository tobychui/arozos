/*
    Vector Studio - choosing colours: chips, the swatch list, the colour
    dialog, and pop ups with all of it for the control bar

    The colour that is edited is the fill or the stroke, whichever is in
    front. While the chosen paint is a gradient and one of its stops is
    chosen (app.stop), colours go to that stop.
*/

import { app, on, doc, T, commit } from "./state.js";
import { el, clear, dialog, dragOn, showPop, showMenu, numField } from "./ui.js";
import { look, setPaint, setWhich } from "./paint.js";
import { icon } from "./icons.js";
import { solid, isGradient, clonePaint, rgbOf, hex, rgbToHsb, hsbToRgb, rgbToCmyk, cmykToRgb, parseColor, clamp, GRADIENTS, gradientAngle, stopAt } from "../core/color.js";

export function css(p) {
    if (!p) { return ""; }
    const one = function (c, a) { const v = rgbOf(c); return "rgba(" + v.join(",") + "," + (a === undefined ? 1 : a) + ")"; };
    if (p.t === "solid") { const c = one(p.c, p.a); return "linear-gradient(" + c + "," + c + ")"; }
    const s = p.stops.map(function (q) { return one(q.c, q.a) + " " + Math.round(q.o * 1000) / 10 + "%"; }).join(",");
    return p.t === "lin" ? "linear-gradient(" + (90 - gradientAngle(p)) + "deg," + s + ")" : "radial-gradient(circle," + s + ")";
}
// shows a paint in an element: none is a red line, mixed a question mark
export function showPaint(e, p, mixed) {
    e.classList.toggle("none", !p && !mixed);
    e.classList.toggle("mixed", !!mixed);
    e.style.backgroundImage = p && !mixed ? css(p) + ",repeating-conic-gradient(#fff 0 25%,#ccc 0 50%)" : "";
    e.style.backgroundSize = p ? "100% 100%,8px 8px" : "";
}

/* ---------- the colour in work ---------- */

export function current() { return look()[app.which]; }
export function currentColor() {
    const p = current();
    if (!p) { return (app.lastPaint.solid || solid("#ff0000")).c; }
    if (p.t === "solid") { return p.c; }
    return (p.stops[app.stop] || p.stops[0]).c;
}
export function setColor(c, live) {
    const p = current();
    if (isGradient(p) && app.stop !== null && app.stop !== undefined && p.stops[app.stop]) { const q = clonePaint(p); q.stops[app.stop].c = c; setPaint(app.which, q, live, true); return; }
    app.stop = null;
    setPaint(app.which, solid(c, p && p.t === "solid" ? p.a : undefined), live);
}
export function useGradient(p) {
    const old = current(), g = clonePaint(p || (isGradient(old) ? old : app.lastPaint.grad || GRADIENTS[0]));
    if (p) { delete g.m; }
    app.stop = null;
    setPaint(app.which, g);
}
app.gradient = function () { useGradient(); };
on("sel tab", function () { app.stop = null; });

/* ---------- swatches ---------- */

export function samePaint(a, b) { if (!a || !b) { return a === b; } if (a.t !== b.t) { return false; } return a.t === "solid" ? a.c === b.c && (a.a === undefined ? 1 : a.a) === (b.a === undefined ? 1 : b.a) : JSON.stringify(a.stops) === JSON.stringify(b.stops); }
export function swatchGrid(put, o) {
    const box = el("div.swatches"), d = doc(), cur = current();
    box.appendChild(el("button.sw.none", { type: "button", title: T("None"), onclick: function () { put(null); } }));
    (d ? d.swatches : []).forEach(function (p, i) {
        const b = el("button.sw" + (samePaint(p, cur) ? ".on" : ""), { type: "button", title: p.t === "solid" ? p.c.toUpperCase() : T("Gradient"), draggable: false, onclick: function () { put(clonePaint(p)); } });
        showPaint(b, p);
        if (o && o.menu) { b.addEventListener("contextmenu", function (e) { e.preventDefault(); o.menu(e, i, p); }); }
        box.appendChild(b);
    });
    return box;
}
export function putSwatch(p) { if (isGradient(p)) { useGradient(p); } else { app.stop = null; setPaint(app.which, p); } }
export function addSwatch(p) { if (!p) { return; } const q = clonePaint(p); delete q.m; delete q.fx; delete q.fy; doc().swatches.push(q); commit(T("New Swatch")); }
export function swatchMenu(e, i, p) {
    showMenu([{ label: T("Select Objects With This Color"), run: function () { app.selectPaint(p); } }, { label: T("Duplicate"), run: function () { doc().swatches.splice(i + 1, 0, clonePaint(p)); commit(T("New Swatch")); } }, p.t === "solid" ? { label: T("Edit..."), run: function () { colorDialog(p.c, function (c) { doc().swatches[i] = solid(c, p.a); commit(T("Edit Swatch")); }); } } : null, { sep: 1 }, { label: T("Delete Swatch"), run: function () { doc().swatches.splice(i, 1); commit(T("Delete Swatch")); } }], e.clientX, e.clientY);
}

/* ---------- a field of saturation and brightness with a hue bar ---------- */

export function colorField(c, put, w, h) {
    let v = rgbToHsb.apply(null, rgbOf(c));
    const field = el("div.sbfield", { style: "width:" + w + "px;height:" + h + "px" }, el("i.knob")), bar = el("div.huebar", { style: "height:" + h + "px" }, el("i.mark"));
    const show = function () { const q = hsbToRgb(v[0], 100, 100); field.style.backgroundColor = hex(q[0], q[1], q[2]); field.firstChild.style.left = v[1] + "%"; field.firstChild.style.top = 100 - v[2] + "%"; bar.firstChild.style.top = 100 - v[0] / 3.6 + "%"; };
    const say = function (done) { const q = hsbToRgb(v[0], v[1], v[2]); show(); put(hex(q[0], q[1], q[2]), !done); };
    dragOn(field, function (e) { const r = field.getBoundingClientRect(); v = [v[0], clamp((e.clientX - r.left) / r.width, 0, 1) * 100, (1 - clamp((e.clientY - r.top) / r.height, 0, 1)) * 100]; say(); }, function () { say(true); });
    dragOn(bar, function (e) { const r = bar.getBoundingClientRect(); v = [clamp(1 - (e.clientY - r.top) / r.height, 0, 0.9999) * 360, v[1], v[2]]; say(); }, function () { say(true); });
    const box = el("div.colorfield", field, bar);
    box.set = function (n) { const q = rgbToHsb.apply(null, rgbOf(n)); v = [q[1] && q[2] ? q[0] : v[0], q[2] ? q[1] : v[1], q[2]]; show(); };
    show();
    return box;
}

export const MODES = {
    HSB: { list: [["H", 360, "\u00b0"], ["S", 100, "%"], ["B", 100, "%"]], get: function (c) { return rgbToHsb.apply(null, rgbOf(c)); }, put: function (v) { return hsbToRgb(v[0], v[1], v[2]); } },
    RGB: { list: [["R", 255, ""], ["G", 255, ""], ["B", 255, ""]], get: rgbOf, put: function (v) { return v; } },
    CMYK: { list: [["C", 100, "%"], ["M", 100, "%"], ["Y", 100, "%"], ["K", 100, "%"]], get: function (c) { return rgbToCmyk.apply(null, rgbOf(c)); }, put: function (v) { return cmykToRgb(v[0], v[1], v[2], v[3]); } },
    Grayscale: { list: [["K", 100, "%"]], get: function (c) { const v = rgbOf(c); return [100 - (v[0] * 0.299 + v[1] * 0.587 + v[2] * 0.114) / 2.55]; }, put: function (v) { const g = (100 - v[0]) * 2.55; return [g, g, g]; } }
};
export function hexField(c, put) {
    const f = el("input.field.hex", { type: "text", maxlength: "32", spellcheck: "false", value: c.slice(1), onchange: function () { const t = this.value.trim(), q = parseColor(/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(t) ? "#" + t : t); if (q && q.c) { put(q.c); } else { this.value = c.slice(1); } }, onkeydown: function (e) { if (e.key === "Enter" && !this.closest(".modal")) { this.blur(); } } });
    f.set = function (n) { c = n; if (document.activeElement !== f) { f.value = n.slice(1); } };
    return el("span.hexbox", "#", f);
}

// ok(colour) when it is accepted
export function colorDialog(c, ok) {
    let cur = c;
    const now = el("div.now"), was = el("div.was"), fields = el("div.numbers"), rows = [];
    was.style.background = c;
    const show = function (from) { now.style.background = cur; if (from !== "field") { field.set(cur); } rows.forEach(function (r) { r(); }); hx.lastChild.set(cur); };
    const field = colorField(c, function (n) { cur = n; show("field"); }, 256, 256);
    const hx = hexField(c, function (n) { cur = n; show(); });
    ["HSB", "RGB", "CMYK"].forEach(function (m) {
        const M = MODES[m], col = el("div.col");
        M.list.forEach(function (d, i) {
            const f = numField({ value: M.get(cur)[i], min: 0, max: d[1], digits: 0, unit: d[2], put: function (x) { const v = M.get(cur).slice(); v[i] = x; const q = M.put(v); cur = hex(q[0], q[1], q[2]); show(); } });
            rows.push(function () { f.set(M.get(cur)[i]); });
            col.appendChild(el("label", el("span", d[0]), f));
        });
        fields.appendChild(col);
    });
    show();
    dialog({ title: T("Color Picker"), wide: true, body: el("div.picker", field, el("div.side", el("div.compare", now, was), fields, hx)), buttons: [{ label: T("Cancel"), cancel: true }, { label: T("OK"), main: true, run: function () { ok(cur); } }] });
}
export function editPaint(which) { setWhich(which); colorDialog(currentColor(), function (c) { setColor(c); }); }

/* ---------- pop up of the control bar ---------- */

export function paintPop(anchor, which) {
    setWhich(which);
    const box = el("div.paintpop"), fill = function () {
        clear(box);
        const p = current();
        box.appendChild(el("div.row", el("button.ib", { type: "button", title: T("None"), onclick: function () { putSwatch(null); } }, icon("nonep")), el("button.ib", { type: "button", title: T("Color"), onclick: function () { putSwatch(app.lastPaint.solid); } }, icon("solidp")), el("button.ib", { type: "button", title: T("Gradient"), onclick: function () { useGradient(); } }, icon("gradp")), el("span.grow"), el("button.ib", { type: "button", title: T("New Swatch"), onclick: function () { addSwatch(current()); fill(); } }, icon("plus"))));
        box.appendChild(swatchGrid(function (q) { putSwatch(q); fill(); }));
        box.appendChild(colorField(currentColor(), setColor, 190, 110));
        box.appendChild(el("div.row", hexField(currentColor(), function (c) { setColor(c); }), el("span.grow"), numField({ value: p && p.t === "solid" ? (p.a === undefined ? 100 : p.a * 100) : 100, min: 0, max: 100, digits: 0, unit: "%", width: 52, title: T("Opacity"), put: function (v) { const q = current(); if (q && q.t === "solid") { setPaint(which, solid(q.c, v / 100)); } } })));
    };
    fill();
    showPop(anchor, box);
}

// average of a gradient, for tiny previews
export function flat(p) { return !p ? null : p.t === "solid" ? p.c : stopAt(p.stops, 0.5).c; }

