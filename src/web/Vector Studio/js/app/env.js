/*
    Vector Studio - what the core and the file formats need from a browser:
    text widths, fonts, pictures, and the big libraries, loaded on first use

    Outlines of type: fonts of the ArozOS font library come as files, so
    their real curves are used. Other fonts cannot be read by a page; their
    letters are drawn very large and traced.
*/

import { app, doc, on, emit, T } from "./state.js";
import { el, dialog } from "./ui.js";
import { setMeasure, clearMeasure, fontStack, layoutText, widthOf, textOf, runStyle } from "../core/text.js";
import { make, touch, walk } from "../core/model.js";
import { mapSubs, mul, parseD, polySub } from "../core/geom.js";
import { traceMask } from "../core/trace.js";
import { clonePaint } from "../core/color.js";
import { unite } from "../core/boolean.js";

const pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

/* ---------- widths ---------- */

function cssFont(st, size) { return (st.italic ? "italic " : "") + (st.weight || 400) + " " + size + "px " + fontStack(st.font); }
export function measure(text, st) {
    pen.font = cssFont(st, 200);
    const m = pen.measureText(text), k = st.size / 200;
    return { w: m.width * k, asc: (m.fontBoundingBoxAscent || 160) * k, desc: (m.fontBoundingBoxDescent || 40) * k };
}
setMeasure(measure);

/* ---------- fonts ---------- */

const DEVICE = ["Arial", "Arial Black", "Arial Narrow", "Bahnschrift", "Baskerville", "Book Antiqua", "Bookman Old Style", "Calibri", "Cambria", "Candara", "Century Gothic", "Century Schoolbook", "Comic Sans MS", "Consolas", "Constantia", "Copperplate", "Corbel", "Courier New", "DejaVu Sans", "DejaVu Serif", "Didot", "DFKai-SB", "Franklin Gothic Medium", "Futura", "Gabriola", "Garamond", "Georgia", "Gill Sans", "Gill Sans MT", "Helvetica", "Helvetica Neue", "Hiragino Sans", "Impact", "Liberation Sans", "Liberation Serif", "Lucida Console", "Lucida Sans Unicode", "Malgun Gothic", "Menlo", "Microsoft JhengHei", "Microsoft YaHei", "MingLiU", "Monaco", "MS Gothic", "MS Mincho", "Noto Sans", "Noto Sans CJK TC", "Noto Serif", "Open Sans", "Optima", "Palatino", "Palatino Linotype", "PingFang TC", "PingFang SC", "PMingLiU", "Roboto", "Rockwell", "Segoe Print", "Segoe Script", "Segoe UI", "SimHei", "SimSun", "Sitka Text", "Sylfaen", "Tahoma", "Times New Roman", "Trebuchet MS", "Ubuntu", "Verdana", "Yu Gothic", "Yu Mincho"];
const known = new Map();
let library = [];

// is a font installed? A missing one falls back and has the width of the fallback
export function hasFont(name) {
    if (!name) { return false; }
    const key = String(name).toLowerCase();
    if (library.some(function (f) { return f.name.toLowerCase() === key; })) { return true; }
    if (!known.has(key)) {
        const safe = String(name).replace(/["'\\;{}<>]/g, ""), text = "mmmMMWWlli10%&agq", w = function (f) { pen.font = "72px " + f; return pen.measureText(text).width; };
        known.set(key, ["monospace", "serif", "sans-serif"].some(function (g) { return Math.abs(w("'" + safe + "', " + g) - w(g)) > 0.01; }));
    }
    return known.get(key);
}
export function fontNames() {
    const l = library.map(function (f) { return f.name; }), d = DEVICE.filter(function (n) { return !l.includes(n) && hasFont(n); });
    return { library: l, device: d };
}

const RANGE = /^[Uu]\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?(\s*,\s*[Uu]\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?)*$/;
// the fonts of the server's library become fonts of this page
export async function loadLibrary() {
    let data = null;
    try { const r = await fetch("../system/fonts/faces", { credentials: "same-origin" }); data = r.ok ? await r.json() : null; } catch (e) { return; }
    if (!data || !Array.isArray(data.families)) { return; }
    const base = "../" + String(data.base || "/SystemAO/locale/fonts/").replace(/^\/+/, "");
    let css = "";
    data.families.forEach(function (fam) {
        const name = String((fam && fam.name) || "").replace(/["'\\<>;{}]/g, "").trim(), faces = ((fam && fam.faces) || []).filter(function (f) { return f && /^[0-9a-f]{4,64}$/.test(f.key); });
        if (!name || !faces.length) { return; }
        const out = faces.map(function (f) {
            const lo = Math.max(1, Math.min(1000, parseInt(f.weightMin, 10) || 400)), hi = Math.max(lo, Math.min(1000, parseInt(f.weightMax, 10) || lo));
            const slices = (f.slices || []).filter(function (s) { return s && /^[a-z0-9_-]{1,140}$/.test(s.name) && (!s.range || RANGE.test(s.range)); }).map(function (s) { return { url: base + "slice/" + f.key + "/" + s.name + ".woff2", range: s.range || "" }; });
            slices.forEach(function (s) { css += face(name, lo, hi, f.italic, s.url, s.range); });
            return { lo: lo, hi: hi, italic: !!f.italic, variable: !!f.variable, slices: slices, file: f.embed && /^file\/[0-9a-f]{4,64}\.(ttf|otf)$/.test(f.file || "") ? base + f.file : null };
        });
        library.push({ name: name, faces: out });
    });
    if (css) { const s = document.createElement("style"); s.textContent = css; document.head.appendChild(s); }
    emit("fonts");
}
function face(name, lo, hi, italic, url, range) { return "@font-face{font-family:\"" + name + "\";src:url(\"" + url + "\") format(\"woff2\");font-weight:" + (lo === hi ? lo : lo + " " + hi) + ";font-style:" + (italic ? "italic" : "normal") + ";font-display:swap;" + (range ? "unicode-range:" + range + ";" : "") + "}\n"; }

function relayout() {
    clearMeasure();
    app.tabs.forEach(function (t) { walk(t.doc.root, function (n) { if (n.type === "text") { touch(n); } return true; }); });
    emit("change", { live: true });
}
if (document.fonts) { document.fonts.addEventListener("loadingdone", relayout); }

// load the library fonts a document uses before it is shown or saved
export async function readyFonts(d) {
    const jobs = [];
    walk(d.root, function (n) { if (n.type === "text") { n.runs.forEach(function (r) { const st = runStyle(n, r); if (r.t && library.some(function (f) { return f.name === st.font; })) { jobs.push(document.fonts.load(cssFont(st, 20), r.t).catch(function () { })); } }); } return true; });
    if (jobs.length) { await Promise.all(jobs); clearMeasure(); }
}
export async function fontReady(names) {
    const n = names.find(hasFont);
    if (!n) { return null; }
    if (library.some(function (f) { return f.name === n; })) { try { await document.fonts.load("20px '" + n + "'", "Aa"); } catch (e) { return null; } }
    return n;
}

/* ---------- libraries ---------- */

const loads = {};
function script(src) {
    if (!loads[src]) { loads[src] = new Promise(function (ok, bad) { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = function () { delete loads[src]; bad(new Error("A part of the program could not be loaded")); }; document.head.appendChild(s); }); }
    return loads[src];
}
export async function pdfjs() { await script("lib/pdfjs/pdf.js"); window.pdfjsLib.GlobalWorkerOptions.workerSrc = "lib/pdfjs/pdf.worker.js"; return window.pdfjsLib; }
export async function PDFLib() { await script("lib/pdf-lib.min.js"); return window.PDFLib; }
async function fontkit() { await script("lib/fontkit.umd.min.js"); return window.fontkit; }

/* ---------- pictures ---------- */

export function loadImage(src) {
    return new Promise(function (ok, bad) { const i = new Image(); i.onload = function () { ok(i); }; i.onerror = function () { bad(new Error("The picture cannot be read")); }; i.src = src; });
}
function sheet(w, h) { const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
export async function imagePixels(href, max) {
    const i = await loadImage(href), w = i.naturalWidth || 300, h = i.naturalHeight || 150, k = Math.min(1, max / Math.max(w, h)), c = sheet(w * k, h * k), x = c.getContext("2d", { willReadFrequently: true });
    x.imageSmoothingQuality = "high";
    x.drawImage(i, 0, 0, c.width, c.height);
    try { return x.getImageData(0, 0, c.width, c.height); } catch (e) { throw new Error("The picture cannot be read"); }
}
function toDataUrl(blob) { return new Promise(function (ok, bad) { const r = new FileReader(); r.onload = function () { ok(r.result); }; r.onerror = bad; r.readAsDataURL(blob); }); }
export { toDataUrl };
export function canvasBlob(c, type, q) { return new Promise(function (ok, bad) { c.toBlob(function (b) { if (b) { ok(b); } else { bad(new Error("The picture is too large")); } }, type, q); }); }
export async function encodeImage(p) {
    const c = sheet(p.width, p.height);
    c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(p.data.buffer, p.data.byteOffset, p.width * p.height * 4), p.width, p.height), 0, 0);
    return toDataUrl(await canvasBlob(c, p.opaque ? "image/jpeg" : "image/png", 0.93));
}

// an SVG shown as a picture cannot use the fonts of the page: put them inside
async function withFonts(svg) {
    const used = library.filter(function (f) { return svg.indexOf(f.name) >= 0; });
    if (!used.length) { return svg; }
    const chars = new Set(Array.from(svg).map(function (c) { return c.codePointAt(0); }));
    let css = "";
    for (const f of used) {
        for (const a of f.faces) {
            for (const s of a.slices) {
                const hit = !s.range || s.range.split(",").some(function (r) { const m = /[Uu]\+([0-9A-Fa-f?]+)(?:-([0-9A-Fa-f]+))?/.exec(r); if (!m) { return false; } const lo = parseInt(m[1].replace(/\?/g, "0"), 16), hi = m[2] ? parseInt(m[2], 16) : parseInt(m[1].replace(/\?/g, "F"), 16); for (const c of chars) { if (c >= lo && c <= hi) { return true; } } return false; });
                if (!hit) { continue; }
                try { const r = await fetch(s.url); if (r.ok) { css += face(f.name, a.lo, a.hi, a.italic, await toDataUrl(await r.blob()), s.range); } } catch (e) { /* the fallback font shows */ }
            }
        }
    }
    return css ? svg.replace(/(<svg[^>]*>)/, function (m) { return m + "<style>" + css + "</style>"; }) : svg;
}
export async function drawSvg(svg, w, h, back) {
    const url = URL.createObjectURL(new Blob([await withFonts(svg)], { type: "image/svg+xml" }));
    try {
        const i = await loadImage(url), c = sheet(w, h), x = c.getContext("2d", { willReadFrequently: true });
        if (i.decode) { await i.decode().catch(function () { }); }
        if (back) { x.fillStyle = back; x.fillRect(0, 0, c.width, c.height); }
        x.drawImage(i, 0, 0, c.width, c.height);
        return c;
    } finally { URL.revokeObjectURL(url); }
}
export async function raster(svg, w, h) { return (await drawSvg(svg, w, h)).getContext("2d").getImageData(0, 0, Math.max(1, Math.round(w)), Math.max(1, Math.round(h))); }

/* ---------- type as outlines ---------- */

const EM = 320, glyphs = new Map(), files = new Map();

// the outline of a piece of text for a font size of 1, baseline at 0, 0
function traced(text, st) {
    const key = st.font + "|" + st.weight + "|" + (st.italic ? 1 : 0) + "|" + text;
    if (glyphs.has(key)) { return glyphs.get(key); }
    pen.font = cssFont(st, EM);
    const m = pen.measureText(text), x0 = Math.ceil(Math.max(0, m.actualBoundingBoxLeft)) + 4, y0 = Math.ceil(Math.max(0, m.actualBoundingBoxAscent)) + 4;
    const w = x0 + Math.ceil(Math.max(m.width, m.actualBoundingBoxRight)) + 4, h = y0 + Math.ceil(Math.max(0, m.actualBoundingBoxDescent)) + 4;
    let subs = [];
    if (w * h > 64 && w < 16000 && h < 4000) {
        const c = sheet(w, h), x = c.getContext("2d", { willReadFrequently: true });
        x.font = cssFont(st, EM);
        x.fillText(text, x0, y0);
        const d = x.getImageData(0, 0, w, h).data, mask = new Uint8Array(w * h);
        for (let i = 0; i < mask.length; i++) { mask[i] = d[i * 4 + 3]; }
        subs = mapSubs([1 / EM, 0, 0, 1 / EM, -x0 / EM, -y0 / EM], traceMask(mask, w, h, { level: 127.5, err: 0.35, corner: 32, reach: 4, min: 3 }));
    }
    if (glyphs.size > 4000) { glyphs.clear(); }
    glyphs.set(key, subs);
    return subs;
}
async function fontFile(st) {
    const f = library.find(function (l) { return l.name === st.font; });
    if (!f) { return null; }
    const far = function (a) { return st.weight < a.lo ? a.lo - st.weight : st.weight > a.hi ? st.weight - a.hi : 0; };
    const l = f.faces.filter(function (a) { return a.file; }).sort(function (a, b) { return (a.italic === !!st.italic ? 0 : 5000) + far(a) - (b.italic === !!st.italic ? 0 : 5000) - far(b); }), a = l[0];
    // slanted or fattened by the browser: only tracing shows the same
    if (!a || a.italic !== !!st.italic || (far(a) > 150 && st.weight >= 600)) { return null; }
    const key = a.file + (a.variable ? "#" + st.weight : "");
    if (!files.has(key)) {
        files.set(key, (async function () {
            const kit = await fontkit(), r = await fetch(a.file);
            if (!r.ok) { return null; }
            const font = kit.create(new Uint8Array(await r.arrayBuffer()));
            return a.variable && font.getVariation ? font.getVariation({ wght: Math.max(a.lo, Math.min(a.hi, st.weight)) }) : font;
        })().catch(function () { return null; }));
    }
    return files.get(key);
}
function fromFile(font, text) {
    const r = font.layout(text), k = 1 / font.unitsPerEm, out = [];
    let x = 0;
    r.glyphs.forEach(function (g, i) {
        const p = r.positions[i], d = g.path.toSVG();
        if (g.id === 0) { throw new Error("missing"); }
        if (d) { mapSubs([k, 0, 0, -k, (x + p.xOffset) * k, -p.yOffset * k], parseD(d)).forEach(function (s) { out.push(s); }); }
        x += p.xAdvance;
    });
    return out;
}
async function shape(text, st) {
    const f = await fontFile(st);
    if (f) { try { return fromFile(f, text); } catch (e) { /* a letter the font does not have comes from another font: trace it */ } }
    return traced(text, st);
}

// pieces that can be drawn on their own: words, single CJK characters, or single letters when spaced
function chunks(text, st) {
    if (st.track) { return Array.from(text); }
    return text.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]|\s+|[^\s\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/g) || [];
}

/*
    outlines(node) -> paths in document space, one for each colour in a row.
    They look like the text: fill, stroke, opacity and effects are kept.
*/
export async function outlines(node, d) {
    await readyFonts({ root: { type: "root", children: [node] } });
    const lay = layoutText(node), out = [], own = d || { nextId: 1 };
    const put = function (subs, fill) {
        if (!subs.length) { return; }
        const f = fill === undefined ? node.fill : fill, l = out[out.length - 1];
        if (l && JSON.stringify(l.fill) === JSON.stringify(f || null)) { l.subs = l.subs.concat(subs); return; }
        out.push(make(own, "path", { subs: subs, rule: "nonzero", fill: clonePaint(f), stroke: clonePaint(node.stroke), sw: node.sw || 1 }));
    };
    const line = function (m, x, y, w, st) {
        const bar = function (dy) { const t = st.size * 0.06, a = y + dy; return mapSubs(m, [polySub([{ x: x, y: a }, { x: x + w, y: a }, { x: x + w, y: a + t }, { x: x, y: a + t }], true)]); };
        return (st.under ? bar(st.size * 0.1) : []).concat(st.strike ? bar(-st.size * 0.28) : []);
    };
    if (lay.glyphs) {
        for (const g of lay.glyphs) {
            if (!g.shown || !g.ch.trim()) { continue; }
            const s = g.st.size, m = mul(node.m, [g.tx * s, g.ty * s, -g.ty * s, g.tx * s, g.x, g.y]);
            put(mapSubs(m, await shape(g.ch, g.st)), g.fill);
        }
        return out;
    }
    for (const l of lay.lines) {
        if (l.over) { continue; }
        for (const p of l.parts) {
            let x = p.x;
            const s = p.st.size;
            for (const c of chunks(p.text, p.st)) {
                if (c.trim()) { put(mapSubs(mul(node.m, [s, 0, 0, s, x, l.y - p.st.base]), await shape(c, p.st)), p.fill); }
                x += widthOf(c, p.st);
            }
            put(line(node.m, p.x, l.y - p.st.base, p.w, p.st), p.fill);
        }
    }
    return out;
}
// Create Outlines: one object in place of the text, or null when it is empty
export async function textPaths(d, node) {
    const l = await outlines(node, d);
    if (!l.length) { return null; }
    // letters that overlap (script fonts) must not knock holes into each other
    l.forEach(function (n) { if (n.subs.length < 400) { try { n.subs = unite([{ subs: n.subs, rule: "nonzero" }]); } catch (e) { /* the raw outlines do as well */ } } });
    const o = {};
    ["opacity", "blend", "fx"].forEach(function (k) { if (node[k] !== undefined) { o[k] = node[k]; } });
    o.name = node.name || textOf(node).slice(0, 40);
    return l.length === 1 ? Object.assign(l[0], o) : make(d, "group", Object.assign({ children: l }, o));
}

/* ---------- opening and saving ---------- */

function password(again) {
    return new Promise(function (ok) {
        const f = el("input.field", { type: "password", autocomplete: "off" });
        dialog({ title: T("Password"), body: el("div.form", el("p", again ? T("The password is wrong. Please try again.") : T("This file is protected. Enter its password to open it.")), f), cancel: function () { ok(null); }, buttons: [{ label: T("Cancel"), cancel: true }, { label: T("OK"), main: true, run: function () { ok(f.value); } }] });
    });
}
export function openEnv(progress) {
    return { pdfjs: pdfjs, PDFLib: PDFLib, cMapUrl: "lib/pdfjs/cmaps/", text: app.prefs.textOpen === "edit" || app.prefs.textOpen === "outline" ? app.prefs.textOpen : "auto", fontReady: fontReady, encodeImage: encodeImage, password: password, progress: progress };
}
export async function saveEnv(o) { return Object.assign({ PDFLib: await PDFLib(), outline: outlines, raster: raster }, o); }

on("tab", function () { if (doc()) { readyFonts(doc()).then(function () { emit("view"); }); } });

