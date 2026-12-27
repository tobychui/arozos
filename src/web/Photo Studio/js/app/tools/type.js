/*
    Photo Studio - the type tools and everything that changes type layers

    While text is edited a hidden text field takes the keys (so input methods
    and the clipboard work) and holds the whole text; what changed in it is
    carried over to the runs of the layer. E is the edit going on.
*/

import { app, T, now, live, commit, opt, setOpt, on, emit } from "../state.js";
import { tool, setTool } from "../bars.js";
import { el, select, numField, well, iconBtn, toggles, toast, clear, showPop, closePop, icon, message } from "../ui.js";
import { stage, toScreen, redraw, reachOf } from "../stage.js";
import { label, finish, snapSpots, Dragger, sizeHud, noLines, knob } from "./kit.js";
import { put, patch, alter, insert, find, layer, lead, chosen, walk, visible, freeName } from "../../core/model.js";
import { Raster, grow } from "../../core/raster.js";
import { select as setSel, opOf } from "../docops.js";
import { combine, contours } from "../../core/select.js";
import { fit, mapSubs } from "../../core/path.js";
import { redraw as again } from "../render.js";
import * as X from "../type.js";
import { families, stylesOf, fontOfFamily, fontInfo, canAskAll, askAll, ready } from "../fonts.js";
import { addSubs } from "../paths.js";
import { run, fail } from "../commands.js";
import * as O from "../ops.js";

let E = null, blink = 0, dark = false, G = null;
const field = el("textarea.type-field", { spellcheck: "false", autocapitalize: "off", autocomplete: "off", "aria-label": "Text" });
const get = function () { return opt("type", { run: { font: "", size: 12, bold: false, italic: false, under: false, strike: false, track: 0, lead: 0, hs: 100, vs: 100, base: 0, caps: "", pos: "" }, para: { align: "left", first: 0, start: 0, end: 0, before: 0, after: 0, auto: 1.2, hyph: false }, aa: "sharp", vert: false }); };
const perPt = function (st) { return (st || now() || { dpi: 72 }).dpi / 72; };
// size on the layer: text units times the scale of its matrix
const scaleOf = function (t) { return Math.sqrt(Math.abs(t.m[0] * t.m[3] - t.m[1] * t.m[2])) || 1; };
const first = function () { const f = get().run.font; if (f) { return f; } const l = families(); return fontOfFamily(["Arial", "Helvetica", "Noto Sans", "DejaVu Sans"].find(function (n) { return l.includes(n); }) || l[0] || "Arial"); };

/* ---------- what the options bar and the panels show ---------- */

/*
    textNow() -> { run, para, mixed: { key: true }, aa, vert, k, n } for the
    marked characters, the chosen type layers or the next text; sizes in points
*/
export function textNow() {
    const st = now(), l = E ? [find(E.now, E.id)] : st ? chosen(st).filter(function (q) { return q.kind === "text"; }) : [], o = get();
    if (!l.length || !l[0]) { return { run: Object.assign({}, o.run, { font: first(), color: o.color || app.fg }), para: o.para, mixed: {}, aa: o.aa, vert: o.vert, n: 0 }; }
    const runs = [], paras = [], mixed = {};
    let a = 0, b = Infinity;
    if (E) { a = Math.min(E.a, E.b); b = Math.max(E.a, E.b); }
    l.forEach(function (q) {
        const t = q.text, k = scaleOf(t) / perPt(st), take = function (list, out, f) { let p = 0; list.forEach(function (r, i) { const s = p, e = i === list.length - 1 ? Math.max(p + r.n, t.s.length + 1) : p + r.n; p = e; if (a === b ? (a > s || (a === 0 && s === 0)) && a <= e : s < b && e > a) { out.push(f(r)); } }); };
        take(t.runs, runs, function (r) { const u = Object.assign({}, r, { size: r.size * k, lead: r.lead * k, base: r.base * k }); return E && E.style && a === b ? Object.assign(u, E.shown) : u; });
        take(t.paras, paras, function (r) { return Object.assign({}, r, { first: r.first * k, start: r.start * k, end: r.end * k, before: r.before * k, after: r.after * k }); });
    });
    const one = function (list) { const r = Object.assign({}, list[0]); list.forEach(function (q) { Object.keys(q).forEach(function (k) { if (k !== "n" && JSON.stringify(q[k]) !== JSON.stringify(r[k])) { mixed[k] = true; } }); }); return r; };
    return { run: one(runs.length ? runs : [Object.assign({}, l[0].text.runs[0], { size: l[0].text.runs[0].size * scaleOf(l[0].text) / perPt(st) })]), para: one(paras.length ? paras : [l[0].text.paras[0]]), mixed: mixed, aa: l[0].text.aa, vert: l[0].text.vert, n: l.length, warp: l[0].text.warp };
}
app.textNow = textNow;
const LEN = ["size", "lead", "base"], PLEN = ["first", "start", "end", "before", "after"];
const inUnits = function (o, t, list) { const k = perPt() / scaleOf(t), r = Object.assign({}, o); list.forEach(function (q) { if (typeof r[q] === "number") { r[q] *= k; } }); return r; };
function changeRuns(o, name, join) {
    const st = now();
    if (E) {
        const l = find(E.now, E.id), a = Math.min(E.a, E.b), b = Math.max(E.a, E.b), f = typeof o === "function" ? function (r) { return inUnits(o(r), l.text, LEN); } : inUnits(o, l.text, LEN);
        if (a === b && l.text.s.length) { const base = X.spanAt(l.text.runs, Math.max(0, a - 1)).r; E.style = Object.assign({}, E.style, typeof f === "function" ? f(Object.assign({}, base, E.style)) : f); E.shown = Object.assign({}, E.shown, typeof o === "function" ? o(textNow().run) : o); keepDefault(o); emit("opt"); focus(true); return; }
        remember(); setText(X.styleRange(l.text, a, b, f)); keepDefault(o);
        return;
    }
    const l = st ? chosen(st).filter(function (q) { return q.kind === "text" && !(q.lock && q.lock.all); }) : [];
    if (l.length) { let s = st; l.forEach(function (q) { s = alter(s, q.id, function (z) { return again(z, st, { text: X.styleRange(z.text, 0, z.text.s.length, typeof o === "function" ? function (r) { return inUnits(o(r), z.text, LEN); } : inUnits(o, z.text, LEN)) }); }); }); commit(name || "Set Character Style", s, { join: join || null }); }
    keepDefault(o);
}
function keepDefault(o) { const d = get(); if (typeof o === "function") { return; } const r = Object.assign({}, o); if (r.color) { d.color = null; delete r.color; } d.run = Object.assign({}, d.run, r); setOpt(d, "run", d.run); }
app.textStyle = changeRuns;
app.textPara = function (o, name, join) {
    const st = now(), d = get(), go = function (t, a, b) { return X.paraRange(t, a, b, inUnits(o, t, PLEN)); };
    if (E) { const l = find(E.now, E.id); remember(); setText(go(l.text, Math.min(E.a, E.b), Math.max(E.a, E.b))); } else if (st) { let s = st; chosen(st).filter(function (q) { return q.kind === "text"; }).forEach(function (q) { s = alter(s, q.id, function (z) { return again(z, st, { text: go(z.text, 0, z.text.s.length) }); }); }); if (s !== st) { commit(name || "Set Paragraph Style", s, { join: join || null }); } }
    d.para = Object.assign({}, d.para, o);
    setOpt(d, "para", d.para);
};
app.editText = function (o, name) {
    const st = now();
    if (o.vert !== undefined || o.aa) { Object.assign(get(), o); }
    if (E) { remember(); setText(Object.assign({}, find(E.now, E.id).text, typeof o === "function" ? o(find(E.now, E.id).text) : o)); return; }
    let s = st;
    if (st) { chosen(st).filter(function (l) { return l.kind === "text"; }).forEach(function (l) { s = alter(s, l.id, function (q) { return again(q, st, { text: Object.assign({}, q.text, o) }); }); }); }
    if (s !== st) { commit(name || "Edit Type Layer", s); } else { emit("opt"); }
};

/* ---------- editing ---------- */

const nameOf = function (s) { return s.replace(/\s+/g, " ").trim().slice(0, 30); };
function setText(t, keepName) {
    const n = nameOf(t.s);
    E.now = alter(E.now, E.id, function (q) { return again(q, E.now, { text: t, name: !keepName && E.auto && n ? n : q.name }); });
    field.value = t.s;
    show();
    focus(true);
    emit("opt");
}
function show() {
    if (!E) { return; }
    if (E.mask) { const l = find(E.now, E.id), st = E.st, b = O.canvasBox(st), d = l.r.toMax(255).readRect(-l.x, -l.y, b.w, b.h), m = new Uint8ClampedArray(b.w * b.h); for (let i = 0; i < m.length; i++) { m[i] = d[i * 4 + 3]; } E.shape = Raster.fromRect(1, 255, 0, 0, b.w, b.h, m); live(put(st, { sel: null, quick: E.shape, quickOpt: { c: [255, 0, 0], a: 0.5, inv: true } })); } else { live(E.now); }
    dark = false;
}
function remember() { E.undo.push({ now: E.now, a: E.a, b: E.b }); E.redo = []; if (E.undo.length > 100) { E.undo.shift(); } }
// calm: a number that is being changed (wheel, arrow keys) keeps the keyboard. The
// text gets it back when the number is left.
function focus(calm) { if (!E) { return; } if (calm && document.activeElement && document.activeElement.matches("input.num")) { place(); redraw("over"); return; } if (document.activeElement !== field && !(document.activeElement && document.activeElement.closest && document.activeElement.closest(".pop,.modal"))) { field.focus({ preventScroll: true }); } mark(); }
function mark() { if (!E) { return; } const a = Math.min(E.a, E.b), b = Math.max(E.a, E.b); if (field.selectionStart !== a || field.selectionEnd !== b) { field.setSelectionRange(a, b, E.a > E.b ? "backward" : "forward"); } place(); redraw("over"); }
// the field stands at the caret, so windows of input methods open there
function place() { const l = find(E.now, E.id), c = X.caret(X.layout(l.text), E.b), q = toDocOf(l, c[1]), s = toScreen(q[0], q[1]), v = document.querySelector("#stage .view").getBoundingClientRect(); field.style.left = Math.max(0, Math.min(innerWidth - 20, v.left + s[0])) + "px"; field.style.top = Math.max(0, Math.min(innerHeight - 30, v.top + s[1])) + "px"; }
const toDocOf = function (l, p) { const q = X.mat(l.text.m, p[0], p[1]); return [q[0] + l.x, q[1] + l.y]; };
const toText = function (l, x, y) { return X.mat(X.invert(l.text.m), x - l.x, y - l.y); };
function begin(st, id, at, o) {
    const l = find(st, id);
    E = Object.assign({ st: now(), now: st, id: id, a: at, b: at, undo: [], redo: [], style: null, shown: null, auto: !l.text.s || l.name === nameOf(l.text.s) || /^(Layer|Type)/.test(l.name) }, o);
    document.body.appendChild(field);
    field.value = l.text.s;
    clearInterval(blink);
    blink = setInterval(function () { dark = !dark; redraw("over"); }, 530);
    ready(l.text.runs.map(function (r) { return r.font; }), l.text.s).then(function () { if (E && E.id === id) { X.forgetWidths(); setText(find(E.now, id).text, true); } }).catch(function () { return null; });
    show();
    focus();
    emit("opt"); emit("tool");
}
function end(keep) {
    if (!E) { return; }
    const e = E;
    E = null; G = null;
    clearInterval(blink);
    field.remove();
    field.blur();
    noLines();
    const l = find(e.now, e.id), t = l.text;
    if (e.mask) { live(null); if (keep && t.s.trim()) { setSel(combine(e.st.sel, e.shape, e.op || "new"), "Type Mask"); } } else if (!keep || (!t.s && e.fresh)) { live(null); } else if (!t.s) { live(null); O.deleteLayers([e.id]); } else if (e.fresh || e.now !== e.st) { if (e.now === e.st) { live(null); } else { commit(e.fresh ? "New Type Layer" : "Edit Type Layer", e.now); } } else { live(null); }
    emit("tool"); emit("opt");
}
app.typing = function () { return E ? { text: find(E.now, E.id).text } : null; };
field.addEventListener("input", function () {
    if (!E) { return; }
    const l = find(E.now, E.id), was = l.text.s, is = field.value.replace(/\r\n?/g, "\n");
    if (was === is) { return; }
    // what is the same before and after stays with its style
    let a = 0, b = 0;
    const caret = field.selectionStart;
    while (a < was.length && a < is.length && was[a] === is[a] && a < Math.min(caret, Math.min(E.a, E.b) + (is.length < was.length ? 0 : 1e9))) { a++; }
    while (b < was.length - a && b < is.length - a && was[was.length - 1 - b] === is[is.length - 1 - b]) { b++; }
    if (!E.composing && !(E.typed && Date.now() - E.typed < 900)) { remember(); }
    E.typed = Date.now();
    const s = is.slice(a, is.length - b), t = X.replaceText(l.text, a, was.length - b, s, E.style || undefined);
    E.a = E.b = caret;
    if (s && !E.composing) { E.style = E.shown = null; }
    setText(t);
});
field.addEventListener("compositionstart", function () { if (E) { remember(); E.composing = true; } });
field.addEventListener("compositionend", function () { if (E) { E.composing = false; } });
document.addEventListener("selectionchange", function () { if (!E || document.activeElement !== field || G) { return; } const a = field.selectionStart, b = field.selectionEnd, back = field.selectionDirection === "backward", A = back ? b : a, B = back ? a : b; if (A !== E.a || B !== E.b) { E.a = A; E.b = B; E.style = E.shown = null; dark = false; place(); redraw("over"); emit("opt"); } });
const flipRun = function (k, v, off) { const c = textNow().run[k]; changeRuns({ [k]: v === undefined ? !c : c === v ? off : v }); };
field.addEventListener("keydown", function (e) {
    if (!E || e.isComposing || e.keyCode === 229) { return; }
    const c = e.ctrlKey || e.metaKey, k = e.key, s = e.shiftKey, done = function () { e.preventDefault(); e.stopPropagation(); };
    e.stopPropagation();
    if (k === "Escape") { done(); end(false); return; }
    if (k === "Enter" && (c || e.location === 3)) { done(); end(true); return; }
    if (k === "Enter" && s) { done(); insertText("\v"); return; }
    if (k === "Tab") { done(); insertText("\t"); return; }
    const l = find(E.now, E.id), t = l.text;
    if (/^Arrow(Up|Down|Left|Right)$/.test(k)) {
        if (e.altKey) {
            done();
            const n = c ? 5 : 1;
            if (k === "ArrowLeft" || k === "ArrowRight") { changeRuns(function (r) { return { track: Math.max(-1000, Math.min(10000, r.track + (k === "ArrowRight" ? 20 : -20) * n)) }; }); } else if (s) { changeRuns({ base: textNow().run.base + (k === "ArrowUp" ? 2 : -2) * n }); } else { const q = textNow().run; changeRuns({ lead: Math.max(1, (q.lead || q.size * 1.2) + (k === "ArrowDown" ? 2 : -2) * n) }); }
            return;
        }
        // lines are those on the canvas, not those of the field
        const next = t.vert ? "ArrowLeft" : "ArrowDown", prev = t.vert ? "ArrowRight" : "ArrowUp";
        if (t.vert && (k === "ArrowUp" || k === "ArrowDown")) { done(); const q = Math.max(0, Math.min(t.s.length, E.b + (k === "ArrowDown" ? 1 : -1))); E.b = q; if (!s) { E.a = q; } mark(); emit("opt"); return; }
        if (k === next || k === prev) { done(); const lay = X.layout(t), n = X.lineOf(lay, E.b), m = n + (k === next ? 1 : -1), u = E.goal === undefined ? X.along(lay.lines[n], E.b) : E.goal, q = m < 0 ? 0 : m >= lay.lines.length ? t.s.length : X.nearAt(lay.lines[m], u); E.b = q; if (!s) { E.a = q; } E.goal = u; mark(); emit("opt"); return; }
    }
    E.goal = undefined;
    if ((k === "Home" || k === "End") && !c) { done(); const lay = X.layout(t), n = lay.lines[X.lineOf(lay, E.b)], stop = n.chunks.length && (n.chunks[n.chunks.length - 1].brk || (n.chunks[n.chunks.length - 1].sp && n !== lay.lines[lay.lines.length - 1] && !n.last)) ? n.to - 1 : n.to, q = k === "Home" ? n.from : stop; E.b = q; if (!s) { E.a = q; } mark(); return; }
    if (!c) { return; }
    const u = k.toUpperCase();
    if (u === "Z" || u === "Y") { done(); const f = u === "Y" || s ? E.redo : E.undo, to = f === E.redo ? E.undo : E.redo, q = f.pop(); if (q) { to.push({ now: E.now, a: E.a, b: E.b }); E.now = q.now; E.a = q.a; E.b = q.b; setText(find(E.now, E.id).text, true); } return; }
    if (s && (k === ">" || k === "<" || k === "." || k === ",")) { done(); const d = (k === ">" || k === "." ? 1 : -1) * (e.altKey ? 10 : 2), q = perPt() / scaleOf(t); changeRuns(function (r) { return { size: Math.max(0.5, r.size / q + d) }; }); return; }
    if (s && "LCRFJ".includes(u)) { done(); app.textPara({ align: { L: "left", C: "center", R: "right", F: "jall", J: "jleft" }[u] }); return; }
    if (s && "BIUKH/".includes(u)) { done(); if (u === "B") { flipRun("bold"); } else if (u === "I") { flipRun("italic"); } else if (u === "U") { flipRun("under"); } else if (u === "/") { flipRun("strike"); } else if (u === "K") { flipRun("caps", "all", ""); } else { flipRun("caps", "small", ""); } return; }
    if (u === "T") { done(); run("panel:char"); return; }
    if (u === "H") { done(); E.hide = !E.hide; redraw("over"); return; }
    if (/^[=+\-01]$/.test(k)) { done(); run(k === "0" ? "fit" : k === "1" ? "actual" : k === "-" ? "zoomOut" : "zoomIn"); return; }
    if (!/^[AXCV]$/.test(u) && !/^(Arrow|Backspace|Delete|Home|End)/.test(k) && k !== "Control") { done(); }
});
field.addEventListener("keyup", function (e) { e.stopPropagation(); });
document.addEventListener("focusout", function () { if (!E) { return; } setTimeout(function () { if (E && (document.activeElement === document.body || !document.activeElement)) { focus(); } }, 0); });
function insertText(s) { const l = find(E.now, E.id), a = Math.min(E.a, E.b), b = Math.max(E.a, E.b); remember(); E.a = E.b = a + s.length; const t = X.replaceText(l.text, a, b, s, E.style || undefined); E.style = E.shown = null; setText(t); }
app.lorem = function () { const s = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat."; if (E) { insertText(s); return; } app.editText(function (t) { return X.replaceText(t, 0, t.s.length, s); }); };

/* ---------- the four tools ---------- */

const area = function (l) { const t = l.text, lay = X.layout(t); return t.box ? { x: t.box[0], y: t.box[1], w: t.box[2], h: t.box[3] } : lay.box; };
function layerAt(st, p) {
    let r = null;
    walk(st.layers, function (l) { if (r || !visible(st, l)) { return false; } if (l.kind !== "text" || (l.lock && l.lock.all)) { return true; } const q = toText(l, p.x, p.y), b = grow(area(l), reachOf(3) / scaleOf(l.text)); if (q[0] >= b.x && q[1] >= b.y && q[0] < b.x + b.w && q[1] < b.y + b.h) { r = l; } return true; });
    return r;
}
const H8 = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
const boxAt = function (l, h) { const b = l.text.box; return toDocOf(l, [b[0] + b[2] * h[0], b[1] + b[3] * h[1]]); };
function fresh(st, m, box) {
    const o = get(), r = Object.assign({ n: 0 }, o.run, { font: first(), color: (o.color || app.fg).slice() }), k = perPt(st);
    LEN.forEach(function (q) { r[q] *= k; });
    const p = Object.assign({ n: 0 }, o.para);
    PLEN.forEach(function (q) { p[q] *= k; });
    return X.newText({ m: m, box: box, aa: o.aa, vert: !!(app.tool.vert !== undefined ? app.tool.vert : o.vert), runs: [r], paras: [p] });
}
function typeTool(id, name, vert, mask) {
    const t = tool({
        id: id, name: name, icon: id, vert: vert, opts: get, fine: true, hint: mask ? "Types a selection in the shape of the letters." : "Click to set text, drag for a text box. Enter on the number pad or Ctrl+Enter finishes, Esc discards.",
        modal: function () { return !!E; }, commit: function () { end(true); }, cancel: function () { end(false); }, leave: function () { end(true); },
        temp: function (k) { return k.ctrl && !E ? "move" : null; },
        cursor: function (p) {
            const st = now();
            if (!st) { return "text"; }
            if (!E) { return !mask && layerAt(st, p) ? "text" : vert ? "vertical-text" : "text"; }
            const l = find(E.now, E.id);
            if (l.text.box && overBox(l, p) >= 0) { return ["nwse-resize", "ns-resize", "nesw-resize", "ew-resize"][overBox(l, p) % 4]; }
            return outside(l, p) ? "icon:move,3,2" : vert ? "vertical-text" : "text";
        },
        down: function (p, e) {
            e.preventDefault();
            const st = now();
            if (E) {
                const l = find(E.now, E.id), h = l.text.box ? overBox(l, p) : -1;
                if (h >= 0) { remember(); G = { k: "box", h: h, l: l, p: p }; return; }
                if (outside(l, p) || p.ctrl) { G = { k: "move", l: l, p: p }; return; }
                const q = toText(l, p.x, p.y), i = X.indexAt(X.layout(l.text), l.text, q[0], q[1]), n = clicks(p);
                if (n === 2) { word(l.text.s, i); } else if (n === 3) { E.a = l.text.s.lastIndexOf("\n", i - 1) + 1; const z = l.text.s.indexOf("\n", i); E.b = z < 0 ? l.text.s.length : z; } else if (n > 3) { E.a = 0; E.b = l.text.s.length; } else { E.b = i; if (!p.shift) { E.a = i; } G = { k: "sel" }; }
                E.style = E.shown = null; E.goal = undefined; dark = false;
                focus(); emit("opt");
                return;
            }
            const l = !mask && !p.shift && layerAt(st, p);
            if (l) { const q = toText(l, p.x, p.y), i = X.indexAt(X.layout(l.text), l.text, q[0], q[1]); clicks(p); begin(put(st, { active: [l.id], target: "layer" }), l.id, i, {}); E.st = put(st, { active: [l.id], target: "layer" }); E.now = E.st; G = { k: "sel" }; return; }
            G = { k: "new", d: new Dragger(p, snapSpots(st, { layers: [] }), { free: true }), p: p, r: null };
        },
        move: function (p) {
            if (!G) { return; }
            if (G.k === "new") { G.r = G.d.to(p); if (G.d.moved) { sizeHud(G.r); } redraw("over"); return; }
            if (!E) { return; }
            const l = find(E.now, E.id);
            if (G.k === "sel") { const q = toText(l, p.x, p.y); E.b = X.indexAt(X.layout(l.text), l.text, q[0], q[1]); dark = false; mark(); return; }
            if (G.k === "move") { G.moved = G.moved || Math.hypot(p.sx - G.p.sx, p.sy - G.p.sy) > 3; if (G.moved) { E.now = patch(E.now, E.id, { x: G.l.x + Math.round(p.x - G.p.x), y: G.l.y + Math.round(p.y - G.p.y) }); show(); } return; }
            const a = toText(G.l, p.x, p.y), h = H8[G.h], b = G.l.text.box;
            let x0 = b[0], y0 = b[1], x1 = b[0] + b[2], y1 = b[1] + b[3];
            const least = l.text.runs[0].size * 0.5;
            if (h[0] === 0) { x0 = Math.min(x1 - least, a[0]); } if (h[0] === 1) { x1 = Math.max(x0 + least, a[0]); } if (h[1] === 0) { y0 = Math.min(y1 - least, a[1]); } if (h[1] === 1) { y1 = Math.max(y0 + least, a[1]); }
            E.now = alter(E.now, E.id, function (q) { return again(q, E.now, { text: Object.assign({}, q.text, { box: [x0, y0, x1 - x0, y1 - y0] }) }); });
            show(); place();
        },
        up: function (p) {
            const q = G;
            G = null;
            noLines();
            if (!q) { return; }
            if (q.k === "new") {
                const st = now(), drawn = q.d.moved && q.r && q.r.w > 6 && q.r.h > 6, b = drawn ? [0, 0, q.r.w, q.r.h] : null, x = drawn ? q.r.x : Math.round(p.x), y = drawn ? q.r.y : Math.round(p.y), n = layer("text", { name: freeName(st, T("Layer %1", "").trim()), r: new Raster(4, st.max), text: fresh(st, [1, 0, 0, 1, x, y], b) });
                begin(put(insert(st, n, st.active[st.active.length - 1] || null), { active: [n.id], target: "layer", path: null }), n.id, 0, { fresh: true, mask: mask, op: mask ? opOf({ shiftKey: p.shift, altKey: p.alt }) : "new" });
                E.auto = true;
                return;
            }
            if (q.k === "move" && !q.moved) { end(true); return; }
            focus();
        },
        abort: function () { G = null; noLines(); },
        menu: function () { return E ? [{ label: T("Check All Text"), run: function () { E.a = 0; E.b = find(E.now, E.id).text.s.length; focus(); } }, { sep: 1 }, { label: T("Commit"), run: function () { end(true); } }, { label: T("Cancel"), run: function () { end(false); } }] : null; },
        draw: function (c, s) {
            if (G && G.k === "new" && G.r && G.d.moved) { const a = s(G.r.x, G.r.y), b = s(G.r.x + G.r.w, G.r.y + G.r.h); c.lineWidth = 1; c.strokeStyle = "#fff"; c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); c.setLineDash([4, 4]); c.strokeStyle = "#000"; c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); c.setLineDash([]); return; }
            if (!E) { return; }
            const l = find(E.now, E.id), lay = X.layout(l.text), P = function (q) { const d = toDocOf(l, q); return s(d[0], d[1]); }, a = Math.min(E.a, E.b), b = Math.max(E.a, E.b);
            if (a !== b && !E.hide) { c.save(); c.globalCompositeOperation = "source-over"; c.fillStyle = "rgba(60,130,230,.38)"; X.marks(lay, a, b).forEach(function (q) { c.beginPath(); q.map(P).forEach(function (z, i) { c[i ? "lineTo" : "moveTo"](z[0], z[1]); }); c.closePath(); c.fill(); }); c.restore(); }
            if (!l.text.box) { c.lineWidth = 1; c.strokeStyle = "rgba(120,120,120,.9)"; lay.lines.forEach(function (n) { if (n.out) { return; } const u = P(lay.place(n.x, n.at + (l.text.vert ? 0 : n.size * 0.08))), v = P(lay.place(n.end, n.at + (l.text.vert ? 0 : n.size * 0.08))); c.beginPath(); c.moveTo(u[0], u[1]); c.lineTo(v[0], v[1]); c.stroke(); }); }
            if (a === b && !dark) { const q = X.caret(lay, E.b).map(P); c.lineWidth = 2.6; c.strokeStyle = "rgba(255,255,255,.75)"; c.beginPath(); c.moveTo(q[0][0], q[0][1]); c.lineTo(q[1][0], q[1][1]); c.stroke(); c.lineWidth = 1.2; c.strokeStyle = "#000"; c.stroke(); }
            if (l.text.box) { const q = H8.map(function (h) { const d = boxAt(l, h); return s(d[0], d[1]); }); c.lineWidth = 1; c.strokeStyle = "#777"; c.setLineDash([4, 3]); c.beginPath(); [0, 2, 4, 6].forEach(function (i, n) { c[n ? "lineTo" : "moveTo"](q[i][0], q[i][1]); }); c.closePath(); c.stroke(); c.setLineDash([]); q.forEach(function (z) { knob(c, z[0], z[1]); }); if (lay.lost) { const z = q[4]; c.strokeStyle = "#e02020"; c.beginPath(); c.moveTo(z[0] - 2.5, z[1]); c.lineTo(z[0] + 2.5, z[1]); c.moveTo(z[0], z[1] - 2.5); c.lineTo(z[0], z[1] + 2.5); c.stroke(); } }
        },
        bar: function (b) { bar(b, t); }
    });
    return t;
}
const overBox = function (l, p) { return H8.findIndex(function (h) { const d = boxAt(l, h), s = toScreen(d[0], d[1]); return Math.hypot(s[0] - p.sx, s[1] - p.sy) < 7; }); };
const outside = function (l, p) { const q = toText(l, p.x, p.y), b = grow(area(l), reachOf(14) / scaleOf(l.text)); return q[0] < b.x || q[1] < b.y || q[0] > b.x + b.w || q[1] > b.y + b.h; };
let lastClick = { t: 0, n: 0, x: 0, y: 0 };
function clicks(p) { const t0 = performance.now(), c = lastClick; c.n = t0 - c.t < 400 && Math.hypot(c.x - p.sx, c.y - p.sy) < 5 ? c.n + 1 : 1; c.t = t0; c.x = p.sx; c.y = p.sy; return c.n; }
function word(s, i) { const w = /[\p{L}\p{N}_']/u; let a = i, b = i; while (a > 0 && w.test(s[a - 1])) { a--; } while (b < s.length && w.test(s[b])) { b++; } if (a === b && b < s.length) { b++; } E.a = a; E.b = b; }
typeTool("type", "Horizontal Type Tool", false, false);
typeTool("typev", "Vertical Type Tool", true, false);
typeTool("typemask", "Horizontal Type Mask Tool", false, true);
typeTool("typemaskv", "Vertical Type Mask Tool", true, true);
app.editLayerText = function (l) { setTool("type"); begin(put(now(), { active: [l.id], target: "layer" }), l.id, 0, {}); E.st = E.now = put(now(), { active: [l.id], target: "layer" }); E.a = 0; E.b = l.text.s.length; focus(); emit("opt"); };

/* ---------- options bar and shared controls ---------- */

// the font menu: every family drawn in itself, with a search field
export function fontPicker(width) {
    const name = el("span"), b = el("button.sel.font-btn", { type: "button", title: T("Set the font family"), style: "width:" + (width || 150) + "px" }, name, icon("down"));
    b.addEventListener("click", function () {
        const list = el("div.font-list"), q = el("input.text", { type: "text", placeholder: T("Search") }), was = textNow().run.font, box = el("div.font-pop", q, list);
        const fill = function () {
            clear(list);
            const f = q.value.toLowerCase(), rec = f ? [] : app.prefs.fontRecent.filter(function (n) { return stylesOf(n).length; }), add = function (n) { const e = el("button", { type: "button" }, el("span", n), el("i", { style: "font-family:\"" + n.replace(/["\\]/g, "") + "\"" }, T("Sample"))); if (fontInfo(was).family === n) { e.classList.add("on"); } e.addEventListener("click", function () { closePop(); const i = fontInfo(was); app.prefs.fontRecent = [n].concat(app.prefs.fontRecent.filter(function (z) { return z !== n; })).slice(0, 6); const ps = fontOfFamily(n, i); ready([ps]).then(function () { X.forgetWidths(); changeRuns({ font: ps }, "Set Font"); }); }); list.appendChild(e); };
            rec.forEach(add);
            if (rec.length) { list.appendChild(el("hr")); }
            families().filter(function (n) { return n.toLowerCase().includes(f); }).forEach(add);
            if (canAskAll()) { list.appendChild(el("button.more", { type: "button", onclick: function () { askAll().then(fill).catch(fail); } }, T("Show all fonts of this computer..."))); }
        };
        q.addEventListener("input", fill);
        fill();
        showPop(b, box, function () { if (E) { focus(); } });
        q.focus();
        const o = list.querySelector(".on");
        if (o) { o.scrollIntoView({ block: "center" }); }
    });
    b.fresh = function () { const n = textNow(); name.textContent = n.mixed.font ? "" : fontInfo(n.run.font).family; };
    return b;
}
export function stylePicker(width) {
    const s = select([["", ""]], "", function (v) { changeRuns({ font: v }, "Set Font Style"); }, T("Set the font style"));
    s.style.width = (width || 86) + "px";
    s.fresh = function () { const n = textNow(), i = fontInfo(n.run.font), l = stylesOf(i.family); s.fill(l.length ? l.map(function (q) { return [q.ps, q.style]; }) : [[n.run.font, i.style || "Regular"]]); s.set(n.mixed.font ? "" : n.run.font); };
    return s;
}
export const SIZES = [6, 8, 9, 10, 11, 12, 14, 18, 24, 30, 36, 48, 60, 72];
export function sizeField(width) {
    const f = numField({ value: 12, min: 0.1, max: 1296, digits: 2, unit: "pt", width: width || 62, title: T("Set the font size"), from: function () { return Math.round(textNow().run.size); }, put: function (v) { changeRuns({ size: v }, "Set Font Size", "tsize"); } }), d = iconBtn("down", T("Set the font size"), function () { const g = el("div.pop-list"); SIZES.forEach(function (n) { g.appendChild(el("button", { type: "button", onclick: function () { closePop(); changeRuns({ size: n }, "Set Font Size"); } }, n + " pt")); }); showPop(d, g); }, "slim"), b = el("span.opt-pair", f, d);
    b.fresh = function () { const n = textNow(); if (document.activeElement !== f && document.activeElement !== f.querySelector("input")) { f.set(n.mixed.size ? null : n.run.size); } };
    return b;
}
export const AAS = [["none", "None"], ["sharp", "Sharp"], ["crisp", "Crisp"], ["strong", "Strong"], ["smooth", "Smooth"]];
function bar(b, t) {
    const f = fontPicker(), s = stylePicker(), z = sizeField(), aa = select(AAS.map(function (q) { return [q[0], T(q[1])]; }), "sharp", function (v) { app.editText({ aa: v }, "Anti-Alias"); }, T("Set the anti-aliasing method"));
    b.add(iconBtn("textdir", T("Toggle text orientation"), function () { if (E || textNow().n) { app.editText({ vert: !textNow().vert }, "Text Orientation"); } else { setTool(t.id.endsWith("v") ? t.id.slice(0, -1) : t.id + "v"); } }));
    b.sep();
    b.add(f, s);
    b.sep();
    b.add(el("span.type-size", "T"), z, label("aa"), aa);
    b.sep();
    const al = toggles([["left", "left", T("Left align text")], ["center", "center", T("Center text")], ["right", "rightal", T("Right align text")]], "left", function (v) { app.textPara({ align: v }, "Alignment"); });
    b.add(al);
    b.sep();
    const w = well(app.fg, function (c) { changeRuns({ color: c }, "Set Text Color", "tcolor"); if (!E && !textNow().n) { get().color = c; } }, T("Set the text color"));
    b.add(w, iconBtn("warptext", T("Create warped text"), function () { run("warpText"); }), iconBtn("char", T("Toggle the Character and Paragraph panels"), function () { run("panel:char"); }));
    if (E) { finish(b, function () { end(true); }, function () { end(false); }); }
    b.fresh(function () { const n = textNow(); f.fresh(); s.fresh(); z.fresh(); aa.set(n.aa); al.set(n.mixed.align ? "" : n.para.align.replace(/^j/, "")); w.set(n.run.color || app.fg); });
}
on("color", function (e) { if (e && e.which === "bg") { return; } if (E) { changeRuns({ color: app.fg.slice() }); } else { get().color = null; } });
on("doc", function (e) { if (!e.live && app.tool && /^type/.test(app.tool.id) && !E) { emit("opt"); } });
// a double click on the picture of a type layer, and the commands of the Type menu
app.toggleTextBox = function () {
    const st = now();
    let s = st;
    chosen(st).filter(function (l) { return l.kind === "text"; }).forEach(function (l) {
        const lay = X.layout(l.text), b = lay.box;
        let t = l.text;
        if (t.box) {
            // the lines as they are now become lines of their own
            let q = t;
            const at = lay.lines.filter(function (n) { return !n.last && n.to < t.s.length; }).map(function (n) { return n.to; }).reverse();
            at.forEach(function (i) { q = X.replaceText(q, i, i, "\v"); });
            const c = lay.lines[0], p = lay.place(c.x + (/center/.test(c.para.align) ? c.w / 2 : /right/.test(c.para.align) ? c.w : 0), c.at), o = X.mat(t.m, p[0], p[1]);
            t = Object.assign({}, q, { box: null, m: [t.m[0], t.m[1], t.m[2], t.m[3], o[0], o[1]] });
        } else { t = Object.assign({}, t, { box: [b.x, b.y, Math.ceil(b.w * 1.02), Math.ceil(b.h * 1.05)] }); }
        s = alter(s, l.id, function (z) { return again(z, st, { text: t }); });
    });
    commit(s !== st && lead(s).text && lead(s).text.box ? "Convert to Paragraph Text" : "Convert to Point Text", s);
};
app.updateText = async function () { const st = now(), f = []; walk(st.layers, function (l) { if (l.text) { l.text.runs.forEach(function (r) { f.push(r.font); }); } }); if (!f.length) { return; } await ready(f); X.forgetWidths(); let s = st; walk(st.layers, function (l) { if (l.text) { s = alter(s, l.id, function (q) { return again(q, st, { text: Object.assign({}, q.text) }); }); } }); commit("Update All Text Layers", s); };
app.replaceMissing = async function () {
    const st = now(), gone = new Set();
    walk(st.layers, function (l) { if (l.text) { l.text.runs.forEach(function (r) { if (!fontInfo(r.font).has) { gone.add(r.font); } }); } });
    if (!gone.size) { message("Photo Studio", T("All fonts of this document are available.")); return; }
    const f = first();
    let s = st;
    walk(st.layers, function (l) { if (l.text && l.text.runs.some(function (r) { return gone.has(r.font); })) { s = alter(s, l.id, function (q) { return again(q, st, { text: Object.assign({}, q.text, { runs: q.text.runs.map(function (r) { return gone.has(r.font) ? Object.assign({}, r, { font: f }) : r; }) }) }); }); } });
    commit("Replace All Missing Fonts", s);
    toast(T("Replaced: %1", Array.from(gone).join(", ")));
};
// the outlines of the letters, traced from a large picture of them
app.textToPath = function (to) {
    const st = now(), l = chosen(st).filter(function (q) { return q.kind === "text"; });
    let s = st, all = [];
    l.forEach(function (q) {
        const t = q.text, big = Math.max.apply(null, t.runs.map(function (r) { return r.size; })) * scaleOf(t), b = q.r.bounds();
        if (!b) { return; }
        const k = Math.max(1, Math.min(8, Math.sqrt(2.4e7 / (b.w * b.h)), 900 / big * 2)), r = X.renderText(Object.assign({}, t, { m: t.m.map(function (v) { return v * k; }), aa: "smooth" }), 255), e = r.bounds(), d = r.readRect(e.x, e.y, e.w, e.h), m = new Uint8ClampedArray(e.w * e.h);
        for (let i = 0; i < m.length; i++) { m[i] = d[i * 4 + 3]; }
        const subs = contours(Raster.fromRect(1, 255, e.x, e.y, e.w, e.h, m)).map(function (c) { const p = fit(c, 0.75, 38); p.closed = true; return p; }).filter(function (z) { return z.pts.length > 2; }).map(function (z, i) { return Object.assign(z, { op: i ? "xor" : "add" }); }), real = mapSubs(subs, function (x, y) { return [x / k + q.x, y / k + q.y]; });
        if (to === "path") { all = all.concat(real); } else { s = alter(s, q.id, function (z) { const n = Object.assign({}, z, { kind: "shape" }); delete n.text; return again(n, st, { x: 0, y: 0, shape: { subs: real, fill: { t: "color", c: t.runs[0].color }, fillOn: true, stroke: null } }); }); }
    });
    if (to === "path") { if (all.length) { commit("Create Work Path", addSubs(st, all, true)); } } else { commit("Convert to Shape", s); }
};
