/*
    Photo Studio - OpenRaster: a ZIP with stack.xml and a PNG per layer

    readORA(bytes) -> document state     writeORA(state, picture, small) -> bytes
*/
import { readZip, writeZip } from "./zip.js";
import { readPNG, writePNG } from "./png.js";
import { Raster } from "../core/raster.js";
import { layer, document as makeDoc, walk } from "../core/model.js";

const OPS = { "svg:src-over": "norm", "svg:multiply": "mul ", "svg:screen": "scrn", "svg:overlay": "over", "svg:darken": "dark", "svg:lighten": "lite", "svg:color-dodge": "div ", "svg:color-burn": "idiv", "svg:hard-light": "hLit", "svg:soft-light": "sLit", "svg:difference": "diff", "svg:color": "colr", "svg:luminosity": "lum ", "svg:hue": "hue ", "svg:saturation": "sat ", "svg:plus": "lddg" };
const unXml = function (s) { return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, function (m, k) { const t = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" }[k.toLowerCase()]; if (t) { return t; } const n = k[1] === "x" || k[1] === "X" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }); };
const toXml = function (s) { return String(s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;" }[c]; }).replace(/[\u0000-\u001f]/g, " "); };
// a tiny reader: tags with their attributes, nothing else is needed
function parse(text) {
    const root = { tag: "", at: {}, kids: [] }, stack = [root], re = /<(\/?)([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
    let m;
    text = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "");
    while ((m = re.exec(text))) {
        if (m[1]) { if (stack.length > 1) { stack.pop(); } continue; }
        const n = { tag: m[2], at: {}, kids: [] };
        m[3].replace(/([\w:-]+)\s*=\s*("[^"]*"|'[^']*')/g, function (_, k, v) { n.at[k] = unXml(v.slice(1, -1)); });
        stack[stack.length - 1].kids.push(n);
        if (!m[4]) { if (stack.length > 100) { throw new Error("The file is damaged"); } stack.push(n); }
    }
    return root;
}
export async function readORA(b) {
    const z = readZip(b);
    if (!z["stack.xml"]) { throw new Error("The file is damaged"); }
    const img = parse(new TextDecoder().decode(await z["stack.xml"]())).kids.find(function (k) { return k.tag === "image"; }), W = img && parseInt(img.at.w, 10), H = img && parseInt(img.at.h, 10);
    if (!(W > 0 && H > 0 && W <= 30000 && H <= 30000)) { throw new Error("The file is damaged"); }
    let max = 255;
    const pics = new Map(), all = async function (n) { for (const k of n.kids) { if (k.tag === "layer" && k.at.src && z[k.at.src]) { const p = await readPNG(await z[k.at.src]()); pics.set(k, p); if (p.max > 255) { max = 65535; } } await all(k); } };
    await all(img);
    const build = function (n, x, y) {
        return n.kids.filter(function (k) { return k.tag === "layer" || k.tag === "stack"; }).map(function (k) {
            const a = k.at, o = { name: a.name || "Layer", op: Math.max(0, Math.min(1, a.opacity === undefined ? 1 : parseFloat(a.opacity) || 0)), on: a.visibility !== "hidden", mode: OPS[a["composite-op"]] || "norm" }, dx = x + (parseInt(a.x, 10) || 0), dy = y + (parseInt(a.y, 10) || 0);
            if (a["edit-locked"] === "true") { o.lock = { all: true }; }
            if (k.tag === "stack") { if (o.mode === "norm" && a.isolation !== "isolate") { o.mode = "pass"; } return layer("group", Object.assign(o, { kids: build(k, dx, dy) })); }
            const p = pics.get(k);
            o.r = p ? Raster.fromRect(4, p.max, 0, 0, p.w, p.h, p.d).toMax(max) : new Raster(4, max);
            o.x = dx; o.y = dy;
            return layer("pixel", o);
        }).reverse();
    };
    const top = img.kids.find(function (k) { return k.tag === "stack"; }) || { kids: [] }, layers = build(top, 0, 0);
    if (!layers.length) { layers.push(layer("pixel", { name: "Layer 1", r: new Raster(4, max) })); }
    return makeDoc({ w: W, h: H, max: max, dpi: parseFloat(img.at.xres) > 1 ? parseFloat(img.at.xres) : 72, layers: layers, active: [layers[layers.length - 1].id] });
}
// picture and small: RGBA samples of the whole document; pixels(l) the finished picture of a layer
export async function writeORA(st, picture, small, pixels) {
    const files = [["mimetype", new TextEncoder().encode("image/openraster")]], back = {};
    Object.keys(OPS).forEach(function (k) { back[OPS[k]] = k; });
    let n = 0, lost = false;
    walk(st.layers, function (l) { if (l.kind === "adjust" || l.fx || l.mask || l.vmask || l.text || l.shape || l.smart || l.fill) { lost = true; } });
    const go = async function (list) {
        let s = "";
        for (const l of list.slice().reverse()) {
            if (l.kind === "adjust") { continue; }
            const at = " name=\"" + toXml(l.name) + "\" opacity=\"" + Math.round(l.op * 1000) / 1000 + "\" visibility=\"" + (l.on ? "visible" : "hidden") + "\" composite-op=\"" + (back[l.mode] || "svg:src-over") + "\"";
            if (l.kids) { s += "<stack" + at + " isolation=\"" + (l.mode === "pass" ? "auto" : "isolate") + "\">" + await go(l.kids) + "</stack>"; continue; }
            const p = pixels(l), src = "data/layer" + n++ + ".png";
            files.push([src, await writePNG(p, { alpha: true })]);
            s += "<layer" + at + " src=\"" + src + "\" x=\"" + p.x + "\" y=\"" + p.y + "\"/>";
        }
        return s;
    };
    const body = await go(st.layers);
    files.push(["stack.xml", new TextEncoder().encode("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<image version=\"0.0.3\" w=\"" + st.w + "\" h=\"" + st.h + "\" xres=\"" + Math.round(st.dpi) + "\" yres=\"" + Math.round(st.dpi) + "\"><stack>" + body + "</stack></image>"), true]);
    files.push(["Thumbnails/thumbnail.png", await writePNG(small, { alpha: true })], ["mergedimage.png", await writePNG(picture, { alpha: true })]);
    return { data: await writeZip(files), lost: lost };
}
