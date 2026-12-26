/*
    Vector Studio - commands

    Everything a menu, a key or a button can start has one entry in CMD:
        { label, key, run, off, on }
    label is English and translated when shown; off() says why not now,
    on() puts a check mark in front.
*/

import {
    app, doc, sel, sorted, setSel, selLeaves, commit, undo, redo, T, add, create, remove, emit, pref, target, live, freeze
} from "./state.js";
import { zoomTo, zoomStep, fitBoard, fitAll, fitBox, toDoc, stage, scope, redraw } from "./stage.js";
import { form, message, toast, busy, dialog, el, select, fmt } from "./ui.js";
import { texts, setType, typeLook } from "./paint.js";
import { again, moveDialog, rotateDialog, scaleDialog, reflectDialog, shearDialog, eachDialog, duplicate } from "./tools/xform.js";
import { picks, dropPicks, alike, isolate, isoUp } from "./tools/select.js";
import { blendNodes, blendDialog, addBoard, removeBoard } from "./tools/misc.js";
import { setTool } from "./tools/kit.js";
import { stop as stopTyping } from "./tools/type.js";
import { make, insert, detach, touch, clone, walk, usable, bounds, boundsOf, transform, addLayer, snapshot, layerOf } from "../core/model.js";
import { boxOk, translate, removeAnchor, mapSubs, mul } from "../core/geom.js";
import { rect } from "../core/shapes.js";
import { solid } from "../core/color.js";
import { EFFECTS, newEffect } from "../core/fx.js";
import { layoutText, neededHeight } from "../core/text.js";
import { TRACE, traceImage } from "../core/trace.js";
import * as O from "../core/ops.js";
import { writeSvg } from "../io/svgout.js";
import { readSvg } from "../io/svgin.js";
import { textPaths, imagePixels } from "./env.js";

export const CMD = {};
export function cmd(id, label, key, run, o) { CMD[id] = Object.assign({ id: id, label: label, key: key || "", run: run }, o); }

export const noDoc = function () { return !app.tab; };
const none = function () { return !app.tab || !sel().length; };
const few = function (n) { return function () { return !app.tab || sel().length < n; }; };
const noPaths = function () { return !app.tab || !selLeaves().some(function (n) { return n.type === "path"; }); };
const noText = function () { return !app.tab || !texts().length; };

export function run(id) {
    const c = CMD[id];
    if (!c) { return; }
    if (app.typing && !c.typing) { stopTyping(); }
    if (c.off && c.off()) { return; }
    const r = c.run();
    if (r && r.catch) { r.catch(function (e) { busy(); console.error(e); message(T(c.label), T(e.message || "This did not work.")); }); }
}

/* ---------- edit ---------- */

cmd("undo", "Undo", "Ctrl+Z", undo, { typing: 1, off: function () { return !app.tab || !app.tab.hist.canUndo; } });
cmd("redo", "Redo", "Ctrl+Shift+Z", redo, { typing: 1, off: function () { return !app.tab || !app.tab.hist.canRedo; } });

export function removeSel() {
    const p = picks();
    if (p.length && app.tool && /^(direct|lasso|pen|penadd|pendel|penconv)$/.test(app.tool.id)) {
        // chosen anchors go with the segments next to them
        const by = new Map();
        p.forEach(function (k) { if (!by.has(k.n)) { by.set(k.n, []); } by.get(k.n).push(k); });
        by.forEach(function (l, n) {
            const out = [];
            n.subs.forEach(function (s, si) {
                const gone = new Set(l.filter(function (k) { return k.si === si; }).map(function (k) { return k.i; }));
                if (!gone.size) { out.push(s); return; }
                if (gone.size === s.pts.length) { return; }
                let pts = s.pts.map(function (q, i) { return gone.has(i) ? null : q; });
                if (s.closed) { const f = pts.indexOf(null); pts = pts.slice(f).concat(pts.slice(0, f)); }
                let cur = [];
                pts.concat([null]).forEach(function (q) { if (q) { cur.push(q); return; } if (cur.length) { const a = cur[0], z = cur[cur.length - 1]; a.ix = a.x; a.iy = a.y; z.ox = z.x; z.oy = z.y; if (cur.length > 1) { out.push({ closed: false, pts: cur }); } } cur = []; });
            });
            n.subs = out;
            if (out.length) { touch(n); } else { remove(n); }
        });
        const left = sel().filter(function (n) { return n._p; });
        dropPicks();
        setSel(left);
    } else { sel().forEach(remove); setSel([]); }
    commit(T("Clear"));
}
cmd("clear", "Clear", "Delete", removeSel, { off: none });
cmd("cut", "Cut", "Ctrl+X", function () { copyOut(true); }, { off: none });
cmd("copy", "Copy", "Ctrl+C", function () { copyOut(false); }, { off: none });
cmd("paste", "Paste", "Ctrl+V", function () { return pasteAny("middle"); }, { off: noDoc });
cmd("pasteFront", "Paste in Front", "Ctrl+F", function () { return pasteAny("front"); }, { off: noDoc });
cmd("pasteBack", "Paste in Back", "Ctrl+B", function () { return pasteAny("back"); }, { off: noDoc });
cmd("pastePlace", "Paste in Place", "Ctrl+Shift+V", function () { return pasteAny("place"); }, { off: noDoc });
cmd("pasteAll", "Paste on All Artboards", "Ctrl+Alt+Shift+V", function () { return pasteAny("all"); }, { off: noDoc });

// copies stay in the app and also go to the system clipboard as SVG
export function copyOut(cut) {
    if (!sel().length) { return ""; }
    const text = keepClip();
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).catch(function () { /* the copy inside the app still works */ }); }
    if (cut) { removeSelWhole(T("Cut")); }
    return text;
}
export function keepClip() {
    const l = sorted(), b = boundsOf(l, true), a = doc().artboards[app.tab.board];
    const text = writeSvg(doc(), { nodes: l, box: boxOk(b) ? b : undefined, native: false });
    app.clip = { nodes: l.map(snapshot), text: text, box: boundsOf(l), board: { x: a.x, y: a.y } };
    return text;
}
export function removeSelWhole(label) { sel().forEach(remove); setSel([]); commit(label); }

async function pasteAny(where) {
    // something newer from outside wins over the copy kept here
    let text = "";
    try { text = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : ""; } catch (e) { text = ""; }
    if (text && (!app.clip || same(text) !== same(app.clip.text)) && /<([\w-]+:)?svg[\s>]/.test(text)) { pasteSvg(text, where); return; }
    if (app.clip) { pasteClip(where); } else if (text) { pasteText(text); } else { app.status(T("The clipboard is empty.")); }
}
export function same(t) { return String(t).replace(/\s+/g, ""); }
export function pasteClip(where) {
    const c = app.clip, d = doc(), a = d.artboards[app.tab.board];
    if (!c) { return; }
    if (where === "all") {
        const all = [];
        d.artboards.forEach(function (b) { c.nodes.forEach(function (n) { const k = clone(d, n); transform(k, translate(b.x - c.board.x, b.y - c.board.y)); all.push(add(k)); }); });
        setSel(all);
        commit(T("Paste"));
        return;
    }
    const list = c.nodes.map(function (n) { return clone(d, n); }), ref = sorted();
    let dx = 0, dy = 0;
    if (where === "middle" && boxOk(c.box)) { const m = toDoc(stage.w / 2, stage.h / 2); dx = m.x - (c.box.x0 + c.box.x1) / 2; dy = m.y - (c.box.y0 + c.box.y1) / 2; }
    if (where === "place") { dx = a.x - c.board.x; dy = a.y - c.board.y; }
    if ((where === "front" || where === "back") && ref.length) {
        const r = where === "front" ? ref[ref.length - 1] : ref[0], at = r._p.children.indexOf(r) + (where === "front" ? 1 : 0), p = r._p;
        list.forEach(function (n, i) { insert(p, n, at + i); });
    } else if (where === "back") { const p = target(); list.forEach(function (n, i) { insert(p, n, i); }); } else { list.forEach(function (n) { add(n); }); }
    if (dx || dy) { list.forEach(function (n) { transform(n, translate(dx, dy)); }); }
    setSel(list);
    commit(T("Paste"));
}
export function pasteSvg(text, where) {
    const r = readSvg(text, { name: "" }), list = [];
    r.doc.root.children.forEach(function (l) { l.children.forEach(function (n) { list.push(snapshot(n)); }); });
    if (!list.length) { app.status(T("There is nothing to paste.")); return; }
    const was = app.clip, b = boundsOf(r.doc.root.children), a = doc().artboards[app.tab.board];
    app.clip = { nodes: list, text: text, box: b, board: { x: a.x, y: a.y } };
    pasteClip(where === "front" || where === "back" ? where : "middle");
    if (was && !list.length) { app.clip = was; }
}
export function pasteText(text) {
    const m = toDoc(stage.w / 2, stage.h / 2), s = typeLook();
    const n = add(create("text", { kind: "point", m: [1, 0, 0, 1, m.x, m.y], align: "left", style: { font: s.font, size: s.size, weight: s.weight, italic: s.italic, lead: 0, track: 0, base: 0, under: 0, strike: 0 }, runs: [{ t: text.replace(/\r\n?/g, "\n").slice(0, 100000) }], fill: solid("#000000"), stroke: null, sw: 1 }));
    setSel([n]);
    commit(T("Paste"));
}

/* ---------- select ---------- */

function reach() { const l = []; const go = function (list) { list.forEach(function (n) { if (n.hidden || n.locked) { return; } if (n.type === "layer") { go(n.children); } else { l.push(n); } }); }; go(scope()); return l; }
cmd("all", "All", "Ctrl+A", function () { setSel(reach()); }, { off: noDoc });
cmd("allBoard", "All on Active Artboard", "Ctrl+Alt+A", function () { const a = doc().artboards[app.tab.board]; setSel(reach().filter(function (n) { const b = bounds(n); return boxOk(b) && b.x1 > a.x && b.x0 < a.x + a.w && b.y1 > a.y && b.y0 < a.y + a.h; })); }, { off: noDoc });
cmd("noSel", "Deselect", "Ctrl+Shift+A", function () { app.lastSel = sel().slice(); setSel([]); }, { off: none });
cmd("reselect", "Reselect", "Ctrl+6", function () { setSel((app.lastSel || []).filter(function (n) { return n._p; })); }, { off: noDoc });
cmd("inverse", "Inverse", "", function () { const s = sel(); setSel(reach().filter(function (n) { return !s.includes(n); })); }, { off: noDoc });
function neighbour(dir) {
    const l = [];
    walk(app.tab.iso || doc().root, function (n) { if (n.hidden || n.locked) { return false; } if (n.type !== "root" && n.type !== "layer" && n !== app.tab.iso) { l.push(n); return false; } return true; });
    const i = l.indexOf(sorted()[dir > 0 ? sel().length - 1 : 0]), n = l[i + dir];
    if (n) { setSel([n]); }
}
cmd("selAbove", "Next Object Above", "Ctrl+Alt+]", function () { neighbour(1); }, { off: none });
cmd("selBelow", "Next Object Below", "Ctrl+Alt+[", function () { neighbour(-1); }, { off: none });
const sames = { type: ["Object Type", { type: 1 }], look: ["Appearance", { fill: 1, stroke: 1, sw: 1, opacity: 1, blend: 1, fx: 1 }], blend: ["Blending Mode", { blend: 1 }], both: ["Fill & Stroke", { fill: 1, stroke: 1, sw: 1 }], fill: ["Fill Color", { fill: 1 }], opacity: ["Opacity", { opacity: 1 }], stroke: ["Stroke Color", { stroke: 1 }], sw: ["Stroke Weight", { sw: 1 }] };
Object.keys(sames).forEach(function (k) { cmd("same_" + k, sames[k][0], "", function () { setSel(alike(selLeaves(), sames[k][1], 0)); }, { off: none }); });
cmd("selText", "Text Objects", "", function () { const l = []; walk(doc().root, function (n) { if (n.hidden || n.locked) { return false; } if (n.type === "text") { l.push(n); } return true; }); setSel(l); }, { off: noDoc });
cmd("selClip", "Clipping Masks", "", function () { const l = []; walk(doc().root, function (n) { if (n.hidden || n.locked) { return false; } if (n.clip && n.children.length) { l.push(n.children[n.children.length - 1]); } return true; }); setSel(l); }, { off: noDoc });
cmd("selStray", "Stray Points", "", function () { const l = []; walk(doc().root, function (n) { if (n.hidden || n.locked) { return false; } if (n.type === "path" && n.subs.every(function (s) { return s.pts.length < 2; })) { l.push(n); } return true; }); setSel(l); }, { off: noDoc });
cmd("selLayer", "All on Same Layers", "", function () { const s = new Set(sel().map(layerOf)), l = []; s.forEach(function (y) { y.children.forEach(function (n) { if (usable(n)) { l.push(n); } }); }); setSel(l); }, { off: none });

/* ---------- object ---------- */

cmd("again", "Transform Again", "Ctrl+D", again, { off: none });
cmd("move", "Move...", "Ctrl+Shift+M", moveDialog, { off: none });
cmd("rotate", "Rotate...", "", rotateDialog, { off: none });
cmd("reflect", "Reflect...", "", reflectDialog, { off: none });
cmd("scale", "Scale...", "", scaleDialog, { off: none });
cmd("shear", "Shear...", "", shearDialog, { off: none });
cmd("each", "Transform Each...", "Ctrl+Alt+Shift+D", eachDialog, { off: none });
cmd("dup", "Duplicate", "", function () { duplicate().forEach(function (n) { transform(n, translate(10, 10)); }); commit(T("Duplicate")); }, { off: none });
[["front", "Bring to Front", "Ctrl+Shift+]"], ["forward", "Bring Forward", "Ctrl+]"], ["backward", "Send Backward", "Ctrl+["], ["back", "Send to Back", "Ctrl+Shift+["]].forEach(function (a) {
    cmd("order_" + a[0], a[1], a[2], function () { O.arrangeOrder(sorted(), a[0]); commit(T(a[1])); }, { off: none });
});
cmd("toLayer", "Send to Current Layer", "", function () { const l = app.lastLayer && app.lastLayer._p ? app.lastLayer : app.tab.layer; sorted().forEach(function (n) { insert(l, n); }); setSel(sel()); commit(T("Send to Current Layer")); }, { off: none });
function result(list, label, why) { if (!list) { message(T(label), T(why)); return; } setSel(list); commit(T(label)); }
cmd("group", "Group", "Ctrl+G", function () { result(O.group(doc(), sorted()), "Group"); }, { off: none });
cmd("ungroup", "Ungroup", "Ctrl+Shift+G", function () { setSel(O.ungroup(sorted())); commit(T("Ungroup")); }, { off: function () { return none() || !sel().some(function (n) { return n.type === "group"; }); } });
cmd("lock", "Lock Selection", "Ctrl+2", function () { sel().forEach(function (n) { n.locked = 1; touch(n); }); setSel([]); commit(T("Lock")); }, { off: none });
cmd("unlock", "Unlock All", "Ctrl+Alt+2", function () { free("locked", T("Unlock All")); }, { off: noDoc });
cmd("hide", "Hide Selection", "Ctrl+3", function () { sel().forEach(function (n) { n.hidden = 1; touch(n); }); setSel([]); commit(T("Hide")); }, { off: none });
cmd("show", "Show All", "Ctrl+Alt+3", function () { free("hidden", T("Show All")); }, { off: noDoc });
function free(key, label) { const l = []; walk(doc().root, function (n) { if (n[key] && n.type !== "layer") { delete n[key]; touch(n); l.push(n); } return true; }); setSel(l.filter(usable)); commit(label); }
cmd("expand", "Expand", "", function () { result(O.expandAll(doc(), sorted(), "all"), "Expand"); }, { off: noPaths });
cmd("expandLook", "Expand Appearance", "", function () { result(O.expandAll(doc(), sorted(), "look"), "Expand Appearance"); }, { off: noPaths });
cmd("isolate", "Isolate Selected Group", "", function () { const g = sel()[0]; isolate(g.type === "group" ? g : g._p); }, { off: none });
cmd("isoEnd", "Exit Isolation Mode", "", isoUp, { off: function () { return !app.tab || !app.tab.iso; } });

/* path */
cmd("join", "Join", "Ctrl+J", function () {
    const p = picks().filter(function (k) { return !k.s.closed && (k.i === 0 || k.i === k.s.pts.length - 1); });
    if (p.length === 2) { const n = O.joinEnds(doc(), { n: p[0].n, s: p[0].si, end: p[0].i ? 1 : 0 }, { n: p[1].n, s: p[1].si, end: p[1].i ? 1 : 0 }); setSel([n]); commit(T("Join")); return; }
    result(O.joinAll(doc(), sorted()), "Join", "Select open paths, or the two end points to connect.");
}, { off: noPaths });
cmd("average", "Average...", "Ctrl+Alt+J", function () {
    let p = picks();
    if (!p.length) { p = []; selLeaves().forEach(function (n) { if (n.type === "path") { n.subs.forEach(function (s) { s.pts.forEach(function (q) { p.push({ n: n, p: q }); }); }); } }); }
    form(T("Average"), [{ key: "axis", label: T("Axis"), type: "select", value: "both", options: [["both", T("Both")], ["y", T("Horizontal")], ["x", T("Vertical")]] }], function (v) { O.average(p, v.axis); commit(T("Average")); });
}, { off: noPaths });
cmd("outlineStroke", "Outline Stroke", "", function () { result(O.expandAll(doc(), sorted(), "stroke"), "Outline Stroke"); }, { off: noPaths });
const JOINS = function () { return [["miter", T("Miter")], ["round", T("Round")], ["bevel", T("Bevel")]]; };
// a dialog that tries its result on the drawing and takes it back
function trial(title, fields, act, o) {
    const f = sel().slice(), h = app.tab.hist;
    let on2 = false;
    const back = function () { if (on2) { h.revert(); on2 = false; const ids = f.map(function (n) { return n.id; }), l = []; walk(doc().root, function (n) { if (ids.includes(n.id)) { l.push(n); } }); setSel(l); emit("change", { undo: true }); } };
    form(title, fields, function (v) { back(); act(v); commit(title); }, Object.assign({ previewOn: false, preview: function (v, s) { back(); if (s) { on2 = true; act(v); live(); } } }, o));
}
cmd("offset", "Offset Path...", "", function () {
    trial(T("Offset Path"), [{ key: "d", label: T("Offset"), type: "len", value: 10 }, { key: "join", label: T("Joins"), type: "select", value: "miter", options: JOINS() }, { key: "miter", label: T("Miter limit"), value: 4, min: 1, max: 100 }], function (v) { const l = O.offsetNodes(doc(), sorted(), v.d, v.join, v.miter); if (l.length) { setSel(l); } }, { previewOn: true });
}, { off: noPaths });
cmd("simplify", "Simplify...", "", function () {
    const count = el("p.note", "");
    trial(T("Simplify"), [{ key: "p", label: T("Curve precision"), value: 50, min: 0, max: 100, unit: "%" }, { key: "corner", label: T("Angle threshold"), value: 40, min: 0, max: 180, unit: "\u00b0" }, { key: "straight", label: T("Straight lines"), type: "check", value: false }], function (v) {
        let a = 0, b = 0;
        selLeaves().forEach(function (n) { if (n.type !== "path") { return; } const x = n.subs.length ? bounds(n) : null, size = x && boxOk(x) ? Math.max(x.x1 - x.x0, x.y1 - x.y0) : 1, r = O.simplify(n, Math.max(0.01, size * 0.03 * Math.pow(1 - v.p / 100, 2) + size * 0.0002), v.corner || 1, v.straight); a += r.before; b += r.after; });
        count.textContent = T("Anchor points: %1, before: %2", b, a);
    }, { previewOn: true, extra: function () { return count; } });
}, { off: noPaths });
cmd("addPoints", "Add Anchor Points", "", function () { selLeaves().forEach(function (n) { if (n.type === "path") { O.addAnchors(n); } }); setSel(sel()); commit(T("Add Anchor Points")); }, { off: noPaths });
cmd("delPoints", "Remove Anchor Points", "", function () {
    const p = picks().sort(function (a, b) { return b.si - a.si || b.i - a.i; });
    if (!p.length) { message(T("Remove Anchor Points"), T("Select anchor points with the direct selection tool first.")); return; }
    p.forEach(function (k) { if (k.s.pts.length > 1) { removeAnchor(k.s, k.i); touch(k.n); } });
    setSel(sel());
    commit(T("Remove Anchor Points"));
}, { off: noPaths });
cmd("divideBelow", "Divide Objects Below", "", function () { result(O.divideBelow(doc(), sel()[0]), "Divide Objects Below", "Select one path that lies above other paths."); }, { off: function () { return few(1)() || sel().length !== 1 || sel()[0].type !== "path"; } });
cmd("splitGrid", "Split Into Grid...", "", function () {
    trial(T("Split Into Grid"), [{ key: "rows", label: T("Rows"), value: 3, min: 1, max: 100 }, { key: "cols", label: T("Columns"), value: 3, min: 1, max: 100 }, { key: "gap", label: T("Gutter"), type: "len", value: 10, min: 0 }], function (v) {
        const s = sorted(), b = boundsOf(s), R = Math.round(v.rows), K = Math.round(v.cols), w = (b.x1 - b.x0 - v.gap * (K - 1)) / K, h = (b.y1 - b.y0 - v.gap * (R - 1)) / R, l = [];
        if (w <= 0 || h <= 0) { return; }
        const like = selLeaves().filter(function (n) { return n.type === "path"; }).pop();
        for (let r = 0; r < R; r++) { for (let c = 0; c < K; c++) { l.push(O.pathLike(doc(), rect(b.x0 + c * (w + v.gap), b.y0 + r * (h + v.gap), w, h), like)); } }
        setSel(O.replace(s, l));
    }, { previewOn: true });
}, { off: noPaths });
cmd("cleanUp", "Clean Up...", "", function () {
    form(T("Clean Up"), [{ key: "points", label: T("Stray points"), type: "check", value: true }, { key: "paints", label: T("Unpainted objects"), type: "check", value: true }, { key: "texts", label: T("Empty text"), type: "check", value: true }], function (v) { const n = O.cleanUp(doc(), v); setSel([]); commit(T("Clean Up")); toast(T("Objects removed: %1", n)); });
}, { off: noDoc });
cmd("reverse", "Reverse Path Direction", "", function () { selLeaves().forEach(function (n) { if (n.type === "path") { O.reversePath(n); } }); commit(T("Reverse Path Direction")); }, { off: noPaths });

/* masks, compound paths, blends */
cmd("clip", "Make", "Ctrl+7", function () { result(O.makeClip(doc(), sorted()), "Clipping Mask", "Select the objects and, on top of them, the shape that cuts them."); }, { of: "Clipping Mask", off: few(2) });
cmd("unclip", "Release", "Ctrl+Alt+7", function () { result(O.releaseClip(sorted()), "Clipping Mask", "There is no clipping mask in the selection."); }, { of: "Clipping Mask", off: none });
cmd("clipEdit", "Edit Contents", "", function () { const g = sel().find(function (n) { return n.clip; }); isolate(g); }, { off: function () { return none() || !sel().some(function (n) { return n.clip; }); } });
cmd("compound", "Make", "Ctrl+8", function () { result(O.makeCompound(doc(), sorted()), "Compound Path", "Select two or more paths."); }, { of: "Compound Path", off: noPaths });
cmd("uncompound", "Release", "Ctrl+Alt+Shift+8", function () { result(O.releaseCompound(doc(), sorted()), "Compound Path", "There is no compound path in the selection."); }, { of: "Compound Path", off: noPaths });
cmd("blend", "Make", "Ctrl+Alt+B", function () { blendNodes(sorted()); }, { of: "Blend", off: few(2) });
cmd("blendOpts", "Blend Options...", "", blendDialog);
[["nonzero", "Use Non-Zero Winding Fill Rule"], ["evenodd", "Use Even-Odd Fill Rule"]].forEach(function (r) {
    cmd("rule_" + r[0], r[1], "", function () { selLeaves().forEach(function (n) { if (n.type === "path") { n.rule = r[0]; touch(n); } }); commit(T("Fill Rule")); }, { off: noPaths, on: function () { const n = app.tab && selLeaves().find(function (q) { return q.type === "path"; }); return !!n && (n.rule || "nonzero") === r[0]; } });
});

/* pathfinder */
export const PATHFINDER = [["unite", "Unite"], ["front", "Minus Front"], ["inter", "Intersect"], ["excl", "Exclude"], ["divide", "Divide"], ["trim", "Trim"], ["merge", "Merge"], ["crop", "Crop"], ["outline", "Outline"], ["back", "Minus Back"]];
PATHFINDER.forEach(function (p) {
    cmd("pf_" + p[0], p[1], "", function () {
        const r = O.pathfinder(doc(), sorted(), p[0]);
        if (!r) { message(T(p[1]), T("Select two or more paths. Turn type into outlines first.")); return; }
        if (!r.length) { app.status(T("The selected objects do not overlap in this way.")); return; }
        setSel(r);
        commit(T(p[1]));
    }, { off: noPaths });
});

/* align */
export const ALIGN = [["al", "Horizontal Align Left"], ["ac", "Horizontal Align Center"], ["ar", "Horizontal Align Right"], ["at", "Vertical Align Top"], ["am", "Vertical Align Center"], ["ab", "Vertical Align Bottom"]];
export const SPREAD = [["dt", "Vertical Distribute Top"], ["dm", "Vertical Distribute Center"], ["db", "Vertical Distribute Bottom"], ["dl", "Horizontal Distribute Left"], ["dc", "Horizontal Distribute Center"], ["dr", "Horizontal Distribute Right"]];
export const GAPS = [["sv", "Vertical Distribute Space"], ["sh", "Horizontal Distribute Space"]];
function alignBox() { const to = app.alignTo || "sel", a = doc().artboards[app.tab.board]; if (to === "board" || (to === "sel" && sel().length < 2)) { return { x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h }; } if (to === "key") { return bounds(keyObject(), app.prefs.previewBounds); } return boundsOf(sel(), app.prefs.previewBounds); }
function keyObject() { const s = sel(); return s[s.length - 1]; }
ALIGN.forEach(function (a) { cmd("al_" + a[0], a[1], "", function () { O.align(sorted(), a[0], alignBox(), { visual: app.prefs.previewBounds, key: app.alignTo === "key" && sel().length > 1 ? keyObject() : null }); commit(T("Align")); }, { off: none }); });
SPREAD.concat(GAPS).forEach(function (a) {
    cmd("al_" + a[0], a[1], "", function () { const gap = GAPS.includes(a) && app.alignTo === "key"; O.distribute(sorted(), a[0], { visual: app.prefs.previewBounds, box: app.alignTo === "board" ? alignBox() : null, gap: gap ? app.alignGap || 0 : null, key: gap ? keyObject() : null }); commit(T("Distribute")); }, { off: few(2) });
});

/* ---------- colours ---------- */

cmd("gray", "Convert to Grayscale", "", function () { O.recolor(sorted(), O.COLOR_EDITS.gray); commit(T("Convert to Grayscale")); }, { off: none });
cmd("invert", "Invert Colors", "", function () { O.recolor(sorted(), O.COLOR_EDITS.invert); commit(T("Invert Colors")); }, { off: none });
cmd("adjust", "Adjust Colors...", "", function () {
    trial(T("Adjust Colors"), [{ key: "h", label: T("Hue"), value: 0, min: -180, max: 180, unit: "\u00b0" }, { key: "s", label: T("Saturation"), value: 0, min: -100, max: 100, unit: "%" }, { key: "b", label: T("Brightness"), value: 0, min: -100, max: 100, unit: "%" }], function (v) { O.recolor(sorted(), function (c) { return O.shiftColor(c, v.h, v.s, v.b); }); }, { previewOn: true });
}, { off: none });

/* ---------- type ---------- */

cmd("outlines", "Create Outlines", "Ctrl+Shift+O", async function () {
    const l = selLeaves().filter(function (n) { return n.type === "text"; }), s = sel().slice(), made = new Map();
    busy(T("Creating outlines..."));
    try {
        for (const n of l) { made.set(n, await textPaths(doc(), n)); }
    } finally { busy(); }
    made.forEach(function (g, n) { O.replace([n], g ? [g] : []); });
    setSel(s.map(function (n) { return made.has(n) ? made.get(n) : n; }));
    commit(T("Create Outlines"));
}, { off: noText });
function changeCase(label, fn) { return function () { texts().forEach(function (n) { n.runs.forEach(function (r) { r.t = fn(r.t); }); touch(n); }); commit(T(label)); }; }
cmd("upper", "UPPERCASE", "", changeCase("Change Case", function (t) { return t.toUpperCase(); }), { off: noText });
cmd("lower", "lowercase", "", changeCase("Change Case", function (t) { return t.toLowerCase(); }), { off: noText });
cmd("title", "Title Case", "", changeCase("Change Case", function (t) { return t.toLowerCase().replace(/(^|[^\p{L}\p{N}'\u2019])(\p{L})/gu, function (a, b, c) { return b + c.toUpperCase(); }); }), { off: noText });
cmd("sentence", "Sentence case", "", changeCase("Change Case", function (t) { return t.toLowerCase().replace(/(^\s*|[.!?]\s+)(\p{L})/gu, function (a, b, c) { return b + c.toUpperCase(); }); }), { off: noText });
cmd("toArea", "Convert to Area Type", "", function () { texts().forEach(function (n) { if (n.kind !== "point") { return; } const b = layoutText(n).box, l = layoutText(n).lines[0]; n.kind = "area"; n.w = Math.max(10, b.x1 - b.x0 + 1); n.h = Math.max(10, b.y1 - b.y0 + 1); n.m = mul(n.m, translate(b.x0, l ? l.y - l.asc : b.y0)); touch(n); }); commit(T("Convert to Area Type")); }, { off: noText });
cmd("toPoint", "Convert to Point Type", "", function () {
    texts().forEach(function (n) {
        if (n.kind !== "area") { return; }
        // the breaks made by the frame become real ones
        const lay = layoutText(n), cuts = lay.lines.filter(function (l) { return !l.last; }).map(function (l) { return l.end; }), x = n.align === "center" ? n.w / 2 : n.align === "right" ? n.w : 0, y = lay.lines[0] ? lay.lines[0].y : 0;
        let at = 0;
        n.runs = n.runs.map(function (r) { let t = ""; Array.from({ length: r.t.length }).forEach(function (q, i) { t += r.t[i]; if (cuts.includes(at + i + 1)) { t = t.replace(/ $/, "") + "\n"; } }); at += r.t.length; return Object.assign({}, r, { t: t }); });
        n.kind = "point";
        n.m = mul(n.m, translate(x, y));
        if (n.align === "justify") { n.align = "left"; }
        delete n.w; delete n.h;
        touch(n);
    });
    commit(T("Convert to Point Type"));
}, { off: noText });
cmd("fitBox", "Fit Frame to Text", "", function () { texts().forEach(function (n) { if (n.kind === "area") { n.h = neededHeight(n) + 1; touch(n); } }); commit(T("Fit Frame to Text")); }, { off: noText });
cmd("bigger", "Bigger", "Ctrl+Shift+.", function () { setType({ size: Math.round(typeLook().size * 1.1 + 0.5) }); }, { off: noText });
cmd("smaller", "Smaller", "Ctrl+Shift+,", function () { setType({ size: Math.max(1, Math.round(typeLook().size / 1.1 - 0.5)) }); }, { off: noText });

/* ---------- effects ---------- */

export function effectDialog(type, index) {
    const def = EFFECTS[type], nodes = sel().slice(), f = freeze(nodes), old = index === undefined ? null : nodes[0].fx[index], e0 = old || newEffect(type), title = T(def.name);
    const fields = Object.keys(def.set).map(function (k) {
        const s = def.set[k], u = s[4], o = { key: k, label: T(s[0]), value: e0[k], min: s[2], max: s[3] };
        if (u === "len") { o.type = "len"; } else if (u === "bool") { o.type = "check"; o.value = !!e0[k]; } else if (u === "color") { o.type = "color"; } else if (Array.isArray(u)) { o.type = "select"; o.options = u.map(function (v) { return [v, T(v[0].toUpperCase() + v.slice(1))]; }); } else if (u) { o.unit = u === "deg" ? "\u00b0" : u; }
        return o;
    });
    const put = function (v) { f.back(); const e = Object.assign({ type: type, on: 1 }, v); fields.forEach(function (d) { if (d.type === "check") { e[d.key] = v[d.key] ? 1 : 0; } }); nodes.forEach(function (n, i) { n.fx = (n.fx || []).slice(); if (old && !i) { n.fx[index] = e; } else { n.fx.push(e); } touch(n); }); };
    form(title, fields, function (v) { put(v); commit(title); app.lastEffect = { type: type, v: Object.assign({}, v) }; }, { preview: function (v, s) { if (s) { put(v); } else { f.back(); } live(); } });
}
Object.keys(EFFECTS).forEach(function (t) { cmd("fx_" + t, EFFECTS[t].name + "...", "", function () { effectDialog(t); }, { off: EFFECTS[t].kind === "shape" ? noPaths : none }); });
cmd("fxClear", "Remove All Effects", "", function () { sel().forEach(function (n) { delete n.fx; touch(n); }); commit(T("Remove All Effects")); }, { off: function () { return none() || !sel().some(function (n) { return n.fx && n.fx.length; }); } });
cmd("fxAgain", "Apply Last Effect", "Ctrl+Shift+E", function () { const e = app.lastEffect; sel().forEach(function (n) { n.fx = (n.fx || []).concat([Object.assign({ type: e.type, on: 1 }, e.v)]); touch(n); }); commit(T(EFFECTS[e.type].name)); }, { off: function () { return none() || !app.lastEffect; } });

/* ---------- image trace ---------- */

cmd("trace", "Image Trace...", "", async function () {
    const img = selLeaves().find(function (n) { return n.type === "image"; });
    busy(T("Reading the picture..."));
    let px2;
    try { px2 = await imagePixels(img.href, 700); } finally { busy(); }
    traceDialog(img, px2);
}, { off: function () { return none() || !selLeaves().some(function (n) { return n.type === "image"; }); } });

function traceDialog(img, small) {
    let v = Object.assign({ mode: "mono", level: 128, colors: 6, err: 0.8, corner: 50, min: 10, noWhite: false, name: "Default" }, TRACE.Default), g = null, timer = 0;
    const info = el("p.note", ""), box = el("div.form"), d = doc(), at = img._p, wasHidden = img.hidden;
    const nodes = function (pix, o) {
        const m = mul(img.m, [img.w / pix.width, 0, 0, img.h / pix.height, 0, 0]);
        return traceImage(pix, o).map(function (r) { return make(d, "path", { subs: mapSubs(m, r.subs), rule: "nonzero", fill: solid(r.c), stroke: null, sw: 1 }); });
    };
    const clear = function () { if (g) { detach(g); g = null; } if (wasHidden) { img.hidden = wasHidden; } else { delete img.hidden; } touch(img); };
    const show = function () {
        clear();
        const l = nodes(small, v);
        if (l.length) { g = make(d, "group", { children: l }); insert(at, g, at.children.indexOf(img) + 1); img.hidden = 1; touch(img); }
        info.textContent = T("Paths: %1, anchor points: %2, colors: %3", l.reduce(function (s, n) { return s + n.subs.length; }, 0), l.reduce(function (s, n) { return s + n.subs.reduce(function (x, q) { return x + q.pts.length; }, 0); }, 0), new Set(l.map(function (n) { return n.fill.c; })).size);
        live();
    };
    const later = function () { clearTimeout(timer); timer = setTimeout(show, 150); };
    const row = function (label, c, hide) { const r = el("div.form-row", el("span.form-label", label), c); if (hide) { r.style.display = "none"; } return r; };
    const range = function (key, a, b, s) { const out = el("span.range-value", fmt(v[key], 1)), i = el("input.slider", { type: "range", min: String(a), max: String(b), step: String(s), oninput: function () { v[key] = parseFloat(this.value); out.textContent = fmt(v[key], 1); later(); } }); i.value = v[key]; return el("span.range", i, out); };
    const fill = function () {
        while (box.firstChild) { box.removeChild(box.firstChild); }
        [row(T("Preset"), select([["", T("Custom")]].concat(Object.keys(TRACE).map(function (k) { return [k, T(k)]; })), v.name || "", function (k) { if (TRACE[k]) { v = Object.assign({ level: 128, colors: 6, err: 0.8, corner: 50, min: 10, noWhite: v.noWhite }, TRACE[k], { name: k }); fill(); later(); } })),
            row(T("Mode"), select([["mono", T("Black and White")], ["gray", T("Grayscale")], ["color", T("Color")]], v.mode, function (m) { v.mode = m; v.name = ""; if (!v.colors) { v.colors = 6; } fill(); later(); })),
            row(T("Threshold"), range("level", 1, 255, 1), v.mode !== "mono"), row(T("Colors"), range("colors", 2, 48, 1), v.mode === "mono"), row(T("Paths"), range("err", 0.3, 4, 0.1)), row(T("Corners"), range("corner", 20, 120, 1)), row(T("Noise"), range("min", 1, 200, 1)),
            el("div.form-row", el("span"), el("label.check", el("input", { type: "checkbox", checked: !!v.noWhite, onchange: function () { v.noWhite = this.checked; later(); } }), el("span", T("Ignore White")))), info].forEach(function (e) { box.appendChild(e); });
    };
    fill();
    dialog({
        title: T("Image Trace"), body: box, cancel: function () { clearTimeout(timer); clear(); live(); },
        buttons: [{ label: T("Cancel"), cancel: true }, {
            label: T("Trace"), main: true, run: async function () {
                clearTimeout(timer);
                busy(T("Tracing..."));
                // the final tracing uses more pixels than the preview
                const pix = await imagePixels(img.href, 1600);
                await new Promise(function (r) { setTimeout(r, 30); });
                try {
                    const k = pix.width / small.width, l = nodes(pix, Object.assign({}, v, { err: v.err * Math.sqrt(k), min: v.min * k }));
                    clear();
                    if (!l.length) { message(T("Image Trace"), T("Nothing was found to trace. Try another threshold.")); return; }
                    const r = make(d, "group", { children: l, name: T("Image Trace") });
                    insert(at, r, at.children.indexOf(img) + 1);
                    detach(img);
                    setSel([r]);
                    commit(T("Image Trace"));
                } finally { busy(); }
            }
        }]
    });
    show();
}

/* ---------- view ---------- */

cmd("outline", "Outline", "Ctrl+Y", function () { app.tab.outline = !app.tab.outline; redraw(); }, { off: noDoc, on: function () { return !!app.tab && app.tab.outline; } });
cmd("zoomIn", "Zoom In", "Ctrl+=", function () { zoomStep(1); }, { off: noDoc, typing: 1 });
cmd("zoomOut", "Zoom Out", "Ctrl+-", function () { zoomStep(-1); }, { off: noDoc, typing: 1 });
cmd("fitBoard", "Fit Artboard in Window", "Ctrl+0", function () { fitBoard(); }, { off: noDoc, typing: 1 });
cmd("fitAll", "Fit All in Window", "Ctrl+Alt+0", fitAll, { off: noDoc, typing: 1 });
cmd("fitSel", "Fit Selection in Window", "", function () { fitBox(boundsOf(sel(), true)); }, { off: none });
cmd("zoom1", "Actual Size", "Ctrl+1", function () { zoomTo(1); }, { off: noDoc, typing: 1 });
function flag(id, label, key, name) { cmd(id, label, key, function () { pref(name, !app.prefs[name]); redraw(); }, { off: noDoc, on: function () { return !!app.prefs[name]; }, typing: 1 }); }
flag("edges", "Show Edges", "Ctrl+H", "edges");
flag("boards", "Show Artboards", "Ctrl+Shift+H", "artboards");
flag("rulers", "Show Rulers", "Ctrl+R", "rulers");
flag("bbox", "Show Bounding Box", "Ctrl+Shift+B", "box");
flag("check", "Show Transparency Grid", "Ctrl+Shift+D", "transGrid");
flag("guides", "Show Guides", "Ctrl+;", "guides");
flag("lockGuides", "Lock Guides", "Ctrl+Alt+;", "lockGuides");
flag("smart", "Smart Guides", "Ctrl+U", "smart");
flag("grid", "Show Grid", "Ctrl+'", "grid");
flag("snapGrid", "Snap to Grid", "Ctrl+Shift+'", "snapGrid");
flag("snapPoint", "Snap to Point", "Ctrl+Alt+'", "snapPoint");
flag("previewBounds", "Use Preview Bounds", "", "previewBounds");
cmd("makeGuides", "Make Guides", "Ctrl+5", function () {
    sel().forEach(function (n) { const b = bounds(n); if (!boxOk(b)) { return; } if (b.x1 - b.x0 < 1e-6) { doc().guides.push({ v: 1, at: b.x0 }); } else if (b.y1 - b.y0 < 1e-6) { doc().guides.push({ v: 0, at: b.y0 }); } else { doc().guides.push({ v: 1, at: b.x0 }, { v: 1, at: b.x1 }, { v: 0, at: b.y0 }, { v: 0, at: b.y1 }); } });
    sel().forEach(remove);
    setSel([]);
    commit(T("Make Guides"));
}, { off: none });
cmd("clearGuides", "Clear Guides", "", function () { doc().guides = []; commit(T("Clear Guides")); }, { off: function () { return !app.tab || !doc().guides.length; } });

/* ---------- layers and artboards ---------- */

cmd("newLayer", "New Layer", "Ctrl+L", function () { const at = app.tab.layer && app.tab.layer._p === doc().root ? doc().root.children.indexOf(app.tab.layer) + 1 : undefined; app.tab.layer = addLayer(doc(), undefined, at); commit(T("New Layer")); emit("sel"); }, { off: noDoc });
cmd("newBoard", "New Artboard", "", addBoard, { off: noDoc });
cmd("delBoard", "Delete Artboard", "", function () { removeBoard(app.tab.board); }, { off: function () { return !app.tab || doc().artboards.length < 2; } });
cmd("fitBoardArt", "Fit to Artwork Bounds", "", function () { fitArt(boundsOf(doc().root.children, true)); }, { off: noDoc });
cmd("fitBoardSel", "Fit to Selected Art", "", function () { fitArt(boundsOf(sel(), true)); }, { off: none });
function fitArt(b) { if (!boxOk(b)) { return; } Object.assign(doc().artboards[app.tab.board], { x: b.x0, y: b.y0, w: Math.max(1, b.x1 - b.x0), h: Math.max(1, b.y1 - b.y0) }); commit(T("Edit Artboard")); emit("board"); }
cmd("arrangeBoards", "Rearrange Artboards...", "", function () {
    form(T("Rearrange Artboards"), [{ key: "cols", label: T("Columns"), value: Math.ceil(Math.sqrt(doc().artboards.length)), min: 1, max: 100 }, { key: "gap", label: T("Spacing"), type: "len", value: 20, min: 0 }], function (v) {
        const l = doc().artboards, K = Math.round(v.cols), items = l.map(function (a) { return doc().root.children.reduce(function (r, y) { return r.concat(y.children.filter(function (n) { const b = bounds(n), x = (b.x0 + b.x1) / 2, yy = (b.y0 + b.y1) / 2; return boxOk(b) && x >= a.x && x <= a.x + a.w && yy >= a.y && yy <= a.y + a.h; })); }, []); });
        let x = l[0].x, y = l[0].y, high = 0;
        const left = x;
        l.forEach(function (a, i) { if (i && i % K === 0) { x = left; y += high + v.gap; high = 0; } const dx = x - a.x, dy = y - a.y; items[i].forEach(function (n) { transform(n, translate(dx, dy)); }); a.x = x; a.y = y; x += a.w + v.gap; high = Math.max(high, a.h); });
        commit(T("Rearrange Artboards"));
        fitAll();
    });
}, { off: noDoc });

cmd("tool_select", "Selection Tool", "", function () { setTool("select"); });
