/*
    Photo Studio - Color and Swatches
*/

import { app, T, setColor, keepPrefs, emit } from "../state.js";
import { el, clear, slider, numField, pickColor, showMenu, form, toast } from "../ui.js";
import { panel } from "../dock.js";
import { toHsb, fromHsb, toLab, fromLab, toCmyk, plainCmyk, toHex, css } from "../../core/color.js";
import { readSwatches, writeSwatches } from "../../io/presets.js";
import { pickFile, saveBytes } from "../files.js";

/* ---------- Color ---------- */

const KINDS = {
    rgb: { name: "RGB Sliders", rows: [["R", 255], ["G", 255], ["B", 255]], to: function (c) { return c; }, from: function (v) { return v; } },
    gray: { name: "Grayscale Slider", rows: [["K", 100, "%"]], to: function (c) { return [100 - (0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]) / 2.55]; }, from: function (v) { const g = (100 - v[0]) * 2.55; return [g, g, g]; } },
    hsb: { name: "HSB Sliders", rows: [["H", 360, "\u00B0"], ["S", 100, "%"], ["B", 100, "%"]], to: toHsb, from: function (v) { return fromHsb(v[0], v[1], v[2]); } },
    cmyk: { name: "CMYK Sliders", rows: [["C", 100, "%"], ["M", 100, "%"], ["Y", 100, "%"], ["K", 100, "%"]], to: toCmyk, from: function (v) { return plainCmyk(v[0], v[1], v[2], v[3]); } },
    lab: { name: "Lab Sliders", rows: [["L", 100], ["a", 127, "", -128], ["b", 127, "", -128]], to: toLab, from: function (v) { return fromLab(v[0], v[1], v[2]); } },
    web: { name: "Web Color Sliders", rows: [["R", 255, "", 0, 51], ["G", 255, "", 0, 51], ["B", 255, "", 0, 51]], to: function (c) { return c.map(function (v) { return Math.round(v / 51) * 51; }); }, from: function (v) { return v; } }
};
let which = "fg";
panel({
    id: "color", name: "Color", icon: "color", key: "F6", on: "color prefs",
    menu: function () { return Object.keys(KINDS).map(function (k) { return { label: T(KINDS[k].name), on: (app.prefs.colorKind || "rgb") === k, run: function () { app.prefs.colorKind = k; keepPrefs(); emit("prefs"); } }; }).concat([{ sep: 1 }, { label: T("Copy Color as HTML"), run: function () { copyText("color=\"" + toHex(app[which]) + "\""); } }, { label: T("Copy Color's Hex Code"), run: function () { copyText(toHex(app[which]).slice(1)); } }, { sep: 1 }, { label: T("RGB Spectrum"), on: app.prefs.ramp !== "gray", run: function () { app.prefs.ramp = "rgb"; keepPrefs(); emit("prefs"); } }, { label: T("Grayscale Ramp"), on: app.prefs.ramp === "gray", run: function () { app.prefs.ramp = "gray"; keepPrefs(); emit("prefs"); } }]); },
    build: function (body) {
        const wells = el("div.cwells"), bg = el("button.bg", { type: "button", title: T("Background color") }), fg = el("button.fg", { type: "button", title: T("Foreground color") }), rows = el("div.crows"), ramp = el("canvas.cramp", { width: 240, height: 14 });
        wells.append(bg, fg);
        [["fg", fg], ["bg", bg]].forEach(function (q) { q[1].addEventListener("click", function () { if (which === q[0]) { pickColor(T(q[0] === "fg" ? "Color Picker (Foreground Color)" : "Color Picker (Background Color)"), app[q[0]], function (c) { setColor(q[0], c); }); } else { which = q[0]; fresh(); } }); });
        body.append(el("div.pad.cpanel", wells, rows), el("div.cramp-box", ramp));
        let kind = "", vals = [], parts = [], own = false, rampKind = "";
        const put = function () { own = true; setColor(which, KINDS[kind].from(vals).map(function (v) { return Math.max(0, Math.min(255, v)); })); own = false; tint(); };
        const tint = function () { const k = KINDS[kind]; parts.forEach(function (p, i) { const r = k.rows[i], lo = r[3] || 0, st = []; const n = kind === "hsb" && !i ? 12 : 4; for (let j = 0; j <= n; j++) { const v = vals.slice(); v[i] = lo + (r[1] - lo) * j / n; st.push(css(k.from(v))); } p.s.tint("linear-gradient(90deg," + st.join(",") + ")"); }); wellsNow(); };
        const wellsNow = function () { fg.style.background = css(app.fg); bg.style.background = css(app.bg); fg.classList.toggle("on", which === "fg"); bg.classList.toggle("on", which === "bg"); };
        const fresh = function () {
            const want = KINDS[app.prefs.colorKind] ? app.prefs.colorKind : "rgb";
            if (want !== kind) {
                kind = want; parts = []; clear(rows);
                KINDS[kind].rows.forEach(function (r, i) { const n = numField({ value: 0, min: r[3] || 0, max: r[1], step: r[4] || 1, title: r[0], width: 40, put: function (v) { vals[i] = v; s.set(v); put(); } }), s = slider({ min: r[3] || 0, max: r[1], value: 0, step: r[4] || 1, back: "#888", put: function (v) { vals[i] = v; n.set(v); put(); } }); parts.push({ n: n, s: s }); rows.appendChild(el("div.crow1", el("span", r[0]), s, n, el("small", r[2] || ""))); });
                own = false;
            }
            if (!own) { vals = KINDS[kind].to(app[which]).slice(); parts.forEach(function (p, i) { p.n.set(Math.round(vals[i])); p.s.set(vals[i]); }); }
            tint();
            const rk = app.prefs.ramp === "gray" ? "gray" : "rgb";
            if (rk !== rampKind) { rampKind = rk; const g = ramp.getContext("2d"), im = g.createImageData(240, 14); for (let y = 0, p = 0; y < 14; y++) { for (let x = 0; x < 240; x++, p += 4) { let c; if (x > 231) { c = y < 7 ? [255, 255, 255] : [0, 0, 0]; } else if (rk === "gray") { const v = 255 - x / 231 * 255; c = [v, v, v]; } else { const t = y / 13; c = fromHsb(x / 231 * 360, t < 0.5 ? t * 200 : 100, t < 0.5 ? 100 : 200 - t * 200); } im.data.set([c[0], c[1], c[2], 255], p); } } g.putImageData(im, 0, 0); }
        };
        const take = function (e) { const r = ramp.getBoundingClientRect(), x = Math.max(0, Math.min(239, Math.floor((e.clientX - r.left) / r.width * 240))), y = Math.max(0, Math.min(13, Math.floor((e.clientY - r.top) / r.height * 14))), d = ramp.getContext("2d").getImageData(x, y, 1, 1).data, w = e.altKey ? (which === "fg" ? "bg" : "fg") : which; setColor(w, [d[0], d[1], d[2]]); };
        ramp.addEventListener("pointerdown", function (e) { if (e.button) { return; } take(e); ramp.setPointerCapture(e.pointerId); });
        ramp.addEventListener("pointermove", function (e) { if (e.buttons & 1) { take(e); } });
        return fresh;
    }
});
export function copyText(s) { const done = function () { toast(T("Copied: %1", s)); }; if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(s).then(done).catch(old); } else { old(); } function old() { const t = el("textarea", { style: "position:fixed;opacity:0" }); t.value = s; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); done(); } }

/* ---------- Swatches ---------- */

// clear tones first, then tints and shades of the circle, greys and browns
export function factorySwatches() {
    const l = [["Red", [255, 0, 0]], ["Yellow", [255, 255, 0]], ["Green", [0, 255, 0]], ["Cyan", [0, 255, 255]], ["Blue", [0, 0, 255]], ["Magenta", [255, 0, 255]], ["White", [255, 255, 255]]].map(function (q) { return { n: q[0], c: q[1] }; });
    for (let i = 1; i <= 8; i++) { const v = Math.round(255 - i * 25.5); l.push({ n: i * 10 + "% Gray", c: [v, v, v] }); }
    l.push({ n: "Black", c: [0, 0, 0] });
    const H = [0, 15, 30, 45, 60, 90, 120, 150, 180, 200, 220, 245, 270, 300, 320, 340], N = ["Red", "Red Orange", "Orange", "Yellow Orange", "Yellow", "Pea Green", "Green", "Green Cyan", "Cyan", "Cyan Blue", "Blue", "Blue Violet", "Violet", "Violet Magenta", "Magenta", "Magenta Red"];
    [["Pastel ", 28, 97], ["Light ", 52, 95], ["Pure ", 92, 92], ["Dark ", 95, 62], ["Darker ", 95, 40]].forEach(function (t) { H.forEach(function (h, i) { l.push({ n: t[0] + N[i], c: fromHsb(h, t[1], t[2]).map(Math.round) }); }); });
    [[199, 178, 153], [153, 134, 117], [115, 99, 87], [83, 71, 65], [198, 156, 109], [166, 124, 82], [140, 98, 57], [117, 76, 36], [96, 57, 19]].forEach(function (c, i) { l.push({ n: i < 4 ? "Cool Brown " + (i + 1) : "Warm Brown " + (i - 3), c: c }); });
    return l;
}
app.swatches = function () { const p = app.prefs; if (!Array.isArray(p.swatches) || !p.swatches.every(function (s) { return s && Array.isArray(s.c) && s.c.length === 3; })) { p.swatches = factorySwatches(); } return p.swatches; };
const keep = function () { keepPrefs(); emit("presets", { kind: "swatches" }); };
panel({
    id: "swatches", name: "Swatches", icon: "swatches", on: "presets", grow: true,
    menu: function () {
        return [{ label: T("New Swatch..."), run: function () { addSwatch(app.fg); } }, { sep: 1 }, { label: T("Small Thumbnail"), on: !app.prefs.swList, run: function () { app.prefs.swList = false; keep(); } }, { label: T("Small List"), on: !!app.prefs.swList, run: function () { app.prefs.swList = true; keep(); } }, { sep: 1 }, { label: T("Preset Manager..."), run: function () { import("../dialogs/presets.js").then(function (m) { m.manager("swatches"); }).catch(app.fail); } }, { sep: 1 }, { label: T("Reset Swatches"), run: function () { app.prefs.swatches = factorySwatches(); keep(); } }, { label: T("Load Swatches..."), run: function () { load(false); } }, { label: T("Replace Swatches..."), run: function () { load(true); } }, { label: T("Save Swatches..."), run: function () { saveBytes(writeSwatches(app.swatches()), "Swatches.aco", "aco").catch(app.fail); } }];
    },
    build: function (body) {
        const box = el("div.sw");
        body.appendChild(box);
        box.addEventListener("click", function (e) {
            const i = Array.from(box.children).indexOf(e.target.closest(".sw > *")), l = app.swatches();
            if (i < 0) { addSwatch(app.fg); return; }
            if (e.altKey) { l.splice(i, 1); keep(); return; }
            setColor(e.ctrlKey || e.metaKey ? "bg" : "fg", l[i].c.slice());
        });
        box.addEventListener("dblclick", function (e) { const i = Array.from(box.children).indexOf(e.target.closest(".sw > *")); if (i >= 0 && !e.altKey) { nameSwatch(i); } });
        box.addEventListener("contextmenu", function (e) { e.preventDefault(); const i = Array.from(box.children).indexOf(e.target.closest(".sw > *")); showMenu(i < 0 ? [{ label: T("New Swatch..."), run: function () { addSwatch(app.fg); } }] : [{ label: T("New Swatch..."), run: function () { addSwatch(app.fg); } }, { label: T("Rename Swatch..."), run: function () { nameSwatch(i); } }, { label: T("Delete Swatch"), run: function () { app.swatches().splice(i, 1); keep(); } }], e.clientX, e.clientY); });
        return function () { clear(box); box.classList.toggle("list", !!app.prefs.swList); app.swatches().forEach(function (s) { box.appendChild(app.prefs.swList ? el("button", { type: "button" }, el("i", { style: "background:" + css(s.c) }), el("span", T(s.n))) : el("button", { type: "button", title: T(s.n), style: "background:" + css(s.c) })); }); };
    }
});
function addSwatch(c) { const n = T("Swatch %1", app.swatches().length + 1), go = function (name) { app.swatches().push({ n: name || n, c: c.map(Math.round) }); keep(); }; form(T("Color Swatch Name"), [{ key: "n", label: T("Name:"), type: "text", value: n }], function (v) { go(v.n); }); }
function nameSwatch(i) { const s = app.swatches()[i]; form(T("Color Swatch Name"), [{ key: "n", label: T("Name:"), type: "text", value: T(s.n) }, { key: "c", label: T("Color:"), type: "color", value: s.c }], function (v) { app.swatches()[i] = { n: v.n || s.n, c: v.c.map(Math.round) }; keep(); }); }
async function load(replace) { const f = await pickFile([".aco", ".ase", ".act", ".gpl"]); if (!f) { return; } try { const l = readSwatches(f.bytes, f.name); if (!l.length) { throw new Error("empty"); } app.prefs.swatches = replace ? l : app.swatches().concat(l); app.prefs.swatches = app.prefs.swatches.slice(0, 3000); keep(); } catch (e) { toast(T("The file could not be read as swatches."), true); } }
