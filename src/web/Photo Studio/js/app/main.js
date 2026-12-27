/*
    Photo Studio - start: puts the parts of the window together, loads the
    settings and the words, and opens what was asked for
*/

import "./jobs.js";
import { app, on, emit, T, setWords, setStore, setColor, flushPrefs, PREFS } from "./state.js";
import { message, form, toast } from "./ui.js";
import { initStage, setTemps } from "./stage.js";
import { initKeys } from "./commands.js";
import { initOptions, initToolbox, initTabs, initStatus, toolbox, setTool, tools } from "./bars.js";
import { initDock } from "./dock.js";
import { initCommands, initMenus } from "./menus.js";
import { initBrushes } from "./brushes.js";
import { learnFormats } from "./images.js";
import { loadLibrary } from "./fonts.js";
import { initPresets, loadPresets } from "./presets.js";
import * as F from "./files.js";
import "./dialogs/color.js";
import "./develop.js";
import "./panels/color.js";
import "./panels/adjust.js";
import "./panels/layers.js";
import "./panels/info.js";
import "./panels/brush.js";
import "./panels/type.js";
import "./tools/view.js";
import "./tools/move.js";
import "./tools/transform.js";
import "./tools/select.js";
import "./tools/crop.js";
import "./tools/paint.js";
import "./tools/retouch.js";
import "./tools/fill.js";
import "./tools/measure.js";
import "./tools/pen.js";
import "./tools/shape.js";
import "./tools/type.js";
import { TOOLBOX } from "./tools/list.js";

/* ---------- settings ---------- */

const KEY = "photostudio.prefs";
function mergePrefs(p) {
    if (!p || typeof p !== "object") { return; }
    Object.keys(p).forEach(function (k) {
        const d = PREFS[k], v = p[k];
        if (v === null || v === undefined) { return; }
        if (d === undefined || d === null || (typeof d === typeof v && Array.isArray(d) === Array.isArray(v))) { app.prefs[k] = k === "snapTo" ? Object.assign({}, d, v) : v; }
    });
    const col = function (c, d) { return Array.isArray(c) && c.length === 3 && c.every(isFinite) ? c.map(Number) : d; };
    ["fg", "bg", "guideColor", "gridColor", "checkerA", "checkerB", "canvasColor"].forEach(function (k) { app.prefs[k] = col(app.prefs[k], PREFS[k]); });
    app.fg = app.prefs.fg; app.bg = app.prefs.bg;
    app.prefs.recent = app.prefs.recent.filter(function (r) { return r && typeof r.path === "string" && typeof r.name === "string"; });
}
function local() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { return null; } }
async function loadPrefs() {
    let got = null;
    // without an answer the page runs on its own, outside of ArozOS
    try { got = await Promise.race([F.agi("prefs.js", { action: "get" }), new Promise(function (r, bad) { setTimeout(function () { bad(new Error("late")); }, 8000); })]); } catch (e) { got = null; }
    app.server = got !== null && typeof got === "object";
    mergePrefs(app.server && Object.keys(got).length ? got : local());
    setStore(function () {
        const s = JSON.stringify(app.prefs, function (k, v) { return k === "tip" && v && v.d ? undefined : v; });
        try { localStorage.setItem(KEY, s); } catch (e) { /* storage may be off */ }
        if (app.server) { F.agi("prefs.js", { action: "set", data: s }).catch(function () { toast(T("The settings could not be saved."), true); }); }
    });
}
async function loadWords() {
    if (typeof applocale === "undefined") { return; }
    await new Promise(function (ok) {
        const t = setTimeout(ok, 4000), done = function () { clearTimeout(t); ok(); };
        try { applocale.init("locale/photostudio.json", function () { applocale.translate(); setWords(function (s) { return applocale.getString(s, s); }); document.documentElement.lang = applocale.lang; done(); }, done); } catch (e) { done(); }
    });
}

/* ---------- start ---------- */

async function start() {
    await loadPrefs();
    await loadWords();
    initCommands();
    initBrushes();
    initPresets();
    toolbox(TOOLBOX);
    initMenus();
    initOptions();
    initToolbox();
    initTabs();
    initStage();
    initStatus();
    initDock();
    initKeys();
    F.initDrop();
    F.initClipboard();
    F.initStart();
    const L = tools();
    setTemps({ hand: L.hand, zoomin: L.zoom.plus, zoomout: L.zoom.less, move: L.move, pick: L.eyedropper });
    setTool(app.prefs.tool && L[app.prefs.tool] ? app.prefs.tool : "move");
    on("tool", function () { if (app.tool) { app.prefs.tool = app.tool.id; } });
    on("ask", function (w) { if (w === "units") { import("./dialogs/basic.js").then(function (m) { m.preferencesDialog("Units & Rulers"); }); } else if (w === "quickmask") { import("./dialogs/basic.js").then(function (m) { m.quickMaskDialog(); }); } });
    setColor("fg", app.fg);
    document.body.classList.add("ready");
    window.ao_module_close = F.leave;
    window.addEventListener("pagehide", flushPrefs);
    window.addEventListener("beforeunload", function (e) { flushPrefs(); if (!app.leaving && app.tabs.some(function (t) { return t.hist.dirty; })) { e.preventDefault(); e.returnValue = ""; } });
    learnFormats();
    loadLibrary();
    loadPresets();
    const input = typeof ao_module_loadInputFiles === "function" ? ao_module_loadInputFiles() : null;
    if (Array.isArray(input)) { for (const f of input) { if (f && f.filepath) { await F.openPath(f.filepath, f.filename || f.filepath.split("/").pop()); } } }
    await F.offerRecovery();
    emit("prefs");
}
start().catch(function (e) { console.error(e); document.body.classList.add("ready"); message("Photo Studio", String(e && e.message || e)); });
export { form };
