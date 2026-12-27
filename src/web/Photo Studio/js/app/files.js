/*
    Photo Studio - documents in ArozOS folders and on the device: new, open,
    place, save, recovery copies, the clipboard and closing

    A tab's file is { path, name, kind, saved, notes, parent }. path is empty
    until the document has a place in an ArozOS folder; saved are the options
    it was last written with; parent = { tab, id } for the contents of a
    smart object, which are saved back into their document.
*/

import { app, emit, on, addTab, setTab, dropTab, T, keepPrefs, now, commit } from "./state.js";
import { el, form, dialog, message, toast, busy, working, select, numField, fmt, check, perUnit, UNITS, slider, well, breathe } from "./ui.js";
import { stage, fit, viewBox, zoom } from "./stage.js";
import { readImage, writeImage, rasterOf, kindOf, extOf, baseOf, mimeOf, has, RAW, toCanvas, blobOf, isClear, fromBlob } from "./images.js";
import { readPSD } from "../io/psd.js";
import { writePSD, join, guid } from "../io/psdwrite.js";
import { readORA, writeORA } from "../io/ora.js";
import { Raster } from "../core/raster.js";
import { resizeRect } from "../core/transform.js";
import { layer, document as makeDoc, put, walk, extent } from "../core/model.js";
import { toSRGB, wide } from "../core/icc.js";
import { canvasBox, picture, seen, merged, copyPixels, paste, newContents, stop, addIn, flattenIn } from "./ops.js";
import { prepare, setSmartPicture } from "./render.js";
import { grow, meet, outer } from "../core/raster.js";
import { run } from "./commands.js";

/* ---------- formats ---------- */

export const FORMATS = {
    psd: { label: "Photo Studio Document", ext: ".psd", also: [], layers: true }, psb: { label: "Large Document", ext: ".psb", also: [], layers: true },
    png: { label: "PNG", ext: ".png", also: [] }, jpeg: { label: "JPEG", ext: ".jpg", also: [".jpeg", ".jpe", ".jfif"] }, webp: { label: "WebP", ext: ".webp", also: [] }, avif: { label: "AVIF", ext: ".avif", also: [] },
    tiff: { label: "TIFF", ext: ".tif", also: [".tiff"] }, gif: { label: "GIF", ext: ".gif", also: [] }, bmp: { label: "BMP", ext: ".bmp", also: [".dib"] }, ora: { label: "OpenRaster", ext: ".ora", also: [], layers: true }
};
export function writable() { return Object.keys(FORMATS).filter(function (k) { return !(k in has) || has[k]; }); }
export function kindFor(name) { const e = extOf(name); return writable().find(function (k) { return FORMATS[k].ext === e || FORMATS[k].also.includes(e); }) || null; }
const OPEN_EXT = [".psd", ".psb", ".ora", ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".webp", ".avif", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".svg", ".ico", ".tga"].concat(RAW);

/* ---------- ArozOS ---------- */

export function inAroz() { return typeof ao_module_openFileSelector === "function" && app.server; }
export function dirOf(p) { return String(p).replace(/[^/]*$/, ""); }
export async function fetchFile(path, shown) {
    // the real file; shown: how the server shows it (HEIC as JPEG)
    const r = await fetch((shown ? "../media/?file=" : "../media/download/?file=") + encodeURIComponent(path) + "&t=" + Date.now(), { credentials: "same-origin" });
    if (!r.ok) { throw new Error(r.status === 404 ? "The file was not found" : r.status === 401 || r.status === 403 ? "You may not read this file" : "The file could not be read"); }
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.length < 1000 && /json/.test(r.headers.get("content-type") || "")) {
        let e = "";
        try { e = String(JSON.parse(new TextDecoder().decode(b)).error || ""); } catch (x) { e = ""; }
        if (e) { throw new Error(/not exist|not found/i.test(e) ? "The file was not found" : /denied/i.test(e) ? "You may not read this file" : "The file could not be read"); }
    }
    return b;
}
export function pick(type, many, o) { return new Promise(function (ok) { const from = app.tab && app.tab.file.path ? dirOf(app.tab.file.path) : app.prefs.lastDir || "user:/Desktop"; ao_module_openFileSelector(function (l) { ok(Array.isArray(l) ? l : []); }, from, type, many, Object.assign({ path_memory_key: "document" }, o)); }); }
export function upload(bytes, path, name, mime, progress) {
    return new Promise(function (ok, bad) {
        ao_module_uploadFile(new File(Array.isArray(bytes) ? bytes : [bytes], name, { type: mime }), dirOf(path), function (text) {
            // refusals can come back as a normal answer
            let r = null;
            try { r = JSON.parse(text); } catch (e) { r = null; }
            if (r && r.error) { bad(new Error(r.error)); } else { ok(); }
        }, function (p) { if (progress) { progress(p / 100); } }, function (s) { bad(new Error(s === 401 || s === 403 ? "You may not write to this folder" : T("The upload failed (HTTP %1)", s))); });
    });
}
export function agi(script, data) { return new Promise(function (ok, bad) { ao_module_agirun("Photo Studio/backend/" + script, data, function (r) { if (typeof r === "string") { try { r = JSON.parse(r); } catch (e) { bad(new Error("The server gave no answer")); return; } } if (r && r.error) { bad(new Error(r.error)); } else { ok(r); } }, function () { bad(new Error("The server gave no answer")); }, 60000); }); }
export function download(bytes, name, mime) { const u = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob(Array.isArray(bytes) ? bytes : [bytes], { type: mime })), a = el("a", { href: u, download: name }); document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 60000); }
export function devicePick(ext, many) { return new Promise(function (ok) { const i = el("input", { type: "file", accept: ext.join(",") }); i.multiple = !!many; i.onchange = function () { ok(Array.from(i.files)); }; i.click(); }); }
// files of some kinds, from ArozOS or the device: [{ name, bytes }]
export async function pickFiles(ext, many, key) {
    if (inAroz()) { const out = []; for (const f of await pick("file", many, { filter: ext.map(function (e) { return e.slice(1); }), path_memory_key: key || "document" })) { out.push({ name: f.filename, path: f.filepath, bytes: await fetchFile(f.filepath) }); } return out; }
    const out = [];
    for (const f of await devicePick(ext, many)) { out.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }); }
    return out;
}
export async function pickFile(ext, key) { return (await pickFiles(ext, false, key))[0] || null; }
// asks for a place and writes a finished file there; on the device it is a download
export async function saveBytes(bytes, name, ext) {
    if (!inAroz()) { download(bytes, name); return true; }
    const f = (await pick("new", false, { defaultName: name, filter: [ext.replace(/^\./, "")], path_memory_key: "export" }))[0];
    if (!f) { return false; }
    const path = f.filepath.toLowerCase().endsWith(ext) ? f.filepath : f.filepath + ext;
    busy(T("Saving..."), null);
    try { await upload(bytes, path, path.split("/").pop(), "application/octet-stream"); } finally { busy(); }
    toast(T("Saved: %1", path.split("/").pop()));
    return true;
}

/* ---------- open ---------- */

export function freeTitle(n) { const l = app.tabs.map(function (t) { return baseOf(t.file.name); }); let k = 1; while (l.includes(n + "-" + k)) { k++; } return n + "-" + k; }
function recent(path, name) { app.prefs.recent = [{ path: path, name: name }].concat((app.prefs.recent || []).filter(function (r) { return r.path !== path; })).slice(0, 20); app.prefs.lastDir = dirOf(path); keepPrefs(); emit("file"); }
function failed(name, e) { busy(); if (e && e.quiet) { return; } console.error(e); message(T("Open"), T("\u201C%1\u201D could not be opened.", name) + " " + T(e && e.message || "")); }

// a flat picture as a document
export function docOf(p, name) {
    const r = rasterOf(p), clear = isClear(p), l = layer("pixel", { name: clear ? T("Layer 0") : T("Background"), r: clear ? r.trim() : r });
    if (!clear) { l.bg = true; }
    void name;
    return makeDoc({ w: p.w, h: p.h, dpi: p.dpi || 72, max: p.max, mode: p.gray ? "gray" : undefined, layers: [l], active: [l.id] });
}
// what a PSD file had that could not be taken over as it is
function told(l) { const o = new Set(); l.forEach(function (n) { if (n === "damaged") { o.add("Parts of the file are damaged and were left out."); } else if (n === "deep") { o.add("32 bit samples were converted to 16 bit."); } else if (n === "mode:cmyk") { o.add("The CMYK colors were converted to RGB."); } else if (/^mode:/.test(n)) { o.add("The colors were converted to RGB."); } else { console.warn("psd", n); o.add("Some layer settings could not be read; those layers are shown as pixels."); } }); return Array.from(o); }
// any file as { st, notes, kind } ; null when the user stopped
export async function readAny(b, name, path) {
    const k = kindOf(b, name);
    if (k === "psd") { const r = await readPSD(b); return { st: await prepare(r.st), notes: told(r.notes), kind: r.st.file && r.st.file.big ? "psb" : "psd", comp: r.comp }; }
    if (k === "ora") { return { st: await readORA(b), notes: [], kind: "ora" }; }
    if (k === "raw") {
        busy();
        const p = await app.develop(b, name, path);
        return p ? { st: docOf(p, name), notes: [], kind: "raw" } : null;
    }
    if (!k) { throw new Error("This kind of file is not supported"); }
    const p = await readImage(b, name, { path: path, size: svgSize, shown: async function () { return new Blob([await fetchFile(path, true)], { type: "image/jpeg" }); } });
    return { st: docOf(p, name), notes: p.notes, kind: k };
}
function svgSize(w, h) { busy(); return new Promise(function (ok) { let going = false; form(T("Rasterize SVG"), [{ key: "w", label: T("Width:"), value: Math.round(w), min: 1, max: 30000, unit: "px" }, { key: "h", label: T("Height:"), value: Math.round(h), min: 1, max: 30000, unit: "px" }, { key: "keep", label: T("Constrain Proportions"), type: "check", value: true }], function (v) { ok([v.w, v.h]); }, { cancel: function () { ok(null); }, sync: function (v, c, k) { if (going || !v.keep || !k) { return; } going = true; if (k === "w") { v.h = Math.max(1, Math.round(v.w * h / w)); c.h.set(v.h); } else if (k === "h") { v.w = Math.max(1, Math.round(v.h * w / h)); c.w.set(v.w); } going = false; } }); }); }
export async function openBytes(b, name, path) {
    busy(T("Opening %1...", name));
    await breathe();
    try {
        const r = await readAny(b, name, path);
        busy();
        if (!r) { return null; }
        const t = addTab(r.st, { path: path || "", name: name, kind: r.kind, notes: r.notes });
        t.hist.saved = t.hist.items[t.hist.at];
        if (path) { recent(path, name); }
        if (r.notes && r.notes.length) { toast(r.notes.map(function (n) { return T(n); }).join(" ")); }
        emit("file");
        return t;
    } catch (e) { failed(name, e); return null; }
}
export async function openPath(path, name) {
    name = name || String(path).replace(/^.*\//, "");
    const t = app.tabs.find(function (q) { return q.file.path === path; });
    if (t) { setTab(t); return t; }
    busy(T("Opening %1...", name));
    let b;
    try { b = await fetchFile(path); } catch (e) { if (/not found/.test(e.message)) { app.prefs.recent = app.prefs.recent.filter(function (r) { return r.path !== path; }); keepPrefs(); emit("file"); } failed(name, e); return null; }
    return openBytes(b, name, path);
}
export async function openFile(f) { let b; try { b = new Uint8Array(await f.arrayBuffer()); } catch (e) { failed(f.name, e); return null; } return openBytes(await heic(b, f.name), f.name); }
// a HEIC file from the device: the browser may not know it, the server does
async function heic(b, name) {
    if (kindOf(b, name) !== "heic") { return b; }
    try { await fromBlob(new Blob([b], { type: "image/heic" })); return b; } catch (e) { if (!inAroz()) { return b; } }
    const tmp = "photostudio-" + Date.now() + extOf(name);
    busy(T("Opening %1...", name));
    try { await upload(b, "tmp:/" + tmp, tmp, "image/heic"); const j = await fetchFile("tmp:/" + tmp, true); agi("files.js", { action: "drop", path: "tmp:/" + tmp }).catch(function () { }); return j; } catch (e) { return b; } finally { busy(); }
}
export async function open() {
    if (!inAroz()) { openDevice(); return; }
    for (const f of await pick("file", true, { filter: OPEN_EXT.map(function (e) { return e.slice(1); }) })) { await openPath(f.filepath, f.filename); }
}
export async function openDevice() { for (const f of await devicePick(OPEN_EXT, true)) { await openFile(f); } }
// Open As Smart Object
export async function openSmart() { for (const f of await pickFiles(OPEN_EXT, false)) { const s = await smartOf(f.bytes, f.name, f.path); if (!s) { return; } const l = layer("smart", { name: baseOf(f.name), r: s.r, smart: { id: s.id, q: [[0, 0], [s.w, 0], [s.w, s.h], [0, s.h]], w: s.w, h: s.h, res: s.dpi } }), st = makeDoc({ w: s.w, h: s.h, dpi: s.dpi, max: s.r.max, layers: [l], active: [l.id], file: { mode: "rgb", res: [], blocks: [], pats: {}, links: { [s.id]: s.link } } }); addTab(st, { name: baseOf(f.name) + ".psd" }); } }

/* ---------- place ---------- */

// a file as the contents of a smart object
export async function smartOf(b, name, path) {
    busy(T("Placing %1...", name));
    try {
        let k = kindOf(b, name), pic, data = b, type = { png: "png ", jpeg: "JPEG", tiff: "TIFF", gif: "GIFf", psd: "8BPS" }[k], dpi = 72;
        if (k === "heic") { b = await heic(b, name); k = kindOf(b, name); data = b; type = k === "jpeg" ? "JPEG" : null; }
        const r = await readAny(b, name, path);
        busy(T("Placing %1...", name));
        if (!r) { return null; }
        pic = merged(r.st, canvasBox(r.st)); dpi = r.st.dpi;
        // formats that other programs do not know inside of a document become PNG
        if (!type) { data = await writeImage({ w: r.st.w, h: r.st.h, max: r.st.max, d: pic.readRect(0, 0, r.st.w, r.st.h) }, "png", { dpi: dpi }); type = "png "; name = baseOf(name) + ".png"; }
        const id = guid();
        setSmartPicture(id, pic, r.st.w, r.st.h);
        return { id: id, r: pic, w: r.st.w, h: r.st.h, dpi: dpi, link: { id: id, name: name, type: type, raw: null, data: data } };
    } finally { busy(); }
}
export async function place(b, name, path, at) {
    const st = now();
    if (!st) { return openBytes(b, name, path); }
    try {
        const s = await smartOf(b, name, path);
        if (!s || now() !== st) { return null; }
        const k = Math.min(1, st.w / s.w, st.h / s.h), w = s.w * k, h = s.h * k, x = at ? at[0] - w / 2 : (st.w - w) / 2, y = at ? at[1] - h / 2 : (st.h - h) / 2, file = st.file || { mode: "rgb", res: [], blocks: [], pats: {}, links: {} };
        const base = layer("smart", { name: baseOf(name), r: s.r.toMax(st.max), smart: { id: s.id, q: [[0, 0], [s.w, 0], [s.w, s.h], [0, s.h]], w: s.w, h: s.h, res: s.dpi } });
        const { transformLayer } = await import("./render.js"), l = transformLayer(base, [k, 0, x, 0, k, y, 0, 0, 1], st, {});
        commit("Place", put(addIn(st, l), { sel: null, file: Object.assign({}, file, { links: Object.assign({}, file.links, { [s.id]: s.link }) }) }));
        run("freeTransform", { place: true });
        return l;
    } catch (e) { failed(name, e); return null; }
}
export async function placeDialog() { for (const f of await pickFiles(OPEN_EXT, false)) { await place(f.bytes, f.name, f.path); } }

/* ---------- smart objects in a tab of their own ---------- */

export async function editSmart(l) {
    const t = app.tab, st = now(), f = st.file && st.file.links && st.file.links[l.smart.id];
    if (!f || !f.data) { stop("The contents of this smart object are not in the document."); }
    const was = app.tabs.find(function (q) { return q.file.parent && q.file.parent.tab === t && q.file.parent.id === l.smart.id; });
    if (was) { setTab(was); return; }
    const n = await openBytes(f.data, /\.[a-z0-9]+$/i.test(f.name || "") ? f.name : (l.name || "smart") + ".psb");
    if (n) { n.file.parent = { tab: t, id: l.smart.id }; if (!app.prefs.smartTold) { app.prefs.smartTold = true; toast(T("Save the contents (Ctrl+S) to update the document they belong to.")); } }
}
async function saveSmart(t) {
    const p = t.file.parent, st = t.hist.st;
    if (!app.tabs.includes(p.tab)) { t.file.parent = null; return saveAs(); }
    return working(T("Updating the smart object..."), async function () {
        const pic = merged(st, canvasBox(st)), k = t.file.kind, flat1 = flat(st) && ["png", "jpeg"].includes(k), d = { w: st.w, h: st.h, max: st.max, d: pic.readRect(0, 0, st.w, st.h) };
        const data = flat1 ? await writeImage(d, k, { q: 95, dpi: st.dpi }) : join(await writePSD(st, { comp: d.d, big: true })), type = flat1 ? (k === "png" ? "png " : "JPEG") : "8BPB", name = flat1 ? t.file.name : baseOf(t.file.name) + ".psb";
        const q = p.tab, s = newContents(q.hist.st, p.id, { name: name, type: type, data: data }, { r: pic, w: st.w, h: st.h });
        const cur = app.tab;
        app.tab = q;
        commit("Edit Contents", s);
        app.tab = cur;
        t.file.kind = flat1 ? k : "psb"; t.file.name = name;
        markSaved(t);
        return true;
    });
}
export async function replaceContents(l) { for (const f of await pickFiles(OPEN_EXT, false)) { const s = await smartOf(f.bytes, f.name, f.path); if (s) { const st = now(), id = l.smart.id; commit("Replace Contents", newContents(put(st, {}), id, s.link, { r: s.r, w: s.w, h: s.h })); } } }
export async function exportContents(l) { const f = now().file && now().file.links[l.smart.id]; if (!f || !f.data) { stop("The contents of this smart object are not in the document."); } const e = extOf(f.name) || { "8BPB": ".psb", "8BPS": ".psd", "png ": ".png", JPEG: ".jpg" }[f.type] || ".dat", name = baseOf(f.name || l.name) + e; if (inAroz()) { const q = await pick("new", false, { defaultName: name }); if (q.length) { await working(T("Saving..."), function () { return upload(f.data, q[0].filepath, q[0].filename, "application/octet-stream"); }); toast(T("Saved %1", q[0].filename)); } } else { download(f.data, name); } }

/* ---------- save ---------- */

export function sure(title, text, yes) { return new Promise(function (ok) { dialog({ title: title, body: el("p", text), calm: true, cancel: function () { ok(false); }, buttons: [{ label: yes, main: true, run: function () { ok(true); } }, { label: T("Cancel"), cancel: true }] }); }); }

function markSaved(t) { t.hist.saved = t.hist.items[t.hist.at]; t.saved = t.hist.saved; recovery.remove(t); emit("file"); emit("doc", { soft: true }); }
// nothing a flat file would lose
export function flat(st) { const l = st.layers[0]; return st.layers.length === 1 && l.kind === "pixel" && !l.mask && !l.vmask && !l.fx && l.op === 1 && (l.fo === undefined || l.fo === 1) && l.on && !st.channels.length && !st.paths.some(function (p) { return !p.work; }); }
export function small(st, d, n) { const k = Math.min(1, n / Math.max(st.w, st.h)), w = Math.max(1, Math.round(st.w * k)), h = Math.max(1, Math.round(st.h * k)); return { w: w, h: h, max: st.max, d: k < 1 ? resizeRect(d, st.w, st.h, w, h, 4, st.max, "bilinear") : d }; }
export async function thumbOf(st, d) { const s = small(st, d, 160), b = await blobOf(toCanvas(Object.assign({}, s, { d: flat3(s) })), "image/jpeg", 0.85); return { w: s.w, h: s.h, d: new Uint8Array(await b.arrayBuffer()) }; }
function flat3(p) { const d = p.d.slice(), k = p.max; for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; for (let c = 0; c < 3; c++) { d[i + c] = (d[i + c] * a + k * (k - a)) / k; } d[i + 3] = k; } return d; }
export async function bytesOf(st, kind, o) {
    const r = canvasBox(st), d = (kind === "psd" || kind === "psb" ? picture : seen)(st, r), p = { w: st.w, h: st.h, max: st.max, d: d };
    if (kind === "psd" || kind === "psb") { const big = kind === "psb" || st.w > 30000 || st.h > 30000; return { parts: await writePSD(st, { comp: d, thumb: await thumbOf(st, d), big: big }), kind: big ? "psb" : "psd" }; }
    if (kind === "ora") {
        const w = await writeORA(st, p, small(st, d, 256), function (l) { const e = extent(l) || { x: 0, y: 0, w: 1, h: 1 }, b = meet(outer(e), grow(r, Math.max(st.w, st.h))) || { x: 0, y: 0, w: 1, h: 1 }; return { w: b.w, h: b.h, x: b.x, y: b.y, max: st.max, d: seen(put(st, { layers: [Object.assign({}, l, { op: 1, mode: "norm", on: true, clip: false })] }), b) }; });
        return { parts: [w.data], kind: kind, note: w.lost ? "OpenRaster keeps layers as pixels only. Save as PSD to keep everything editable." : "" };
    }
    return { parts: [await writeImage(p, kind, Object.assign({ dpi: st.dpi, gray: st.mode === "gray" }, o))], kind: kind };
}
let writing = null;
export async function write(t, q) {
    if (writing) { await writing.catch(function () { }); }
    const item = t.hist.saving = t.hist.items[t.hist.at];
    writing = (async function () {
        busy(T("Saving %1...", q.name));
        await breathe();
        const r = await bytesOf(item.st, q.kind, q.opts);
        if (r.kind !== q.kind) { q.kind = r.kind; q.name = baseOf(q.name) + FORMATS[r.kind].ext; if (q.path) { q.path = dirOf(q.path) + q.name; } }
        if (q.path) { await upload(r.parts, q.path, q.name, mimeOf(q.kind), function (p) { busy(T("Saving %1...", q.name), p); }); } else { download(r.parts, q.name, mimeOf(q.kind)); }
        if (!q.copy) {
            Object.assign(t.file, { path: q.path || "", name: q.name, kind: q.kind, saved: q.opts || {} });
            // choosing another layer meanwhile puts a new item in its place
            t.hist.saved = t.saved = t.hist.saving;
            recovery.remove(t);
        }
        if (q.path) { recent(q.path, q.name); }
        if (r.note) { toast(T(r.note)); }
        emit("file");
        return true;
    })();
    try { return await writing; } catch (e) { busy(); if (!(e && e.quiet)) { console.error(e); message(T("Save"), T("\u201C%1\u201D could not be saved.", q.name) + " " + T(e.message || "")); } return false; } finally { busy(); writing = null; }
}
export async function save() {
    const t = app.tab;
    if (!t) { return false; }
    if (t.file.parent) { return saveSmart(t); }
    const k = t.file.path ? kindFor(t.file.name) : null, st = now();
    if (!k || (!FORMATS[k].layers && !flat(st))) { return saveAs(); }
    if (!t.hist.dirty && t.saved) { return true; }
    let o = t.file.saved;
    if (!o && !FORMATS[k].layers) { o = await options(k, st); if (!o) { return false; } }
    return write(t, { path: t.file.path, name: t.file.name, kind: k, opts: o });
}
const clean = function (n) { return String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim(); };
export function saveAs(copy) {
    const t = app.tab;
    if (!t) { return Promise.resolve(false); }
    const st = now(), was = kindFor(t.file.name), kind0 = was && (FORMATS[was].layers || flat(st)) ? was : "psd", list = writable();
    return new Promise(function (ok) {
        let dir = t.file.path ? dirOf(t.file.path) : app.prefs.lastDir || "user:/Desktop/", kind = kind0;
        const name = el("input.field.wide", { type: "text", value: baseOf(t.file.name) + (copy ? " " + T("copy") : ""), spellcheck: "false" }), where = el("span.path", dir), warn = el("p.note"), as = check(T("As a Copy"), !!copy, function () { });
        const fresh = function () { warn.textContent = FORMATS[kind].layers ? (kind === "ora" ? T("Text, shapes, masks and effects are stored as pixels.") : "") : flat(st) ? "" : T("The file will be saved without layers. The document stays open with its layers."); if (!FORMATS[kind].layers && !flat(st)) { as.set(true); } };
        const fmt1 = select(list.map(function (k) { return [k, T(FORMATS[k].label) + " (*" + FORMATS[k].ext.toUpperCase() + ")"]; }), kind, function (v) { kind = v; fresh(); });
        const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
        dialog({
            title: T("Save As"), cls: "save", cancel: function () { ok(false); },
            body: el("div.form", row(T("File name:"), name), row(T("Format:"), fmt1), inAroz() ? row(T("Save in:"), where, el("button.btn.small", { type: "button", onclick: async function () { const l = await pick("folder", false); if (l.length) { dir = l[0].filepath.replace(/\/?$/, "/"); where.textContent = dir; } } }, T("Browse..."))) : null, el("div.form-row.solo", as), warn),
            buttons: [{ label: T("Save"), main: true, run: async function () {
                const n = clean(name.value), copy1 = as.box.checked;
                if (!n) { return false; }
                const full = (kindFor(n) === kind ? n : n + FORMATS[kind].ext), path = inAroz() ? dir + full : "";
                if (path && path !== t.file.path && await agi("files.js", { action: "exists", path: path }).then(function (r) { return r.exists; }, function () { return false; })) {
                    if (!await sure(T("Save As"), T("\u201C%1\u201D already exists. Do you want to replace it?", full), T("Replace"))) { return false; }
                }
                setTimeout(async function () { let o = {}; if (!FORMATS[kind].layers) { o = await options(kind, st); if (!o) { ok(false); return; } } ok(await write(t, { path: path, name: full, kind: kind, opts: o, copy: copy1 })); }, 0);
                return true;
            } }, { label: T("Cancel"), cancel: true }]
        });
        fresh();
    });
}
// what a format wants to know
export function options(kind, st) {
    const p = app.prefs, done = function (title, f, get) { return new Promise(function (ok) { form(title, f, function (v) { keepPrefs(); ok(get(v)); }, { cancel: function () { ok(null); } }); }); }, matte = { key: "matte", label: T("Matte:"), type: "color", value: [255, 255, 255] };
    const clear = !st.layers[0].bg;
    if (kind === "jpeg") { return done(T("JPEG Options"), [{ key: "q", label: T("Quality:"), type: "slide", value: p.jpegQuality, min: 1, max: 100, unit: "%" }].concat(clear ? [matte] : []), function (v) { p.jpegQuality = v.q; return { q: v.q, matte: v.matte }; }); }
    if (kind === "webp" || kind === "avif") { return done(T("%1 Options", FORMATS[kind].label), [{ key: "q", label: T("Quality:"), type: "slide", value: p.webpQuality, min: 1, max: 100, unit: "%" }, kind === "webp" ? { type: "note", label: T("At 100 % the file is lossless in most browsers.") } : null], function (v) { p.webpQuality = v.q; return { q: v.q }; }); }
    if (kind === "tiff") { return done(T("TIFF Options"), [{ key: "pack", label: T("Image Compression:"), type: "pick", value: "zip", options: [["none", T("None")], ["zip", "ZIP"]] }], function (v) { return { pack: v.pack }; }); }
    if (kind === "gif") { return done(T("Indexed Color"), [{ key: "colors", label: T("Colors:"), value: 256, min: 2, max: 256 }, { key: "dither", label: T("Dither:"), type: "slide", value: 75, min: 0, max: 100, unit: "%" }, { key: "inter", label: T("Interlaced"), type: "check", value: false }], function (v) { return v; }); }
    return Promise.resolve({});
}
export function revert() { const t = app.tab; if (!t) { return; } const i = t.hist.items.indexOf(t.hist.saved); if (i >= 0 || !t.file.path) { const it = t.hist.items[i >= 0 ? i : 0]; commit("Revert", it.st); return; } fetchFile(t.file.path).then(function (b) { return readAny(b, t.file.name, t.file.path); }).then(function (r) { if (r && app.tab === t) { commit("Revert", r.st); t.hist.saved = t.hist.items[t.hist.at]; emit("file"); } }).catch(function (e) { failed(t.file.name, e); }); }

/* ---------- new ---------- */

export const SIZES = {
    "Default Size": [504, 360, 72], "Letter": [2550, 3300, 300], "Legal": [2550, 4200, 300], "Tabloid": [3300, 5100, 300],
    "A3": [3508, 4961, 300], "A4": [2480, 3508, 300], "A5": [1748, 2480, 300], "A6": [1240, 1748, 300], "B5": [2079, 2953, 300],
    "Photo 2 x 3 in": [600, 900, 300], "Photo 4 x 6 in": [1200, 1800, 300], "Photo 5 x 7 in": [1500, 2100, 300], "Photo 8 x 10 in": [2400, 3000, 300],
    "Web 800 x 600": [800, 600, 72], "Web 1280 x 800": [1280, 800, 72], "Web 1440 x 900": [1440, 900, 72], "Web 1920 x 1080": [1920, 1080, 72], "Leaderboard 728 x 90": [728, 90, 72],
    "Phone 1080 x 1920": [1080, 1920, 72], "Phone 1170 x 2532": [1170, 2532, 72], "Tablet 2048 x 2732": [2048, 2732, 72],
    "HDTV 1080p": [1920, 1080, 72], "UHD 4K": [3840, 2160, 72], "Icon 512 x 512": [512, 512, 72]
};
export function newDialog() {
    const p = app.prefs, o = Object.assign({ w: 504, h: 360, dpi: 72, unit: "px", deep: false, gray: false, fill: "white" }, p.newDoc), c = app.clip;
    let preset = "Custom";
    if (c) { preset = "Clipboard"; o.w = c.box.w; o.h = c.box.h; o.unit = "px"; }
    const name = el("input.field.wide", { type: "text", value: freeTitle(T("Untitled")), spellcheck: "false" }), info = el("div.new-size"), units = Object.keys(UNITS).map(function (u) { return [u, T(UNITS[u])]; });
    const per = function () { return perUnit(o.unit, o.dpi); }, dig = function () { return o.unit === "px" ? 0 : 2; };
    let wf, hf;
    const wBox = el("span"), hBox = el("span");
    const fields = function () { wf = numField({ value: o.w / per(), min: 1 / per(), max: 30000 / per(), digits: dig(), width: 76, title: T("Width"), put: function (v) { o.w = Math.max(1, Math.round(v * per())); custom(); } }); hf = numField({ value: o.h / per(), min: 1 / per(), max: 30000 / per(), digits: dig(), width: 76, title: T("Height"), put: function (v) { o.h = Math.max(1, Math.round(v * per())); custom(); } }); wBox.replaceChildren(wf); hBox.replaceChildren(hf); };
    const uSel = [0, 1].map(function () { return select(units, o.unit, function (v) { o.unit = v; uSel.forEach(function (s) { s.set(v); }); fields(); }); });
    const opts = [["Custom", T("Custom")], ["Clipboard", T("Clipboard")]].concat([null], Object.keys(SIZES).map(function (k) { return [k, T(k)]; }), app.tabs.length ? [null] : [], app.tabs.map(function (t) { return ["tab" + t.id, t.file.name]; })), pre = select(opts, preset, function (v) { const t = app.tabs.find(function (q) { return "tab" + q.id === v; }), s = v === "Clipboard" ? (c ? [c.box.w, c.box.h, o.dpi] : null) : t ? [t.hist.st.w, t.hist.st.h, t.hist.st.dpi] : SIZES[v]; if (!s) { return; } o.w = s[0]; o.h = s[1]; o.dpi = s[2]; res.set(o.dpi); fields(); fresh(); });
    const custom = function () { pre.set("Custom"); fresh(); }, fresh = function () { const n = o.w * o.h * (o.gray ? 1 : 3) * (o.deep ? 2 : 1); info.replaceChildren(el("span", T("Image Size:")), el("b", n > 1048576 ? fmt(n / 1048576, 2) + "M" : fmt(n / 1024, 1) + "K")); };
    const res = numField({ value: o.dpi, min: 1, max: 9999, digits: 2, width: 76, title: T("Resolution"), put: function (v) { if (o.unit !== "px") { o.w = Math.round(o.w * v / o.dpi); o.h = Math.round(o.h * v / o.dpi); } o.dpi = v; fresh(); } });
    fields();
    const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
    dialog({
        title: T("New"), side: true, cls: "newdoc", foot: info,
        body: el("div.form", row(T("Name:"), name), row(T("Preset:"), pre), el("i.line"), row(T("Width:"), wBox, uSel[0]), row(T("Height:"), hBox, uSel[1]), row(T("Resolution:"), res, el("span", T("Pixels/Inch"))), row(T("Color Mode:"), select([[false, T("RGB Color")], [true, T("Grayscale")]], !!o.gray, function (v) { o.gray = v; fresh(); }), select([[false, T("8 bit")], [true, T("16 bit")]], !!o.deep, function (v) { o.deep = v; fresh(); })), row(T("Background Contents:"), select([["white", T("White")], ["bg", T("Background Color")], ["clear", T("Transparent")]], o.fill, function (v) { o.fill = v; }))),
        buttons: [{ label: T("OK"), main: true, run: function () { if (o.w * o.h > 4e8) { toast(T("The picture is too large"), true); return false; } p.newDoc = o; keepPrefs(); newDocument(o, clean(name.value) || freeTitle(T("Untitled"))); return true; } }, { label: T("Cancel"), cancel: true }]
    });
    fresh();
}
export function newDocument(o, name) {
    const max = o.deep ? 65535 : 255, k = o.deep ? 257 : 1, r = new Raster(4, max), c = o.fill === "bg" ? app.bg : [255, 255, 255], clear = o.fill === "clear";
    if (!clear) { r.fillRect(0, 0, o.w, o.h, [Math.round(c[0]) * k, Math.round(c[1]) * k, Math.round(c[2]) * k, max]); }
    const l = layer("pixel", { name: clear ? T("Layer 1") : T("Background"), r: r });
    if (!clear) { l.bg = true; }
    const t = addTab(makeDoc({ w: o.w, h: o.h, dpi: o.dpi, max: max, mode: o.gray ? "gray" : undefined, layers: [l], active: [l.id] }), { name: name, kind: "psd" }, "New");
    t.hist.saved = t.hist.items[0];
    emit("file");
    return t;
}
// a picture made here, as a new document that is not saved yet
export function newPicture(p, name) { addTab(docOf(p, name), { name: name, kind: "psd" }, "New"); app.tab.hist.saved = null; emit("file"); return app.tab; }
export function newFrom(st) { const t = app.tab; addTab(put(st, {}), { name: T("%1 copy", baseOf(t.file.name)), kind: "psd" }, "Duplicate State"); app.tab.hist.saved = null; emit("file"); }
export function duplicateDoc() { const t = app.tab, st = now(); if (!t) { return; } form(T("Duplicate Image"), [{ key: "n", label: T("As:"), type: "text", value: T("%1 copy", baseOf(t.file.name)) }, { key: "m", label: T("Duplicate Merged Layers Only"), type: "check", value: false }], function (v) { const s = v.m ? flattenIn(st) : st; addTab(put(s, {}), { name: clean(v.n) || T("%1 copy", baseOf(t.file.name)), kind: "psd" }, "Duplicate Image"); app.tab.hist.saved = null; emit("file"); }); }

/* ---------- close ---------- */

export function closeTab(t, then) {
    t = t || app.tab;
    if (!t) { return; }
    const done = function () { recovery.remove(t); dropTab(t); if (then) { then(); } };
    if (!t.hist.dirty) { done(); return; }
    if (t !== app.tab) { setTab(t); }
    dialog({ title: "Photo Studio", calm: true, body: el("p", T("Save changes to the document \u201C%1\u201D before closing?", t.file.name)), buttons: [{ label: T("Yes"), main: true, run: function () { save().then(function (ok) { if (ok && !t.hist.dirty) { done(); } }); } }, { label: T("No"), run: done }, { label: T("Cancel"), cancel: true }] });
}
app.closeTab = closeTab;
app.closeOthers = function (t) { const next = function () { const o = app.tabs.find(function (q) { return q !== t; }); if (o) { closeTab(o, next); } }; next(); };
export function closeAll(then) { const next = function () { if (app.tabs.length) { closeTab(app.tabs[app.tabs.length - 1], next); } else if (then) { then(); } }; next(); }
export function leave() { closeAll(function () { app.leaving = true; if (typeof ao_module_closeHandler === "function" && app.server) { ao_module_closeHandler(); } else { window.close(); } }); }

/* ---------- recovery ---------- */

const recovery = (function () {
    const act = function (mode, fn) { return new Promise(function (ok, bad) { const r = indexedDB.open("photostudio", 1); r.onupgradeneeded = function () { r.result.createObjectStore("recovery", { keyPath: "key" }); }; r.onerror = function () { bad(r.error); }; r.onsuccess = function () { const x = r.result.transaction("recovery", mode), q = fn(x.objectStore("recovery")); x.oncomplete = function () { r.result.close(); ok(q && q.result); }; x.onerror = x.onabort = function () { r.result.close(); bad(x.error); }; }; }); };
    return {
        put: async function (t) { t.key = t.key || "doc-" + Date.now() + "-" + Math.floor(Math.random() * 1e6); const st = t.hist.st, parts = await writePSD(st, { comp: null, big: true }); return act("readwrite", function (s) { return s.put({ key: t.key, name: t.file.name, path: t.file.path, kind: t.file.kind, time: Date.now(), blob: new Blob(parts) }); }); },
        remove: function (t) { if (t.key) { const k = t.key; t.key = null; act("readwrite", function (s) { return s.delete(k); }).catch(function () { }); } },
        drop: function (k) { return act("readwrite", function (s) { return s.delete(k); }).catch(function () { }); },
        list: function () { return act("readonly", function (s) { return s.getAll(); }).catch(function () { return []; }); }
    };
})();
let copying = false;
on("doc", function (e) { if (!e.live && app.tab) { app.tab.changed = Date.now(); } });
setInterval(async function () {
    if (!app.prefs.autosave || copying || app.busy) { return; }
    const t = app.tabs.find(function (q) { return q.hist.dirty && !q.file.parent && q.changed && q.changed > (q.copied || 0) && Date.now() - (q.copied || q.changed) > Math.max(1, app.prefs.autosaveMinutes) * 60000 && Date.now() - q.changed > 4000; });
    if (!t) { return; }
    copying = true;
    t.copied = Date.now();
    try { await recovery.put(t); } catch (e) { /* private windows may refuse storage */ }
    copying = false;
}, 10000);
addEventListener("beforeunload", function (e) { if (!app.leaving && app.tabs.some(function (t) { return t.hist.dirty; })) { e.preventDefault(); e.returnValue = ""; } });
// other windows answer with the copies of the documents they have open
const others = typeof BroadcastChannel === "function" ? new BroadcastChannel("photostudio") : null, held = new Set();
if (others) { others.onmessage = function (e) { const m = e.data || {}; if (m.ask) { others.postMessage({ keys: app.tabs.map(function (t) { return t.key; }).filter(Boolean) }); } if (Array.isArray(m.keys)) { m.keys.forEach(function (k) { held.add(k); }); } }; }
export async function offerRecovery() {
    if (others) { held.clear(); others.postMessage({ ask: true }); await new Promise(function (r) { setTimeout(r, 300); }); }
    const l = (await recovery.list() || []).filter(function (r) { return !held.has(r.key); }).sort(function (a, b) { return b.time - a.time; });
    if (!l.length) { return; }
    const box = el("div.recovery"), d = dialog({ title: T("Recovered Documents"), calm: true, body: [el("p", T("These documents were not saved when Photo Studio was closed:")), box], buttons: [{ label: T("Later"), main: true }, { label: T("Discard All"), run: function () { l.forEach(function (r) { recovery.drop(r.key); }); } }] });
    l.forEach(function (r) {
        const row = el("div.recovery-row", el("span.grow", r.name, el("small", new Date(r.time).toLocaleString())), el("button.btn.small", { type: "button", onclick: async function () { try { const q = await readPSD(new Uint8Array(await r.blob.arrayBuffer())), t = addTab(await prepare(q.st), { path: r.path, name: r.name, kind: r.kind }); t.hist.saved = null; t.key = r.key; t.changed = Date.now(); emit("file"); } catch (e) { failed(r.name, e); } row.remove(); if (!box.firstChild) { d.close(); } } }, T("Open")));
        box.appendChild(row);
    });
}

/* ---------- clipboard ---------- */

const MARK = "text/x-photo-studio";
let outside = null;
// the picture for other programs, where the browser allows it
async function toSystem() {
    const c = app.clip;
    if (!c || !navigator.clipboard || !navigator.clipboard.write || typeof ClipboardItem === "undefined" || c.box.w * c.box.h > 4e7) { return; }
    try { const b = await blobOf(toCanvas({ w: c.box.w, h: c.box.h, max: c.r.max, d: toSRGB(c.r.readRect(c.box.x, c.box.y, c.box.w, c.box.h), c.r.max, wide(now() && now().icc)) }), "image/png"); await navigator.clipboard.write([new ClipboardItem({ "image/png": b })]); c.out = [c.box.w, c.box.h]; } catch (e) { /* not allowed here */ }
}
const typingIn = function (e) { const t = e.target; return t && t.closest && t.closest("input,textarea,[contenteditable]"); };
export function doCopy(all, cut) { if (app.tool && app.tool.clip && app.tool.clip(cut ? "cut" : "copy")) { return; } if (copyPixels(all, cut)) { toSystem(); } }
export function initClipboard() {
    ["copy", "cut"].forEach(function (n) { document.addEventListener(n, function (e) { if (typingIn(e) || !app.tab || document.querySelector(".modal")) { return; } e.preventDefault(); e.clipboardData.setData(MARK, "1"); run(n); }); });
    document.addEventListener("paste", async function (e) {
        if (typingIn(e) || document.querySelector(".modal")) { return; }
        const d = e.clipboardData, f = Array.from(d.files || []).find(function (q) { return /^image\//.test(q.type); }), own = Array.from(d.types).includes(MARK);
        e.preventDefault();
        if (app.tab && app.tool && app.tool.clip && app.tool.clip("paste", d.getData("text/plain"))) { return; }
        if (f && !own) {
            const b = new Uint8Array(await f.arrayBuffer());
            try { const p = await readImage(b, f.name); if (app.clip && app.clip.out && app.clip.out[0] === p.w && app.clip.out[1] === p.h) { run("paste"); return; } fromOutside(p); } catch (x) { toast(T("The picture on the clipboard could not be read."), true); return; }
            if (app.tab) { run("paste"); } else { newFromClip(); }
            return;
        }
        run("paste");
    });
}
function fromOutside(p) { const r = rasterOf(p); outside = app.clip = { id: -Date.now(), r: r, box: { x: 0, y: 0, w: p.w, h: p.h }, from: 0 }; emit("clip"); }
function newFromClip() { const c = app.clip, t = newDocument({ w: c.box.w, h: c.box.h, dpi: 72, fill: "white", deep: c.r.max > 255 }, freeTitle(T("Untitled"))); void t; run("paste"); }
// Edit > Paste: asks the system for a newer picture first, where a page may
export async function doPaste(how) {
    if (navigator.clipboard && navigator.clipboard.read && window.isSecureContext && how === undefined && app.fromMenu) { try { for (const i of await navigator.clipboard.read()) { const t = i.types.find(function (q) { return /^image\//.test(q); }); if (t) { const p = await readImage(new Uint8Array(await (await i.getType(t)).arrayBuffer()), "clip.png"); if (!(app.clip && app.clip.out && app.clip.out[0] === p.w && app.clip.out[1] === p.h)) { fromOutside(p); } break; } } } catch (e) { /* only what was copied here */ } }
    if (!app.clip) { toast(T("There is nothing to paste."), true); return; }
    paste(how, viewBox());
}
export { outside };

/* ---------- drag and drop ---------- */

export function initDrop() {
    const has1 = function (e) { const l = Array.from((e.dataTransfer && e.dataTransfer.types) || []); return l.includes("Files") || l.includes("filedata"); };
    ["dragover", "dragenter"].forEach(function (n) { addEventListener(n, function (e) { if (has1(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; document.body.classList.add("drop"); } }); });
    addEventListener("dragleave", function (e) { if (!e.relatedTarget) { document.body.classList.remove("drop"); } });
    addEventListener("drop", async function (e) {
        document.body.classList.remove("drop");
        const text = e.dataTransfer.getData("filedata"), files = Array.from(e.dataTransfer.files || []);
        if (!text && !files.length) { return; }
        e.preventDefault();
        const inside = app.tab && e.target.closest && e.target.closest(".view");
        let list = [];
        if (text) { try { list = JSON.parse(text); } catch (x) { list = []; } }
        for (const f of list) { if (inside) { busy(T("Placing %1...", f.filename)); try { await place(await fetchFile(f.filepath), f.filename, f.filepath); } catch (x) { failed(f.filename, x); } } else { await openPath(f.filepath, f.filename); } }
        for (const f of files) { if (inside) { await place(new Uint8Array(await f.arrayBuffer()), f.name); } else { await openFile(f); } }
    });
}

/* ---------- with nothing open ---------- */

export function initStart() {
    const box = el("div.start"), host = document.getElementById("stage");
    const draw = function () {
        box.remove();
        if (app.tabs.length) { return; }
        const l = (app.prefs.recent || []).slice(0, 12);
        box.replaceChildren(el("div.start-box", el("h2", "Photo Studio"), el("div.start-row", el("button.btn.main", { type: "button", onclick: function () { run("new"); } }, T("New...")), el("button.btn", { type: "button", onclick: function () { run("open"); } }, T("Open...")), inAroz() ? el("button.btn", { type: "button", onclick: openDevice }, T("Open from Device...")) : null), l.length ? el("p.dim", T("Recent files")) : el("p.dim", T("Open a picture, a PSD file or a raw photo, or drop files here.")), el("div.start-list", l.map(function (r) { return el("button", { type: "button", title: r.path, onclick: function () { openPath(r.path, r.name); } }, el("b", r.name), el("small", dirOf(r.path))); }))));
        host.appendChild(box);
    };
    on("tab file", draw);
    draw();
}
export { slider, well, fit, zoom, stage, walk };
