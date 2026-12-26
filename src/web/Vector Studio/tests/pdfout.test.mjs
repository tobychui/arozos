/*
    Writing AI and PDF files and reading them back, once as our own document
    and once like a file from another program.
*/
import { createRequire } from "node:module";
import { check, near, done } from "./check.mjs";
import { writePdf, readNative, pathOps } from "../js/io/pdfout.js";
import { readPdf } from "../js/io/pdfin.js";
import { readSvg } from "../js/io/svgin.js";
import { writeSvg } from "../js/io/svgout.js";
import * as M from "../js/core/model.js";
import * as S from "../js/core/shapes.js";
import { newEffect } from "../js/core/fx.js";
import { solid, fitGradient, GRADIENTS } from "../js/core/color.js";

const need = createRequire(import.meta.url), pdfjs = need("../lib/pdfjs/pdf.js"), PDFLib = need("../lib/pdf-lib.min.js");
const flat = async function (svg, w, h) { return { data: new Uint8ClampedArray(w * h * 4).fill(200) }; };
const outline = async function () { return [{ id: 9999, type: "path", subs: S.rect(5, 5, 20, 8), fill: solid("#123456"), stroke: null }]; };
const write = function (d, o) { return writePdf(d, Object.assign({ PDFLib: PDFLib, raster: flat, outline: outline }, o)); };
const read = function (b) { return readPdf(b, { pdfjs: pdfjs, text: "outline", encodeImage: async function () { return "data:image/png;base64,AAAA"; } }); };

check("path operators", pathOps(S.rect(0, 0, 10, 5)) === "0 0 m\n10 0 l\n10 5 l\n0 5 l\nh", JSON.stringify(pathOps(S.rect(0, 0, 10, 5))));

const doc = M.newDoc({ width: 300, height: 200, count: 2, units: "mm", name: "Test" });
if (!doc.root.children.length) { M.addLayer(doc, "Back"); }
const back = doc.root.children[0];
back.name = "Back";
const top = M.addLayer(doc, "Top \u5716\u5c64");
const hid = M.addLayer(doc, "Hidden");
hid.hidden = 1;
const box = S.rect(20, 20, 100, 60);
const add = function (l, props, type) { const n = M.make(doc, type || "path", Object.assign(type ? {} : { fill: null, stroke: null }, props)); M.insert(l, n); return n; };
add(back, { subs: S.rect(20, 20, 100, 60), fill: solid("#ff8800"), stroke: solid("#003366"), sw: 3, join: "round", dash: [6, 2] });
add(back, { subs: S.ellipse(150, 50, 30, 20), fill: solid("#00aa55"), opacity: 0.5, blend: "multiply" });
const lin = fitGradient(GRADIENTS[5], { x0: 20, y0: 100, x1: 120, y1: 160 }, 30);
add(top, { subs: S.rect(20, 100, 100, 60), fill: lin });
const soft = fitGradient(GRADIENTS[6], { x0: 130, y0: 100, x1: 230, y1: 160 }, 0);
add(top, { subs: S.rect(130, 100, 100, 60), fill: soft });
const rad = fitGradient(GRADIENTS[7], { x0: 240, y0: 100, x1: 290, y1: 150 });
rad.fx = 0.4;
rad.fy = 0;
add(top, { subs: S.ellipse(265, 125, 25, 25), fill: rad });
const clip = add(top, { clip: 1, children: [M.make(doc, "path", { subs: S.rect(200, 10, 80, 60), fill: solid("#ff0000"), stroke: null }), M.make(doc, "path", { subs: S.star(240, 40, 30, 12, 5), fill: null, stroke: null })] }, "group");
const pair = add(top, { opacity: 0.4, children: [M.make(doc, "path", { subs: S.rect(10, 170, 20, 20), fill: solid("#0000ff"), stroke: null }), M.make(doc, "path", { subs: S.rect(20, 175, 20, 20), fill: solid("#00ffff"), stroke: null })] }, "group");
add(top, { kind: "point", m: [1, 0, 0, 1, 40, 190], align: "left", style: { font: "Arial", size: 12, weight: 400 }, runs: [{ t: "Hi" }], fill: solid("#000000"), stroke: null }, "text");
add(hid, { subs: S.rect(1, 1, 5, 5), fill: solid("#abcdef") });
const two = doc.artboards[1];
add(back, { subs: S.rect(two.x + 10, two.y + 10, 50, 50), fill: solid("#445566"), fx: [newEffect("shadow")] });

const file = await write(doc);
check("it is a PDF file", new TextDecoder("latin1").decode(file.bytes.slice(0, 5)) === "%PDF-");
const own = await readNative(file.bytes, PDFLib);
check("the document is inside", own && !own.changed);
const t1 = writeSvg(doc).split('\n'), t2 = writeSvg(readSvg(own.svg).doc).split('\n'), at = t1.findIndex(function (l, i) { return l !== t2[i]; });
check("and comes back complete", at < 0 && t1.length === t2.length, at + ' ' + t1[at] + '\n' + t2[at]);

// as another program sees it
const r = await read(file.bytes), d = r.doc;
check("one page per artboard", d.artboards.length === 2 && Math.abs(d.artboards[1].w - 300) < 0.01);
check("layers and their names", d.root.children.map(function (l) { return l.name + (l.hidden ? "-" : ""); }).join() === "Back,Top \u5716\u5c64,Hidden-", d.root.children.map(function (l) { return l.name + (l.hidden ? "-" : ""); }).join());
const a = d.root.children[0].children, b = d.root.children[1].children;
check("fill and stroke stay together", a[0].fill.c === "#ff8800" && a[0].stroke && a[0].stroke.c === "#003366" && a[0].sw === 3 && a[0].join === "round" && a[0].dash.join() === "6,2", JSON.stringify(a[0]).slice(0, 300));
const bb = M.bounds(a[0]);
check("in the right place", Math.abs(bb.x0 - 20) < 0.01 && Math.abs(bb.y0 - 20) < 0.01 && Math.abs(bb.x1 - 120) < 0.01 && Math.abs(bb.y1 - 80) < 0.01, JSON.stringify(bb));
check("opacity and blend mode", Math.abs(a[1].opacity - 0.5) < 0.01 && a[1].blend === "multiply", a[1].opacity + " " + a[1].blend);
check("three colour gradient", b[0].fill.t === "lin" && b[0].fill.stops.length === 3 && b[0].fill.stops[1].c === "#93278f", JSON.stringify(b[0].fill));
check("its direction", b[0].fill.m.every(function (v, i) { return Math.abs(v - lin.m[i]) < 0.05; }), JSON.stringify([b[0].fill.m, lin.m]));
check("a see-through gradient", b[1].type === "path" && b[1].fill.t === "lin" && b[1].fill.stops[0].a === 1 && b[1].fill.stops[b[1].fill.stops.length - 1].a < 0.02, JSON.stringify(b[1]).slice(0, 400));
check("a radial gradient with a focus", b[2].fill.t === "rad" && Math.abs(b[2].fill.fx - 0.4) < 0.01, JSON.stringify(b[2].fill));
check("a clip group", b[3].type === "group" && b[3].clip === 1 && b[3].children.length === 2 && b[3].children[0].fill.c === "#ff0000", JSON.stringify(b[3]).slice(0, 200));
check("a group with opacity", b[4].type === "group" && Math.abs(b[4].opacity - 0.4) < 0.01 && b[4].children.length === 2, JSON.stringify(b[4]).slice(0, 200));
check("type as outlines", b[5].type === "path" && b[5].fill.c === "#123456");
check("a shadow becomes a picture", a[2].type === "image", a[2].type);

// another program draws something else on the page
const pd = await PDFLib.PDFDocument.load(file.bytes, { updateMetadata: false });
pd.getPages()[0].drawLine({ start: { x: 0, y: 0 }, end: { x: 50, y: 50 } });
const other = await readNative(await pd.save(), PDFLib);
check("changes by another program are noticed", other && other.changed);
const resaved = await readNative(await (await PDFLib.PDFDocument.load(file.bytes, { updateMetadata: false })).save(), PDFLib);
check("a plain new save is no change", resaved && !resaved.changed);

const bare = await write(doc, { native: false, artboards: [1], layers: false });
check("without the document", (await readNative(bare.bytes, PDFLib)) === null);
check("only one artboard", (await read(bare.bytes)).doc.artboards.length === 1);
near("the clip group is still in the source", clip.children.length + pair.children.length, 4, 0);
check("the source box is untouched", box[0].pts.length === 4);

done("AI and PDF export");
