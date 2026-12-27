/*
    Photo Studio - building blocks of the interface: elements, menus,
    dialogs, messages, number fields and sliders. Text always enters the
    page as text, never as markup.
*/

import { app, T, on } from "./state.js";
import { icon } from "./icons.js";

// el("div.name", { attrs, on... }, child, ...)
export function el(spec, props) {
    const m = spec.split("."), e = document.createElement(m[0] || "div"), has = props && typeof props === "object" && !(props instanceof Node) && !Array.isArray(props);
    if (m.length > 1) { e.className = m.slice(1).join(" "); }
    if (has) {
        Object.keys(props).forEach(function (k) {
            const v = props[k];
            if (v === undefined || v === null || v === false) { return; }
            if (k.slice(0, 2) === "on" && typeof v === "function") { e.addEventListener(k.slice(2), v); }
            else if (k === "style") { e.style.cssText = v; }
            else if (k === "value" || (k in e && k !== "list" && typeof v !== "string")) { e[k] = v; }
            else { e.setAttribute(k, v === true ? "" : v); }
        });
    }
    const add = function (c) { if (c === null || c === undefined || c === false) { return; } if (Array.isArray(c)) { c.forEach(add); return; } e.appendChild(c instanceof Node ? c : document.createTextNode(String(c))); };
    for (let i = has ? 2 : 1; i < arguments.length; i++) { add(arguments[i]); }
    return e;
}
export function clear(e) { while (e.firstChild) { e.removeChild(e.firstChild); } return e; }
export { icon };

/* ---------- messages ---------- */

export function toast(text, bad) {
    const host = document.getElementById("toasts"), t = el("div.toast" + (bad ? ".bad" : ""), text);
    host.appendChild(t);
    while (host.children.length > 4) { host.firstChild.remove(); }
    setTimeout(function () { t.classList.add("gone"); setTimeout(function () { t.remove(); }, 300); }, bad ? 6500 : 2600);
}
let wait = null;
// busy("Saving...", 0.4, stop); busy() ends it
export function busy(text, part, stop) {
    if (!text) { if (wait) { wait.remove(); wait = null; } return; }
    if (!wait) { wait = el("div.busy", el("div.busy-box", el("div.busy-text"), el("div.busy-bar", el("i")), el("button.btn", { type: "button" }, T("Cancel")))); document.body.appendChild(wait); }
    const b = wait.firstChild;
    b.children[0].textContent = text;
    b.children[1].classList.toggle("run", part === undefined || part === null);
    b.children[1].firstChild.style.width = part ? Math.round(part * 100) + "%" : "";
    b.children[2].style.display = stop ? "" : "none";
    b.children[2].onclick = stop || null;
}
// lets the message appear before something that keeps the page busy
// a hidden page draws no frames, so it does not wait for one
export function breathe() { return new Promise(function (r) { if (document.hidden) { setTimeout(r, 0); } else { requestAnimationFrame(function () { setTimeout(r, 0); }); } }); }
export async function working(text, fn) { busy(text); await breathe(); try { return await fn(); } finally { busy(); } }

/* ---------- menus ---------- */

let open = null;
export function closeMenus() { if (open) { const o = open; open = null; o.box.remove(); if (o.gone) { o.gone(); } } }
export function menuOpen() { return !!open; }

/*
    items: { label, key, run, off, on, items, sep, icon, head, draw }; label
    is shown as it is, so translate it first. off, on and items may be functions.
*/
const val = function (v) { return typeof v === "function" ? v() : v; };
function menuBox(items, done) {
    const box = el("div.menu", { role: "menu" });
    items.forEach(function (i) {
        if (!i) { return; }
        if (i.sep) { if (box.lastChild && !box.lastChild.classList.contains("menu-sep")) { box.appendChild(el("div.menu-sep")); } return; }
        const off = val(i.off), row = el("div.menu-item" + (off ? ".off" : "") + (i.head ? ".head" : ""), { role: "menuitem" }, el("span.menu-mark", val(i.on) ? "\u2713" : ""), i.icon ? icon(i.icon) : null, i.draw ? i.draw() : null, el("span.menu-label", val(i.label)), el("span.menu-key", i.key || ""), el("span.menu-more", i.items ? "\u25B8" : ""));
        row._i = i;
        row._off = off || i.head;
        row._done = done;
        box.appendChild(row);
        row.addEventListener("pointerenter", function (e) { if (e.pointerType !== "touch") { mark(box, row); openSub(row); } });
        row.addEventListener("click", function (e) { e.stopPropagation(); if (i.items) { mark(box, row); openSub(row); } else if (!row._off) { done(); i.run(); } });
    });
    if (box.lastChild && box.lastChild.classList.contains("menu-sep")) { box.lastChild.remove(); }
    box.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    return box;
}
function mark(box, row) { box.querySelectorAll(":scope > .menu-item").forEach(function (o) { o.classList.toggle("hot", o === row); if (o !== row) { const m = o.querySelector(":scope > .menu"); if (m) { m.remove(); } } }); }
function openSub(row) {
    const i = row._i;
    if (!i.items || row._off || row.querySelector(":scope > .menu")) { return null; }
    const sub = menuBox(val(i.items), row._done);
    row.appendChild(sub);
    const r = row.getBoundingClientRect(), s = sub.getBoundingClientRect();
    sub.style.left = r.right + s.width > innerWidth && r.left > s.width ? -s.width + 3 + "px" : r.width - 3 + "px";
    sub.style.top = Math.max(4 - r.top, Math.min(-4, innerHeight - 6 - r.top - s.height)) + "px";
    return sub;
}
export function showMenu(items, x, y, anchor, gone) {
    closeMenus();
    const m = menuBox(items, closeMenus);
    m.classList.add("top");
    document.body.appendChild(m);
    open = { box: m, gone: gone };
    const r = m.getBoundingClientRect();
    if (anchor) { const a = anchor.getBoundingClientRect(); x = a.left; y = a.bottom; if (y + r.height > innerHeight - 4 && a.top > r.height) { y = a.top - r.height; } }
    m.style.left = Math.max(2, Math.min(x, innerWidth - r.width - 4)) + "px";
    m.style.top = Math.max(2, Math.min(y, innerHeight - r.height - 4)) + "px";
    return m;
}
// the arrow keys in an open menu; next(-1 | 1) goes to the menu beside it
export function menuKey(e, next) {
    if (!open) { return false; }
    const deep = Array.from(open.box.querySelectorAll(".menu")).concat([open.box]), box = deep.find(function (m) { return m.querySelector(":scope > .menu-item.hot") && !m.querySelector(":scope > .menu-item.hot > .menu .menu-item.hot"); }) || open.box;
    const rows = Array.from(box.querySelectorAll(":scope > .menu-item")).filter(function (r) { return !r._off; }), hot = box.querySelector(":scope > .menu-item.hot"), at = rows.indexOf(hot);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { const n = rows.length; if (n) { const r = rows[(at + (e.key === "ArrowDown" ? 1 : -1) + n + (at < 0 && e.key === "ArrowUp" ? 1 : 0)) % n]; mark(box, r); r.scrollIntoView({ block: "nearest" }); } }
    else if (e.key === "ArrowRight") { if (hot && hot._i.items && !hot._off) { const s = openSub(hot) || hot.querySelector(":scope > .menu"); const f = Array.from(s.children).find(function (r) { return r._i && !r._off; }); if (f) { mark(s, f); } } else if (next) { next(1); } }
    else if (e.key === "ArrowLeft") { if (box !== open.box) { box.remove(); } else if (next) { next(-1); } }
    else if (e.key === "Enter") { if (hot) { hot.click(); } }
    else if (e.key === "Escape") { closeMenus(); }
    else { return true; }
    e.preventDefault();
    return true;
}
// a press beside the menu closes it; one inside must not, or the click that follows finds no item
document.addEventListener("pointerdown", function (e) { if (open && !open.box.contains(e.target) && !(e.target.closest && e.target.closest(".mroot"))) { closeMenus(); } }, true);
window.addEventListener("blur", closeMenus);

/* ---------- pop ups that hold anything ---------- */

let pop = null;
export function closePop() { if (pop) { const p = pop; pop = null; p.box.remove(); if (p.anchor.classList) { p.anchor.classList.remove("down"); } if (p.gone) { p.gone(); } } }
export function popOpen() { return !!pop; }
export function showPop(anchor, content, gone) {
    if (pop && pop.anchor === anchor) { closePop(); return null; }
    closePop();
    const box = el("div.pop", content);
    document.body.appendChild(box);
    const a = anchor.getBoundingClientRect(), r = box.getBoundingClientRect();
    box.style.left = Math.max(4, Math.min(a.left, innerWidth - r.width - 4)) + "px";
    box.style.top = (a.bottom + r.height > innerHeight - 4 ? Math.max(4, Math.min(innerHeight - r.height - 4, a.top - r.height - 2)) : a.bottom + 2) + "px";
    anchor.classList.add("down");
    pop = { box: box, gone: gone, anchor: anchor };
    return box;
}
document.addEventListener("pointerdown", function (e) { if (pop && !pop.box.contains(e.target) && !pop.anchor.contains(e.target) && !(e.target.closest && e.target.closest(".menu,.modal"))) { closePop(); } }, true);
on("tab", closePop);

/* ---------- dialogs ---------- */

const stack = [];
export function modalOpen() { return stack.length > 0; }
// a key that reached the page while nothing in the dialog had the focus
export function modalKey(e) { const m = stack[stack.length - 1]; if (!m || !/^(Escape|Enter)$/.test(e.key)) { return false; } if (popOpen()) { closePop(); } else if (e.key === "Escape") { m.cancel(); } else { m.ok(); } return true; }

/*
    dialog({ title, body, buttons: [{ label, main, cancel, run }], cancel, side, foot, cls, clear })
    run returns false to keep the dialog open. side puts the buttons in a
    column at the right. clear leaves the document behind it as it is and
    lets the pointer through to it (colour pickers, levels, ...).
*/
export function dialog(o) {
    const back = el("div.modal" + (o.clear ? ".clear" : "")), box = el("div.dialog" + (o.side ? ".side" : "") + (o.cls ? "." + o.cls : ""), { role: "dialog", "aria-label": o.title, tabindex: "-1" });
    const list = o.buttons || [{ label: T("OK"), main: true }];
    const close = function () { const i = stack.indexOf(me); if (i >= 0) { stack.splice(i, 1); } back.remove(); if (o.gone) { o.gone(); } };
    const cancel = function () { close(); if (o.cancel) { o.cancel(); } };
    const press = async function (b) { if (b.cancel) { cancel(); return; } const r = b.run ? await b.run() : undefined; if (r !== false) { close(); } };
    const row = el("div.dialog-buttons", list.map(function (b) { return b.node || el("button.btn" + (b.main ? ".main" : ""), { type: "button", onclick: function () { press(b); } }, b.label); }), o.foot);
    const head = el("div.dialog-title", o.title, el("button.dialog-x", { type: "button", tabindex: "-1", title: T("Close"), onclick: cancel }, "\u00D7"));
    box.append(head, el("div.dialog-main", el("div.dialog-body", o.body), row));
    back.appendChild(box);
    document.body.appendChild(back);
    const me = { close: close, box: box, cancel: cancel, clear: o.clear, ok: function () { const m = list.find(function (b) { return b.main; }); if (m) { press(m); } } };
    stack.push(me);
    box.addEventListener("keydown", function (e) {
        if (o.key && o.key(e)) { e.stopPropagation(); return; }
        // zooming stays possible while a dialog shows its result on the canvas
        if (!(o.clear && (e.ctrlKey || e.metaKey) && /^[-+=01]$/.test(e.key))) { e.stopPropagation(); }
        if (menuOpen()) { menuKey(e); return; }
        if (e.key === "Escape") { e.preventDefault(); if (popOpen()) { closePop(); } else { cancel(); } }
        else if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); if (document.activeElement) { document.activeElement.blur(); } me.ok(); }
    });
    head.addEventListener("pointerdown", function (e) {
        if (e.target !== head) { return; }
        const r = box.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
        hold(function (ev) { place(box, ev.clientX - dx, ev.clientY - dy); });
    });
    const f = box.querySelector("input[type=text]:not(:disabled),textarea");
    setTimeout(function () { if (!box.isConnected) { return; } if (f && !o.calm) { f.focus(); if (f.select) { f.select(); } } else { box.focus(); } }, 0);
    if (o.clear) { const r = box.getBoundingClientRect(); place(box, Math.max(60, innerWidth - r.width - 330), Math.max(70, Math.min(150, (innerHeight - r.height) / 2))); }
    return me;
}
function place(box, x, y) { const w = box.offsetWidth; box.style.position = "fixed"; box.style.margin = "0"; box.style.left = Math.max(80 - w, Math.min(innerWidth - 80, x)) + "px"; box.style.top = Math.max(0, Math.min(innerHeight - 30, y)) + "px"; }
export function message(title, text) { return dialog({ title: title, body: el("p", text) }); }
export function ask(title, text, yes, run, o) { return dialog({ title: title, body: el("p", text), calm: true, buttons: [{ label: yes, main: true, run: run }].concat(o && o.also ? [o.also] : [], [{ label: T("Cancel"), cancel: true }]) }); }

/*
    form(title, fields, ok, { preview, sync, extra, foot })
    fields: { key, label, type: num|text|check|pick|slide|angle|color|note, value, min, max, step, unit, digits, options }
    preview(values, on) runs while the dialog is open; ok gets the values.
*/
export function form(title, fields, ok, o) {
    o = o || {};
    const v = {}, rows = [], boxes = {};
    let showing = o.previewOn !== false;
    const fresh = function (k) { if (o.sync) { o.sync(v, boxes, k); } if (o.preview) { o.preview(v, showing); } };
    fields.forEach(function (f) {
        if (!f) { return; }
        if (f.type === "note") { rows.push(el("p.note", f.label)); return; }
        if (f.type === "node") { rows.push(f.node); return; }
        v[f.key] = f.value;
        const put = function (x) { v[f.key] = x; fresh(f.key); }, c = control(f, put);
        boxes[f.key] = c;
        rows.push(c.row);
    });
    if (o.extra) { rows.push(o.extra(v, fresh, boxes)); }
    const foot = o.preview ? check(T("Preview"), showing, function (x) { showing = x; fresh(); }) : null;
    const d = dialog({ title: title, body: el("div.form", rows), side: true, clear: !!o.preview, foot: [o.foot, foot], cls: o.cls, gone: o.gone, cancel: function () { if (o.preview) { o.preview(v, false, true); } if (o.cancel) { o.cancel(); } }, buttons: [{ label: o.ok || T("OK"), main: true, run: function () { return ok(v); } }, { label: T("Cancel"), cancel: true }] });
    fresh();
    d.values = v;
    d.boxes = boxes;
    d.fresh = fresh;
    return d;
}
// one line of a form: { row, set, node }
export function control(f, put) {
    let c, row;
    if (f.type === "check") { c = check(f.label, f.value, put); return { row: el("div.form-row.solo", c), set: c.set, node: c }; }
    if (f.type === "slide" || f.type === "angle") {
        const n = numField({ value: f.value, min: f.min, max: f.max, step: f.step, unit: f.unit, digits: f.digits, put: function (x) { s.set(x); put(x); } }), s = f.type === "angle" ? dial(f.value, function (x) { n.set(x); put(x); }) : slider({ min: f.min, max: f.max, value: f.value, curve: f.curve, step: f.step, digits: f.digits, put: function (x) { n.set(x); put(x); } });
        row = el("div.form-row.slide", el("div.form-line", scrub(f.label, n, f), n), s);
        return { row: row, set: function (x) { n.set(x); s.set(x); }, node: n };
    }
    if (f.type === "pick") { c = select(f.options, f.value, put); } else if (f.type === "color") { c = well(f.value, put); } else if (f.type === "text") { c = el("input.field.wide", { type: "text", value: f.value || "", spellcheck: "false", oninput: function () { put(this.value); } }); c.set = function (x) { c.value = x; }; } else { c = numField(Object.assign({}, f, { put: put })); }
    row = el("div.form-row", f.type === "num" || !f.type ? scrub(f.label, c, f) : el("span.form-label", f.label), c, f.after);
    return { row: row, set: c.set, node: c };
}
export function check(label, on1, put) { const i = el("input", { type: "checkbox", checked: !!on1, onchange: function () { put(this.checked); } }), l = el("label.check", i, el("span", label)); l.set = function (v) { i.checked = !!v; }; l.box = i; return l; }
export function radio(name, options, value, put) { const l = el("div.radios", options.map(function (o) { return el("label.check", el("input", { type: "radio", name: name, value: String(o[0]), checked: o[0] === value, onchange: function () { put(o[0]); } }), el("span", o[1])); })); l.set = function (v) { l.querySelectorAll("input").forEach(function (i) { i.checked = i.value === String(v); }); }; return l; }

/* ---------- numbers ---------- */

export const UNITS = { px: "Pixels", in: "Inches", cm: "Centimeters", mm: "Millimeters", pt: "Points", pica: "Picas" };
const PER = { in: 1, cm: 2.54, mm: 25.4, pt: 72, pica: 6 };
export function perUnit(u, dpi) { return u === "px" ? 1 : (dpi || (app.tab ? app.tab.hist.st.dpi : 72)) / PER[u]; }
export function fmt(v, digits) { const k = Math.pow(10, digits === undefined ? 2 : digits), r = Math.round(v * k) / k; return String(r === 0 ? 0 : r); }
export function lenText(v, u) { u = u || app.prefs.units; return fmt(v / perUnit(u), u === "px" ? 0 : 2) + " " + (u === "pica" ? "pc" : u); }
// "2*3+1", "50%", "2 cm"
export function parseNum(text, u) {
    let s = String(text).trim().toLowerCase().replace(/,/g, ".").replace(/[%\u00b0:]/g, "");
    const m = /^(.*?\d.*?)\s*(px|in|cm|mm|pt|pc|pica)$/.exec(s);
    let k = 1;
    if (m) { s = m[1]; const w = m[2] === "pc" ? "pica" : m[2]; if (u) { k = perUnit(w) / perUnit(u); } }
    if (!/^[-+*/(). \d]+$/.test(s)) { return NaN; }
    let i = 0;
    const ws = function () { while (s[i] === " ") { i++; } };
    const atom = function () { ws(); if (s[i] === "-") { i++; return -atom(); } if (s[i] === "+") { i++; return atom(); } if (s[i] === "(") { i++; const v = sum(); ws(); if (s[i] !== ")") { return NaN; } i++; return v; } const q = /^\d*\.?\d+|^\d+\.?/.exec(s.slice(i)); if (!q) { return NaN; } i += q[0].length; return parseFloat(q[0]); };
    const term = function () { let v = atom(); for (;;) { ws(); if (s[i] === "*") { i++; v *= atom(); } else if (s[i] === "/") { i++; v /= atom(); } else { return v; } } };
    const sum = function () { let v = term(); for (;;) { ws(); if (s[i] === "+") { i++; v += term(); } else if (s[i] === "-") { i++; v -= term(); } else { return v; } } };
    const v = sum();
    ws();
    return i === s.length ? v * k : NaN;
}
/*
    numField({ value, min, max, step, unit, len, digits, put(value), title, width })
    Arrow keys and the wheel step the value; set(v) shows another one and
    set(null) an empty field. len: a unit whose name is shown and understood.
    from(): where stepping starts in an empty field (mixed values, automatic).
*/
export function numField(o) {
    let cur = o.value;
    const dig = o.digits === undefined ? 0 : o.digits;
    const show = function (v) { return v === null || v === undefined ? "" : fmt(v, dig) + (o.unit ? (/^[%\u00b0]/.test(o.unit) ? "" : " ") + o.unit : ""); };
    const put = function (v) { v = Math.max(o.min === undefined ? -1e6 : o.min, Math.min(o.max === undefined ? 1e6 : o.max, v)); const k = Math.pow(10, dig); v = Math.round(v * k) / k; const same = v === cur; cur = v; box.value = show(v); if (!same) { o.put(v); } };
    const take = function () { if (box.value === show(cur)) { return; } if (o.none && (!box.value.trim() || /auto/i.test(box.value))) { cur = null; box.value = ""; o.none(); return; } const v = parseNum(o.unit ? box.value.replace(new RegExp("\\s*" + o.unit.replace(/[^\w]/g, "\\$&") + "$", "i"), "") : box.value, o.len); if (isFinite(v)) { put(v); } else { box.value = show(cur); } };
    const step = function (n) { const s = o.step || 1; put(((cur === null && o.from ? o.from() : cur || 0) / s + n) * s); };
    const box = el("input.field.num", {
        type: "text", value: show(cur), title: o.title, "aria-label": o.title || o.label, spellcheck: "false", autocomplete: "off", inputmode: "decimal", style: o.width ? "width:" + o.width + "px" : null, onchange: take, onblur: take,
        onkeydown: function (e) {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); take(); step((e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1)); box.select(); }
            else if (e.key === "Enter") { take(); if (!modalOpen()) { e.preventDefault(); box.blur(); } }
            else if (e.key === "Escape" && !modalOpen()) { e.stopPropagation(); box.value = show(cur); box.blur(); }
        },
        onfocus: function () { setTimeout(function () { if (document.activeElement === box) { box.select(); } }, 0); }
    });
    box.addEventListener("wheel", function (e) { if (document.activeElement === box) { e.preventDefault(); take(); step((e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 10 : 1)); } }, { passive: false });
    box.set = function (v) { cur = v === null || v === undefined ? null : v; box.value = show(cur); };
    box.get = function () { return cur; };
    box.step = step;
    box.put = put;
    return box;
}
// a label that changes the number next to it when it is dragged sideways
export function scrub(label, field, f) {
    const l = el("span.form-label.scrub", label);
    l.addEventListener("pointerdown", function (e) {
        if (e.button || field.disabled) { return; }
        e.preventDefault();
        const x = e.clientX, v = field.get() || 0, s = f && f.step || 1;
        document.body.classList.add("scrubbing");
        hold(function (ev) { const d = Math.trunc((ev.clientX - x) / 2); if (d) { field.put(v + d * s * (ev.shiftKey ? 10 : 1)); } }, function () { document.body.classList.remove("scrubbing"); });
    });
    return l;
}
// a number with a slider below an arrow, as opacity has it
export function slideField(o) {
    const n = numField(o), b = el("button.drop", { type: "button", title: o.title, "aria-label": o.title, tabindex: "-1" }, icon("down"));
    b.addEventListener("click", function () { if (n.disabled) { return; } showPop(b, el("div.pop-slide", slider({ min: o.min, max: o.max, value: n.get() || 0, curve: o.curve, step: o.step, digits: o.digits, put: function (v, going) { n.set(v); (o.live && going ? o.live : o.put)(v); } }))); });
    const w = el("span.withdrop", n, b);
    w.set = n.set; w.get = n.get; w.field = n;
    w.lock = function (v) { n.disabled = b.disabled = !!v; };
    return w;
}

// options: [[value, label], ...], null for a line between them
export function select(options, value, put, title) {
    let list = [];
    const s = el("select.field", { title: title, "aria-label": title, onchange: function () { const o = list[this.selectedIndex]; if (o) { put(o[0]); } this.blur(); } });
    s.fill = function (opts) { clear(s); list = []; opts.forEach(function (o) { if (!o) { s.appendChild(el("option", { disabled: true }, "\u2500\u2500\u2500\u2500\u2500\u2500")); list.push(null); return; } o = Array.isArray(o) ? o : [o, String(o)]; list.push(o); s.appendChild(el("option", o[1])); }); };
    s.set = function (v) { s.selectedIndex = list.findIndex(function (o) { return o && o[0] === v; }); };
    s.fill(options);
    s.set(value);
    return s;
}

/*
    slider({ min, max, value, put(v, going), curve, back })
    curve above 1 gives small values more room; back is a CSS background.
*/
export function slider(o) {
    const k = o.curve || 1, thumb = el("i"), line = el("div.slider-line", { style: o.back ? "background:" + o.back : null }), s = el("div.slider" + (o.back ? ".tint" : ""), { title: o.title, tabindex: "-1" }, line, thumb);
    let v = o.value;
    const st = o.step || (o.digits ? Math.pow(10, -o.digits) : 1), sign = o.min < 0 && k !== 1;
    const to = function (x) { if (sign) { const m = Math.max(-o.min, o.max), t = Math.sign(x) * Math.pow(Math.abs(x) / m, 1 / k); return (t * m - o.min) / (o.max - o.min); } return Math.pow(Math.max(0, (x - o.min) / (o.max - o.min)), 1 / k); }, from = function (t) { if (sign) { const m = Math.max(-o.min, o.max), x = (o.min + t * (o.max - o.min)) / m; return Math.sign(x) * Math.pow(Math.abs(x), k) * m; } return o.min + Math.pow(t, k) * (o.max - o.min); };
    const draw = function () { thumb.style.left = Math.max(0, Math.min(1, to(v || 0))) * 100 + "%"; };
    s.set = function (x) { v = x; draw(); };
    s.tint = function (b) { line.style.background = b; };
    dragOn(s, function (e) { const r = line.getBoundingClientRect(), x = Math.round(from(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))) / st) * st; if (x !== v) { v = Math.max(o.min, Math.min(o.max, x)); draw(); o.put(v, true); } }, function () { if (o.put) { o.put(v, false); } });
    draw();
    return s;
}
// name and number above a slider, as in the panels: { label, min, max, value, digits, step, unit, curve, back, put(v, going) }
export function slideRow(o) {
    const n = numField({ value: o.value, min: o.min, max: o.max, digits: o.digits, step: o.step, unit: o.unit, len: o.len, title: o.label, width: o.width || 46, put: function (v) { s.set(v); o.put(v, false); } }), s = slider({ min: o.min, max: o.max, value: o.value, digits: o.digits, step: o.step, curve: o.curve, back: o.back, title: o.label, put: function (v, going) { n.set(v); o.put(v, going); } }), r = el("div.aline", el("div.form-line", scrub(o.label, n, o), n), s);
    r.set = function (v) { if (document.activeElement !== n) { n.set(v); } s.set(v); };
    r.lock = function (v) { n.disabled = !!v; r.classList.toggle("off", !!v); };
    r.slider = s; r.field = n;
    return r;
}
export function dial(value, put, size) {
    const n = size || 32, h = el("i"), d = el("div.dial", { style: "width:" + n + "px;height:" + n + "px" }, h);
    d.set = function (a) { h.style.transform = "rotate(" + -a + "deg)"; };
    dragOn(d, function (e) { const r = d.getBoundingClientRect(); let a = Math.round(Math.atan2(r.top + r.height / 2 - e.clientY, e.clientX - r.left - r.width / 2) * 180 / Math.PI); if (e.shiftKey) { a = Math.round(a / 15) * 15; } d.set(a); put(a); });
    d.set(value);
    return d;
}
// a field of colour that opens the picker; set by dialogs/color.js
let picker = null;
export function setPicker(fn) { picker = fn; }
export function pickColor(title, c, done, going) { if (picker) { picker(title, c, done, going); } }
export function well(c, put, title) {
    let v = c;
    const b = el("button.well", { type: "button", title: title, "aria-label": title || T("Color") }), d = function () { b.style.background = "rgb(" + v.map(Math.round).join(",") + ")"; };
    b.addEventListener("click", function () { pickColor(title || T("Color Picker"), v, function (x) { v = x; d(); put(x); }, function (x) { put(x || v); }); });
    b.set = function (x) { v = x; d(); };
    d();
    return b;
}

// a button with a picture; title is the tooltip
export function iconBtn(name, title, run, cls) { return el("button.ib" + (cls ? "." + cls : ""), { type: "button", title: title, "aria-label": title, onclick: run }, icon(name)); }
// buttons of which one is on: [[value, icon, title], ...]
export function toggles(options, value, put) { const w = el("span.toggles", options.map(function (o) { return iconBtn(o[1], o[2], function () { w.set(o[0]); put(o[0]); }); })); w.set = function (v) { options.forEach(function (o, i) { w.children[i].classList.toggle("on", o[0] === v); }); }; w.set(value); return w; }
export function toggle(name, title, value, put) { const b = iconBtn(name, title, function () { b.set(!v); put(v); }); let v = !!value; b.set = function (x) { v = !!x; b.classList.toggle("on", v); }; b.set(value); return b; }

/* ---------- dragging ---------- */

// fn(ev) while the button is held anywhere, done(ev) when it is let go
export function hold(fn, done) {
    const up = function (e) { removeEventListener("pointermove", fn); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); if (done) { done(e); } };
    addEventListener("pointermove", fn);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
}
export function dragOn(target, fn, done) {
    target.addEventListener("pointerdown", function (e) {
        if (e.button) { return; }
        e.preventDefault();
        fn(e, true);
        hold(function (ev) { fn(ev, false); }, done);
    });
}
// many wishes for a refresh in one frame are done once
const queue = new Set();
export function soon(fn) { if (!queue.size) { requestAnimationFrame(function () { const l = Array.from(queue); queue.clear(); l.forEach(function (f) { f(); }); }); } queue.add(fn); }
// is the keyboard needed by a field?
export function typing(e) { const t = e.target; return t && (t.tagName === "TEXTAREA" || t.isContentEditable || (t.tagName === "INPUT" && !/^(checkbox|radio|range|button|color)$/.test(t.type)) || t.tagName === "SELECT"); }
