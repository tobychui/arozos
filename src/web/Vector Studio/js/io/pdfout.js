/*
    Vector Studio - writing PDF pages, and AI files, which are PDF files
    with another ending

    One page per artboard. Paths, strokes, gradients, clips, blend modes,
    transparency and layers become their PDF counterparts; type becomes
    outlines, so that it looks the same without its font; objects with soft
    effects or raw content become pictures.

    The document itself travels along as private data (/PieceInfo), next to a
    checksum of everything the pages draw. When the file comes back unchanged,
    it opens exactly as it was saved. When another program changed the pages,
    the checksum no longer fits and the pages are read instead.
*/

import { mul, subsBox, growBox, boxOk, boxesTouch, segsOf } from "../core/geom.js";
import { rgbOf, isGradient } from "../core/color.js";
import { displayList, outsideOf } from "../core/render.js";
import { lookEffects, applyShapeEffects, shapeEffects } from "../core/fx.js";
import { bounds, walk } from "../core/model.js";
import { unite } from "../core/boolean.js";
import { strokeOutline } from "../core/offset.js";
import { rect } from "../core/shapes.js";
import { writeSvg } from "./svgout.js";

const PPI = 300, MAX_SIDE = 6000;
const OWN = "ArozVectorStudio", DATA = "ArozVectorData";

function n(v) { const s = (Math.round(v * 1e4) / 1e4).toString(); return /e/.test(s) ? v.toFixed(4) : s === "-0" ? "0" : s; }
function cmOf(m) { return m.map(function (v, i) { return i < 4 ? (Math.round(v * 1e7) / 1e7).toFixed(7).replace(/\.?0+$/, "") : n(v); }).join(" ") + " cm"; }

export function pathOps(subs) {
    const o = [];
    subs.forEach(function (s) {
        if (!s.pts.length) { return; }
        o.push(n(s.pts[0].x) + " " + n(s.pts[0].y) + " m");
        const segs = segsOf(s), last = segs.length - 1;
        if (!segs.length) { o.push(n(s.pts[0].x) + " " + n(s.pts[0].y) + " l"); }
        segs.forEach(function (g, i) {
            const flat = Math.abs(g[2] - g[0]) + Math.abs(g[3] - g[1]) < 1e-6 && Math.abs(g[4] - g[6]) + Math.abs(g[5] - g[7]) < 1e-6;
            // the closing operator draws the last straight side
            if (flat && s.closed && i === last) { return; }
            o.push(flat ? n(g[6]) + " " + n(g[7]) + " l" : g.slice(2).map(n).join(" ") + " c");
        });
        if (s.closed) { o.push("h"); }
    });
    return o.join("\n");
}

// checksum of text or bytes, 53 bits
export function checksum(data) {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    const str = typeof data === "string";
    for (let i = 0; i < data.length; i++) {
        const c = str ? data.charCodeAt(i) : data[i];
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return 4294967296 * (2097151 & b) + (a >>> 0);
}

function sumText(list) {
    // the order of the streams in a file means nothing
    return list.map(checksum).sort(function (x, y) { return x - y; }).map(function (v) { return v.toString(36); }).join("-");
}

function bytesOf(href) {
    const c = href.indexOf(","), head = href.slice(0, c), body = href.slice(c + 1);
    const bin = /;base64/i.test(head) ? atob(body.replace(/\s/g, "")) : decodeURIComponent(body), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
    return out;
}

/* ---------- one stream of drawing operators ---------- */

class Stream {
    constructor(w) { this.w = w; this.out = []; this.res = {}; }
    put(s) { this.out.push(s); }
    // a named resource: use("XObject", ref) -> "X1"
    use(kind, ref, letter) {
        const list = this.res[kind] || (this.res[kind] = { names: new Map(), dict: {} }), key = ref.toString();
        if (!list.names.has(key)) { const k = letter + (list.names.size + 1); list.names.set(key, k); list.dict[k] = ref; }
        return list.names.get(key);
    }
    resources() {
        const o = {};
        Object.keys(this.res).forEach(function (k) { o[k] = this.res[k].dict; }, this);
        return o;
    }
    gs(o) { this.put("/" + this.use("ExtGState", this.w.state(o), "G") + " gs"); }
}

/* ---------- the writer ---------- */

class Writer {
    constructor(doc, o, pdf) {
        this.doc = doc;
        this.o = o;
        this.pdf = pdf;
        this.ctx = pdf.context;
        this.states = new Map();
        this.sums = [];
        this.made = new Map();      // node id -> what had to be prepared
        this.ocgs = new Map();
        this.notes = new Set();
    }

    state(o) {
        const k = JSON.stringify(o, function (a, v) { return v && v.toString && v.objectNumber ? v.toString() : v; });
        if (!this.states.has(k)) { this.states.set(k, this.ctx.register(this.ctx.obj(Object.assign({ Type: "ExtGState" }, o)))); }
        return this.states.get(k);
    }

    // a stream that draws; counted in the checksum
    drawing(text, dict) {
        this.sums.push(text);
        return this.ctx.register(this.ctx.flateStream(text, dict));
    }

    form(st, box, more) {
        return this.drawing(st.out.join("\n"), Object.assign({
            Type: "XObject", Subtype: "Form", BBox: [box.x0, box.y0, box.x1, box.y1], Resources: st.resources()
        }, more));
    }

    /* ----- gradients ----- */

    // values(stop) gives the numbers of one stop
    fn(stops, values) {
        const list = stops.map(function (s) { return { o: s.o, v: values(s) }; });
        if (list[0].o > 1e-4) { list.unshift({ o: 0, v: list[0].v }); }
        if (list[list.length - 1].o < 1 - 1e-4) { list.push({ o: 1, v: list[list.length - 1].v }); }
        const parts = [], marks = [];
        for (let i = 1; i < list.length; i++) {
            if (list[i].o - list[i - 1].o < 1e-5) { continue; }
            if (parts.length) { marks.push(list[i - 1].o); }
            parts.push({ FunctionType: 2, Domain: [0, 1], C0: list[i - 1].v, C1: list[i].v, N: 1 });
        }
        if (parts.length === 1) { return parts[0]; }
        return { FunctionType: 3, Domain: [0, 1], Functions: parts, Bounds: marks, Encode: parts.reduce(function (l) { return l.concat([0, 1]); }, []) };
    }

    shading(p, gray) {
        const f = this.fn(p.stops, gray ? function (s) { return [s.a]; } : function (s) { return rgbOf(s.c).map(function (v) { return Math.round(v / 255 * 1e5) / 1e5; }); });
        const o = { ColorSpace: gray ? "DeviceGray" : "DeviceRGB", Function: f, Extend: [true, true] };
        if (p.t === "lin") { o.ShadingType = 2; o.Coords = [0, 0, 1, 0]; } else { o.ShadingType = 3; o.Coords = [p.fx || 0, p.fy || 0, 0, 0, 0, 1]; }
        return this.ctx.obj(o);
    }

    // a soft mask from the see-through stops of a gradient
    alphaMask(p, box) {
        const st = new Stream(this);
        st.put("q " + cmOf(p.m) + " /" + st.use("Shading", this.ctx.register(this.shading(p, true)), "S") + " sh Q");
        const g = this.form(st, box, { Group: { S: "Transparency", CS: "DeviceGray" } });
        return this.state({ SMask: { Type: "Mask", S: "Luminosity", G: g } });
    }

    /* ----- objects ----- */

    fillPath(st, subs, rule, paint) {
        const eo = rule === "evenodd";
        if (!subs.length) { return; }
        if (isGradient(paint)) {
            const box = growBox(subsBox(subs), 1);
            st.put("q");
            if (paint.stops.some(function (s) { return s.a < 1; })) { st.put("/" + st.use("ExtGState", this.alphaMask(paint, box), "G") + " gs"); }
            st.put(pathOps(subs) + "\n" + (eo ? "W* n" : "W n"));
            st.put(cmOf(paint.m) + " /" + st.use("Shading", this.ctx.register(this.shading(paint)), "S") + " sh");
            st.put("Q");
            return;
        }
        const clear = paint.a !== undefined && paint.a < 1;
        if (clear) { st.put("q"); st.gs({ ca: paint.a }); }
        st.put(color(paint.c, "rg"));
        st.put(pathOps(subs) + "\n" + (eo ? "f*" : "f"));
        if (clear) { st.put("Q"); }
    }

    strokePath(st, it) {
        const s = it.stroke, p = s.paint;
        if (!it.subs.length) { return; }
        st.put("q");
        if (it.clip) {
            const out = it.clip === "o";
            st.put(pathOps(out ? outsideOf(it.shape, s.w) : it.shape) + "\n" + (out || it.rule === "evenodd" ? "W* n" : "W n"));
        }
        if (isGradient(p)) {
            // several viewers place a gradient on a line wrongly: write the area of the line
            this.fillPath(st, strokeOutline(it.subs, { w: s.w, cap: s.cap, join: s.join, miter: s.miter, dash: s.dash, dashOff: s.dashOff }), "nonzero", p);
            st.put("Q");
            return;
        }
        st.put(lineOps(s));
        if (p.a !== undefined && p.a < 1) { st.gs({ CA: p.a }); }
        st.put(color(p.c, "RG"));
        st.put(pathOps(it.subs) + "\nS\nQ");
    }

    items(st, list) {
        const self = this, f = list[0], s = list[1];
        const plain = function (p) { return p.t === "solid" && (p.a === undefined || p.a >= 1); };
        // the usual case stays one object for whoever opens the file
        if (list.length === 2 && f.fill && s.stroke && !s.clip && f.subs === s.subs && plain(f.fill) && plain(s.stroke.paint)) {
            st.put("q " + lineOps(s.stroke) + "\n" + color(f.fill.c, "rg") + " " + color(s.stroke.paint.c, "RG"));
            st.put(pathOps(f.subs) + "\n" + (f.rule === "evenodd" ? "B*" : "B") + "\nQ");
            return;
        }
        list.forEach(function (it) { if (it.stroke) { self.strokePath(st, it); } else { self.fillPath(st, it.subs, it.rule, it.fill); } });
    }

    image(st, ref, m) { st.put("q " + cmOf(m) + " /" + st.use("XObject", ref, "X") + " Do Q"); }

    // what a node draws, without its own opacity and blend mode
    body(st, node) {
        const self = this, made = this.made.get(node.id);
        if (made && made.picture) { this.image(st, made.picture, made.m); return; }
        switch (node.type) {
            case "path": this.items(st, displayList(node)); break;
            case "text": (made ? made.paths : []).forEach(function (p) { self.items(st, displayList(p)); }); break;
            default: {
                if (!node.children) { return; }
                let kids = node.children;
                if (node.clip && kids.length) {
                    const cut = this.cutter(kids[kids.length - 1]);
                    kids = kids.slice(0, -1);
                    st.put("q");
                    st.put((cut.subs.length ? pathOps(cut.subs) : "0 0 0 0 re") + "\n" + (cut.rule === "evenodd" ? "W* n" : "W n"));
                    kids.forEach(function (k) { self.node(st, k); });
                    st.put("Q");
                    return;
                }
                kids.forEach(function (k) { self.node(st, k); });
            }
        }
    }

    cutter(node) {
        const self = this;
        if (node.type === "path") { return { subs: shapeEffects(node).length ? applyShapeEffects(node.subs, shapeEffects(node)) : node.subs, rule: node.rule || "nonzero" }; }
        if (node.type === "text") {
            const made = this.made.get(node.id);
            return { subs: made ? made.paths.reduce(function (l, p) { return l.concat(p.subs); }, []) : [], rule: "nonzero" };
        }
        if (node.type === "image") { const b = bounds(node); return { subs: rect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0), rule: "nonzero" }; }
        const list = (node.children || []).map(function (c) { return self.cutter(c); }).filter(function (c) { return c.subs.length; });
        return { subs: list.length > 1 ? unite(list) : list.length ? list[0].subs : [], rule: list.length === 1 ? list[0].rule : "nonzero" };
    }

    node(st, node) {
        if (node.hidden && node.type !== "layer") { return; }
        const b = bounds(node, true);
        if (!boxOk(b) || !boxesTouch(b, this.page)) { return; }
        const op = node.opacity === undefined ? 1 : node.opacity, mode = node.blend && node.blend !== "normal" ? node.blend : null;
        let mark = null;
        if (node.type === "layer" && this.o.layers !== false) { mark = this.ocg(node); st.put("/OC /" + st.use("Properties", mark, "L") + " BDC"); }
        if (op < 1 || mode) {
            const o = {};
            if (op < 1) { o.ca = op; o.CA = op; }
            if (mode) { o.BM = mode.split("-").map(function (w) { return w[0].toUpperCase() + w.slice(1); }).join(""); }
            const list = node.type === "path" ? displayList(node) : [], one = list.length === 1 && !isGradient(list[0].fill || list[0].stroke.paint);
            st.put("q");
            const inner = one && ((list[0].fill || list[0].stroke.paint).a || 1);
            if (one) {
                if (inner < 1) { o.ca = o.CA = op * inner; }
                st.gs(o);
                const it = Object.assign({}, list[0]);
                if (it.fill) { it.fill = { t: "solid", c: it.fill.c }; } else { it.stroke = Object.assign({}, it.stroke, { paint: { t: "solid", c: it.stroke.paint.c } }); }
                this.items(st, [it]);
            } else {
                st.gs(o);
                const sub = new Stream(this);
                this.body(sub, node);
                const ref = this.form(sub, growBox(b, 1), { Group: { S: "Transparency", CS: "DeviceRGB", I: true } });
                st.put("/" + st.use("XObject", ref, "X") + " Do");
            }
            st.put("Q");
        } else { this.body(st, node); }
        if (mark) { st.put("EMC"); }
    }

    ocg(layer) {
        if (!this.ocgs.has(layer.id)) {
            const P = this.o.PDFLib;
            this.ocgs.set(layer.id, this.ctx.register(this.ctx.obj({ Type: "OCG", Name: P.PDFHexString.fromText(layer.name || "Layer") })));
        }
        return this.ocgs.get(layer.id);
    }

    /* ----- things that take time: outlines, pictures ----- */

    async prepare() {
        const jobs = [], self = this, inside = new Set(), boxes = this.o.pages.map(function (a) { return { x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h }; });
        walk(this.doc.root, function (node) {
            if (node === self.doc.root || inside.has(node._p)) { if (node !== self.doc.root) { inside.add(node); } return; }
            if (node.hidden && node.type !== "layer") { inside.add(node); return; }
            const b = bounds(node, true);
            if (!boxOk(b) || !boxes.some(function (q) { return boxesTouch(b, q); })) { inside.add(node); return; }
            if (lookEffects(node).length || node.type === "raw") { inside.add(node); jobs.push(function () { return self.rasterise(node, b); }); return; }
            if (node.type === "text") { jobs.push(async function () { self.made.set(node.id, { paths: self.o.outline ? await self.o.outline(node) : [] }); }); }
            if (node.type === "image") { jobs.push(function () { return self.picture(node, b); }); }
        });
        for (const j of jobs) { await j(); }
    }

    async picture(node, b) {
        const flip = [node.w, 0, 0, -node.h, 0, node.h], type = /^data:image\/([a-z+]+)/i.exec(node.href), kind = type ? type[1].toLowerCase() : "";
        let img = null;
        if (this.known === undefined) { this.known = new Map(); }
        if (this.known.has(node.href)) { this.made.set(node.id, { picture: this.known.get(node.href), m: mul(node.m, flip) }); return; }
        try {
            if (kind === "png") { img = await this.pdf.embedPng(bytesOf(node.href)); }
            else if (kind === "jpeg" || kind === "jpg") { img = await this.pdf.embedJpg(bytesOf(node.href)); }
        } catch (e) { img = null; }
        if (img) { this.known.set(node.href, img.ref); this.made.set(node.id, { picture: img.ref, m: mul(node.m, flip) }); return; }
        await this.rasterise(node, b);
    }

    async rasterise(node, box) {
        const b = growBox(box, 1), w = b.x1 - b.x0, hh = b.y1 - b.y0;
        const k = Math.min(PPI / 72, MAX_SIDE / Math.max(w, hh)), W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(hh * k));
        // opacity and blend mode are written as such, not into the picture
        const bare = Object.assign({}, node, { opacity: undefined, blend: undefined });
        const svg = writeSvg(this.doc, { native: false, nodes: [bare], box: b, size: { w: W, h: H } });
        const img = this.o.raster ? await this.o.raster(svg, W, H) : null;
        if (!img) { this.notes.add("Some objects could not be turned into pictures and were left out."); this.made.set(node.id, { paths: [] }); return; }
        const d = img.data, rgb = new Uint8Array(W * H * 3), a = new Uint8Array(W * H);
        let clear = false;
        for (let i = 0, j = 0, q = 0; q < a.length; i += 4, j += 3, q++) { rgb[j] = d[i]; rgb[j + 1] = d[i + 1]; rgb[j + 2] = d[i + 2]; a[q] = d[i + 3]; if (d[i + 3] < 255) { clear = true; } }
        const dict = { Type: "XObject", Subtype: "Image", Width: W, Height: H, ColorSpace: "DeviceRGB", BitsPerComponent: 8 };
        if (clear) { dict.SMask = this.ctx.register(this.ctx.flateStream(a, { Type: "XObject", Subtype: "Image", Width: W, Height: H, ColorSpace: "DeviceGray", BitsPerComponent: 8 })); }
        this.made.set(node.id, { picture: this.ctx.register(this.ctx.flateStream(rgb, dict)), m: [w, 0, 0, -hh, b.x0, b.y1] });
    }
}

function color(c, op) { return rgbOf(c).map(function (v) { return n(v / 255); }).join(" ") + " " + op; }

function lineOps(s) {
    const o = [n(s.w) + " w", { butt: 0, round: 1, square: 2 }[s.cap] + " J", { miter: 0, round: 1, bevel: 2 }[s.join] + " j"];
    if (s.join === "miter") { o.push(n(Math.max(1, s.miter)) + " M"); }
    if (s.dash) {
        // an odd list repeats with the roles changed, as in SVG
        o.push("[" + s.dash.map(n).join(" ") + "] " + n(s.dashOff || 0) + " d");
    }
    return o.join(" ");
}

/*
    writePdf(doc, o) -> { bytes, notes }
        PDFLib    the pdf-lib library
        artboards indexes of the artboards to write (default all)
        native    keep the document inside for editing (default true)
        layers    write layers (default true)
        outline   async (text object) -> paths
        raster    async (svg, w, h) -> { data } in RGBA
        title     title of the file
*/
export async function writePdf(doc, o) {
    const P = o.PDFLib, pdf = await P.PDFDocument.create({ updateMetadata: false });
    const pages = (o.artboards || doc.artboards.map(function (a, i) { return i; })).map(function (i) { return doc.artboards[i]; }).filter(Boolean);
    const w = new Writer(doc, Object.assign({}, o, { pages: pages }), pdf), ctx = pdf.context;
    await w.prepare();
    pages.forEach(function (a) {
        const page = pdf.addPage([a.w, a.h]), base = [1, 0, 0, -1, -a.x, a.y + a.h], st = new Stream(w);
        w.page = { x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h };
        st.put(cmOf(base));
        doc.root.children.forEach(function (l) { w.node(st, l); });
        const ref = w.drawing(st.out.join("\n"));
        page.node.set(P.PDFName.of("Contents"), ref);
        page.node.set(P.PDFName.of("Resources"), ctx.obj(st.resources()));
        page.node.set(P.PDFName.of("Group"), ctx.obj({ S: "Transparency", CS: "DeviceRGB", I: true }));
        ["TrimBox", "ArtBox"].forEach(function (k) { page.node.set(P.PDFName.of(k), ctx.obj([0, 0, a.w, a.h])); });
    });
    if (w.ocgs.size) {
        const off = [], on = [], order = function (list) {
            const out = [];
            list.slice().reverse().forEach(function (l) {
                if (l.type !== "layer" || !w.ocgs.has(l.id)) { return; }
                (l.hidden ? off : on).push(w.ocgs.get(l.id));
                out.push(w.ocgs.get(l.id));
                const kids = order(l.children);
                if (kids.length) { out.push(kids); }
            });
            return out;
        };
        const tree = order(doc.root.children);
        pdf.catalog.set(P.PDFName.of("OCProperties"), ctx.obj({ OCGs: Array.from(w.ocgs.values()), D: { Order: tree, ON: on, OFF: off, ListMode: "AllPages" } }));
    }
    pdf.setTitle(o.title || doc.name || "Untitled");
    pdf.setCreator("ArozOS Vector Studio");
    pdf.setProducer("ArozOS Vector Studio (pdf-lib)");
    const now = o.date || new Date();
    pdf.setCreationDate(now);
    pdf.setModificationDate(now);
    if (o.native !== false) {
        const svg = new TextEncoder().encode(writeSvg(doc));
        const data = ctx.register(ctx.flateStream(svg, { Type: DATA, Sum: P.PDFString.of(sumText(w.sums)) }));
        const piece = {};
        piece[OWN] = { LastModified: P.PDFString.fromDate(now), Private: data };
        pdf.catalog.set(P.PDFName.of("PieceInfo"), ctx.obj(piece));
    }
    const bytes = await pdf.save({ useObjectStreams: false, addDefaultPage: false });
    return { bytes: bytes, notes: Array.from(w.notes) };
}

function indexOfText(bytes, text) {
    const c = text.charCodeAt(0);
    for (let i = bytes.indexOf(c); i >= 0; i = bytes.indexOf(c, i + 1)) {
        let k = 1;
        while (k < text.length && bytes[i + k] === text.charCodeAt(k)) { k++; }
        if (k === text.length) { return i; }
    }
    return -1;
}

// the document stored in a file of ours: { svg } or null; changed tells that another program edited the pages
export async function readNative(bytes, P) {
    if (indexOfText(bytes, OWN) < 0 && indexOfText(bytes, "/ObjStm") < 0) { return null; }
    let pdf;
    try { pdf = await P.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }); } catch (e) { return null; }
    try {
        const N = P.PDFName, info = pdf.catalog.lookup(N.of("PieceInfo")), own = info && info.lookup && info.lookup(N.of(OWN));
        const data = own && own.lookup(N.of("Private"));
        if (!data || !data.dict) { return null; }
        const sums = [], text = function (s) { return P.decodePDFRawStream(s).decode(); };
        pdf.getPages().forEach(function (p) {
            const c = p.node.Contents();
            if (!c) { return; }
            if (c.asArray) { c.asArray().forEach(function (r) { sums.push(text(pdf.context.lookup(r))); }); } else { sums.push(text(c)); }
        });
        pdf.context.enumerateIndirectObjects().forEach(function (e) {
            const s = e[1];
            if (s && s.dict && s.contents && String(s.dict.get(N.of("Subtype"))) === "/Form") { sums.push(text(s)); }
        });
        const kept = data.dict.lookup(N.of("Sum")), want = kept ? (kept.decodeText ? kept.decodeText() : kept.asString()) : "";
        return { svg: new TextDecoder().decode(text(data)), changed: want !== sumText(sums) };
    } catch (e) { return null; }
}
