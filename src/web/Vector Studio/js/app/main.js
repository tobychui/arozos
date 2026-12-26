/*
    Vector Studio - start: puts the parts of the window together, loads the
    settings and the words, and opens what was asked for
*/

import { app, on, emit, doc, selLeaves, setSel, commit, T, setWords, setPrefSaver } from "./state.js";
import { el, clear, message, form } from "./ui.js";
import { initStage, stage, toDoc, repaint, px, hit } from "./stage.js";
import { setTool } from "./tools/kit.js";
import "./tools/xform.js";
import "./tools/select.js";
import "./tools/pen.js";
import "./tools/shape.js";
import "./tools/draw.js";
import "./tools/type.js";
import "./tools/misc.js";
import { picks } from "./tools/select.js";
import { initMenus, initKeys } from "./menus.js";
import { run } from "./commands.js";
import { initTabs, initToolbar, initControl, initStatus } from "./bars.js";
import { initDock } from "./dock.js";
import { cleanStyles } from "./panels/color.js";
import "./panels/object.js";
import "./panels/layers.js";
import * as F from "./files.js";
import { loadLibrary } from "./env.js";
import { icon } from "./icons.js";
import { make, insert, touch, bounds, NAMES } from "../core/model.js";
import { rect } from "../core/shapes.js";

const $ = function (id) { return document.getElementById(id); };

/* ---------- small commands of the control bar ---------- */

// a rectangle that cuts the picture; drag its corners to crop
app.maskImage = function () {
    const n = selLeaves().find(function (q) { return q.type === "image"; });
    if (!n) { return; }
    const b = bounds(n), p = n._p, i = p.children.indexOf(n), cut = make(doc(), "path", { subs: rect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0), rule: "nonzero", fill: null, stroke: null, sw: 1 });
    const g = make(doc(), "group", { children: [n, cut], clip: 1 });
    insert(p, g, i);
    setSel([cut]);
    commit(T("Mask"));
};
// open the path at the chosen anchors
app.cutHere = function () {
    const l = picks().sort(function (a, b) { return b.si - a.si || b.i - a.i; }), by = new Set();
    l.forEach(function (k) {
        const s = k.n.subs[k.si], n = s.pts.length, p = s.pts[k.i];
        if (!s || !p) { return; }
        const twin = Object.assign({}, p);
        if (s.closed) { s.pts = s.pts.slice(k.i).concat(s.pts.slice(0, k.i), [twin]); s.closed = false; } else if (k.i > 0 && k.i < n - 1) { const rest = { closed: false, pts: [twin].concat(s.pts.slice(k.i + 1)) }; s.pts = s.pts.slice(0, k.i + 1); k.n.subs.splice(k.si + 1, 0, rest); }
        by.add(k.n);
    });
    // pieces of one path become objects of their own
    const out = [];
    by.forEach(function (n) { if (n.subs.length > 1 && n.subs.every(function (s) { return !s.closed; })) { const p = n._p, at = p.children.indexOf(n), more = n.subs.slice(1).map(function (s) { const o = Object.assign({}, n, { subs: [s] }); delete o.id; return make(doc(), "path", JSON.parse(JSON.stringify(o))); }); n.subs = [n.subs[0]]; more.forEach(function (m, i) { insert(p, m, at + 1 + i); out.push(m); }); } touch(n); out.push(n); });
    setSel(out);
    commit(T("Cut Path"));
};

/* ---------- guides ---------- */

// out of the ruler, or an existing one moved with the selection tool
on("guide", function (o) { const g = { v: o.v ? 1 : 0, at: 0 }; doc().guides.push(g); dragGuide(g, o.e, true); });
export function guideAt(ev) { if (!app.tab || !app.prefs.guides || app.prefs.lockGuides) { return null; } return doc().guides.find(function (g) { return Math.abs((g.v ? ev.x : ev.y) - g.at) < px(3); }) || null; }
function dragGuide(g, e, fresh) {
    app.guideDrag = g;
    const was = g.at;
    let moved = fresh;
    const at = function (ev) { const r = stage.pane.getBoundingClientRect(), p = toDoc(ev.clientX - r.left, ev.clientY - r.top); return { p: g.v ? p.x : p.y, out: g.v ? ev.clientX - r.left < 18 : ev.clientY - r.top < 18 }; };
    const mv = function (ev) { ev.stopPropagation(); moved = true; const q = at(ev); g.at = q.p; if (ev.shiftKey) { const s = doc().grid.size / doc().grid.sub, o = doc().artboards[0]; g.at = Math.round((g.at - (g.v ? o.x : o.y)) / s) * s + (g.v ? o.x : o.y); } repaint(); };
    const up = function (ev) {
        removeEventListener("pointermove", mv, true);
        removeEventListener("pointerup", up, true);
        app.guideDrag = null;
        if (at(ev).out || (fresh && ev.target !== e.target && !stage.pane.contains(ev.target))) { doc().guides.splice(doc().guides.indexOf(g), 1); }
        if (moved && (g.at !== was || fresh)) { commit(T("Guide")); }
        repaint();
    };
    g.at = at(e).p;
    if (!fresh) { g.at = was; }
    addEventListener("pointermove", mv, true);
    addEventListener("pointerup", up, true);
}
function guidePress(e) {
    if (e.button || !app.tab || !app.tool || !/^(select|direct)$/.test(app.tool.id) || !e.target.classList.contains("over")) { return; }
    const r = stage.pane.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, p = toDoc(sx, sy);
    if (app.prefs.rulers && (sx < 18 || sy < 18)) { return; }
    const g = guideAt(p);
    if (!g || hit(p.x, p.y)) { return; }
    e.stopPropagation();
    e.preventDefault();
    if (e.detail === 2) { form(T("Guide"), [{ key: "at", label: T("Position"), type: "len", value: g.at - doc().artboards[app.tab.board][g.v ? "x" : "y"] }, { key: "del", label: T("Delete this guide"), type: "check", value: false }], function (v) { if (v.del) { doc().guides.splice(doc().guides.indexOf(g), 1); } else { g.at = v.at + doc().artboards[app.tab.board][g.v ? "x" : "y"]; } commit(T("Guide")); }); return; }
    dragGuide(g, e, false);
}

/* ---------- isolation bar, empty window ---------- */

function initExtras() {
    const iso = $("isobar"), none = $("empty");
    const show = function () {
        const t = app.tab;
        iso.style.display = t && t.iso ? "" : "none";
        clear(iso);
        if (t && t.iso) { iso.appendChild(el("button.ib", { type: "button", title: T("Exit Isolation Mode"), onclick: function () { run("isoEnd"); } }, icon("left"))); const l = []; for (let n = t.iso; n && n.type !== "root"; n = n._p) { l.unshift(n.name || (n.type === "layer" ? T("Layer") : "<" + T(n.clip ? "Clip Group" : "Group") + ">")); } iso.appendChild(el("span", l.join("  \u203A  "))); }
        none.style.display = t ? "none" : "";
        document.body.classList.toggle("nodoc", !t);
    };
    const words = function () {
        clear(none);
        const r = app.prefs.recent.slice(0, 6), b = function (i, t, k, fn) { return el("button.start", { type: "button", onclick: fn }, icon(i), el("span", t), el("small", k)); };
        none.appendChild(el("div.startbox", el("h2", "Vector Studio"), b("file", T("New Document"), "Alt+N", function () { run("new"); }), b("folder", F.inAroz() ? T("Open From ArozOS") : T("Open..."), "Ctrl+O", function () { run("open"); }), F.inAroz() ? b("up", T("Open From This Device"), "", function () { run("openDevice"); }) : null,
            r.length ? el("div.recents", el("h4", T("Recent")), r.map(function (f) { return el("button.recent", { type: "button", title: f.path, onclick: function () { F.openPath(f.path, f.name); } }, f.name); })) : null));
    };
    on("tab iso change", show);
    on("words recent prefs", words);
    words();
    show();
}

/* ---------- settings ---------- */

function mergePrefs(p) {
    if (!p || typeof p !== "object") { return; }
    Object.keys(p).forEach(function (k) {
        const d = app.prefs[k], v = p[k];
        if (v === null || v === undefined) { return; }
        if (d && typeof d === "object" && !Array.isArray(d)) { if (typeof v === "object") { Object.keys(d).forEach(function (q) { if (typeof v[q] === typeof d[q]) { d[q] = v[q]; } }); } } else if (d === null || d === undefined || typeof d === typeof v) { app.prefs[k] = v; }
    });
    app.prefs.recent = (Array.isArray(app.prefs.recent) ? app.prefs.recent : []).filter(function (r) { return r && typeof r.path === "string" && typeof r.name === "string"; });
    app.prefs.styles = cleanStyles(app.prefs.styles);
}
function localPrefs() { try { return JSON.parse(localStorage.getItem("vectorstudio.prefs") || "null"); } catch (e) { return null; } }
function agi(data) { return new Promise(function (ok) { try { ao_module_agirun("Vector Studio/backend/prefs.js", data, function (r) { if (typeof r === "string") { try { r = JSON.parse(r); } catch (e) { r = null; } } ok(r && !r.error ? r : null); }, function () { ok(null); }, 8000); } catch (e) { ok(null); } }); }

async function loadWords() {
    if (typeof applocale === "undefined") { return; }
    await new Promise(function (ok) {
        const t = setTimeout(ok, 4000), done = function () { clearTimeout(t); ok(); };
        try { applocale.init("locale/vectorstudio.json", function () { applocale.translate(); setWords(function (s) { return applocale.getString(s, s); }); NAMES.layer = T("Layer"); NAMES.board = T("Artboard"); document.documentElement.lang = applocale.lang; done(); }, done); } catch (e) { done(); }
    });
}

async function start() {
    const got = await agi({ action: "get" });
    // without an answer the page runs on its own, outside of ArozOS
    app.server = got !== null;
    mergePrefs(got || localPrefs());
    setPrefSaver(function (p) { const s = JSON.stringify(p); try { localStorage.setItem("vectorstudio.prefs", s); } catch (e) { /* storage may be off */ } if (app.server) { agi({ action: "set", data: s }); } });
    await loadWords();

    initStage($("stage"));
    $("stage").addEventListener("pointerdown", guidePress, true);
    initMenus($("menubar"));
    initToolbar($("toolbar"));
    initControl($("control"));
    initTabs($("tabs"));
    initStatus($("status"));
    initDock($("dock"));
    initExtras();
    initKeys();
    F.initDrop(document.body);
    setTool("select");
    loadLibrary();
    window.ao_module_close = F.closeAll;
    document.body.classList.add("ready");

    const input = typeof ao_module_loadInputFiles === "function" ? ao_module_loadInputFiles() : null;
    if (Array.isArray(input)) { for (const f of input) { if (f && f.filepath) { await F.openPath(f.filepath, f.filename || f.filepath.split("/").pop()); } } }
    await F.offerRecovery();
    emit("prefs", { key: "all" });
}
start().catch(function (e) { console.error(e); message("Vector Studio", String(e.message || e)); });


