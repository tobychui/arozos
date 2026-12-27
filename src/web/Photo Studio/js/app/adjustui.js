/*
    Photo Studio - the settings of the adjustments, used by the Properties
    panel for adjustment layers and by the dialogs of Image > Adjustments

        const e = editor(type, { put(params, going), histo(), below(x, y), grab(tool | null) });
        e.node, e.show(params)

    put() gets a new object for every change; histo() gives the histograms of
    what the adjustment works on, below() its colour at a place.
*/

import { app, T, keepPrefs } from "./state.js";
import { el, slideRow, numField, select, check, toggles, iconBtn, well, hold, toast, form } from "./ui.js";
import { ADJUST, spline, autoLevels } from "../core/adjust.js";
import { toHsb, rgbHsl, hslRgb, fromHsb, lum } from "../core/color.js";
import { gradientButton } from "./tools/fill.js";
import { readLut } from "../io/lut.js";
import { pickFiles } from "./files.js";

const clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); }, copy = function (o) { return JSON.parse(JSON.stringify(o)); };

/* ---------- presets ---------- */

const S = function (o) { return function () { return o; }; }, C = function (pts) { return S({ m: pts }); }, LV = function (b, g, w, ob, ow) { return S({ m: { b: b, g: g, w: w, ob: ob || 0, ow: ow === undefined ? 255 : ow } }); }, B = function (r, y, g, c, b, m) { return S({ r: r, y: y, g: g, c: c, b: b, m: m }); }, K = function (r, g, b, k) { return S({ mono: true, k: [r, g, b, k || 0] }); };
const PRE = {
    levels: { Darker: LV(15, 1, 255), "Increase Contrast 1": LV(10, 1, 245), "Increase Contrast 2": LV(20, 1, 235), "Increase Contrast 3": LV(30, 1, 225), "Lighten Shadows": LV(0, 1.6, 255), Lighter: LV(0, 1, 230), "Midtones Brighter": LV(0, 1.25, 255), "Midtones Darker": LV(0, 0.75, 255) },
    curves: { "Color Negative": S({ m: [[0, 0], [255, 255]], r: [[60, 255], [222, 0]], g: [[44, 255], [190, 0]], b: [[24, 255], [150, 0]] }), "Cross Process": S({ m: [[0, 0], [255, 255]], r: [[0, 0], [88, 47], [170, 188], [221, 249], [255, 255]], g: [[0, 0], [65, 57], [184, 208], [255, 255]], b: [[0, 29], [255, 226]] }), Darker: C([[0, 0], [130, 101], [255, 255]]), "Increase Contrast": C([[0, 0], [63, 48], [191, 207], [255, 255]]), Lighter: C([[0, 0], [101, 130], [255, 255]]), "Linear Contrast": C([[0, 0], [64, 57], [192, 199], [255, 255]]), "Medium Contrast": C([[0, 0], [62, 50], [193, 205], [255, 255]]), Negative: C([[0, 255], [255, 0]]), "Strong Contrast": C([[0, 0], [60, 38], [196, 217], [255, 255]]) },
    exposure: { "Minus 1.0": S({ e: -1 }), "Minus 2.0": S({ e: -2 }), "Plus 1.0": S({ e: 1 }), "Plus 2.0": S({ e: 2 }) },
    hue: { Cyanotype: S({ colorize: true, co: [208, 32, 0] }), "Increase Saturation": S({ m: [0, 10, 0] }), "Increase Saturation More": S({ m: [0, 30, 0] }), "Old Style": S({ m: [0, -40, 5] }), "Red Boost": S({ r: [-3, 18, 0], m: [0, 5, 0] }), Sepia: S({ colorize: true, co: [36, 26, 0] }), "Strong Saturation": S({ m: [0, 50, 0] }), "Yellow Boost": S({ y: [-4, 25, 2] }) },
    bw: { "Blue Filter": B(0, 0, 0, 110, 110, 110), Darker: B(30, 50, 30, 50, 10, 70), "Green Filter": B(10, 90, 110, 90, 0, 0), "High Contrast Blue Filter": B(-50, -50, -50, 150, 150, 150), "High Contrast Red Filter": B(120, 120, -10, -50, -50, 120), Infrared: B(-40, 235, 144, -68, -3, -107), Lighter: B(50, 70, 50, 70, 30, 90), "Maximum Black": B(0, 0, 0, 0, 0, 0), "Maximum White": B(100, 100, 100, 100, 100, 100), "Neutral Density": B(128, 128, 100, 100, 128, 100), "Red Filter": B(110, 110, 10, -10, 0, 110), "Yellow Filter": B(110, 110, 110, 10, 0, 0) },
    mixer: { "Black & White Infrared": K(-70, 200, -30), "Black & White with Blue Filter": K(0, 0, 100), "Black & White with Green Filter": K(0, 100, 0), "Black & White with Orange Filter": K(50, 50, 0), "Black & White with Red Filter": K(100, 0, 0), "Black & White with Yellow Filter": K(34, 66, 0) }
};
const TINTS = [["Warming Filter (85)", [236, 138, 0]], ["Warming Filter (LBA)", [250, 150, 0]], ["Warming Filter (81)", [235, 177, 19]], ["Cooling Filter (80)", [0, 109, 255]], ["Cooling Filter (LBB)", [0, 93, 255]], ["Cooling Filter (82)", [0, 181, 255]], ["Red", [234, 26, 26]], ["Orange", [243, 132, 23]], ["Yellow", [249, 227, 28]], ["Green", [25, 201, 25]], ["Cyan", [29, 203, 234]], ["Blue", [29, 53, 234]], ["Violet", [155, 29, 234]], ["Magenta", [227, 24, 227]], ["Sepia", [172, 122, 51]], ["Deep Red", [255, 0, 0]], ["Deep Blue", [0, 34, 205]], ["Deep Emerald", [0, 140, 0]], ["Deep Yellow", [255, 213, 0]], ["Underwater", [0, 194, 177]]];

const same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
export function hasPresets(t) { return !!PRE[t]; }
export function presetList(t) { const def = ADJUST[t].def(), own = (app.prefs.adjPresets || {})[t] || []; return [["", T("Default"), def]].concat(Object.keys(PRE[t] || {}).map(function (n) { return [n, T(n), Object.assign(ADJUST[t].def(), copy(PRE[t][n]()))]; }), own.map(function (q) { return ["+" + q.n, q.n, Object.assign(ADJUST[t].def(), q.p)]; })); }
export function savePreset(t, p) { form(T("Save Preset"), [{ key: "n", label: T("Name:"), type: "text", value: "" }], function (v) { if (!v.n) { return false; } const all = app.prefs.adjPresets || (app.prefs.adjPresets = {}); all[t] = (all[t] || []).filter(function (q) { return q.n !== v.n; }).concat([{ n: v.n, p: copy(p) }]); keepPrefs(); return true; }); }
export function dropPreset(t, p) { const all = app.prefs.adjPresets || {}, q = presetList(t).find(function (z) { return z[0][0] === "+" && same(z[2], p); }); if (q) { all[t] = all[t].filter(function (z) { return "+" + z.n !== q[0]; }); keepPrefs(); } }

/* ---------- parts ---------- */

const TICK = '<svg viewBox="0 0 10 7"><path d="M5 0 L9.5 6.5 H0.5Z"/></svg>';
export function editor(type, o) {
    let p = ADJUST[type].def(), chan = "m", range = "m", tone = "m", out = "r", ink = "r", draw = [], tool = null, picked = 1;
    const node = el("div.adj.adj-" + type), put = function (q, going) { p = q; o.put(p, going); fresh(); }, set = function (k, v, going) { put(Object.assign({}, p, { [k]: v }), going); };
    const fresh = function () { draw.forEach(function (f) { f(); }); };
    const on1 = function (f) { draw.push(f); };
    // one value: name, field and slider
    const line = function (label, lo, hi, get, to, x) {
        x = x || {};
        const r = slideRow(Object.assign({ label: T(label), min: lo, max: hi, value: get(), put: to }, x));
        on1(function () { r.set(get()); });
        node.appendChild(r);
        return r;
    };
    const field = function (k, i, lo, hi, label, x) { return line(label, lo, hi, function () { return i === null ? p[k] : p[k][i]; }, function (v, going) { if (i === null) { set(k, v, going); } else { const a = p[k].slice(); a[i] = v; set(k, a, going); } }, x); };
    const row = function () { const r = el("div.arow", Array.from(arguments)); node.appendChild(r); return r; };
    const presets = function () { const s = select([["", ""]], "", function (v) { const q = presetList(type).find(function (z) { return z[0] === v; }); if (q) { put(copy(q[2])); } }, T("Preset")); row(el("span", T("Preset:")), s); on1(function () { const l = presetList(type), q = l.find(function (z) { return same(z[2], p); }); s.fill(l.map(function (z) { return [z[0], z[1]]; }).concat([null, ["?", T("Custom")]])); s.set(q ? q[0] : "?"); }); };
    // a tool that works on the picture while its button is down
    const grab = function (b, t) { b.addEventListener("click", function () { const was = tool === b; ungrab(); if (!was) { tool = b; b.classList.add("on"); o.grab(t); } }); };
    const ungrab = function () { if (tool) { tool.classList.remove("on"); tool = null; o.grab(null); } };
    const drop = function (icon1, title, fn) { const b = iconBtn(icon1, T(title), function () { }); grab(b, { id: "drop", cursor: "icon:eyedropper,2,21", down: function (q, e) { const c = o.below(q.x, q.y); if (c) { fn(c, e); } }, move: function (q, e) { const c = o.below(q.x, q.y); if (c) { fn(c, e, true); } }, up: function () { return null; } }); return b; };

    const build = {
        bright: function () {
            const leg = function () { return !p.legacy; };
            line("Brightness:", -150, 150, function () { return p.b; }, function (v, g) { set("b", leg() ? v : clamp(v, -100, 100), g); });
            line("Contrast:", -100, 100, function () { return p.c; }, function (v, g) { set("c", leg() ? clamp(v, -50, 100) : v, g); });
            const l = check(T("Use Legacy"), false, function (v) { put(Object.assign({}, p, { legacy: v }, v ? { b: clamp(p.b, -100, 100) } : { c: clamp(p.c, -50, 100) })); });
            on1(function () { l.set(p.legacy); });
            row(l, el("span.grow"), el("button.btn.small", { type: "button", onclick: function () { const h = o.histo()[3], a = stats(h); put(Object.assign({}, p, { b: Math.round(clamp((128 - a.mean) * 0.35, -60, 60)), c: Math.round(clamp((64 - a.dev) * 0.8, 0, 60)) })); } }, T("Auto")));
        },
        levels: function () {
            presets();
            const ch = select([["m", "RGB"], ["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]], chan, function (v) { chan = v; fresh(); }, T("Channel")), cv = el("canvas", { width: 256, height: 100 }), inn = el("div.lv-in"), ot = el("div.lv-out"), hs = [["b", "k"], ["g", "m"], ["w", "w"]].map(function (q) { const i = el("i." + q[1]); i.innerHTML = TICK; return i; }), os = ["ob", "ow"].map(function (k, i) { const q = el("i." + (i ? "w" : "k")); q.innerHTML = TICK; return q; });
            const setL = function (k, v, going) { const q = Object.assign({}, p[chan]); q[k] = k === "b" ? clamp(v, 0, q.w - 2) : k === "w" ? clamp(v, q.b + 2, 255) : v; set(chan, q, going); };
            row(ch, el("span.grow"), el("button.btn.small", { type: "button", onclick: function (e) { put(autoLevels(o.histo(), e.altKey ? "contrast" : "tone")); } }, T("Auto")));
            inn.append.apply(inn, hs); ot.append.apply(ot, os);
            const F = {}, num = function (k, lo, hi, x) { F[k] = numField(Object.assign({ value: 0, min: lo, max: hi, width: 46, title: { b: T("Shadow input"), g: T("Midtone input"), w: T("Highlight input"), ob: T("Shadow output"), ow: T("Highlight output") }[k], put: function (v) { setL(k, v); } }, x)); return F[k]; };
            node.append(el("div.lv", el("div.lv-drops", drop("eyedropper", "Click in the image to set the black point", function (c) { each3(function (q, i) { q.b = Math.min(q.w - 2, Math.round(c[i])); q.g = 1; }); }), drop("eyedropper", "Click in the image to set the gray point", function (c) { const g = lum(c[0], c[1], c[2]); each3(function (q, i) { const x = clamp((c[i] - q.b) / (q.w - q.b), 0.02, 0.98), y = clamp((g - q.b) / (q.w - q.b), 0.02, 0.98); q.g = Math.round(clamp(Math.log(x) / Math.log(y), 0.1, 9.99) * 100) / 100; }); }), drop("eyedropper", "Click in the image to set the white point", function (c) { each3(function (q, i) { q.w = Math.max(q.b + 2, Math.round(c[i])); }); })), el("div.lv-main", cv, inn, el("div.lv-nums", num("b", 0, 253), num("g", 0.1, 9.99, { digits: 2, step: 0.01 }), num("w", 2, 255)), el("div.lv-label", T("Output Levels:")), el("div.lv-ramp"), ot, el("div.lv-nums", num("ob", 0, 255), num("ow", 0, 255)))));
            const each3 = function (fn) { const q = Object.assign({}, p); ["r", "g", "b"].forEach(function (k, i) { const z = Object.assign({}, p[k]); fn(z, i); q[k] = z; }); put(q); };
            const drag = function (h, k) { h.addEventListener("pointerdown", function (e) { if (e.button) { return; } e.preventDefault(); const r = inn.getBoundingClientRect(), go = function (ev, done) { const x = clamp((ev.clientX - r.left) / r.width, 0, 1) * 255; if (k === "g") { const q = p[chan], t = clamp((x - q.b) / (q.w - q.b), 0.001, 0.999); setL("g", Math.round(clamp(Math.log(t) / Math.log(0.5), 0.1, 9.99) * 100) / 100, !done); } else { setL(k, Math.round(x), !done); } }; hold(go, function (ev) { go(ev, true); }); }); };
            drag(hs[0], "b"); drag(hs[1], "g"); drag(hs[2], "w"); drag(os[0], "ob"); drag(os[1], "ow");
            on1(function () {
                const q = p[chan];
                ch.set(chan);
                bars(cv, o.histo(), { m: 3, r: 0, g: 1, b: 2 }[chan], chan === "m" ? "#1d1d1d" : { r: "#b33", g: "#393", b: "#36c" }[chan]);
                hs[0].style.left = q.b / 2.55 + "%"; hs[2].style.left = q.w / 2.55 + "%"; hs[1].style.left = (q.b + Math.pow(0.5, q.g) * (q.w - q.b)) / 2.55 + "%"; os[0].style.left = q.ob / 2.55 + "%"; os[1].style.left = q.ow / 2.55 + "%";
                Object.keys(F).forEach(function (k) { F[k].set(q[k]); });
            });
        },
        curves: function () {
            presets();
            const ch = select([["m", "RGB"], ["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]], chan, function (v) { chan = v; picked = 1; fresh(); }, T("Channel")), cv = el("canvas", { width: 512, height: 512 }), box = el("div.cv", { tabindex: "0" }, cv);
            let fine = false, pen = false;
            const finger = iconBtn("target", T("Click and drag in the image to modify the curve"), function () { }), mode = toggles([["pts", "curvept", T("Edit points to modify the curve")], ["pen", "pencil", T("Draw to modify the curve")]], "pts", function (v) { pen = v === "pen"; if (!pen && p.maps && p.maps[chan]) { toPoints(); } fresh(); }), smooth = iconBtn("smooth", T("Smooth the curve values"), function () { const m = map().slice(), q = m.map(function (v, i) { return (m[Math.max(0, i - 2)] + m[Math.max(0, i - 1)] + v + m[Math.min(255, i + 1)] + m[Math.min(255, i + 2)]) / 5; }); setMap(q); });
            const map = function (k) { k = k || chan; if (p.maps && p.maps[k]) { return p.maps[k]; } const s = spline(p[k]), m = []; for (let i = 0; i < 256; i++) { m.push(clamp(s(i), 0, 255)); } return m; };
            const setMap = function (m, going) { set("maps", Object.assign({}, p.maps, { [chan]: m }), going); };
            const toPoints = function () { const m = map(), pts = []; for (let i = 0; i <= 8; i++) { const x = Math.round(i * 255 / 8); pts.push([x, Math.round(m[x])]); } const q = Object.assign({}, p, { [chan]: pts }), ms = Object.assign({}, p.maps); delete ms[chan]; if (Object.keys(ms).length) { q.maps = ms; } else { delete q.maps; } put(q); };
            const setP = function (pts, going) { set(chan, pts, going); };
            row(ch, el("span.grow"), el("button.btn.small", { type: "button", onclick: function (e) { const a = autoLevels(o.histo(), e.altKey ? "contrast" : "tone"), q = ADJUST.curves.def(); ["m", "r", "g", "b"].forEach(function (k) { q[k] = [[a[k].b, 0], [a[k].w, 255]]; }); put(q); } }, T("Auto")));
            const inp = numField({ value: 0, min: 0, max: 255, width: 42, title: T("Input"), put: function (v) { const l = p[chan].slice(), i = Math.min(picked, l.length - 1); l[i] = [clamp(v, i ? l[i - 1][0] + 1 : 0, i < l.length - 1 ? l[i + 1][0] - 1 : 255), l[i][1]]; setP(l); } }), otp = numField({ value: 0, min: 0, max: 255, width: 42, title: T("Output"), put: function (v) { const l = p[chan].slice(), i = Math.min(picked, l.length - 1); l[i] = [l[i][0], v]; setP(l); } });
            const pick3 = [0, 1, 2].map(function (n) { return drop("eyedropper", ["Click in the image to set the black point", "Click in the image to set the gray point", "Click in the image to set the white point"][n], function (c) { const q = Object.assign({}, p), g = lum(c[0], c[1], c[2]); delete q.maps; ["r", "g", "b"].forEach(function (k, i) { const x = Math.round(c[i]), l = p[k]; if (n === 0) { q[k] = [[Math.min(x, 250), 0]].concat(l.filter(function (z) { return z[0] > x + 1; })); if (q[k].length < 2) { q[k].push([255, 255]); } } else if (n === 2) { q[k] = l.filter(function (z) { return z[0] < x - 1; }).concat([[Math.max(x, 5), 255]]); if (q[k].length < 2) { q[k].unshift([0, 0]); } } else { q[k] = l.filter(function (z, j) { return j === 0 || j === l.length - 1; }).concat([[clamp(x, 1, 254), Math.round(g)]]).sort(function (a, b) { return a[0] - b[0]; }).filter(function (z, j, r) { return !j || z[0] > r[j - 1][0]; }); } }); put(q); }); });
            node.appendChild(el("div.cv-row", el("div.cv-side", finger, pick3, mode, smooth), el("div.cv-main", box, el("div.cv-ramp"), el("div.arow", el("span", T("Input:")), inp, el("span", T("Output:")), otp))));
            grab(finger, (function () { let g = null; return { id: "finger", cursor: "icon:eyedropper,2,21", down: function (q) { const c = o.below(q.x, q.y); if (!c) { return; } const v = Math.round({ m: lum(c[0], c[1], c[2]), r: c[0], g: c[1], b: c[2] }[chan]); let l = p[chan].slice(), i = l.findIndex(function (z) { return Math.abs(z[0] - v) < 9; }); if (i < 0) { l.push([v, Math.round(map()[v])]); l.sort(function (a, b) { return a[0] - b[0]; }); i = l.findIndex(function (z) { return z[0] === v; }); } picked = i; g = { l: l, i: i, y: q.sy, v: l[i][1] }; setP(l, true); }, move: function (q) { if (g) { const l = g.l.slice(); l[g.i] = [l[g.i][0], Math.round(clamp(g.v + (g.y - q.sy) / 1.5, 0, 255))]; g.now = l; setP(l, true); } }, up: function () { if (g) { setP(g.now || g.l); g = null; } } }; })());
            const at = function (e) { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * 255, 255 - (e.clientY - r.top) / r.height * 255, r.width]; };
            box.addEventListener("pointerdown", function (e) {
                if (e.button) { return; }
                e.preventDefault(); e.stopPropagation();
                box.focus();
                const a = at(e);
                if (e.altKey) { fine = !fine; fresh(); return; }
                if (pen) { let l = a, m = map().slice(); const to = function (b) { const x0 = Math.round(clamp(l[0], 0, 255)), x1 = Math.round(clamp(b[0], 0, 255)), n = Math.abs(x1 - x0) || 1; m = m.slice(); for (let i = 0; i <= n; i++) { m[Math.round(x0 + (x1 - x0) * i / n)] = clamp(l[1] + (b[1] - l[1]) * i / n, 0, 255); } l = b; }; to(a); setMap(m, true); hold(function (ev) { to(at(ev)); setMap(m, true); }, function () { setMap(m); }); return; }
                if (p.maps && p.maps[chan]) { return; }
                let l = p[chan].slice(), i = l.findIndex(function (z) { return Math.hypot(z[0] - a[0], z[1] - a[1]) < 9; });
                if (i >= 0 && (e.ctrlKey || e.metaKey) && l.length > 2) { l.splice(i, 1); picked = Math.max(0, i - 1); setP(l); return; }
                if (i < 0) { const x = Math.round(clamp(a[0], 0, 255)); if (l.some(function (z) { return z[0] === x; }) || l.length > 15) { return; } l.push([x, Math.round(clamp(a[1], 0, 255))]); l.sort(function (u, v) { return u[0] - v[0]; }); i = l.findIndex(function (z) { return z[0] === x; }); }
                picked = i;
                let now1 = l, gone = false;
                setP(l, true);
                hold(function (ev) { const b = at(ev); gone = l.length > 2 && i > 0 && i < l.length - 1 && (b[0] < -18 || b[0] > 273 || b[1] < -18 || b[1] > 273); if (gone) { now1 = l.filter(function (z, j) { return j !== i; }); } else { now1 = l.slice(); now1[i] = [Math.round(clamp(b[0], i ? l[i - 1][0] + 1 : 0, i < l.length - 1 ? l[i + 1][0] - 1 : 255)), Math.round(clamp(b[1], 0, 255))]; } setP(now1, true); }, function () { if (gone) { picked = Math.max(0, i - 1); } setP(now1); });
            });
            box.addEventListener("keydown", function (e) {
                const l = p[chan].slice(), i = Math.min(picked, l.length - 1), d = e.shiftKey ? 10 : 1, k = e.key;
                if (/^Arrow/.test(k)) { e.preventDefault(); e.stopPropagation(); l[i] = [clamp(l[i][0] + (k === "ArrowRight" ? d : k === "ArrowLeft" ? -d : 0), i ? l[i - 1][0] + 1 : 0, i < l.length - 1 ? l[i + 1][0] - 1 : 255), clamp(l[i][1] + (k === "ArrowUp" ? d : k === "ArrowDown" ? -d : 0), 0, 255)]; setP(l); } else if ((k === "Delete" || k === "Backspace") && l.length > 2) { e.preventDefault(); e.stopPropagation(); l.splice(i, 1); picked = Math.max(0, i - 1); setP(l); } else if (k === "+" || k === "=" || k === "-") { e.preventDefault(); e.stopPropagation(); picked = (i + (k === "-" ? l.length - 1 : 1)) % l.length; fresh(); }
            });
            on1(function () {
                const g = cv.getContext("2d"), n = 512, k = n / 255, h = o.histo()[{ m: 3, r: 0, g: 1, b: 2 }[chan]], parts = fine ? 10 : 4;
                ch.set(chan); smooth.disabled = !pen; mode.set(pen ? "pen" : "pts");
                g.fillStyle = "#4a4a4a"; g.fillRect(0, 0, n, n);
                let top = 0;
                for (let i = 1; i < 255; i++) { top = Math.max(top, h[i]); }
                g.fillStyle = "#5e5e5e";
                for (let i = 0; i < 256; i++) { const v = Math.min(1, h[i] / (top || 1)) * n; g.fillRect(i * k - 1, n - v, k + 1, v); }
                g.strokeStyle = "#3a3a3a"; g.lineWidth = 1.5; g.beginPath();
                for (let i = 1; i < parts; i++) { const v = Math.round(i * n / parts); g.moveTo(v, 0); g.lineTo(v, n); g.moveTo(0, v); g.lineTo(n, v); }
                g.moveTo(0, n); g.lineTo(n, 0); g.stroke();
                const path = function (c, col, w) { const m = map(c); g.beginPath(); for (let i = 0; i < 256; i++) { g[i ? "lineTo" : "moveTo"](i * k, n - m[i] * k); } g.strokeStyle = col; g.lineWidth = w; g.stroke(); };
                if (chan === "m") { [["r", "#d66"], ["g", "#6b6"], ["b", "#69d"]].forEach(function (q) { if ((p.maps && p.maps[q[0]]) || !same(p[q[0]], [[0, 0], [255, 255]])) { path(q[0], q[1], 2); } }); }
                path(chan, { m: "#eee", r: "#f77", g: "#7d7", b: "#7ae" }[chan], 3);
                const l = p[chan], free = p.maps && p.maps[chan], i = Math.min(picked, l.length - 1);
                if (!free) { l.forEach(function (q, j) { const x = q[0] * k, y = n - q[1] * k; g.fillStyle = j === i ? "#fff" : "#333"; g.strokeStyle = "#fff"; g.lineWidth = 2; g.fillRect(x - 6, y - 6, 12, 12); g.strokeRect(x - 6, y - 6, 12, 12); }); }
                inp.disabled = otp.disabled = !!free;
                if (l[i]) { inp.set(l[i][0]); otp.set(Math.round(l[i][1])); }
            });
        },
        exposure: function () { presets(); field("e", null, -20, 20, "Exposure:", { digits: 2, step: 0.01, curve: 3 }); field("o", null, -0.5, 0.5, "Offset:", { digits: 4, step: 0.001, curve: 2 }); line("Gamma Correction:", 0.01, 9.99, function () { return p.g; }, function (v, g) { set("g", v, g); }, { digits: 2, step: 0.01, curve: 3.3 }); },
        vibrance: function () { field("v", null, -100, 100, "Vibrance:"); field("s", null, -100, 100, "Saturation:"); },
        hue: function () {
            presets();
            const RN = [["m", "Master"], ["r", "Reds"], ["y", "Yellows"], ["g", "Greens"], ["c", "Cyans"], ["b", "Blues"], ["mg", "Magentas"]], sel = select(RN.map(function (q) { return [q[0], T(q[1])]; }), "m", function (v) { range = v; fresh(); }, T("Range")), finger = iconBtn("target", T("Click and drag in the image to modify saturation. Ctrl+click to modify hue."), function () { });
            const key = function () { return p.colorize ? "co" : range; }, val = function () { return p[key()] || [0, 0, 0]; }, to = function (i, v, g) { const a = val().slice(); a[i] = v; set(key(), a, g); };
            row(finger, sel);
            line("Hue:", -180, 180, function () { return val()[0]; }, function (v, g) { to(0, p.colorize ? (v + 360) % 360 : v, g); }, { back: "linear-gradient(90deg,#0ff,#00f,#f0f,#f00,#ff0,#0f0,#0ff)" });
            line("Saturation:", -100, 100, function () { return val()[1]; }, function (v, g) { to(1, p.colorize ? Math.max(0, v) : v, g); }, { back: "linear-gradient(90deg,#808080,#c44)" });
            line("Lightness:", -100, 100, function () { return val()[2]; }, function (v, g) { to(2, v, g); }, { back: "linear-gradient(90deg,#000,#fff)" });
            const c = check(T("Colorize"), false, function (v) { if (v) { const h = toHsb(app.fg); put(Object.assign({}, p, { colorize: true, co: [Math.round(h[1] ? h[0] : 0), 25, 0] })); } else { set("colorize", false); } });
            row(c);
            const bar1 = el("div.hue-bar"), bar2 = el("canvas.hue-bar", { width: 360, height: 1 }), rg = el("div.hue-range"), hs = [0, 1, 2, 3].map(function (i) { const q = el("i." + (i === 0 || i === 3 ? "soft" : "hard")); rg.appendChild(q); return q; });
            node.append(bar1, rg, bar2);
            hs.forEach(function (h, i) { h.addEventListener("pointerdown", function (e) { if (e.button) { return; } e.preventDefault(); e.stopPropagation(); const r = rg.getBoundingClientRect(), k = key(), base = p.rng[k].slice(), x0 = e.clientX, go = function (ev, done) { const d = Math.round((ev.clientX - x0) / r.width * 360), a = base.slice(), un = function (v, from) { return ((v - from) % 360 + 360) % 360; }, w = [0, un(base[1], base[0]), un(base[2], base[0]), un(base[3], base[0])]; w[i] = clamp(w[i] + d, i ? w[i - 1] + 1 : w[1] - 180, i < 3 ? w[i + 1] - 1 : w[0] + 358); a.forEach(function (v, j) { a[j] = ((base[0] + w[j]) % 360 + 360) % 360; }); set("rng", Object.assign({}, p.rng, { [k]: a }), !done); }; hold(go, function (ev) { go(ev, true); }); }); });
            grab(finger, (function () { let g = null; return { id: "finger", cursor: "icon:eyedropper,2,21", down: function (q) { const c1 = o.below(q.x, q.y); if (!c1) { return; } const h = toHsb(c1); if (h[1] < 4) { range = "m"; } else { range = [["r", 345, 15], ["y", 15, 75], ["g", 75, 165], ["c", 165, 195], ["b", 195, 285], ["mg", 285, 345]].find(function (z) { return z[0] === "r" ? h[0] >= 345 || h[0] < 15 : h[0] >= z[1] && h[0] < z[2]; })[0]; } g = { x: q.sx, i: q.ctrl ? 0 : 1, v: val()[q.ctrl ? 0 : 1] }; fresh(); }, move: function (q) { if (g) { to(g.i, Math.round(clamp(g.v + (q.sx - g.x) / 2, g.i ? -100 : -180, g.i ? 100 : 180)), true); } }, up: function () { if (g) { put(p); g = null; } } }; })());
            on1(function () {
                sel.set(range); sel.disabled = p.colorize; c.set(p.colorize);
                const k = key(), v = val(), g = bar2.getContext("2d"), im = g.createImageData(360, 1), h = [0, 0, 0], q = [0, 0, 0], show = !p.colorize && range !== "m";
                for (let i = 0; i < 360; i++) {
                    const c0 = fromHsb((i + 180) % 360, 100, 100);
                    rgbHsl(c0[0] / 255, c0[1] / 255, c0[2] / 255, h);
                    let w = 1;
                    if (show) { const r = p.rng[k], a = function (x, y) { return ((x - y) % 360 + 360) % 360; }, d = a((i + 180) % 360, r[0]), e1 = a(r[1], r[0]), e2 = a(r[2], r[0]), e3 = a(r[3], r[0]); w = d < e1 ? d / e1 : d <= e2 ? 1 : d < e3 ? (e3 - d) / (e3 - e2) : 0; }
                    const H = p.colorize ? v[0] / 360 : h[0] + v[0] * w / 360, s1 = p.colorize ? v[1] / 100 : clamp(h[1] * (1 + v[1] * w / 100), 0, 1), l1 = clamp(h[2] + v[2] * w / 200, 0, 1);
                    hslRgb(((H % 1) + 1) % 1, s1, l1, q);
                    im.data.set([q[0] * 255, q[1] * 255, q[2] * 255, 255], i * 4);
                }
                g.putImageData(im, 0, 0);
                rg.classList.toggle("none", !show);
                if (show) { p.rng[k].forEach(function (d, i) { hs[i].style.left = ((d + 180) % 360) / 3.6 + "%"; }); }
            });
        },
        balance: function () {
            const t = select([["s", T("Shadows")], ["m", T("Midtones")], ["h", T("Highlights")]], tone, function (v) { tone = v; fresh(); }, T("Tone"));
            row(el("span", T("Tone:")), t);
            [["Cyan", "Red", "#0cc", "#e33"], ["Magenta", "Green", "#d3d", "#3b3"], ["Yellow", "Blue", "#dd2", "#44e"]].forEach(function (q, i) { line(T(q[0]) + " \u2013 " + T(q[1]), -100, 100, function () { return p[tone][i]; }, function (v, g) { const a = p[tone].slice(); a[i] = v; set(tone, a, g); }, { back: "linear-gradient(90deg," + q[2] + ",#999," + q[3] + ")" }); });
            const c = check(T("Preserve Luminosity"), true, function (v) { set("keep", v); });
            row(c);
            on1(function () { t.set(tone); c.set(p.keep); });
        },
        bw: function () {
            presets();
            const finger = iconBtn("target", T("Click and drag in the image to modify a slider"), function () { }), t = check(T("Tint"), false, function (v) { set("tint", v); }), w = well(p.color, function (c) { set("color", c); }, T("Tint color"));
            row(finger, t, w, el("span.grow"), el("button.btn.small", { type: "button", onclick: function () { put(Object.assign({}, p, { r: 40, y: 60, g: 40, c: 60, b: 20, m: 80 })); } }, T("Auto")));
            [["r", "Reds:", "#e22"], ["y", "Yellows:", "#ee2"], ["g", "Greens:", "#2c2"], ["c", "Cyans:", "#2dd"], ["b", "Blues:", "#33e"], ["m", "Magentas:", "#e2e"]].forEach(function (q) { field(q[0], null, -200, 300, q[1], { back: "linear-gradient(90deg,#000," + q[2] + " 60%,#fff)" }); });
            grab(finger, (function () { let g = null; return { id: "finger", cursor: "icon:eyedropper,2,21", down: function (q) { const c = o.below(q.x, q.y); if (!c) { return; } const h = toHsb(c); g = { k: ["r", "y", "g", "c", "b", "m"][Math.round(h[0] / 60) % 6], x: q.sx }; g.v = p[g.k]; }, move: function (q) { if (g) { set(g.k, Math.round(clamp(g.v + (q.sx - g.x) / 1.5, -200, 300)), true); } }, up: function () { if (g) { put(p); g = null; } } }; })());
            on1(function () { t.set(p.tint); w.set(p.color); });
        },
        photo: function () {
            const s = select(TINTS.map(function (q) { return [q[0], T(q[0])]; }), "", function (v) { set("color", TINTS.find(function (q) { return q[0] === v; })[1].slice()); }, T("Filter")), w = well(p.color, function (c) { set("color", c); }, T("Color"));
            row(el("span", T("Filter:")), s); row(el("span", T("Color:")), w);
            field("d", null, 1, 100, "Density:", { unit: "%" });
            const c = check(T("Preserve Luminosity"), true, function (v) { set("keep", v); });
            row(c);
            on1(function () { const q = TINTS.find(function (z) { return same(z[1], p.color.map(Math.round)); }); s.set(q ? q[0] : null); w.set(p.color); c.set(p.keep); });
        },
        mixer: function () {
            presets();
            const s = select([["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]], out, function (v) { out = v; fresh(); }, T("Output Channel")), m = check(T("Monochrome"), false, function (v) { if (v) { out = "r"; } put(Object.assign({}, p, { mono: v }, v ? {} : { r: p.k.slice(), g: p.k.slice(), b: p.k.slice() })); }), sum = el("span.dim"), k = function () { return p.mono ? "k" : out; };
            row(el("span", T("Output Channel:")), s); row(m);
            ["Red:", "Green:", "Blue:"].forEach(function (q, i) { line(q, -200, 200, function () { return p[k()][i]; }, function (v, g) { const a = p[k()].slice(); a[i] = v; set(k(), a, g); }, { unit: "%", back: "linear-gradient(90deg,#222," + ["#e33", "#3c3", "#44e"][i] + ")" }); });
            row(el("span", T("Total:")), sum);
            line("Constant:", -200, 200, function () { return p[k()][3]; }, function (v, g) { const a = p[k()].slice(); a[3] = v; set(k(), a, g); }, { unit: "%", back: "linear-gradient(90deg,#000,#fff)" });
            on1(function () { const a = p[k()], t = a[0] + a[1] + a[2]; s.fill(p.mono ? [["r", T("Gray")]] : [["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]]); s.set(out); m.set(p.mono); sum.textContent = (t > 0 ? "+" : "") + t + "%"; sum.classList.toggle("warn", t > 100); });
        },
        lookup: function () {
            const s = select([["", ""]], "", function (v) { if (v === "load") { load(); fresh(); return; } const q = luts().find(function (z) { return z.name === v; }); if (q) { put(Object.assign({}, p, { name: q.name, size: q.size, data: q.data, file: undefined, fmt: undefined })); } }, T("3DLUT File")), load = async function () { try { for (const f of await pickFiles([".cube", ".3dl", ".look"], false, "lut")) { const t = readLut(f.bytes, f.name); loaded.push(t); put(Object.assign({}, p, { name: t.name, size: t.size, data: t.data, file: undefined, fmt: undefined })); } } catch (e) { toast(T("The file holds no color table that can be used."), true); } };
            row(el("span", T("3DLUT File:")), s);
            row(el("button.btn.small", { type: "button", onclick: load }, T("Load 3D LUT...")));
            on1(function () { const l = luts().map(function (q) { return [q.name, T(q.name)]; }); if (p.name && !l.some(function (q) { return q[0] === p.name; })) { l.push([p.name, p.name]); } s.fill([["load", T("Load 3D LUT...")], null].concat(l)); s.set(p.name || null); });
        },
        invert: function () { node.appendChild(el("p.dim", T("Invert has no settings."))); },
        poster: function () { field("n", null, 2, 255, "Levels:", { curve: 2.4 }); },
        thresh: function () { const cv = el("canvas.th", { width: 256, height: 100 }); node.appendChild(cv); on1(function () { bars(cv, o.histo(), 3, "#1d1d1d"); }); field("t", null, 1, 255, "Threshold Level:"); },
        gmap: function () { const g = gradientButton(function () { return p.g; }, function (v) { set("g", v); g.fresh(); }), d = check(T("Dither"), false, function (v) { set("dith", v); }), r = check(T("Reverse"), false, function (v) { set("rev", v); }); row(g); row(d); row(r); on1(function () { g.fresh(); d.set(p.dith); r.set(p.rev); }); },
        select: function () {
            const s = select([["r", "Reds"], ["y", "Yellows"], ["g", "Greens"], ["c", "Cyans"], ["b", "Blues"], ["m", "Magentas"], ["w", "Whites"], ["n", "Neutrals"], ["k", "Blacks"]].map(function (q) { return [q[0], T(q[1])]; }), ink, function (v) { ink = v; fresh(); }, T("Colors"));
            row(el("span", T("Colors:")), s);
            [["Cyan:", "#0cc"], ["Magenta:", "#d3d"], ["Yellow:", "#dd2"], ["Black:", "#000"]].forEach(function (q, i) { line(q[0], -100, 100, function () { return p[ink][i]; }, function (v, g) { const a = p[ink].slice(); a[i] = v; set(ink, a, g); }, { unit: "%", back: "linear-gradient(90deg,#ddd," + q[1] + ")" }); });
            const a = el("label.check", el("input", { type: "radio", name: "selabs" + (++serial), onchange: function () { set("abs", false); } }), el("span", T("Relative"))), b = el("label.check", el("input", { type: "radio", name: "selabs" + serial, onchange: function () { set("abs", true); } }), el("span", T("Absolute")));
            row(a, b);
            on1(function () { s.set(ink); a.firstChild.checked = !p.abs; b.firstChild.checked = !!p.abs; });
        }
    };
    build[type]();
    return { node: node, show: function (q) { p = q; fresh(); }, stop: ungrab, get: function () { return p; }, type: type };
}
let serial = 0;
function stats(h) { let n = 0, s = 0, q = 0; for (let i = 0; i < 256; i++) { n += h[i]; s += h[i] * i; q += h[i] * i * i; } const m = s / (n || 1); return { mean: m, dev: Math.sqrt(Math.max(0, q / (n || 1) - m * m)), n: n }; }
export { stats };
// a histogram in a canvas; the ends do not set the scale
export function bars(cv, h, ch, col, back) {
    const g = cv.getContext("2d"), W = cv.width, H = cv.height, l = Array.isArray(ch) ? ch : [[ch, col]];
    g.globalCompositeOperation = "source-over"; g.fillStyle = back || "#6b6b6b"; g.fillRect(0, 0, W, H);
    let top = 1;
    l.forEach(function (q) { const s = Array.from(h[q[0]].subarray ? h[q[0]].subarray(1, 255) : h[q[0]].slice(1, 255)).sort(function (a, b) { return b - a; }); top = Math.max(top, s[3] || 1); });
    if (l.length > 1) { g.globalCompositeOperation = "lighter"; }
    l.forEach(function (q) { g.fillStyle = q[1]; g.beginPath(); g.moveTo(0, H); for (let i = 0; i < 256; i++) { const y = H - Math.min(1, h[q[0]][i] / top) * H; g.lineTo(i * W / 256, y); g.lineTo((i + 1) * W / 256, y); } g.lineTo(W, H); g.fill(); });
    g.globalCompositeOperation = "source-over";
}

/* ---------- colour tables that come with the app, computed ---------- */

const loaded = [];
let made = null;
function luts() {
    if (!made) {
        const mk = function (name, fn) { const n = 17, d = new Float32Array(n * n * n * 3); for (let b = 0, i = 0; b < n; b++) { for (let g = 0; g < n; g++) { for (let r = 0; r < n; r++, i += 3) { const o = fn(r / 16, g / 16, b / 16); d[i] = clamp(o[0], 0, 1); d[i + 1] = clamp(o[1], 0, 1); d[i + 2] = clamp(o[2], 0, 1); } } } return { name: name, size: n, data: d }; };
        const L = function (r, g, b) { return 0.3 * r + 0.59 * g + 0.11 * b; }, mix = function (a, b, t) { return a + (b - a) * t; }, sc = function (x, k) { const s = x * x * (3 - 2 * x); return mix(x, s, k); };
        const tone = function (lo, hi, k, sat) { return function (r, g, b) { const l = L(r, g, b); return [r, g, b].map(function (v, i) { const s = mix(l, v, sat); return sc(clamp(s + (1 - l) * (1 - l) * lo[i] + l * l * hi[i], 0, 1), k); }); }; };
        made = [mk("Teal and Orange", tone([-0.07, 0.02, 0.09], [0.09, 0.02, -0.08], 0.5, 1.1)), mk("Warm Film", tone([0.03, 0.01, -0.01], [0.03, 0.01, -0.06], 0.35, 0.92)), mk("Cold Night", tone([-0.05, 0, 0.08], [-0.12, -0.04, 0.05], 0.2, 0.7)), mk("Faded Print", function (r, g, b) { const l = L(r, g, b); return [r, g, b].map(function (v, i) { return 0.09 + mix(l, v, 0.8) * 0.82 + [0.02, 0, -0.02][i]; }); }), mk("Bleached Silver", function (r, g, b) { const l = L(r, g, b); return [r, g, b].map(function (v) { const s = mix(l, v, 0.45), q = l < 0.5 ? 2 * s * l : 1 - 2 * (1 - s) * (1 - l); return mix(s, q, 0.8); }); }), mk("Late Afternoon", tone([0.06, -0.01, -0.03], [0.1, 0.05, -0.12], 0.25, 1.05)), mk("Deep Green", tone([-0.03, 0.05, -0.01], [-0.02, 0.05, -0.05], 0.4, 0.75)), mk("Two-Strip Color", function (r, g, b) { const c = (g + b) / 2; return [sc(r, 0.3), sc(c, 0.3), sc(c, 0.2)]; }), mk("High Contrast Mono", function (r, g, b) { const l = sc(sc(L(r, g, b), 1), 0.4); return [l, l, l]; })];
    }
    return made.concat(loaded);
}
