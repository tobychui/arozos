/*
    Vector Studio - panels: Appearance, Align, Transform, Pathfinder,
    Character, Paragraph
*/

import { app, sel, commit, T, pref, selBox } from "../state.js";
import { el, clear, numField, select, iconBtn, showMenu } from "../ui.js";
import { panel, showPanel } from "../dock.js";
import { row, cap, BLEND_NAMES } from "./color.js";
import { look, painted, typeLook, setType, setAlign, texts } from "../paint.js";
import { showPaint, paintPop } from "../pick.js";
import { CMD, run, effectDialog, PATHFINDER, ALIGN, SPREAD, GAPS } from "../commands.js";
import { boxFields, refGrid, fontField, comboNum, WEIGHTS, kindOfSel } from "../bars.js";
import { transformSel } from "../tools/xform.js";
import { icon } from "../icons.js";
import { boxOk, rotateAt, shearAt, reflectAt } from "../../core/geom.js";
import { EFFECTS } from "../../core/fx.js";
import { touch } from "../../core/model.js";

/* ---------- Appearance ---------- */

const effectMenu = function (at) { showMenu(["shape", "look"].reduce(function (l, k) { return l.concat(l.length ? [{ sep: 1 }] : [], Object.keys(EFFECTS).filter(function (t) { return EFFECTS[t].kind === k; }).map(function (t) { const c = CMD["fx_" + t]; return { label: T(c.label), off: c.off, run: function () { run("fx_" + t); } }; })); }, []), 0, 0, at); };
panel({
    id: "look", name: "Appearance", icon: "plook", on: "sel change paint tab",
    menu: function () { return [{ label: T("Expand Appearance"), off: CMD.expandLook.off, run: function () { run("expandLook"); } }, { label: T("Remove All Effects"), off: CMD.fxClear.off, run: function () { run("fxClear"); } }]; },
    build: function (body) {
        const list = el("div.looklist");
        body.appendChild(list);
        body.appendChild(el("div.pfoot", iconBtn("fxb", T("Add an effect"), function (e) { effectMenu(e.currentTarget); }), el("span.grow"), iconBtn("trash", T("Remove All Effects"), function () { run("fxClear"); })));
        return function () {
            clear(list);
            const l = look(), s = sel(), line = function (eye, name, more, act) { const r = el("div.lookrow", eye || el("span.ib"), el("span.grow", { onclick: act }, name), more); list.appendChild(r); return r; };
            list.appendChild(el("div.lookhead", kindOfSel()));
            const chip = function (which) { const b = el("button.sw", { type: "button", onclick: function () { paintPop(b, which); } }); showPaint(b, l[which], l.mixed[which]); return b; };
            if (painted().length || !s.length) {
                line(null, T("Stroke") + ":", el("span.lookmore", chip("stroke"), l.stroke ? (l.mixed.sw ? "" : Math.round(l.sw * 100) / 100 + " pt") : ""), function () { showPanel("stroke"); });
                line(null, T("Fill") + ":", el("span.lookmore", chip("fill")), function () { showPanel("color"); });
            }
            const one = s.length === 1 ? s[0] : null;
            ((one && one.fx) || []).forEach(function (f, i) {
                const eye = iconBtn("eye", T("Show or hide"), function () { one.fx = one.fx.slice(); one.fx[i] = Object.assign({}, f, { on: f.on ? 0 : 1 }); touch(one); commit(T("Effect")); }, f.on ? "" : "dim");
                const r = line(eye, T(EFFECTS[f.type].name), el("span.lookmore", iconBtn("up", T("Move Up"), function () { swap(one, i, i - 1); }), iconBtn("trash", T("Delete"), function () { one.fx = one.fx.filter(function (g, k) { return k !== i; }); if (!one.fx.length) { delete one.fx; } touch(one); commit(T("Delete Effect")); })), function () { effectDialog(f.type, i); });
                r.classList.add("fx");
            });
            if (s.length > 1 && s.some(function (n) { return n.fx; })) { list.appendChild(el("p.note", T("Select one object to edit its effects."))); }
            if (s.length) { line(null, T("Opacity") + ":", el("span.lookmore", l.mixed.opacity ? "" : Math.round(l.opacity * 100) + "% " + T(BLEND_NAMES[l.blend] || "")), function () { showPanel("opacity"); }); }
        };
    }
});
function swap(n, a, b) { if (b < 0) { return; } const l = n.fx.slice(), t = l[a]; l[a] = l[b]; l[b] = t; n.fx = l; touch(n); commit(T("Effect")); }

/* ---------- Align ---------- */

panel({
    id: "align", name: "Align", icon: "palign", on: "sel tab",
    build: function (body) {
        const set = function (l) { return el("div.iconrow", l.map(function (a) { return iconBtn(a[0], T(a[1]), function () { run("al_" + a[0]); }); })); };
        const to = select([["sel", T("Align to Selection")], ["key", T("Align to Key Object (the last one selected)")], ["board", T("Align to Artboard")]], app.alignTo || "sel", function (v) { app.alignTo = v; gap.disabled = v !== "key"; }), gap = numField({ value: 0, len: true, width: 70, title: T("Spacing"), put: function (v) { app.alignGap = v; } });
        gap.disabled = true;
        [el("div.ptitle", T("Align Objects")), set(ALIGN), el("div.ptitle", T("Distribute Objects")), set(SPREAD), el("div.ptitle", T("Distribute Spacing")), row(set(GAPS), gap), row(to)].forEach(function (r) { body.appendChild(r); });
        return function () { };
    }
});

/* ---------- Transform ---------- */

panel({
    id: "transform", name: "Transform", icon: "ptransform", on: "sel change tab prefs ref",
    build: function (body) {
        const f = boxFields(), g = refGrid();
        const at = function () { const b = selBox(app.prefs.previewBounds); return boxOk(b) ? { x: b.x0 + (b.x1 - b.x0) * app.ref[0], y: b.y0 + (b.y1 - b.y0) * app.ref[1] } : null; };
        const turn = numField({ value: 0, min: -360, max: 360, unit: "\u00b0", width: 64, put: function (v) { const c = at(); if (c && v) { transformSel(rotateAt(-v, c.x, c.y), T("Rotate")); } turn.set(0); } }), lean = numField({ value: 0, min: -89, max: 89, unit: "\u00b0", width: 64, put: function (v) { const c = at(); if (c && v) { transformSel(shearAt(v, 0, c.x, c.y), T("Shear")); } lean.set(0); } });
        const flip = function (a) { return function () { const c = at(); if (c) { transformSel(reflectAt(a, c.x, c.y), T("Reflect")); } }; };
        const link = iconBtn("link", T("Keep the proportions"), function () { pref("keepRatio", !app.prefs.keepRatio); }), sc = el("input", { type: "checkbox", onchange: function () { pref("scaleStrokes", this.checked); } });
        body.appendChild(el("div.xform", g, el("div.xy", el("label", "X:", f.x), el("label", "Y:", f.y)), el("div.xy", el("label", T("W:"), f.w), el("label", T("H:"), f.h)), link));
        body.appendChild(row(icon("rotate"), turn, icon("shear"), lean));
        body.appendChild(row(iconBtn("flipx", T("Flip Horizontal"), flip(90)), iconBtn("flipy", T("Flip Vertical"), flip(0)), el("span.grow"), el("label.check", sc, el("span", T("Scale strokes")))));
        return function () { f.show(); g.show(); link.classList.toggle("on", !!app.prefs.keepRatio); sc.checked = app.prefs.scaleStrokes; };
    }
});

/* ---------- Pathfinder ---------- */

panel({
    id: "path", name: "Pathfinder", icon: "ppath", on: "tab",
    build: function (body) {
        const set = function (l) { return el("div.iconrow", l.map(function (p) { return iconBtn(p[0], T(p[1]), function () { run("pf_" + p[0]); }, "big"); })); };
        [el("div.ptitle", T("Shape Modes")), set(PATHFINDER.slice(0, 4)), el("div.ptitle", T("Pathfinders")), set(PATHFINDER.slice(4))].forEach(function (r) { body.appendChild(r); });
        return function () { };
    }
});

/* ---------- Character ---------- */

const SIZES = [6, 8, 9, 10, 11, 12, 14, 18, 21, 24, 30, 36, 48, 60, 72, 96, 144];
panel({
    id: "char", name: "Character", icon: "pchar", on: "sel change type paint tab fonts",
    build: function (body) {
        const f = fontField(170), w = select(WEIGHTS.map(function (q) { return [q[0], T(q[1])]; }), 400, function (v) { setType({ weight: v }); });
        const s = comboNum({ value: 24, min: 0.1, max: 2000, unit: "pt", width: 60, title: T("Font Size"), put: function (v) { setType({ size: v }); } }, SIZES);
        const lead = comboNum({ value: 0, min: 0, max: 5000, unit: "pt", width: 60, title: T("Leading"), put: function (v) { setType({ lead: v }); } }, [0].concat(SIZES), function (v) { return v ? v + " pt" : T("Auto"); });
        const track = numField({ value: 0, min: -1000, max: 10000, digits: 0, width: 60, title: T("Tracking"), put: function (v) { setType({ track: v }); } }), base = numField({ value: 0, min: -2000, max: 2000, unit: "pt", width: 60, title: T("Baseline Shift"), put: function (v) { setType({ base: v }); } });
        const mark = function (key, tag, title, on, off) { const b = el("button.ib.text", { type: "button", title: title, onclick: function () { const p = {}; p[key] = typeLook()[key] === on ? off : on; setType(p); } }, el(tag, key === "weight" ? "B" : key === "italic" ? "I" : key === "under" ? "U" : "S")); b._k = key; b._v = on; return b; };
        const marks = [mark("weight", "b", T("Bold"), 700, 400), mark("italic", "i", T("Italic"), 1, 0), mark("under", "u", T("Underline"), 1, 0), mark("strike", "s", T("Strikethrough"), 1, 0)];
        [row(cap(T("Font")), f), row(cap(T("Style")), w), row(cap(T("Size")), s, cap(T("Leading")), lead), row(cap(T("Tracking")), track, cap(T("Shift")), base), row(marks)].forEach(function (r) { body.appendChild(r); });
        return function () {
            const l = typeLook(), m = l.mixed;
            f.set(m.font ? "" : l.font); w.set(m.weight ? null : l.weight); s.set(m.size ? null : l.size); lead.set(m.lead ? null : l.lead || null); lead.querySelector("input").placeholder = "(" + Math.round(l.size * 12) / 10 + " pt)"; track.set(m.track ? null : l.track); base.set(m.base ? null : l.base);
            marks.forEach(function (b) { b.classList.toggle("on", !m[b._k] && l[b._k] === b._v); });
        };
    }
});

/* ---------- Paragraph ---------- */

panel({
    id: "para", name: "Paragraph", icon: "ppara", on: "sel change type tab",
    build: function (body) {
        const b = [["tl", "left", "Align Left"], ["tc", "center", "Align Center"], ["tr", "right", "Align Right"], ["tj", "justify", "Justify"]].map(function (a) { const i = iconBtn(a[0], T(a[2]), function () { setAlign(a[1]); }); i._a = a[1]; return i; });
        const kind = el("div.prow", el("button.btn", { type: "button", onclick: function () { run(texts().some(function (n) { return n.kind === "point"; }) ? "toArea" : "toPoint"); } }), el("button.btn", { type: "button", onclick: function () { run("fitBox"); } }, T("Fit Frame to Text")));
        body.appendChild(el("div.iconrow", b));
        body.appendChild(kind);
        return function () { const a = typeLook().align, l = texts(); b.forEach(function (i) { i.classList.toggle("on", i._a === a); }); b[3].disabled = l.length > 0 && !l.some(function (n) { return n.kind === "area"; }); kind.firstChild.textContent = l.some(function (n) { return n.kind === "point"; }) ? T("Convert to Area Type") : T("Convert to Point Type"); kind.style.display = l.some(function (n) { return n.kind !== "path"; }) ? "" : "none"; kind.lastChild.style.display = l.some(function (n) { return n.kind === "area"; }) ? "" : "none"; };
    }
});
