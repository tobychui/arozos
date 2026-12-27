/*
    Photo Studio - the panels at the right side

    The dock is made of columns, a column of groups, a group of panels with
    tabs. A column is open or folded to icons, whose panels fly out when an
    icon is pressed. Tabs can be dragged to other groups, between groups, to
    the left edge for a new column, or onto the canvas, where they float.

        prefs.dock = { cols: [{ open, w, groups: [G] }], float: [G + { x, y, w, h }] }
        G = { ids: [panel, ...], front, low, h }
*/

import { app, on, T, keepPrefs, pref, emit } from "./state.js";
import { el, clear, icon, iconBtn, showMenu, hold, soon } from "./ui.js";
import { cmd } from "./commands.js";

const PANELS = {};
let host = null, fly = null, flyId = null;

/*
    panel({ id, name, icon, key, on, build, menu, grow, calm })
        on      the events after which it is shown anew
        build   function (body) -> function that brings the body up to date
        menu    function -> menu items
        grow    takes what height is left
        calm    waits for the end of a drag
*/
export function panel(d) {
    PANELS[d.id] = d;
    d.on.split(" ").filter(Boolean).forEach(function (n) { on(n, function (e) { if (n === "doc" && e.live && d.calm) { return; } if (d.body && d.body.isConnected) { soon(d.fresh); } }); });
    cmd("panel:" + d.id, d.name, d.key, function () { togglePanel(d.id); }, { off: false, always: true, view: true, on: function () { return isShown(d.id); } });
}
export function panels() { return Object.keys(PANELS); }
export function panelOf(id) { return PANELS[id]; }

const G = function (ids, o) { return Object.assign({ ids: ids.split(" "), front: ids.split(" ")[0] }, o); };
export const SPACES = {
    Essentials: function () { return { cols: [{ open: false, w: 260, groups: [G("history properties"), G("brush brushes clonesrc"), G("char para"), G("info navigator histogram")] }, { open: true, w: 262, groups: [G("color swatches"), G("adjust styles"), G("layers channels paths", { h: 0 })] }], float: [] }; },
    Photography: function () { return { cols: [{ open: false, w: 260, groups: [G("history properties"), G("clonesrc info")] }, { open: true, w: 262, groups: [G("histogram navigator"), G("adjust swatches"), G("layers channels paths")] }], float: [] }; },
    Painting: function () { return { cols: [{ open: false, w: 260, groups: [G("navigator history"), G("adjust styles properties")] }, { open: true, w: 280, groups: [G("swatches color"), G("brushes brush clonesrc"), G("layers channels paths")] }], float: [] }; },
    Typography: function () { return { cols: [{ open: false, w: 260, groups: [G("history properties"), G("color swatches"), G("adjust")] }, { open: true, w: 262, groups: [G("char para"), G("styles"), G("layers channels paths")] }], float: [] }; }
};
function state() {
    let d = app.prefs.dock;
    if (!d || !Array.isArray(d.cols) || !Array.isArray(d.float)) { d = app.prefs.dock = (SPACES[app.prefs.workspace] || SPACES.Essentials)(); if (innerWidth < 900) { d.cols.forEach(function (c) { c.open = false; }); } }
    const seen = new Set(), tidy = function (l) { return (Array.isArray(l) ? l : []).filter(function (g) { if (!g || !Array.isArray(g.ids)) { return false; } g.ids = g.ids.filter(function (p) { if (!PANELS[p] || seen.has(p)) { return false; } seen.add(p); return true; }); if (!g.ids.includes(g.front)) { g.front = g.ids[0]; } return g.ids.length; }); };
    d.cols.forEach(function (c) { c.groups = tidy(c.groups); });
    d.cols = d.cols.filter(function (c) { return c.groups.length; });
    d.float = tidy(d.float);
    return d;
}
function where(id) { const d = state(); for (const c of d.cols) { const g = c.groups.find(function (q) { return q.ids.includes(id); }); if (g) { return { g: g, col: c, list: c.groups }; } } const f = d.float.find(function (q) { return q.ids.includes(id); }); return f ? { g: f, list: d.float } : null; }
function bodyOf(p) { if (!p.body) { p.body = el("div.panel-body.p-" + p.id); p.fresh = p.build(p.body) || function () { }; } return p.body; }

function groupBox(g, how) {
    const p = PANELS[g.front], tabs = el("div.ptabs"), low = g.low && how !== "fly", box = el("div.pgroup" + (low ? ".low" : "") + (p.grow && !low ? ".fill" : ""), tabs);
    box._g = g;
    g.ids.forEach(function (id) {
        const t = el("div.ptab" + (id === g.front ? ".on" : ""), T(PANELS[id].name));
        t.addEventListener("pointerdown", function (e) { if (e.button === 0) { dragTab(e, [id], function () { g.front = id; g.low = false; if (how === "fly") { flyId = id; } layout(); keepPrefs(); }); } });
        t.addEventListener("dblclick", function () { if (how !== "fly") { g.low = !g.low; layout(); keepPrefs(); } });
        tabs.appendChild(t);
    });
    const rest = el("span.grow");
    rest.addEventListener("pointerdown", function (e) { if (e.button === 0) { if (how === "float") { const x = e.clientX - g.x, y = e.clientY - g.y; hold(function (ev) { g.x = Math.max(40 - g.w, Math.min(innerWidth - 40, ev.clientX - x)); g.y = Math.max(0, Math.min(innerHeight - 30, ev.clientY - y)); box.style.left = g.x + "px"; box.style.top = g.y + "px"; }, keepPrefs); } else { dragTab(e, g.ids.slice(), function () { }); } } });
    rest.addEventListener("dblclick", function () { if (how !== "fly") { g.low = !g.low; layout(); keepPrefs(); } });
    tabs.appendChild(rest);
    tabs.appendChild(iconBtn("menu", T("Panel menu"), function (e) { const own = p.menu ? p.menu().concat([{ sep: 1 }]) : []; showMenu(own.concat([{ label: T("Close"), run: function () { hidePanel(p.id); } }, { label: T("Close Tab Group"), run: function () { g.ids.slice().forEach(hidePanel); } }]), 0, 0, e.currentTarget); }, "pmenu"));
    if (how === "float") { tabs.appendChild(el("button.px", { type: "button", tabindex: "-1", title: T("Close"), onclick: function () { g.ids.slice().forEach(hidePanel); } }, "\u00D7")); }
    if (!low) { box.appendChild(bodyOf(p)); p.fresh(); }
    return box;
}

export function layout() {
    if (!host) { return; }
    const d = state();
    clear(host);
    document.querySelectorAll(".pfloat").forEach(function (f) { f.remove(); });
    fly = null;
    d.cols.forEach(function (c) {
        const box = el("div.dcol" + (c.open ? ".open" : ".shut"), { style: c.open ? "width:" + c.w + "px" : null }), size = el("i.dsize"), top = el("div.dtop", { title: c.open ? T("Collapse to icons") : T("Expand panels"), onclick: function () { c.open = !c.open; flyId = null; layout(); keepPrefs(); } }, c.open ? "\u00BB" : "\u00AB");
        box._c = c;
        size.addEventListener("pointerdown", function (e) { if (e.button || !c.open) { return; } e.preventDefault(); const x = e.clientX, w = c.w; hold(function (ev) { c.w = Math.max(210, Math.min(520, w + x - ev.clientX)); box.style.width = c.w + "px"; }, function () { keepPrefs(); emit("dock"); }); });
        box.append(size, top);
        const body = el("div.dbody");
        c.groups.forEach(function (g, i) {
            if (c.open) {
                const b = groupBox(g);
                if (g.h && !b.classList.contains("fill") && !g.low) { b.style.height = g.h + "px"; }
                body.appendChild(b);
                if (i < c.groups.length - 1) { const r = el("i.gsize"); r.addEventListener("pointerdown", function (e) { if (e.button || g.low) { return; } e.preventDefault(); const y = e.clientY, next = c.groups[i + 1], nb = r.nextSibling, h = b.offsetHeight, nh = nb.offsetHeight, up = !b.classList.contains("fill"); hold(function (ev) { const m = ev.clientY - y; if (up) { g.h = Math.max(60, h + m); b.style.height = g.h + "px"; } else if (!nb.classList.contains("fill")) { next.h = Math.max(60, nh - m); nb.style.height = next.h + "px"; } }, function () { keepPrefs(); emit("dock"); }); }); body.appendChild(r); }
            } else {
                const b = el("div.picons");
                b._g = g;
                g.ids.forEach(function (id) { const i2 = el("button.picon", { type: "button", tabindex: "-1", title: T(PANELS[id].name) }, icon(PANELS[id].icon)); i2._id = id; i2.addEventListener("pointerdown", function (e) { if (e.button === 0) { e.preventDefault(); dragTab(e, [id], function () { if (flyId === id) { closeFly(); } else { g.front = id; openFly(id); } }); } }); b.appendChild(i2); });
                body.appendChild(b);
            }
        });
        box.appendChild(body);
        host.appendChild(box);
    });
    d.float.forEach(function (g) { const b = groupBox(g, "float"), s = el("i.fsize"); b.classList.add("pfloat"); b.style.cssText = "left:" + g.x + "px;top:" + g.y + "px;width:" + g.w + "px;" + (g.h && !g.low ? "height:" + g.h + "px" : ""); s.addEventListener("pointerdown", function (e) { e.preventDefault(); const x = e.clientX, y = e.clientY, w = b.offsetWidth, h = b.offsetHeight; hold(function (ev) { g.w = Math.max(200, w + ev.clientX - x); g.h = Math.max(80, h + ev.clientY - y); b.style.width = g.w + "px"; b.style.height = g.h + "px"; }, keepPrefs); }); b.appendChild(s); document.body.appendChild(b); });
    if (flyId && where(flyId) && where(flyId).col && !where(flyId).col.open) { openFly(flyId); } else { flyId = null; }
    emit("dock");
}
function openFly(id) {
    closeFly(true);
    const w = where(id);
    if (!w) { return; }
    flyId = id;
    w.g.front = id;
    fly = el("div.pfly", groupBox(w.g, "fly"));
    fly.style.width = Math.max(262, w.col.w || 0) + "px";
    host.appendChild(fly);
    const at = Array.from(host.querySelectorAll(".picon")).find(function (b) { return b._id === id; }), r = at.getBoundingClientRect(), h = host.getBoundingClientRect();
    host.querySelectorAll(".picon").forEach(function (b) { b.classList.toggle("on", b === at); });
    fly.style.right = h.right - r.left + 3 + "px";
    fly.style.top = Math.max(0, Math.min(r.top - h.top - 4, h.height - fly.offsetHeight - 4)) + "px";
    keepPrefs();
}
function closeFly(quiet) { if (fly) { fly.remove(); fly = null; } if (!quiet) { flyId = null; } if (host) { host.querySelectorAll(".picon.on").forEach(function (b) { b.classList.remove("on"); }); } }

/* ---------- opening and closing ---------- */

export function isShown(id) { const p = PANELS[id]; return !!(p && p.body && p.body.isConnected); }
export function showPanel(id) {
    if (isShown(id) && !document.body.classList.contains("bare")) { return; }
    document.body.classList.remove("bare", "nodock");
    let w = where(id);
    if (!w) { const d = state(); if (!d.cols.length) { d.cols.push({ open: false, w: 262, groups: [] }); } d.cols[0].groups.push({ ids: [id], front: id }); w = where(id); }
    w.g.front = id;
    w.g.low = false;
    if (w.col && !w.col.open) { flyId = id; }
    layout();
    keepPrefs();
}
export function hidePanel(id) { const w = where(id); if (!w) { return; } if (flyId === id) { flyId = null; } w.g.ids = w.g.ids.filter(function (p) { return p !== id; }); layout(); keepPrefs(); }
export function togglePanel(id) { if (isShown(id)) { if (flyId === id) { closeFly(); } else { hidePanel(id); } } else { showPanel(id); } }
export function setSpace(name) { app.prefs.docks[app.prefs.workspace] = app.prefs.dock; app.prefs.dock = app.prefs.docks[name] || null; flyId = null; pref("workspace", name); layout(); }
export function resetSpace() { delete app.prefs.docks[app.prefs.workspace]; app.prefs.dock = null; flyId = null; layout(); keepPrefs(); }
app.workspaceItems = function () { return Object.keys(SPACES).map(function (n) { return { label: T(n), on: app.prefs.workspace === n, run: function () { setSpace(n); } }; }).concat([{ sep: 1 }, { label: T("Reset %1", T(app.prefs.workspace)), run: resetSpace }]); };

/* ---------- dragging tabs ---------- */

function dragTab(e, ids, click) {
    const x = e.clientX, y = e.clientY;
    let ghost = null, spot = null;
    const mark = el("div.pmark");
    const find = function (ev) {
        const at = document.elementFromPoint(ev.clientX, ev.clientY), near = at && at.closest ? at : null;
        if (!near || near.closest(".pfly")) { return null; }
        const g = near.closest(".pgroup,.picons"), c = near.closest(".dcol");
        if (g) {
            const r = g.getBoundingClientRect(), list = g.classList.contains("pfloat") ? null : (c && c._c.groups), f = ev.clientY - r.top;
            if (list && c && ev.clientX - c.getBoundingClientRect().left < 10) { return { col: c._c, box: c.getBoundingClientRect(), side: "left" }; }
            if (list && f < 7) { return { list: list, at: list.indexOf(g._g), box: r, side: "top" }; }
            if (list && r.bottom - ev.clientY < 9) { return { list: list, at: list.indexOf(g._g) + 1, box: r, side: "bottom" }; }
            return { group: g._g, box: r, side: "in" };
        }
        if (c) { return { list: c._c.groups, at: 999, box: c.getBoundingClientRect(), side: "bottom" }; }
        return { free: true, x: ev.clientX - 40, y: ev.clientY - 10 };
    };
    hold(function (ev) {
        if (!ghost) { if (Math.hypot(ev.clientX - x, ev.clientY - y) < 6) { return; } ghost = el("div.pghost", ids.map(function (i) { return T(PANELS[i].name); }).join(" | ")); document.body.append(ghost, mark); }
        ghost.style.left = ev.clientX + 10 + "px"; ghost.style.top = ev.clientY + 8 + "px";
        spot = find(ev);
        const b = spot && spot.box;
        mark.style.display = b ? "" : "none";
        if (b) { mark.className = "pmark " + spot.side; mark.style.left = b.left + "px"; mark.style.top = (spot.side === "bottom" ? b.bottom - 3 : b.top) + "px"; mark.style.width = (spot.side === "left" ? 4 : b.width) + "px"; mark.style.height = (spot.side === "in" || spot.side === "left" ? b.height : 4) + "px"; }
    }, function () {
        mark.remove();
        if (!ghost) { click(); return; }
        ghost.remove();
        if (!spot) { return; }
        const d = state(), from = where(ids[0]);
        if (spot.group && spot.group === from.g && ids.length === 1) { return; }
        const low = from.g.low, target = spot.group;
        if (target && target === from.g) { return; }
        const cols = spot.col ? d.cols.indexOf(spot.col) : 0, anchor = spot.list && spot.list[spot.at];
        from.g.ids = from.g.ids.filter(function (p) { return !ids.includes(p); });
        const g = { ids: ids, front: ids[0], low: low && ids.length > 1 };
        if (target) { target.ids = target.ids.concat(ids); target.front = ids[0]; target.low = false; }
        else if (spot.list) { const i = anchor ? spot.list.indexOf(anchor) : spot.list.length; spot.list.splice(i < 0 ? spot.list.length : i, 0, g); }
        else if (spot.col) { d.cols.splice(cols, 0, { open: true, w: 262, groups: [g] }); }
        else { d.float.push(Object.assign(g, { x: Math.max(0, spot.x), y: Math.max(0, spot.y), w: 262, h: PANELS[ids[0]].grow ? 320 : 0 })); }
        flyId = null;
        layout();
        keepPrefs();
    });
}

export function initDock() {
    host = document.getElementById("dock");
    layout();
    document.addEventListener("pointerdown", function (e) { if (fly && e.target.closest && e.target.closest("#stage .view") && !e.button) { /* stays open while painting, as the panel is often needed again */ } });
}
