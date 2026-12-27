/*
    Photo Studio - Eyedropper, Color Sampler, Ruler, Note and Count
*/

import { app, T, now, commit, opt, setOpt, on, emit, setColor, live } from "../state.js";
import { tool } from "../bars.js";
import { el, dialog, well, select, perUnit, fmt } from "../ui.js";
import { stage, toScreen, redraw, addExtra } from "../stage.js";
import { choice, button, yes, snapSpots, snapPoint, noLines, label } from "./kit.js";
import { sizes } from "./select.js";
import { put } from "../../core/model.js";
import { run } from "../commands.js";
import { css, toHex } from "../../core/color.js";
import * as O from "../ops.js";

const dropGet = function () { return opt("eyedropper", { size: 1, every: true, ring: true }); };
export function sample(p) { const o = dropGet(); return O.pixelAt(now(), p.x, p.y, o.every, o.size); }
(function () {
    let g = null;
    const take = function (p) { const c = sample(p); if (c && c[3] > 0) { g.c = c.slice(0, 3).map(Math.round); setColor(g.which, g.c); } redraw("over"); };
    const t = tool({
        id: "eyedropper", name: "Eyedropper Tool", icon: "eyedropper", opts: dropGet, cursor: "icon:eyedropper,2,18", fine: true, hint: "Picks a color from the image. Alt picks the other one of the two colors.",
        temp: function (k) { return k.ctrl ? "move" : null; },
        down: function (p) { const alt = p.alt && app.tool === t; g = { which: alt ? "bg" : "fg", was: (alt ? app.bg : app.fg).slice(), c: null }; take(p); },
        move: function (p) { if (g) { take(p); } }, up: function () { g = null; redraw("over"); emit("color", { done: true }); }, abort: function () { g = null; },
        menu: function () { const o = dropGet(); return SIZES.map(function (s) { return { label: T(s[1]), on: o.size === s[0], run: function () { setOpt(o, "size", s[0]); } }; }).concat([{ sep: 1 }, { label: T("Copy Color as HTML"), run: function () { hex('color="#' + toHex(app.fg).replace("#", "") + '"'); } }, { label: T("Copy Color's Hex Code"), run: function () { hex(toHex(app.fg).replace("#", "")); } }]); },
        // the new colour on top, the old one below, inside a grey ring
        draw: function (c) { const m = stage.mouse; if (!g || !m || !dropGet().ring || !g.c) { return; } const r = 46, w = 13; c.lineWidth = w + 10; c.strokeStyle = "#9a9a9a"; c.beginPath(); c.arc(m.sx, m.sy, r, 0, 7); c.stroke(); c.lineWidth = w; c.strokeStyle = css(g.c); c.beginPath(); c.arc(m.sx, m.sy, r, Math.PI, 0); c.stroke(); c.strokeStyle = css(g.was); c.beginPath(); c.arc(m.sx, m.sy, r, 0, Math.PI); c.stroke(); c.lineWidth = 1; },
        bar: function (b) { sizes(b, dropGet); b.sep(); choice(b, dropGet, "every", "Sample:", [[false, "Current Layer"], [true, "All Layers"]]); b.sep(); yes(b, dropGet, "ring", "Show Sampling Ring"); }
    });
})();
const SIZES = [[1, "Point Sample"], [3, "3 by 3 Average"], [5, "5 by 5 Average"], [11, "11 by 11 Average"], [31, "31 by 31 Average"], [51, "51 by 51 Average"], [101, "101 by 101 Average"]];
function hex(s) { const c = navigator.clipboard; if (c && c.writeText) { c.writeText(s).catch(function () { copyOld(s); }); } else { copyOld(s); } }
function copyOld(s) { const t = el("textarea", { style: "position:fixed;left:-99px" }); t.value = s; document.body.appendChild(t); t.select(); try { document.execCommand("copy"); } catch (e) { void e; } t.remove(); }

/* ---------- things that lie on the document: samplers, notes, counts ---------- */

/*
    Kept with the document in st.marks = { samplers: [[x, y]], notes: [{ x, y,
    text, author, c }], counts: [{ name, c, list: [[x, y]] }] }
*/
export const marks = function (st) { return st.marks || { samplers: [], notes: [], counts: [] }; };
const setMarks = function (label1, o) { const st = now(); commit(label1, put(st, { marks: Object.assign({}, marks(st), o) })); };
const hitAt = function (list, p, get) { let r = -1; list.forEach(function (q, i) { const a = toScreen(get(q)[0], get(q)[1]); if (Math.hypot(a[0] - p.sx, a[1] - p.sy) < 9) { r = i; } }); return r; };
(function () {
    let g = null;
    tool({
        id: "sampler", name: "Color Sampler Tool", icon: "sampler", opts: dropGet, cursor: function (p) { return now() && hitAt(marks(now()).samplers, p, function (q) { return q; }) >= 0 ? "move" : "icon:sampler,2,18"; }, hint: "Click to place up to four points whose colors the Info panel shows. Alt+click removes one.",
        temp: function (k) { return k.ctrl ? "move" : null; },
        down: function (p) {
            const st = now(), l = marks(st).samplers, i = hitAt(l, p, function (q) { return q; });
            if (i >= 0 && p.alt) { setMarks("Delete Color Sampler", { samplers: l.filter(function (q, j) { return j !== i; }) }); return; }
            if (i >= 0) { g = { i: i }; return; }
            if (l.length >= 4) { O.stop("There can be no more than four color samplers."); }
            if (p.x < 0 || p.y < 0 || p.x >= st.w || p.y >= st.h) { return; }
            setMarks("New Color Sampler", { samplers: l.concat([[Math.floor(p.x) + 0.5, Math.floor(p.y) + 0.5]]) });
            run("panel:info", "show");
        },
        move: function (p) { if (!g) { return; } const st = now(), l = marks(st).samplers.slice(), x = Math.max(0, Math.min(st.w - 1, Math.floor(p.x))) + 0.5, y = Math.max(0, Math.min(st.h - 1, Math.floor(p.y))) + 0.5; l[g.i] = [x, y]; g.s = l; live(put(st, { marks: Object.assign({}, marks(st), { samplers: l }) })); },
        up: function () { const q = g; g = null; if (q && q.s) { live(null); setMarks("Move Color Sampler", { samplers: q.s }); } },
        abort: function () { g = null; live(null); },
        bar: function (b) { sizes(b, dropGet); b.sep(); button(b, "Clear", function () { setMarks("Delete Color Samplers", { samplers: [] }); }, { off: function () { return !now() || !marks(now()).samplers.length; } }); }
    });
})();
(function () {
    const get = function () { return opt("note", { author: "", c: [255, 235, 120] }); };
    const editNote = function (i) {
        const st = now(), l = marks(st).notes, n = i < 0 ? null : l[i], a = el("textarea.note-text", { rows: 7 });
        return new Promise(function (yes1) {
            a.value = n ? n.text : "";
            dialog({ title: T("Note") + (n && n.author ? " - " + n.author : ""), body: el("div", a), buttons: [{ label: T("OK"), main: true, run: function () { yes1(a.value); } }, { label: T("Cancel"), cancel: true, run: function () { yes1(null); } }] });
            setTimeout(function () { a.focus(); }, 30);
        });
    };
    let g = null;
    const pos = function (q) { return [q.x, q.y]; };
    tool({
        id: "note", name: "Note Tool", icon: "note", opts: get, cursor: "icon:note,3,3", hint: "Click to pin a note to the image. Click a note to read or change it.",
        temp: function (k) { return k.ctrl ? "move" : null; },
        down: function (p) { const l = marks(now()).notes, i = hitAt(l, p, pos); g = { i: i, p: p }; },
        move: function (p) { if (!g || g.i < 0 || (!g.s && Math.hypot(p.sx - g.p.sx, p.sy - g.p.sy) < 4)) { return; } const st = now(), l = marks(st).notes.slice(); l[g.i] = Object.assign({}, l[g.i], { x: p.x, y: p.y }); g.s = l; live(put(st, { marks: Object.assign({}, marks(st), { notes: l }) })); },
        up: function () {
            const q = g;
            g = null;
            if (!q) { return; }
            if (q.s) { live(null); setMarks("Move Note", { notes: q.s }); return; }
            editNote(q.i).then(function (text) { if (text === null) { return; } const l = marks(now()).notes.slice(); if (q.i >= 0) { if (text === l[q.i].text) { return; } l[q.i] = Object.assign({}, l[q.i], { text: text }); } else { if (!text.trim()) { return; } l.push({ x: q.p.x, y: q.p.y, text: text, author: get().author, c: get().c }); } setMarks(q.i >= 0 ? "Edit Note" : "New Note", { notes: l }); });
        },
        abort: function () { g = null; live(null); },
        menu: function (p) { const i = hitAt(marks(now()).notes, p, pos); return i < 0 ? null : [{ label: T("Delete Note"), run: function () { setMarks("Delete Note", { notes: marks(now()).notes.filter(function (q, j) { return j !== i; }) }); } }]; },
        bar: function (b) { const a = el("input.text", { type: "text", style: "width:120px" }); a.value = get().author; a.addEventListener("change", function () { setOpt(get(), "author", a.value); }); b.add(label("Author:"), a, label("Color:")); const w = well(get().c, function (v) { setOpt(get(), "c", v); }, T("Note Color")); b.add(w); b.sep(); button(b, "Clear All", function () { setMarks("Delete Notes", { notes: [] }); }, { off: function () { return !now() || !marks(now()).notes.length; } }); }
    });
})();
(function () {
    const get = function () { return opt("count", { group: 0 }); };
    const COLORS = [[0, 200, 255], [255, 90, 90], [120, 220, 80], [255, 190, 40], [210, 120, 255]];
    const groups = function () { const c = marks(now()).counts; return c.length ? c : [{ name: T("Count Group 1"), c: COLORS[0], list: [] }]; }, one = function () { return Math.max(0, Math.min(groups().length - 1, get().group)); };
    let g = null;
    tool({
        id: "count", name: "Count Tool", icon: "count", opts: get, cursor: "icon:count,3,3", hint: "Click to count things in the image. Alt+click takes a number away.",
        temp: function (k) { return k.ctrl ? "move" : null; },
        down: function (p) { const l = groups().slice(), k = one(), q = l[k], i = hitAt(q.list, p, function (v) { return v; }); if (i >= 0 && !p.alt) { g = { i: i, k: k, l: l }; return; } if (i < 0 && p.alt) { return; } l[k] = Object.assign({}, q, { list: i >= 0 ? q.list.filter(function (v, j) { return j !== i; }) : q.list.concat([[p.x, p.y]]) }); setMarks("Count", { counts: l }); },
        move: function (p) { if (!g) { return; } const l = g.l.slice(), q = l[g.k].list.slice(), st = now(); q[g.i] = [p.x, p.y]; l[g.k] = Object.assign({}, l[g.k], { list: q }); g.s = l; live(put(st, { marks: Object.assign({}, marks(st), { counts: l }) })); },
        up: function () { const q = g; g = null; if (q && q.s) { live(null); setMarks("Move Count", { counts: q.s }); } }, abort: function () { g = null; live(null); },
        bar: function (b) {
            const n = el("b"), s = select([[0, ""]], 0, function (v) { setOpt(get(), "group", v); }, T("Count group"));
            b.add(label("Count:"), n); b.sep(); b.add(s);
            button(b, "New Group", function () { const l = groups(); setMarks("New Count Group", { counts: l.concat([{ name: T("Count Group %1", l.length + 1), c: COLORS[l.length % COLORS.length], list: [] }]) }); setOpt(get(), "group", l.length); });
            button(b, "Clear", function () { const l = groups().slice(), k = one(); l[k] = Object.assign({}, l[k], { list: [] }); setMarks("Clear Count", { counts: l }); });
            const f = function () { if (!now()) { return; } const l = groups(); n.textContent = String(l[one()].list.length); s.fill(l.map(function (q, i) { return [i, q.name]; })); s.set(one()); };
            b.fresh(f);
        }
    });
    on("doc", function (e) { if (!e.live && app.tool && app.tool.id === "count") { emit("opt"); } });
})();
addExtra(function (c, s, st) {
    const m = st.marks, id = app.tool && app.tool.id;
    if (!m) { return; }
    if (/^(eyedropper|sampler|brush|pencil)$/.test(id || "") || app.prefs.showSamplers) { m.samplers.forEach(function (q, i) { const a = s(q[0], q[1]); [["#000", 3], ["#fff", 1]].forEach(function (k) { c.strokeStyle = k[0]; c.lineWidth = k[1]; c.beginPath(); c.arc(a[0], a[1], 5, 0, 7); c.moveTo(a[0] - 9, a[1]); c.lineTo(a[0] - 5, a[1]); c.moveTo(a[0] + 5, a[1]); c.lineTo(a[0] + 9, a[1]); c.moveTo(a[0], a[1] - 9); c.lineTo(a[0], a[1] - 5); c.moveTo(a[0], a[1] + 5); c.lineTo(a[0], a[1] + 9); c.stroke(); }); text(c, String(i + 1), a[0] + 8, a[1] + 15, "#fff"); }); }
    if (app.prefs.show.notes !== false) { m.notes.forEach(function (q) { const a = s(q.x, q.y), x = Math.round(a[0]) - 7, y = Math.round(a[1]) - 7; c.fillStyle = css(q.c); c.strokeStyle = "#333"; c.lineWidth = 1; c.beginPath(); c.moveTo(x + 0.5, y + 0.5); c.lineTo(x + 14.5, y + 0.5); c.lineTo(x + 14.5, y + 9.5); c.lineTo(x + 9.5, y + 14.5); c.lineTo(x + 0.5, y + 14.5); c.closePath(); c.fill(); c.stroke(); c.beginPath(); [4.5, 7.5, 10.5].forEach(function (d) { c.moveTo(x + 3, y + d); c.lineTo(x + (d > 9 ? 8 : 12), y + d); }); c.stroke(); }); }
    if (app.prefs.show.counts !== false) { m.counts.forEach(function (g) { g.list.forEach(function (q, i) { const a = s(q[0], q[1]); c.fillStyle = css(g.c); c.strokeStyle = "#111"; c.lineWidth = 1; c.beginPath(); c.arc(a[0], a[1], 3, 0, 7); c.fill(); c.stroke(); text(c, String(i + 1), a[0] + 5, a[1] - 4, css(g.c)); }); }); }
});
function text(c, t, x, y, color) { c.font = "12px sans-serif"; c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.75)"; c.strokeText(t, x, y); c.fillStyle = color; c.fillText(t, x, y); }

/* ---------- Ruler ---------- */

(function () {
    let l = null, g = null, tab = null;
    const len = function (a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }, deg = function (v) { return Math.round(v * 1800 / Math.PI) / 10; };
    // a third point makes a protractor
    const angle = function () { if (!l) { return 0; } const a = Math.atan2(l[1][1] - l[0][1], l[1][0] - l[0][0]); if (!l[2]) { return -deg(a); } const b = Math.atan2(l[2][1] - l[0][1], l[2][0] - l[0][0]); let d = Math.abs(a - b); if (d > Math.PI) { d = 2 * Math.PI - d; } return deg(d); };
    const near = function (p) { if (!l) { return -1; } return l.findIndex(function (q) { const a = toScreen(q[0], q[1]); return Math.hypot(a[0] - p.sx, a[1] - p.sy) < 8; }); };
    const fresh = function () { app.rulerAngle = l && !l[2] ? -angle() : 0; app.ruler = l; emit("opt"); emit("pointer"); redraw("over"); };
    tool({
        id: "ruler", name: "Ruler Tool", icon: "ruler", cursor: function (p) { return near(p) >= 0 ? "move" : "crosshair"; }, hint: "Drag to measure a distance and an angle. Alt+drag from an end adds a second line.",
        temp: function (k) { return k.ctrl ? "move" : null; },
        down: function (p) { const i = near(p); tab = app.tab; if (i >= 0) { g = { i: i }; if (p.alt && !l[2]) { if (i === 1) { l = [l[1], l[0]]; } l.push([p.x, p.y]); g.i = 2; } return; } const q = snapPoint(snapSpots(now(), { layers: [] }), p.x, p.y, false); l = [q, q]; g = { i: 1, fresh: true }; },
        move: function (p) { if (!g) { return; } let q = snapPoint(snapSpots(now(), { layers: [] }), p.x, p.y, false); const o = l[g.i === 0 ? 1 : 0]; if (p.shift) { const a = Math.round(Math.atan2(q[1] - o[1], q[0] - o[0]) / (Math.PI / 4)) * Math.PI / 4, d = len(q, o); q = [o[0] + Math.cos(a) * d, o[1] + Math.sin(a) * d]; } l = l.slice(); l[g.i] = q; fresh(); },
        up: function () { g = null; if (l && len(l[0], l[1]) < 0.5) { l = null; } noLines(); fresh(); }, abort: function () { g = null; },
        key: function (e, k) { if (l && k === "Delete") { l = null; fresh(); return true; } return false; },
        leave: function () { redraw("over"); },
        draw: function (c, s) { if (!l || tab !== app.tab) { return; } const P = l.map(function (q) { return s(q[0], q[1]); }), go = function () { c.beginPath(); c.moveTo(P[1][0], P[1][1]); c.lineTo(P[0][0], P[0][1]); if (P[2]) { c.lineTo(P[2][0], P[2][1]); } P.forEach(function (q) { c.moveTo(q[0] - 5, q[1]); c.lineTo(q[0] + 5, q[1]); c.moveTo(q[0], q[1] - 5); c.lineTo(q[0], q[1] + 5); }); c.stroke(); }; c.lineWidth = 3; c.strokeStyle = "rgba(0,0,0,.5)"; go(); c.lineWidth = 1; c.strokeStyle = "#fff"; go(); },
        bar: function (b) {
            const n = {}, f = function (k) { n[k] = el("span.opt-read"); b.add(label(k + ":"), n[k]); };
            ["X", "Y", "W", "H", "A", "L1", "L2"].forEach(f);
            b.sep();
            button(b, "Straighten Layer", function () { const a = -angle() * Math.PI / 180, up = Math.abs(Math.sin(a)) > 0.7071; let t = up ? Math.PI / 2 * Math.sign(Math.sin(a)) - a : -a; t = Math.atan2(Math.sin(t), Math.cos(t)); if (Math.abs(t) > Math.PI / 2) { t -= Math.sign(t) * Math.PI; } l = null; fresh(); app.transformBy([Math.cos(t), -Math.sin(t), Math.sin(t), Math.cos(t)], "Straighten Layer"); }, { off: function () { return !l || !!l[2]; } });
            button(b, "Clear", function () { l = null; fresh(); }, { off: function () { return !l; } });
            b.fresh(function () { const st = now(); if (!st) { return; } const u = app.prefs.units === "%" ? "px" : app.prefs.units, k = perUnit(u, st.dpi) || 1, v = function (x) { return fmt(x / k, 2); }, q = l; n.X.textContent = q ? v(q[0][0]) : ""; n.Y.textContent = q ? v(q[0][1]) : ""; n.W.textContent = q ? v(q[1][0] - q[0][0]) : ""; n.H.textContent = q ? v(q[1][1] - q[0][1]) : ""; n.A.textContent = q ? angle() + "\u00B0" : ""; n.L1.textContent = q ? v(len(q[0], q[1])) : ""; n.L2.textContent = q && q[2] ? v(len(q[0], q[2])) : ""; });
        }
    });
    on("tab", function () { l = null; app.ruler = null; app.rulerAngle = 0; });
})();
