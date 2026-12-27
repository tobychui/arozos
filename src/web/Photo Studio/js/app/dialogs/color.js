/*
    Photo Studio - the Color Picker: a field of two values, a strip for the
    third, numbers for every way to write a colour. While it is open a click
    on the picture takes the colour from there.
*/

import { app, T, emit, keepPrefs, now } from "../state.js";
import { el, dialog, numField, check, dragOn, setPicker, form, toast } from "../ui.js";
import { toHsb, fromHsb, toLab, fromLab, toCmyk, fromCmyk, toHex, fromHex } from "../../core/color.js";
import { pixelAt } from "../ops.js";

const N = 256, clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
// mode: [value of the strip and the field -> colour], all 0..1
const MODES = {
    h: function (x, y, t) { return fromHsb(t * 360, x * 100, y * 100); }, s: function (x, y, t) { return fromHsb(x * 360, t * 100, y * 100); }, v: function (x, y, t) { return fromHsb(x * 360, y * 100, t * 100); },
    r: function (x, y, t) { return [t * 255, y * 255, x * 255]; }, g: function (x, y, t) { return [y * 255, t * 255, x * 255]; }, b: function (x, y, t) { return [x * 255, y * 255, t * 255]; },
    L: function (x, y, t) { return fromLab(t * 100, x * 255 - 128, y * 255 - 128); }, A: function (x, y, t) { return fromLab(y * 100, t * 255 - 128, x * 255 - 128); }, B: function (x, y, t) { return fromLab(y * 100, x * 255 - 128, t * 255 - 128); }
};
function spot(mode, c, hsb) { const l = toLab(c), u = function (v) { return clamp((v + 128) / 255, 0, 1); }; return { h: [hsb[1] / 100, hsb[2] / 100, hsb[0] / 360], s: [hsb[0] / 360, hsb[2] / 100, hsb[1] / 100], v: [hsb[0] / 360, hsb[1] / 100, hsb[2] / 100], r: [c[2] / 255, c[1] / 255, c[0] / 255], g: [c[2] / 255, c[0] / 255, c[1] / 255], b: [c[0] / 255, c[1] / 255, c[2] / 255], L: [u(l[1]), u(l[2]), l[0] / 100], A: [u(l[2]), l[0] / 100, u(l[1])], B: [u(l[1]), l[0] / 100, u(l[2])] }[mode]; }

export function colorPicker(title, start, done, going) {
    let c = start.slice(0, 3).map(Number), hsb = toHsb(c), mode = app.prefs.pickMode && MODES[app.prefs.pickMode] ? app.prefs.pickMode : "h", web = false, key = "";
    const field = el("canvas", { width: 128, height: 128 }), strip = el("canvas", { width: 1, height: N }), dot = el("i.cp-dot"), arrows = el("i.cp-arrows"), fBox = el("div.cp-field", field, dot), sBox = el("div.cp-strip", strip, arrows), fresh1 = el("i.new"), old = el("i.old", { title: T("Current color") }), boxes = {}, hex = el("input.field", { type: "text", maxlength: "7", spellcheck: "false", title: T("Hex") });
    old.style.background = toHex(c);
    old.addEventListener("click", function () { set(start.slice(0, 3)); });
    const draw = function () {
        const s = spot(mode, c, hsb), k = mode + "," + s[2] + web;
        if (k !== key) {
            key = k;
            const g = field.getContext("2d"), im = g.createImageData(128, 128), f = MODES[mode], q = function (v) { return web ? Math.round(v / 51) * 51 : v; };
            for (let y = 0, i = 0; y < 128; y++) { for (let x = 0; x < 128; x++, i += 4) { const o = f(x / 127, 1 - y / 127, s[2]); im.data[i] = q(o[0]); im.data[i + 1] = q(o[1]); im.data[i + 2] = q(o[2]); im.data[i + 3] = 255; } }
            g.putImageData(im, 0, 0);
        }
        const g = strip.getContext("2d"), im = g.createImageData(1, N), f = MODES[mode];
        for (let y = 0; y < N; y++) { const o = mode === "h" ? fromHsb((1 - y / (N - 1)) * 360, 100, 100) : f(s[0], s[1], 1 - y / (N - 1)); im.data.set([o[0], o[1], o[2], 255], y * 4); }
        g.putImageData(im, 0, 0);
        dot.style.left = s[0] * 100 + "%"; dot.style.top = (1 - s[1]) * 100 + "%"; dot.style.borderColor = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11 > 140 ? "#000" : "#fff";
        arrows.style.top = (1 - s[2]) * 100 + "%";
        fresh1.style.background = toHex(c);
        const lab = toLab(c), k4 = toCmyk(c), v = { h: hsb[0], s: hsb[1], v: hsb[2], r: c[0], g: c[1], b: c[2], L: lab[0], A: lab[1], B: lab[2], C: k4[0], M: k4[1], Y: k4[2], K: k4[3] };
        Object.keys(boxes).forEach(function (q) { if (document.activeElement !== boxes[q]) { boxes[q].set(v[q]); } });
        if (document.activeElement !== hex) { hex.value = toHex(c).slice(1); }
    };
    const set = function (n, keepHue) {
        if (web) { n = n.map(function (v) { return Math.round(v / 51) * 51; }); }
        c = n.map(function (v) { return clamp(v, 0, 255); });
        if (!keepHue) { const q = toHsb(c); hsb = [q[1] === 0 || q[2] === 0 ? hsb[0] : q[0], q[2] === 0 ? hsb[1] : q[1], q[2]]; }
        draw();
        if (going) { going(c.map(Math.round)); }
    };
    const from = function (x, y, t) { if (mode === "h") { hsb = [t * 360 % 360.001, x * 100, y * 100]; set(fromHsb(hsb[0], hsb[1], hsb[2]), true); } else if (mode === "s" || mode === "v") { hsb = mode === "s" ? [x * 360, t * 100, y * 100] : [x * 360, y * 100, t * 100]; set(fromHsb(hsb[0], hsb[1], hsb[2]), true); } else { set(MODES[mode](x, y, t)); } };
    dragOn(fBox, function (e) { const r = fBox.getBoundingClientRect(), s = spot(mode, c, hsb); from(clamp((e.clientX - r.left) / r.width, 0, 1), 1 - clamp((e.clientY - r.top) / r.height, 0, 1), s[2]); });
    dragOn(sBox, function (e) { const r = sBox.getBoundingClientRect(), s = spot(mode, c, hsb); from(s[0], s[1], 1 - clamp((e.clientY - r.top) / r.height, 0, 1)); });
    const num = function (k, label, lo, hi, unit, radio, put) {
        const n = boxes[k] = numField({ value: 0, min: lo, max: hi, unit: unit, width: 52, title: label, put: put });
        return el("div.cp-row", radio ? el("input", { type: "radio", name: "cpmode", checked: mode === k, title: label, onchange: function () { mode = k; app.prefs.pickMode = k; keepPrefs(); key = ""; draw(); } }) : el("i"), el("span", label + ":"), n);
    };
    const H = function (i) { return function (v) { hsb = hsb.slice(); hsb[i] = v; set(fromHsb(hsb[0], hsb[1], hsb[2]), true); }; }, R = function (i) { return function (v) { const n = c.slice(); n[i] = v; set(n); }; }, L = function (i) { return function (v) { const n = toLab(c); n[i] = v; set(fromLab(n[0], n[1], n[2])); }; }, K = function (i) { return function (v) { const n = toCmyk(c); n[i] = v; set(fromCmyk(n[0], n[1], n[2], n[3])); }; };
    hex.addEventListener("input", function () { const v = fromHex(hex.value); if (v) { set(v); } });
    const nums = el("div.cp-nums", el("div", num("h", "H", 0, 360, "\u00B0", 1, H(0)), num("s", "S", 0, 100, "%", 1, H(1)), num("v", "B", 0, 100, "%", 1, H(2)), el("hr"), num("r", "R", 0, 255, "", 1, R(0)), num("g", "G", 0, 255, "", 1, R(1)), num("b", "B", 0, 255, "", 1, R(2)), el("div.cp-row", el("i"), el("span", "#"), hex)), el("div", num("L", "L", 0, 100, "", 1, L(0)), num("A", "a", -128, 127, "", 1, L(1)), num("B", "b", -128, 127, "", 1, L(2)), el("hr"), num("C", "C", 0, 100, "%", 0, K(0)), num("M", "M", 0, 100, "%", 0, K(1)), num("Y", "Y", 0, 100, "%", 0, K(2)), num("K", "K", 0, 100, "%", 0, K(3))));
    const over = app.sampler;
    app.sampler = { id: "sampler", cursor: "icon:eyedropper,2,21", down: function (p) { this.move(p); }, move: function (p) { const st = now(), q = st && pixelAt(st, p.x, p.y, true, app.prefs.pickSize || 1); if (q) { set(q.slice(0, 3)); } }, up: function () { } };
    dialog({
        title: title, clear: true, side: true, cls: "picker", gone: function () { app.sampler = over; }, cancel: function () { if (going) { going(null); } },
        body: el("div.cp", el("div.cp-left", el("div.cp-pair", fBox, sBox), check(T("Only Web Colors"), false, function (v) { web = v; key = ""; set(c); })), el("div.cp-right", el("div.cp-now", el("small", T("new")), fresh1, old, el("small", T("current"))), nums)),
        buttons: [{ label: T("OK"), main: true, run: function () { const o = c.map(Math.round); addRecent(o); done(o); } }, { label: T("Cancel"), cancel: true }, { node: el("button.btn", { type: "button", onclick: function () { addSwatch(c.map(Math.round)); } }, T("Add to Swatches")) }]
    });
    draw();
}
function addRecent(c) { const l = app.prefs.colorRecent = [c].concat((app.prefs.colorRecent || []).filter(function (q) { return q.join() !== c.join(); })).slice(0, 16); void l; keepPrefs(); }
export function addSwatch(c) { form(T("Color Swatch Name"), [{ key: "n", label: T("Name:"), type: "text", value: toHex(c) }], function (v) { const l = app.swatches(); l.push({ n: v.n || toHex(c), c: c }); app.prefs.swatches = l; emit("presets", { kind: "swatches" }); keepPrefs(); toast(T("Added to the swatches.")); }); }
setPicker(colorPicker);
