/*
    The code of old AI files, and picking the right reader for a file.
*/
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, near, done } from "./check.mjs";
import { readCode, readPrivate, tokens, isCode } from "../js/io/aiin.js";
import { readPdf } from "../js/io/pdfin.js";
import { openBytes, saveBytes, kindOf, decodeText } from "../js/io/formats.js";
import { leaves, bounds } from "../js/core/model.js";
import { writeSvg } from "../js/io/svgout.js";

const need = createRequire(import.meta.url), pdfjs = need("../lib/pdfjs/pdf.js"), PDFLib = need("../lib/pdf-lib.min.js");
const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = { pdfjs: async function () { return pdfjs; }, PDFLib: async function () { return PDFLib; }, text: "outline" };
const bytes = function (s) { return Uint8Array.from(Buffer.from(s, "latin1")); };

check("words of a line", JSON.stringify(tokens("1 -.5 (a\\)b\\101) /F [1 2]0 d % x")) === JSON.stringify([1, -0.5, { s: "a)bA" }, { name: "F" }, "[", 1, 2, "]", 0, { op: "d" }]), JSON.stringify(tokens("1 -.5 (a\\)b\\101) /F [1 2]0 d % x")));

const old = ["%!PS-Adobe-3.0 EPSF-3.0", "%%BoundingBox: 0 0 200 100", "%AI3_TemplateBox: 100 50 100 50", "%AI5_ArtSize: 200 100", "%%EndProlog", "%%BeginSetup",
    "%AI5_BeginGradient: (Fade)", "(Fade) 0 2 Bd", "[", "<00FF>", "0 %_Br", "[", "0 0 50 100 %_BS", "1 0 50 0 %_BS", "BD", "%AI5_EndGradient", "%%EndSetup",
    "%AI5_BeginLayer", "1 1 1 1 0 0 0 79 128 255 Lb", "(Base) Ln", "0 A", "0 J 1 j 2 w 4 M [4 2]0 d", "0 1 1 0 k", "0 0 0 1 K",
    "10 10 m", "60 10 L", "60 40 L", "10 40 L", "10 10 L", "b",
    "u", "*u", "1 0 0 Xa", "[]0 d", "100 10 m", "140 10 L", "140 50 L", "100 50 L", "f", "110 20 m", "110 30 L", "120 30 L", "120 20 L", "f", "*U", "U",
    "q", "20 60 m", "50 60 L", "50 90 L", "20 90 L", "h", "W", "n", "0.5 g", "0 50 m", "100 50 L", "100 100 L", "0 100 L", "f", "Q",
    "Bb", "1 (Fade) 150 60 0 40 1 0 0 1 0 0 Bg", "150 60 m", "190 60 L", "190 90 L", "150 90 L", "f", "0 BB",
    "150 10 m", "160 30 180 30 190 10 C", "S", "LB", "%AI5_EndLayer--", "%%Trailer", "%%EOF"].join("\r");
check("it is seen as code", isCode(bytes(old)) && kindOf(bytes(old)) === "code");
const r = await readCode(bytes(old), { name: "old" }), d = r.doc, k = d.root.children[0].children, a = d.artboards[0];
check("the artboard", a.w === 200 && a.h === 100 && a.x === 0 && a.y === -100, JSON.stringify(a));
check("the layer", d.root.children.length === 1 && d.root.children[0].name === "Base" && d.root.children[0].color === "#4f80ff", d.root.children[0].name + d.root.children[0].color);
check("a filled and stroked box", k[0].fill.c && k[0].stroke && k[0].sw === 2 && k[0].join === "round" && k[0].dash.join() === "4,2" && k[0].subs[0].closed && k[0].subs[0].pts.length === 4, JSON.stringify(k[0]).slice(0, 200));
const b0 = bounds(k[0]);
check("its place", b0.x0 === 10 && b0.y0 === -40 && b0.x1 === 60 && b0.y1 === -10, JSON.stringify(b0));
check("a compound path in a group", k[1].type === "group" && k[1].children[0].subs.length === 2 && k[1].children[0].fill.c === "#ff0000", JSON.stringify(k[1]).slice(0, 200));
check("a clip group with its shape on top", k[2].clip === 1 && k[2].children.length === 2 && bounds(k[2].children[1]).x0 === 20, JSON.stringify(k[2]).slice(0, 200));
check("a gradient", k[3].fill.t === "lin" && k[3].fill.m[0] === 40 && k[3].fill.m[4] === 150 && k[3].fill.m[5] === -60, JSON.stringify(k[3].fill));
check("a curve", k[4].stroke && !k[4].fill && k[4].subs[0].pts[0].ox === 160);

/* ----- the private data of real files says the same as their pages ----- */
for (const f of ["img/system/drive.ai", "img/system/cluster.ai", "img/system/share.ai", "img/desktop/system_icon/user.ai"]) {
    const b = new Uint8Array(fs.readFileSync(path.join(web, f))), p = await readPrivate(b, PDFLib, {}), q = await readPdf(b, { pdfjs: pdfjs, text: "outline" });
    const box = function (x) { const c = bounds(x.root), o = x.artboards[0]; return [c.x0 - o.x, c.y0 - o.y, c.x1 - o.x, c.y1 - o.y, o.w, o.h]; };
    check(f + ": both copies agree", leaves(p.doc.root.children).length === leaves(q.doc.root.children).length && box(p.doc).every(function (v, i) { return Math.abs(v - box(q.doc)[i]) < 0.05; }), JSON.stringify([box(p.doc), box(q.doc)]));
}

/* ----- the right reader for every file ----- */
const svg = writeSvg(d);
for (const kind of ["svg", "svgz", "ai", "pdf"]) {
    const s = await saveBytes(d, kind, { PDFLib: PDFLib }), o = await openBytes(s.bytes, "x." + kind, env);
    check(kind + " there and back", o.native && writeSvg(o.doc) === svg && o.kind === kind, o.kind + " " + o.native);
}
const real = await openBytes(new Uint8Array(fs.readFileSync(path.join(web, "img/system/drive.ai"))), "drive.ai", env);
check("a real AI file", real.kind === "ai" && !real.native && real.doc.name === "drive");
let msg = "";
try { await openBytes(bytes("hello"), "x.txt", env); } catch (e) { msg = e.message; }
check("other files are refused", /cannot be opened/.test(msg), msg);
check("UTF-16", decodeText(Uint8Array.from([0xFF, 0xFE, 60, 0, 115, 0])) === "<s");
near("one drawing", leaves(real.doc.root.children).length, 4, 0);

done("old AI code and file kinds");
