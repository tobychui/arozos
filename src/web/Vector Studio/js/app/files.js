/*
    Vector Studio - documents in ArozOS folders and on the device: open,
    place, save, export, recovery copies and closing

    A tab's file is { path, name, kind, native, foreign, notes }. path is
    empty until the document has a place in an ArozOS folder; foreign means
    the file was made by another program, so the first save asks before it
    is replaced.
*/

import { app, emit, addTab, setTab, dropTab, blank, T, keepPrefs, add, setSel, commit, create, doc, sel, sorted } from "./state.js";
import { el, form, dialog, message, toast, busy, select, numField, fmt } from "./ui.js";
import { toDoc, stage, fitBoard, fitAll } from "./stage.js";
import { openBytes, saveBytes, kindOf, extOf, baseOf, FORMATS, NEW_KIND, OPEN_EXT, PLACE_EXT } from "../io/formats.js";
import { writeSvg } from "../io/svgout.js";
import { readSvg, MISSING } from "../io/svgin.js";
import { openEnv, saveEnv, readyFonts, toDataUrl, drawSvg, canvasBlob, loadImage, outlines } from "./env.js";
import { UNITS, clone, snapshot, transform, bounds, boundsOf, touch, walk, make } from "../core/model.js";
import { boxOk, translate, scaleAt } from "../core/geom.js";
import { replace } from "../core/ops.js";
import { stop as stopTyping } from "./tools/type.js";

/* ---------- ArozOS ---------- */

export function inAroz() { return typeof ao_module_virtualDesktop !== "undefined" && typeof ao_module_openFileSelector === "function" && app.server; }
export function dirOf(p) { return String(p).replace(/[^/]*$/, ""); }
export function mediaUrl(p) { return "../media/?file=" + encodeURIComponent(p) + "&t=" + Date.now(); }
async function fetchFile(path) {
    const r = await fetch(mediaUrl(path), { credentials: "same-origin" });
    if (!r.ok) { throw new Error(r.status === 404 ? "The file was not found" : r.status === 401 || r.status === 403 ? "You may not read this file" : "The file could not be read"); }
    const b = new Uint8Array(await r.arrayBuffer());
    // refusals arrive as a normal answer holding { error }
    if (b.length < 1000 && /json/.test(r.headers.get("content-type") || "") && !/[.]json$/i.test(path)) {
        let e = "";
        try { e = String(JSON.parse(new TextDecoder().decode(b)).error || ""); } catch (x) { e = ""; }
        if (e) { throw new Error(/not exist|not found/i.test(e) ? "The file was not found" : /denied/i.test(e) ? "You may not read this file" : "The file could not be read"); }
    }
    return b;
}
function pick(type, many, o) {
    return new Promise(function (ok) {
        const from = app.tab && app.tab.file.path ? dirOf(app.tab.file.path) : "user:/Desktop";
        ao_module_openFileSelector(function (list) { ok(Array.isArray(list) ? list : []); }, from, type, many, Object.assign({ path_memory_key: "document" }, o));
    });
}
function upload(bytes, path, name, mime, progress) {
    return new Promise(function (ok, bad) {
        ao_module_uploadFile(new File([bytes], name, { type: mime }), dirOf(path), function (text) {
            // refusals can come back as a normal answer
            let r = null;
            try { r = JSON.parse(text); } catch (e) { r = null; }
            if (r && r.error) { bad(new Error(r.error)); } else { ok(); }
        }, function (p) { if (progress) { progress(p / 100); } }, function (status) { bad(new Error(status === 401 || status === 403 ? T("You may not write to this folder.") : T("The upload failed (HTTP %1).", status))); });
    });
}

/* ---------- open ---------- */

function title(n) { const l = app.tabs.map(function (t) { return t.file.name; }); let k = 1; while (l.some(function (x) { return baseOf(x) === n + "-" + k; })) { k++; } return n + "-" + k; }

export async function openData(bytes, name, path) {
    busy(T("Opening %1...", name));
    try {
        const r = await openBytes(bytes, name, openEnv(function (p) { busy(T("Opening %1...", name) + " " + Math.round(p * 100) + "%"); }));
        await links(r, path);
        await readyFonts(r.doc);
        r.doc.name = baseOf(name);
        // an untouched new document makes room
        const spare = app.tabs.length === 1 && !app.tabs[0].file.path && !app.tabs[0].hist.dirty && app.tabs[0].fresh ? app.tabs[0] : null;
        const kind = extOf(name) === ".eps" ? "eps" : r.kind, t = addTab(r.doc, { path: path || "", name: name, kind: kind, native: !!r.native, foreign: !r.native && (kind === "ai" || kind === "pdf" || (r.notes || []).length > 0), notes: r.notes || [] });
        if (spare) { dropTab(spare); setTab(t); }
        fitBoard(0);
        if (path) { recent(path, name); }
        if (r.changed) { toast(T("The file was changed by another program; its drawing was read anew.")); }
        if (r.notes && r.notes.length) { notes(t); }
        return t;
    } finally { busy(); }
}
// a note may end with names: "These fonts are not on this device: A, B"
function noteText(n) { const i = n.indexOf(": "); return i > 0 ? T(n.slice(0, i + 1)) + " " + n.slice(i + 2) : T(n); }
function notes(t) {
    dialog({ title: T("Opened With Changes"), body: [el("p", T("Some parts of “%1” were adapted:", t.file.name)), el("ul.notes", t.file.notes.map(function (n) { return el("li", noteText(n)); }))] });
}
// pictures an SVG only points at lie next to it in the same folder
async function links(r, path) {
    for (const l of (r.links || [])) {
        l.node.href = MISSING;
        if (path && !/^([a-z][\w+.-]*:|\/)/i.test(l.href) && !l.href.split(/[\\/]/).includes("..")) {
            try {
                const b = await fetchFile(dirOf(path) + decodeURIComponent(l.href)), u = await pictureUrl(b);
                if (u) { l.node.href = u; touch(l.node); continue; }
            } catch (e) { /* reported below */ }
        }
        touch(l.node);
        r.notes = (r.notes || []).concat(["A linked picture was not found"]).filter(function (v, i, a) { return a.indexOf(v) === i; });
    }
}
// a picture as a data URL; only real pictures get through
async function pictureUrl(bytes) {
    if (kindOf(bytes) !== "image") { return null; }
    const b = bytes, mime = b[0] === 0x89 ? "image/png" : b[0] === 0xFF ? "image/jpeg" : b[0] === 0x47 ? "image/gif" : b[0] === 0x42 ? "image/bmp" : "image/webp";
    const url = await toDataUrl(new Blob([bytes], { type: mime }));
    if (mime !== "image/bmp") { return url; }
    // not every program reads BMP inside a document
    const i = await loadImage(url), c = document.createElement("canvas");
    c.width = i.naturalWidth; c.height = i.naturalHeight;
    c.getContext("2d").drawImage(i, 0, 0);
    return c.toDataURL("image/png");
}

function failed(name) { return function (e) { busy(); if (e.cancelled) { return; } console.error(e); message(T("Open"), T("“%1” could not be opened.", name) + " " + T(e.message || "")); }; }

export async function openPath(path, name) {
    const old = app.tabs.find(function (t) { return t.file.path === path; });
    if (old) { setTab(old); return old; }
    busy(T("Opening %1...", name));
    try {
        const b = await fetchFile(path);
        if (kindOf(b) === "image") { return await openPicture(b, name); }
        return await openData(b, name, path);
    } catch (e) { failed(name)(e); if (/not found/.test(e.message)) { app.prefs.recent = app.prefs.recent.filter(function (r) { return r.path !== path; }); keepPrefs(); } return null; }
}
// a picture opened directly becomes a new document of its size
async function openPicture(bytes, name) {
    const href = await pictureUrl(bytes), i = await loadImage(href), w = i.naturalWidth, h = i.naturalHeight;
    const t = addTab(blank({ name: baseOf(name), width: w, height: h }), { name: baseOf(name) + FORMATS[NEW_KIND].ext });
    add(create("image", { href: href, w: w, h: h, m: [1, 0, 0, 1, 0, 0] }));
    commit(T("Open"));
    fitBoard(0);
    busy();
    return t;
}
function recent(path, name) { app.prefs.recent = [{ path: path, name: name }].concat(app.prefs.recent.filter(function (r) { return r.path !== path; })).slice(0, 10); keepPrefs(); emit("recent"); }

export async function open() {
    if (!inAroz()) { openDevice(); return; }
    for (const f of await pick("file", true, { filter: OPEN_EXT.map(function (e) { return e.slice(1); }) })) { await openPath(f.filepath, f.filename); }
}
export function devicePick(ext, many) {
    return new Promise(function (ok) { const i = el("input", { type: "file", accept: ext.join(",") }); i.multiple = !!many; i.onchange = function () { ok(Array.from(i.files)); }; i.click(); });
}
export async function openDevice() { for (const f of await devicePick(OPEN_EXT.concat([".png", ".jpg", ".jpeg", ".webp", ".gif"]), true)) { await openFile(f); } }
async function openFile(f) {
    try { const b = new Uint8Array(await f.arrayBuffer()); if (kindOf(b) === "image") { await openPicture(b, f.name); } else { await openData(b, f.name, ""); } } catch (e) { failed(f.name)(e); }
}

/* ---------- place ---------- */

export async function place(bytes, name, at, path) {
    if (!app.tab) { await (kindOf(bytes) === "image" ? openPicture(bytes, name) : openData(bytes, name, path || "")); return; }
    const m = at || toDoc(stage.w / 2, stage.h / 2), a = doc().artboards[app.tab.board];
    let n;
    if (kindOf(bytes) === "image") {
        const href = await pictureUrl(bytes), i = await loadImage(href);
        n = create("image", { href: href, w: i.naturalWidth, h: i.naturalHeight, m: [1, 0, 0, 1, 0, 0], name: name });
    } else {
        const r = await openBytes(bytes, name, openEnv());
        await links(r, path);
        await readyFonts(r.doc);
        const kids = [];
        r.doc.root.children.forEach(function (l) { l.children.forEach(function (c) { kids.push(clone(doc(), snapshot(c))); }); });
        if (!kids.length) { throw new Error("The file is empty"); }
        n = make(doc(), "group", { children: kids, name: baseOf(name) });
        if (r.notes && r.notes.length) { toast(r.notes.map(noteText).join(". ")); }
    }
    add(n);
    const b = bounds(n);
    if (boxOk(b)) {
        const k = n.type === "image" ? Math.min(1, a.w / (b.x1 - b.x0), a.h / (b.y1 - b.y0)) : 1;
        if (k < 1) { transform(n, scaleAt(k, k, 0, 0)); }
        const c = bounds(n);
        transform(n, translate(m.x - (c.x0 + c.x1) / 2, m.y - (c.y0 + c.y1) / 2));
    }
    setSel([n]);
    commit(T("Place"));
}
export async function placePath(path, name, at) { busy(T("Opening %1...", name)); try { await place(await fetchFile(path), name, at, path); } catch (e) { failed(name)(e); } finally { busy(); } }
export async function placeDialog() {
    if (!inAroz()) { placeDevice(); return; }
    for (const f of await pick("file", true, { path_memory_key: "place", filter: PLACE_EXT.map(function (e) { return e.slice(1); }) })) { await placePath(f.filepath, f.filename); }
}
export async function placeDevice() { for (const f of await devicePick(PLACE_EXT, true)) { try { await place(new Uint8Array(await f.arrayBuffer()), f.name); } catch (e) { failed(f.name)(e); } } }

/* ---------- save ---------- */

const jobs = { now: null, next: null, last: null, error: null };
app.saving = jobs;
export function kindFor(name) { return { ".svg": "svg", ".svgz": "svgz", ".ai": "ai", ".pdf": "pdf" }[extOf(name)] || null; }

// a copy that later changes cannot reach
function frozen(d) {
    const c = Object.assign({}, JSON.parse(JSON.stringify({ name: d.name, units: d.units, artboards: d.artboards, swatches: d.swatches, guides: d.guides, grid: d.grid })), { nextId: d.nextId });
    c.root = clone(c, snapshot(d.root));
    return c;
}
async function bytesOf(d, kind, o) {
    if (kind === "svg" || kind === "svgz") { return saveBytes(d, kind, o || {}); }
    return saveBytes(d, kind, await saveEnv(Object.assign({ title: d.name }, o)));
}

/*
    write(tab, { path, name, kind, reason, opts }): saves run one after
    another in the background; the editor stays usable.
*/
function write(t, req) {
    if (jobs.now) { if (req.reason === "auto") { return Promise.resolve(false); } return new Promise(function (ok) { jobs.next = function () { write(t, req).then(ok); }; emit("save"); }); }
    const snap = t.hist.items[t.hist.at].snap, d = frozen(t.doc);
    jobs.now = { name: req.name, part: 0, reason: req.reason };
    jobs.error = null;
    emit("save");
    return (async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        const r = await bytesOf(d, req.kind, req.opts);
        jobs.now.part = 0.4;
        emit("save");
        if (req.path) { await upload(r.bytes, req.path, req.name, FORMATS[req.kind].mime, function (p) { jobs.now.part = 0.4 + p * 0.6; emit("save"); }); } else { download(r.bytes, req.name, FORMATS[req.kind].mime); }
        if (req.reason !== "copy") {
            t.hist.markSaved(snap);
            t.saved = Date.now();
            Object.assign(t.file, { path: req.path, name: req.name, kind: req.kind, native: true, foreign: false });
            t.doc.name = baseOf(req.name);
            recovery.remove(t);
            if (req.path) { recent(req.path, req.name); }
        }
        jobs.last = { time: Date.now(), name: req.name, reason: req.reason };
        if (req.reason !== "auto") { app.status(T("Saved %1", req.name)); if (r.notes && r.notes.length && req.reason !== "save") { toast(r.notes.map(noteText).join(" ")); } }
        return true;
    })().catch(function (e) {
        console.error(e);
        jobs.error = { name: req.name, text: T(e.message || "") };
        if (req.reason === "auto") { app.status(T("Autosave failed: %1", jobs.error.text)); } else { message(T("Save"), T("“%1” could not be saved.", req.name) + " " + jobs.error.text); }
        return false;
    }).then(function (ok) {
        jobs.now = null;
        emit("save");
        emit("file");
        const n = jobs.next;
        jobs.next = null;
        if (n) { n(); }
        return ok;
    });
}
export function download(bytes, name, mime) {
    const u = URL.createObjectURL(bytes instanceof Blob ? bytes : new Blob([bytes], { type: mime })), a = el("a", { href: u, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(u); }, 30000);
}

export async function save() {
    const t = app.tab;
    if (!t) { return false; }
    stopTyping();
    const kind = kindFor(t.file.name);
    if (!t.file.path || !kind) { return saveAs(); }
    if (t.file.foreign) {
        const go = await new Promise(function (ok) {
            dialog({
                title: T("Replace the Original File?"), body: el("p", T("“%1” was made with another program. Saving replaces it with a file written by Vector Studio; details that only the other program knows are lost.", t.file.name)), cancel: function () { ok("no"); },
                buttons: [{ label: T("Cancel"), cancel: true }, { label: T("Save As..."), run: function () { ok("as"); } }, { label: T("Replace"), main: true, run: function () { ok("yes"); } }]
            });
        });
        if (go === "as") { return saveAs(); }
        if (go === "no") { return false; }
    }
    return write(t, { path: t.file.path, name: t.file.name, kind: kind, reason: "save" });
}
async function nameFor(t, copy) {
    const k = kindFor(t.file.name), base = baseOf(t.file.name), name = base + (copy ? " " + T("copy") : "") + (k ? extOf(t.file.name) : FORMATS[NEW_KIND].ext);
    if (inAroz()) {
        const l = await pick("new", false, { defaultName: name, force_path_overwrite: !t.file.path });
        if (!l.length) { return null; }
        let f = l[0].filename, p = l[0].filepath;
        if (!kindFor(f)) { f += FORMATS[NEW_KIND].ext; p += FORMATS[NEW_KIND].ext; }
        return { name: f, path: p, kind: kindFor(f) };
    }
    return new Promise(function (ok) {
        form(T("Save As"), [{ key: "n", label: T("Name"), type: "text", value: base }, { key: "k", label: T("Format"), type: "select", value: k || NEW_KIND, options: ["ai", "svg", "svgz", "pdf"].map(function (q) { return [q, FORMATS[q].label + " (*" + FORMATS[q].ext + ")"]; }) }], function (v) { ok({ name: baseOf(v.n.replace(/[\\/:*?"<>|]/g, "_") + ".x") + FORMATS[v.k].ext, path: "", kind: v.k }); }, { cancel: function () { ok(null); }, ok: T("Save") });
    });
}
export async function saveAs() { const t = app.tab; if (!t) { return false; } stopTyping(); const f = await nameFor(t, false); return f ? write(t, Object.assign(f, { reason: "as" })) : false; }
export async function saveCopy() { const t = app.tab; if (!t) { return false; } stopTyping(); const f = await nameFor(t, true); return f ? write(t, Object.assign(f, { reason: "copy" })) : false; }

/* ---------- export ---------- */

function boards(text, n) {
    if (!text.trim()) { return Array.from({ length: n }, function (v, i) { return i; }); }
    const s = new Set();
    text.split(/[,;\s]+/).forEach(function (p) { const m = /^(\d+)(?:-(\d+))?$/.exec(p); if (m) { for (let i = +m[1]; i <= Math.min(n, +(m[2] || m[1])); i++) { if (i > 0) { s.add(i - 1); } } } });
    return Array.from(s).sort(function (a, b) { return a - b; });
}
// type becomes outlines in a copy of the document
async function outlined(d) {
    const l = [];
    walk(d.root, function (n) { if (n.type === "text") { l.push(n); } return true; });
    for (const n of l) { const p = await outlines(n, d); replace([n], p.length ? [Object.assign(p.length === 1 ? p[0] : make(d, "group", { children: p }), n.opacity === undefined ? {} : { opacity: n.opacity }, n.fx ? { fx: n.fx } : {}, n.blend ? { blend: n.blend } : {})] : []); }
    return d;
}

export function exportDialog(only) {
    const t = app.tab;
    if (!t) { return; }
    stopTyping();
    const d = t.doc, v = Object.assign({ kind: "png", scale: 1, quality: 90, clear: true, area: "boards", range: "", outline: false }, app.prefs.export, { range: "", area: only || "boards" }), box = el("div.form"), info = el("p.note", "");
    const area = function () { const l = v.area === "sel" ? boundsOf(sel(), true) : v.area === "art" ? boundsOf(d.root.children, true) : null; return l; };
    const show = function () {
        const a = area(), b = a || { x0: 0, y0: 0, x1: d.artboards[t.board].w, y1: d.artboards[t.board].h }, pix = v.kind === "png" || v.kind === "jpg" || v.kind === "webp";
        info.textContent = boxOk(b) ? (pix ? T("%1 × %2 pixels", Math.round((b.x1 - b.x0) * v.scale), Math.round((b.y1 - b.y0) * v.scale)) : fmt((b.x1 - b.x0) / UNITS[d.units], 2) + " × " + fmt((b.y1 - b.y0) / UNITS[d.units], 2) + " " + d.units) : T("There is nothing to export.");
    };
    const row = function (label, c) { return el("div.form-row", el("span.form-label", label), c); };
    const check = function (key, label) { return el("div.form-row", el("span"), el("label.check", el("input", { type: "checkbox", checked: !!v[key], onchange: function () { v[key] = this.checked; } }), el("span", label))); };
    const fill = function () {
        while (box.firstChild) { box.firstChild.remove(); }
        const pix = v.kind === "png" || v.kind === "jpg" || v.kind === "webp";
        [row(T("Format"), select(["png", "jpg", "webp", "svg", "pdf"].map(function (k) { return [k, FORMATS[k].label]; }), v.kind, function (k) { v.kind = k; fill(); })),
            row(T("Area"), select([["boards", T("Artboards")]].concat(boxOk(boundsOf(d.root.children, true)) ? [["art", T("All artwork")]] : []).concat(sel().length ? [["sel", T("Selection")]] : []), v.area, function (k) { v.area = k; fill(); })),
            v.area === "boards" && d.artboards.length > 1 ? row(T("Artboards"), el("input.field", { type: "text", value: v.range, placeholder: T("All, or 1-3, 5"), oninput: function () { v.range = this.value; } })) : null,
            pix ? row(T("Scale"), select([[0.5, "0.5x"], [1, "1x (72 ppi)"], [2, "2x (144 ppi)"], [3, "3x"], [150 / 72, "150 ppi"], [300 / 72, "300 ppi"], [4, "4x"]], v.scale, function (k) { v.scale = k; show(); })) : null,
            v.kind === "jpg" || v.kind === "webp" ? row(T("Quality"), numField({ value: v.quality, min: 10, max: 100, unit: "%", put: function (q) { v.quality = q; } })) : null,
            v.kind === "png" || v.kind === "webp" ? check("clear", T("Transparent background")) : null,
            v.kind === "svg" ? check("outline", T("Turn type into outlines")) : null, info].forEach(function (e) { if (e) { box.appendChild(e); } });
        show();
    };
    fill();
    const go = function (where) { return async function () { app.prefs.export = { kind: v.kind, scale: v.scale, quality: v.quality, clear: v.clear, outline: v.outline }; keepPrefs(); await exportNow(t, v, where); }; };
    dialog({ title: T("Export"), body: box, buttons: [{ label: T("Cancel"), cancel: true }, { label: T("Download"), main: !inAroz(), run: go("device") }].concat(inAroz() ? [{ label: T("Save to ArozOS..."), main: true, run: go("aroz") }] : []) });
}
async function exportNow(t, v, where) {
    const list = v.area === "boards" ? boards(v.range, t.doc.artboards.length) : [null], ext = FORMATS[v.kind].ext, base = baseOf(t.file.name), many = list.length > 1 && v.kind !== "pdf";
    if (!list.length) { message(T("Export"), T("There is no such artboard.")); return; }
    let dir = "", first = base + ext;
    if (where === "aroz") {
        const l = many ? await pick("folder", false, { path_memory_key: "export" }) : await pick("new", false, { path_memory_key: "export", defaultName: base + ext });
        if (!l.length) { return; }
        dir = many ? l[0].filepath.replace(/\/?$/, "/") : dirOf(l[0].filepath);
        if (!many) { first = l[0].filename; if (extOf(first) !== ext && !(v.kind === "jpg" && extOf(first) === ".jpeg")) { first += ext; } }
    }
    busy(T("Exporting..."));
    try {
        let d = frozen(t.doc);
        await readyFonts(d);
        const box = v.area === "boards" ? null : boundsOf(v.area === "sel" ? sel() : t.doc.root.children, true);
        if (v.area === "sel") {
            // only the chosen objects, in one layer
            const y = make(d, "layer", { name: T("Layer") + " 1", color: "#4f80ff", children: sorted().map(function (n) { return clone(d, snapshot(n)); }) });
            Object.defineProperty(y, "_p", { value: d.root, enumerable: false, configurable: true, writable: true });
            d.root.children = [y];
        }
        if (box) { d.artboards = [{ id: 1, name: base, x: box.x0, y: box.y0, w: Math.max(0.01, box.x1 - box.x0), h: Math.max(0.01, box.y1 - box.y0) }]; }
        if (v.kind === "svg" && v.outline) { d = await outlined(d); }
        const idx = box ? [0] : list, out = [];
        if (v.kind === "pdf") { const r = await bytesOf(d, "pdf", { artboards: idx, native: false }); out.push({ name: first, blob: new Blob([r.bytes], { type: "application/pdf" }) }); }
        for (const i of v.kind === "pdf" ? [] : idx) {
            const a = d.artboards[i], name = many ? base + "-" + String(i + 1).padStart(2, "0") + ext : first;
            if (v.kind === "svg") { out.push({ name: name, blob: new Blob([writeSvg(d, { native: false, artboard: i })], { type: FORMATS.svg.mime }) }); continue; }
            const w = Math.max(1, Math.round(a.w * v.scale)), h = Math.max(1, Math.round(a.h * v.scale));
            if (w * h > 268e6 || Math.max(w, h) > 32000) { throw new Error("The picture would be too large. Choose a smaller scale."); }
            const c = await drawSvg(writeSvg(d, { native: false, artboard: i, size: { w: w, h: h } }), w, h, v.kind === "jpg" || !v.clear ? "#ffffff" : null);
            out.push({ name: name, blob: await canvasBlob(c, FORMATS[v.kind].mime, v.quality / 100) });
        }
        for (const o of out) { if (where === "aroz") { await upload(o.blob, dir + o.name, o.name, o.blob.type); } else { download(o.blob, o.name); } }
        app.status(out.length > 1 ? T("Files exported: %1", out.length) : T("Exported %1", out[0].name));
    } catch (e) { console.error(e); message(T("Export"), T(e.message || "The export failed.")); } finally { busy(); }
}

/* ---------- print ---------- */

export async function print() {
    const t = app.tab;
    if (!t) { return; }
    stopTyping();
    const f = el("iframe.print", { title: T("Print"), "aria-hidden": "true" });
    document.body.appendChild(f);
    const w = f.contentWindow, d = w.document, css = d.createElement("style"), urls = [];
    css.textContent = "@page{margin:0}html,body{margin:0}img{display:block;page-break-after:always;max-width:100vw;max-height:100vh}img:last-child{page-break-after:auto}";
    d.head.appendChild(css);
    d.title = baseOf(t.file.name);
    for (let i = 0; i < t.doc.artboards.length; i++) {
        const a = t.doc.artboards[i], m = d.createElement("img"), u = URL.createObjectURL(new Blob([writeSvg(t.doc, { native: false, artboard: i })], { type: "image/svg+xml" }));
        urls.push(u);
        m.style.width = a.w / 72 + "in";
        await new Promise(function (ok) { m.onload = m.onerror = ok; m.src = u; d.body.appendChild(m); });
    }
    w.focus();
    w.print();
    setTimeout(function () { urls.forEach(function (u) { URL.revokeObjectURL(u); }); f.remove(); }, 60000);
}

/* ---------- close ---------- */

export function closeTab(t, then) {
    t = t || app.tab;
    if (!t) { return; }
    if (t !== app.tab) { setTab(t); }
    stopTyping();
    const done = function () { recovery.remove(t); dropTab(t); if (then) { then(); } };
    if (!t.hist.dirty) { done(); return; }
    dialog({
        title: "Vector Studio", body: el("p", T("Save changes to “%1” before closing?", t.file.name)),
        buttons: [{ label: T("Cancel"), cancel: true }, { label: T("Don't Save"), run: done }, { label: T("Save"), main: true, run: function () { save().then(function (ok) { if (ok) { done(); } }); } }]
    });
}
export function closeAll() {
    const next = function () { if (app.tabs.length) { closeTab(app.tabs[app.tabs.length - 1], next); return; } leave(); };
    const leave = function () { if (jobs.now) { setTimeout(leave, 200); return; } app.leaving = true; if (typeof ao_module_closeHandler === "function") { ao_module_closeHandler(); } else { window.close(); } };
    next();
}

/* ---------- autosave and recovery copies ---------- */

const recovery = (function () {
    const act = function (mode, fn) {
        return new Promise(function (ok, bad) {
            const r = indexedDB.open("vectorstudio", 1);
            r.onupgradeneeded = function () { r.result.createObjectStore("recovery", { keyPath: "key" }); };
            r.onerror = function () { bad(r.error); };
            r.onsuccess = function () { const x = r.result.transaction("recovery", mode), q = fn(x.objectStore("recovery")); x.oncomplete = function () { r.result.close(); ok(q && q.result); }; x.onerror = function () { r.result.close(); bad(x.error); }; };
        });
    };
    return {
        put: function (t) { t.key = t.key || "doc-" + Date.now() + "-" + Math.floor(Math.random() * 1e6); return act("readwrite", function (s) { return s.put({ key: t.key, name: t.file.name, path: t.file.path, kind: t.file.kind, time: Date.now(), svg: writeSvg(t.doc, {}) }); }).catch(function () { /* private windows may refuse storage */ }); },
        remove: function (t) { if (t.key) { const k = t.key; t.key = null; act("readwrite", function (s) { return s.delete(k); }).catch(function () { }); } },
        drop: function (k) { return act("readwrite", function (s) { return s.delete(k); }).catch(function () { }); },
        list: function () { return act("readonly", function (s) { return s.getAll(); }).catch(function () { return []; }); }
    };
})();

// files that Vector Studio wrote are saved in place; everything else gets a recovery copy
function auto() {
    if (!app.prefs.autosave || (app.typing && app.typing.dirty)) { return; }
    const wait = Math.max(0.5, app.prefs.autosaveMinutes) * 60000;
    app.tabs.forEach(function (t) {
        if (!t.hist.dirty || !t.changed) { t.since = 0; return; }
        t.since = t.since || Date.now();
        const kind = kindFor(t.file.name), inPlace = t.file.path && t.file.native && kind && inAroz();
        // a file is left alone for the whole time; until then a recovery copy is kept
        if (inPlace && t.changed > (t.copied || 0) && Date.now() - (t.copied || 0) > 20000) { t.copied = Date.now(); recovery.put(t); }
        if (Date.now() - Math.max(t.kept || 0, inPlace ? t.since : 0) < wait || Date.now() - t.changed < 1500) { return; }
        if (t.kept && t.changed < t.kept) { return; }
        t.kept = Date.now();
        if (inPlace) { write(t, { path: t.file.path, name: t.file.name, kind: kind, reason: "auto" }); } else { recovery.put(t); }
    });
}
setInterval(auto, 5000);
document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") { app.tabs.forEach(function (t) { if (t.hist.dirty) { recovery.put(t); } }); } });
window.addEventListener("beforeunload", function (e) { if (!app.leaving && app.tabs.some(function (t) { return t.hist.dirty; })) { e.preventDefault(); e.returnValue = ""; } });

// other windows of Vector Studio answer with the copies of the drawings they have open
const others = typeof BroadcastChannel === "function" ? new BroadcastChannel("vectorstudio") : null, held = new Set();
if (others) {
    others.onmessage = function (e) {
        const m = e.data || {};
        if (m.ask) { others.postMessage({ keys: app.tabs.map(function (t) { return t.key; }).filter(Boolean) }); }
        if (Array.isArray(m.keys)) { m.keys.forEach(function (k) { held.add(k); }); }
    };
}

export async function offerRecovery() {
    if (others) { held.clear(); others.postMessage({ ask: true }); await new Promise(function (r) { setTimeout(r, 300); }); }
    const l = (await recovery.list() || []).filter(function (r) { return !held.has(r.key); }).sort(function (a, b) { return b.time - a.time; });
    if (!l.length) { return; }
    const box = el("div.recovery"), d = dialog({ title: T("Recovered Documents"), body: [el("p", T("These drawings were not saved when Vector Studio was closed:")), box], buttons: [{ label: T("Discard All"), danger: true, run: function () { l.forEach(function (r) { recovery.drop(r.key); }); } }, { label: T("Later"), main: true }] });
    l.forEach(function (r) {
        const row = el("div.recovery-row", el("span.grow", r.name, el("small", new Date(r.time).toLocaleString())),
            el("button.btn", { type: "button", onclick: function () {
                try {
                    const q = readSvg(r.svg, { name: baseOf(r.name) }), t = addTab(q.doc, { path: r.path, name: r.name, kind: r.kind, native: true });
                    // it differs from the file until it is saved
                    t.hist.saved = { root: null, meta: "" };
                    t.key = r.key;
                    t.changed = Date.now();
                    fitBoard(0);
                    emit("file");
                } catch (e) { failed(r.name)(e); }
                row.remove();
                if (!box.firstChild) { d.close(); }
            } }, T("Open")));
        box.appendChild(row);
    });
}

/* ---------- drag and drop, paste ---------- */

export function initDrop(target) {
    const over = function (e) { const l = Array.from((e.dataTransfer && e.dataTransfer.types) || []); if (l.includes("Files") || l.includes("filedata")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } };
    target.addEventListener("dragover", over);
    target.addEventListener("dragenter", over);
    target.addEventListener("drop", async function (e) {
        const text = e.dataTransfer.getData("filedata"), files = Array.from(e.dataTransfer.files || []);
        if (!text && !files.length) { return; }
        e.preventDefault();
        const r = stage.pane.getBoundingClientRect(), into = app.tab && e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom, at = into ? toDoc(e.clientX - r.left, e.clientY - r.top) : null;
        let list = [];
        if (text) { try { list = JSON.parse(text); } catch (err) { list = []; } }
        // drawings dropped beside the canvas, or with no document open, are opened
        for (const f of list) { if (at) { await placePath(f.filepath, f.filename, at); } else { await openPath(f.filepath, f.filename); } }
        for (const f of files) { if (at) { try { await place(new Uint8Array(await f.arrayBuffer()), f.name, at); } catch (err) { failed(f.name)(err); } } else { await openFile(f); } }
    });
}

/* ---------- new document and its settings ---------- */

export const SIZES = [["Web", 960, 560, "px"], ["Web 1280 × 800", 1280, 800, "px"], ["Full HD", 1920, 1080, "px"], ["Phone", 390, 844, "px"], ["Tablet", 820, 1180, "px"], ["Icon 512", 512, 512, "px"], ["Square post", 1080, 1080, "px"], ["A3", 297, 420, "mm"], ["A4", 210, 297, "mm"], ["A5", 148, 210, "mm"], ["B5", 176, 250, "mm"], ["Letter", 8.5, 11, "in"], ["Legal", 8.5, 14, "in"], ["Tabloid", 11, 17, "in"], ["Business card", 85, 55, "mm"]];
function sizeOptions() { return [["", T("Custom")]].concat(SIZES.map(function (s) { return [s[0], T(s[0]) + "  (" + s[1] + " × " + s[2] + " " + s[3] + ")"]; })); }

export function newDialog() {
    const last = Object.assign({ size: "A4", w: 210 * UNITS.mm, h: 297 * UNITS.mm, units: "mm", n: 1 }, app.prefs.newDoc), v = Object.assign({ name: title(T("Untitled")) }, last), box = el("div.form");
    const row = function (l, c) { return el("div.form-row", el("span.form-label", l), c); }, unitOf = function () { return v.units; };
    const w = numField({ value: v.w, len: true, min: 1, max: 16383, unitOf: unitOf, put: function (x) { v.w = x; v.size = ""; size.set(""); turn(); } }), h = numField({ value: v.h, len: true, min: 1, max: 16383, unitOf: unitOf, put: function (x) { v.h = x; v.size = ""; size.set(""); turn(); } });
    const show = function () { w.set(v.w); h.set(v.h); units.set(v.units); turn(); };
    const size = select(sizeOptions(), v.size, function (k) { v.size = k; const s = SIZES.find(function (q) { return q[0] === k; }); if (s) { v.units = s[3]; v.w = s[1] * UNITS[s[3]]; v.h = s[2] * UNITS[s[3]]; show(); } });
    const units = select([["px", T("Pixels")], ["pt", T("Points")], ["mm", T("Millimeters")], ["cm", T("Centimeters")], ["in", T("Inches")], ["pc", T("Picas")]], v.units, function (u) { v.units = u; show(); });
    const tall = el("button.shape", { type: "button", title: T("Portrait"), onclick: function () { if (v.w > v.h) { swap(); } } }, el("i.tall")), broad = el("button.shape", { type: "button", title: T("Landscape"), onclick: function () { if (v.h > v.w) { swap(); } } }, el("i.broad"));
    const swap = function () { const x = v.w; v.w = v.h; v.h = x; show(); }, turn = function () { tall.classList.toggle("on", v.h >= v.w); broad.classList.toggle("on", v.w > v.h); };
    [row(T("Name"), el("input.field", { type: "text", value: v.name, oninput: function () { v.name = this.value; } })), row(T("Size"), size), row(T("Width"), w), row(T("Height"), h), row(T("Units"), units), row(T("Orientation"), el("span.shapes", tall, broad)), row(T("Artboards"), numField({ value: v.n, min: 1, max: 100, int: true, put: function (x) { v.n = x; } }))].forEach(function (r) { box.appendChild(r); });
    turn();
    dialog({ title: T("New Document"), body: box, buttons: [{ label: T("Cancel"), cancel: true }, { label: T("Create"), main: true, run: function () { app.prefs.newDoc = { size: v.size, w: v.w, h: v.h, units: v.units, n: v.n }; keepPrefs(); newDocument({ name: v.name.trim() || title(T("Untitled")), units: v.units, width: v.w, height: v.h, count: v.n }); } }] });
}
export function newDocument(o) {
    const n = (o && o.name) || title(T("Untitled")), t = addTab(blank(Object.assign({ width: 210 * UNITS.mm, height: 297 * UNITS.mm, units: "mm" }, o, { name: n })), { name: n + FORMATS[NEW_KIND].ext });
    if (o && o.count > 1) { fitAll(); } else { fitBoard(0); }
    return t;
}
export function setupDialog() {
    const d = doc();
    if (!d) { return; }
    form(T("Document Setup"), [{ key: "units", label: T("Units"), type: "select", value: d.units, options: [["px", T("Pixels")], ["pt", T("Points")], ["mm", T("Millimeters")], ["cm", T("Centimeters")], ["in", T("Inches")], ["pc", T("Picas")]] }, { key: "size", label: T("Grid line every"), type: "len", value: d.grid.size, min: 1 }, { key: "sub", label: T("Subdivisions"), value: d.grid.sub, min: 1, max: 100 }], function (v) { d.units = v.units; d.grid = { size: v.size, sub: Math.round(v.sub) }; commit(T("Document Setup")); emit("prefs"); });
}
