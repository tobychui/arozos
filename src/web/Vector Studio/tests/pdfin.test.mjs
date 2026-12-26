/*
    Reading AI and PDF files, with drawings of this repository.
*/
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, near, done } from "./check.mjs";
import { fitStops, readPdf } from "../js/io/pdfin.js";
import { fontFromName } from "../js/io/fontname.js";
import { writeSvg } from "../js/io/svgout.js";
import { readSvg } from "../js/io/svgin.js";
import { leaves, bounds, walk } from "../js/core/model.js";
import { rgbOf } from "../js/core/color.js";

const here = path.dirname(fileURLToPath(import.meta.url)), web = path.join(here, "..", "..");
const pdfjs = createRequire(import.meta.url)("../lib/pdfjs/pdf.js");
const opts = { pdfjs: pdfjs, encodeImage: async function () { return "data:image/png;base64,AAAA"; }, fontReady: async function () { return null; } };
export const load = function (f, more) { return readPdf(new Uint8Array(fs.readFileSync(f)), Object.assign({}, opts, more)); };

/* ----- font names ----- */
[["ABCDEF+MyriadPro-Bold", "Myriad Pro", 700, false], ["ArialMT", "Arial", 400, false], ["Arial-BoldItalicMT", "Arial", 700, true], ["TimesNewRomanPS-ItalicMT", "Times New Roman", 400, true],
    ["MyriadPro-SemiboldIt", "Myriad Pro", 600, true], ["Roboto-Light", "Roboto", 300, false], ["SourceSansPro-Black", "Source Sans Pro", 900, false], ["Helvetica", "Helvetica", 400, false]].forEach(function (t) {
    const f = fontFromName(t[0]);
    check("font " + t[0], f.family === t[1] && f.weight === t[2] && f.italic === t[3], JSON.stringify(f));
});

/* ----- gradient stops from samples ----- */
const sample = function (stops) {
    const out = [];
    for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        let k = 1;
        while (k < stops.length - 1 && t > stops[k][0]) { k++; }
        const a = stops[k - 1], b = stops[k], f = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))), p = rgbOf(a[1]), q = rgbOf(b[1]);
        out.push([t, "#" + p.map(function (v, c) { return Math.round(v + (q[c] - v) * f).toString(16).padStart(2, "0"); }).join("")]);
    }
    return out;
};
check("two stops", fitStops(sample([[0, "#ff0000"], [1, "#0000ff"]])).length === 2);
const three = fitStops(sample([[0, "#ff0000"], [0.5, "#00ff00"], [1, "#0000ff"]]));
check("a stop on a sample", three.length === 3 && three[1].o === 0.5 && three[1].c === "#00ff00", JSON.stringify(three));
const odd = fitStops(sample([[0, "#ff0000"], [0.35, "#00ff00"], [1, "#0000ff"]]));
check("a stop between samples", odd.length === 3 && Math.abs(odd[1].o - 0.35) < 0.01 && Math.abs(rgbOf(odd[1].c)[1] - 255) < 6, JSON.stringify(odd));

/* ----- real files ----- */
const files = ["img/system/drive.ai", "img/system/cluster.ai", "Camera/img/icons/format-switch.ai", "img/desktop/system_icon/user.ai"];
for (const f of files) {
    const r = await load(path.join(web, f));
    const l = leaves(r.doc.root.children), a = r.doc.artboards[0];
    check(f + ": objects", l.length > 0, l.length);
    const b = bounds(r.doc.root, true);
    check(f + ": lies on the artboard", b.x1 > a.x && b.y1 > a.y && b.x0 < a.x + a.w && b.y0 < a.y + a.h, JSON.stringify([a, b]));
    let bad = 0;
    walk(r.doc.root, function (n) { if (n !== r.doc.root && !n._p) { bad++; } });
    check(f + ": parents are linked", bad === 0, bad);
    const again = readSvg(writeSvg(r.doc));
    check(f + ": can be saved as SVG", leaves(again.doc.root.children).length === l.length, leaves(again.doc.root.children).length + " of " + l.length);
}
const drive = await load(path.join(web, "img/system/drive.ai"));
near("artboard width", drive.doc.artboards[0].w, 128, 0.01);
check("layer names", drive.doc.root.children.length >= 1 && drive.doc.root.children.every(function (l) { return l.type === "layer" && l.name; }), drive.doc.root.children.map(function (l) { return l.name; }).join());

let err = null;
try { await readPdf(new Uint8Array([1, 2, 3, 4]), opts); } catch (e) { err = e; }
check("a broken file gives a clear error", err && /damaged/.test(err.message), err && err.message);

done("PDF and AI import");
