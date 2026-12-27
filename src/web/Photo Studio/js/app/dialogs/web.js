/*
    Photo Studio - Save for Web, layers and paths as files, files as layers,
    facts about the document, and printing
*/

import { app, T, now, addTab, keepPrefs, emit } from "../state.js";
import { el, dialog, form, select, numField, slideRow, check, well, busy, toast, radio, lenText } from "../ui.js";
import { FORMATS, writable, bytesOf, saveBytes, pickFiles, readAny, inAroz, pick, upload, dirOf } from "../files.js";
import { writeImage, baseOf, blobOf, toCanvas, fromBlob, mimeOf, flat, isClear, has } from "../images.js";
import { resizeRect } from "../../core/transform.js";
import { walk, layer, put, document as makeDoc, extent, weight } from "../../core/model.js";
import { meet, outer, Raster } from "../../core/raster.js";
import { pieces } from "../../core/path.js";
import { writeZip } from "../../io/zip.js";
import { readProfile } from "../../core/icc.js";
import { fail } from "../commands.js";
import { canvasBox, picture, seen, stop } from "../ops.js";

const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
const sizeText = function (n) { return n < 1000 ? n + " B" : n < 1e6 ? (n / 1024).toFixed(n < 1e5 ? 2 : 1) + " KB" : (n / 1048576).toFixed(2) + " MB"; };
const clean = function (n) { return String(n).replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").trim().slice(0, 100) || "-"; };

const PRE = [["GIF 32 Dithered", { kind: "gif", colors: 32, dither: 88 }], ["GIF 64 Dithered", { kind: "gif", colors: 64, dither: 88 }], ["GIF 128 Dithered", { kind: "gif", colors: 128, dither: 88 }], ["JPEG High", { kind: "jpeg", q: 60 }], ["JPEG Medium", { kind: "jpeg", q: 30 }], ["JPEG Low", { kind: "jpeg", q: 10 }], ["PNG-8 128 Dithered", { kind: "png8", colors: 128, dither: 88 }], ["PNG-24", { kind: "png" }], ["WebP High", { kind: "webp", q: 80 }], ["WebP Medium", { kind: "webp", q: 60 }], ["AVIF High", { kind: "avif", q: 70 }]];
export function saveForWeb() {
    const st = now(), all = seen(st, canvasBox(st), { max: 255 }), o = Object.assign({ kind: "jpeg", q: 60, colors: 256, dither: 100, alpha: true, matte: [255, 255, 255], inter: false, tab: "opt" }, app.prefs.web), clear = isClear({ d: all, max: 255 });
    let W = st.w, H = st.h, how = "bicubic", pic = { w: st.w, h: st.h, max: 255, d: all }, z = 1, made = null, mine = 0, timer = 0;
    const cv = el("canvas"), view = el("div.wb-view", cv), info = el("div.wb-info"), opts = el("div.form"), kinds = [["gif", "GIF"], ["jpeg", "JPEG"], ["png8", "PNG-8"], ["png", "PNG-24"], ["webp", "WebP"], ["avif", "AVIF"]].filter(function (k) { return !(k[0] in has) || has[k[0]]; });
    if (!kinds.some(function (k) { return k[0] === o.kind; })) { o.kind = "jpeg"; }
    const zoomed = function () { cv.style.width = cv.width * z + "px"; cv.style.height = cv.height * z + "px"; };
    const show = function (c) { cv.width = c.width; cv.height = c.height; cv.getContext("2d").drawImage(c, 0, 0); zoomed(); };
    const go = async function () {
        const n = ++mine;
        view.classList.add("run");
        try {
            if (pic.w !== W || pic.h !== H) { pic = { w: W, h: H, max: 255, d: W === st.w && H === st.h ? all : resizeRect(all, st.w, st.h, W, H, 4, 255, how) }; }
            const kind = o.kind === "png8" ? "png" : o.kind, b = await writeImage(pic, kind, { q: o.q, colors: /gif|png8/.test(o.kind) ? o.colors : 0, dither: o.dither, alpha: o.alpha, matte: o.matte, inter: o.inter, dpi: 0 });
            if (n !== mine) { return; }
            made = b;
            if (o.tab === "orig") { show(toCanvas(pic)); } else { const p = await fromBlob(new Blob([b], { type: mimeOf(kind) })); if (n !== mine) { return; } show(toCanvas(p)); }
            const secs = b.length * 8 / 5e6;
            info.textContent = kinds.find(function (k) { return k[0] === o.kind; })[1] + "\n" + sizeText(b.length) + "\n" + T("%1 sec at 5 Mbps", secs < 1 ? secs.toFixed(2) : Math.round(secs)) + "\n" + W + " \u00D7 " + H;
        } catch (e) { if (n === mine) { fail(e); } } finally { if (n === mine) { view.classList.remove("run"); } }
    };
    const fresh = function () { clearTimeout(timer); timer = setTimeout(go, 120); };
    const build = function () {
        const slide = function (k, label, a, b) { return slideRow({ label: T(label), min: a, max: b, value: o[k], put: function (v) { o[k] = v; fresh(); } }); };
        opts.replaceChildren.apply(opts, [
            row(T("Preset:"), select([["", T("Custom")]].concat(PRE.filter(function (p) { return kinds.some(function (k) { return k[0] === p[1].kind; }); }).map(function (p) { return [p[0], p[0]]; })), "", function (v) { const p = PRE.find(function (q) { return q[0] === v; }); if (p) { Object.assign(o, p[1]); build(); fresh(); } })),
            row(T("Format:"), select(kinds, o.kind, function (v) { o.kind = v; build(); fresh(); })),
            /jpeg|webp|avif/.test(o.kind) ? row(T("Quality:"), select([[10, T("Low")], [30, T("Medium")], [60, T("High")], [80, T("Very High")], [100, T("Maximum")], [-1, T("Custom")]], [10, 30, 60, 80, 100].includes(o.q) ? o.q : -1, function (v) { if (v > 0) { o.q = v; build(); fresh(); } })) : null, /jpeg|webp|avif/.test(o.kind) ? slide("q", "Quality", 0, 100) : null,
            /gif|png8/.test(o.kind) ? slide("colors", "Colors", 2, 256) : null, /gif|png8/.test(o.kind) ? slide("dither", "Dither", 0, 100) : null,
            clear && o.kind !== "jpeg" ? check(T("Transparency"), o.alpha, function (v) { o.alpha = v; fresh(); }) : null, clear ? row(T("Matte:"), well(o.matte, function (c) { o.matte = c; fresh(); })) : null, o.kind === "gif" ? check(T("Interlaced"), o.inter, function (v) { o.inter = v; fresh(); }) : null
        ].filter(Boolean));
    };
    const fw = numField({ value: W, min: 1, max: 30000, unit: "px", width: 74, put: function (v) { W = Math.round(v); H = Math.max(1, Math.round(W * st.h / st.w)); fh.set(H); fp.set(W / st.w * 100); fresh(); } }), fh = numField({ value: H, min: 1, max: 30000, unit: "px", width: 74, put: function (v) { H = Math.round(v); W = Math.max(1, Math.round(H * st.w / st.h)); fw.set(W); fp.set(W / st.w * 100); fresh(); } }), fp = numField({ value: 100, min: 0.1, max: 1000, unit: "%", digits: 1, width: 74, put: function (v) { W = Math.max(1, Math.round(st.w * v / 100)); H = Math.max(1, Math.round(st.h * v / 100)); fw.set(W); fh.set(H); fresh(); } });
    const tabs = el("div.wb-tabs", [["orig", "Original"], ["opt", "Optimized"]].map(function (q) { return el("button" + (o.tab === q[0] ? ".on" : ""), { type: "button", onclick: function () { o.tab = q[0]; Array.from(tabs.children).forEach(function (b, i) { b.classList.toggle("on", (i ? "opt" : "orig") === q[0]); }); go(); } }, T(q[1])); }));
    const zs = select([[0.25, "25%"], [0.5, "50%"], [1, "100%"], [2, "200%"], [4, "400%"], [8, "800%"], [0, T("Fit in View")]], 1, function (v) { z = v || Math.min(1, (view.clientWidth - 12) / W, (view.clientHeight - 12) / H); zoomed(); });
    dialog({
        title: T("Save for Web"), cls: "web", body: el("div.wb", el("div.wb-left", tabs, view, el("div.wb-foot", zs, info)), el("div.wb-right", opts, el("fieldset", el("legend", T("Image Size")), el("div.form", row(T("Width:"), fw), row(T("Height:"), fh), row(T("Percent:"), fp), row(T("Quality:"), select([["nearest", T("Nearest Neighbor")], ["bilinear", T("Bilinear")], ["bicubic", T("Bicubic")], ["smoother", T("Bicubic Smoother")], ["sharper", T("Bicubic Sharper")]], how, function (v) { how = v; pic.w = 0; fresh(); })))))),
        gone: function () { clearTimeout(timer); mine++; },
        buttons: [{ label: T("Save..."), main: true, run: async function () { clearTimeout(timer); await go(); if (!made) { return false; } app.prefs.web = Object.assign({}, o); keepPrefs(); const e = FORMATS[o.kind === "png8" ? "png" : o.kind].ext; try { return await saveBytes(made, clean(baseOf(app.tab.file.name)) + e, e); } catch (x) { fail(x); return false; } } }, { label: T("Cancel"), cancel: true }]
    });
    build(); go();
}

/* ---------- many files ---------- */

// writes files into a folder of ArozOS, or gives them as one zip file
async function manyOut(list, name) {
    if (inAroz()) {
        const f = (await pick("folder", false, { path_memory_key: "export" }))[0];
        if (!f) { return; }
        const dir = f.filepath.replace(/\/?$/, "/");
        let i = 0;
        for (const q of list) { busy(T("Saving %1...", q[0]), i++ / list.length); await upload(q[1], dir + q[0], q[0], "application/octet-stream"); }
        busy();
        toast(T("Files saved: %1", list.length));
        return;
    }
    await saveBytes(await writeZip(list.map(function (q) { return [q[0], q[1], false]; })), name + ".zip", ".zip");
}
export function exportLayers() {
    const st = now(), kinds = writable().filter(function (k) { return k !== "ora" && k !== "psb"; });
    form(T("Export Layers to Files"), [{ key: "pre", label: T("File Name Prefix:"), type: "text", value: clean(baseOf(app.tab.file.name)) }, { key: "vis", label: T("Visible Layers Only"), type: "check", value: false }, { key: "kind", label: T("File Type:"), type: "pick", value: "png", options: kinds.map(function (k) { return [k, T(FORMATS[k].label)]; }) }, { key: "trim", label: T("Trim Layers"), type: "check", value: true }, { key: "q", label: T("Quality:"), type: "slide", value: 90, min: 1, max: 100, unit: "%" }], async function (v) {
        const l = [], out = [], all = canvasBox(st);
        walk(st.layers, function (q) { if (v.vis && !q.on) { return false; } if (q.kind !== "group" && q.kind !== "adjust") { l.push(q); } return true; });
        try {
            for (let i = 0; i < l.length; i++) {
                busy(T("Exporting %1...", l[i].name), i / l.length);
                const e = extent(l[i]), r = v.trim ? e && meet(outer(e), all) : all;
                if (!r) { continue; }
                const alone = put(st, { sel: null, layers: [Object.assign({}, l[i], { on: true, clip: false, bg: undefined })] }), name = clean((v.pre ? v.pre + "_" : "") + String(i).padStart(4, "0") + "_" + l[i].name) + FORMATS[v.kind].ext, d = seen(alone, r);
                if (v.kind === "psd") { const s = makeDoc({ w: r.w, h: r.h, dpi: st.dpi, max: st.max, mode: st.mode, layers: [layer("pixel", { name: l[i].name, r: Raster.fromRect(4, st.max, 0, 0, r.w, r.h, d) })] }); out.push([name, await new Blob((await bytesOf(s, "psd", {})).parts).arrayBuffer().then(function (b) { return new Uint8Array(b); })]); } else { out.push([name, await writeImage({ w: r.w, h: r.h, max: st.max, d: d }, v.kind, { q: v.q, dpi: st.dpi, gray: st.mode === "gray" })]); }
            }
            busy();
            if (!out.length) { stop("There are no layers with pixels to export."); }
            await manyOut(out, clean(v.pre || "layers"));
        } catch (e) { fail(e); } finally { busy(); }
    });
}
const N = function (v) { return String(Math.round(v * 1000) / 1000); };
function svgPath(subs) {
    let d = "", was = null;
    const end = function () { if (was && was.closed) { d += "Z"; } };
    pieces(subs, function (x0, y0, x1, y1, x2, y2, x3, y3, s) { if (s !== was) { end(); d += "M" + N(x0) + " " + N(y0); was = s; } d += Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x3 - x2, y3 - y2) < 1e-6 ? "L" + N(x3) + " " + N(y3) : "C" + [x1, y1, x2, y2, x3, y3].map(N).join(" "); });
    end();
    return d;
}
export async function exportPaths() {
    const st = now(), esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; }); }, out = [], add = function (name, subs, x, y, fill) { if (subs && subs.length) { out.push('<path id="' + esc(name).replace(/\s+/g, "_") + '"' + (x || y ? ' transform="translate(' + N(x) + " " + N(y) + ')"' : "") + ' d="' + svgPath(subs) + '" fill-rule="evenodd" ' + (fill ? 'fill="' + fill + '"' : 'fill="none" stroke="#000"') + "/>"); } };
    walk(st.layers, function (l) { if (l.kind === "shape") { const f = l.shape.fillOn !== false && l.shape.fill; add(l.name, l.shape.subs, l.x, l.y, f ? (f.t === "color" ? "rgb(" + f.c.map(Math.round).join(",") + ")" : "#808080") : ""); } else if (l.vmask) { add(l.name, l.vmask.subs, 0, 0, ""); } return true; });
    st.paths.forEach(function (p) { add(p.name, p.subs, 0, 0, ""); });
    if (!out.length) { stop("There are no paths in this document."); }
    await saveBytes(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="' + st.w + '" height="' + st.h + '" viewBox="0 0 ' + st.w + " " + st.h + '">\n' + out.join("\n") + "\n</svg>\n"), clean(baseOf(app.tab.file.name)) + ".svg", ".svg");
}
// every file becomes a layer of one new document
export async function loadStack() {
    const l = [];
    try {
        for (const f of await pickFiles([".psd", ".psb", ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif"], true)) { busy(T("Opening %1...", f.name)); const r = await readAny(f.bytes, f.name, f.path); if (r) { l.push([f.name, r.st]); } }
        busy();
        if (!l.length) { return; }
        const w = Math.max.apply(null, l.map(function (q) { return q[1].w; })), h = Math.max.apply(null, l.map(function (q) { return q[1].h; })), max = Math.max.apply(null, l.map(function (q) { return q[1].max; }));
        const layers = l.map(function (q) { const s = q[1], only = s.layers[0]; if (s.layers.length === 1 && only.kind === "pixel") { return layer("pixel", { name: baseOf(q[0]), r: only.r.toMax(max), x: only.x, y: only.y }); } return layer("pixel", { name: baseOf(q[0]), r: Raster.fromRect(4, max, 0, 0, s.w, s.h, picture(s, canvasBox(s), { max: max })).trim() }); });
        addTab(makeDoc({ w: w, h: h, dpi: l[0][1].dpi, max: max, layers: layers, active: [layers[layers.length - 1].id] }), { kind: "psd" }, "Load Files into Stack");
        app.tab.hist.saved = null;
        emit("file");
    } catch (e) { fail(e); } finally { busy(); }
}

/* ---------- facts, printing ---------- */

export function fileInfo() {
    const st = now(), f = app.tab.file, count = {}, line = function (a, b) { return el("div", el("b", T(a)), el("span", b)); };
    walk(st.layers, function (l) { count[l.kind] = (count[l.kind] || 0) + 1; return true; });
    const names = { pixel: "Pixel layers", group: "Groups", text: "Type layers", shape: "Shape layers", smart: "Smart objects", fill: "Fill layers", adjust: "Adjustment layers" };
    let icc = "sRGB";
    if (st.icc) { try { icc = readProfile(st.icc).name || T("Embedded profile"); } catch (e) { icc = T("Embedded profile"); } }
    dialog({ title: T("File Info"), side: true, cls: "info", body: el("div.fi", line("Name:", f.name), line("Folder:", f.path ? dirOf(f.path) : T("Not saved yet")), line("Format:", T(FORMATS[f.kind] ? FORMATS[f.kind].label : String(f.kind).toUpperCase())), line("Dimensions:", st.w + " \u00D7 " + st.h + " px (" + ((st.w * st.h) / 1e6).toFixed(1) + " MP)"), line("Print Size:", lenText(st.w, "cm") + " \u00D7 " + lenText(st.h, "cm")), line("Resolution:", Math.round(st.dpi * 100) / 100 + " " + T("Pixels/Inch")), line("Color Mode:", T(st.mode === "gray" ? "Grayscale" : "RGB Color") + ", " + (st.max > 255 ? 16 : 8) + " bit"), line("Color Profile:", icc), line("Memory:", sizeText(weight([st]))), Object.keys(count).map(function (k) { return line(names[k] + ":", String(count[k])); }), line("Channels:", String((st.mode === "gray" ? 1 : 3) + st.channels.length)), line("Paths:", String(st.paths.length))) });
}
export function print() {
    const st = now(), mm = function (px) { return px / st.dpi * 25.4; };
    let turn = st.w > st.h ? "landscape" : "portrait";
    form(T("Print"), [{ key: "fit", label: T("Scale to Fit Media"), type: "check", value: mm(st.w) > 200 || mm(st.h) > 287 }, { key: "k", label: T("Scale:"), value: 100, min: 1, max: 1000, unit: "%" }, { key: "mid", label: T("Center"), type: "check", value: true }, { type: "node", node: radio("printturn", [["portrait", T("Portrait")], ["landscape", T("Landscape")]], st.w > st.h ? "landscape" : "portrait", function (v) { turn = v; }) }], async function (v) {
        busy(T("Preparing the page..."));
        try {
            const p = flat({ w: st.w, h: st.h, max: 255, d: seen(st, canvasBox(st), { max: 255 }) }), url = URL.createObjectURL(await blobOf(toCanvas(p), "image/png")), f = el("iframe", { style: "position:fixed;width:0;height:0;border:0;right:0;bottom:0" });
            document.body.appendChild(f);
            const d = f.contentDocument, css = d.createElement("style"), im = d.createElement("img");
            css.textContent = "@page{size:" + turn + ";margin:8mm}html,body{margin:0;height:100%}body{display:flex;align-items:" + (v.mid ? "center" : "flex-start") + ";justify-content:" + (v.mid ? "center" : "flex-start") + "}img{" + (v.fit ? "max-width:100%;max-height:98vh;width:" + (st.w >= st.h ? "100%" : "auto") + ";height:auto" : "width:" + mm(st.w) * v.k / 100 + "mm;height:" + mm(st.h) * v.k / 100 + "mm") + "}";
            d.head.appendChild(css); d.body.appendChild(im);
            await new Promise(function (ok, bad) { im.onload = ok; im.onerror = function () { bad(new Error("The page could not be made")); }; im.src = url; });
            busy();
            f.contentWindow.onafterprint = function () { setTimeout(function () { f.remove(); URL.revokeObjectURL(url); }, 500); };
            f.contentWindow.focus(); f.contentWindow.print();
        } catch (e) { fail(e); } finally { busy(); }
    }, { ok: T("Print...") });
}
