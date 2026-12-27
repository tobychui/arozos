/*
    Photo Studio - picture files: what a file is, and pictures to and from
    samples. PNG, TIFF, GIF and BMP are written here by hand (js/io), the
    rest is left to the browser.
*/

import { T } from "./state.js";
import { el } from "./ui.js";
import { readPNG, isPNG, writePNG } from "../io/png.js";
import { readTIFF, isTIFF, writeTIFF, readIFD } from "../io/tiff.js";
import { quantize, writeGIF, writeBMP, dressJPEG, jpegInfo, isTGA, readTGA } from "../io/small.js";
import { readProfile, toSRGB } from "../core/icc.js";
import { Raster } from "../core/raster.js";
import { setDecoder } from "./render.js";

export const RAW = [".arw", ".sr2", ".srf", ".cr2", ".cr3", ".crw", ".dng", ".nef", ".nrw", ".orf", ".raf", ".rw2", ".rwl", ".pef", ".srw", ".erf", ".kdc", ".dcr", ".mrw", ".3fr", ".fff", ".iiq", ".mos", ".mef", ".x3f", ".raw"];
export const extOf = function (n) { const m = /\.[^./\\]+$/.exec(String(n || "")); return m ? m[0].toLowerCase() : ""; };
export const baseOf = function (n) { return String(n || "").replace(/^.*[/\\]/, "").replace(/\.[^.]*$/, ""); };
const str = function (b, p, n) { let s = ""; for (let i = 0; i < n && p + i < b.length; i++) { s += String.fromCharCode(b[p + i]); } return s; };

// what is in the file, by its first bytes; the name decides only between TIFF and the raw files that look like it
export function kindOf(b, name) {
    const e = extOf(name), h = str(b, 0, 16);
    if (h.slice(0, 4) === "8BPS") { return "psd"; }
    if (isPNG(b)) { return "png"; }
    if (h.slice(0, 4) === "FUJI" || h.slice(0, 4) === "FOVb" || h.slice(0, 4) === "IIRO" || h.slice(0, 4) === "IIRS" || h.slice(0, 4) === "MMOR" || h.slice(0, 2) === "II" && b[2] === 0x55 || h.slice(6, 14) === "HEAPCCDR" || h.slice(1, 4) === "MRM") { return "raw"; }
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { return "jpeg"; }
    if (isTIFF(b)) { if (RAW.includes(e)) { return "raw"; } const v = new DataView(b.buffer, b.byteOffset, b.byteLength), le = b[0] === 73, d = readIFD(b, v, le, v.getUint32(4, le)); return d && (d[50706] || (d[262] && (d[262][0] === 32803 || d[262][0] === 34892))) || str(b, 8, 2) === "CR" ? "raw" : "tiff"; }
    if (h.slice(0, 4) === "GIF8") { return "gif"; }
    if (h.slice(0, 2) === "BM") { return "bmp"; }
    if (h.slice(0, 4) === "RIFF" && str(b, 8, 4) === "WEBP") { return "webp"; }
    if (h.slice(4, 8) === "ftyp") { const m = str(b, 8, 40); return /crx /.test(m) ? "raw" : /avi[fs]/.test(m) ? "avif" : /hei[cfmsx]|hev[cx]|mif1|msf1/.test(m) ? "heic" : ""; }
    if (h.slice(0, 2) === "PK" && /image\/openraster/.test(str(b, 0, 120))) { return "ora"; }
    if (/^\s*(<\?xml|<!--|<!DOCTYPE svg|<svg)/i.test(new TextDecoder().decode(b.subarray(0, 300)).replace(/^\ufeff/, "")) && /<svg/i.test(new TextDecoder().decode(b.subarray(0, 4000)))) { return "svg"; }
    if (h.slice(0, 4) === "\0\0\x01\0") { return "ico"; }
    if (RAW.includes(e)) { return "raw"; }
    if (e === ".ora") { return "ora"; }
    return e === ".tga" && isTGA(b) ? "tga" : "";
}
const MIME = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", avif: "image/avif", heic: "image/heic", svg: "image/svg+xml", ico: "image/x-icon", tiff: "image/tiff", psd: "image/vnd.adobe.photoshop", ora: "image/openraster" };
export const mimeOf = function (k) { return MIME[k] || "application/octet-stream"; };

/* ---------- through the browser ---------- */

// samples of anything the browser can draw; colours below clear pixels survive when WebGL can take the picture
export async function fromBlob(blob, o) {
    o = o || {};
    let im = null;
    try { im = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: o.raw ? "none" : "default" }); } catch (e) { im = await viaTag(blob); }
    try { return samplesOf(im, blob.type !== "image/jpeg"); } finally { if (im.close) { im.close(); } }
}
function viaTag(blob) { return new Promise(function (ok, bad) { const i = new Image(), u = URL.createObjectURL(blob); i.onload = function () { URL.revokeObjectURL(u); ok(i); }; i.onerror = function () { URL.revokeObjectURL(u); bad(new Error("The file could not be read")); }; i.src = u; }); }
let gl = null;
export function samplesOf(im, alpha) {
    const w = im.naturalWidth || im.width, h = im.naturalHeight || im.height;
    if (!w || !h) { throw new Error("The file could not be read"); }
    if (alpha) {
        try {
            if (!gl) { gl = el("canvas").getContext("webgl2", { alpha: true, premultipliedAlpha: false }); }
            if (gl && Math.max(w, h) <= gl.getParameter(gl.MAX_TEXTURE_SIZE) && !gl.isContextLost()) {
                const t = gl.createTexture(), f = gl.createFramebuffer(), d = new Uint8ClampedArray(w * h * 4);
                gl.bindTexture(gl.TEXTURE_2D, t);
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, im);
                gl.bindFramebuffer(gl.FRAMEBUFFER, f);
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
                const good = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
                if (good) { gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(d.buffer)); }
                gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(f); gl.deleteTexture(t);
                if (good && gl.getError() === 0) { return { w: w, h: h, d: d }; }
            }
        } catch (e) { gl = null; }
    }
    const c = el("canvas", { width: w, height: h }), g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(im, 0, 0);
    return { w: w, h: h, d: g.getImageData(0, 0, w, h).data };
}
// a canvas with 8 bit samples of a picture
export function toCanvas(p) { const c = el("canvas", { width: p.w, height: p.h }), d = p.max > 255 ? Uint8ClampedArray.from(p.d, function (v) { return v / 257; }) : p.d; c.getContext("2d").putImageData(new ImageData(d instanceof Uint8ClampedArray ? d : new Uint8ClampedArray(d), p.w, p.h), 0, 0); return c; }
export function blobOf(c, type, q) { return new Promise(function (ok, bad) { c.toBlob(function (b) { if (b && b.type === type) { ok(b); } else { bad(new Error("This browser cannot write this format")); } }, type, q); }); }

/* ---------- reading ---------- */

/*
    A flat picture: { w, h, max, d, gray, dpi, icc, notes }. The colours are
    turned to sRGB; how a browser, a camera or another program would show it.
*/
export async function readImage(b, name, o) {
    o = o || {};
    const k = kindOf(b, name), notes = [], blob = function () { return new Blob([b], { type: mimeOf(k) }); };
    let p = null;
    if (k === "png") { p = await readPNG(b); } else if (k === "tiff") {
        p = await readTIFF(b, { jpeg: function (j) { return fromBlob(new Blob([j], { type: "image/jpeg" })); } });
        if (p.note === "cmyk") { notes.push("The CMYK colors were converted to RGB."); }
        if (p.note === "float") { notes.push("32 bit samples were converted to 16 bit."); }
    } else if (k === "tga") { p = readTGA(b); } else if (k === "svg") {
        const u = new TextDecoder().decode(b), m = /<svg[^>]*>/i.exec(u) || [""], num = function (a) { const q = new RegExp("\\s" + a + "\\s*=\\s*[\"']\\s*([\\d.]+)(px)?\\s*[\"']", "i").exec(m[0]); return q ? parseFloat(q[1]) : 0; }, vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(m[0]);
        let w = num("width") || (vb ? +vb[1] : 0) || 800, h = num("height") || (vb ? +vb[2] : 0) || 600;
        if (o.size) { const s = await o.size(w, h); if (!s) { throw Object.assign(new Error("cancelled"), { quiet: true }); } w = s[0]; h = s[1]; }
        const i = await viaTag(blob()), c = el("canvas", { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
        c.getContext("2d").drawImage(i, 0, 0, c.width, c.height);
        p = Object.assign(samplesOf(c, true), { max: 255 });
    } else if (k === "heic" && o.path) { p = Object.assign(await fromBlob(await o.shown()), { max: 255 }); } else {
        const i = k === "jpeg" ? jpegInfo(b) : null;
        p = Object.assign(await fromBlob(blob()), { max: 255, dpi: i ? i.dpi : 0, gray: !!i && i.comps === 1 });
        if (i && i.comps === 4) { notes.push("The CMYK colors were converted to RGB."); }
    }
    if (p.icc) { const pr = readProfile(p.icc); if (pr && pr.m && !pr.srgb) { toSRGB(p.d, p.max, pr); notes.push(T("The colors were converted from the profile %1 to sRGB.", pr.name || "RGB")); } p.icc = null; }
    if (p.w * p.h > 4e8) { throw new Error("The picture is too large"); }
    return Object.assign(p, { kind: k, notes: notes, max: p.max || 255, dpi: p.dpi > 1 && p.dpi < 10000 ? Math.round(p.dpi * 100) / 100 : 72 });
}
export function rasterOf(p) { return Raster.fromRect(4, p.max, 0, 0, p.w, p.h, p.d); }
setDecoder(async function (b, name) { const p = await readImage(b, name); return { r: rasterOf(p), w: p.w, h: p.h }; });

/* ---------- writing ---------- */

export const has = { webp: false, avif: false };
export async function learnFormats() { const c = el("canvas", { width: 2, height: 2 }); for (const k of ["webp", "avif"]) { has[k] = await blobOf(c, "image/" + k, 0.5).then(function () { return true; }, function () { return false; }); } }

// laid over a colour, for formats without transparency
export function flat(p, c) { const k = p.max, m = (c || [255, 255, 255]).map(function (v) { return k > 255 ? v * 257 : v; }), d = p.d.slice(); for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; if (a < k) { for (let q = 0; q < 3; q++) { d[i + q] = (d[i + q] * a + m[q] * (k - a)) / k + (k > 255 ? 0.5 : 0); } d[i + 3] = k; } } return Object.assign({}, p, { d: d }); }
export function isClear(p) { for (let i = 3; i < p.d.length; i += 4) { if (p.d[i] < p.max) { return true; } } return false; }
/*
    A picture { w, h, max, d } as a file. o: { q 0..100, matte, dpi, icc, gray,
    deep, colors, dither, alpha, inter, pack }
*/
export async function writeImage(p, kind, o) {
    o = o || {};
    const clear = o.alpha !== false && isClear(p), p8 = p.max > 255 && !(o.deep !== false && (kind === "png" || kind === "tiff") && !o.colors) ? Object.assign({}, p, { max: 255, d: Uint8ClampedArray.from(p.d, function (v) { return v / 257; }) }) : p;
    if (kind === "png") { if (o.colors) { const q = quantize(p8.d, p.w, p.h, o.colors, { dither: (o.dither === undefined ? 100 : o.dither) / 100, alpha: clear, matte: o.matte }); return writePNG({ w: p.w, h: p.h, d: q.d }, { palette: q.pal, dpi: o.dpi }); } return writePNG(clear ? p8 : flat(p8, o.matte), { alpha: clear, gray: o.gray, dpi: o.dpi, icc: o.icc }); }
    if (kind === "tiff") { return writeTIFF(clear ? p8 : flat(p8, o.matte), { alpha: clear, gray: o.gray, dpi: o.dpi, icc: o.icc, pack: o.pack }); }
    if (kind === "gif") { const q = quantize(p8.d, p.w, p.h, o.colors || 256, { dither: (o.dither === undefined ? 100 : o.dither) / 100, alpha: clear, matte: o.matte }); return writeGIF({ w: p.w, h: p.h, pal: q.pal, d: q.d }, { inter: o.inter }); }
    if (kind === "bmp") { return writeBMP(flat(p8, o.matte), { dpi: o.dpi }); }
    const type = mimeOf(kind), b = await blobOf(toCanvas(kind === "jpeg" || !clear ? flat(p8, o.matte) : p8), type, (o.q === undefined ? 90 : o.q) / 100), u = new Uint8Array(await b.arrayBuffer());
    return kind === "jpeg" ? dressJPEG(u, { dpi: o.dpi, icc: o.icc }) : u;
}
