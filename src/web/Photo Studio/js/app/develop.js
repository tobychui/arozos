/*
    Photo Studio - the raw window

    Raw files stop here before they become a document. Everything is kept as a
    list of settings; the picture is computed on the graphics card for the part
    that is shown, and once at full size when it is opened or saved.
*/

import { app, T, now, commit } from "./state.js";
import { el, clear, dialog, message, slideRow, iconBtn, icon, select, check, form, hold, busy, breathe, soon, showMenu, toast, typing } from "./ui.js";
import { Developer } from "../raw/gldev.js";
import { spline } from "../core/adjust.js";
import * as K from "../raw/cook.js";
import * as L from "../raw/look.js";
import { loadRaw, fromRGBA } from "../raw/picture.js";
import { readLut } from "../io/lut.js";
import { baseOf, writeImage, has } from "./images.js";
import { samples } from "../core/raster.js";
import * as F from "./files.js";
import * as O from "./ops.js";

/* ---------- what is remembered ---------- */

let mem = null, luts = null;
async function load(name, def) { try { if (app.server) { const r = await F.agi("files.js", { action: "read", name: name + ".json" }); return r && r.data ? JSON.parse(r.data) : def; } return JSON.parse(localStorage.getItem("photostudio." + name)) || def; } catch (e) { return def; } }
function store(name, v) { const s = JSON.stringify(v); if (app.server) { F.agi("files.js", { action: "write", name: name + ".json", data: s }).catch(function () { toast(T("The settings could not be saved."), true); }); } else { try { localStorage.setItem("photostudio." + name, s); } catch (e) { /* no room in this browser */ } } }
// only what differs from the start
function brief(p, raw) { const f = L.fresh(raw), o = {}; Object.keys(f).forEach(function (k) { if (JSON.stringify(f[k]) !== JSON.stringify(p[k])) { o[k] = p[k]; } }); return o; }
async function memory() { if (!mem) { mem = Object.assign({ done: {}, presets: [], last: null, out: { deep: false, size: 0, dpi: 240 } }, await load("raw", {})); } return mem; }
async function tables() { if (!luts) { luts = (await load("luts", [])).map(function (l) { const s = atob(l.d), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) { b[i] = s.charCodeAt(i); } const q = new Uint16Array(b.buffer); return { name: l.name, size: l.size, data: Float32Array.from(q, function (v) { return v / 65535; }) }; }).filter(function (l) { return l.data.length === l.size * l.size * l.size * 3; }); } return luts; }
function keepTables() { store("luts", luts.map(function (l) { const q = Uint16Array.from(l.data, function (v) { return Math.max(0, Math.min(1, v)) * 65535 + 0.5; }), b = new Uint8Array(q.buffer); let s = ""; for (let i = 0; i < b.length; i += 8192) { s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); } return { name: l.name, size: l.size, d: btoa(s) }; })); }

const PRESETS = [
    ["Punch", { contrast: 18, clarity: 25, vibrance: 22, blacks: -10 }], ["Vivid Landscape", { contrast: 8, highlights: -35, shadows: 25, clarity: 18, dehaze: 12, vibrance: 35, saturation: 6 }], ["Soft Portrait", { contrast: -8, highlights: -20, shadows: 18, texture: -20, clarity: -12, vibrance: 8 }],
    ["Matte", { contrast: 10, blacks: 35, saturation: -14, curve: "custom", pts: { rgb: [[0, 22], [60, 62], [190, 196], [255, 244]], r: [[0, 0], [255, 255]], g: [[0, 0], [255, 255]], b: [[0, 0], [255, 255]] } }],
    ["Open Shadows", { highlights: -30, shadows: 55, blacks: 8 }], ["Save Highlights", { exposure: -0.35, highlights: -80, whites: -15, shadows: 20 }], ["Warm Evening", { vibrance: 15, contrast: 8, split: { hh: 42, hs: 28, sh: 262, ss: 14, bal: 10 } }], ["Teal and Orange", { contrast: 12, split: { hh: 34, hs: 26, sh: 196, ss: 26, bal: 0 }, sat: [4, 10, 0, -25, 8, 4, -20, -20] }],
    ["Black and White", { gray: true }], ["Black and White, Red Filter", { gray: true, contrast: 15, mix: [35, 28, 12, -20, -45, -60, -20, 10] }], ["Black and White, Film", { gray: true, contrast: 22, clarity: 12, fx: { grain: 32, size: 32, rough: 55, vig: -12, mid: 50, round: 0, soft: 60 } }]
];
const WB = [["shot", "As Shot"], ["auto", "Auto"], ["day", "Daylight", 5500, 10], ["cloud", "Cloudy", 6500, 10], ["shade", "Shade", 7500, 10], ["tung", "Tungsten", 2850, 0], ["fluo", "Fluorescent", 3800, 21], ["flash", "Flash", 5500, 0], ["custom", "Custom"]];
const TOOLS = [["zoom", "zoom", "Zoom Tool", "Z"], ["hand", "hand", "Hand Tool", "H"], ["wb", "eyedropper", "White Balance Tool", "I"], ["crop", "crop", "Crop Tool", "C"], ["level", "ruler", "Straighten Tool", "A"]];
const TABS = [["basic", "aperture", "Basic"], ["curve", "curves", "Tone Curve"], ["detail", "sharpen", "Detail"], ["hsl", "hue", "HSL / Grayscale"], ["split", "split", "Split Toning"], ["lens", "lens", "Lens Corrections"], ["fx", "fx", "Effects"], ["lut", "cube", "Color Lookup"], ["presets", "presets", "Presets"]];
const RATIOS = [[0, "Normal"], [1, "1 to 1"], [2 / 3, "2 to 3"], [3 / 4, "3 to 4"], [4 / 5, "4 to 5"], [5 / 7, "5 to 7"], [9 / 16, "9 to 16"]];
const ZOOMS = [6, 12, 25, 33, 50, 66, 100, 200, 300, 400];
const copy = function (o) { return JSON.parse(JSON.stringify(o)); };

/* o: { pic, name, path, layer (true: a layer, no crop) } ; gives the settings result { w, h, max, d, dpi } or null */
function show(o) {
    return new Promise(function (answer) {
        const pic = o.pic, raw = pic.raw, cv = el("canvas.rw-canvas"), over = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        let dev;
        try { dev = new Developer(cv); } catch (e) { message(T("Develop"), T("This needs WebGL 2 with float textures, which this browser or graphics card does not offer.")); answer(null); return; }
        const lg = pic.light, saved = o.saved, start = L.fresh(raw), key = o.path || o.name;
        dev.setGuide(L.guide(lg.l.map(function (v) { return Math.log2(v); }), lg.w, lg.h), lg.w, lg.h);
        start.temp = pic.shot.t; start.tint = pic.shot.tint;
        let p = saved ? L.tidy(Object.assign({}, start, saved), raw) : copy(start), first = copy(p), tool = "hand", tab = "basic", view = { fit: true, z: 1, x: 0, y: 0 }, before = false, clip = 0, small = null, ratio = 0, ended = false, chan = "rgb", curveTab = "para", hslTab = "hue";
        if (saved && saved.temp === undefined) { p.temp = start.temp; p.tint = start.tint; }
        const undo = [copy(p)];
        let at = 0;
        const out = mem.out;

        /* ----- numbers for the card ----- */
        const balance = function (q) { const n = q.wb === "shot" ? pic.neutral : K.neutralOf(pic.cam, q.temp, q.tint); return n; };
        const shot = (function () { const m = pic.neutral.map(function (v) { return 1 / v; }), low = Math.min.apply(null, m); return m[1] / low; })();
        const numbers = function (q, whole) {
            const m = balance(q).map(function (v) { return 1 / v; }), low = Math.min.apply(null, m), mul = m.map(function (v) { return v / low; }), k = shot / mul[1], ev = Math.pow(2, pic.ev + q.exposure);
            return { mul: mul, gain: [k * ev, k * ev, k * ev], ev: ev, top: Math.max(1, raw ? Math.max.apply(null, mul) * k * ev : ev * Math.max.apply(null, mul) * k), geo: L.geometry(pic, L.frame(pic, q, whole)) };
        };
        const look = function () { if (!before) { return p; } const q = copy(start); L.PLACE.forEach(function (k) { q[k] = p[k]; }); return q; };
        const whole = function () { return tool === "crop"; };
        const shownFrame = function () { return L.frame(pic, p, whole()); };

        /* ----- the view ----- */
        const box = el("div.rw-view", cv, over), dpr = function () { return window.devicePixelRatio || 1; };
        over.setAttribute("class", "rw-over");
        const place = function () {
            const f = shownFrame(), W = cv.width, H = cv.height;
            if (view.fit) { view.z = Math.min(1 * dpr(), (W - 16) / f.w, (H - 16) / f.h); view.x = f.w / 2; view.y = f.h / 2; }
            const hw = W / 2 / view.z, hh = H / 2 / view.z;
            view.x = f.w <= hw * 2 ? f.w / 2 : Math.max(hw, Math.min(f.w - hw, view.x)); view.y = f.h <= hh * 2 ? f.h / 2 : Math.max(hh, Math.min(f.h - hh, view.y));
            return f;
        };
        const paint = function () {
            if (ended || dev.lost || !cv.width) { return; }
            const f = place(), z = view.z, W = cv.width, H = cv.height, x0 = Math.max(0, view.x - W / 2 / z), y0 = Math.max(0, view.y - H / 2 / z), x1 = Math.min(f.w, view.x + W / 2 / z), y1 = Math.min(f.h, view.y + H / 2 / z);
            let lv = 0;
            while (lv < pic.levels.length - 1 && 1 / (2 << lv) >= z * 0.98) { lv++; }
            const q = look(), c = numbers(q, whole()), k = [pic.levels[lv].w / pic.w, pic.levels[lv].h / pic.h], rx = Math.floor(x0 * k[0]), ry = Math.floor(y0 * k[1]), rw = Math.max(1, Math.ceil(x1 * k[0]) - rx), rh = Math.max(1, Math.ceil(y1 * k[1]) - ry);
            const t = dev.part(pic, q, c, lv, { x: rx, y: ry, w: rw, h: rh }, { clip: before ? 0 : clip }), sx = z / k[0], sy = z / k[1];
            const near = z >= 1 && Math.abs(sx - Math.round(sx)) < 1e-6;
            let X = W / 2 + (t.x / k[0] - view.x) * z, Y = H / 2 + (t.y / k[1] - view.y) * z;
            if (near) { X = Math.round(X); Y = Math.round(Y); }
            dev.show(t.t, [X, Y, t.w * sx, t.h * sy], [0.157, 0.157, 0.157], near);
            // the margin around the picture is not part of it
            edge.style.cssText = "left:" + (W / 2 + (0 - view.x) * z) / dpr() + "px;top:" + (H / 2 - view.y * z) / dpr() + "px;width:" + f.w * z / dpr() + "px;height:" + f.h * z / dpr() + "px";
            zoomSel.show(z / 1);
            drawOver();
        };
        const edge = el("div.rw-edge");
        box.appendChild(edge);
        const count = function () {
            if (ended || dev.lost) { return; }
            const f = L.frame(pic, p), q = look();
            let lv = 0;
            while (lv < pic.levels.length - 1 && Math.max(f.w, f.h) / (1 << lv) > 640) { lv++; }
            const w = Math.max(1, Math.floor(f.w * pic.levels[lv].w / pic.w)), h = Math.max(1, Math.floor(f.h * pic.levels[lv].h / pic.h)), t = dev.part(pic, q, numbers(q), lv, { x: 0, y: 0, w: w, h: h }, { name: "small", margin: 4 }), d = dev.read(t, w, h), n = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
            for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 0.5) { continue; } for (let k = 0; k < 3; k++) { n[k][Math.max(0, Math.min(255, d[i + k] * 255 + 0.5 | 0))]++; } }
            small = { n: n, all: w * h, d: d };
            drawHisto(); if (graph.redraw) { graph.redraw(); }
        };
        let late = 0;
        const redraw = function (going) { soon(paint); if (going) { if (!late) { late = setTimeout(function () { late = 0; count(); }, 60); } } else { clearTimeout(late); late = 0; soon(count); } };
        // a change is finished: it can be undone
        const done = function () { const s = JSON.stringify(p); if (s !== JSON.stringify(undo[at])) { undo.length = at + 1; undo.push(JSON.parse(s)); at++; if (undo.length > 100) { undo.shift(); at--; } } };
        const change = function (fn, going) { fn(p); redraw(going); if (!going) { done(); } };
        const jump = function (n) { if (n < 0 || n >= undo.length) { return; } at = n; p = copy(undo[n]); lutNow(); panel(); redraw(); };
        const setAll = function (q) { p = q; lutNow(); panel(); redraw(); done(); };

        /* ----- histogram ----- */
        const hc = el("canvas", { width: 512, height: 200 }), tri = function (bit, title, side) { return el("button.rw-clip." + side, { type: "button", title: title, onclick: function () { clip ^= bit; drawHisto(); soon(paint); } }); }, lowB = tri(1, T("Shadow clipping warning (U)"), "left"), highB = tri(2, T("Highlight clipping warning (O)"), "right");
        const histo = el("div.rw-histo", hc, lowB, highB);
        const drawHisto = function () {
            const x = hc.getContext("2d"), W = hc.width, H = hc.height;
            x.globalCompositeOperation = "source-over"; x.fillStyle = "#1c1c1c"; x.fillRect(0, 0, W, H);
            if (!small) { return; }
            let top = 1;
            small.n.forEach(function (n) { const s = Array.from(n.subarray(2, 254)).sort(function (a, b) { return b - a; }); top = Math.max(top, s[3] * 1.05); });
            x.globalCompositeOperation = "lighter";
            ["#d23c3c", "#3cb43c", "#3c50e6"].forEach(function (c, k) { x.fillStyle = c; x.beginPath(); x.moveTo(0, H); for (let i = 0; i < 256; i++) { x.lineTo(i / 255 * W, H - Math.min(1, small.n[k][i] / top) * (H - 6)); } x.lineTo(W, H); x.fill(); });
            const mark = function (b, i, bit) { const c = small.n.map(function (n) { return n[i] > small.all * 0.0004 ? 200 : 40; }); b.style.setProperty("--c", "rgb(" + c.join(",") + ")"); b.classList.toggle("on", !!(clip & bit)); };
            mark(lowB, 0, 1); mark(highB, 255, 2);
        };
        const rgb = ["R", "G", "B"].map(function (n) { return el("span", "\u2013"); }), m = pic.meta || {}, time = m.time ? (m.time >= 0.4 ? Math.round(m.time * 10) / 10 : "1/" + Math.round(1 / m.time)) + " s" : "";
        const facts = el("div.rw-facts", el("div", rgb.map(function (s, i) { return el("div", el("b", "RGB"[i] + ":"), s); })), el("div", el("div", m.f ? "f/" + Math.round(m.f * 10) / 10 : "f/\u2013", el("span", time)), el("div", m.iso ? "ISO " + m.iso : "", el("span", m.focal ? Math.round(m.focal * 10) / 10 + " mm" : "")), el("div.rw-lens", { title: m.lens || "" }, m.lens || "")));

        /* ----- places ----- */
        const where = function (e) { const b = cv.getBoundingClientRect(); return [view.x + ((e.clientX - b.left) * dpr() - cv.width / 2) / view.z, view.y + ((e.clientY - b.top) * dpr() - cv.height / 2) / view.z]; };
        const zoomTo = function (z, e) { const b = cv.getBoundingClientRect(), q = e ? where(e) : [view.x, view.y], ax = e ? (e.clientX - b.left) * dpr() - cv.width / 2 : 0, ay = e ? (e.clientY - b.top) * dpr() - cv.height / 2 : 0; z = Math.max(0.02, Math.min(16, z)); view.fit = false; view.z = z; view.x = q[0] - ax / z; view.y = q[1] - ay / z; soon(paint); };
        const nextZoom = function (up) { const l = ZOOMS.concat(800, 1600).map(function (v) { return v / 100; }); return up ? l.find(function (v) { return v > view.z * 1.01; }) || 16 : l.slice().reverse().find(function (v) { return v < view.z * 0.99; }) || 0.06; };
        const fit = function () { view.fit = true; soon(paint); };
        // colour of the sensor at a place of the picture that is shown
        const sample = function (q) {
            const f = shownFrame(), g = L.geometry(pic, f), a = q[0] - f.w / 2, b = q[1] - f.h / 2, x = Math.round(g.cx + a * g.m[0] + b * g.m[1]), y = Math.round(g.cy + a * g.m[2] + b * g.m[3]), r = Math.max(2, Math.round(3 / view.z)), s = [0, 0, 0], v = pic.levels[0];
            let n = 0, top = 0;
            for (let j = Math.max(0, y - r); j <= Math.min(v.h - 1, y + r); j++) { for (let i = Math.max(0, x - r); i <= Math.min(v.w - 1, x + r); i++) { const e = (j * v.w + i) * 3; for (let k = 0; k < 3; k++) { const u = v.d[e + k] / 65535; top = Math.max(top, u); s[k] += raw ? u : K.lin(u); } n++; } }
            return n ? { c: s.map(function (z) { return z / n; }), top: top } : null;
        };

        /* ----- crop ----- */
        const svg = function (n, a) { const e = document.createElementNS("http://www.w3.org/2000/svg", n); Object.keys(a).forEach(function (k) { e.setAttribute(k, a[k]); }); return e; };
        const toView = function (x, y) { return [((x - view.x) * view.z + cv.width / 2) / dpr(), ((y - view.y) * view.z + cv.height / 2) / dpr()]; };
        const corners = function (f) { const a = f.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(function (q) { const u = q[0] * f.w / 2, v = q[1] * f.h / 2; return [f.cx + u * c - v * s, f.cy + u * s + v * c]; }); };
        let line = null;
        const drawOver = function () {
            clear(over);
            const path = function (l) { return l.map(function (q, i) { return (i ? "L" : "M") + q.map(function (v) { return Math.round(v) + 0.5; }).join(" "); }).join("") + "Z"; };
            if (tool === "crop" && (p.crop || p.angle)) {
                const f = L.frame(pic, p), c = corners(f), v = c.map(function (q) { return toView(q[0], q[1]); }), mix = function (a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; };
                over.appendChild(svg("path", { d: "M0 0H9999V9999H0Z" + path(v), "fill-rule": "evenodd", fill: "rgba(20,20,20,.62)" }));
                [1 / 3, 2 / 3].forEach(function (t) { [[mix(v[0], v[1], t), mix(v[3], v[2], t)], [mix(v[0], v[3], t), mix(v[1], v[2], t)]].forEach(function (l) { over.appendChild(svg("line", { x1: l[0][0], y1: l[0][1], x2: l[1][0], y2: l[1][1], stroke: "rgba(255,255,255,.35)" })); }); });
                over.appendChild(svg("path", { d: path(v), fill: "none", stroke: "#fff" }));
                v.concat([mix(v[0], v[1], 0.5), mix(v[1], v[2], 0.5), mix(v[2], v[3], 0.5), mix(v[3], v[0], 0.5)]).forEach(function (q) { over.appendChild(svg("rect", { x: Math.round(q[0]) - 3.5, y: Math.round(q[1]) - 3.5, width: 7, height: 7, fill: "#fff", stroke: "#222" })); });
            }
            if (line) { over.appendChild(svg("line", { x1: line[0], y1: line[1], x2: line[2], y2: line[3], stroke: "#000", "stroke-width": 3, opacity: 0.4 })); over.appendChild(svg("line", { x1: line[0], y1: line[1], x2: line[2], y2: line[3], stroke: "#fff", "stroke-dasharray": "5 3" })); }
        };
        const setFrame = function (f, going) { f = L.inside(f); p.crop = L.cropOf(f); p.angle = f.angle; if (going) { soon(paint); } else { redraw(); done(); } };
        const HANDLES = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [1, 0], [0, 1], [-1, 0]];
        const over0 = function (e) {
            // what of the crop frame is under the pointer: a handle, "in", "turn", or null
            if (!p.crop && !p.angle) { return null; }
            const f = L.frame(pic, p), q = where(e), a = -f.angle * Math.PI / 180, x = q[0] - f.cx, y = q[1] - f.cy, u = x * Math.cos(a) - y * Math.sin(a), v = x * Math.sin(a) + y * Math.cos(a), r = 8 * dpr() / view.z, h = HANDLES.findIndex(function (z) { return Math.abs(u - z[0] * f.w / 2) < r && Math.abs(v - z[1] * f.h / 2) < r; });
            if (h >= 0) { return h; }
            if (Math.abs(u) < f.w / 2 && Math.abs(v) < f.h / 2) { return "in"; }
            return Math.abs(u) < f.w / 2 + r * 4 && Math.abs(v) < f.h / 2 + r * 4 ? "turn" : null;
        };
        const ratioOf = function (f) { return !ratio ? 0 : f.w >= f.h ? 1 / ratio : ratio; };
        const cropDrag = function (e) {
            const what = over0(e), f0 = L.frame(pic, p), q0 = where(e), a = f0.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
            if (what === null) {
                const st = L.stand(pic, p);
                hold(function (ev) { const q = where(ev).map(function (v, i) { return Math.max(0, Math.min(i ? st.h : st.w, v)); }); let w = q[0] - q0[0], h = q[1] - q0[1]; if (Math.hypot(w, h) * view.z < 4) { return; } const r = ratio ? (Math.abs(w) >= Math.abs(h) ? 1 / ratio : ratio) : ev.shiftKey ? 1 : 0; if (r) { if (Math.abs(w) / r < Math.abs(h)) { h = Math.sign(h || 1) * Math.abs(w) / r; } else { w = Math.sign(w || 1) * Math.abs(h) * r; } } setFrame({ cx: q0[0] + w / 2, cy: q0[1] + h / 2, w: Math.max(4, Math.abs(w)), h: Math.max(4, Math.abs(h)), angle: 0, s: st }, true); }, function () { redraw(); done(); });
                return;
            }
            hold(function (ev) {
                const q = where(ev), dx = q[0] - q0[0], dy = q[1] - q0[1];
                if (what === "in") { const f = Object.assign({}, f0, { cx: f0.cx + dx, cy: f0.cy + dy }), g = L.inside(f); if (f0.angle && g.w < f0.w * 0.999) { return; } setFrame(f, true); return; }
                if (what === "turn") { let n = f0.angle + (Math.atan2(q[1] - f0.cy, q[0] - f0.cx) - Math.atan2(q0[1] - f0.cy, q0[0] - f0.cx)) * 180 / Math.PI; n = (n + 540) % 360 - 180; if (ev.shiftKey) { n = Math.round(n / 15) * 15; } setFrame(Object.assign({}, f0, { angle: Math.max(-45, Math.min(45, Math.round(n * 100) / 100)) }), true); return; }
                const h = HANDLES[what], u = dx * c + dy * s, v = -dx * s + dy * c, r = ratioOf(f0) || (ev.shiftKey ? f0.w / f0.h : 0);
                let w = f0.w + h[0] * u, g = f0.h + h[1] * v;
                if (r) { if (!h[0]) { w = g * r; } else if (!h[1]) { g = w / r; } else if (w / r > g) { g = w / r; } else { w = g * r; } }
                w = Math.max(8, w); g = Math.max(8, g);
                const mx = h[0] * (w - f0.w) / 2, my = h[1] * (g - f0.h) / 2;
                setFrame(Object.assign({}, f0, { cx: f0.cx + mx * c - my * s, cy: f0.cy + mx * s + my * c, w: w, h: g }), true);
            }, function () { redraw(); done(); });
        };
        const noCrop = function () { p.crop = null; p.angle = 0; redraw(); done(); };
        const turn = function (right) { p = L.turned(p, right); view.fit = view.fit || whole(); panel(); redraw(); done(); };
        const pickTool = function (id) { if (o.layer && (id === "crop" || id === "level")) { return; } if (tool === id) { return; } const was = whole(); tool = id; toolB.forEach(function (b, i) { b.classList.toggle("on", TOOLS[i][0] === id); }); box.dataset.tool = id; if (was !== whole()) { view.fit = true; } soon(paint); };

        /* ----- the pointer ----- */
        box.addEventListener("wheel", function (e) { e.preventDefault(); if (e.ctrlKey || e.altKey || !e.shiftKey) { zoomTo(view.z * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e); } }, { passive: false });
        const space = { on: false };
        box.addEventListener("pointerdown", function (e) {
            if (e.button > 1) { return; }
            e.preventDefault(); dlg.box.focus();
            const t = space.on || e.button === 1 ? "hand" : e.ctrlKey && tool !== "crop" ? "zoom" : tool;
            if (t === "zoom") { zoomTo(nextZoom(!e.altKey), e); return; }
            if (t === "hand") { const x = e.clientX, y = e.clientY, vx = view.x, vy = view.y; box.classList.add("grab"); hold(function (ev) { view.fit = false; view.x = vx - (ev.clientX - x) * dpr() / view.z; view.y = vy - (ev.clientY - y) * dpr() / view.z; soon(paint); }, function () { box.classList.remove("grab"); }); return; }
            if (t === "wb") { const s = sample(where(e)); if (!s || s.top > 0.985 || Math.min.apply(null, s.c) < 1e-5) { toast(T("Choose a place that is grey and not too bright.")); return; } const l = K.lightFrom(pic.cam, s.c); change(function (q) { q.wb = "custom"; q.temp = Math.max(2000, Math.min(50000, l.t)); q.tint = l.tint; }); panel(); return; }
            if (t === "crop") { cropDrag(e); return; }
            if (t === "level") {
                const b = cv.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
                hold(function (ev) { line = [x, y, ev.clientX - b.left, ev.clientY - b.top]; drawOver(); }, function () {
                    const l = line;
                    line = null;
                    if (!l || Math.hypot(l[2] - l[0], l[3] - l[1]) < 8) { drawOver(); return; }
                    let a = Math.atan2(l[3] - l[1], l[2] - l[0]) * 180 / Math.PI;
                    while (a > 45) { a -= 90; } while (a < -45) { a += 90; }
                    const f = L.frame(pic, p), n = Math.max(-45, Math.min(45, Math.round((p.angle + a) * 100) / 100)), full0 = L.stand(pic, p), g = p.crop ? f : { cx: full0.w / 2, cy: full0.h / 2, w: full0.w, h: full0.h, s: full0 };
                    pickTool("crop"); setFrame(Object.assign({}, g, { angle: n }));
                });
            }
        });
        box.addEventListener("dblclick", function (e) { if (tool === "crop" && over0(e) !== null) { pickTool("hand"); } });
        box.addEventListener("pointermove", function (e) {
            if (tool === "crop" && !e.buttons) { const h = over0(e); box.style.cursor = h === null ? "crosshair" : h === "in" ? "move" : h === "turn" ? "grab" : ["nwse-resize", "nesw-resize", "nwse-resize", "nesw-resize", "ns-resize", "ew-resize", "ns-resize", "ew-resize"][h]; } else if (tool !== "crop") { box.style.cursor = ""; }
            const q = where(e), f = shownFrame();
            if (q[0] < 0 || q[1] < 0 || q[0] >= f.w || q[1] >= f.h || !small || whole()) { rgb.forEach(function (s) { s.textContent = "\u2013"; }); return; }
            soon(function () { if (ended || dev.lost) { return; } const gl = dev.gl, t = dev.tex.outsmall, d = new Float32Array(4), w = t.w - 8, h = t.h - 8; gl.bindFramebuffer(gl.FRAMEBUFFER, dev.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.t, 0); gl.readPixels(4 + Math.min(w - 1, Math.floor(q[0] / f.w * w)), 4 + Math.min(h - 1, Math.floor(q[1] / f.h * h)), 1, 1, gl.RGBA, gl.FLOAT, d); rgb.forEach(function (s, i) { s.textContent = String(Math.round(Math.max(0, Math.min(1, d[i])) * 255)); }); });
        });
        box.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu([{ label: T("Fit in View"), run: fit }].concat([50, 100, 200, 400].map(function (v) { return { label: v + "%", run: function () { zoomTo(v / 100); } }; }), o.layer ? [] : [null, { label: T("Clear Crop"), off: !p.crop && !p.angle, run: noCrop }], [null, { label: T("Reset"), run: reset }]), e.clientX, e.clientY); });

        /* ----- panels ----- */
        const side = el("div.rw-panel"), head = el("div.rw-head"), graph = { redraw: null };
        const get = function (k) { return k.split(".").reduce(function (a, b) { return a[b]; }, p); }, put = function (k, v) { const l = k.split("."), e = l.pop(), a = l.reduce(function (x, y) { return x[y]; }, p); a[e] = v; };
        let rows = [];
        const row = function (k, label, a, b, more) { more = more || {}; const s = slideRow(Object.assign({ label: T(label), min: a, max: b, value: Math.round(get(k) * 1000) / 1000, width: 48, put: function (v, going) { put(k, v); if (more.then) { more.then(); } redraw(going); if (!going) { done(); } } }, more)); s.addEventListener("dblclick", function (e) { if (e.target instanceof HTMLInputElement) { return; } const d = k.split(".").reduce(function (x, y) { return x[y]; }, start); put(k, d); s.set(d); redraw(); done(); }); rows.push([k, s]); return s; };
        const refresh = function () { rows.forEach(function (r) { r[1].set(Math.round(get(r[0]) * 1000) / 1000); }); if (graph.redraw) { graph.redraw(); } };
        const title = function (t) { return el("div.rw-sub", T(t)); }, seg = function (list, v, set) { return el("div.rw-tabs", list.map(function (q) { return el("button" + (q[0] === v ? ".on" : ""), { type: "button", onclick: function () { set(q[0]); panel(); } }, T(q[1])); })); };
        const autoTone = function () { const g = pic.light.l, k = Math.pow(2, pic.ev); return L.auto(g.map(function (v) { return v * k; }), raw); };
        const reset = function () { const q = copy(start); setAll(q); };
        const setWB = function (id) {
            const w = WB.find(function (q) { return q[0] === id; });
            p.wb = id;
            if (id === "shot") { p.temp = pic.shot.t; p.tint = pic.shot.tint; } else if (id === "auto") {
                // what is grey on average, the bright parts of it counting more
                const s = pic.levels[pic.levels.length - 1], a = [0, 0, 0];
                const n0 = pic.neutral;
                for (let i = 0; i < s.w * s.h; i++) { const c = [0, 1, 2].map(function (k) { const v = s.d[i * 3 + k] / 65535; return raw ? v : K.lin(v); }), b = c.map(function (v, k) { return v / n0[k]; }), hi = Math.max.apply(null, b), lo = Math.min.apply(null, b); if (Math.max.apply(null, c) > 0.95 || hi < 1e-4 || (hi - lo) / hi > 0.45) { continue; } const w1 = Math.pow(1 - (hi - lo) / hi, 6) * Math.sqrt(hi); for (let k = 0; k < 3; k++) { a[k] += c[k] / hi * w1; } }
                if (a[0] > 0 && a[1] > 0 && a[2] > 0) { const l = K.lightFrom(pic.cam, a.map(function (v) { return v / a[1]; })); p.temp = Math.max(2000, Math.min(50000, l.t)); p.tint = l.tint; }
            } else if (w[2]) { p.temp = w[2]; p.tint = w[3]; }
            panel(); redraw(); done();
        };
        const custom = function () { if (p.wb !== "custom") { p.wb = "custom"; wbSel.set("custom"); } }, wbSel = select(WB.filter(function (w) { return raw || !w[2]; }).map(function (w) { return [w[0], T(w[1])]; }), p.wb, setWB, T("White Balance"));
        const link = function (t, run, off) { return el("button.rw-link", { type: "button", disabled: !!off, onclick: run }, T(t)); };
        const PANELS = {
            basic: function () {
                wbSel.set(p.wb);
                return [el("div.rw-line", el("span", T("White Balance:")), wbSel),
                    row("temp", "Temperature", 2000, 50000, { step: 50, curve: 2.6, back: "linear-gradient(90deg,#3f6fd8,#9fb0c8 40%,#e8dcae 70%,#e6b93c)", width: 54, then: custom }), row("tint", "Tint", -150, 150, { back: "linear-gradient(90deg,#3fae49,#b8b8b8,#c44fc0)", width: 54, then: custom }),
                    el("div.rw-links", link("Auto", function () { Object.assign(p, autoTone()); refresh(); redraw(); done(); }), link("Default", function () { ["exposure", "contrast", "highlights", "shadows", "whites", "blacks"].forEach(function (k) { p[k] = 0; }); refresh(); redraw(); done(); })),
                    row("exposure", "Exposure", -5, 5, { step: 0.05, digits: 2 }), row("contrast", "Contrast", -100, 100), el("div.rw-gap"), row("highlights", "Highlights", -100, 100), row("shadows", "Shadows", -100, 100), row("whites", "Whites", -100, 100), row("blacks", "Blacks", -100, 100), el("div.rw-gap"),
                    row("texture", "Texture", -100, 100), row("clarity", "Clarity", -100, 100), row("dehaze", "Dehaze", -100, 100), el("div.rw-gap"), row("vibrance", "Vibrance", -100, 100, { back: "linear-gradient(90deg,#777,#8a7f6a,#b98a3a,#4f9a56,#3f74c4)" }), row("saturation", "Saturation", -100, 100, { back: "linear-gradient(90deg,#777,#a06a5a,#cf4a3a,#3fa04a,#3a5cd8)" })];
            },
            curve: function () {
                const c = el("canvas.rw-curve", { width: 512, height: 512 }), X = c.getContext("2d");
                let pick = -1;
                const pts = function () { return chan === "rgb" ? L.points(p) : p.pts[chan]; }, own = function () { if (chan === "rgb" && p.curve !== "custom") { p.pts.rgb = copy(L.points(p)); p.curve = "custom"; kind.set("custom"); } return p.pts[chan]; };
                graph.redraw = function () {
                    X.fillStyle = "#2b2b2b"; X.fillRect(0, 0, 512, 512);
                    if (small) { const n = chan === "rgb" || curveTab === "para" ? small.n : [small.n["rgb".indexOf(chan)]], s = new Float32Array(256); n.forEach(function (q) { q.forEach(function (v, i) { s[i] += v; }); }); const top = Array.from(s).sort(function (a, b) { return b - a; })[4] || 1; X.fillStyle = "#474747"; X.beginPath(); X.moveTo(0, 512); s.forEach(function (v, i) { X.lineTo(i * 2, 512 - Math.min(1, v / top) * 500); }); X.lineTo(512, 512); X.fill(); }
                    X.strokeStyle = "#565656"; X.lineWidth = 1.5; X.beginPath(); (curveTab === "para" ? [p.pc.a / 100, p.pc.b / 100, p.pc.c / 100] : [0.25, 0.5, 0.75]).forEach(function (t) { X.moveTo(t * 512, 0); X.lineTo(t * 512, 512); }); [0.25, 0.5, 0.75].forEach(function (t) { X.moveTo(0, t * 512); X.lineTo(512, t * 512); }); X.moveTo(0, 512); X.lineTo(512, 0); X.stroke();
                    const f = curveTab === "para" ? function (v) { return L.region(p, v / 255) * 255; } : spline(pts());
                    X.strokeStyle = { rgb: "#eee", r: "#ff6a5e", g: "#5fd068", b: "#6d9bff" }[curveTab === "para" ? "rgb" : chan]; X.lineWidth = 2.5; X.beginPath(); for (let i = 0; i <= 255; i++) { X.lineTo(i / 255 * 512, 512 - Math.max(0, Math.min(255, f(i))) / 255 * 512); } X.stroke();
                    if (curveTab === "point") { pts().forEach(function (q, i) { X.fillStyle = i === pick ? "#fff" : "#2b2b2b"; X.strokeStyle = "#fff"; X.lineWidth = 2; X.beginPath(); X.arc(q[0] / 255 * 512, 512 - q[1] / 255 * 512, 6, 0, 7); X.fill(); X.stroke(); }); }
                };
                const kind = select([["linear", T("Linear")], ["medium", T("Medium Contrast")], ["strong", T("Strong Contrast")], ["custom", T("Custom")]], p.curve, function (v) { p.curve = v; graph.redraw(); redraw(); done(); }, T("Curve:"));
                c.addEventListener("pointerdown", function (e) {
                    if (curveTab !== "point" || e.button) { return; }
                    const spot = function (ev) { const b = c.getBoundingClientRect(); return [(ev.clientX - b.left) / b.width * 255, 255 - (ev.clientY - b.top) / b.height * 255]; }, q = spot(e), l = own();
                    pick = l.findIndex(function (z) { return Math.hypot(z[0] - q[0], z[1] - q[1]) < 11; });
                    if (pick < 0) { if (l.length > 15) { return; } l.push([Math.round(q[0]), Math.round(Math.max(0, Math.min(255, q[1])))]); l.sort(function (a, b) { return a[0] - b[0]; }); pick = l.findIndex(function (z) { return z[0] === Math.round(q[0]); }); } else if (e.ctrlKey && l.length > 2) { l.splice(pick, 1); pick = -1; graph.redraw(); redraw(); done(); return; }
                    const z = l[pick];
                    let gone = false;
                    const move = function (ev) { const n = spot(ev), i = l.indexOf(z), lo = i > 0 ? l[i - 1][0] + 2 : 0, hi = i >= 0 && i < l.length - 1 ? l[i + 1][0] - 2 : 255, far = l.length > (gone ? 1 : 2) && (n[0] < -25 || n[0] > 280 || n[1] < -25 || n[1] > 280); if (far && !gone) { l.splice(i, 1); gone = true; pick = -1; } else if (!far) { if (gone) { l.push(z); l.sort(function (a, b) { return a[0] - b[0]; }); gone = false; pick = l.indexOf(z); } z[0] = Math.round(Math.max(lo, Math.min(hi, n[0]))); z[1] = Math.round(Math.max(0, Math.min(255, n[1]))); } graph.redraw(); redraw(true); };
                    hold(move, function () { redraw(); done(); });
                    graph.redraw(); redraw(true);
                });
                requestAnimationFrame(function () { if (graph.redraw) { graph.redraw(); } });
                const top = seg([["para", "Parametric"], ["point", "Point"]], curveTab, function (v) { curveTab = v; });
                if (curveTab === "para") { const cut = function (k) { return row("pc." + k, { a: "Shadow Split", b: "Midtone Split", c: "Highlight Split" }[k], { a: 10, b: 20, c: 30 }[k], { a: 70, b: 80, c: 90 }[k], { then: function () { p.pc.b = Math.max(p.pc.a + 10, Math.min(p.pc.c - 10, p.pc.b)); graph.redraw(); } }); }, g = function (k, l) { return row("pc." + k, l, -100, 100, { then: function () { graph.redraw(); } }); }; return [top, c, g("hl", "Highlights"), g("li", "Lights"), g("da", "Darks"), g("sh", "Shadows"), el("div.rw-gap"), cut("a"), cut("b"), cut("c")]; }
                return [top, el("div.rw-line", el("span", T("Channel:")), select([["rgb", "RGB"], ["r", T("Red")], ["g", T("Green")], ["b", T("Blue")]], chan, function (v) { chan = v; panel(); }, T("Channel:"))), chan === "rgb" ? el("div.rw-line", el("span", T("Curve:")), kind) : null, c, el("div.rw-links", link("Reset", function () { if (chan === "rgb") { p.curve = start.curve; } p.pts[chan] = [[0, 0], [255, 255]]; panel(); redraw(); done(); }))];
            },
            detail: function () { return [title("Sharpening"), row("sharp", "Amount", 0, 150), row("radius", "Radius", 0.5, 3, { step: 0.1, digits: 1 }), row("detail", "Detail", 0, 100), row("mask", "Masking", 0, 100), title("Noise Reduction"), row("nl", "Luminance", 0, 100), row("nlDetail", "Luminance Detail", 0, 100), row("nc", "Color", 0, 100), row("ncDetail", "Color Detail", 0, 100), view.z < 0.99 ? el("p.rw-note", T("Sharpening is only fully visible at 100% or more."), " ", el("button.rw-link", { type: "button", onclick: function () { zoomTo(1); panel(); } }, "100%")) : null]; },
            hsl: function () {
                const COL = ["#d8433a", "#e08a35", "#dccf3c", "#48a84a", "#3fb4b0", "#3f63d4", "#8a4fd0", "#cf4fae"], ANG = [0, 30, 60, 120, 180, 230, 275, 315], h = function (a) { return "hsl(" + (a + 360) % 360 + ",70%,50%)"; }, group = p.gray ? "mix" : hslTab;
                return [check(T("Convert to Grayscale"), p.gray, function (v) { p.gray = v; panel(); redraw(); done(); }), p.gray ? title("Grayscale Mix") : seg([["hue", "Hue"], ["sat", "Saturation"], ["lum", "Luminance"]], hslTab, function (v) { hslTab = v; }),
                    el("div.rw-links", link("Default", function () { p[group] = [0, 0, 0, 0, 0, 0, 0, 0]; refresh(); redraw(); done(); }))].concat(L.BANDS.map(function (n, i) { return row(group + "." + i, n, -100, 100, { back: group === "hue" ? "linear-gradient(90deg," + h(ANG[i] - 30) + "," + h(ANG[i]) + "," + h(ANG[i] + 30) + ")" : group === "sat" ? "linear-gradient(90deg,#808080," + COL[i] + ")" : "linear-gradient(90deg,#181818," + COL[i] + ",#f0f0f0)" }); }));
            },
            split: function () { const r = "linear-gradient(90deg,#e03c3c,#dcd03c,#3cc84a,#3cc8c8,#3c50e0,#cc3ccc,#e03c3c)"; return [title("Highlights"), row("split.hh", "Hue", 0, 360, { back: r }), row("split.hs", "Saturation", 0, 100), el("div.rw-gap"), row("split.bal", "Balance", -100, 100), title("Shadows"), row("split.sh", "Hue", 0, 360, { back: r }), row("split.ss", "Saturation", 0, 100)]; },
            lens: function () { return [title("Transform"), row("lens.dist", "Distortion", -100, 100), row("lens.scale", "Scale", 50, 150), o.layer ? null : row("angle", "Rotate", -45, 45, { step: 0.1, digits: 1, then: function () { const s = L.stand(pic, p), f = p.crop ? L.frame(pic, p) : { cx: s.w / 2, cy: s.h / 2, w: s.w, h: s.h, s: s }; f.angle = p.angle; const q = L.inside(p.angle ? Object.assign({}, f, { w: s.w * (f.w / f.h > s.w / s.h ? 1 : f.w / f.h * s.h / s.w), h: s.h * (f.w / f.h > s.w / s.h ? s.w / s.h / (f.w / f.h) : 1) }) : f); p.crop = L.cropOf(q); if (!p.angle && p.crop.w > 0.999 && p.crop.h > 0.999) { p.crop = null; } } }), title("Chromatic Aberration"), row("lens.rc", "Red / Cyan", -100, 100, { back: "linear-gradient(90deg,#d84040,#aaa,#40c8c8)" }), row("lens.by", "Blue / Yellow", -100, 100, { back: "linear-gradient(90deg,#4060d8,#aaa,#d8d040)" }), title("Lens Vignetting"), row("lens.vig", "Amount", -100, 100), row("lens.mid", "Midpoint", 0, 100)]; },
            fx: function () { return [title("Grain"), row("fx.grain", "Amount", 0, 100), row("fx.size", "Size", 0, 100), row("fx.rough", "Roughness", 0, 100), title("Post Crop Vignetting"), row("fx.vig", "Amount", -100, 100), row("fx.mid", "Midpoint", 0, 100), row("fx.round", "Roundness", -100, 100), row("fx.soft", "Feather", 0, 100)]; },
            lut: function () {
                const list = el("div.rw-list", { tabindex: "-1" }, [["", T("None")]].concat((luts || []).map(function (l) { return [l.name, l.name]; })).map(function (l) { return el("div" + (l[0] === p.lut.name ? ".on" : ""), { title: l[1], onclick: function () { p.lut.name = l[0]; lutNow(); panel(); redraw(); done(); } }, l[1]); }));
                return [list, el("div.rw-btns", el("button.btn.small", { type: "button", onclick: addLut }, T("Load LUT...")), el("button.btn.small", { type: "button", disabled: !p.lut.name, onclick: function () { luts = luts.filter(function (l) { return l.name !== p.lut.name; }); keepTables(); p.lut.name = ""; lutNow(); panel(); redraw(); done(); } }, T("Delete"))), row("lut.amount", "Amount", 0, 100), check(T("Log input"), p.lut.log, function (v) { p.lut.log = v; redraw(); done(); }, T("For tables that expect the flat picture of a video camera"))];
            },
            presets: function () {
                const set = function (q) { const n = copy(start), at0 = ["wb", "temp", "tint"].concat(L.PLACE); at0.forEach(function (k) { n[k] = p[k]; }); setAll(L.tidy(Object.assign(n, copy(q)), raw)); };
                return [el("div.rw-list.tall", PRESETS.map(function (q) { return el("div", { onclick: function () { set(q[1]); } }, T(q[0])); }).concat(mem.presets.map(function (q) { return el("div.own", { onclick: function () { set(q.p); } }, el("span", q.name), iconBtn("trash", T("Delete Preset"), function (e) { e.stopPropagation(); mem.presets = mem.presets.filter(function (z) { return z !== q; }); store("raw", mem); panel(); })); }))), el("div.rw-btns", el("button.btn.small", { type: "button", onclick: newPreset }, T("New Preset...")))];
            }
        };
        const panel = function () {
            const s = side.scrollTop;
            rows = []; graph.redraw = null;
            clear(head); head.append(T(TABS.find(function (t) { return t[0] === tab; })[2]), iconBtn("menu", T("Settings Menu"), function (e) { const b = e.currentTarget.getBoundingClientRect(); showMenu(settingsMenu(), b.right - 200, b.bottom); }));
            clear(side); PANELS[tab]().forEach(function (n) { if (n) { side.appendChild(n); } });
            side.scrollTop = s;
            tabB.forEach(function (b, i) { b.classList.toggle("on", TABS[i][0] === tab); });
        };
        const tabB = TABS.map(function (t, i) { return iconBtn(t[1], T(t[2]) + " (Ctrl+Alt+" + (i + 1) + ")", function () { tab = t[0]; side.scrollTop = 0; panel(); }); });
        const newPreset = function () { form(T("New Preset"), [{ key: "n", label: T("Name:"), type: "text", value: "" }], function (v) { if (!v.n.trim()) { return false; } const q = brief(p, raw); L.PLACE.concat("temp", "tint", "wb").forEach(function (k) { delete q[k]; }); mem.presets = mem.presets.filter(function (z) { return z.name !== v.n.trim(); }).concat({ name: v.n.trim(), p: q }); store("raw", mem); tab = "presets"; panel(); return true; }); };
        const settingsMenu = function () {
            return [{ label: T("Image Settings"), off: !saved, run: function () { setAll(copy(first)); } }, { label: T("Default Settings"), run: reset }, { label: T("Previous Conversion"), off: !mem.last, run: function () { const n = copy(start); setAll(L.tidy(Object.assign(n, mem.last, { wb: p.wb, temp: p.temp, tint: p.tint, turn: p.turn, flip: p.flip, crop: p.crop, angle: p.angle }), raw)); } }, null,
                { label: T("New Preset..."), run: newPreset }, { label: T("Load Settings..."), run: async function () { const f = await F.pickFile([".json"], "raw"); if (!f) { return; } try { const q = JSON.parse(new TextDecoder().decode(f.bytes)); setAll(L.tidy(Object.assign(copy(start), q.raw || q, { turn: p.turn, flip: p.flip, crop: p.crop, angle: p.angle }), raw)); } catch (e) { message(T("Load Settings"), T("This file holds no settings.")); } } }, { label: T("Save Settings..."), run: function () { F.saveBytes(new TextEncoder().encode(JSON.stringify({ app: "Photo Studio", raw: brief(p, raw) }, null, 1)), baseOf(o.name) + "-raw.json", ".json"); } }];
        };
        const lutNow = function () { const l = (luts || []).find(function (q) { return q.name === p.lut.name; }); if (dev.has !== (l || null)) { dev.setLut(l || null); dev.has = l || null; } };
        const addLut = async function () { for (const f of await F.pickFiles([".cube", ".3dl", ".look"], true, "lut")) { try { const l = readLut(f.bytes, f.name); let n = baseOf(f.name), k = 2; while (luts.some(function (q) { return q.name === n; })) { n = baseOf(f.name) + " " + k++; } luts.push({ name: n, size: l.size, data: l.data }); p.lut.name = n; } catch (e) { message(T("Load LUT"), T("\u201C%1\u201D could not be read.", f.name)); } } keepTables(); lutNow(); panel(); redraw(); done(); };

        /* ----- the full picture ----- */
        const make = async function (deep) {
            const f = L.frame(pic, p), c = numbers(p), max = deep ? 65535 : 255, w = f.w, h = f.h, d = samples(max, w * h * 4), N = Math.min(1024, dev.max - 100);
            let quit = false, n = 0;
            const total = Math.ceil(w / N) * Math.ceil(h / N), tell = function (k) { busy(T("Developing %1...", o.name), k, function () { quit = true; }); };
            tell(0); await breathe();
            try {
                for (let y = 0; y < h; y += N) {
                    for (let x = 0; x < w; x += N) {
                        const tw = Math.min(N, w - x), th = Math.min(N, h - y), t = dev.part(pic, p, c, 0, { x: x, y: y, w: tw, h: th }, { name: "tile", margin: 34, fine: true }), q = dev.read(t, tw, th);
                        if (dev.lost) { throw new Error(T("The graphics card stopped. Please try again.")); }
                        const add = deep ? 0.5 : 0, round = !deep;
                        for (let j = 0; j < th; j++) { let e = ((y + j) * w + x) * 4, s = j * tw * 4; for (let i = 0; i < tw; i++, e += 4, s += 4) { d[e] = q[s] * max + add; d[e + 1] = q[s + 1] * max + add; d[e + 2] = q[s + 2] * max + add; d[e + 3] = round ? q[s + 3] * max : max; } }
                        tell(++n / total); await breathe();
                        if (quit) { return null; }
                    }
                }
                for (let i = 3; i < d.length; i += 4) { d[i] = max; }
                return { w: w, h: h, max: max, d: d, dpi: out.dpi, gray: false };
            } finally { ["tile"].forEach(function (k) { Object.keys(dev.tex).forEach(function (q) { if (q.endsWith(k)) { dev.gl.deleteTexture(dev.tex[q].t); delete dev.tex[q]; } }); delete dev.keys[k]; }); busy(); }
        };
        const sized = async function (q) { const k = out.size && Math.max(q.w, q.h) > out.size ? out.size / Math.max(q.w, q.h) : 1; if (k === 1) { return q; } const { resizeRect } = await import("../core/transform.js"), w = Math.max(1, Math.round(q.w * k)), h = Math.max(1, Math.round(q.h * k)); return Object.assign({}, q, { w: w, h: h, d: resizeRect(q.d, q.w, q.h, w, h, 4, q.max, "sharper") }); };
        const remember = function () { if (o.layer) { return; } const q = brief(p, raw); if (p.wb === "shot") { delete q.temp; delete q.tint; } mem.last = Object.assign({}, q, { crop: null, angle: 0, turn: 0, flip: false }); mem.done[key] = Object.assign({ at: Date.now() }, q); const l = Object.keys(mem.done); if (l.length > 400) { l.sort(function (a, b) { return mem.done[a].at - mem.done[b].at; }).slice(0, l.length - 400).forEach(function (k) { delete mem.done[k]; }); } store("raw", mem); };
        const finish = async function () { let q; try { q = await make(o.layer ? pic.deep : out.deep); if (q && !o.layer) { q = await sized(q); } } catch (e) { console.error(e); message(T("Develop"), e.message || String(e)); return false; } if (!q) { return false; } remember(); end(q); return true; };
        const saveImage = function () {
            const kinds = ["jpeg", "png", "tiff", "webp", "avif", "jxl"].filter(function (k) { return F.FORMATS[k] && (!(k in has) || has[k]); }), lossy = /jpeg|webp|avif|jxl/;
            form(T("Save Image"), [{ key: "kind", label: T("Format:"), type: "pick", options: kinds.map(function (k) { return [k, T(F.FORMATS[k].name)]; }), value: kinds.includes(out.kind) ? out.kind : "jpeg" }, { key: "q", label: T("Quality:"), value: out.q || 90, min: 1, max: 100 }, { key: "deep", type: "check", label: T("16 Bits/Channel"), value: out.deep }], function (v) {
                out.kind = v.kind; out.q = v.q;
                (async function () { try { const q0 = await make(v.deep && /png|tiff/.test(v.kind)); if (!q0) { return; } const q = await sized(q0); busy(T("Saving...")); await breathe(); const b = await writeImage(q, v.kind, { q: v.q, dpi: out.dpi, alpha: false }); busy(); remember(); await F.saveBytes(b, baseOf(o.name) + F.FORMATS[v.kind].ext, F.FORMATS[v.kind].ext); } catch (e) { busy(); if (!e.quiet) { console.error(e); message(T("Save Image"), T(e.message || String(e))); } } })();
                return true;
            }, { ok: T("Save"), sync: function (v, b) { b.q.row.style.display = lossy.test(v.kind) ? "" : "none"; b.deep.row.style.display = /png|tiff/.test(v.kind) ? "" : "none"; } });
        };
        const flowText = function () { const f = L.frame(pic, p), k = out.size && Math.max(f.w, f.h) > out.size ? out.size / Math.max(f.w, f.h) : 1, w = Math.round(f.w * k), h = Math.round(f.h * k); return "sRGB; " + (out.deep ? 16 : 8) + " bit; " + w + " x " + h + " (" + (w * h / 1e6).toFixed(1) + "MP); " + out.dpi + " ppi"; };
        const flow = el("button.rw-flow", { type: "button", title: T("Workflow Options"), onclick: function () { form(T("Workflow Options"), [{ key: "deep", label: T("Depth:"), type: "pick", options: [[false, T("8 Bits/Channel")], [true, T("16 Bits/Channel")]], value: out.deep }, { key: "size", label: T("Size:"), type: "pick", options: [[0, T("Original")], [1024, "1024 px"], [1600, "1600 px"], [2048, "2048 px"], [3000, "3000 px"], [4096, "4096 px"], [6000, "6000 px"]], value: out.size }, { key: "dpi", label: T("Resolution:"), value: out.dpi, min: 1, max: 9999, unit: "ppi" }], function (v) { Object.assign(out, v); store("raw", mem); tellFlow(); return true; }); } }), tellFlow = function () { flow.textContent = flowText(); };
        const end = function (q) { ended = true; watch.disconnect(); document.removeEventListener("keyup", up, true); document.removeEventListener("keydown", altKey, true); dev.dispose(); answer(q); };

        /* ----- the window ----- */
        const toolB = TOOLS.map(function (t) { return iconBtn(t[1], T(t[2]) + " (" + t[3] + ")", function () { pickTool(t[0]); }); }), pre = check(T("Preview"), true, function (v) { before = !v; redraw(); }, T("Show the picture with these settings") + " (P)");
        toolB[3].addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu(RATIOS.map(function (r) { return { label: T(r[1]), on: r[0] === ratio, run: function () { ratio = r[0]; pickTool("crop"); if (ratio && p.crop) { const f = L.frame(pic, p), q = ratioOf(f); setFrame(Object.assign({}, f, f.w / q <= f.h ? { h: f.w / q } : { w: f.h * q })); } } }; }).concat([null, { label: T("Clear Crop"), off: !p.crop && !p.angle, run: noCrop }]), e.clientX, e.clientY); });
        toolB[3].title += " \u2013 " + T("right click for proportions");
        const undoB = iconBtn("undo", T("Undo") + " (Ctrl+Z)", function () { jump(at - 1); }), redoB = iconBtn("redo", T("Redo") + " (Ctrl+Shift+Z)", function () { jump(at + 1); });
        const bar = el("div.rw-tools", o.layer ? toolB.slice(0, 3) : toolB, o.layer ? null : [el("i.opt-sep"), iconBtn("rotleft", T("Rotate Left") + " (L)", function () { turn(false); }), iconBtn("rotright", T("Rotate Right") + " (R)", function () { turn(true); }), iconBtn("fliph", T("Flip Horizontal"), function () { change(function (q) { const c = q.crop; q.flip = !q.flip; if (q.turn & 1) { q.turn = q.turn + 2 & 3; } if (c) { q.crop = Object.assign({}, c, { x: 1 - c.x - c.w }); } q.angle = -q.angle; }); })], el("i.opt-sep"), undoB, redoB, el("span.grow"), pre);
        const zoomSel = select(ZOOMS.map(function (z) { return [z, z + "%"]; }).concat([null, ["fit", T("Fit in View")]]), "fit", function (v) { if (v === "fit") { fit(); } else { zoomTo(v / 100); } }, T("Zoom"));
        zoomSel.show = function (z) { const v = Math.round(z * 1000) / 10; let q = Array.from(zoomSel.options).find(function (e) { return e.dataset && e.dataset.now; }); if (!q) { q = el("option"); q.dataset.now = "1"; q.hidden = true; zoomSel.appendChild(q); } q.textContent = v + "%"; zoomSel.selectedIndex = zoomSel.options.length - 1; tellFlow(); };
        const foot = el("div.rw-zoom", iconBtn("minus", T("Zoom Out"), function () { zoomTo(nextZoom(false)); }), iconBtn("plus", T("Zoom In"), function () { zoomTo(nextZoom(true)); }), zoomSel, el("span.rw-name", o.name), pic.note === "preview" ? el("span.rw-warn", { title: T("The raw data of this camera cannot be read yet, so the picture the camera stored in the file is used.") }, icon("warn"), T("Camera preview")) : null);
        const cancelB = el("button.btn", { type: "button", onclick: function (e) { if (e.altKey) { reset(); } else { dlg.cancel(); } } }, T("Cancel"));
        const dlg = dialog({
            title: (o.layer ? T("Develop as Raw") : T("Raw")) + (m.model ? " \u2013 " + ((m.model.toLowerCase().startsWith((m.make || "").toLowerCase().split(" ")[0]) || !m.make ? "" : m.make + " ") + m.model) : ""), cls: "raw", calm: true,
            body: el("div.rw", el("div.rw-left", bar, box, foot), el("div.rw-side", histo, facts, el("div.rw-tabbar", tabB), head, side)),
            key: function (e) {
                const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey, text = typing(e);
                if (ctrl && k === "z") { e.preventDefault(); jump(e.shiftKey ? at + 1 : at - 1); return true; }
                if (ctrl && k === "y") { e.preventDefault(); jump(at + 1); return true; }
                if (ctrl && e.altKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); tab = TABS[+e.key - 1][0]; panel(); return true; }
                if (ctrl && (k === "+" || k === "=")) { e.preventDefault(); zoomTo(nextZoom(true)); return true; }
                if (ctrl && k === "-") { e.preventDefault(); zoomTo(nextZoom(false)); return true; }
                if (ctrl && k === "0") { e.preventDefault(); if (e.altKey) { zoomTo(1); } else { fit(); } return true; }
                if (ctrl && k === "u") { e.preventDefault(); Object.assign(p, autoTone()); refresh(); redraw(); done(); return true; }
                if (ctrl && k === "s") { e.preventDefault(); saveImage(); return true; }
                if (ctrl && k === "o") { e.preventDefault(); return true; }
                if (tool === "crop" && k === "enter" && !text) { e.preventDefault(); pickTool("hand"); return true; }
                if (tool === "crop" && k === "escape") { e.preventDefault(); if (p.crop || p.angle) { noCrop(); } pickTool("hand"); return true; }
                if (tool === "crop" && k === "delete" && !text) { noCrop(); return true; }
                if (text || ctrl || e.altKey) { return false; }
                if (k === " ") { e.preventDefault(); space.on = true; box.classList.add("space"); return true; }
                const t = TOOLS.find(function (q) { return q[3].toLowerCase() === k; });
                if (t) { pickTool(t[0]); return true; }
                if (k === "p") { const i = pre.querySelector("input"); i.checked = !i.checked; before = !i.checked; redraw(); return true; }
                if (k === "u") { lowB.click(); return true; }
                if (k === "o") { highB.click(); return true; }
                if (!o.layer && (k === "l" || k === "r")) { turn(k === "r"); return true; }
                return false;
            },
            cancel: function () { end(null); },
            buttons: (o.layer ? [] : [{ label: T("Save Image..."), run: function () { saveImage(); return false; } }, { node: flow }]).concat([{ label: o.layer ? T("OK") : T("Open Image"), main: true, run: finish }, { node: cancelB }], o.layer ? [] : [{ label: T("Done"), run: function () { remember(); end(null); } }])
        });
        const up = function (e) { if (e.key === " ") { space.on = false; box.classList.remove("space"); } if (e.key === "Alt") { cancelB.textContent = T("Cancel"); } }, altKey = function (e) { if (e.key === "Alt" && dlg.box.contains(document.activeElement)) { cancelB.textContent = T("Reset"); } };
        document.addEventListener("keyup", up, true); document.addEventListener("keydown", altKey, true);
        dev.onrestore = function () { dev.setGuide(L.guide(lg.l.map(function (v) { return Math.log2(v); }), lg.w, lg.h), lg.w, lg.h); dev.has = undefined; lutNow(); redraw(); };
        const watch = new ResizeObserver(function () { const w = Math.round(box.clientWidth * dpr()), h = Math.round(box.clientHeight * dpr()); if (!w || !h || (w === cv.width && h === cv.height)) { return; } cv.width = w; cv.height = h; cv.style.width = box.clientWidth + "px"; cv.style.height = box.clientHeight + "px"; paint(); });
        watch.observe(box);
        box.dataset.tool = tool; toolB[1].classList.add("on");
        lutNow(); panel(); redraw();
        app.rawWindow = { get p() { return p; }, set: setAll, pic: pic, make: make, dev: dev, view: view, tool: pickTool, tab: function (t) { tab = t; panel(); }, finish: finish };
    });
}

/* ---------- from outside ---------- */

// a raw file as { w, h, max, d, dpi }, or null when the user cancelled
app.develop = async function (bytes, name, path) {
    let pic;
    try {
        await Promise.all([memory(), tables()]);
        pic = await loadRaw(bytes, name, function (t, k, stop) { busy(T(t), k, stop); });
    } catch (e) { busy(); if (e.quiet) { return null; } throw e; }
    busy();
    const r = await show({ pic: pic, name: name, path: path, saved: mem.done[path || name] || null });
    app.rawWindow = null;
    return r;
};
// the same window for the pixels of a layer
app.developLayer = async function () {
    const st = now(), t = O.target(st, { again: app.developLayer }), r = O.region(st, t, true);
    if (r.w * r.h > 1.5e8) { O.stop("This layer is too big for this window."); }
    await Promise.all([memory(), tables()]);
    const d = O.readRGBA(t, r), pic = fromRGBA(d, r.w, r.h, t.max), q = await show({ pic: pic, name: (t.layer && t.layer.name) || app.tab.file.name, layer: true });
    app.rawWindow = null;
    if (!q || now() !== st) { return; }
    for (let i = 3; i < d.length; i += 4) { q.d[i] = d[i]; }
    app.tab.fade = { st: st, label: "Develop as Raw" };
    commit("Develop as Raw", t.set(O.mixIn(st, t, r, q.d)));
};
