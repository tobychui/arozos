/*
    Vector Studio - the dock at the right side

    Panels stand in groups with tabs. A group is either open in the column
    or an icon in the narrow strip next to it, whose panel flies out when
    the icon is pressed. Tabs can be dragged to other groups and between the
    column and the strip. Where everything is kept in prefs.dock:
        { col: [[panel, ...], ...], strip: [...], front: { panel: 1 },
          low: { panel: 1 }, width, shut }
*/

import { app, on, T, pref, keepPrefs } from "./state.js";
import { el, clear, showMenu, iconBtn } from "./ui.js";
import { icon } from "./icons.js";
import { soon } from "./bars.js";
import { cmd } from "./commands.js";

const PANELS = {};
let host, col, strip, fly = null, flyId = null;

/*
    panel({ id, name, icon, on, build, menu })
        on      the events after which it is shown anew
        build   function (body) -> function that brings the body up to date
        menu    function -> menu items
*/
export function panel(def) { PANELS[def.id] = def; def.on.split(" ").forEach(function (n) { on(n, function (e) { if (n === "change" && e.live && def.calm) { return; } touchPanel(def); }); }); }
function touchPanel(p) { if (p.body && p.body.isConnected) { soon(p.fresh); } }

const FIRST = { col: [["color", "guide"], ["swatches", "styles"], ["stroke", "gradient", "opacity"], ["layers", "boards"]], strip: [["look"], ["align", "transform", "path"], ["char", "para"], ["info", "nav", "hist"]], front: {}, low: {}, width: 248, shut: false };
function state() {
    let d = app.prefs.dock;
    if (!d || !Array.isArray(d.col) || !Array.isArray(d.strip)) { d = app.prefs.dock = JSON.parse(JSON.stringify(FIRST)); d.shut = innerWidth < 1000; }
    const seen = new Set();
    ["col", "strip"].forEach(function (k) { d[k] = d[k].map(function (g) { return (Array.isArray(g) ? g : []).filter(function (p) { if (!PANELS[p] || seen.has(p)) { return false; } seen.add(p); return true; }); }).filter(function (g) { return g.length; }); });
    d.front = d.front || {};
    d.low = d.low || {};
    return d;
}
function frontOf(g) { const f = state().front; return g.find(function (p) { return f[p]; }) || g[0]; }
function bring(id) { const d = state(); ["col", "strip"].forEach(function (k) { d[k].forEach(function (g) { if (g.includes(id)) { g.forEach(function (p) { delete d.front[p]; }); d.front[id] = 1; } }); }); }

function bodyOf(p) {
    if (!p.body) { p.body = el("div.panel-body.p-" + p.id); p.fresh = p.build(p.body) || function () { }; }
    return p.body;
}

function groupBox(g, flying) {
    const d = state(), id = frontOf(g), p = PANELS[id], low = !flying && g.some(function (q) { return d.low[q]; });
    const tabs = el("div.ptabs"), box = el("div.pgroup" + (low ? ".low" : "") + (id === "layers" || id === "boards" || id === "hist" ? ".grow" : ""), tabs);
    box._g = g;
    g.forEach(function (q) {
        const t = el("div.ptab" + (q === id ? ".on" : ""), T(PANELS[q].name));
        t.addEventListener("pointerdown", function (e) { if (e.button === 0) { dragTab(e, q, function () { bring(q); if (low) { g.forEach(function (r) { delete d.low[r]; }); } layout(); if (flying) { flyId = q; } keepPrefs(); }); } });
        t.addEventListener("dblclick", function () { if (flying) { return; } if (low) { g.forEach(function (r) { delete d.low[r]; }); } else { d.low[q] = 1; } layout(); keepPrefs(); });
        tabs.appendChild(t);
    });
    tabs.appendChild(el("span.grow"));
    tabs.appendChild(iconBtn("menu", T("Panel menu"), function (e) {
        const own = p.menu ? p.menu().concat([{ sep: 1 }]) : [], inCol = d.col.includes(g);
        showMenu(own.concat([{ label: inCol ? T("Show as Icon") : T("Show in the Column"), run: function () { moveGroup(g, inCol ? "strip" : "col"); } }, { label: T("Close"), run: function () { hidePanel(id); } }]), 0, 0, e.currentTarget);
    }, "pmenu"));
    if (!low) { box.appendChild(bodyOf(p)); p.fresh(); }
    return box;
}
function moveGroup(g, to) { const d = state(); d.col = d.col.filter(function (x) { return x !== g; }); d.strip = d.strip.filter(function (x) { return x !== g; }); d[to].push(g); if (to === "col") { d.shut = false; } flyId = null; layout(); keepPrefs(); }

export function layout() {
    const d = state();
    clear(col);
    clear(strip);
    closeFly(true);
    host.classList.toggle("shut", d.shut || !d.col.length);
    col.style.width = d.width + "px";
    if (!d.shut) { d.col.forEach(function (g) { col.appendChild(groupBox(g)); }); }
    const icons = d.shut ? d.col.concat(d.strip) : d.strip;
    strip.appendChild(el("button.pfold", { type: "button", title: d.shut ? T("Expand the panels") : T("Collapse the panels to icons"), onclick: function () { d.shut = !d.shut; flyId = null; layout(); keepPrefs(); } }, d.shut ? "\u00AB" : "\u00BB"));
    icons.forEach(function (g) {
        const b = el("div.picons");
        b._g = g;
        g.forEach(function (id) {
            const i = el("button.picon" + (flyId === id ? ".on" : ""), { type: "button", title: T(PANELS[id].name) }, icon(PANELS[id].icon));
            i._id = id;
            i.addEventListener("pointerdown", function (e) { if (e.button === 0) { e.preventDefault(); dragTab(e, id, function () { if (flyId === id) { closeFly(); } else { bring(id); openFly(id); } }); } });
            b.appendChild(i);
        });
        strip.appendChild(b);
    });
    if (flyId) { openFly(flyId); }
    requestAnimationFrame(sizeUp);
}
function sizeUp() { if (host) { host.style.setProperty("--dock", col.offsetWidth + "px"); } }

function openFly(id) {
    closeFly(true);
    const d = state(), g = (d.shut ? d.col.concat(d.strip) : d.strip).find(function (q) { return q.includes(id); });
    if (!g) { return; }
    flyId = id;
    fly = el("div.pfly", groupBox(g, true));
    host.appendChild(fly);
    const at = Array.from(strip.querySelectorAll(".picon")).find(function (b) { return b._id === id; });
    strip.querySelectorAll(".picon").forEach(function (b) { b.classList.toggle("on", b._id === id); });
    if (at) { const r = at.getBoundingClientRect(), h = host.getBoundingClientRect(); fly.style.right = h.right - r.left + 1 + "px"; fly.style.top = Math.max(0, Math.min(r.top - h.top - 4, h.height - fly.offsetHeight)) + "px"; }
    fly.style.width = Math.max(266, d.width) + "px";
    keepIn();
}
function keepIn() { if (fly) { const h = host.getBoundingClientRect(), r = fly.getBoundingClientRect(); if (r.bottom > h.bottom) { fly.style.top = Math.max(0, r.top - h.top - (r.bottom - h.bottom)) + "px"; } } }
function closeFly(keep) { if (fly) { fly.remove(); fly = null; } if (!keep) { flyId = null; if (strip) { strip.querySelectorAll(".picon.on").forEach(function (b) { b.classList.remove("on"); }); } } }

/* ---------- open and close panels ---------- */

export function isShown(id) { const p = PANELS[id]; return !!(p.body && p.body.isConnected); }
export function showPanel(id) {
    const d = state();
    host.classList.remove("hide");
    if (!d.col.concat(d.strip).some(function (g) { return g.includes(id); })) { d.strip.push([id]); }
    bring(id);
    const g = d.col.find(function (q) { return q.includes(id); });
    if (g && !d.shut) { g.forEach(function (q) { delete d.low[q]; }); layout(); } else { flyId = id; layout(); }
    keepPrefs();
}
function hidePanel(id) { const d = state(); if (flyId === id) { flyId = null; } ["col", "strip"].forEach(function (k) { d[k] = d[k].map(function (g) { return g.filter(function (p) { return p !== id; }); }).filter(function (g) { return g.length; }); }); layout(); keepPrefs(); }
app.panelItems = function () { return Object.keys(PANELS).map(function (id) { return { label: T(PANELS[id].name), on: isShown(id), run: function () { if (isShown(id)) { if (flyId === id) { closeFly(); } else { hidePanel(id); } } else { showPanel(id); } } }; }); };
cmd("panels", "Show or Hide Panels", "", function () { host.classList.toggle("hide"); });
cmd("resetPanels", "Reset Panels", "", function () { app.prefs.dock = null; flyId = null; host.classList.remove("hide"); state(); layout(); keepPrefs(); });
cmd("screen", "Full Screen View", "", function () { document.body.classList.toggle("wide"); });

/* ---------- dragging a tab ---------- */

function dragTab(e, id, click) {
    const x = e.clientX, y = e.clientY, d = state();
    let ghost = null, spot = null;
    const mark = el("div.pmark");
    const find = function (ev) {
        const at = document.elementFromPoint(ev.clientX, ev.clientY), g = at && at.closest && at.closest(".pgroup,.picons");
        if (at && at.closest && at.closest(".pfly")) { return null; }
        if (!g) { const c = at && at.closest && at.closest(".dock-col,.dock-strip"); return c ? { into: c === col ? "col" : "strip", at: 999, box: c.getBoundingClientRect(), side: "end" } : null; }
        const r = g.getBoundingClientRect(), where = g.classList.contains("pgroup") ? "col" : "strip", list = where === "col" || !d.shut ? d[where] : d.col.includes(g._g) ? d.col : d.strip, i = list.indexOf(g._g), f = (ev.clientY - r.top) / r.height;
        const edge = where === "col" ? 0.2 : 0.15;
        return f < edge && ev.clientY - r.top < 8 ? { list: list, at: i, box: r, side: "top" } : f > 1 - edge ? { list: list, at: i + 1, box: r, side: "bottom" } : { list: list, group: g._g, box: r, side: "in" };
    };
    const mv = function (ev) {
        if (!ghost) { if (Math.hypot(ev.clientX - x, ev.clientY - y) < 6) { return; } ghost = el("div.pghost", icon(PANELS[id].icon), T(PANELS[id].name)); document.body.appendChild(ghost); document.body.appendChild(mark); }
        ghost.style.left = ev.clientX + 8 + "px";
        ghost.style.top = ev.clientY + 8 + "px";
        spot = find(ev);
        mark.style.display = spot ? "" : "none";
        if (spot) { const b = spot.box; Object.assign(mark.style, { left: b.left + "px", width: b.width + "px", top: (spot.side === "bottom" || spot.side === "end" ? b.bottom - 3 : b.top) + "px", height: spot.side === "in" ? b.height + "px" : "3px" }); mark.classList.toggle("in", spot.side === "in"); }
    };
    const up = function () {
        removeEventListener("pointermove", mv);
        removeEventListener("pointerup", up);
        if (!ghost) { click(); return; }
        ghost.remove();
        mark.remove();
        if (!spot || (spot.group && spot.group.includes(id))) { return; }
        const own = d.col.concat(d.strip).find(function (g) { return g.includes(id); });
        if (own) { own.splice(own.indexOf(id), 1); }
        if (spot.group) { spot.group.push(id); } else { (spot.list || d[spot.into]).splice(spot.at, 0, [id]); }
        flyId = null;
        state();
        bring(id);
        layout();
        keepPrefs();
    };
    addEventListener("pointermove", mv);
    addEventListener("pointerup", up);
}

export function initDock(e) {
    host = e;
    strip = el("div.dock-strip");
    col = el("div.dock-col");
    const edge = el("div.dock-edge", { title: T("Drag to resize the panels") });
    edge.addEventListener("pointerdown", function (ev) {
        const x = ev.clientX, d = state(), w = d.width;
        const mv = function (q) { d.width = Math.max(210, Math.min(480, w + x - q.clientX)); col.style.width = d.width + "px"; };
        const up = function () { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); pref("dock", d); };
        addEventListener("pointermove", mv);
        addEventListener("pointerup", up);
    });
    host.appendChild(strip);
    host.appendChild(edge);
    host.appendChild(col);
    layout();
    on("words", function () { Object.keys(PANELS).forEach(function (k) { PANELS[k].body = null; }); layout(); });
    on("dock", layout);
    addEventListener("resize", keepIn);
    document.addEventListener("pointerdown", function (ev) { if (fly && ev.target.closest && ev.target.closest(".over") && app.prefs.autoFold) { closeFly(); } });
}
