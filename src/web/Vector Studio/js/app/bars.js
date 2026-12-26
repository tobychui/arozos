/*
    Vector Studio - the bars around the canvas: document tabs, toolbar with
    colour wells, control bar and status bar
*/

import { app, on, emit, doc, sel, selLeaves, setTab, commit, T, selBox, pref } from "./state.js";
import { el, clear, showMenu, showPop, numField, select, iconBtn, fmt, unit } from "./ui.js";
import { icon } from "./icons.js";
import { GROUPS, TOOLS, setTool, toolName } from "./tools/kit.js";
import { look, setStroke, setOpacity, setWhich, swapPaints, defaultPaints, texts, typeLook, setType, setAlign } from "./paint.js";
import { showPaint, editPaint, paintPop, putSwatch, useGradient } from "./pick.js";
import { CMD, run, ALIGN } from "./commands.js";
import { closeTab, inAroz, setupDialog, SIZES } from "./files.js";
import { zoomTo, fitBoard, ZOOMS } from "./stage.js";
import { transformSel } from "./tools/xform.js";
import { picks } from "./tools/select.js";
import { fontNames } from "./env.js";
import { touch, UNITS } from "../core/model.js";
import { boxOk, translate, scaleAt, hasIn, hasOut } from "../core/geom.js";

/* ---------- refreshing at most once per frame ---------- */

const due = new Set();
let asked = false;
export function soon(fn) { due.add(fn); if (!asked) { asked = true; requestAnimationFrame(function () { asked = false; const l = Array.from(due); due.clear(); l.forEach(function (f) { f(); }); }); } }

/* ---------- document tabs ---------- */

export function initTabs(host) {
    const show = function () {
        clear(host);
        app.tabs.forEach(function (t) {
            const z = Math.round(t.view.z * 1000) / 10;
            const e = el("div.tab" + (t === app.tab ? ".on" : ""), { title: t.file.path || t.file.name }, el("button.tab-x", { type: "button", title: T("Close"), onclick: function (ev) { ev.stopPropagation(); closeTab(t); } }, icon("close", 10)), el("span", t.file.name + (t.hist.dirty ? "*" : "") + " @ " + z + "%" + (t.outline ? " (" + T("Outline") + ")" : "")));
            e.addEventListener("pointerdown", function (ev) { if (ev.button === 0 && !(ev.target.closest && ev.target.closest("button"))) { app.go(t); } });
            e.addEventListener("auxclick", function (ev) { if (ev.button === 1) { closeTab(t); } });
            host.appendChild(e);
        });
        host.style.display = app.tabs.length ? "" : "none";
        const t = app.tab, name = t ? (t.hist.dirty ? "*" : "") + t.file.name + " - Vector Studio" : "Vector Studio";
        document.title = name;
        if (inAroz()) { ao_module_setWindowTitle(name); }
        const on2 = host.querySelector(".on");
        if (on2) { on2.scrollIntoView({ block: "nearest", inline: "nearest" }); }
    };
    on("tab file view change", function () { soon(show); });
    show();
}
app.go = function (t) { if (t !== app.tab) { if (app.typing) { setTool("select"); } setTab(t); if (t.view.fresh) { fitBoard(t.board); } } };

/* ---------- toolbar ---------- */

export function initToolbar(host) {
    const shown = {}, buttons = [], grid = el("div.tools");
    const flyout = function (g, b) {
        showMenu(GROUPS[g].map(function (id) { const t = TOOLS[id]; return { label: T(t.name), icon: t.icon, key: t.key, on: app.tool === t, run: function () { setTool(id); } }; }), 0, 0, b);
        const m = document.querySelector(".menu.top"), r = b.getBoundingClientRect();
        if (m) { m.style.left = r.right + "px"; m.style.top = Math.min(r.top, innerHeight - m.offsetHeight - 4) + "px"; }
    };
    GROUPS.forEach(function (g, i) {
        if (!g) { grid.appendChild(el("div.tool-sep")); return; }
        shown[i] = g[0];
        const b = el("button.tool" + (g.length > 1 ? ".more" : ""), { type: "button" });
        let timer = 0;
        b.addEventListener("pointerdown", function (e) { e.preventDefault(); if (e.button === 0 && g.length > 1) { timer = setTimeout(function () { timer = 0; flyout(i, b); }, 350); } });
        b.addEventListener("pointerleave", function () { clearTimeout(timer); });
        b.addEventListener("click", function () { if (g.length > 1 && !timer) { return; } clearTimeout(timer); setTool(shown[i]); });
        b.addEventListener("dblclick", function () { const t = TOOLS[shown[i]]; if (t.setup && app.tab) { t.setup(); } });
        b.addEventListener("contextmenu", function (e) { e.preventDefault(); if (g.length > 1) { flyout(i, b); } });
        buttons.push([i, b]);
        grid.appendChild(b);
    });
    const show = function () {
        GROUPS.forEach(function (g, i) { if (g && app.tool && g.includes(app.tool.id)) { shown[i] = app.tool.id; } });
        buttons.forEach(function (b) { const t = TOOLS[shown[b[0]]]; if (b[1]._t !== t) { b[1]._t = t; clear(b[1]).appendChild(icon(t.icon)); } b[1].title = toolName(t); b[1].classList.toggle("on", app.tool === t); });
    };
    // wells
    const stroke = el("button.well.stroke", { type: "button", onclick: function () { setWhich("stroke"); }, ondblclick: function () { editPaint("stroke"); } }), fill = el("button.well.fill", { type: "button", onclick: function () { setWhich("fill"); }, ondblclick: function () { editPaint("fill"); } });
    const wells = el("div.wells", stroke, fill, iconBtn("swap", "", swapPaints, "swap"), el("button.ib.reset", { type: "button", onclick: defaultPaints }, el("i.a"), el("i.b")));
    const kinds = el("div.kinds", iconBtn("solidp", "", function () { putSwatch(app.lastPaint.solid); }), iconBtn("gradp", "", function () { useGradient(); }), iconBtn("nonep", "", function () { putSwatch(null); }));
    const screen = el("div.kinds", iconBtn("screen", "", function () { run("screen"); }, "wide"));
    const paint = function () {
        const l = look();
        showPaint(fill, l.fill, l.mixed.fill);
        showPaint(stroke, l.stroke, l.mixed.stroke);
        wells.classList.toggle("front-stroke", app.which === "stroke");
        const p = l[app.which];
        [p && p.t === "solid", p && p.t !== "solid", !p].forEach(function (v, i) { kinds.children[i].classList.toggle("on", !!v && !l.mixed[app.which]); });
    };
    const words = function () { fill.title = T("Fill (double click to change)"); stroke.title = T("Stroke (double click to change)"); wells.children[2].title = T("Swap Fill and Stroke") + " (Shift+X)"; wells.children[3].title = T("Default Fill and Stroke") + " (D)"; [T("Color") + " (,)", T("Gradient") + " (.)", T("None") + " (/)"].forEach(function (t, i) { kinds.children[i].title = t; }); screen.firstChild.title = T("Full screen view") + " (F)"; show(); };
    host.appendChild(grid);
    host.appendChild(wells);
    host.appendChild(kinds);
    host.appendChild(screen);
    on("tool", show);
    on("sel paint change tab", function () { soon(paint); });
    on("words", words);
    words();
    paint();
}

/* ---------- control bar ---------- */

const KIND = { path: "Path", group: "Group", text: "Type", image: "Image", raw: "Artwork", layer: "Layer" };
export function kindOfSel() {
    const s = sel();
    if (app.tool && app.tool.id === "artboard") { return T("Artboard"); }
    if (!s.length) { return app.typing ? T("Characters") : T("No Selection"); }
    if (picks().length && app.tool && /^(direct|lasso|pen|penadd|pendel|penconv)$/.test(app.tool.id)) { return T("Anchor Point"); }
    if (app.typing) { return T("Characters"); }
    if (s.length === 1) { return s[0].clip ? T("Clip Group") : s[0].type === "path" && s[0].subs.length > 1 ? T("Compound Path") : T(KIND[s[0].type]); }
    return s.every(function (n) { return n.type === s[0].type; }) ? T(KIND[s[0].type]) : T("Mixed Objects");
}

// a small picture of a width profile, dash or arrow for the drop downs
export const PROFILE_NAMES = [["uniform", "Uniform"], ["lens", "Lens"], ["taperEnd", "Taper to End"], ["taperStart", "Taper to Start"], ["leaf", "Leaf"], ["hourglass", "Hourglass"], ["wave", "Wave"]];
export const NIBS = [["", "Basic", null], ["round", "Pen 45\u00b0", { angle: 45, round: 20 }], ["flat", "Flat 0\u00b0", { angle: 0, round: 8 }], ["steep", "Quill 60\u00b0", { angle: 60, round: 5 }], ["brush", "Brush 30\u00b0", { angle: 30, round: 40 }]];
export function nibKey(n) { if (!n) { return ""; } const f = NIBS.find(function (q) { return q[2] && q[2].angle === n.angle && q[2].round === n.round; }); return f ? f[0] : "own"; }
export function nibOptions(n) { return NIBS.map(function (q) { return [q[0], T(q[1])]; }).concat(nibKey(n) === "own" ? [["own", T("Custom")]] : []); }
export function profOptions(p) { return PROFILE_NAMES.map(function (q) { return [q[0], T(q[1])]; }).concat(Array.isArray(p) ? [["own", T("Custom")]] : []); }

export const WEIGHTS = [["thin", 100], ["Extra Light", 200], ["Light", 300], ["Regular", 400], ["Medium", 500], ["Semibold", 600], ["Bold", 700], ["Extra Bold", 800], ["Black", 900]].map(function (w) { return [w[1], w[0] === "thin" ? "Thin" : w[0]]; });
export function fontField(width) {
    const box = el("input.field.font", { type: "text", spellcheck: "false", style: "width:" + (width || 130) + "px" });
    const arrow = el("button.drop", { type: "button" }, icon("down", 10));
    let cur = "";
    const pick = function () {
        const f = fontNames(), l = el("div.fontlist"), q = el("input.field", { type: "text", placeholder: T("Search") });
        const fill = function () { clear(l); const w = q.value.toLowerCase(); [[T("ArozOS fonts"), f.library], [T("Fonts on this device"), f.device]].forEach(function (g) { const m = g[1].filter(function (n) { return n.toLowerCase().includes(w); }); if (!m.length) { return; } l.appendChild(el("div.head", g[0])); m.forEach(function (n) { l.appendChild(el("div.font" + (n === cur ? ".on" : ""), { style: "font-family:'" + n.replace(/['\\]/g, "") + "'", onclick: function () { setType({ font: n }); } }, n)); }); }); };
        q.addEventListener("input", fill);
        fill();
        showPop(box, el("div.fontpop", q, l));
        q.focus();
        const o = l.querySelector(".on");
        if (o) { o.scrollIntoView({ block: "center" }); }
    };
    arrow.addEventListener("click", pick);
    box.addEventListener("change", function () { const v = box.value.trim().replace(/["\\;{}<>]/g, ""); if (v && v !== cur) { setType({ font: v }); } else { box.value = cur; } });
    box.addEventListener("keydown", function (e) { if (e.key === "Enter") { box.blur(); } });
    const w = el("span.combo", box, arrow);
    w.set = function (v) { cur = v; if (document.activeElement !== box) { box.value = v; } };
    return w;
}

// a number with a list of common values
export function comboNum(o, values, name) {
    const f = numField(o), b = el("button.drop", { type: "button", onclick: function () { showMenu(values.map(function (v) { return { label: name ? name(v) : fmt(v) + " pt", run: function () { f.set(v); o.put(v); } }; }), 0, 0, w); } }, icon("down", 10)), w = el("span.combo", f, b);
    w.set = f.set;
    w.get = f.get;
    return w;
}

/*
    Fields for the place and size of the selection; used here and by the
    Transform panel. app.ref is the reference point, 0..1 in both directions.
*/
app.ref = [0.5, 0.5];
export function boxFields() {
    const move = function (axis) { return function (v) { const b = selBox(app.prefs.previewBounds), a = doc().artboards[app.tab.board]; if (!boxOk(b)) { return; } const px = b.x0 + (b.x1 - b.x0) * app.ref[0] - a.x, py = b.y0 + (b.y1 - b.y0) * app.ref[1] - a.y; transformSel(axis === "x" ? translate(v - px, 0) : translate(0, v - py), T("Move")); }; };
    const size = function (axis) { return function (v) { const b = selBox(app.prefs.previewBounds); if (!boxOk(b)) { return; } const w = b.x1 - b.x0, h = b.y1 - b.y0; let kx = axis === "w" && w > 1e-6 ? v / w : 1, ky = axis === "h" && h > 1e-6 ? v / h : 1; if (app.prefs.keepRatio) { if (axis === "w") { ky = kx; } else { kx = ky; } } if (kx > 0 && ky > 0) { transformSel(scaleAt(kx, ky, b.x0 + w * app.ref[0], b.y0 + h * app.ref[1]), T("Scale")); } }; };
    const f = { x: numField({ len: true, put: move("x"), width: 66, digits: 2, title: T("Horizontal position") }), y: numField({ len: true, put: move("y"), width: 66, digits: 2, title: T("Vertical position") }), w: numField({ len: true, min: 0.001, put: size("w"), width: 66, digits: 2, title: T("Width") }), h: numField({ len: true, min: 0.001, put: size("h"), width: 66, digits: 2, title: T("Height") }) };
    f.show = function () { const b = app.tab ? selBox(app.prefs.previewBounds) : null, ok = boxOk(b), a = ok && doc().artboards[app.tab.board]; f.x.set(ok ? b.x0 + (b.x1 - b.x0) * app.ref[0] - a.x : null); f.y.set(ok ? b.y0 + (b.y1 - b.y0) * app.ref[1] - a.y : null); f.w.set(ok ? b.x1 - b.x0 : null); f.h.set(ok ? b.y1 - b.y0 : null); ["x", "y", "w", "h"].forEach(function (k) { f[k].disabled = !ok; }); };
    return f;
}
export function refGrid() {
    const g = el("span.refgrid");
    for (let y = 0; y < 3; y++) { for (let x = 0; x < 3; x++) { g.appendChild(el("i", { onclick: function () { app.ref = [x / 2, y / 2]; emit("ref"); } })); } }
    g.show = function () { Array.from(g.children).forEach(function (c, i) { c.classList.toggle("on", app.ref[0] === (i % 3) / 2 && app.ref[1] === Math.floor(i / 3) / 2); }); };
    g.show();
    return g;
}

// anchors: corner or smooth
export function convert(smooth) {
    const by = new Set();
    picks().forEach(function (k) {
        const p = k.p, s = k.s.pts, n = s.length;
        if (!smooth) { p.ix = p.ox = p.x; p.iy = p.oy = p.y; p.s = 0; } else if (!hasIn(p) || !hasOut(p) || !p.s) {
            const a = s[(k.i - 1 + n) % n], b = s[(k.i + 1) % n], first = !k.s.closed && k.i === 0, last = !k.s.closed && k.i === n - 1;
            const A = first ? p : a, B = last ? p : b, d = Math.hypot(B.x - A.x, B.y - A.y) || 1, ux = (B.x - A.x) / d, uy = (B.y - A.y) / d;
            if (!first) { const l = Math.hypot(a.x - p.x, a.y - p.y) / 3; p.ix = p.x - ux * l; p.iy = p.y - uy * l; }
            if (!last) { const l = Math.hypot(b.x - p.x, b.y - p.y) / 3; p.ox = p.x + ux * l; p.oy = p.y + uy * l; }
            p.s = 1;
        }
        by.add(k.n);
    });
    by.forEach(touch);
    commit(T("Convert Anchor Point"));
}

export function initControl(host) {
    const bar = el("div.cbar"), more = el("button.cmore", { type: "button", title: T("More"), onclick: function () { const p = el("div.cpop"); hidden.forEach(function (e) { e.style.display = ""; p.appendChild(e); }); showPop(more, p, function () { hidden.forEach(function (e) { bar.insertBefore(e, more); }); fit(); }); } }, "\u00BB");
    let hidden = [], kind = "", parts = null;
    host.appendChild(bar);
    const label = function (t) { return el("span.clabel", t); };
    const block = function () { return el.apply(null, ["div.cblock"].concat(Array.from(arguments))); };

    // what is common to everything that is painted
    const paints = function () {
        const f = el("button.cwell", { type: "button", title: T("Fill"), onclick: function () { paintPop(this, "fill"); } }), s = el("button.cwell.line", { type: "button", title: T("Stroke"), onclick: function () { paintPop(this, "stroke"); } });
        const w = comboNum({ value: 1, min: 0, max: 1000, unit: "pt", width: 52, title: T("Stroke Weight"), put: function (v) { setStroke({ sw: v }); } }, [0.25, 0.5, 0.75, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 40, 60, 100]);
        const prof = select(profOptions(null), "uniform", function (v) { if (v !== "own") { setStroke({ prof: v === "uniform" ? null : v, nib: null }); } }, T("Variable Width Profile")), nib = select(nibOptions(null), "", function (v) { const q = NIBS.find(function (n) { return n[0] === v; }); if (q) { setStroke({ nib: q[2], prof: null }); } }, T("Brush Definition"));
        const op = comboNum({ value: 100, min: 0, max: 100, unit: "%", digits: 0, width: 54, title: T("Opacity"), put: function (v) { setOpacity(v / 100); } }, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100], function (v) { return v + "%"; });
        const style = el("button.cwell.style", { type: "button", title: T("Graphic Styles"), onclick: function () { showPop(this, app.stylePop()); } });
        return {
            list: [block(f, s), block(label(T("Stroke") + ":"), w), block(prof), block(nib), block(label(T("Opacity") + ":"), op), block(label(T("Style") + ":"), style)],
            show: function () {
                const l = look();
                showPaint(f, l.fill, l.mixed.fill); showPaint(s, l.stroke, l.mixed.stroke); showPaint(style, l.fill, l.mixed.fill);
                style.style.boxShadow = l.stroke && l.stroke.t === "solid" ? "inset 0 0 0 2px " + l.stroke.c : "";
                w.set(l.mixed.sw ? null : l.sw);
                prof.fill(profOptions(l.prof)); prof.set(Array.isArray(l.prof) ? "own" : l.prof || "uniform");
                nib.fill(nibOptions(l.nib)); nib.set(nibKey(l.nib));
                op.set(l.mixed.opacity ? null : l.opacity === undefined ? 100 : l.opacity * 100);
            }
        };
    };
    const align = function () { return [block(ALIGN.map(function (a) { return iconBtn(a[0], T(CMD["al_" + a[0]].label), function () { run("al_" + a[0]); }); }))]; };
    const place = function () { const f = boxFields(), g = refGrid(); return { list: [block(g, label("X:"), f.x, label("Y:"), f.y, label(T("W:")), f.w, iconBtn("link", T("Keep the proportions"), function () { pref("keepRatio", !app.prefs.keepRatio); }, "ratio"), label(T("H:")), f.h)], show: function () { f.show(); g.show(); bar.querySelectorAll(".ratio").forEach(function (b) { b.classList.toggle("on", !!app.prefs.keepRatio); }); } }; };
    const type = function () {
        const f = fontField(130), w = select(WEIGHTS.map(function (q) { return [q[0], T(q[1])]; }), 400, function (v) { setType({ weight: v }); }, T("Font Style")), it = el("button.ib.text", { type: "button", title: T("Italic"), onclick: function () { setType({ italic: typeLook().italic ? 0 : 1 }); } }, el("i", "I"));
        const s = comboNum({ value: 24, min: 0.1, max: 2000, unit: "pt", width: 54, title: T("Font Size"), put: function (v) { setType({ size: v }); } }, [6, 8, 9, 10, 11, 12, 14, 18, 21, 24, 30, 36, 48, 60, 72, 96, 144]);
        const al = [["tl", "left", "Align Left"], ["tc", "center", "Align Center"], ["tr", "right", "Align Right"]].map(function (a) { const b = iconBtn(a[0], T(a[2]), function () { setAlign(a[1]); }); b._a = a[1]; return b; });
        return { list: [block(label(T("Character") + ":"), f, w, it), block(s), block(al)], show: function () { const l = typeLook(); f.set(l.mixed.font ? "" : l.font); w.set(l.mixed.weight ? null : l.weight); it.classList.toggle("on", !!l.italic && !l.mixed.italic); s.set(l.mixed.size ? null : l.size); al.forEach(function (b) { b.classList.toggle("on", b._a === l.align); }); } };
    };
    const button = function (text, fn) { return el("button.cbtn", { type: "button", onclick: fn }, text); };
    const joinUp = function () { const l = Array.from(arguments); return { list: l.reduce(function (a, p) { return a.concat(p.list || p); }, []), show: function () { l.forEach(function (p) { if (p.show) { p.show(); } }); } }; };

    const SETS = {
        none: function () { return joinUp(paints(), [block(button(T("Document Setup"), setupDialog), button(T("Preferences"), function () { run("prefs"); }))]); },
        path: function () { return joinUp(paints(), align(), place()); },
        text: function () { return joinUp(paints(), type(), align(), place()); },
        image: function () { const i = el("span.clabel"); return joinUp({ list: [block(i), block(button(T("Image Trace"), function () { run("trace"); }), button(T("Mask"), function () { app.maskImage(); }))], show: function () { const n = selLeaves()[0]; if (n && n.type === "image") { i.textContent = Math.round(n.w) + " \u00d7 " + Math.round(n.h) + " px   " + T("%1 ppi", Math.round(72 / Math.max(1e-6, Math.hypot(n.m[0], n.m[1])))); } } }, [paints().list[4]], align(), place()); },
        anchor: function () { return joinUp([block(label(T("Convert") + ":"), iconBtn("convc", T("Convert to corner"), function () { convert(false); }), iconBtn("convs", T("Convert to smooth"), function () { convert(true); })), block(label(T("Anchors") + ":"), iconBtn("pendel", T("Remove Anchor Points"), function () { run("delPoints"); }), iconBtn("join", T("Join"), function () { run("join"); }), iconBtn("cut", T("Cut path at the chosen anchor points"), function () { app.cutHere(); }))], paints(), align(), place()); },
        artboard: function () {
            const A = function () { return doc().artboards[app.tab.board]; }, name = el("input.field", { type: "text", style: "width:120px", onchange: function () { A().name = this.value.trim() || A().name; commit(T("Edit Artboard")); } });
            const preset = select([["", T("Custom")]].concat(SIZES.map(function (s) { return [s[0], T(s[0])]; })), "", function (k) { const s = SIZES.find(function (q) { return q[0] === k; }); if (s) { const a = A(), wide = a.w > a.h; let w = s[1] * UNITS[s[3]], h = s[2] * UNITS[s[3]]; if (wide && w < h) { const t = w; w = h; h = t; } a.w = w; a.h = h; commit(T("Edit Artboard")); } });
            const field = function (k) { return numField({ len: true, width: 78, min: k === "w" || k === "h" ? 1 : undefined, put: function (v) { A()[k] = v; commit(T("Edit Artboard")); } }); }, x = field("x"), y = field("y"), w = field("w"), h = field("h");
            return { list: [block(label(T("Preset") + ":"), preset), block(el("button.shape", { type: "button", title: T("Portrait"), onclick: function () { turn(true); } }, el("i.tall")), el("button.shape", { type: "button", title: T("Landscape"), onclick: function () { turn(false); } }, el("i.broad"))), block(iconBtn("plus", T("New Artboard"), function () { run("newBoard"); }), iconBtn("trash", T("Delete Artboard"), function () { run("delBoard"); })), block(label(T("Name") + ":"), name), block(label("X:"), x, label("Y:"), y, label(T("W:")), w, label(T("H:")), h), block(button(T("Done"), function () { setTool("select"); }))], show: function () { const a = A(); if (!a) { return; } if (document.activeElement !== name) { name.value = a.name; } x.set(a.x); y.set(a.y); w.set(a.w); h.set(a.h); const s = SIZES.find(function (q) { const p = q[1] * UNITS[q[3]], r = q[2] * UNITS[q[3]]; return (Math.abs(p - a.w) < 0.01 && Math.abs(r - a.h) < 0.01) || (Math.abs(p - a.h) < 0.01 && Math.abs(r - a.w) < 0.01); }); preset.set(s ? s[0] : ""); } };
            function turn(tall) { const a = A(); if ((a.h > a.w) !== tall && a.h !== a.w) { const t = a.w; a.w = a.h; a.h = t; commit(T("Edit Artboard")); } }
        }
    };
    const which = function () {
        if (!app.tab) { return "empty"; }
        if (app.tool && app.tool.id === "artboard") { return "artboard"; }
        if (app.typing || texts().length || (app.tool && /type$/.test(app.tool.id) && !sel().length)) { return "text"; }
        const s = sel();
        if (!s.length) { return "none"; }
        if (picks().length && app.tool && /^(direct|lasso|pen|penadd|pendel|penconv)$/.test(app.tool.id)) { return "anchor"; }
        const l = selLeaves();
        return l.length === 1 && l[0].type === "image" ? "image" : "path";
    };
    const title = el("span.ckind");
    const show = function () {
        const k = which();
        if (k !== kind) {
            kind = k;
            hidden = [];
            clear(bar);
            parts = SETS[k] ? SETS[k]() : null;
            if (parts) { bar.appendChild(title); parts.list.forEach(function (p) { bar.appendChild(p); }); bar.appendChild(more); }
            fit();
        }
        if (!parts) { return; }
        title.textContent = kindOfSel();
        parts.show();
    };
    // blocks that do not fit wait behind the arrows at the end
    const fit = function () {
        if (!parts || more.parentNode !== bar || document.querySelector(".cpop")) { return; }
        const l = parts.list, room = bar.clientWidth - 24;
        l.forEach(function (b) { b.style.display = ""; });
        more.style.display = "none";
        let x = title.offsetWidth + 8;
        hidden = [];
        l.forEach(function (b) { x += b.offsetWidth; if (x > room || hidden.length) { hidden.push(b); } });
        if (hidden.length === 1 && x <= bar.clientWidth - 2) { hidden = []; }
        hidden.forEach(function (b) { b.style.display = "none"; });
        more.style.display = hidden.length ? "" : "none";
    };
    new ResizeObserver(fit).observe(bar);
    on("sel change paint tool tab type prefs board ref", function () { soon(show); });
    on("words", function () { kind = ""; soon(show); });
    on("pop", fit);
    show();
}

/* ---------- status bar ---------- */

export function initStatus(host) {
    const zoom = comboNum({ value: 100, min: 3.13, max: 64000, unit: "%", width: 58, title: T("Zoom"), put: function (v) { zoomTo(v / 100); } }, ZOOMS.slice().reverse().map(function (z) { return z * 100; }), function (v) { return fmt(v, 2) + "%"; });
    const step = function (n) { return function () { const l = doc().artboards.length, i = n === "first" ? 0 : n === "last" ? l - 1 : app.tab.board + n; if (i >= 0 && i < l) { fitBoard(i); emit("board"); } }; };
    const nav = el("span.boards"), num = select([[0, "1"]], 0, function (i) { fitBoard(i); emit("board"); }), text = el("span.stext"), save = el("button.ssave", { type: "button", onclick: function () { app.savePop(save); } }), place = el("span.spos");
    [iconBtn("first", T("First Artboard"), step("first")), iconBtn("left", T("Previous Artboard"), step(-1)), num, iconBtn("right", T("Next Artboard"), step(1)), iconBtn("last", T("Last Artboard"), step("last"))].forEach(function (b) { nav.appendChild(b); });
    let note = "", timer = 0;
    app.status = function (t) { note = t; clearTimeout(timer); timer = setTimeout(function () { note = ""; show(); }, 5000); show(); };
    const show = function () {
        const t = app.tab;
        host.classList.toggle("off", !t);
        if (!t) { text.textContent = note; return; }
        zoom.set(t.view.z * 100);
        const l = t.doc.artboards;
        if (num._n !== l.length) { num._n = l.length; num.fill(l.map(function (a, i) { return [i, String(i + 1)]; })); }
        num.set(t.board);
        text.textContent = note || T(app.tool.name).replace(/ Tool$/, "");
        text.classList.toggle("note", !!note);
        const s = app.saving, c = s.now;
        clear(save);
        if (c) { save.appendChild(el("span.sbar", el("i", { style: "width:" + Math.round(c.part * 100) + "%" }))); save.appendChild(document.createTextNode(T("Saving..."))); } else { save.appendChild(document.createTextNode(s.error ? T("Not saved") : t.hist.dirty ? T("Unsaved changes") : t.file.path ? T("Saved") : "")); }
        save.classList.toggle("bad", !!s.error);
    };
    [zoom, nav, text, el("span.grow"), place, save].forEach(function (e) { host.appendChild(e); });
    on("view tab tool change board file save sel", function () { soon(show); });
    on("pointer", function (ev) { const t = app.tab; if (!t || ev.x === undefined) { place.textContent = ""; return; } const a = t.doc.artboards[t.board]; place.textContent = "X: " + fmt((ev.x - a.x) / UNITS[unit()], 2) + "  Y: " + fmt((ev.y - a.y) / UNITS[unit()], 2) + " " + unit(); });
    on("fit", function () { fitBoard(); });
    show();
}
