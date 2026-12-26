/*
    Vector Studio - panels: Layers, Artboards, Info, Navigator, History, and
    the window with the state of saving
*/

import { app, on, emit, doc, sel, setSel, toggleSel, commit, T, goHistory, selBox, pref, remove } from "../state.js";
import { el, clear, iconBtn, form, fmt, unit, dragOn, showPop, closePop, numField } from "../ui.js";
import { panel } from "../dock.js";
import { soon } from "../bars.js";
import { thumbOf, paintInto, onPicture } from "../thumb.js";
import { run, CMD } from "../commands.js";
import { stage, toDoc, fitBoard, fitAll, colorOf, zoomTo } from "../stage.js";
import { look } from "../paint.js";
import { icon } from "../icons.js";
import { save, saveAs } from "../files.js";
import { touch, insert, isWithin, usable, clone, walk, addLayer, make, detach, LAYER_COLORS, UNITS } from "../../core/model.js";
import { boxOk } from "../../core/geom.js";
import { textOf } from "../../core/text.js";
import { rgbOf, rgbToCmyk } from "../../core/color.js";

/* ---------- Layers ---------- */

const ROW = 24, opened = new WeakSet();
export function nameOf(n) {
    if (n.name) { return n.name; }
    if (n.type === "text") { return textOf(n).replace(/\s+/g, " ").slice(0, 40) || "<" + T("Type") + ">"; }
    return "<" + T(n.clip ? "Clip Group" : n.type === "path" ? (n.subs.length > 1 ? "Compound Path" : "Path") : { group: "Group", image: "Image", raw: "Artwork", layer: "Layer" }[n.type]) + ">";
}
let marked = null;
panel({
    id: "layers", name: "Layers", icon: "players", on: "sel change tab iso", calm: true,
    menu: function () {
        const none = function () { return !doc(); }, l = function () { return app.tab && app.tab.layer; };
        return [{ label: T("New Layer"), key: "Ctrl+L", off: none, run: function () { run("newLayer"); } }, { label: T("New Sublayer"), off: none, run: subLayer }, { label: T("Duplicate Layer"), off: none, run: function () { const s = l(), c = clone(doc(), s); c.name = nameOf(s) + " " + T("copy"); insert(s._p, c, s._p.children.indexOf(s) + 1); app.tab.layer = c; commit(T("Duplicate Layer")); emit("sel"); } }, { label: T("Layer Options..."), off: none, run: function () { options(l()); } }, { sep: 1 },
            { label: T("Merge All Layers"), off: none, run: function () { const all = doc().root.children.slice(), one = all[0]; all.slice(1).forEach(function (y) { y.children.slice().forEach(function (c) { insert(one, c); }); detach(y); }); app.tab.layer = one; commit(T("Merge All Layers")); emit("sel"); } },
            { label: T("Delete Hidden Layers"), off: none, run: function () { doc().root.children.filter(function (y) { return y.hidden; }).forEach(function (y) { if (doc().root.children.length > 1) { detach(y); } }); setSel(sel()); commit(T("Delete Hidden Layers")); } }];
    },
    build: function (body) {
        const box = el("div.layers"), fill = el("div.layerfill"), count = el("span.grow.small");
        box.appendChild(fill);
        body.appendChild(box);
        body.appendChild(el("div.pfoot", count, iconBtn("clip", T("Make or release a clipping mask"), function () { run(sel().some(function (n) { return n.clip; }) ? "unclip" : "clip"); }), iconBtn("sub", T("New Sublayer"), subLayer), iconBtn("plus", T("New Layer"), function () { run("newLayer"); }), iconBtn("trash", T("Delete"), drop)));
        let rows = [];
        const list = function () {
            rows = [];
            const go = function (l, depth) { for (let i = l.length - 1; i >= 0; i--) { rows.push({ n: l[i], d: depth }); if (l[i].children && opened.has(l[i])) { go(l[i].children, depth + 1); } } };
            if (doc()) { go(doc().root.children, 0); }
        };
        const paint = function () {
            const y0 = Math.max(0, Math.floor(box.scrollTop / ROW) - 3), y1 = Math.min(rows.length, y0 + Math.ceil((box.clientHeight || 300) / ROW) + 6), chosen = new Set(sel());
            clear(fill);
            fill.style.height = rows.length * ROW + "px";
            for (let i = y0; i < y1; i++) { const r = line(rows[i], chosen); r.style.top = i * ROW + "px"; fill.appendChild(r); }
        };
        box.addEventListener("scroll", paint);
        new ResizeObserver(paint).observe(box);
        const line = function (r, chosen) {
            const n = r.n, layer = n.type === "layer", inSel = chosen.has(n), some = inSel || (n.children && Array.from(chosen).some(function (s) { return isWithin(s, n); }));
            const eye = el("button.cell", { type: "button", title: T("Show or hide"), onclick: function (e) { if (e.altKey && layer) { const o = n._p.children.filter(function (y) { return y !== n; }), hide = o.some(function (y) { return !y.hidden; }); o.forEach(function (y) { if (hide) { y.hidden = 1; } else { delete y.hidden; } touch(y); }); } else { flip(n, "hidden"); } setSel(sel().filter(usable)); commit(n.hidden ? T("Hide") : T("Show")); } }, n.hidden ? null : icon("eye", 14)), lock = el("button.cell", { type: "button", title: T("Lock or unlock"), onclick: function () { flip(n, "locked"); setSel(sel().filter(usable)); commit(n.locked ? T("Lock") : T("Unlock")); } }, n.locked ? icon("lock", 13) : null);
            const more = el("button.twist", { type: "button", onclick: function (e) { e.stopPropagation(); if (opened.has(n)) { opened.delete(n); } else { opened.add(n); } show(); } }, n.children && n.children.length ? icon(opened.has(n) ? "down" : "right", 10) : null);
            const name = el("span.lname", nameOf(n)), ring = el("button.ring" + (inSel ? ".on" : "") + (n.fx && n.fx.length ? ".fx" : ""), { type: "button", title: T("Select"), onclick: function (e) { e.stopPropagation(); if (layer) { const l = n.children.filter(usable); setSel(e.shiftKey ? sel().concat(l) : l); } else if (usable(n)) { if (e.shiftKey) { toggleSel(n); } else { setSel([n]); } } } });
            const dotE = el("i.lsel", { style: some ? "background:" + colorOf(n) : "" }), pic = thumbOf(n, 20, 20), e = el("div.lrow" + (layer ? ".layer" : "") + ((layer ? app.tab.layer === n : false) || marked === n ? ".cur" : "") + (inSel ? ".sel" : ""), eye, lock, el("i.lcolor", { style: "background:" + colorOf(n) }), el("span", { style: "width:" + r.d * 12 + "px" }), more, pic, name, ring, dotE);
            e._n = n;
            e.addEventListener("dblclick", function (ev) { if (ev.target.closest("button")) { return; } if (ev.target === name) { rename(name, n); } else { options(n); } });
            e.addEventListener("pointerdown", function (ev) { if (ev.button || ev.target.closest("button,input")) { return; } dragRow(ev, n, function () { marked = layer ? null : n; if (layer) { app.tab.layer = n; } else { app.tab.layer = up(n) || app.tab.layer; } paint(); }); });
            return e;
        };
        const up = function (n) { while (n && n.type !== "layer") { n = n._p; } return n; };
        const dragRow = function (ev, n, click) {
            const y = ev.clientY, mark = el("div.lmark");
            let on2 = false, to = null;
            const mv = function (e) {
                if (!on2) { if (Math.abs(e.clientY - y) < 5) { return; } on2 = true; fill.appendChild(mark); }
                const b = box.getBoundingClientRect(), f = (e.clientY - b.top + box.scrollTop) / ROW, i = Math.max(0, Math.min(rows.length - 1, Math.floor(f))), r = rows[i], part = f - i;
                if (e.clientY < b.top + 12) { box.scrollTop -= 8; } else if (e.clientY > b.bottom - 12) { box.scrollTop += 8; }
                if (!r) { return; }
                const into = r.n.children && (n.type !== "layer" || r.n.type === "layer") && part > 0.25 && part < 0.75 && !(n.type === "layer" && r.n._p === doc().root && part < 0.35);
                to = into ? { p: r.n, at: r.n.children.length } : { p: r.n._p, at: r.n._p.children.indexOf(r.n) + (part < 0.5 ? 1 : 0) };
                // layers stay between layers, and nothing goes into itself
                if (isWithin(to.p, n) || to.p === n || (n.type !== "layer" && to.p.type === "root") || (n.type === "layer" && to.p.type === "group")) { to = null; }
                mark.style.display = to ? "" : "none";
                mark.className = "lmark" + (into ? " in" : "");
                mark.style.top = (into ? i : i + (part < 0.5 ? 0 : 1)) * ROW + "px";
            };
            const done = function (e) {
                removeEventListener("pointermove", mv); removeEventListener("pointerup", done); mark.remove();
                if (!on2) { click(); return; }
                if (!to) { return; }
                const same = to.p === n._p, was = n._p.children.indexOf(n);
                if (e.altKey) { insert(to.p, clone(doc(), n), to.at); } else { const old = n._p; insert(to.p, n, same && was < to.at ? to.at - 1 : to.at); if (old.type === "group" && !old.children.length) { remove(old); } }
                setSel(sel());
                commit(T("Arrange"));
            };
            addEventListener("pointermove", mv);
            addEventListener("pointerup", done);
        };
        const show = function () { list(); paint(); if (doc()) { count.textContent = T("Layers: %1", doc().root.children.length); } };
        onPicture(function () { soon(paint); });
        return show;
    }
});
function flip(n, k) { if (n[k]) { delete n[k]; } else { n[k] = 1; } touch(n); }
function rename(span, n) {
    const f = el("input.field", { type: "text", value: nameOf(n) });
    let over = false;
    const done = function (ok) { if (over) { return; } over = true; if (ok && f.value.trim() && f.value !== nameOf(n)) { n.name = f.value.trim().slice(0, 200); touch(n); commit(T("Rename")); } emit("sel"); };
    f.addEventListener("blur", function () { done(true); });
    f.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") { done(true); } if (e.key === "Escape") { done(false); } });
    clear(span).appendChild(f);
    f.focus();
    f.select();
}
function options(n) {
    if (!n) { return; }
    const f = [{ key: "name", label: T("Name"), type: "text", value: nameOf(n) }];
    if (n.type === "layer") { f.push({ key: "color", label: T("Color"), type: "color", value: n.color || LAYER_COLORS[0] }); }
    form(n.type === "layer" ? T("Layer Options") : T("Options"), f.concat([{ key: "show", label: T("Show"), type: "check", value: !n.hidden }, { key: "lock", label: T("Lock"), type: "check", value: !!n.locked }]), function (v) {
        if (v.name.trim() && v.name !== nameOf(n)) { n.name = v.name.trim(); }
        if (v.color) { n.color = v.color; }
        if (v.show) { delete n.hidden; } else { n.hidden = 1; }
        if (v.lock) { n.locked = 1; } else { delete n.locked; }
        touch(n);
        setSel(sel().filter(usable));
        commit(T("Layer Options"));
    });
}
function subLayer() { if (!doc()) { return; } const p = app.tab.layer && app.tab.layer._p ? app.tab.layer : doc().root.children[0], l = make(doc(), "layer", { name: T("Sublayer"), color: LAYER_COLORS[doc().nextId % LAYER_COLORS.length] }); insert(p, l); opened.add(p); app.tab.layer = l; commit(T("New Sublayer")); emit("sel"); }
function drop() {
    if (!doc()) { return; }
    if (marked && marked._p) { const m = marked; marked = null; remove(m); setSel(sel()); commit(T("Delete")); return; }
    if (sel().length) { run("clear"); return; }
    const l = app.tab.layer;
    if (l && l._p) { detach(l); if (!doc().root.children.length) { addLayer(doc()); } app.tab.layer = doc().root.children[doc().root.children.length - 1]; commit(T("Delete Layer")); emit("sel"); }
}
on("sel tab", function () { if (marked && !marked._p) { marked = null; } });

/* ---------- Artboards ---------- */

panel({
    id: "boards", name: "Artboards", icon: "pboards", on: "board change tab", calm: true,
    menu: function () { return ["newBoard", "delBoard", "arrangeBoards", "fitBoardArt", "fitBoardSel"].map(function (k) { return { label: T(CMD[k].label), off: CMD[k].off, run: function () { run(k); } }; }); },
    build: function (body) {
        const list = el("div.boardlist");
        body.appendChild(list);
        const move = function (d) { return function () { const l = doc() && doc().artboards, i = app.tab && app.tab.board; if (l && i + d >= 0 && i + d < l.length) { const a = l[i]; l[i] = l[i + d]; l[i + d] = a; app.tab.board = i + d; commit(T("Arrange")); emit("board"); } }; };
        body.appendChild(el("div.pfoot", el("span.grow"), iconBtn("up", T("Move Up"), move(-1)), iconBtn("downa", T("Move Down"), move(1)), iconBtn("plus", T("New Artboard"), function () { run("newBoard"); }), iconBtn("trash", T("Delete Artboard"), function () { run("delBoard"); })));
        return function () {
            clear(list);
            (doc() ? doc().artboards : []).forEach(function (a, i) {
                const name = el("span.lname", a.name), r = el("div.lrow" + (i === app.tab.board ? ".cur" : ""), el("span.num", String(i + 1)), name, el("span.small", fmt(a.w / UNITS[unit()], 1) + " \u00d7 " + fmt(a.h / UNITS[unit()], 1)));
                r.addEventListener("click", function () { app.tab.board = i; emit("board"); });
                r.addEventListener("dblclick", function (e) {
                    if (e.target !== name) { fitBoard(i); return; }
                    form(T("Artboard Options"), [{ key: "name", label: T("Name"), type: "text", value: a.name }, { key: "w", label: T("Width"), type: "len", value: a.w, min: 1 }, { key: "h", label: T("Height"), type: "len", value: a.h, min: 1 }], function (v) { a.name = v.name.trim() || a.name; a.w = v.w; a.h = v.h; commit(T("Edit Artboard")); emit("board"); });
                });
                list.appendChild(r);
            });
        };
    }
});

/* ---------- Info ---------- */

let spot = null;
on("pointer", function (e) { spot = e && e.x !== undefined ? e : null; emit("spot"); });
panel({
    id: "info", name: "Info", icon: "pinfo", on: "spot sel change measure tab",
    build: function (body) {
        const c = {}, cell = function (k, l) { c[k] = el("b"); return el("div.info", el("span", l), c[k]); };
        body.appendChild(el("div.infogrid", cell("x", "X:"), cell("w", T("W:")), cell("y", "Y:"), cell("h", T("H:")), cell("d", "D:"), cell("a", "\u2220")));
        body.appendChild(el("div.infogrid.wide", cell("fill", T("Fill") + ":"), cell("stroke", T("Stroke") + ":")));
        const more = el("p.note");
        body.appendChild(more);
        const len = function (v) { return fmt(v / UNITS[unit()], 3) + " " + unit(); }, paintText = function (p, m) { return m ? T("Mixed") : !p ? T("None") : p.t !== "solid" ? T("Gradient") : p.c.toUpperCase() + "  " + rgbToCmyk.apply(null, rgbOf(p.c)).map(Math.round).join(" "); };
        return function () {
            const a = doc() && doc().artboards[app.tab.board], b = doc() ? selBox(false) : null, m = app.measure, l = look();
            c.x.textContent = spot && a ? len(spot.x - a.x) : ""; c.y.textContent = spot && a ? len(spot.y - a.y) : "";
            const w = m ? Math.abs(m.b.x - m.a.x) : boxOk(b) ? b.x1 - b.x0 : null, h = m ? Math.abs(m.b.y - m.a.y) : boxOk(b) ? b.y1 - b.y0 : null;
            c.w.textContent = w === null ? "" : len(w); c.h.textContent = h === null ? "" : len(h);
            c.d.textContent = m ? len(Math.hypot(m.b.x - m.a.x, m.b.y - m.a.y)) : ""; c.a.textContent = m ? fmt(-Math.atan2(m.b.y - m.a.y, m.b.x - m.a.x) * 180 / Math.PI, 2) + "\u00b0" : "";
            c.fill.textContent = paintText(l.fill, l.mixed.fill); c.stroke.textContent = paintText(l.stroke, l.mixed.stroke);
            let n = 0, pts = 0;
            sel().forEach(function (s) { walk(s, function (q) { if (!q.children) { n++; if (q.subs) { q.subs.forEach(function (u) { pts += u.pts.length; }); } } return true; }); });
            more.textContent = n ? T("Objects: %1, anchor points: %2", n, pts) : "";
        };
    }
});

/* ---------- Navigator ---------- */

panel({
    id: "nav", name: "Navigator", icon: "pnav", on: "view change tab", calm: true,
    build: function (body) {
        const cv = el("canvas.navpic"), frame = el("div.navframe"), box = el("div.nav", cv, frame), z = numField({ min: 3.13, max: 64000, unit: "%", width: 60, digits: 1, put: function (v) { zoomTo(v / 100); } });
        const s = el("input.slider", { type: "range", min: "-5", max: "6", step: "any", oninput: function () { if (app.tab) { zoomTo(Math.pow(2, parseFloat(this.value))); } } });
        body.appendChild(box);
        body.appendChild(el("div.prow", z, s, iconBtn("fit", T("Fit Artboard in Window"), function () { fitBoard(); }), iconBtn("screen", T("Fit All in Window"), fitAll)));
        let at = null, timer = 0, last = null;
        const draw = function () { timer = 0; const d = doc(); if (!d || !cv.isConnected) { return; } const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; d.artboards.forEach(function (a) { b.x0 = Math.min(b.x0, a.x); b.y0 = Math.min(b.y0, a.y); b.x1 = Math.max(b.x1, a.x + a.w); b.y1 = Math.max(b.y1, a.y + a.h); }); at = paintInto(cv, d.root.children, b, function (c) { c.fillStyle = "#fff"; d.artboards.forEach(function (a) { c.fillRect(a.x, a.y, a.w, a.h); }); }, 6); place(); };
        const place = function () { const v = app.tab && app.tab.view; frame.style.display = v && at ? "" : "none"; if (!v || !at) { return; } const a = toDoc(0, 0), b = toDoc(stage.w, stage.h); Object.assign(frame.style, { left: a.x * at.z + at.x + "px", top: a.y * at.z + at.y + "px", width: (b.x - a.x) * at.z + "px", height: (b.y - a.y) * at.z + "px" }); };
        dragOn(box, function (e) { if (!at || !app.tab) { return; } const r = box.getBoundingClientRect(), x = (e.clientX - r.left - at.x) / at.z, y = (e.clientY - r.top - at.y) / at.z, v = app.tab.view; v.x = stage.w / 2 - x * v.z; v.y = stage.h / 2 - y * v.z; emit("view"); });
        return function () { const v = app.tab && app.tab.view, key = app.tab && app.tab.hist.items[app.tab.hist.at].snap; z.set(v ? v.z * 100 : null); if (v) { s.value = Math.log2(v.z); } if (key !== last || !at) { last = key; clearTimeout(timer); timer = setTimeout(draw, 200); } place(); };
    }
});

/* ---------- History ---------- */

panel({
    id: "hist", name: "History", icon: "phist", on: "change tab file", calm: true,
    build: function (body) {
        const list = el("div.histlist");
        body.appendChild(list);
        return function () { clear(list); const h = app.tab && app.tab.hist; if (!h) { return; } h.items.forEach(function (i, k) { list.appendChild(el("div.lrow" + (k === h.at ? ".cur" : "") + (k > h.at ? ".later" : ""), { onclick: function () { goHistory(k); } }, el("span.lname", T(i.label)))); }); const c = list.querySelector(".cur"); if (c) { c.scrollIntoView({ block: "nearest" }); } };
    }
});

/* ---------- the state of saving ---------- */

app.savePop = function (anchor) {
    const t = app.tab, s = app.saving, ago = function (time) { const m = Math.round((Date.now() - time) / 60000); return m < 1 ? T("just now") : T("%1 min ago", m); };
    showPop(anchor, el("div.savepop",
        el("b", t.file.name), el("small", t.file.path || T("Not saved in ArozOS yet")),
        el("p", s.error ? s.error.text : t.hist.dirty ? T("There are unsaved changes.") : T("All changes are saved.")), t.saved ? el("p", T("Last saved: %1", ago(t.saved))) : null,
        el("p.note", !app.prefs.autosave ? T("Automatic saving is off.") : t.file.path && t.file.native ? T("This file is saved automatically while you work.") : T("A recovery copy is kept in this browser until the file is saved.")),
        el("label.check", el("input", { type: "checkbox", checked: app.prefs.autosave, onchange: function () { pref("autosave", this.checked); } }), el("span", T("Save automatically"))),
        el("div.dialog-buttons", el("button.btn", { type: "button", onclick: function () { closePop(); saveAs(); } }, T("Save As...")), el("button.btn.main", { type: "button", onclick: function () { closePop(); save(); } }, T("Save")))));
};

