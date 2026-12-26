/*
    Vector Studio - the menu bar, the context menu, the keyboard and the
    clipboard events of the browser
*/

import { app, on, emit, sel, commit, T, keepPrefs, revert } from "./state.js";
import { el, clear, showMenu, closeMenus, menuOpen, modalOpen, closePop, form, dialog } from "./ui.js";
import { CMD, cmd, run, noDoc, PATHFINDER, ALIGN, SPREAD, GAPS, keepClip, removeSelWhole, pasteClip, pasteSvg, pasteText, same } from "./commands.js";
import { TOOLS, setTool } from "./tools/kit.js";
import { setKeys, setSpace, keys, tempTool, active, stage, toDoc, repaint, dragging } from "./stage.js";
import { transformSel, jobActive } from "./tools/xform.js";
import { picks, isoUp } from "./tools/select.js";
import { swapPaints, defaultPaints, setPaint, setWhich, setType } from "./paint.js";
import * as F from "./files.js";
import { fontNames } from "./env.js";
import { translate, movePt } from "../core/geom.js";
import { touch } from "../core/model.js";
import { EFFECTS } from "../core/fx.js";
import { extOf } from "../io/formats.js";

/* ---------- file and window commands ---------- */

// the browser keeps Ctrl+N and Ctrl+W for itself, so Alt does it here
cmd("new", "New...", "Alt+N", F.newDialog);
cmd("open", "Open...", "Ctrl+O", F.open);
cmd("openDevice", "Open From This Device...", "", F.openDevice);
cmd("close", "Close", "Alt+W", function () { F.closeTab(); }, { off: noDoc });
cmd("save", "Save", "Ctrl+S", F.save, { off: noDoc, typing: 1 });
cmd("saveAs", "Save As...", "Ctrl+Shift+S", F.saveAs, { off: noDoc });
cmd("saveCopy", "Save a Copy...", "Ctrl+Alt+S", F.saveCopy, { off: noDoc });
cmd("place", "Place...", "Ctrl+Shift+P", F.placeDialog);
cmd("placeDevice", "Place From This Device...", "", F.placeDevice);
cmd("export", "Export...", "Ctrl+Alt+Shift+S", function () { F.exportDialog(); }, { off: noDoc });
cmd("exportSel", "Export Selection...", "", function () { F.exportDialog("sel"); }, { off: function () { return !app.tab || !sel().length; } });
cmd("setup", "Document Setup...", "Ctrl+Alt+P", F.setupDialog, { off: noDoc });
cmd("print", "Print...", "Ctrl+P", F.print, { off: noDoc });
cmd("exit", "Exit", "", F.closeAll);
cmd("nextTab", "Next Document", "Alt+.", function () { const i = app.tabs.indexOf(app.tab); app.go(app.tabs[(i + 1) % app.tabs.length]); }, { off: function () { return app.tabs.length < 2; } });
cmd("prevTab", "Previous Document", "Alt+,", function () { const i = app.tabs.indexOf(app.tab); app.go(app.tabs[(i - 1 + app.tabs.length) % app.tabs.length]); }, { off: function () { return app.tabs.length < 2; } });
cmd("prefs", "Preferences...", "Ctrl+K", function () {
    const p = app.prefs;
    form(T("Preferences"), [
        { key: "nudge", label: T("Keyboard increment"), type: "len", value: p.nudge, min: 0.01, max: 1000 },
        { key: "corner", label: T("Corner radius"), type: "len", value: p.corner, min: 0, max: 1000 },
        { key: "scaleStrokes", label: T("Scale strokes and effects"), type: "check", value: p.scaleStrokes },
        { key: "previewBounds", label: T("Use preview bounds"), type: "check", value: p.previewBounds },
        { key: "textOpen", label: T("Text in AI and PDF files"), type: "select", value: p.textOpen, options: [["auto", T("Editable when the font is installed")], ["edit", T("Always editable")], ["outline", T("Always as outlines")]] },
        { key: "autosave", label: T("Save automatically"), type: "check", value: p.autosave },
        { key: "autosaveMinutes", label: T("Minutes between saves"), value: p.autosaveMinutes, min: 0.5, max: 60 }
    ], function (v) { Object.keys(v).forEach(function (k) { p[k] = v[k]; }); keepPrefs(); emit("prefs", { key: "all" }); });
});
cmd("keys", "Keyboard Shortcuts...", "", function () {
    const row = function (a, b) { return el("tr", el("td", a), el("td", b)); }, box = el("div.keylist"), table = function (title, l) { if (l.length) { box.appendChild(el("h4", title)); box.appendChild(el("table", l)); } };
    table(T("Tools"), Object.keys(TOOLS).filter(function (k) { return TOOLS[k].key; }).map(function (k) { return row(T(TOOLS[k].name), TOOLS[k].key); }));
    table(T("Colors"), [[T("Fill or stroke in front"), "X"], [T("Swap Fill and Stroke"), "Shift+X"], [T("Default Fill and Stroke"), "D"], [T("Color"), ","], [T("Gradient"), "."], [T("None"), "/"]].map(function (r) { return row(r[0], r[1]); }));
    table(T("While drawing"), [[T("Move the view"), T("Space")], [T("Selection tool for a moment"), "Ctrl"], [T("From the center"), "Alt"], [T("Equal sides, steps of 45 degrees"), "Shift"], [T("Hide the panels"), "Tab"], [T("Full screen view"), "F"]].map(function (r) { return row(r[0], r[1]); }));
    table(T("Commands"), Object.keys(CMD).filter(function (k) { return CMD[k].key; }).map(function (k) { return row((CMD[k].of ? T(CMD[k].of) + ": " : "") + T(CMD[k].label).replace(/\.\.\.$/, ""), CMD[k].key); }));
    dialog({ title: T("Keyboard Shortcuts"), body: box, wide: true, buttons: [{ label: T("Close"), main: true, cancel: true }] });
});
cmd("about", "About Vector Studio", "", function () {
    dialog({ title: "Vector Studio", body: [el("p", T("Vector drawings for ArozOS. Opens and saves SVG, AI and PDF files.")), el("p.note", T("Uses PDF.js, pdf-lib and fontkit; their licenses are in the lib folder."))], buttons: [{ label: T("Close"), main: true, cancel: true }] });
});

/* ---------- menus ---------- */

const SEP = { sep: 1 };
function item(id, label) { const c = CMD[id]; return { label: T(label || c.label), key: keyText(c.key), run: function () { run(id); }, off: c.off, on: c.on }; }
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
export function keyText(k) { return MAC ? k.replace(/Ctrl\+/g, "\u2318").replace(/Alt\+/g, "\u2325").replace(/Shift\+/g, "\u21E7") : k; }
function list() { return Array.from(arguments).map(function (a) { return a === "-" ? SEP : typeof a === "string" ? item(a) : a; }); }
function sub(label, items, off) { return { label: T(label), items: items, off: off }; }

function fontItems() {
    const f = fontNames(), one = function (n) { return { label: n, run: function () { setType({ font: n }); } }; }, out = [];
    const bunch = function (title, l) { if (l.length) { out.push({ label: title, head: true }); } if (l.length <= 24) { l.forEach(function (n) { out.push(one(n)); }); return; } for (let i = 0; i < l.length; i += 20) { const p = l.slice(i, i + 20); out.push({ label: p[0] + " - " + p[p.length - 1], items: p.map(one) }); } };
    bunch(T("ArozOS fonts"), f.library);
    bunch(T("Fonts on this device"), f.device);
    return out;
}
const effects = function (kind) { return Object.keys(EFFECTS).filter(function (k) { return EFFECTS[k].kind === kind; }).map(function (k) { return item("fx_" + k); }); };

const MENUS = [
    ["File", function () {
        const r = app.prefs.recent;
        return list("new", "open", "openDevice", sub("Open Recent", r.map(function (f) { return { label: f.name, run: function () { F.openPath(f.path, f.name); } }; }).concat(r.length ? [SEP, { label: T("Clear the List"), run: function () { app.prefs.recent = []; keepPrefs(); } }] : []), !r.length),
            "-", "close", "save", "saveAs", "saveCopy", "-", "place", "placeDevice", "-", "export", "exportSel", "-", "setup", "print", "-", "exit");
    }],
    ["Edit", function () { return list("undo", "redo", "-", "cut", "copy", "paste", "pasteFront", "pasteBack", "pastePlace", "pasteAll", "clear", "-", sub("Edit Colors", list("adjust", "gray", "invert")), "-", "prefs", "keys"); }],
    ["Object", function () {
        return list(sub("Transform", list("again", "-", "move", "rotate", "reflect", "scale", "shear", "-", "each")), sub("Arrange", list("order_front", "order_forward", "order_backward", "order_back", "-", "toLayer")),
            sub("Align", ALIGN.map(function (a) { return item("al_" + a[0]); }).concat([SEP], SPREAD.concat(GAPS).map(function (a) { return item("al_" + a[0]); }))), "-", "group", "ungroup", "lock", "unlock", "hide", "show", "-", "expand", "expandLook", "-",
            sub("Path", list("join", "average", "-", "outlineStroke", "offset", "-", "simplify", "addPoints", "delPoints", "reverse", "divideBelow", "splitGrid", "-", "cleanUp")),
            sub("Pathfinder", PATHFINDER.map(function (p) { return item("pf_" + p[0]); })), "-",
            sub("Blend", list("blend", "blendOpts")), sub("Image Trace", list("trace")), "-",
            sub("Clipping Mask", list("clip", "unclip", "clipEdit")), sub("Compound Path", list("compound", "uncompound", "-", "rule_nonzero", "rule_evenodd")),
            sub("Artboards", list("newBoard", "delBoard", "-", "fitBoardArt", "fitBoardSel", "arrangeBoards")));
    }],
    ["Type", function () { return list(sub("Font", fontItems()), sub("Size", [6, 8, 9, 10, 11, 12, 14, 18, 21, 24, 30, 36, 48, 60, 72, 96, 144].map(function (n) { return { label: n + " pt", run: function () { setType({ size: n }); } }; }).concat([SEP, item("bigger"), item("smaller")])), "-", "toArea", "toPoint", "fitBox", "-", "outlines", "-", sub("Change Case", list("upper", "lower", "title", "sentence"))); }],
    ["Select", function () { return list("all", "allBoard", "noSel", "reselect", "inverse", "-", "selAbove", "selBelow", "-", sub("Same", ["look", "blend", "both", "fill", "opacity", "stroke", "sw", "type"].map(function (k) { return item("same_" + k); })), sub("Object", list("selLayer", "-", "selClip", "selStray", "selText"))); }],
    ["Effect", function () { return list("fxAgain", "-", sub("Shape", effects("shape")), sub("Look", effects("look")), "-", "fxClear"); }],
    ["View", function () { return list("outline", "-", "zoomIn", "zoomOut", "fitBoard", "fitAll", "fitSel", "zoom1", "-", "edges", "boards", "bbox", "check", "-", "rulers", sub("Guides", list("guides", "lockGuides", "makeGuides", "clearGuides")), "smart", "-", "grid", "snapGrid", "snapPoint", "-", item("screen")); }],
    ["Window", function () { return app.panelItems().concat([SEP], list("panels", "resetPanels"), app.tabs.length ? [SEP] : [], app.tabs.map(function (t) { return { label: t.file.name, on: t === app.tab, run: function () { app.go(t); } }; })); }],
    ["Help", function () { return list("keys", "-", "about"); }]
];

export function initMenus(bar) {
    const fill = function () {
        clear(bar);
        MENUS.forEach(function (m) {
            const b = el("div.menu-root", { role: "button", tabindex: "-1" }, T(m[0]));
            const openIt = function () { showMenu(m[1](), 0, 0, b); b.classList.add("open"); };
            b.addEventListener("pointerdown", function (e) { e.preventDefault(); if (b.classList.contains("open")) { closeMenus(); } else { openIt(); } });
            b.addEventListener("mouseenter", function () { if (menuOpen() && bar.querySelector(".open") && !b.classList.contains("open")) { openIt(); } });
            bar.appendChild(b);
        });
    };
    fill();
    on("words", fill);
}

/* ---------- context menu ---------- */

on("context", function (o) {
    if (app.typing) { return; }
    const s = sel(), items = [];
    items.push("undo", "redo", "-");
    if (s.length) {
        if (picks().length) { items.push("join", "average", "delPoints", "-"); }
        if (s.some(function (n) { return n.type === "group" && !n.clip; })) { items.push("isolate", "ungroup"); }
        if (s.some(function (n) { return n.clip; })) { items.push("clipEdit", item("unclip", "Release Clipping Mask")); }
        if (s.length > 1) { items.push("group", item("clip", "Make Clipping Mask"), item("compound", "Make Compound Path")); }
        if (s.some(function (n) { return n.type === "path" && n.subs.length > 1; })) { items.push(item("uncompound", "Release Compound Path")); }
        if (s.some(function (n) { return n.type === "text"; })) { items.push("outlines"); }
        if (s.some(function (n) { return n.type === "image"; })) { items.push("trace"); }
        items.push("-", sub("Transform", list("again", "-", "move", "rotate", "reflect", "scale", "shear", "-", "each")), sub("Arrange", list("order_front", "order_forward", "order_backward", "order_back", "-", "toLayer")), sub("Select", list("selAbove", "selBelow", "selLayer")), "-", "cut", "copy", "paste", "dup", "clear", "-", "lock", "hide", "exportSel");
    } else { items.push("paste", "pastePlace", "-", "all", "-", "zoomIn", "zoomOut", "fitBoard", "fitAll", "-", "rulers", "guides", "grid", "outline"); }
    if (app.tab.iso) { items.push("-", "isoEnd"); }
    showMenu(list.apply(null, items), o.e.clientX, o.e.clientY);
});

/* ---------- keyboard ---------- */

const CODES = { BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Equal: "=", Minus: "-", NumpadAdd: "=", NumpadSubtract: "-", Backslash: "\\", Backspace: "Delete" };
function nameOf(e) {
    let k = CODES[e.code] || (/^(Digit|Numpad)\d$/.test(e.code) ? e.code.slice(-1) : /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : e.key);
    if (k === " ") { k = "Space"; }
    return (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + k;
}
let table = null;
function byKey() {
    if (!table) { table = {}; Object.keys(CMD).forEach(function (id) { if (CMD[id].key) { table[CMD[id].key] = id; } }); table["Ctrl+Y"] = "outline"; }
    return table;
}
// these reach the page as clipboard events
const CLIP = { "Ctrl+C": 1, "Ctrl+X": 1, "Ctrl+V": 1 };

app.hotkey = function (e) {
    const k = nameOf(e), id = byKey()[k];
    if (CLIP[k]) { return false; }
    if (id && !(app.typing && !CMD[id].typing)) { e.preventDefault(); run(id); return true; }
    return false;
};

function nudge(dx, dy, copy) {
    const p = picks();
    if (p.length && app.tool && /^(direct|lasso|pen)/.test(app.tool.id)) { const s = new Set(); p.forEach(function (q) { movePt(q.p, dx, dy); s.add(q.n); }); s.forEach(touch); commit(T("Move")); return; }
    if (sel().length) { transformSel(translate(dx, dy), T("Move"), copy); }
}
function inField(t) { return t && (t.tagName === "INPUT" && !/^(checkbox|range|button|radio)$/.test(t.type) || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable); }

function keyDown(e) {
    if (e.isComposing) { return; }
    if (app.typing && e.target.classList && e.target.classList.contains("type-input")) { return; }
    if (modalOpen()) { return; }
    if (e.key === "Escape" && menuOpen()) { closeMenus(); return; }
    if (inField(e.target)) { if ((e.ctrlKey || e.metaKey) && /^[sSoOpP]$/.test(e.key)) { e.target.blur(); app.hotkey(e); } if (e.key === "Escape") { e.target.blur(); closePop(); } return; }
    setKeys(e);
    if (e.key === " ") { e.preventDefault(); if (!keys.space) { setSpace(true); } return; }
    if ((e.key === "Control" || e.key === "Meta") && app.tab && !dragging() && !jobActive()) { if (!/^(select|direct|group)$/.test(app.tool.id)) { tempTool(TOOLS[app.lastSelect || "select"]); } return; }
    if (e.key === "Alt") { e.preventDefault(); return; }
    if (app.tab && active() && active().press && active().press(e)) { e.preventDefault(); repaint(); return; }
    if (app.hotkey(e)) { return; }
    if (e.ctrlKey || e.metaKey) { return; }
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (arrow && app.tab) { e.preventDefault(); const d = app.prefs.nudge * (e.shiftKey ? 10 : 1); nudge(arrow[0] * d, arrow[1] * d, e.altKey); return; }
    if (e.key === "Escape") { closePop(); if (app.tab) { if (app.tool.cancel && app.tool.cancel()) { revert(); repaint(); return; } if (app.tab.iso) { isoUp(); } } return; }
    if (e.altKey) { return; }
    if (e.key === "Tab") { e.preventDefault(); run("panels"); return; }
    if (e.key === "x") { setWhich(app.which === "fill" ? "stroke" : "fill"); return; }
    if (e.key === "X") { swapPaints(); return; }
    if (e.key === "d") { defaultPaints(); return; }
    if (e.key === "/") { e.preventDefault(); setPaint(app.which, null); return; }
    if (e.key === ",") { setPaint(app.which, app.lastPaint.solid); return; }
    if (e.key === ".") { app.gradient(); return; }
    if (e.key === "f" || e.key === "F") { run("screen"); return; }
    if (!app.tab) { return; }
    const want = (e.shiftKey && /^[a-z]$/i.test(e.key) ? "Shift+" : "") + e.key.toUpperCase(), id = Object.keys(TOOLS).find(function (t) { return TOOLS[t].key === want; });
    if (id) { e.preventDefault(); setTool(id); }
}
on("tool", function () { if (/^(select|direct|group)$/.test(app.tool.id)) { app.lastSelect = app.tool.id; } });
function keyUp(e) {
    setKeys(e);
    if (e.key === " " && keys.space) { setSpace(false); }
    if (e.key === "Control" || e.key === "Meta") { tempTool(null); }
}

/* ---------- clipboard ---------- */

function mine(e) { return app.tab && !modalOpen() && !inField(e.target) && !(app.typing && document.activeElement && document.activeElement.classList.contains("type-input")); }

export function initKeys() {
    document.addEventListener("keydown", keyDown);
    document.addEventListener("keyup", keyUp);
    window.addEventListener("blur", function () { keys.ctrl = keys.alt = keys.shift = false; if (keys.space) { setSpace(false); } tempTool(null); });
    document.addEventListener("copy", function (e) { if (mine(e) && sel().length) { e.preventDefault(); e.clipboardData.setData("text/plain", keepClip()); } });
    document.addEventListener("cut", function (e) { if (mine(e) && sel().length) { e.preventDefault(); e.clipboardData.setData("text/plain", keepClip()); removeSelWhole(T("Cut")); } });
    document.addEventListener("paste", async function (e) {
        if (!mine(e)) { return; }
        e.preventDefault();
        const text = e.clipboardData.getData("text/plain") || "", files = Array.from(e.clipboardData.files || []);
        if (app.clip && text && same(text) === same(app.clip.text)) { pasteClip("middle"); return; }
        if (/<([\w-]+:)?svg[\s>]/.test(text)) { pasteSvg(text, "middle"); return; }
        for (const f of files) { if (/^image\//.test(f.type) || F.kindFor(f.name)) { await F.place(new Uint8Array(await f.arrayBuffer()), f.name || "image" + extOf(f.name || ".png"), toDoc(stage.w / 2, stage.h / 2)); } }
        if (files.length) { return; }
        if (text.trim()) { pasteText(text); } else if (app.clip) { pasteClip("middle"); }
    });
}

