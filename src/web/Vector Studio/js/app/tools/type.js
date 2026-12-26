/*
    Vector Studio - type tools

    The keyboard goes to a hidden text field that holds the same text, so
    input methods, selection keys and the clipboard behave as everywhere
    else. app.typing is { node, a, b }: the text being edited and the caret
    (b) with the other end of the selection (a).
*/

import { app, on, emit, sel, setSel, live, commit, T, add, create, remove, doc, undo, redo } from "../state.js";
import { stage, toScreen, px, hit, lineTo, overlay, repaint, dragging } from "../stage.js";
import { el, message } from "../ui.js";
import { cursor } from "../icons.js";
import * as snap from "../snap.js";
import { touch, find, bounds } from "../../core/model.js";
import { apply, inv, nearestOnSubs, segsOf, segLength, cloneSubs, inBox } from "../../core/geom.js";
import { solid } from "../../core/color.js";
import { STYLE, textOf, replaceText, styleRange, layoutText, caretAt, indexAt, rangeBoxes, styleAt } from "../../core/text.js";
import { tool, setTool } from "./kit.js";

let field = null, blink = 0, timer = 0, want = null, press = null, box = null;

function ensureField() {
    if (field) { return; }
    field = el("textarea.type-input", { spellcheck: "false", autocapitalize: "off", autocomplete: "off", tabindex: "-1", "aria-label": T("Text") });
    stage.pane.appendChild(field);
    field.addEventListener("input", takeInput);
    field.addEventListener("keydown", keydown);
    document.addEventListener("selectionchange", function () { if (document.activeElement === field && app.typing) { fromField(); } });
    field.addEventListener("select", fromField);
    field.addEventListener("blur", function () { repaint(); });
}
function fromField() {
    const t = app.typing;
    if (!t || field.value !== textOf(t.node)) { return; }
    const s = field.selectionStart, e = field.selectionEnd, back = field.selectionDirection === "backward", a = back ? e : s, b = back ? s : e;
    if (a === t.a && b === t.b) { return; }
    t.a = a;
    t.b = b;
    app.typeNext = null;
    seen();
}
function seen() { blink = Date.now(); place(); emit("type"); emit("paint"); repaint(); }

// type inserted into the field goes into the drawing: only the changed middle is replaced
function takeInput() {
    const t = app.typing;
    if (!t) { return; }
    const old = textOf(t.node), now = field.value.replace(/\r\n?/g, "\n");
    let a = 0, z = 0;
    const lim = Math.min(old.length, now.length);
    while (a < lim && old[a] === now[a]) { a++; }
    while (z < lim - a && old[old.length - 1 - z] === now[now.length - 1 - z]) { z++; }
    const text = now.slice(a, now.length - z);
    replaceText(t.node, a, old.length - z, text);
    if (app.typeNext && text) { const s = Object.assign({}, app.typeNext); delete s.align; styleRange(t.node, a, a + text.length, s); }
    if (text) { app.typeNext = null; }
    if (field.value !== now) { field.value = now; }
    t.a = field.selectionStart;
    t.b = field.selectionEnd;
    touch(t.node);
    t.dirty = true;
    live();
    seen();
    clearTimeout(timer);
    timer = setTimeout(save, 900);
}
function save() { clearTimeout(timer); const t = app.typing; if (t && t.dirty) { t.dirty = false; commit(T("Typing")); } }

function setRange(a, b) {
    const t = app.typing;
    t.a = a;
    t.b = b;
    field.setSelectionRange(Math.min(a, b), Math.max(a, b), b < a ? "backward" : "forward");
    app.typeNext = null;
    seen();
}
// keep the field at the caret, so that input method windows open there
function place() {
    const t = app.typing;
    if (!t) { return; }
    const c = caretAt(t.node, t.b), p = apply(t.node.m, c.x, c.y), s = toScreen(p.x, p.y);
    field.style.left = Math.max(0, Math.min(stage.w - 4, s.x)) + "px";
    field.style.top = Math.max(0, Math.min(stage.h - 20, s.y)) + "px";
}

function moveLine(dir, more) {
    const t = app.typing, lay = layoutText(t.node), c = caretAt(t.node, t.b);
    if (want === null) { want = c.x; }
    if (!lay.lines.length) { const n = Math.max(0, Math.min(textOf(t.node).length, t.b + dir)); setRange(more ? t.a : n, n); return; }
    const i = c.line + dir, keep = want;
    const n = i < 0 ? 0 : i >= lay.lines.length ? textOf(t.node).length : indexAt(t.node, want, lay.lines[i].y);
    setRange(more ? t.a : n, n);
    want = keep;
}
function keydown(e) {
    const t = app.typing;
    e.stopPropagation();
    if (!t || e.isComposing) { return; }
    const ctrl = e.ctrlKey || e.metaKey, k = e.key;
    if (k !== "ArrowUp" && k !== "ArrowDown") { want = null; }
    if (k === "Escape" || (ctrl && k === "Enter")) { e.preventDefault(); const n = t.node; stop(); setTool("select"); if (n._p) { setSel([n]); } return; }
    if ((k === "ArrowUp" || k === "ArrowDown") && !ctrl) { e.preventDefault(); if (e.altKey) { step({ lead: k === "ArrowUp" ? -1 : 1 }); return; } moveLine(k === "ArrowUp" ? -1 : 1, e.shiftKey); return; }
    if (e.altKey && (k === "ArrowLeft" || k === "ArrowRight") && t.a !== t.b) { e.preventDefault(); step({ track: k === "ArrowLeft" ? -20 : 20 }); return; }
    if ((k === "Home" || k === "End") && !ctrl) {
        const lay = layoutText(t.node), l = lay.lines[caretAt(t.node, t.b).line];
        if (l) { e.preventDefault(); const n = k === "Home" ? l.start : l.end; setRange(e.shiftKey ? t.a : n, n); }
        return;
    }
    if (ctrl && !e.altKey && (k === "z" || k === "Z" || k === "y")) { e.preventDefault(); save(); if (k === "z" && !e.shiftKey) { undo(); } else { redo(); } return; }
    if (ctrl && e.shiftKey && (k === ">" || k === "." || k === "<" || k === ",")) { e.preventDefault(); step({ size: k === ">" || k === "." ? 2 : -2 }); return; }
    if (ctrl && /^[sn0123456789=+-]$/i.test(k)) { save(); app.hotkey(e); }
}
function step(d) {
    const t = app.typing, k = Object.keys(d)[0], a = Math.min(t.a, t.b), b = Math.max(t.a, t.b), st = styleAt(t.node, a + 1), v = {};
    v[k] = k === "size" ? Math.max(1, st.size + d.size) : k === "lead" ? Math.max(1, (st.lead || st.size * 1.2) + d.lead) : st.track + d.track;
    styleRange(t.node, a === b ? 0 : a, a === b ? textOf(t.node).length : b, v);
    touch(t.node);
    commit(T("Character"));
    seen();
}

function begin(n, a, b) {
    ensureField();
    if (app.typing && app.typing.node !== n) { stop(); }
    app.typing = { node: n, a: a, b: b === undefined ? a : b, dirty: false };
    setSel([n]);
    field.value = textOf(n);
    field.focus({ preventScroll: true });
    setRange(app.typing.a, app.typing.b);
}
export function stop() {
    const t = app.typing;
    if (!t) { return; }
    save();
    app.typing = null;
    app.typeNext = null;
    if (field) { field.blur(); field.value = ""; }
    if (t.node._p && !textOf(t.node)) { remove(t.node); setSel([]); commit(T("Type")); }
    emit("type");
    emit("paint");
    repaint();
}
// undo changes the text under the caret, or takes it away
on("change", function (e) {
    const t = app.typing;
    if (!e.undo || !t) { return; }
    const n = find(doc(), t.node.id);
    if (!n || n.type !== "text") { app.typing = null; if (field) { field.blur(); } emit("type"); return; }
    t.node = n;
    field.value = textOf(n);
    const end = field.value.length;
    setSel([n]);
    setRange(Math.min(t.a, end), Math.min(t.b, end));
});
on("tab", function () { if (app.typing) { app.typing = null; if (field) { field.blur(); } } });
on("view", place);
setInterval(function () { if (app.typing && !dragging()) { repaint(); } }, 500);

export function newStyle() {
    const s = Object.assign({}, STYLE, { font: app.prefs.font, size: app.prefs.fontSize }, app.typeNext);
    delete s.align;
    return s;
}
export function textAt(ev, tol) {
    if (app.typing && app.typing.node._p) { const b = bounds(app.typing.node); if (inBox(b, ev.x, ev.y, px(4))) { return app.typing.node; } }
    const n = hit(ev.x, ev.y, tol || px(3));
    if (n && n.type === "text") { return n; }
    // inside the frame of selected area type
    return sel().find(function (s) { return s.type === "text" && s.kind === "area" && inBox(bounds(s), ev.x, ev.y, 0); }) || null;
}
function localIndex(n, ev) { const i = inv(n.m); if (!i) { return 0; } const p = apply(i, ev.x, ev.y); return indexAt(n, p.x, p.y); }
function word(text, i) {
    const w = /[\p{L}\p{N}_'\u2019]/u;
    let a = i, b = i;
    while (a > 0 && w.test(text[a - 1])) { a--; }
    while (b < text.length && w.test(text[b])) { b++; }
    if (a === b && b < text.length) { b++; }
    return [a, b];
}

function fresh(kind, m, o) {
    const n = create("text", Object.assign({ kind: kind, m: m, align: (app.typeNext && app.typeNext.align) || "left", style: newStyle(), runs: [{ t: "" }], fill: app.paint.fill || app.paint.stroke || solid("#000000"), stroke: null, sw: 1 }, o));
    if (n.fill.t !== "solid") { n.fill = solid("#000000"); }
    return n;
}

const base = {
    edit: function (n, ev) { const i = ev ? localIndex(n, ev) : textOf(n).length; begin(n, i); },
    enter: function () {
        // type starts as black without a stroke
        if (!sel().length) { app.paint.fill = solid("#000000"); app.paint.stroke = null; emit("paint"); }
    },
    leave: function () { stop(); box = null; press = null; },
    down: function (ev) {
        press = null;
        box = null;
        this.taken = !!this.special && this.special(ev);
        if (this.taken) { return; }
        const n = textAt(ev);
        if (n) {
            const i = localIndex(n, ev);
            if (ev.shift && app.typing && app.typing.node === n) { setRange(app.typing.a, i); } else { begin(n, i); }
            press = { n: n, a: app.typing.a };
            ev.raw.preventDefault();
        } else { snap.begin([]); }
    },
    drag: function (ev) {
        if (press) { if (app.typing) { setRange(press.a, localIndex(press.n, ev)); } return; }
        if (this.taken) { return; }
        const p = snap.point(ev.x, ev.y);
        box = { x0: Math.min(ev.from.x, p.x), y0: Math.min(ev.from.y, p.y), x1: Math.max(ev.from.x, p.x), y1: Math.max(ev.from.y, p.y) };
    },
    drop: function () {
        snap.end();
        if (press || !box) { press = null; refocus(); return; }
        const b = box;
        box = null;
        if (b.x1 - b.x0 < px(6) || b.y1 - b.y0 < px(6)) { return; }
        stop();
        begin(add(fresh("area", [1, 0, 0, 1, b.x0, b.y0], { w: b.x1 - b.x0, h: b.y1 - b.y0 })), 0);
        live();
    },
    click: function (ev) {
        snap.end();
        if (press) { press = null; refocus(); return; }
        if (this.taken) { return; }
        if (this.hint && !app.typing) { this.hint(); return; }
        // the first click beside the text ends editing, the next one starts a new text
        if (app.typing) { stop(); setSel([]); return; }
        begin(add(fresh("point", [1, 0, 0, 1, ev.x, ev.y])), 0);
        live();
    },
    dbl: function (ev) {
        const n = textAt(ev);
        if (!n) { return; }
        const t = textOf(n), i = localIndex(n, ev), now = Date.now();
        // a third click within the time takes the paragraph
        if (this.third && now - this.third < 500) { const a = t.lastIndexOf("\n", i - 1) + 1, z = t.indexOf("\n", i); begin(n, a, z < 0 ? t.length : z); } else { const w = word(t, i); begin(n, w[0], w[1]); }
        this.third = now;
    },
    cancel: function () { box = null; press = null; return false; },
    press: function (e) {
        // Enter on a selected text edits it
        if (e.key === "Enter" && !app.typing && sel().length === 1 && sel()[0].type === "text") { begin(sel()[0], 0, textOf(sel()[0]).length); return true; }
        return false;
    },
    pointer: function (ev) { return ev && app.tab && textAt(ev) ? "text" : this.cursor; },
    draw: function (c) {
        snap.draw();
        if (box) { const a = toScreen(box.x0, box.y0), b = toScreen(box.x1, box.y1); c.strokeStyle = "#4f80ff"; c.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, b.x - a.x, b.y - a.y); }
        drawTyping(c);
    }
};
function refocus() { if (app.typing) { field.focus({ preventScroll: true }); } }

export function drawTyping(c) {
    const t = app.typing;
    if (!t || !t.node._p) { return; }
    const m = t.node.m, at = function (x, y) { const p = apply(m, x, y); return toScreen(p.x, p.y); };
    if (t.a !== t.b) {
        c.fillStyle = "rgba(61,142,230,.35)";
        rangeBoxes(t.node, Math.min(t.a, t.b), Math.max(t.a, t.b)).forEach(function (r) {
            const q = [[0, -r.asc], [r.w, -r.asc], [r.w, r.desc], [0, r.desc]].map(function (k) { return at(r.x + r.tx * k[0] - r.ty * k[1], r.y + r.ty * k[0] + r.tx * k[1]); });
            c.beginPath();
            q.forEach(function (p, i) { if (i) { c.lineTo(p.x, p.y); } else { c.moveTo(p.x, p.y); } });
            c.fill();
        });
    }
    if (((Date.now() - blink) % 1000) < 530) {
        const k = caretAt(t.node, t.b), a = at(k.x + k.ty * k.asc, k.y - k.tx * k.asc), b = at(k.x - k.ty * k.desc, k.y + k.tx * k.desc);
        lineTo(a, b, "#000", null, 3);
        lineTo(a, b, "#fff", null, 1);
    }
}
// a red mark where type does not fit
stage.draws.push(function () {
    sel().forEach(function (n) {
        if (n.type !== "text" || !layoutText(n).over) { return; }
        const b = bounds(n), p = toScreen(b.x1, b.y1), c = overlay();
        c.fillStyle = "#fff"; c.strokeStyle = "#e02020"; c.lineWidth = 1;
        c.fillRect(p.x - 5, p.y - 12, 10, 10); c.strokeRect(p.x - 4.5, p.y - 11.5, 9, 9);
        c.beginPath(); c.moveTo(p.x, p.y - 9.5); c.lineTo(p.x, p.y - 4.5); c.moveTo(p.x - 2.5, p.y - 7); c.lineTo(p.x + 2.5, p.y - 7); c.stroke();
    });
});

tool(Object.assign({}, base, { id: "type", name: "Type Tool", icon: "type", key: "T", cursor: "text" }));

function closedAt(ev) { const n = hit(ev.x, ev.y, px(5)); return n && n.type === "path" ? n : null; }
tool(Object.assign({}, base, {
    id: "areatype", name: "Area Type Tool", icon: "areatype", key: "", cursor: cursor("areatype", 10, 10),
    hint: function () { message(T("Area Type"), T("Drag a frame, or click on the outline of a path to turn it into a text area.")); },
    special: function (ev) {
        if (textAt(ev)) { return false; }
        const n = closedAt(ev);
        if (!n) { return false; }
        const b = bounds(n), t = fresh("area", [1, 0, 0, 1, b.x0, b.y0], { w: b.x1 - b.x0, h: b.y1 - b.y0 });
        add(t, n._p, n._p.children.indexOf(n));
        remove(n);
        begin(t, 0);
        live();
        return true;
    }
}));
tool(Object.assign({}, base, {
    id: "pathtype", name: "Type on a Path Tool", icon: "pathtype", key: "", cursor: cursor("pathtype", 10, 14),
    special: function (ev) {
        if (textAt(ev)) { return false; }
        const n = closedAt(ev);
        if (!n) { message(T("Type on a Path"), T("Click on the outline of a path to write along it.")); return true; }
        const q = nearestOnSubs(n.subs, ev.x, ev.y) || { sub: 0, seg: 0, t: 0 }, s = n.subs[q.sub], g = segsOf(s);
        let off = 0;
        for (let i = 0; i < q.seg; i++) { off += segLength(g[i]); }
        off += segLength(g[q.seg], 0, q.t);
        const t = fresh("path", [1, 0, 0, 1, 0, 0], { path: cloneSubs([s]), off: off });
        add(t, n._p, n._p.children.indexOf(n));
        remove(n);
        begin(t, 0);
        live();
        return true;
    }
}));

