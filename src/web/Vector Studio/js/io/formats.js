/*
    Vector Studio - which reader and writer belongs to which file

    openBytes() looks at the content of a file, not at its name. The heavy
    libraries (pdf.js, pdf-lib) are asked for only when a file needs them:
    env.pdfjs() and env.PDFLib() load them.
*/

import { readSvg } from "./svgin.js";
import { writeSvg } from "./svgout.js";
import { readPdf } from "./pdfin.js";
import { writePdf, readNative } from "./pdfout.js";
import { isCode, readCode, readPrivate } from "./aiin.js";

export const FORMATS = {
    svg: { label: "SVG", ext: ".svg", mime: "image/svg+xml", edit: true },
    svgz: { label: "SVG compressed", ext: ".svgz", mime: "image/svg+xml", edit: true },
    ai: { label: "AI", ext: ".ai", mime: "application/pdf", edit: true },
    pdf: { label: "PDF", ext: ".pdf", mime: "application/pdf", edit: true },
    png: { label: "PNG", ext: ".png", mime: "image/png" },
    jpg: { label: "JPEG", ext: ".jpg", mime: "image/jpeg" },
    webp: { label: "WebP", ext: ".webp", mime: "image/webp" }
};
// what a drawing without a file is saved as
export const NEW_KIND = "ai";
export const OPEN_EXT = [".svg", ".svgz", ".ai", ".pdf", ".eps"];
export const PLACE_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".svgz", ".ai", ".pdf", ".eps"];

export function extOf(name) { const m = /\.[A-Za-z0-9]+$/.exec(name || ""); return m ? m[0].toLowerCase() : ""; }
export function baseOf(name) { return String(name || "").replace(/^.*[\\/]/, "").replace(/\.[A-Za-z0-9]{1,5}$/, ""); }

async function pump(bytes, stream) {
    const w = stream.writable.getWriter();
    w.write(bytes).catch(function () { });
    w.close().catch(function () { });
    return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}
export function gzip(bytes) { return pump(bytes, new CompressionStream("gzip")); }
export function gunzip(bytes) { return pump(bytes, new DecompressionStream("gzip")); }

export function decodeText(b) {
    if (b[0] === 0xFF && b[1] === 0xFE) { return new TextDecoder("utf-16le").decode(b); }
    if (b[0] === 0xFE && b[1] === 0xFF) { return new TextDecoder("utf-16be").decode(b); }
    let head = "";
    for (let i = 0; i < Math.min(200, b.length); i++) { head += String.fromCharCode(b[i]); }
    const m = /^[^<]*<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i.exec(head);
    if (m && !/^utf-?8$/i.test(m[1])) { try { return new TextDecoder(m[1]).decode(b); } catch (e) { /* an unknown name: go on with UTF-8 */ } }
    return new TextDecoder("utf-8").decode(b);
}

// "svg", "svgz", "pdf", "code", "image" or null
export function kindOf(b) {
    if (b[0] === 0x1F && b[1] === 0x8B) { return "svgz"; }
    let head = "";
    for (let i = 0; i < Math.min(1024, b.length); i++) { head += String.fromCharCode(b[i]); }
    if (head.indexOf("%PDF-") >= 0) { return "pdf"; }
    if (isCode(b)) { return "code"; }
    if (/^\x89PNG|^\xFF\xD8\xFF|^GIF8|^BM|^RIFF....WEBP/.test(head)) { return "image"; }
    const text = decodeText(b.subarray(0, 65536));
    return /<([\w-]+:)?svg[\s>]/.test(text) || /^\s*(\ufeff)?<\?xml|<!DOCTYPE svg/i.test(text) ? "svg" : null;
}

/*
    openBytes(bytes, name, env) -> { doc, notes, links, native, kind, changed }
    env: pdfjs(), PDFLib(), cMapUrl, text, fontReady, encodeImage, password, progress
*/
export async function openBytes(bytes, name, env) {
    const title = baseOf(name) || "Untitled-1", kind = kindOf(bytes);
    if (!bytes.length) { throw new Error("The file is empty"); }
    if (kind === "svg" || kind === "svgz") {
        let b = bytes;
        if (kind === "svgz") { try { b = await gunzip(bytes); } catch (e) { throw new Error("The file is damaged"); } }
        return Object.assign({ kind: kind }, readSvg(decodeText(b), { name: title }));
    }
    if (kind === "code") { return Object.assign({ kind: "ai", links: [], native: false }, await readCode(bytes, { name: title })); }
    if (kind === "pdf") {
        const ending = extOf(name) === ".ai" ? "ai" : "pdf", P = await env.PDFLib(), own = await readNative(bytes, P);
        if (own && !own.changed) {
            const r = readSvg(own.svg, { name: title });
            return Object.assign(r, { kind: ending, native: true });
        }
        const r = await readPdf(bytes, Object.assign({}, env, { pdfjs: await env.pdfjs(), name: title }));
        const out = Object.assign({ kind: ending, links: [], native: false, changed: !!own }, r);
        // AI files saved without PDF content hold one page that only says so
        if (extOf(name) === ".ai" || ending === "ai") {
            const plain = await onlyNotice(r, bytes, env);
            if (plain) {
                const q = await readPrivate(bytes, P, { name: title });
                if (q) { return Object.assign({ kind: "ai", links: [], native: false }, q); }
            }
        }
        return out;
    }
    throw new Error("This kind of file cannot be opened. Vector Studio opens SVG, AI, PDF and EPS files.");
}

async function onlyNotice(r, bytes, env) {
    if (r.pages !== 1) { return false; }
    const lib = await env.pdfjs(), pdf = await lib.getDocument({ data: bytes.slice(), verbosity: 0, isEvalSupported: false }).promise;
    try {
        const text = (await (await pdf.getPage(1)).getTextContent()).items.map(function (i) { return i.str; }).join(" ").replace(/\s+/g, " ");
        return /without PDF Content|PDF.{0,3}Compatible File option/i.test(text);
    } catch (e) { return false; } finally { pdf.destroy(); }
}

/*
    saveBytes(doc, kind, o) -> { bytes, notes } for the formats that hold a
    document; pictures are made by the app.
*/
export async function saveBytes(doc, kind, o) {
    if (kind === "svg" || kind === "svgz") {
        const b = new TextEncoder().encode(writeSvg(doc, o));
        return { bytes: kind === "svgz" ? await gzip(b) : b, notes: [] };
    }
    if (kind === "ai" || kind === "pdf") { return writePdf(doc, o); }
    throw new Error("Unknown format");
}
