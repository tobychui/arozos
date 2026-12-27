/*
    Photo Studio - the bars around the canvas: menu bar, options bar,
    toolbox, document tabs and the status bar
*/

import { app, on, emit, T, shown, setTab, setColor, pref, keepPrefs, toState } from "./state.js";
import { el, clear, icon, showMenu, closeMenus, menuOpen, iconBtn, hold, soon, showPop, closePop, numField, pickColor, lenText, fmt } from "./ui.js";
import { cmd, run, item, tip, setLetters, setPick, pretty } from "./commands.js";
import { zoomTo, zoom, stage, scrollX, setCursor } from "./stage.js";
import { weight, find } from "../core/model.js";
import { toHex } from "../core/color.js";

/* ---------- menu bar ---------- */

let menus = [], buttons = [];
// list: [[name, fn -> items], ...]
export function menuBar(list) {
    const host = clear(document.getElementById("menubar"));
    menus = list;
    host.appendChild(el("img.logo", { src: "img/module_icon.svg", alt: "", draggable: "false" }));
    buttons = list.map(function (m, i) {
        const b = el("button.mroot", { type: "button", tabindex: "-1" }, T(m[0]));
        b.addEventListener("pointerdown", function (e) { if (e.button) { return; } e.preventDefault(); if (b.classList.contains("open")) { closeMenus(); } else { openMenu(i); } });
        b.addEventListener("pointerenter", function () { if (menuOpen() && buttons.some(function (q) { return q.classList.contains("open"); })) { openMenu(i); } });
        host.appendChild(b);
        return b;
    });
    host.appendChild(el("span.grow"));
    app.nextMenu = function (d) { const i = buttons.findIndex(function (q) { return q.classList.contains("open"); }); if (i >= 0) { openMenu((i + d + buttons.length) % buttons.length); } };
}
function openMenu(i) { closeMenus(); const b = buttons[i]; showMenu(menus[i][1](), 0, 0, b, function () { b.classList.remove("open"); }); b.classList.add("open"); }

/* ---------- options bar ---------- */

let optHost, optMain, optEnd, fresh = [];
/*
    A tool builds its options with this:
        b.add(node, ...)     b.sep()      b.fresh(fn)  fn runs when options change
        b.end(node, ...)     stays at the right, always visible
*/
function builder() { return { add: function () { Array.from(arguments).forEach(function (n) { if (n) { optMain.appendChild(n); } }); }, sep: function () { optMain.appendChild(el("i.opt-sep")); }, end: function () { Array.from(arguments).forEach(function (n) { if (n) { optEnd.appendChild(n); } }); }, fresh: function (fn) { fresh.push(fn); fn(); } }; }
export function buildOptions() {
    if (!optHost) { return; }
    closePop();
    clear(optMain); clear(optEnd);
    fresh = [];
    const t = app.tool;
    if (t) {
        const b = el("button.opt-tool", { type: "button", title: t.name ? T(t.name) : "" }, icon(t.icon), icon("down"));
        b.addEventListener("click", function () { if (t.picker) { t.picker(b); } else { const g = groupOf(t.id); if (g) { flyout(g, b); } } });
        optMain.append(b, el("i.opt-sep"));
        if (t.bar) { t.bar(builder()); }
    }
    overflow();
}
// what does not fit moves behind the arrows
let hidden = [];
function overflow() {
    if (!optHost) { return; }
    hidden.forEach(function (n) { n.style.display = ""; });
    hidden = [];
    const more = optHost.querySelector(".opt-more"), r = optMain.getBoundingClientRect(), kids = Array.from(optMain.children);
    more.style.display = "none";
    if (!kids.length || kids[kids.length - 1].getBoundingClientRect().right <= r.right + 1) { return; }
    more.style.display = "";
    const lim = optMain.getBoundingClientRect().right;
    let cut = kids.findIndex(function (k) { return k.getBoundingClientRect().right > lim; });
    if (cut < 2) { cut = 2; }
    // a line at the end would stand alone
    if (kids[cut - 1] && kids[cut - 1].classList.contains("opt-sep")) { cut--; }
    hidden = kids.slice(cut);
    hidden.forEach(function (n) { n.style.display = "none"; });
}
function showHidden(e) {
    const l = hidden.slice(), box = el("div.opt-pop", l);
    l.forEach(function (n) { n.style.display = ""; });
    hidden = [];
    showPop(e.currentTarget, box, function () { l.forEach(function (n) { if (optMain.isConnected && box.contains(n)) { optMain.appendChild(n); } }); overflow(); });
}
export function initOptions() {
    optHost = document.getElementById("options");
    optMain = el("div.opt-main"); optEnd = el("div.opt-end");
    const more = el("button.ib.opt-more", { type: "button", title: T("More options"), onclick: showHidden }, icon("more")), ws = el("button.opt-ws", { type: "button", title: T("Workspace") }, el("span"), icon("down"));
    ws.addEventListener("click", function () { showMenu(app.workspaceItems ? app.workspaceItems() : [], 0, 0, ws); });
    optHost.append(optMain, more, optEnd, ws);
    const name = function () { ws.firstChild.textContent = T(app.prefs.workspace); };
    name();
    on("prefs", name);
    on("tool", buildOptions);
    on("opt", function () { fresh.forEach(function (f) { f(); }); soon(overflow); });
    on("tab", function () { fresh.forEach(function (f) { f(); }); });
    new ResizeObserver(function () { soon(overflow); }).observe(optHost);
}

/* ---------- tools ---------- */

const TOOLS = {}, GROUPS = [];
export function tool(t) { TOOLS[t.id] = t; return t; }
export function tools() { return TOOLS; }
// the toolbox from top to bottom: [letter, [ids]]
export function toolbox(list) { list.forEach(function (g) { const ids = g[1].filter(function (id) { return TOOLS[id]; }); if (ids.length) { GROUPS.push({ key: g[0], ids: ids, front: ids[0] }); } }); const l = {}; GROUPS.forEach(function (g) { if (g.key) { (l[g.key] = l[g.key] || []).push(g); } }); setLetters(l); GROUPS.forEach(function (g) { g.ids.forEach(function (id) { cmd("tool:" + id, TOOLS[id].name, null, function () { setTool(id); }, { off: false, tool: true }); }); }); }
function groupOf(id) { return GROUPS.find(function (g) { return g.ids.includes(id); }); }
export function setTool(id) {
    const t = TOOLS[id], g = groupOf(id);
    if (!t) { return; }
    if (app.tool === t) { return; }
    if (app.tool) { app.last = app.tool.id; if (app.tab && app.tool.leave) { app.tool.leave(); } }
    if (g) { g.front = id; (app.prefs.fronts = app.prefs.fronts || {})[g.ids[0]] = id; keepPrefs(); }
    app.tool = t;
    stage.temp = null;
    if (app.tab && t.enter) { t.enter(); }
    emit("tool");
    setCursor();
}
setPick(function (groups, shift) {
    const at = groups.findIndex(function (g) { return app.tool && g.ids.includes(app.tool.id); });
    if (at < 0 || !shift) { setTool(groups[at < 0 ? 0 : at].front); return; }
    const all = groups.reduce(function (l, g) { return l.concat(g.ids); }, []);
    setTool(all[(all.indexOf(app.tool.id) + 1) % all.length]);
});
function flyout(g, b) { const r = b.getBoundingClientRect(); showMenu(g.ids.map(function (id) { const t = TOOLS[id]; return { icon: t.icon, label: T(t.name), key: g.key, on: app.tool === t, run: function () { setTool(id); } }; }), r.right + 1, r.top); }

export function initToolbox() {
    const host = document.getElementById("toolbox"), box = el("div.tools"), list = [];
    GROUPS.forEach(function (g) { const f = app.prefs.fronts && app.prefs.fronts[g.ids[0]]; if (f && g.ids.includes(f)) { g.front = f; } });
    GROUPS.forEach(function (g) {
        const b = el("button.tool", { type: "button", tabindex: "-1" });
        let t0 = 0, held = false;
        b.addEventListener("pointerdown", function (e) { if (e.button) { return; } held = false; t0 = setTimeout(function () { held = true; flyout(g, b); }, 350); hold(function (ev) { if (g.ids.length > 1 && !held && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) > 12) { clearTimeout(t0); held = true; flyout(g, b); } }, function () { clearTimeout(t0); }); });
        b.addEventListener("click", function (e) { if (held) { return; } if (e.altKey && g.ids.length > 1) { setTool(g.ids[(g.ids.indexOf(g.front) + 1) % g.ids.length]); return; } setTool(g.front); });
        b.addEventListener("contextmenu", function (e) { e.preventDefault(); if (g.ids.length > 1) { flyout(g, b); } });
        b.addEventListener("dblclick", function () { const t = TOOLS[g.front]; if (t.twice) { t.twice(); } });
        box.appendChild(b);
        list.push([b, g]);
    });
    const show = function () { list.forEach(function (q) { const t = TOOLS[q[1].front]; clear(q[0]); q[0].append(icon(t.icon)); if (q[1].ids.length > 1) { q[0].appendChild(el("i.corner")); } q[0].title = T(t.name) + (q[1].key ? " (" + q[1].key + ")" : "") + (t.hint ? "\n" + T(t.hint) : ""); q[0].classList.toggle("on", app.tool === t); }); };
    const fold = el("button.tool-fold", { type: "button", tabindex: "-1", title: T("One or two columns"), onclick: function () { pref("tools2", !app.prefs.tools2); } });
    host.append(fold, box, colors(), modes());
    on("tool", show);
    const two = function () { host.classList.toggle("two", app.prefs.tools2); fold.textContent = app.prefs.tools2 ? "\u00AB" : "\u00BB"; };
    on("prefs", two);
    two();
    show();
}
function colors() {
    const f = el("button.fg", { type: "button", tabindex: "-1" }), b = el("button.bg", { type: "button", tabindex: "-1" }), w = el("div.colors", iconBtn("defcol", T("Default Foreground and Background Colors") + " (D)", function () { run("defaultColors"); }, "tiny"), iconBtn("swapcol", T("Switch Foreground and Background Colors") + " (X)", function () { run("swapColors"); }, "tiny"), b, f);
    [[f, "fg", "Set foreground color", "Color Picker (Foreground Color)"], [b, "bg", "Set background color", "Color Picker (Background Color)"]].forEach(function (q) { q[0].title = T(q[2]); q[0].addEventListener("click", function () { const c = app[q[1]]; pickColor(T(q[3]), c, function (x) { setColor(q[1], x); }); }); });
    const show = function () { f.style.background = toHex(app.fg); b.style.background = toHex(app.bg); };
    on("color", show);
    show();
    return w;
}
function modes() {
    const q = iconBtn("quickmask", "", function () { run("quickMask"); }, "wide"), s = iconBtn("screen", T("Change Screen Mode") + " (F)", function () { run("screenMode"); }, "wide");
    const show = function () { const st = shown(), v = !!(st && st.quick); q.classList.toggle("on", v); clear(q).append(icon(v ? "quickmaskon" : "quickmask")); q.title = T(v ? "Edit in Standard Mode" : "Edit in Quick Mask Mode") + " (Q)"; };
    q.addEventListener("dblclick", function () { emit("ask", "quickmask"); });
    s.addEventListener("contextmenu", function (e) { e.preventDefault(); showMenu([item("screen0"), item("screen1"), item("screen2")], e.clientX, e.clientY); });
    on("doc tab", show);
    show();
    return el("div.modes", q, s);
}

/* ---------- tabs ---------- */

export function titleOf(t) {
    const st = t.live || t.hist.st, l = st.active.length ? find(st, st.active[st.active.length - 1]) : null, ch = st.target === "mask" ? ", " + T("Layer Mask") : st.quick ? ", " + T("Quick Mask") : "";
    const layer = l && !(st.layers.length === 1 && l.bg) ? l.name + ", " : "";
    return t.file.name + " @ " + fmt(t.view.z * 100, t.view.z < 0.1 ? 2 : 1) + "% (" + layer + (st.mode === "gray" ? T("Gray") : "RGB") + ch + "/" + (st.max > 255 ? 16 : 8) + ")" + (t.hist.dirty ? " *" : "");
}
export function initTabs() {
    const host = document.getElementById("tabs");
    const draw = function () {
        clear(host);
        host.classList.toggle("none", !app.tabs.length);
        app.tabs.forEach(function (t) {
            const e = el("div.tab" + (t === app.tab ? ".on" : ""), { "data-id": t.id, title: t.file.path || t.file.name }, el("span", titleOf(t)), el("button", { type: "button", tabindex: "-1", title: T("Close") }, "\u00D7"));
            e.lastChild.addEventListener("click", function (ev) { ev.stopPropagation(); app.closeTab(t); });
            e.addEventListener("pointerdown", function (ev) {
                if (ev.button === 1) { ev.preventDefault(); app.closeTab(t); return; }
                if (ev.button || ev.target === e.lastChild) { return; }
                setTab(t);
                hold(function (m) { const at = document.elementFromPoint(m.clientX, host.getBoundingClientRect().top + 8), o = at && at.closest && at.closest(".tab"), i = Array.from(host.children).indexOf(o), j = app.tabs.indexOf(t); if (i >= 0 && i !== j) { app.tabs.splice(j, 1); app.tabs.splice(i, 0, t); draw(); } });
            });
            e.addEventListener("contextmenu", function (ev) { ev.preventDefault(); setTab(t); showMenu([item("close"), item("closeAll"), { label: T("Close Others"), off: app.tabs.length < 2, run: function () { app.closeOthers(t); } }, { sep: 1 }, item("new"), item("open"), { sep: 1 }, item("save"), item("saveAs")], ev.clientX, ev.clientY); });
            host.appendChild(e);
            t.label = e.firstChild;
        });
        const cur = host.querySelector(".tab.on");
        if (cur) { cur.scrollIntoView({ block: "nearest", inline: "nearest" }); }
        title();
    };
    const text = function () { app.tabs.forEach(function (t) { if (t.label) { const s = titleOf(t); if (t.label.textContent !== s) { t.label.textContent = s; } } }); title(); };
    const title = function () { const s = (app.tab ? app.tab.file.name + (app.tab.hist.dirty ? " *" : "") + " - " : "") + "Photo Studio"; if (document.title !== s) { document.title = s; if (typeof ao_module_setWindowTitle === "function") { try { ao_module_setWindowTitle(s); } catch (e) { /* outside of the desktop */ } } } };
    host.addEventListener("wheel", function (e) { host.scrollLeft += e.deltaY; });
    on("tab", draw);
    on("doc view file", function () { soon(text); });
    draw();
}

/* ---------- status bar ---------- */

const size = function (n) { return n >= 1073741824 ? fmt(n / 1073741824, 2) + "G" : n >= 1048576 ? fmt(n / 1048576, n >= 104857600 ? 1 : 2) + "M" : fmt(n / 1024, 1) + "K"; };
export { size as bytes };
export function initStatus() {
    const host = document.getElementById("status"), z = numField({ value: 100, min: 0.33, max: 3200, digits: 2, unit: "%", width: 62, title: T("Zoom"), put: function (v) { zoomTo(v / 100); } }), info = el("button.st-info", { type: "button", tabindex: "-1" }), arrow = el("button.st-arrow", { type: "button", tabindex: "-1", title: T("What is shown here") }, icon("right"));
    host.append(z, info, arrow, scrollX());
    const KINDS = [["Document Sizes", function (st) { const k = st.w * st.h * (st.mode === "gray" ? 1 : 3) * (st.max > 255 ? 2 : 1); return T("Doc:") + " " + size(k) + "/" + size(weight([st])); }], ["Document Profile", function (st) { return (st.icc ? T("Embedded profile") : T("Untagged")) + " (" + (st.mode === "gray" ? T("Gray") : "RGB") + ", " + (st.max > 255 ? 16 : 8) + " bpc)"; }], ["Document Dimensions", function (st) { return lenText(st.w) + " \u00D7 " + lenText(st.h) + " (" + fmt(st.dpi) + " ppi)"; }], ["History Size", function () { return T("History:") + " " + size(weight(app.tab.hist.items.map(function (i) { return i.st; }))); }], ["Current Tool", function () { return app.tool ? T(app.tool.name) : ""; }]];
    const show = function () { const st = shown(); host.classList.toggle("none", !st); if (st) { z.set(zoom() * 100); info.textContent = (KINDS[app.prefs.info] || KINDS[0])[1](st); } };
    arrow.addEventListener("click", function () { showMenu(KINDS.map(function (k, i) { return { label: T(k[0]), on: app.prefs.info === i, run: function () { pref("info", i); } }; }), 0, 0, arrow); });
    info.addEventListener("click", function () { const st = shown(); showPop(info, el("div.st-pop", [T("Width: %1", lenText(st.w, "px") + " (" + lenText(st.w, "cm") + ")"), T("Height: %1", lenText(st.h, "px") + " (" + lenText(st.h, "cm") + ")"), T("Channels: %1", (st.mode === "gray" ? "1 (" + T("Gray") + ", " : "3 (RGB, ") + (st.max > 255 ? 16 : 8) + " bpc)"), T("Resolution: %1 pixels/inch", fmt(st.dpi))].map(function (s) { return el("div", s); }))); });
    on("tab view tool prefs", function () { soon(show); });
    on("doc", function (e) { if (!e.live) { soon(show); } });
    show();
}
export { toState, pretty, tip };
