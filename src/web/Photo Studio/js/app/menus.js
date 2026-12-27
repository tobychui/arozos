/*
    Photo Studio - every command of the menus, with its keys. A browser
    keeps Ctrl+N, Ctrl+T, Ctrl+W and Ctrl+Tab for itself outside of full
    screen, so those have a second key with Alt.
*/

import { app, T, now, commit, swap, pref, emit, toState, setColor, keepPrefs, setTab } from "./state.js";
import { ask, busy, breathe } from "./ui.js";
import { cmd, item, run, fail, onKey } from "./commands.js";
import { menuBar } from "./bars.js";
import { stage, zoomStep, fit, actual, printSize, redraw, setView, setCursor } from "./stage.js";
import { panels, panelOf, showPanel } from "./dock.js";
import { put, find, lead, chosen, patch, walk, flat as allLayers } from "../core/model.js";
import { ADJUST } from "../core/adjust.js";
import { FILTERS } from "../core/filters.js";
import { MODE_IDS } from "../core/blend.js";
import * as O from "./ops.js";
import * as D from "./docops.js";
import * as F from "./files.js";

const lazy = function (file, fn, a) { return function (arg) { return import("./dialogs/" + file + ".js").then(function (m) { return m[fn](arg === undefined ? a : arg); }); }; };
const st = now;
const no = function (fn) { return { off: function () { const s = now(); return !s || !!fn(s); } }; };
const noLayer = no(function (s) { return !lead(s); }), noSel = no(function (s) { return !s.sel; }), one = function (s) { return s.active.length === 1 ? lead(s) : null; };
app.fail = fail;
// something that keeps the page busy for a moment
app.slow = async function (text, fn) { const s = now(); if (s && s.w * s.h > 3e6) { busy(T(text) + "..."); await breathe(); } try { return await fn(); } catch (e) { fail(e); } finally { busy(); } };
const slow = function (text, fn) { return function () { return app.slow(text, fn); }; };

/* ---------- commands ---------- */

export function initCommands() {
    // File
    cmd("new", "New...", ["Ctrl+N", "Alt+N"], F.newDialog, { off: false });
    cmd("open", "Open...", "Ctrl+O", F.open, { off: false });
    cmd("openDevice", "Open from Device...", null, F.openDevice, { off: false });
    cmd("openSmart", "Open As Smart Object...", null, F.openSmart, { off: false });
    cmd("close", "Close", ["Ctrl+W", "Alt+W"], function () { F.closeTab(); });
    cmd("closeAll", "Close All", ["Ctrl+Alt+W"], function () { F.closeAll(); });
    cmd("save", "Save", "Ctrl+S", F.save);
    cmd("saveAs", "Save As...", "Ctrl+Shift+S", function () { return F.saveAs(false); });
    cmd("saveCopy", "Save a Copy...", "Ctrl+Alt+S", function () { return F.saveAs(true); });
    cmd("saveWeb", "Save for Web...", "Ctrl+Shift+Alt+S", lazy("web", "saveForWeb"));
    cmd("revert", "Revert", "F12", F.revert, { off: function () { return !app.tab || !app.tab.hist.dirty; } });
    cmd("place", "Place...", null, F.placeDialog);
    cmd("exportLayers", "Layers to Files...", null, lazy("web", "exportLayers"));
    cmd("exportGuide", "Paths to SVG...", null, lazy("web", "exportPaths"), no(function (s) { return !s.paths.length && !allLayers(s).some(function (l) { return l.kind === "shape" || l.vmask; }); }));
    cmd("loadFiles", "Load Files into Stack...", null, lazy("web", "loadStack"), { off: false });
    cmd("fileInfo", "File Info...", "Ctrl+Shift+Alt+I", lazy("web", "fileInfo"));
    cmd("print", "Print...", "Ctrl+P", lazy("web", "print"));
    cmd("exit", "Exit", "Ctrl+Q", F.leave, { off: false });

    // Edit
    const h = function () { return app.tab && app.tab.hist; };
    cmd("undo", "Undo", "Ctrl+Z", function () { const t = app.tab, i = t.last; if (i !== null && i !== undefined && i > t.hist.at && i < t.hist.items.length) { const a = t.hist.at; toState(i); t.last = a; t.last = null; } else if (t.hist.at > 0) { const a = t.hist.at; toState(a - 1); t.last = a; } }, { off: function () { const t = app.tab; return !t || !(t.hist.at > 0 || (t.last > t.hist.at && t.last < t.hist.items.length)); } });
    cmd("forward", "Step Forward", "Ctrl+Shift+Z", function () { toState(h().at + 1); }, { off: function () { return !h() || h().at >= h().items.length - 1; }, repeat: true });
    cmd("backward", "Step Backward", "Ctrl+Alt+Z", function () { toState(h().at - 1); }, { off: function () { return !h() || h().at < 1; }, repeat: true });
    cmd("fade", "Fade...", "Ctrl+Shift+F", lazy("filter", "fadeDialog"), { off: function () { const f = app.tab && app.tab.fade; const h = app.tab && app.tab.hist; return !f || !h.at || h.items[h.at - 1].st !== f.st; } });
    cmd("cut", "Cut", "Ctrl+X", function () { F.doCopy(false, true); });
    cmd("copy", "Copy", "Ctrl+C", function () { F.doCopy(false, false); });
    cmd("copyMerged", "Copy Merged", "Ctrl+Shift+C", function () { F.doCopy(true, false); });
    cmd("paste", "Paste", "Ctrl+V", function () { return F.doPaste(); });
    cmd("pastePlace", "Paste in Place", "Ctrl+Shift+V", function () { return F.doPaste("place"); });
    cmd("pasteInto", "Paste Into", "Ctrl+Shift+Alt+V", function () { return F.doPaste("into"); }, noSel);
    cmd("pasteOutside", "Paste Outside", null, function () { return F.doPaste("outside"); }, noSel);
    cmd("clear", "Clear", "Delete", O.clearPixels);
    cmd("fill", "Fill...", ["Shift+F5", "Shift+Delete"], lazy("basic", "fillDialog"));
    cmd("fillFg", "Fill with Foreground Color", "Alt+Delete", function () { return O.fillArea({ what: "fg" }); });
    cmd("fillBg", "Fill with Background Color", "Ctrl+Delete", function () { return O.fillArea({ what: "bg" }); });
    cmd("fillFgKeep", "Fill Pixels with Foreground Color", "Alt+Shift+Delete", function () { return O.fillArea({ what: "fg", keep: true }); });
    cmd("fillBgKeep", "Fill Pixels with Background Color", "Ctrl+Shift+Delete", function () { return O.fillArea({ what: "bg", keep: true }); });
    cmd("fillHistory", "Fill from History", "Ctrl+Alt+Delete", function () { return O.fillArea({ what: "history" }); });
    cmd("stroke", "Stroke...", null, lazy("basic", "strokeDialog"));
    const free = function (mode) { return function (a) { return app.transform(Object.assign({ mode: mode }, a && a.place ? a : null)); }; }, noMove = no(function (s) { return !s.path && !lead(s) && !s.sel; });
    cmd("freeTransform", "Free Transform", "Ctrl+T", free("free"), noMove);
    cmd("freeTransform2", "Free Transform", "Alt+T", free("free"), noMove);
    cmd("transformAgain", "Again", "Ctrl+Shift+T", function () { app.transformAgain(); }, { off: function () { return !app.tab || !app.lastTransform; } });
    [["scale", "Scale"], ["rotate", "Rotate"], ["skew", "Skew"], ["distort", "Distort"], ["persp", "Perspective"], ["warp", "Warp"]].forEach(function (q) { cmd("t-" + q[0], q[1], null, free(q[0]), noMove); });
    [["r180", "Rotate 180\u00B0", [-1, 0, 0, -1]], ["r90", "Rotate 90\u00B0 CW", [0, -1, 1, 0]], ["r-90", "Rotate 90\u00B0 CCW", [0, 1, -1, 0]], ["fh", "Flip Horizontal", [-1, 0, 0, 1]], ["fv", "Flip Vertical", [1, 0, 0, -1]]].forEach(function (q) { cmd("t-" + q[0], q[1], null, function () { app.transformBy(q[2], q[1]); }, Object.assign({ always: true }, noMove)); });
    cmd("cas", "Content-Aware Scale", "Ctrl+Shift+Alt+C", function () { return app.transform({ mode: "seam" }); }, noLayer);
    cmd("puppet", "Puppet Warp", null, function () { return app.transform({ mode: "puppet" }); }, noLayer);
    cmd("defineBrush", "Define Brush Preset...", null, lazy("presets", "defineBrush"));
    cmd("definePattern", "Define Pattern...", null, lazy("presets", "definePattern"));
    cmd("defineShape", "Define Custom Shape...", null, lazy("presets", "defineShape"), no(function (s) { const l = lead(s); return !(s.path || (l && (l.shape || l.vmask))); }));
    cmd("loadBrushes", "Load Brushes...", null, lazy("presets", "loadBrushes"), { off: false });
    cmd("presetManager", "Preset Manager...", null, lazy("presets", "manager"), { off: false });
    cmd("purge", "Purge Histories", null, function () { ask("Photo Studio", T("Purging the history cannot be undone. Continue?"), T("OK"), function () { const t = app.tab, i = t.hist.items[t.hist.at]; t.hist.items = [i]; t.hist.at = 0; t.last = null; emit("doc", {}); }); });
    cmd("toRGB", "Convert to sRGB", null, function () { app.convertProfile(); }, no(function (s) { return !s.icc; }));
    cmd("shortcuts", "Keyboard Shortcuts...", "Ctrl+Shift+Alt+K", lazy("shortcuts", "shortcutsDialog"), { off: false });
    cmd("prefs", "Preferences...", "Ctrl+K", lazy("basic", "preferencesDialog", "General"), { off: false });

    // Image
    cmd("modeGray", "Grayscale", null, function () { if (st().mode === "gray") { return; } ask("Photo Studio", T("Discard color information?"), T("Discard"), slow("Grayscale", function () { D.toGray(true); })); }, { on: function () { return st() && st().mode === "gray"; } });
    cmd("modeRGB", "RGB Color", null, function () { if (st().mode === "gray") { D.toGray(false); } }, { on: function () { return st() && st().mode !== "gray"; } });
    cmd("depth8", "8 Bits/Channel", null, slow("8 Bits/Channel", function () { D.setDepth(255); }), { on: function () { return st() && st().max === 255; } });
    cmd("depth16", "16 Bits/Channel", null, slow("16 Bits/Channel", function () { D.setDepth(65535); }), { on: function () { return st() && st().max > 255; } });
    const KEYS = { levels: "Ctrl+L", curves: "Ctrl+M", hue: "Ctrl+U", balance: "Ctrl+B", bw: "Ctrl+Shift+Alt+B", invert: "Ctrl+I" };
    Object.keys(ADJUST).forEach(function (k) {
        const n = ADJUST[k].name, direct = k === "invert";
        cmd("adj:" + k, n + (direct ? "" : "..."), KEYS[k] || null, direct ? function () { return import("./dialogs/adjust.js").then(function (m) { return m.bake("invert", {}, "Invert"); }); } : lazy("adjust", "adjustDialog", { t: k }));
        cmd("adj+" + k, n + "...", null, function () { O.newAdjust(k); showPanel("properties"); });
        if (KEYS[k] && !direct && k !== "bw") { cmd("adj*" + k, n + " (last settings)", KEYS[k].replace("Ctrl+", "Ctrl+Alt+"), lazy("adjust", "adjustDialog", { t: k, last: true })); }
    });
    const auto = function (kind, label) { return function () { return import("./dialogs/adjust.js").then(function (m) { return m.auto(kind, label); }); }; };
    cmd("autoTone", "Auto Tone", "Ctrl+Shift+L", auto("tone", "Auto Tone"));
    cmd("autoContrast", "Auto Contrast", "Ctrl+Shift+Alt+L", auto("contrast", "Auto Contrast"));
    cmd("autoColor", "Auto Color", "Ctrl+Shift+B", auto("color", "Auto Color"));
    cmd("desaturate", "Desaturate", "Ctrl+Shift+U", function () { return import("./dialogs/adjust.js").then(function (m) { return m.bake("hue", Object.assign(ADJUST.hue.def(), { m: [0, -100, 0] }), "Desaturate"); }); });
    cmd("equalize", "Equalize", null, function () { return import("./dialogs/adjust.js").then(function (m) { return m.equal(); }); });
    cmd("shadows", "Shadows/Highlights...", null, lazy("filter", "shadowsDialog"));
    cmd("hdr", "HDR Toning...", null, lazy("filter", "hdrDialog"));
    cmd("matchColor", "Match Color...", null, lazy("filter", "matchDialog"));
    cmd("replaceColor", "Replace Color...", null, lazy("filter", "replaceDialog"));
    cmd("variations", "Color Balance...", null, function () { run("adj:balance"); });
    cmd("imageSize", "Image Size...", "Ctrl+Alt+I", lazy("basic", "imageSizeDialog"));
    cmd("canvasSize", "Canvas Size...", "Ctrl+Alt+C", lazy("basic", "canvasSizeDialog"));
    [["rot180", "180\u00B0", 180], ["rot90", "90\u00B0 CW", 90], ["rot-90", "90\u00B0 CCW", -90]].forEach(function (q) { cmd(q[0], q[1], null, slow("Rotate Canvas", function () { D.rotateCanvas(q[2]); })); });
    cmd("rotAny", "Arbitrary...", null, lazy("basic", "rotateDialog"));
    cmd("flipH", "Flip Canvas Horizontal", null, slow("Flip Canvas", function () { D.flipCanvas(false); }));
    cmd("flipV", "Flip Canvas Vertical", null, slow("Flip Canvas", function () { D.flipCanvas(true); }));
    cmd("crop", "Crop", null, slow("Crop", D.cropToSelection), noSel);
    cmd("trim", "Trim...", null, lazy("basic", "trimDialog"));
    cmd("reveal", "Reveal All", null, slow("Reveal All", D.revealAll));
    cmd("duplicateDoc", "Duplicate...", null, F.duplicateDoc);
    cmd("applyImage", "Apply Image...", null, lazy("filter", "applyImageDialog"));
    cmd("calculations", "Calculations...", null, lazy("filter", "calculationsDialog"));

    // Layer
    cmd("newLayer", "Layer...", ["Ctrl+Shift+N", "Ctrl+Alt+N"], lazy("basic", "newLayerDialog"));
    cmd("newLayerNow", "New Layer", "Ctrl+Shift+Alt+N", function () { O.newLayer(); });
    cmd("bgLayer", "Layer From Background...", null, function (a) { if (st().layers[0].bg) { return lazy("basic", "newLayerDialog", "bg")(a); } O.backgroundLayer(); }, no(function (s) { return !s.layers[0].bg && !(one(s) && !/group|adjust/.test(one(s).kind)); }));
    cmd("newGroup", "Group...", null, lazy("basic", "newLayerDialog", "group"));
    cmd("groupFrom", "Group from Layers...", null, lazy("basic", "newLayerDialog", "fromsel"), noLayer);
    cmd("viaCopy", "Layer Via Copy", "Ctrl+J", slow("Layer Via Copy", function () { O.viaCopy(false); }), noLayer);
    cmd("viaCut", "Layer Via Cut", "Ctrl+Shift+J", slow("Layer Via Cut", function () { O.viaCopy(true); }), noSel);
    cmd("dupLayer", "Duplicate Layer...", null, lazy("basic", "duplicateDialog"), noLayer);
    cmd("delLayer", "Delete Layer", null, function () { O.deleteLayers(); }, noLayer);
    cmd("delHidden", "Hidden Layers", null, function () { const l = []; walk(st().layers, function (q) { if (!q.on) { l.push(q.id); return false; } return true; }); if (l.length) { O.deleteLayers(l); } }, no(function (s) { return !allLayers(s).some(function (l) { return !l.on; }); }));
    cmd("layerProps", "Layer Properties...", null, lazy("basic", "groupPropsDialog"), noLayer);
    [["drop", "Drop Shadow"], ["ishadow", "Inner Shadow"], ["oglow", "Outer Glow"], ["iglow", "Inner Glow"], ["bevel", "Bevel & Emboss"], ["satin", "Satin"], ["cover", "Color Overlay"], ["gover", "Gradient Overlay"], ["pover", "Pattern Overlay"], ["stroke", "Stroke"], ["", "Blending Options"]].forEach(function (q) { cmd("fx:" + q[0], q[1] + "...", null, lazy("style", "styleDialog", q[0]), no(function (s) { const l = lead(s); return !l || l.bg; })); });
    cmd("fxCopy", "Copy Layer Style", null, function () { const l = lead(st()); app.fxClip = { fx: l.fx || null, op: l.op, fo: l.fo, mode: l.mode, bif: l.bif }; }, noLayer);
    cmd("fxPaste", "Paste Layer Style", null, function () { const c = app.fxClip, s = st(); commit("Paste Layer Style", s.active.reduce(function (q, id) { return find(s, id).bg ? q : patch(q, id, function (l) { return { fx: c.fx, op: c.op, fo: c.fo, mode: l.kind !== "group" && c.mode === "pass" ? "norm" : c.mode, bif: c.bif }; }); }, s)); }, no(function (s) { return !app.fxClip || !lead(s); }));
    cmd("fxClear", "Clear Layer Style", null, function () { const s = st(); commit("Clear Layer Style", s.active.reduce(function (q, id) { return patch(q, id, { fx: null }); }, s)); }, no(function (s) { return !lead(s) || !lead(s).fx; }));
    cmd("fxLight", "Global Light...", null, lazy("style", "lightDialog"));
    cmd("fxLayers", "Create Layers", null, function () { return import("./dialogs/style.js").then(function (m) { m.layersFromStyle(); }); }, no(function (s) { return !lead(s) || !lead(s).fx; }));
    cmd("fxHide", "Hide All Effects", null, function () { const s = st(), any = allLayers(s).some(function (l) { return l.fx && l.fx.on; }); commit(any ? "Hide All Effects" : "Show All Effects", put(s, { layers: (function go(l) { return l.map(function (q) { const o = q.fx ? { fx: Object.assign({}, q.fx, { on: !any }) } : {}; if (q.kids) { o.kids = go(q.kids); } return Object.keys(o).length ? Object.assign({}, q, o) : q; }); })(s.layers) })); }, no(function (s) { return !allLayers(s).some(function (l) { return l.fx; }); }));
    cmd("fxScale", "Scale Effects...", null, lazy("style", "scaleDialog"), no(function (s) { return !lead(s) || !lead(s).fx; }));
    [["color", "Solid Color..."], ["gradient", "Gradient..."], ["pattern", "Pattern..."]].forEach(function (q) { cmd("fill+" + q[0], q[1], null, lazy("fills", "newFillLayer", q[0])); });
    cmd("layerContent", "Layer Content Options...", null, function () { const l = lead(st()); if (l.kind === "adjust") { showPanel("properties"); } else { return import("./dialogs/fills.js").then(function (m) { m.editContent(l); }); } }, no(function (s) { const l = lead(s); return !l || !/fill|adjust|shape/.test(l.kind); }));
    [["maskAll", "Reveal All", "all"], ["maskNone", "Hide All", "none"], ["maskSel", "Reveal Selection", "sel"], ["maskNot", "Hide Selection", "notsel"], ["maskAlpha", "From Transparency", "alpha"]].forEach(function (q) { cmd(q[0], q[1], null, function () { O.addMask(q[2]); }, no(function (s) { const l = lead(s); return !l || l.mask || (/sel/.test(q[2]) && !s.sel); })); });
    const noMask = no(function (s) { const l = lead(s); return !l || !l.mask; }), noV = no(function (s) { const l = lead(s); return !l || !l.vmask; });
    cmd("maskDel", "Delete", null, function () { O.removeMask(false); }, noMask);
    cmd("maskApply", "Apply", null, function () { O.removeMask(true); }, noMask);
    cmd("maskOn", "Disable", null, function () { const m = lead(st()).mask; O.setMask({ on: !m.on }, m.on ? "Disable Layer Mask" : "Enable Layer Mask"); }, noMask);
    cmd("maskLink", "Unlink", null, function () { const m = lead(st()).mask; O.setMask({ link: !m.link }, m.link ? "Unlink Mask" : "Link Mask"); }, noMask);
    [["vmAll", "Reveal All", "all"], ["vmNone", "Hide All", "none"], ["vmPath", "Current Path", "path"]].forEach(function (q) { cmd(q[0], q[1], null, function () { O.addVmask(q[2]); }, no(function (s) { const l = lead(s); return !l || l.bg || l.vmask || l.kind === "shape" || (q[2] === "path" && !s.path); })); });
    cmd("vmDel", "Delete", null, function () { O.removeVmask(false); }, noV);
    cmd("vmOn", "Disable", null, function () { const v = lead(st()).vmask; O.setVmask({ on: !v.on }, v.on ? "Disable Vector Mask" : "Enable Vector Mask"); }, noV);
    cmd("vmLink", "Unlink", null, function () { const v = lead(st()).vmask; O.setVmask({ link: v.link === false }, v.link === false ? "Link Mask" : "Unlink Mask"); }, noV);
    cmd("clip", "Create Clipping Mask", "Ctrl+Alt+G", O.clipLayers, noLayer);
    cmd("toSmart", "Convert to Smart Object", null, slow("Convert to Smart Object", O.toSmart), noLayer);
    const noSmart = no(function (s) { const l = one(s); return !l || l.kind !== "smart"; });
    cmd("smartCopy", "New Smart Object via Copy", null, function () { return import("./dialogs/fills.js").then(function (m) { m.smartViaCopy(); }); }, noSmart);
    cmd("smartEdit", "Edit Contents", null, function () { return F.editSmart(one(st())); }, noSmart);
    cmd("smartExport", "Export Contents...", null, function () { return F.exportContents(one(st())); }, noSmart);
    cmd("smartReplace", "Replace Contents...", null, function () { return F.replaceContents(one(st())); }, noSmart);
    const R = function (id, label, kind) { cmd(id, label, null, slow("Rasterize", function () { O.rasterize(); }), no(function (s) { const l = chosen(s); return !l.length || !l.some(function (q) { return kind ? q.kind === kind : /text|shape|fill|smart/.test(q.kind); }); })); };
    R("rasterText", "Type", "text"); R("rasterShape", "Shape", "shape"); R("rasterFill", "Fill Content", "fill"); R("rasterSmart", "Smart Object", "smart"); R("rasterLayer", "Layer", "");
    cmd("rasterVmask", "Vector Mask", null, function () { O.removeVmask(true); }, noV);
    cmd("rasterStyle", "Layer Style", null, slow("Rasterize", O.rasterStyle), no(function (s) { return !lead(s) || !lead(s).fx; }));
    cmd("rasterAll", "All Layers", null, slow("Rasterize", function () { O.rasterize(allLayers(st()).filter(function (l) { return /text|shape|fill|smart/.test(l.kind); }).map(function (l) { return l.id; })); }));
    cmd("group", "Group Layers", "Ctrl+G", function () { O.groupLayers(); }, noLayer);
    cmd("ungroup", "Ungroup Layers", "Ctrl+Shift+G", O.ungroup, no(function (s) { return !chosen(s).some(function (l) { return l.kind === "group"; }); }));
    cmd("hideLayers", "Hide Layers", "Ctrl+,", function () { const s = st(), v = !lead(s).on; commit("Layer Visibility", s.active.reduce(function (q, id) { return patch(q, id, { on: v }); }, s)); }, noLayer);
    [["front", "Bring to Front", "Ctrl+Shift+]"], ["up", "Bring Forward", "Ctrl+]"], ["down", "Send Backward", "Ctrl+["], ["back", "Send to Back", "Ctrl+Shift+["]].forEach(function (q) { cmd("order:" + q[0], q[1], q[2], function () { O.arrange(q[0]); }, noLayer); });
    cmd("orderFlip", "Reverse", null, O.reverseLayers, no(function (s) { return s.active.length < 2; }));
    [["top", "Top Edges"], ["middle", "Vertical Centers"], ["bottom", "Bottom Edges"], ["left", "Left Edges"], ["center", "Horizontal Centers"], ["right", "Right Edges"]].forEach(function (q) { cmd("align:" + q[0], q[1], null, function () { O.align(q[0]); }, noLayer); cmd("dist:" + q[0], q[1], null, function () { O.distribute(q[0]); }, no(function (s) { return O.linked(s).length < 3; })); });
    const lockAll = function (s) { const l = lead(s); return l && l.lock && l.lock.all; };
    cmd("lockAll", "Lock Layers", "Ctrl+/", function () { O.lockLayers("all", !lockAll(st())); }, noLayer);
    cmd("linkLayers", "Link Layers", null, O.linkLayers, no(function (s) { return s.active.length < 2 && !(lead(s) && lead(s).link); }));
    cmd("selLinked", "Select Linked Layers", null, function () { const s = st(); swap(put(s, { active: O.linked(s).map(function (l) { return l.id; }) })); }, no(function (s) { return !lead(s) || !lead(s).link; }));
    cmd("mergeDown", "Merge Down", "Ctrl+E", slow("Merge Down", O.mergeDown), noLayer);
    cmd("mergeVisible", "Merge Visible", "Ctrl+Shift+E", slow("Merge Visible", O.mergeVisible));
    cmd("stampVisible", "Stamp Visible", "Ctrl+Shift+Alt+E", slow("Stamp Visible", O.stampVisible));
    cmd("flatten", "Flatten Image", null, slow("Flatten Image", O.flatten));
    [["defringe", "Defringe..."], ["black", "Remove Black Matte"], ["white", "Remove White Matte"]].forEach(function (q) { cmd("matting:" + q[0], q[1], null, q[0] === "defringe" ? lazy("basic", "mattingDialog") : function () { O.matting(q[0], 1); }, noLayer); });

    // Type
    const noText = no(function (s) { return !chosen(s).some(function (l) { return l.kind === "text"; }); });
    cmd("textPath", "Create Work Path", null, function () { return app.textToPath("path"); }, noText);
    cmd("textShape", "Convert to Shape", null, function () { return app.textToPath("shape"); }, noText);
    cmd("textH", "Horizontal", null, function () { app.editText({ vert: false }, "Horizontal"); }, Object.assign({ on: function () { const l = st() && lead(st()); return l && l.text && !l.text.vert; } }, noText));
    cmd("textV", "Vertical", null, function () { app.editText({ vert: true }, "Vertical"); }, Object.assign({ on: function () { const l = st() && lead(st()); return l && l.text && l.text.vert; } }, noText));
    [["none", "Anti-Alias None"], ["sharp", "Anti-Alias Sharp"], ["crisp", "Anti-Alias Crisp"], ["strong", "Anti-Alias Strong"], ["smooth", "Anti-Alias Smooth"]].forEach(function (q) { cmd("aa:" + q[0], q[1], null, function () { app.editText({ aa: q[0] }, "Anti-Alias"); }, Object.assign({ on: function () { const l = st() && lead(st()); return l && l.text && l.text.aa === q[0]; } }, noText)); });
    cmd("textBox", "Convert to Paragraph Text", null, function () { app.toggleTextBox(); }, noText);
    cmd("warpText", "Warp Text...", null, lazy("type", "warpDialog"), noText);
    cmd("updateText", "Update All Text Layers", null, function () { return app.updateText(); });
    cmd("missingFonts", "Replace All Missing Fonts", null, function () { return app.replaceMissing(); });
    cmd("lorem", "Paste Lorem Ipsum", null, function () { app.lorem(); }, noText);

    // Select
    cmd("all", "All", "Ctrl+A", D.selectAll);
    cmd("deselect", "Deselect", "Ctrl+D", D.deselect, noSel);
    cmd("reselect", "Reselect", "Ctrl+Shift+D", D.reselect, { off: function () { return !app.tab || !app.tab.lastSel || !!st().sel; } });
    cmd("inverse", "Inverse", ["Ctrl+Shift+I", "Shift+F7"], D.inverse, noSel);
    cmd("allLayers", "All Layers", "Ctrl+Alt+A", function () { const s = st(); swap(put(s, { active: s.layers.filter(function (l) { return !l.bg; }).map(function (l) { return l.id; }).reverse() })); });
    cmd("noLayers", "Deselect Layers", null, function () { swap(put(st(), { active: [] })); }, noLayer);
    cmd("similarLayers", "Similar Layers", null, function () { const s = st(), k = lead(s).kind; swap(put(s, { active: allLayers(s).filter(function (l) { return l.kind === k; }).map(function (l) { return l.id; }) })); }, noLayer);
    cmd("findLayers", "Find Layers", "Ctrl+Shift+Alt+F", function () { showPanel("layers"); emit("find"); });
    cmd("colorRange", "Color Range...", null, lazy("basic", "colorRangeDialog"));
    cmd("refineEdge", "Refine Edge...", "Ctrl+Alt+R", lazy("basic", "refineDialog"), no(function (s) { return !s.sel && !(s.target === "mask"); }));
    ["border", "smooth", "expand", "contract"].forEach(function (k) { cmd("mod:" + k, k[0].toUpperCase() + k.slice(1) + "...", null, lazy("basic", "selNumber", k), noSel); });
    cmd("mod:feather", "Feather...", "Shift+F6", lazy("basic", "selNumber", "feather"), noSel);
    const tol = function () { const o = app.prefs.opts.wand; return o && o.tol !== undefined ? o.tol : 32; };
    cmd("grow", "Grow", null, function () { D.growSel(true, tol()); }, noSel);
    cmd("similar", "Similar", null, function () { D.growSel(false, tol()); }, noSel);
    cmd("transformSel", "Transform Selection", null, function () { return app.transform({ mode: "free", sel: true }); }, noSel);
    cmd("quickMask", "Edit in Quick Mask Mode", "Q", D.quickMask, { on: function () { return st() && !!st().quick; } });
    cmd("loadSel", "Load Selection...", null, lazy("basic", "loadSelDialog"));
    cmd("saveSel", "Save Selection...", null, lazy("basic", "saveSelDialog"), noSel);
    cmd("lumSel", "Load Luminosity as Selection", "Ctrl+Alt+2", function () { D.luminosity(); });
    [3, 4, 5].forEach(function (n) { cmd("chanSel" + n, ["Load Red as Selection", "Load Green as Selection", "Load Blue as Selection"][n - 3], "Ctrl+Alt+" + n, function () { D.luminosity(n - 3); }); });

    // Filter
    cmd("lastFilter", "Last Filter", "Ctrl+F", function () { return import("./dialogs/filter.js").then(function (m) { return m.again(false); }); }, { off: function () { return !app.tab || !app.lastFilter; } });
    cmd("lastFilterDlg", "Last Filter with Dialog", "Ctrl+Alt+F", function () { return import("./dialogs/filter.js").then(function (m) { return m.again(true); }); }, { off: function () { return !app.tab || !app.lastFilter; } });
    Object.keys(FILTERS).forEach(function (k) { const f = FILTERS[k]; cmd("f:" + k, f.name + (f.args.length ? "..." : ""), k === "correct" ? "Ctrl+Shift+R" : null, lazy("filter", "filterDialog", k)); });
    cmd("filterGallery", "Filter Gallery...", null, lazy("filter", "gallery"));
    cmd("liquify", "Liquify...", "Ctrl+Shift+X", lazy("liquify", "liquifyDialog"));
    cmd("rawFilter", "Develop as Raw...", "Ctrl+Shift+A", function () { return app.developLayer(); });

    // View
    const v = function (id, label, keys, fn, o) { cmd(id, label, keys, fn, Object.assign({ view: true, always: true }, o)); };
    v("zoomIn", "Zoom In", "Ctrl+=", function () { zoomStep(1); }, { repeat: true });
    v("zoomIn2", "Zoom In", "Ctrl+Shift+=", function () { zoomStep(1); }, { repeat: true });
    v("zoomOut", "Zoom Out", "Ctrl+-", function () { zoomStep(-1); }, { repeat: true });
    v("fit", "Fit on Screen", "Ctrl+0", function () { fit(); });
    v("actual", "Actual Pixels", ["Ctrl+1", "Ctrl+Alt+0"], actual);
    v("printSize", "Print Size", null, printSize);
    v("resetTurn", "Reset View Rotation", null, function () { setView({ turn: 0 }); }, { off: function () { return !app.tab || !app.tab.view.turn; } });
    [["screen0", "Standard Screen Mode", 0], ["screen1", "Full Screen Mode With Menu Bar", 1], ["screen2", "Full Screen Mode", 2]].forEach(function (q) { v(q[0], q[1], null, function () { screen(q[2]); }, { off: false, on: function () { return app.screen === q[2]; } }); });
    v("screenMode", "Change Screen Mode", "F", function () { screen((app.screen + 1) % 3); }, { off: false });
    v("screenBack", "Previous Screen Mode", "Shift+F", function () { screen((app.screen + 2) % 3); }, { off: false });
    v("bare", "Hide All Panels", "Tab", function () { document.body.classList.toggle("bare"); }, { off: false });
    v("bare2", "Hide Panels at the Right", "Shift+Tab", function () { document.body.classList.toggle("nodock"); }, { off: false });
    const flag = function (id, label, keys, k) { v(id, label, keys, function () { pref(k, !app.prefs[k]); }, { off: false, on: function () { return app.prefs[k]; } }); };
    flag("extras", "Extras", "Ctrl+H", "extras"); flag("showGrid", "Grid", "Ctrl+'", "grid"); flag("showGuides", "Guides", "Ctrl+;", "guides"); flag("showPixels", "Pixel Grid", null, "pixelGrid"); flag("showSmart", "Smart Guides", null, "smart"); flag("rulers", "Rulers", "Ctrl+R", "rulers"); flag("snap", "Snap", "Ctrl+Shift+;", "snap"); flag("lockGuides", "Lock Guides", "Ctrl+Alt+;", "lockGuides");
    v("showSel", "Selection Edges", null, function () { stage.noAnts = !stage.noAnts; redraw("over"); }, { off: false, on: function () { return !stage.noAnts; } });
    v("hidePath", "Target Path", "Ctrl+Shift+H", function () { app.hidePath = !app.hidePath; redraw("over"); }, { off: false, on: function () { return !app.hidePath; } });
    [["guides", "Guides"], ["grid", "Grid"], ["layers", "Layers"], ["sel", "Selection"], ["edges", "Document Bounds"]].forEach(function (q) { v("snap:" + q[0], q[1], null, function () { const s = app.prefs.snapTo; s[q[0]] = !s[q[0]]; pref("snapTo", s); }, { off: false, on: function () { return app.prefs.snapTo[q[0]]; } }); });
    cmd("clearGuides", "Clear Guides", null, function () { commit("Clear Guides", put(st(), { guides: [] })); }, no(function (s) { return !s.guides.length; }));
    cmd("newGuide", "New Guide...", null, lazy("basic", "guideDialog"));
    cmd("newWindow", "New Window for Photo Studio", null, function () { if (typeof ao_module_newfw === "function" && app.server) { ao_module_newfw({ url: "Photo Studio/index.html", width: 1280, height: 800, appicon: "Photo Studio/img/module_icon.png", title: "Photo Studio" }); } else { window.open(location.pathname); } }, { off: false });
    // the channels shown and painted on
    [["2", null], ["3", 0], ["4", 1], ["5", 2]].forEach(function (q) { cmd("chan" + q[0], q[1] === null ? "RGB Composite" : ["Red", "Green", "Blue"][q[1]], "Ctrl+" + q[0], function () { const s = st(); swap(put(s, { comp: [0, 1, 2].map(function (i) { return q[1] === null || i === q[1]; }), channels: s.channels.map(function (c) { return c.on ? Object.assign({}, c, { on: false }) : c; }), target: typeof s.target === "number" ? "layer" : s.target })); }, { always: true }); });

    // colours, tabs, modes
    cmd("defaultColors", "Default Colors", "D", function () { const m = st() && st().target === "mask"; setColor("fg", m ? [255, 255, 255] : [0, 0, 0]); setColor("bg", m ? [0, 0, 0] : [255, 255, 255]); }, { off: false, always: true });
    cmd("swapColors", "Switch Colors", "X", function () { const a = app.fg; setColor("fg", app.bg); setColor("bg", a); }, { off: false, always: true });
    const next = function (d) { const i = app.tabs.indexOf(app.tab); if (app.tabs.length > 1) { setTab(app.tabs[(i + d + app.tabs.length) % app.tabs.length]); } };
    cmd("nextTab", "Next Document", ["Ctrl+Tab", "Alt+`"], function () { next(1); });
    cmd("prevTab", "Previous Document", ["Ctrl+Shift+Tab", "Alt+Shift+`"], function () { next(-1); });
    const step = function (d, add, end) { const s = st(), l = []; walk(s.layers, function (q, p) { if (p && !p.open && !l.includes(p)) { return false; } if (p && !p.open) { return false; } l.push(q); return true; }); const i = l.findIndex(function (q) { return lead(s) && q.id === lead(s).id; }), q = end ? (d < 0 ? l[l.length - 1] : l[0]) : l[(i - d + l.length) % l.length]; if (q) { swap(put(s, { active: add ? s.active.filter(function (id) { return id !== q.id; }).concat(q.id) : [q.id], target: "layer" })); } };
    cmd("layerUp", "Select Next Layer Up", "Alt+]", function () { step(1); }); cmd("layerDown", "Select Next Layer Down", "Alt+[", function () { step(-1); });
    cmd("layerUpAdd", "Add Next Layer Up to the Selection", "Alt+Shift+]", function () { step(1, true); }); cmd("layerDownAdd", "Add Next Layer Down to the Selection", "Alt+Shift+[", function () { step(-1, true); });
    cmd("layerTop", "Select Top Layer", "Alt+.", function () { step(1, false, true); }); cmd("layerBottom", "Select Bottom Layer", "Alt+,", function () { step(-1, false, true); });
    // blending modes: Shift+Alt and a letter for the painting tool or the layer
    const LET = { N: "norm", I: "diss", K: "dark", M: "mul ", B: "idiv", A: "lbrn", G: "lite", S: "scrn", D: "div ", W: "lddg", O: "over", F: "sLit", H: "hLit", V: "vLit", J: "lLit", Z: "pLit", L: "hMix", E: "diff", X: "smud", U: "hue ", T: "sat ", C: "colr", Y: "lum ", P: "pass" };
    const setMode = function (m) { const t = app.tool; if (t && t.opts && t.modes && m !== "pass") { const o = t.opts(); o.mode = m; emit("opt"); keepPrefs(); return; } const s = st(); if (lead(s) && !lead(s).bg && (m !== "pass" || lead(s).kind === "group")) { O.setProps({ mode: m }, "Blending Change"); } };
    Object.keys(LET).forEach(function (k) { cmd("mode:" + k, "Blending Mode: " + LET[k], "Alt+Shift+" + k, function () { setMode(LET[k]); }, { hidden: true }); });
    const cur = function () { const t = app.tool; return t && t.opts && t.modes ? t.opts().mode : lead(st()) ? lead(st()).mode : "norm"; }, turn = function (d) { const i = MODE_IDS.indexOf(cur()); setMode(MODE_IDS[(i + d + MODE_IDS.length) % MODE_IDS.length]); };
    cmd("modeNext", "Next Blending Mode", "Shift+=", function () { turn(1); }); cmd("modePrev", "Previous Blending Mode", "Shift+-", function () { turn(-1); });
    cmd("help", "Photo Studio Help...", "F1", lazy("shortcuts", "helpDialog"), { off: false });
    cmd("about", "About Photo Studio...", null, lazy("shortcuts", "aboutDialog"), { off: false });

    onKey(function (e, k) { if (k === "Escape" && app.screen) { screen(0); return true; } if (k === "Enter" && app.tool && !app.tool.modal) { const f = document.querySelector("#options .field.num"); if (f) { f.focus(); return true; } } return false; });
}
export function screen(n) {
    app.screen = n;
    document.body.classList.toggle("screen1", n === 1);
    document.body.classList.toggle("screen2", n === 2);
    document.body.classList.toggle("bare", n === 2);
    // with the whole screen the browser hands over its own keys too
    if (n === 2 && document.documentElement.requestFullscreen) { document.documentElement.requestFullscreen().then(function () { if (navigator.keyboard && navigator.keyboard.lock) { navigator.keyboard.lock(["KeyN", "KeyW", "KeyT", "Tab", "Escape"]).catch(function () { }); } }).catch(function () { }); } else if (n !== 2 && document.fullscreenElement) { document.exitFullscreen().catch(function () { }); }
    emit("prefs");
    setCursor();
}
document.addEventListener("fullscreenchange", function () { if (!document.fullscreenElement && app.screen === 2) { screen(0); } });

/* ---------- menus ---------- */

const S = { sep: 1 };
const sub = function (label, items, off) { return { label: T(label), items: items, off: off }; };
const I = function (id, o) { return item(id, o); };
const L = function () { return Array.from(arguments).map(function (q) { return typeof q === "string" ? (q === "-" ? S : item(q)) : q; }); };
const group = function (g) { return Object.keys(FILTERS).filter(function (k) { return FILTERS[k].group === g; }).sort(function (a, b) { return T(FILTERS[a].name).localeCompare(T(FILTERS[b].name)); }).map(function (k) { return I("f:" + k); }); };

function fileMenu() {
    const r = (app.prefs.recent || []).slice(0, 10);
    return L("new", "open", F.inAroz() ? "openDevice" : null, "openSmart", sub("Open Recent", r.length ? r.map(function (f, i) { return { label: (i + 1) + "  " + f.name, run: function () { F.openPath(f.path, f.name); } }; }).concat([S, { label: T("Clear Recent File List"), run: function () { app.prefs.recent = []; keepPrefs(); emit("file"); } }]) : [{ label: T("No recent files"), off: true }], !r.length), "-", "close", "closeAll", "save", "saveAs", "saveCopy", "saveWeb", "revert", "-", "place", "-", sub("Scripts", L("exportLayers", "loadFiles")), sub("Export", L("exportGuide", "exportLayers")), "-", "fileInfo", "print", "-", "exit").filter(Boolean);
}
function editMenu() {
    const t = app.tab, i = t && t.hist, redo = t && t.last > i.at && t.last < i.items.length, name = i && (redo ? i.items[t.last].label : i.items[i.at].label);
    const f = t && t.fade && t.fade.st === now() ? t.fade.label : "";
    return L(I("undo", i && (i.at > 0 || redo) ? { label: T(redo ? "Redo %1" : "Undo %1", T(name)) } : null), "forward", "backward", "-", I("fade", f ? { label: T("Fade %1...", T(f)) } : null), "-", "cut", I("copy"), "copyMerged", { label: T("Paste"), key: "Ctrl+V", off: function () { return !app.tab; }, run: function () { app.fromMenu = true; F.doPaste().catch(fail).then(function () { app.fromMenu = false; }); } }, sub("Paste Special", L("pastePlace", "pasteInto", "pasteOutside")), "clear", "-", "fill", "stroke", "-", "cas", "puppet", "freeTransform", sub("Transform", L("transformAgain", "-", "t-scale", "t-rotate", "t-skew", "t-distort", "t-persp", "t-warp", "-", "t-r180", "t-r90", "t-r-90", "-", "t-fh", "t-fv")), "-", "defineBrush", "definePattern", "defineShape", "-", "purge", "-", "presetManager", "toRGB", "-", "shortcuts", "prefs");
}
function imageMenu() {
    const a = function (k) { return I("adj:" + k); };
    return [sub("Mode", L("modeGray", "modeRGB", "-", "depth8", "depth16")), S, sub("Adjustments", [a("bright"), a("levels"), a("curves"), a("exposure"), S, a("vibrance"), a("hue"), a("balance"), a("bw"), a("photo"), a("mixer"), a("lookup"), S, a("invert"), a("poster"), a("thresh"), a("gmap"), a("select"), S].concat(L("shadows", "hdr", "-", "desaturate", "matchColor", "replaceColor", "equalize"))), S].concat(L("autoTone", "autoContrast", "autoColor", "-", "imageSize", "canvasSize", sub("Image Rotation", L("rot180", "rot90", "rot-90", "rotAny", "-", "flipH", "flipV")), "crop", "trim", "reveal", "-", "duplicateDoc", "applyImage", "calculations"));
}
const fxMenu = function () { return L("fx:", "-", "fx:bevel", "fx:stroke", "fx:ishadow", "fx:iglow", "fx:satin", "fx:cover", "fx:gover", "fx:pover", "fx:oglow", "fx:drop"); };
export { fxMenu };
export function adjustMenu() { const a = function (k) { return I("adj+" + k); }; return [a("bright"), a("levels"), a("curves"), a("exposure"), S, a("vibrance"), a("hue"), a("balance"), a("bw"), a("photo"), a("mixer"), a("lookup"), S, a("invert"), a("poster"), a("thresh"), a("gmap"), a("select")]; }
export function fillMenu() { return L("fill+color", "fill+gradient", "fill+pattern"); }
function layerMenu() {
    const s = now(), l = s && lead(s), many = s && s.active.length > 1, m = l && l.mask, v = l && l.vmask, bg = s && s.layers[0].bg;
    return L(sub("New", L("newLayer", I("bgLayer", bg ? null : { label: T("Background From Layer") }), "newGroup", "groupFrom", "-", "viaCopy", "viaCut")), I("dupLayer", l && l.kind === "group" ? { label: T("Duplicate Group...") } : null), sub("Delete", L("delLayer", "delHidden")), "-", "layerProps", sub("Layer Style", fxMenu().concat(L("-", "fxCopy", "fxPaste", "fxClear", "-", "fxLight", "fxLayers", "fxHide", "fxScale")), !s), "-", sub("New Fill Layer", fillMenu(), !s), sub("New Adjustment Layer", adjustMenu(), !s), "layerContent", "-", sub("Layer Mask", L("maskAll", "maskNone", "maskSel", "maskNot", "maskAlpha", "-", "maskDel", "maskApply", "-", I("maskOn", { label: T(m && !m.on ? "Enable" : "Disable") }), I("maskLink", { label: T(m && !m.link ? "Link" : "Unlink") })), !s), sub("Vector Mask", L("vmAll", "vmNone", "vmPath", "-", "vmDel", "-", I("vmOn", { label: T(v && !v.on ? "Enable" : "Disable") }), I("vmLink", { label: T(v && v.link === false ? "Link" : "Unlink") })), !s), I("clip", l && l.clip ? { label: T("Release Clipping Mask") } : null), "-", sub("Smart Objects", L("toSmart", "smartCopy", "smartEdit", "smartExport", "smartReplace"), !s), sub("Rasterize", L("rasterText", "rasterShape", "rasterFill", "rasterVmask", "rasterSmart", "rasterStyle", "-", "rasterLayer", "rasterAll"), !s), "-", "group", "ungroup", I("hideLayers", l && !l.on ? { label: T("Show Layers") } : null), "-", sub("Arrange", L("order:front", "order:up", "order:down", "order:back", "orderFlip"), !s), sub("Align", ["top", "middle", "bottom"].map(function (k) { return I("align:" + k); }).concat([S], ["left", "center", "right"].map(function (k) { return I("align:" + k); })), !s), sub("Distribute", ["top", "middle", "bottom"].map(function (k) { return I("dist:" + k); }).concat([S], ["left", "center", "right"].map(function (k) { return I("dist:" + k); })), !s), "-", "lockAll", I("linkLayers", l && l.link ? { label: T("Unlink Layers") } : null), "selLinked", "-", I("mergeDown", { label: T(many ? "Merge Layers" : l && l.kind === "group" ? "Merge Group" : "Merge Down") }), "mergeVisible", "stampVisible", "flatten", "-", sub("Matting", L("matting:defringe", "matting:black", "matting:white"), !s));
}
function typeMenu() { return L(sub("Panels", L("panel:char", "panel:para")), sub("Anti-Alias", L("aa:none", "aa:sharp", "aa:crisp", "aa:strong", "aa:smooth")), sub("Orientation", L("textH", "textV")), "-", "textPath", "textShape", "rasterText", "textBox", "-", "warpText", "-", "updateText", "missingFonts", "lorem"); }
function selectMenu() { return L("all", "deselect", "reselect", "inverse", "-", "allLayers", "noLayers", "findLayers", "similarLayers", "-", "colorRange", "-", I("refineEdge", now() && now().target === "mask" ? { label: T("Refine Mask...") } : null), sub("Modify", L("mod:border", "mod:smooth", "mod:expand", "mod:contract", "mod:feather")), "-", "grow", "similar", "-", "transformSel", "-", "quickMask", "loadSel", "saveSel"); }
function filterMenu() {
    const f = app.lastFilter;
    return L(I("lastFilter", f ? { label: T(f.name) } : null), "-", "filterGallery", "f:correct", "liquify", "f:oil", "rawFilter", "-").concat(["Artistic", "Blur", "Distort", "Noise", "Pixelate", "Render", "Sharpen", "Stylize", "Video", "Other"].map(function (g) { return sub(g, group(g)); }));
}
function viewMenu() { return L("zoomIn", "zoomOut", "fit", "actual", "printSize", "resetTurn", "-", sub("Screen Mode", L("screen0", "screen1", "screen2")), "-", "extras", sub("Show", L("showSel", "hidePath", "showGrid", "showGuides", "showPixels", "showSmart")), "-", "rulers", "-", "snap", sub("Snap To", L("snap:guides", "snap:grid", "snap:layers", "snap:sel", "snap:edges")), "-", "lockGuides", "clearGuides", "newGuide"); }
function windowMenu() {
    const names = panels().slice().sort(function (a, b) { return T(panelOf(a).name).localeCompare(T(panelOf(b).name)); });
    return [sub("Arrange", L("nextTab", "prevTab", "newWindow")), sub("Workspace", app.workspaceItems().concat([S, I("shortcuts")])), S].concat(names.map(function (p) { return I("panel:" + p); }), [S, { label: T("Options"), on: !document.body.classList.contains("bare"), run: function () { run("bare"); } }, S], app.tabs.map(function (t, i) { return { label: (i + 1) + " " + t.file.name, on: t === app.tab, run: function () { setTab(t); } }; }));
}
export function initMenus() { menuBar([["File", fileMenu], ["Edit", editMenu], ["Image", imageMenu], ["Layer", layerMenu], ["Type", typeMenu], ["Select", selectMenu], ["Filter", filterMenu], ["View", viewMenu], ["Window", windowMenu], ["Help", function () { return L("help", "shortcuts", "-", "about"); }]]); }
