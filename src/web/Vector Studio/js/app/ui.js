/*
    Vector Studio - building blocks of the interface: elements, menus,
    dialogs, messages, number fields and drop downs. Text always enters the
    page as text, never as markup.
*/

import { app, T, on } from "./state.js";
import { UNITS } from "../core/model.js";
import { icon } from "./icons.js";

// el("div.name", { attrs, on... }, child, ...)
export function el(spec, props) {
    const m = spec.split("."), e = document.createElement(m[0] || "div");
    if (m.length > 1) { e.className = m.slice(1).join(" "); }
    let from = 1;
    if (props && typeof props === "object" && !(props instanceof Node) && !Array.isArray(props)) {
        from = 2;
        Object.keys(props).forEach(function (k) {
            const v = props[k];
            if (v === undefined || v === null || v === false) { return; }
            if (k.slice(0, 2) === "on" && typeof v === "function") { e.addEventListener(k.slice(2), v); }
            else if (k === "style") { e.style.cssText = v; }
            else if (k in e && k !== "list" && typeof v !== "string") { e[k] = v; }
            else if (k === "value") { e.value = v; }
            else { e.setAttribute(k, v === true ? "" : v); }
        });
    }
    const put = function (c) {
        if (c === null || c === undefined || c === false) { return; }
        if (Array.isArray(c)) { c.forEach(put); return; }
        e.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    };
    for (let i = from; i < arguments.length; i++) { put(arguments[i]); }
    return e;
}
export function clear(e) { while (e.firstChild) { e.removeChild(e.firstChild); } return e; }

/* ---------- messages ---------- */

export function toast(text, bad) {
    const host = document.getElementById("toasts"), t = el("div.toast" + (bad ? ".bad" : ""), text);
    host.appendChild(t);
    setTimeout(function () { t.classList.add("gone"); setTimeout(function () { t.remove(); }, 300); }, bad ? 6000 : 2600);
}
let busyEl = null;
export function busy(text) {
    if (!text) { if (busyEl) { busyEl.remove(); busyEl = null; } return; }
    if (!busyEl) { busyEl = el("div.busy", el("span.spin"), el("span.busy-text")); document.body.appendChild(busyEl); }
    busyEl.lastChild.textContent = text;
}

/* ---------- menus ---------- */

let open = null;
export function closeMenus() { if (open) { open.remove(); open = null; document.querySelectorAll(".menu-root.open").forEach(function (r) { r.classList.remove("open"); }); } }
export function menuOpen() { return !!open; }

/*
    items: { label, key, run, off, on, items, sep, icon }; label is shown as
    it is, so translate it first. off and on may be functions.
*/
function menuBox(items, done) {
    const box = el("div.menu");
    const val = function (v) { return typeof v === "function" ? v() : v; };
    items.forEach(function (i) {
        if (!i) { return; }
        if (i.sep) { if (box.lastChild && !box.lastChild.classList.contains("menu-sep")) { box.appendChild(el("div.menu-sep")); } return; }
        const off = val(i.off), marked = val(i.on);
        const row = el("div.menu-item" + (off ? ".off" : "") + (i.head ? ".head" : ""), { role: "menuitem" },
            el("span.menu-mark", marked ? "\u2713" : ""), i.icon ? icon(i.icon) : null, el("span.menu-label", val(i.label)), i.key ? el("span.menu-key", i.key) : null, i.items ? el("span.menu-more", "\u25B8") : null);
        box.appendChild(row);
        row.addEventListener("mouseenter", function () {
            box.querySelectorAll(":scope > .menu-item.open").forEach(function (o) { if (o !== row) { o.classList.remove("open"); const m = o.querySelector(".menu"); if (m) { m.remove(); } } });
            if (i.items && !off && !row.classList.contains("open")) {
                row.classList.add("open");
                const sub = menuBox(val(i.items), done);
                row.appendChild(sub);
                const r = row.getBoundingClientRect(), s = sub.getBoundingClientRect();
                sub.style.left = r.right + s.width > innerWidth ? -s.width + 4 + "px" : r.width - 2 + "px";
                sub.style.top = Math.min(-5, innerHeight - 6 - r.top - s.height) + "px";
            }
        });
        if (!i.items && !off && !i.head) { row.addEventListener("click", function (e) { e.stopPropagation(); done(); i.run(); }); }
    });
    if (box.lastChild && box.lastChild.classList.contains("menu-sep")) { box.lastChild.remove(); }
    box.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    box.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    return box;
}
export function showMenu(items, x, y, anchor) {
    closeMenus();
    const m = menuBox(items, closeMenus);
    m.classList.add("top");
    document.body.appendChild(m);
    open = m;
    const r = m.getBoundingClientRect();
    if (anchor) { const a = anchor.getBoundingClientRect(); x = a.left; y = a.bottom; if (y + r.height > innerHeight - 4 && a.top > r.height) { y = a.top - r.height; } }
    m.style.left = Math.max(2, Math.min(x, innerWidth - r.width - 4)) + "px";
    m.style.top = Math.max(2, Math.min(y, innerHeight - r.height - 4)) + "px";
    return m;
}
// a press beside the menu closes it; one inside must not, or the click that follows finds no item
document.addEventListener("pointerdown", function (e) { if (open && !open.contains(e.target) && !(e.target.closest && e.target.closest(".menu-root"))) { closeMenus(); } }, true);
window.addEventListener("blur", closeMenus);

/* ---------- pop ups that hold anything ---------- */

let pop = null;
export function closePop() { if (pop) { const p = pop; pop = null; p.box.remove(); if (p.gone) { p.gone(); } } }
export function showPop(anchor, content, gone) {
    closePop();
    const box = el("div.pop", content);
    document.body.appendChild(box);
    const a = anchor.getBoundingClientRect(), r = box.getBoundingClientRect();
    box.style.left = Math.max(4, Math.min(a.left, innerWidth - r.width - 4)) + "px";
    box.style.top = (a.bottom + r.height > innerHeight - 4 ? Math.max(4, a.top - r.height - 2) : a.bottom + 2) + "px";
    pop = { box: box, gone: gone, anchor: anchor };
    return box;
}
document.addEventListener("pointerdown", function (e) {
    if (pop && !pop.box.contains(e.target) && !pop.anchor.contains(e.target) && !(e.target.closest && e.target.closest(".menu,.modal"))) { closePop(); }
}, true);

/* ---------- dialogs ---------- */

const stack = [];
export function modalOpen() { return stack.length > 0; }

/*
    dialog({ title, body, buttons: [{ label, main, run }], cancel, wide })
    run returns false to keep the dialog open.
*/
export function dialog(o) {
    const back = el("div.modal"), box = el("div.dialog" + (o.wide ? ".wide" : ""), { role: "dialog" });
    const close = function () { const i = stack.indexOf(me); if (i >= 0) { stack.splice(i, 1); } back.remove(); };
    const cancel = function () { close(); if (o.cancel) { o.cancel(); } };
    const press = async function (b) {
        const r = b.run ? await b.run() : undefined;
        if (r !== false) { close(); }
    };
    const list = o.buttons || [{ label: T("OK"), main: true }];
    const row = el("div.dialog-buttons", list.map(function (b) {
        return el("button.btn" + (b.main ? ".main" : "") + (b.danger ? ".danger" : ""), { type: "button", onclick: function () { if (b.cancel) { cancel(); } else { press(b); } } }, b.label);
    }));
    box.appendChild(el("div.dialog-title", o.title));
    box.appendChild(el("div.dialog-body", o.body));
    if (o.foot) { row.insertBefore(o.foot, row.firstChild); }
    box.appendChild(row);
    back.appendChild(box);
    document.body.appendChild(back);
    const me = { close: close, box: box, cancel: cancel };
    stack.push(me);
    box.addEventListener("keydown", function (e) {
        e.stopPropagation();
        if (e.key === "Escape") { cancel(); }
        if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLButtonElement)) {
            const main = list.filter(function (b) { return b.main; })[0];
            if (main) { e.preventDefault(); if (document.activeElement) { document.activeElement.blur(); } press(main); }
        }
    });
    // move by the title
    box.firstChild.addEventListener("pointerdown", function (e) {
        const r = box.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
        const mv = function (ev) { box.style.position = "fixed"; box.style.margin = "0"; box.style.left = Math.max(-r.width + 80, Math.min(innerWidth - 80, ev.clientX - dx)) + "px"; box.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy)) + "px"; };
        const up = function () { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); };
        addEventListener("pointermove", mv);
        addEventListener("pointerup", up);
    });
    box.tabIndex = -1;
    const f = box.querySelector("input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea");
    setTimeout(function () { if (f) { f.focus(); if (f.select && f.type !== "color") { f.select(); } } else { box.focus(); } }, 0);
    return me;
}
export function message(title, text) { return dialog({ title: title, body: el("p", text) }); }

/*
    form(title, fields, ok, { preview, wide })
    fields: { key, label, type: num|len|text|check|select|color|note, value, min, max, step, options, unit }
    preview(values, on) is called while the dialog is open; ok gets the values.
*/
export function form(title, fields, ok, o) {
    o = o || {};
    const v = {}, rows = [], boxes = {};
    let showing = false;
    const refresh = function () { if (o.preview) { o.preview(v, showing); } if (o.sync) { o.sync(v, boxes); } };
    fields.forEach(function (f) {
        if (f.type === "note") { rows.push(el("p.note", f.label)); return; }
        v[f.key] = f.value;
        let c;
        const put = function (x) { v[f.key] = x; refresh(); };
        if (f.type === "check") { c = el("label.check", el("input", { type: "checkbox", checked: !!f.value, onchange: function () { put(this.checked); } }), el("span", f.label)); rows.push(el("div.form-row", el("span"), c)); boxes[f.key] = c; return; }
        if (f.type === "select") { c = select(f.options, f.value, put); }
        else if (f.type === "color") { c = el("input.color", { type: "color", value: f.value, oninput: function () { put(this.value); } }); }
        else if (f.type === "text") { c = el("input.field", { type: "text", value: f.value || "", oninput: function () { v[f.key] = this.value; } }); }
        else { c = numField({ value: f.value, min: f.min, max: f.max, step: f.step, len: f.type === "len", unit: f.unit, digits: f.digits, put: put }); }
        boxes[f.key] = c;
        rows.push(el("div.form-row", el("span.form-label", f.label), c));
    });
    let foot = null;
    if (o.preview) {
        showing = o.previewOn !== false;
        foot = el("label.check.foot", el("input", { type: "checkbox", checked: showing, onchange: function () { showing = this.checked; refresh(); } }), el("span", T("Preview")));
    }
    if (o.extra) { rows.push(o.extra(v, refresh)); }
    const d = dialog({
        title: title, body: el("div.form", rows), foot: foot, wide: o.wide,
        cancel: function () { if (o.preview) { o.preview(v, false); } if (o.cancel) { o.cancel(); } },
        buttons: [{ label: T("Cancel"), cancel: true }, { label: o.ok || T("OK"), main: true, run: function () { if (o.preview) { o.preview(v, false); } return ok(v); } }]
    });
    refresh();
    return d;
}

/* ---------- numbers with units ---------- */

export function unit() { return app.tab ? app.tab.doc.units : "px"; }
export function fmt(v, digits) { const k = Math.pow(10, digits === undefined ? 3 : digits), r = Math.round(v * k) / k; return String(r === 0 ? 0 : r); }
export function lenText(v, u, digits) { u = u || unit(); return fmt(v / UNITS[u], digits) + " " + u; }

// "2 cm + 3*4" -> document units; NaN when it is no number
export function parseNum(text, u) {
    let s = String(text).trim().toLowerCase().replace(/,/g, ".").replace(/\u2033|"/g, "in").replace(/%|\u00b0/g, "");
    let bad = false;
    s = s.replace(/(\d*\.?\d+(?:e[-+]?\d+)?)\s*([a-z]+)?/g, function (all, n, w) {
        if (!w) { return u ? "(" + n + "*" + UNITS[u] + ")" : n; }
        if (!u || !UNITS[w]) { bad = true; return n; }
        return "(" + n + "*" + UNITS[w] + ")";
    });
    if (bad || !/^[-+*/(). \d e]+$/.test(s)) { return NaN; }
    // lengths are only scaled when they are added up, not when they are factors
    if (u) { s = s.replace(/([*/])\s*\((\d*\.?\d+)\*[\d.]+\)/g, "$1$2"); }
    return calc(s);
}
function calc(s) {
    let i = 0;
    const ws = function () { while (s[i] === " ") { i++; } };
    const atom = function () {
        ws();
        if (s[i] === "-") { i++; return -atom(); }
        if (s[i] === "+") { i++; return atom(); }
        if (s[i] === "(") { i++; const v = sum(); ws(); if (s[i] !== ")") { return NaN; } i++; return v; }
        const m = /^\d*\.?\d+(e[-+]?\d+)?/.exec(s.slice(i));
        if (!m) { return NaN; }
        i += m[0].length;
        return parseFloat(m[0]);
    };
    const term = function () { let v = atom(); for (;;) { ws(); if (s[i] === "*") { i++; v *= atom(); } else if (s[i] === "/") { i++; v /= atom(); } else { return v; } } };
    const sum = function () { let v = term(); for (;;) { ws(); if (s[i] === "+") { i++; v += term(); } else if (s[i] === "-") { i++; v -= term(); } else { return v; } } };
    const v = sum();
    ws();
    return i === s.length ? v : NaN;
}

/*
    numField({ value, min, max, step, len, unit, digits, put(value, live), title, width })
    Arrow keys and the wheel step the value; set(v) shows another one and
    set(null) an empty field (mixed values).
*/
export function numField(o) {
    let cur = o.value;
    const show = function (v) { return v === null || v === undefined ? "" : o.len ? lenText(v, o.unitOf && o.unitOf(), o.digits) : fmt(v, o.digits === undefined ? 2 : o.digits) + (o.unit ? (o.unit === "%" || o.unit === "\u00b0" ? "" : " ") + o.unit : ""); };
    const lim = function (v) { return Math.max(o.min === undefined ? -1e6 : o.min, Math.min(o.max === undefined ? 1e6 : o.max, v)); };
    const put = function (v) { v = lim(v); if (o.int) { v = Math.round(v); } if (v === cur) { box.value = show(cur); return; } cur = v; box.value = show(v); o.put(v); };
    const take = function () {
        if (box.value === show(cur)) { return; }
        const u = o.len ? (o.unitOf ? o.unitOf() : unit()) : null, v = parseNum(o.unit ? box.value.replace(o.unit, "") : box.value, u);
        if (isFinite(v)) { put(v); } else { box.value = show(cur); }
    };
    const step = function (n) {
        const u = o.len ? UNITS[o.unitOf ? o.unitOf() : unit()] : 1, s = (o.step || 1) * (o.len && u > 10 ? 0.1 : 1) * u, v = cur === null || cur === undefined ? 0 : cur;
        put(Math.round((v / s + n) * 1000) / 1000 * s);
    };
    const box = el("input.field.num", {
        type: "text", value: show(cur), title: o.title, spellcheck: "false", autocomplete: "off", style: o.width ? "width:" + o.width + "px" : null,
        onchange: take, onblur: take,
        onkeydown: function (e) {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); take(); step((e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1)); }
            else if (e.key === "Enter") { take(); if (!modalOpen()) { box.blur(); } }
            else if (e.key === "Escape" && !modalOpen()) { box.value = show(cur); box.blur(); }
        },
        onfocus: function () { setTimeout(function () { if (document.activeElement === box) { box.select(); } }, 0); }
    });
    box.addEventListener("wheel", function (e) { if (document.activeElement === box) { e.preventDefault(); take(); step((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 10 : 1)); } }, { passive: false });
    box.set = function (v) { cur = v === null || v === undefined ? null : v; if (document.activeElement !== box || box.value === show(cur)) { box.value = show(cur); } };
    box.get = function () { return cur; };
    return box;
}

// options: [[value, label], ...] or plain values
export function select(options, value, put, title) {
    const s = el("select.field", { title: title, onchange: function () { put(list[this.selectedIndex][0]); } });
    let list = [];
    s.fill = function (opts) {
        clear(s);
        list = opts.map(function (o) { return Array.isArray(o) ? o : [o, String(o)]; });
        list.forEach(function (o) { s.appendChild(el("option", o[1])); });
    };
    s.set = function (v) { s.selectedIndex = list.findIndex(function (o) { return o[0] === v; }); };
    s.fill(options);
    s.set(value);
    return s;
}

export function slider(min, max, value, put, title) {
    const s = el("input.slider", { type: "range", min: String(min), max: String(max), step: "any", title: title, oninput: function () { put(parseFloat(this.value), true); }, onchange: function () { put(parseFloat(this.value), false); } });
    s.value = value;
    s.set = function (v) { if (document.activeElement !== s || !s.matches(":active")) { s.value = v; } };
    return s;
}

// a button with a picture; title is the tooltip
export function iconBtn(name, title, run, cls) {
    return el("button.ib" + (cls ? "." + cls : ""), { type: "button", title: title, "aria-label": title, onclick: run, onpointerdown: function (e) { e.preventDefault(); } }, icon(name));
}

// call fn(ev, first) while the pointer is held; done when it is let go
export function dragOn(target, fn, done) {
    target.addEventListener("pointerdown", function (e) {
        if (e.button) { return; }
        target.setPointerCapture(e.pointerId);
        fn(e, true);
        const mv = function (ev) { fn(ev, false); };
        const up = function (ev) { target.removeEventListener("pointermove", mv); target.removeEventListener("pointerup", up); target.removeEventListener("pointercancel", up); if (done) { done(ev); } };
        target.addEventListener("pointermove", mv);
        target.addEventListener("pointerup", up);
        target.addEventListener("pointercancel", up);
    });
}
on("tab", closePop);
