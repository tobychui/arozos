/*
    Vector Studio - reading PDF pages, and AI files, which hold a PDF copy of
    the drawing

    pdf.js reads the file, decodes fonts, pictures and colours and hands over
    the drawing operators of each page. This file runs those operators and
    makes objects of them instead of pixels:

        paths            one object each; a fill followed by a stroke of the
                         same outline becomes one object again
        clips            clip groups, made only for objects a clip really cuts
        shadings         gradients; meshes become pictures
        marked content   layers (optional content groups)
        form groups      groups with opacity and blend mode
        soft masks       see-through gradients where possible, else raw objects
        patterns         repeated objects in a clip group
        text             type objects when the font is at hand, else outlines

    Everything is turned into document space (y down) while it is read.
*/

import {
    IDENT, mul, inv, translate, meanScale, boxOk, mapBox, pt, mapSubs, subsBox, growBox, markSmooth, toD, num
} from "../core/geom.js";
import { hex, rgbOf, solid, isGradient, stopAt } from "../core/color.js";
import { newDoc, make, touch, bounds, clone, transform, leaves, defaultSwatches, LAYER_COLORS, BLENDS, NAMES } from "../core/model.js";
import { rect } from "../core/shapes.js";
import { widthOf, STYLE } from "../core/text.js";
import { Defs, h, toV, toXml, matrixText } from "../core/render.js";
import { cleanMarkup, MISSING } from "./svgin.js";
import { fontFromName } from "./fontname.js";

function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }

const MAX_TILES = 4000, MAX_DEPTH = 40, MAX_NODES = 400000;

/* ---------- gradients ---------- */

function parseCss(c) {
    if (c === "transparent") { return null; }
    if (Array.isArray(c) || ArrayBuffer.isView(c)) { return hex(c[0], c[1], c[2]); }
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(c);
    return m ? hex(+m[1], +m[2], +m[3]) : /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : "#000000";
}

/*
    pdf.js samples a gradient at eleven even places. Find the few stops that
    give the same colours: straight runs of samples are joined, and where two
    runs meet between samples, the stop is put where their lines cross.
*/
export function fitStops(samples) {
    let list = samples.map(function (s) { return { o: s[0], c: parseCss(s[1]) }; });
    const clearStart = list.length > 1 && list[0].c === null, clearEnd = list.length > 1 && list[list.length - 1].c === null;
    list = list.filter(function (s) { return s.c !== null; });
    if (!list.length) { return [{ o: 0, c: "#ffffff", a: 0 }, { o: 1, c: "#ffffff", a: 0 }]; }
    const v = list.map(function (s) { return rgbOf(s.c); }), n = list.length, TOL = 1.6;
    const straight = function (i, j) {
        for (let k = i + 1; k < j; k++) {
            const f = (list[k].o - list[i].o) / (list[j].o - list[i].o || 1);
            for (let c = 0; c < 3; c++) { if (Math.abs(v[i][c] + (v[j][c] - v[i][c]) * f - v[k][c]) > TOL) { return false; } }
        }
        return true;
    };
    const runs = [];
    let i = 0;
    while (i < n - 1) {
        let j = i + 1;
        while (j + 1 < n && straight(i, j + 1)) { j++; }
        runs.push([i, j]);
        i = j;
    }
    const at = function (r, t) {
        const a = r[0], b = r[1], f = (t - list[a].o) / (list[b].o - list[a].o || 1);
        return [0, 1, 2].map(function (c) { return v[a][c] + (v[b][c] - v[a][c]) * f; });
    };
    const stops = [{ o: list[0].o, c: list[0].c, a: 1 }];
    runs.forEach(function (r, k) {
        const next = runs[k + 1];
        // a run of one step between two long ones hides a stop in the middle
        if (next && next[1] - next[0] === 1 && runs[k + 2] && r[1] - r[0] >= 2 && runs[k + 2][1] - runs[k + 2][0] >= 2) {
            const q = runs[k + 2], lo = list[next[0]].o, hi = list[next[1]].o;
            const a0 = at(r, lo), a1 = at(r, hi), b0 = at(q, lo), b1 = at(q, hi);
            let up = 0, dn = 0;
            for (let c = 0; c < 3; c++) { const d0 = a0[c] - b0[c], d1 = a1[c] - b1[c]; up += d0 * (d0 - d1); dn += (d0 - d1) * (d0 - d1); }
            const f = dn > 1e-6 ? up / dn : -1;
            if (f > 0.02 && f < 0.98) {
                const p = at(r, lo + (hi - lo) * f), w = at(q, lo + (hi - lo) * f);
                if (p.every(function (x, c) { return Math.abs(x - w[c]) < 6; })) {
                    stops.push({ o: Math.round((lo + (hi - lo) * f) * 1000) / 1000, c: hex((p[0] + w[0]) / 2, (p[1] + w[1]) / 2, (p[2] + w[2]) / 2), a: 1 });
                    r.skip = 1;
                    next.gone = 1;
                }
            }
        }
        if (!r.skip && !r.gone) { stops.push({ o: list[r[1]].o, c: list[r[1]].c, a: 1 }); }
    });
    stops[0].o = Math.round(stops[0].o * 1000) / 1000;
    stops[stops.length - 1].o = Math.round(stops[stops.length - 1].o * 1000) / 1000;
    if (stops.length === 1) { stops.push({ o: 1, c: stops[0].c, a: 1 }); }
    if (clearStart) { stops.unshift({ o: 0, c: stops[0].c, a: 0 }); }
    if (clearEnd) { stops.push({ o: 1, c: stops[stops.length - 1].c, a: 0 }); }
    return stops;
}

function withAlpha(p, a) {
    if (!p || a >= 1) { return p; }
    if (p.t === "solid") { return solid(p.c, (p.a === undefined ? 1 : p.a) * a); }
    return Object.assign({}, p, { stops: p.stops.map(function (s) { return { o: s.o, c: s.c, a: s.a * a }; }) });
}

// a shading in the space of m -> paint
function shadingPaint(ir, m) {
    const p0 = ir[4], p1 = ir[5];
    let stops = fitStops(ir[3]);
    if (ir[1] === "axial") {
        const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
        if (Math.hypot(dx, dy) < 1e-9) { return solid(stops[stops.length - 1].c); }
        return { t: "lin", stops: stops, m: mul(m, [dx, dy, -dy, dx, p0[0], p0[1]]) };
    }
    let a = p0, b = p1, r0 = ir[6], r1 = ir[7];
    if (r0 > r1) {
        const t = r0; r0 = r1; r1 = t; a = p1; b = p0;
        stops = stops.map(function (s) { return { o: 1 - s.o, c: s.c, a: s.a }; }).reverse();
    }
    if (!(r1 > 1e-9)) { return solid(stops[stops.length - 1].c); }
    if (r0 > 0) { stops = stops.map(function (s) { return { o: (r0 + s.o * (r1 - r0)) / r1, c: s.c, a: s.a }; }); }
    const o = { t: "rad", stops: stops, m: mul(m, [r1, 0, 0, r1, b[0], b[1]]) };
    const fx = (a[0] - b[0]) / r1, fy = (a[1] - b[1]) / r1, d = Math.hypot(fx, fy);
    if (d > 1e-3) { const k = d > 0.99 ? 0.99 / d : 1; o.fx = fx * k; o.fy = fy * k; }
    return o;
}

/* ---------- pictures ---------- */

// what pdf.js hands over -> RGBA
function rgbaOf(img) {
    const w = img.width, hh = img.height, d = img.data, out = new Uint8ClampedArray(w * hh * 4);
    if (!d) { return null; }
    if (img.kind === 3) { out.set(d.subarray(0, out.length)); }
    else if (img.kind === 2) {
        for (let i = 0, j = 0; j < out.length; i += 3, j += 4) { out[j] = d[i]; out[j + 1] = d[i + 1]; out[j + 2] = d[i + 2]; out[j + 3] = 255; }
    } else {
        const row = (w + 7) >> 3;
        for (let y = 0; y < hh; y++) {
            for (let x = 0; x < w; x++) {
                const v = d[y * row + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0, j = (y * w + x) * 4;
                out[j] = out[j + 1] = out[j + 2] = v;
                out[j + 3] = 255;
            }
        }
    }
    let opaque = true;
    for (let j = 3; j < out.length; j += 4) { if (out[j] < 255) { opaque = false; break; } }
    return { width: w, height: hh, data: out, opaque: opaque };
}

function maskRgba(img, color) {
    const w = img.width, hh = img.height, d = img.data, out = new Uint8ClampedArray(w * hh * 4), c = rgbOf(color), row = (w + 7) >> 3;
    for (let y = 0; y < hh; y++) {
        for (let x = 0; x < w; x++) {
            const j = (y * w + x) * 4;
            out[j] = c[0]; out[j + 1] = c[1]; out[j + 2] = c[2];
            out[j + 3] = d[y * row + (x >> 3)] & (128 >> (x & 7)) ? 0 : 255;
        }
    }
    return { width: w, height: hh, data: out, opaque: false };
}

// a mesh gradient painted into a picture; box is in the space of the mesh
function meshRgba(ir) {
    const coords = ir[2], colors = ir[3], b = ir[5], W = b[2] - b[0], H = b[3] - b[1];
    if (!(W > 0) || !(H > 0)) { return null; }
    const k = 600 / Math.max(W, H), w = Math.max(1, Math.ceil(W * k)), hh = Math.max(1, Math.ceil(H * k));
    const out = new Uint8ClampedArray(w * hh * 4), sx = w / W, sy = hh / H;
    const tri = function (p, c) {
        const P = [0, 1, 2].map(function (i) { return [(coords[p[i] * 1] - b[0]) * sx, (coords[p[i] + 1] - b[1]) * sy]; });
        const d = (P[1][1] - P[2][1]) * (P[0][0] - P[2][0]) + (P[2][0] - P[1][0]) * (P[0][1] - P[2][1]);
        if (Math.abs(d) < 1e-9) { return; }
        const ys = P.map(function (q) { return q[1]; }), xs = P.map(function (q) { return q[0]; });
        const y0 = Math.max(0, Math.floor(Math.min.apply(null, ys))), y1 = Math.min(hh - 1, Math.ceil(Math.max.apply(null, ys)));
        const x0 = Math.max(0, Math.floor(Math.min.apply(null, xs))), x1 = Math.min(w - 1, Math.ceil(Math.max.apply(null, xs)));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const u = ((P[1][1] - P[2][1]) * (x + 0.5 - P[2][0]) + (P[2][0] - P[1][0]) * (y + 0.5 - P[2][1])) / d;
                const v = ((P[2][1] - P[0][1]) * (x + 0.5 - P[2][0]) + (P[0][0] - P[2][0]) * (y + 0.5 - P[2][1])) / d, t = 1 - u - v;
                if (u < -0.02 || v < -0.02 || t < -0.02) { continue; }
                const j = (y * w + x) * 4;
                for (let q = 0; q < 3; q++) { out[j + q] = colors[c[0] + q] * u + colors[c[1] + q] * v + colors[c[2] + q] * t; }
                out[j + 3] = 255;
            }
        }
    };
    ir[4].forEach(function (f) {
        const ps = f.coords, cs = f.colors;
        if (f.type === "lattice") {
            const per = f.verticesPerRow, rows = Math.floor(ps.length / per) - 1;
            for (let i = 0; i < rows; i++) {
                for (let j = 0, q = i * per; j < per - 1; j++, q++) {
                    tri([ps[q], ps[q + 1], ps[q + per]], [cs[q], cs[q + 1], cs[q + per]]);
                    tri([ps[q + per + 1], ps[q + 1], ps[q + per]], [cs[q + per + 1], cs[q + 1], cs[q + per]]);
                }
            }
        } else {
            for (let i = 0; i + 2 < ps.length; i += 3) { tri([ps[i], ps[i + 1], ps[i + 2]], [cs[i], cs[i + 1], cs[i + 2]]); }
        }
    });
    return { img: { width: w, height: hh, data: out, opaque: false }, m: [W / w, 0, 0, H / hh, b[0], b[1]] };
}

/* ---------- paths ---------- */

class PathBuilder {
    constructor() { this.reset(); }
    reset() { this.subs = []; this.cur = null; this.start = null; }
    move(x, y) { this.cur = { closed: false, pts: [pt(x, y)] }; this.subs.push(this.cur); this.start = [x, y]; }
    begin(x, y) { if (!this.cur) { const s = this.start || [x, y]; this.move(s[0], s[1]); } }
    line(x, y) { this.begin(x, y); this.cur.pts.push(pt(x, y)); }
    curve(x1, y1, x2, y2, x, y) {
        this.begin(x1, y1);
        const l = this.cur.pts[this.cur.pts.length - 1], q = pt(x, y);
        l.ox = x1; l.oy = y1;
        q.ix = x2; q.iy = y2;
        this.cur.pts.push(q);
    }
    last() { const s = this.cur; if (!s) { return this.start || [0, 0]; } const p = s.pts[s.pts.length - 1]; return [p.x, p.y]; }
    close() {
        const s = this.cur;
        if (!s) { return; }
        s.closed = true;
        joinEnds(s);
        this.cur = null;
    }
    // finished outlines; lone move operators say nothing
    take() {
        const list = this.subs.filter(function (s) { return s.pts.length > 1 || s.closed; });
        list.forEach(markSmooth);
        this.reset();
        return list;
    }
}

// the last point of a closed outline often repeats the first
function joinEnds(s) {
    const a = s.pts[0], b = s.pts[s.pts.length - 1];
    if (s.pts.length > 1 && Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3) {
        a.ix = b.ix; a.iy = b.iy;
        s.pts.pop();
    }
}

// the box of an upright rectangle, or null
function rectOf(subs) {
    if (subs.length !== 1 || subs[0].pts.length < 4 || subs[0].pts.length > 5) { return null; }
    const p = subs[0].pts, b = subsBox(subs), e = 1e-3;
    const edge = function (q) { return (Math.abs(q.x - b.x0) < e || Math.abs(q.x - b.x1) < e) && (Math.abs(q.y - b.y0) < e || Math.abs(q.y - b.y1) < e) && Math.hypot(q.ix - q.x, q.iy - q.y) < e && Math.hypot(q.ox - q.x, q.oy - q.y) < e; };
    if (!p.every(edge)) { return null; }
    for (let i = 1; i < 4; i++) { if (Math.abs(p[i].x - p[i - 1].x) > e && Math.abs(p[i].y - p[i - 1].y) > e) { return null; } }
    return b;
}

function holds(o, b, d) { return o.x0 <= b.x0 + d && o.y0 <= b.y0 + d && o.x1 >= b.x1 - d && o.y1 >= b.y1 - d; }

function sameSubs(a, b) {
    if (a.length !== b.length) { return false; }
    return a.every(function (s, i) {
        const t = b[i];
        if (s.pts.length !== t.pts.length) { return false; }
        return s.pts.every(function (p, k) {
            const q = t.pts[k];
            return Math.abs(p.x - q.x) + Math.abs(p.y - q.y) + Math.abs(p.ox - q.ox) + Math.abs(p.oy - q.oy) + Math.abs(p.ix - q.ix) + Math.abs(p.iy - q.iy) < 0.01;
        });
    });
}

/* ---------- running the operators of a page ---------- */

function freshState(ctm) {
    return {
        ctm: ctm, fill: { c: "#000000" }, stroke: { c: "#000000" }, fa: 1, sa: 1, blend: "normal", lw: 1, cap: 0, join: 0, miter: 10, dash: null, dashOff: 0,
        chain: null, mask: null, font: null, size: 0, cs: 0, ws: 0, hs: 1, lead: 0, rise: 0, mode: 0
    };
}

class Runner {
    constructor(doc, o) {
        this.doc = doc;
        this.o = o;
        this.notes = new Set();
        this.pictures = [];
        this.count = 0;
        this.rawId = 0;
        this.layers = new Map();
        this.fontNotes = new Set();
    }

    startPage(page) {
        this.page = page;
        this.objs = page.objs;
        this.common = page.common;
        this.base = page.matrix;
        this.s = freshState(page.matrix);
        this.stack = [];
        this.box = this.doc.root;
        this.path = new PathBuilder();
        this.clipNext = null;
        this.tm = IDENT;
        this.tx = 0; this.ty = 0; this.lx = 0; this.ly = 0;
        this.line = null;
        this.textClip = null;
        this.marks = [];
        this.depth = 0;
        this.tempMask = null;
    }

    /* ----- where objects go ----- */

    layer(id) {
        const known = this.layers.get(id), cfg = this.o.config, g = cfg && id ? cfg.getGroup(id) : null;
        const top = this.box.children[this.box.children.length - 1];
        if (known && known.parent === this.box && (known.node === top || known.page !== this.page)) { known.page = this.page; return known.node; }
        const l = make(this.doc, "layer", {
            name: (g && g.name) || NAMES.layer + " " + (this.doc.root.children.length + 1), color: LAYER_COLORS[this.layers.size % LAYER_COLORS.length], children: []
        });
        if (g && g.visible === false) { l.hidden = 1; }
        this.layers.set(id || "", { node: l, parent: this.box, page: this.page });
        this.box.children.push(l);
        return l;
    }

    // the group an object belongs in, making clip and mask groups on the way
    home(st, box) {
        let at = this.box;
        if (at.type === "root" || at === this.doc.root) { at = this.layer(""); }
        const list = [];
        for (let c = st.chain; c; c = c.parent) { list.unshift(c); }
        if (st.mask) { list.push(st.mask); }
        for (const c of list) {
            const last = at.children[at.children.length - 1];
            if (last && last._by === c) { at = last; continue; }
            if (c.rect && (holds(c.rect, this.page.box, 1) || holds(c.rect, box, 0.05))) { continue; }
            if (c.subs && !c.subs.length) { return null; }
            const g = make(this.doc, "group", { children: [] });
            Object.defineProperty(g, "_by", { value: c, configurable: true });
            at.children.push(g);
            at = g;
        }
        return at;
    }

    place(n, st) {
        if (++this.count > MAX_NODES) { throw new Error("The file holds too many objects"); }
        const b = bounds(n, true);
        if (!boxOk(b)) { return; }
        const at = this.home(st, b);
        if (!at) { return; }
        const last = at.children[at.children.length - 1];
        // a stroke drawn right after the fill of the same outline
        if (n.type === "path" && n.stroke && !n.fill && last && last.type === "path" && last.fill && !last.stroke && last.blend === n.blend && sameSubs(last.subs, n.subs)) {
            const a = last.opacity === undefined ? 1 : last.opacity, c = n.opacity === undefined ? 1 : n.opacity;
            if (a < 1 || c < 1) { last.fill = withAlpha(last.fill, a); n.stroke = withAlpha(n.stroke, c); delete last.opacity; }
            ["stroke", "sw", "cap", "join", "miter", "dash", "dashOff"].forEach(function (k) { if (n[k] !== undefined) { last[k] = n[k]; } });
            touch(last);
            return;
        }
        at.children.push(n);
    }

    // turn the marks of clip and mask groups into real objects
    finish(node) {
        const self = this;
        if (!node.children) { return node; }
        node.children = node.children.map(function (c) { return self.finish(c); }).filter(function (c) { return c && !(c.type === "group" && !c.children.length); });
        const by = node._by;
        if (by && by.mask) { return this.masked(node, by.mask); }
        if (by) {
            const p = make(this.doc, "path", { subs: mapSubs(IDENT, by.subs), fill: null, stroke: null });
            if (by.rule === "evenodd") { p.rule = "evenodd"; }
            node.children.push(p);
            node.clip = 1;
        }
        touch(node);
        return node;
    }

    // content seen through a soft mask
    masked(node, mask) {
        const m = this.finish(mask.node), kid = node.children.length === 1 ? node.children[0] : null;
        let see = m.children.length === 1 ? m.children[0] : null;
        while (see && see.type === "group" && !see.blend && (see.opacity === undefined || see.opacity === 1) && see.children.length === (see.clip ? 2 : 1)) { see = see.children[0]; }
        const plain = see && see.type === "path" && !see.stroke && see.fill && (see.opacity === undefined || see.opacity === 1);
        if (mask.lum && plain && kid && kid.type === "path" && !kid.stroke && kid.fill && holds(growBox(bounds(see, true), 0.5), bounds(kid, true), 0.5)) {
            const p = blendAlpha(kid.fill, see.fill);
            if (p) { kid.fill = p; touch(kid); return kid; }
        }
        this.notes.add("Some objects use opacity masks. They are shown as they are, but only as a whole can they be moved, scaled and turned.");
        const defs = new Defs("k" + (++this.rawId) + "-"), go = function (n) { return toV(n, defs, go); };
        const body = node.children.map(go), look = m.children.map(go), box = bounds(node, true);
        const id = defs.add(null, function (i) {
            const a = { id: i, maskUnits: "userSpaceOnUse", x: num(box.x0 - 1), y: num(box.y0 - 1), width: num(box.x1 - box.x0 + 2), height: num(box.y1 - box.y0 + 2) };
            if (!mask.lum) { a.style = "mask-type:alpha"; }
            return h("mask", a, look);
        });
        return this.raw(h("g", { mask: "url(#" + id + ")" }, body), defs, box);
    }

    raw(v, defs, box) {
        const svg = cleanMarkup((defs.list.length ? toXml(h("defs", {}, defs.list), "") : "") + toXml(v, ""));
        return svg ? make(this.doc, "raw", { svg: svg, m: IDENT.slice(), box: box }) : null;
    }

    /* ----- paint ----- */

    paint(which) {
        const p = this.s[which];
        if (p.c) { return solid(p.c); }
        if (p.ir && p.ir[0] === "RadialAxial") { return shadingPaint(p.ir, this.base); }
        return solid("#808080");
    }

    setPattern(which, args) {
        if (this.frozen) { return; }
        this.s[which] = { ir: args };
    }

    setColor(which, a) { if (!this.frozen) { this.s[which] = { c: hex(a[0], a[1], a[2]) }; } }

    common_(n, alpha) {
        if (alpha < 1) { n.opacity = alpha; }
        if (this.s.blend !== "normal") { n.blend = this.s.blend; }
        return n;
    }

    strokeLook(n) {
        const s = this.s, k = meanScale(s.ctm);
        n.stroke = this.paint("stroke");
        // width 0 means the thinnest line a device can draw
        n.sw = Math.max(0.05, Math.round(s.lw * k * 1e4) / 1e4);
        if (s.cap) { n.cap = s.cap === 1 ? "round" : "square"; }
        if (s.join) { n.join = s.join === 1 ? "round" : "bevel"; }
        if (!s.join && s.miter !== 4) { n.miter = s.miter; }
        if (s.dash && s.dash.length && s.dash.some(function (v) { return v > 0; })) {
            n.dash = s.dash.map(function (v) { return Math.round(v * k * 1e4) / 1e4; });
            if (s.dashOff) { n.dashOff = s.dashOff * k; }
        }
    }

    drawPath(fill, stroke, rule) {
        const subs = this.path.take(), s = this.s;
        this.endClip(subs);
        if (!subs.length) { return; }
        this.draw(subs, fill, stroke, rule, s);
    }

    draw(subs, fill, stroke, rule, s) {
        const kind = fill && s.fill.ir && s.fill.ir[0];
        if (kind === "TilingPattern" || kind === "Mesh") {
            if (kind === "Mesh") { this.mesh(s.fill.ir, this.base, subs, rule); } else { this.tiles(s.fill.ir, subs, rule); }
            if (!stroke) { return; }
            fill = false;
        }
        const n = { subs: subs, fill: null, stroke: null };
        if (rule === "evenodd" && subs.length > 1) { n.rule = "evenodd"; }
        if (fill) { n.fill = this.paint("fill"); }
        if (stroke) { this.strokeLook(n); }
        if (fill && !stroke) { subs.forEach(function (q) { if (!q.closed && q.pts.length > 2) { const c = q.pts.length; joinEnds(q); if (q.pts.length < c) { q.closed = true; } } }); }
        if (fill && stroke && (s.fa < 1 || s.sa < 1)) {
            if (s.fa === s.sa) { this.common_(n, s.fa); } else { n.fill = withAlpha(n.fill, s.fa); n.stroke = withAlpha(n.stroke, s.sa); this.common_(n, 1); }
        } else { this.common_(n, fill ? s.fa : s.sa); }
        this.place(make(this.doc, "path", n), s);
    }

    endClip(subs) {
        if (!this.clipNext) { return; }
        this.addClip(subs.map(function (q) { return { closed: true, pts: q.pts.map(function (p) { return Object.assign({}, p); }) }; }), this.clipNext);
        this.clipNext = null;
    }

    addClip(subs, rule) {
        subs.forEach(joinEnds);
        this.s.chain = { parent: this.s.chain, subs: subs, rule: rule, rect: rectOf(subs) };
    }

    // "paint the shading everywhere": inside a clip that is a filled shape
    shading(ir) {
        const s = this.s, list = [];
        for (let c = s.chain; c; c = c.parent) { list.push(c); }
        const page = this.page.box, boxes = list.map(function (c) { return subsBox(c.subs); });
        // rectangles around a tighter clip add nothing
        const keep = list.filter(function (c, i) {
            return !(c.rect && (holds(c.rect, page, 1) || boxes.some(function (b, k) { return k !== i && boxOk(b) && holds(c.rect, b, 0.05) && (k < i || !holds(b, c.rect, 0.05)); })));
        });
        const shape = keep[0] || list[0], st = Object.assign({}, s);
        const subs = shape ? mapSubs(IDENT, shape.subs) : rect(page.x0, page.y0, page.x1 - page.x0, page.y1 - page.y0);
        if (!subs.length) { return; }
        st.chain = null;
        keep.slice(1).reverse().forEach(function (c) { st.chain = { parent: st.chain, subs: c.subs, rule: c.rule, rect: c.rect }; });
        if (ir[0] === "Mesh") { this.mesh(ir, s.ctm, subs, shape ? shape.rule : "nonzero", st); return; }
        if (ir[0] !== "RadialAxial") { return; }
        subs.forEach(markSmooth);
        const n = { subs: subs, stroke: null, fill: shadingPaint(ir, s.ctm) };
        if (shape && shape.rule === "evenodd" && subs.length > 1) { n.rule = "evenodd"; }
        this.place(make(this.doc, "path", this.common_(n, s.fa)), st);
    }

    mesh(ir, m, subs, rule, st) {
        const r = meshRgba(ir);
        if (!r) { return; }
        this.notes.add("Gradient meshes were turned into pictures.");
        const s = Object.assign({}, st || this.s);
        s.chain = { parent: s.chain, subs: subs, rule: rule || "nonzero", rect: rectOf(subs) };
        this.picture(r.img, mul(mul(m, ir[6] || IDENT), r.m), s);
    }

    picture(img, m, s) {
        if (!img) { return; }
        const n = make(this.doc, "image", this.common_({ href: MISSING, w: img.width, h: img.height, m: m }, s.fa));
        this.pictures.push({ node: n, img: img });
        this.place(n, s);
    }

    image(img, mask) {
        const s = this.s, w = img.width, hh = img.height, m = mul(s.ctm, [1 / w, 0, 0, -1 / hh, 0, 1]);
        if (!mask) { this.picture(rgbaOf(img), m, s); return; }
        const p = this.paint("fill");
        if (w === 1 && hh === 1 && !(img.data[0] & 128)) {
            // one dot stretched to a rectangle
            this.draw(mapSubs(s.ctm, rect(0, 0, 1, 1)), true, false, "nonzero", s);
            return;
        }
        this.picture(maskRgba(img, p.t === "solid" ? p.c : p.stops[0].c), m, s);
    }

    /* ----- patterns ----- */

    tiles(ir, subs, rule) {
        const self = this, s = this.s, m = mul(this.base, ir[3] || IDENT), i = inv(m), bb = ir[4], xs = Math.abs(ir[5]) || bb[2] - bb[0], ys = Math.abs(ir[6]) || bb[3] - bb[1];
        if (!i || this.depth > 8) { return; }
        const area = mapBox(i, subsBox(subs));
        const x0 = Math.floor((area.x0 - bb[2]) / xs) + 1, x1 = Math.ceil((area.x1 - bb[0]) / xs) - 1, y0 = Math.floor((area.y0 - bb[3]) / ys) + 1, y1 = Math.ceil((area.y1 - bb[1]) / ys) - 1;
        const nx = Math.max(0, x1 - x0 + 1), ny = Math.max(0, y1 - y0 + 1);
        if (!nx || !ny) { return; }
        const one = function (ctm) {
            const kept = { s: self.s, base: self.base, box: self.box, stack: self.stack, path: self.path, clipNext: self.clipNext, frozen: self.frozen, line: self.line, page: self.page };
            const g = make(self.doc, "group", { children: [] });
            const st = freshState(ctm);
            if (ir[7] === 2 && ir[1]) { st.fill = st.stroke = { c: hex(ir[1][0], ir[1][1], ir[1][2]) }; self.frozen = true; }
            self.s = st; self.base = ctm; self.box = g; self.stack = []; self.path = new PathBuilder(); self.clipNext = null; self.line = null;
            self.page = Object.assign({}, kept.page, { box: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity } });
            self.addClip(mapSubs(ctm, rect(bb[0], bb[1], bb[2] - bb[0], bb[3] - bb[1])), "nonzero");
            self.run(ir[2].fnArray, ir[2].argsArray);
            Object.assign(self, kept);
            return self.finish(g);
        };
        const cell = one(m), parts = leaves(cell.children).length;
        if (!cell.children.length) { return; }
        const st = Object.assign({}, s);
        if (nx * ny * parts > MAX_TILES) {
            const inner = one(IDENT), defs = new Defs("k" + (++this.rawId) + "-"), go = function (n) { return toV(n, defs, go); };
            const id = defs.add(null, function (d) {
                return h("pattern", { id: d, patternUnits: "userSpaceOnUse", x: num(bb[0]), y: num(bb[1]), width: num(xs), height: num(ys), patternTransform: matrixText(m) }, inner.children.map(go));
            });
            const r = this.raw(h("path", { d: toD(subs), fill: "url(#" + id + ")", "fill-rule": rule || "nonzero" }), defs, subsBox(subs));
            if (r) { this.place(this.common_(r, s.fa), st); }
            this.notes.add("Some objects use fine patterns. They are shown as they are, but only as a whole can they be moved, scaled and turned.");
            return;
        }
        const g = make(this.doc, "group", { children: [], name: "Pattern" });
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const v = [m[0] * x * xs + m[2] * y * ys, m[1] * x * xs + m[3] * y * ys];
                cell.children.forEach(function (c) { const q = clone(self.doc, c); transform(q, translate(v[0], v[1])); g.children.push(q); });
            }
        }
        const box = rectOf(subs), all = bounds(g, true);
        if (!box || !holds(box, all, 0.05)) {
            const p = { subs: mapSubs(IDENT, subs), fill: null, stroke: null };
            if (rule === "evenodd") { p.rule = "evenodd"; }
            g.children.push(make(this.doc, "path", p));
            g.clip = 1;
        }
        touch(g);
        this.count += g.children.length;
        this.place(this.common_(g, s.fa), st);
    }

    /* ----- text ----- */

    setFont(id, size) {
        let f = null;
        try { f = this.common.get(id); } catch (e) { f = null; }
        this.s.font = f;
        this.s.size = size;
    }

    show(glyphs) {
        const s = this.s, font = s.font;
        if (!font || !s.size) { return; }
        const dir = s.size < 0 ? -1 : 1, size = Math.abs(s.size), hs = s.hs * dir, fm = font.fontMatrix || [0.001, 0, 0, 0.001, 0, 0], unit = size * fm[0];
        const M = mul(mul(s.ctm, this.tm), mul(translate(this.tx, this.ty + s.rise), [hs, 0, 0, dir > 0 ? -1 : 1, 0, 0]));
        const items = [], self = this;
        let x = 0, text = "", bad = false;
        glyphs.forEach(function (g) {
            if (g === null) { x += dir * s.ws; return; }
            if (typeof g === "number") {
                const step = (font.vertical ? 1 : -1) * g * size / 1000;
                x += step;
                if (step > size * 0.2 && text && !/\s$/.test(text)) { text += " "; }
                return;
            }
            const gap = (g.isSpace ? s.ws : 0) + s.cs;
            let gx = x, gy = 0, w = g.width;
            if (font.vertical) {
                const v = g.vmetric || font.defaultVMetrics;
                gx = -(g.vmetric ? v[1] : w * 0.5) * unit;
                gy = x + v[2] * unit;
                w = v ? -v[0] : w;
            }
            if (g.isInFont || font.missingFile || font.isType3Font) { items.push({ g: g, x: gx, y: gy }); }
            const u = g.unicode || "";
            text += u;
            if (!u || /[\uE000-\uF8FF\uFFFD\u0000-\u0008\u000e-\u001f]/.test(u)) { bad = bad || !g.isSpace; }
            x += w * unit + (font.vertical ? -gap * dir : gap * dir);
        });
        const end = function () { if (font.vertical) { self.ty -= x; } else { self.tx += x * hs; } };
        const mode = s.mode & 3, clip = s.mode & 4;
        if (font.isType3Font) { this.type3(font, items, M, size, fm); end(); return; }
        if (mode === 3 && !clip) { end(); return; }
        const family = this.o.fonts && this.o.fonts.get(font.name);
        const drawable = items.every(function (it) { return self.glyph(font, it.g.fontChar) !== null; });
        if (mode !== 3 && !clip && !font.vertical && !bad && ((family && family.use) || !drawable) && text) {
            this.typeset(font, family, text, M, size, x);
            end();
            return;
        }
        if (!drawable) { this.notes.add("Some text could not be read because its font is not in the file."); }
        this.endLine();
        let subs = [];
        items.forEach(function (it) {
            const at = mul(M, translate(it.x, it.y)), p = self.glyph(font, it.g.fontChar);
            if (p) { subs = subs.concat(mapSubs(mul(at, scaleOf(p, size)), p.subs)); }
            const ac = it.g.accent;
            if (ac) {
                const q = self.glyph(font, ac.fontChar);
                if (q) { subs = subs.concat(mapSubs(mul(mul(M, translate(it.x + ac.offset.x, it.y - ac.offset.y)), scaleOf(q, size)), q.subs)); }
            }
        });
        subs = subs.filter(function (q) { return q.pts.length > 1; });
        subs.forEach(function (q) { q.closed = true; });
        end();
        if (clip) { this.textClip = (this.textClip || []).concat(subs); }
        if (!subs.length || mode === 3) { return; }
        const n = { subs: subs, fill: null, stroke: null };
        if (text.trim()) { n.name = text.trim().slice(0, 60); }
        if (mode !== 1) {
            if (s.fill.ir && s.fill.ir[0] !== "RadialAxial") { this.draw(subs, true, mode === 2, "nonzero", s); return; }
            n.fill = this.paint("fill");
        }
        if (mode === 1 || mode === 2) { this.strokeLook(n); }
        this.place(make(this.doc, "path", this.common_(n, mode === 1 ? s.sa : s.fa)), s);
    }

    // outlines of a character; null when the font has none
    glyph(font, ch) {
        const cache = font._vs || (font._vs = new Map());
        if (cache.has(ch)) { return cache.get(ch); }
        let cmds = null, r = null;
        try { cmds = this.common.get(font.loadedName + "_path_" + ch); } catch (e) { cmds = null; }
        if (cmds) {
            const b = new PathBuilder();
            r = { pre: IDENT, post: IDENT, size: false };
            let m = IDENT;
            const stack = [], p = function (x, y) { return apply(m, x, y); };
            cmds.forEach(function (c) {
                const a = c.args || [];
                let q, w, z;
                switch (c.cmd) {
                    case "save": stack.push(m); break;
                    case "restore": m = stack.pop() || IDENT; break;
                    case "scale":
                        // the size is filled in when the glyph is used
                        if (a[0] === "size") { r.size = true; m = mul(m, [1, 0, 0, -1, 0, 0]); } else { m = mul(m, [a[0], 0, 0, a[1], 0, 0]); }
                        break;
                    case "transform": m = mul(m, a); break;
                    case "translate": m = mul(m, translate(a[0], a[1])); break;
                    case "moveTo": q = p(a[0], a[1]); b.move(q[0], q[1]); break;
                    case "lineTo": q = p(a[0], a[1]); b.line(q[0], q[1]); break;
                    case "quadraticCurveTo": {
                        const l = b.last();
                        q = p(a[0], a[1]); w = p(a[2], a[3]);
                        b.curve(l[0] + (q[0] - l[0]) * 2 / 3, l[1] + (q[1] - l[1]) * 2 / 3, w[0] + (q[0] - w[0]) * 2 / 3, w[1] + (q[1] - w[1]) * 2 / 3, w[0], w[1]);
                        break;
                    }
                    case "bezierCurveTo": q = p(a[0], a[1]); w = p(a[2], a[3]); z = p(a[4], a[5]); b.curve(q[0], q[1], w[0], w[1], z[0], z[1]); break;
                    default: break;
                }
            });
            r.subs = b.subs.filter(function (s) { return s.pts.length > 1; });
            r.subs.forEach(function (s) { joinEnds(s); s.closed = true; markSmooth(s); });
        }
        cache.set(ch, r);
        return r;
    }

    type3(font, items, M, size, fm) {
        const self = this;
        if (this.depth > 6) { return; }
        items.forEach(function (it) {
            const ops = font.charProcOperatorList && font.charProcOperatorList[it.g.operatorListId];
            if (!ops) { return; }
            const kept = self.s;
            // glyph space is y up like the page
            self.s = Object.assign({}, kept, { ctm: mul(mul(M, mul(translate(it.x, it.y), [size, 0, 0, -size, 0, 0])), fm) });
            const tm = self.tm, tx = self.tx, ty = self.ty;
            self.run(ops.fnArray, ops.argsArray);
            self.tm = tm; self.tx = tx; self.ty = ty;
            self.s = kept;
        });
    }

    // collect editable type: pieces on one line, and lines of one paragraph
    typeset(font, family, text, M, size, width) {
        const s = this.s, k = meanScale(M), m = [M[0] / k, M[1] / k, M[2] / k, M[3] / k, M[4], M[5]], f = family || fontFromName(font.name);
        const st = { font: f.family, size: Math.round(size * k * 1000) / 1000, weight: f.weight || 400 };
        if (f.italic) { st.italic = 1; }
        if (Math.abs(s.cs) > 1e-4) { st.track = Math.round(s.cs / size * 1000); }
        const look = { fill: null, stroke: null };
        const mode = s.mode & 3;
        if (mode !== 1) { look.fill = this.paint("fill"); }
        if (mode === 1 || mode === 2) { this.strokeLook(look); }
        const l = this.line, w = width * k, fits = l && !look.stroke && !l.look.stroke && l.st === this.styleKey(s) && [0, 1, 2, 3].every(function (i) { return Math.abs(l.m[i] - m[i]) < 1e-3; });
        const piece = { t: text, st: st, fill: look.fill, w: w };
        if (fits) {
            const q = apply(inv(l.m), m[4], m[5]), big = Math.max(l.size, st.size);
            const dy = q[1] - l.y, gap = q[0] - l.x;
            if (Math.abs(dy) < big * 0.02 && gap > -0.25 * big && gap < 1.2 * big) {
                if (gap > 0.15 * big && !/\s$/.test(l.pieces[l.pieces.length - 1].t) && !/^\s/.test(text)) { piece.t = " " + piece.t; piece.gap = 1; }
                l.pieces.push(piece);
                l.x = q[0] + w;
                l.size = big;
                return;
            }
            if (l.block === this.block && dy > big * 0.7 && dy < big * 3 && Math.abs(q[0]) < big * 0.05 && (!l.lead || Math.abs(l.lead - dy) < big * 0.03)) {
                l.lead = l.lead || dy;
                l.y = q[1];
                piece.nl = 1;
                l.pieces.push(piece);
                l.x = q[0] + w;
                return;
            }
        }
        this.endLine();
        this.line = { m: m, x: w, y: 0, size: st.size, pieces: [piece], look: look, st: this.styleKey(s), block: this.block, s: Object.assign({}, s), blend: s.blend };
    }

    styleKey(s) { return [s.fa, s.sa, s.blend, s.mode].join() + (s.chain ? "c" : ""); }

    endLine() {
        const l = this.line;
        if (!l) { return; }
        this.line = null;
        const first = l.pieces[0], runs = [];
        // the font here is seldom as wide as the one in the file: spread the difference
        let own = 0, want = 0, chars = 0;
        l.pieces.forEach(function (p) {
            own += widthOf(p.t, Object.assign({}, STYLE, p.st));
            want += p.w + (p.gap ? widthOf(" ", Object.assign({}, STYLE, p.st)) : 0);
            chars += Array.from(p.t).length * p.st.size;
        });
        const spread = chars && own ? Math.round((want - own) / chars * 1000) : 0;
        l.pieces.forEach(function (p) {
            const s = {};
            if (Math.abs(spread) >= 2 && Math.abs(spread) <= 120) { p.st.track = (p.st.track || 0) + spread; }
            Object.keys(p.st).forEach(function (k) { if (p.st[k] !== first.st[k]) { s[k] = p.st[k]; } });
            if (first.st.italic && !p.st.italic) { s.italic = 0; }
            if (first.st.track && !p.st.track) { s.track = 0; }
            if (JSON.stringify(p.fill) !== JSON.stringify(first.fill)) { s.fill = p.fill; }
            const t = (p.nl ? "\n" : "") + p.t, last = runs[runs.length - 1];
            if (last && JSON.stringify(last.s || {}) === JSON.stringify(s)) { last.t += t; return; }
            runs.push(Object.keys(s).length ? { t: t, s: s } : { t: t });
        });
        if (!runs.some(function (r) { return r.t.trim(); })) { return; }
        const style = Object.assign({}, STYLE, first.st);
        if (l.lead) { style.lead = Math.round(l.lead * 100) / 100; }
        const n = Object.assign({ kind: "point", m: l.m, align: "left", style: style, runs: runs }, l.look), was = this.s;
        this.s = l.s;
        this.place(make(this.doc, "text", this.common_(n, l.s.fa)), l.s);
        this.s = was;
    }

    /* ----- the operators ----- */

    save() { this.stack.push(this.s); this.s = Object.assign({}, this.s); }
    restore() { if (this.stack.length) { this.s = this.stack.pop(); } }

    build(ops, args) {
        const O = this.o.OPS, m = this.s.ctm, p = this.path;
        let j = 0;
        if (this.at === undefined || !p.subs.length) { this.at = [0, 0]; }
        const A = function (x, y) { return apply(m, x, y); };
        for (let i = 0; i < ops.length; i++) {
            let a, b, c;
            switch (ops[i]) {
                case O.rectangle: {
                    const x = args[j++], y = args[j++], w = args[j++], hh = args[j++];
                    a = A(x, y); p.move(a[0], a[1]);
                    [[x + w, y], [x + w, y + hh], [x, y + hh]].forEach(function (q) { b = A(q[0], q[1]); p.line(b[0], b[1]); });
                    p.close();
                    this.at = [x, y];
                    break;
                }
                case O.moveTo: this.at = [args[j++], args[j++]]; a = A(this.at[0], this.at[1]); p.move(a[0], a[1]); break;
                case O.lineTo: this.at = [args[j++], args[j++]]; a = A(this.at[0], this.at[1]); p.line(a[0], a[1]); break;
                case O.curveTo:
                    a = A(args[j], args[j + 1]); b = A(args[j + 2], args[j + 3]); this.at = [args[j + 4], args[j + 5]]; c = A(this.at[0], this.at[1]); j += 6;
                    p.curve(a[0], a[1], b[0], b[1], c[0], c[1]);
                    break;
                case O.curveTo2:
                    a = p.last(); b = A(args[j], args[j + 1]); this.at = [args[j + 2], args[j + 3]]; c = A(this.at[0], this.at[1]); j += 4;
                    p.curve(a[0], a[1], b[0], b[1], c[0], c[1]);
                    break;
                case O.curveTo3:
                    a = A(args[j], args[j + 1]); this.at = [args[j + 2], args[j + 3]]; c = A(this.at[0], this.at[1]); j += 4;
                    p.curve(a[0], a[1], c[0], c[1], c[0], c[1]);
                    break;
                case O.closePath: p.close(); break;
                default: break;
            }
        }
    }

    gstate(list) {
        const s = this.s, self = this;
        list.forEach(function (e) {
            const v = e[1];
            switch (e[0]) {
                case "LW": s.lw = v; break;
                case "LC": s.cap = v; break;
                case "LJ": s.join = v; break;
                case "ML": s.miter = v; break;
                case "D": s.dash = v[0]; s.dashOff = v[1]; break;
                case "Font": self.setFont(v[0], v[1]); break;
                case "CA": s.sa = v; break;
                case "ca": s.fa = v; break;
                case "BM": { const b = v === "source-over" ? "normal" : v; s.blend = BLENDS.indexOf(b) >= 0 ? b : "normal"; break; }
                case "SMask": s.mask = v ? self.tempMask : null; break;
                default: break;
            }
        });
    }

    run(fns, argsList) {
        const O = this.o.OPS;
        if (++this.depth > MAX_DEPTH) { this.depth--; return; }
        const level = this.stack.length;
        for (let i = 0; i < fns.length; i++) {
            const a = argsList[i], s = this.s, fn = fns[i];
            // type is collected over several operators; anything drawn ends it
            if (this.line && (fn === O.constructPath || fn === O.shadingFill || fn === O.paintFormXObjectBegin || fn === O.beginGroup || fn === O.endGroup ||
                fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject || fn === O.endMarkedContent || fn === O.beginMarkedContentProps)) { this.endLine(); }
            switch (fn) {
                case O.save: this.save(); break;
                case O.restore: this.restore(); break;
                case O.transform: s.ctm = mul(s.ctm, a); break;
                case O.setLineWidth: s.lw = a[0]; break;
                case O.setLineCap: s.cap = a[0]; break;
                case O.setLineJoin: s.join = a[0]; break;
                case O.setMiterLimit: s.miter = a[0]; break;
                case O.setDash: s.dash = a[0]; s.dashOff = a[1]; break;
                case O.setGState: this.gstate(a[0]); break;
                case O.setFillRGBColor: this.setColor("fill", a); break;
                case O.setStrokeRGBColor: this.setColor("stroke", a); break;
                case O.setFillGray: this.setColor("fill", [a[0] * 255, a[0] * 255, a[0] * 255]); break;
                case O.setStrokeGray: this.setColor("stroke", [a[0] * 255, a[0] * 255, a[0] * 255]); break;
                case O.setFillColorN: this.setPattern("fill", a); break;
                case O.setStrokeColorN: this.setPattern("stroke", a); break;
                case O.constructPath: this.build(a[0], a[1]); break;
                case O.moveTo: case O.lineTo: case O.curveTo: case O.curveTo2: case O.curveTo3: case O.rectangle: this.build([fn], a); break;
                case O.closePath: this.path.close(); break;
                case O.clip: this.clipNext = "nonzero"; break;
                case O.eoClip: this.clipNext = "evenodd"; break;
                case O.endPath: this.endClip(this.path.take()); break;
                case O.closeStroke: this.path.close(); this.drawPath(false, true, "nonzero"); break;
                case O.stroke: this.drawPath(false, true, "nonzero"); break;
                case O.fill: this.drawPath(true, false, "nonzero"); break;
                case O.eoFill: this.drawPath(true, false, "evenodd"); break;
                case O.closeFillStroke: this.path.close(); this.drawPath(true, true, "nonzero"); break;
                case O.fillStroke: this.drawPath(true, true, "nonzero"); break;
                case O.closeEOFillStroke: this.path.close(); this.drawPath(true, true, "evenodd"); break;
                case O.eoFillStroke: this.drawPath(true, true, "evenodd"); break;
                case O.shadingFill: this.shading(a[0]); break;

                case O.beginText: this.tm = IDENT; this.tx = this.ty = this.lx = this.ly = 0; this.block = (this.block || 0) + 1; break;
                case O.endText:
                    if (this.textClip) { this.addClip(this.textClip, "nonzero"); this.textClip = null; }
                    break;
                case O.setCharSpacing: s.cs = a[0]; break;
                case O.setWordSpacing: s.ws = a[0]; break;
                case O.setHScale: s.hs = a[0] / 100; break;
                case O.setLeading: s.lead = -a[0]; break;
                case O.setFont: this.setFont(a[0], a[1]); break;
                case O.setTextRenderingMode: s.mode = a[0]; break;
                case O.setTextRise: s.rise = a[0]; break;
                case O.setLeadingMoveText: s.lead = a[1]; this.tx = this.lx += a[0]; this.ty = this.ly += a[1]; break;
                case O.moveText: this.tx = this.lx += a[0]; this.ty = this.ly += a[1]; break;
                case O.setTextMatrix: this.tm = Array.from(a); this.tx = this.ty = this.lx = this.ly = 0; break;
                case O.nextLine: this.tx = this.lx; this.ty = this.ly += s.lead; break;
                case O.showText: case O.showSpacedText: this.show(a[0]); break;
                case O.nextLineShowText: this.tx = this.lx; this.ty = this.ly += s.lead; this.show(a[0]); break;
                case O.nextLineSetSpacingShowText: s.ws = a[0]; s.cs = a[1]; this.tx = this.lx; this.ty = this.ly += s.lead; this.show(a[2]); break;

                case O.beginMarkedContent: this.marks.push(null); break;
                case O.beginMarkedContentProps: {
                    const id = a[0] === "OC" && a[1] ? a[1].id || (a[1].ids && a[1].ids[0]) : null;
                    this.marks.push(id ? this.box : null);
                    if (id) {
                        // layers hold layers; inside of groups a mark is only a name
                        if (this.box === this.doc.root || this.box.type === "layer") { this.box = this.layer(id); }
                    }
                    break;
                }
                case O.endMarkedContent: { const b = this.marks.pop(); if (b) { this.box = b; } break; }

                case O.paintFormXObjectBegin: {
                    this.save();
                    this.s.base = this.base;
                    if (a[0]) { this.s.ctm = mul(this.s.ctm, a[0]); }
                    this.base = this.s.ctm;
                    if (a[1]) { const b = a[1]; this.addClip(mapSubs(this.s.ctm, rect(b[0], b[1], b[2] - b[0], b[3] - b[1])), "nonzero"); }
                    break;
                }
                case O.paintFormXObjectEnd: this.base = this.s.base || this.base; this.restore(); break;
                case O.beginGroup: {
                    this.save();
                    this.s.frame = { box: this.box, outer: s, options: a[0] || {} };
                    this.box = make(this.doc, "group", { children: [] });
                    Object.assign(this.s, { fa: 1, sa: 1, blend: "normal", chain: null, mask: null });
                    break;
                }
                case O.endGroup: {
                    // unbalanced files may leave states behind
                    while (!this.s.frame && this.stack.length > level) { this.restore(); }
                    const f = this.s.frame, g = this.box;
                    if (!f) { break; }
                    this.restore();
                    this.box = f.box;
                    if (f.options.smask) { this.tempMask = { mask: { node: g, lum: f.options.smask.subtype !== "Alpha" } }; break; }
                    this.finish(g);
                    if (!g.children.length) { break; }
                    const n = g.children.length === 1 && !g.children[0].blend && (g.children[0].opacity === undefined) ? g.children[0] : g;
                    this.place(this.common_(n, this.s.fa), this.s);
                    break;
                }

                case O.paintImageXObject: { const im = this.pics.get(a[0]); if (im) { this.image(im); } break; }
                case O.paintInlineImageXObject: this.image(a[0]); break;
                case O.paintImageMaskXObject: { const im = a[0] && a[0].data ? a[0] : null; if (im) { this.image(im, true); } break; }
                case O.paintSolidColorImageMask: this.draw(mapSubs(s.ctm, rect(0, 0, 1, 1)), true, false, "nonzero", s); break;
                default: break;
            }
            if (this.count > MAX_NODES) { throw new Error("The file holds too many objects"); }
        }
        while (this.stack.length > level && !this.s.frame) { this.restore(); }
        this.depth--;
    }

    endPage() {
        this.endLine();
        this.box = this.doc.root;
    }
}

function scaleOf(glyph, size) { return glyph.size ? [size, 0, 0, size, 0, 0] : IDENT; }

// fill a seen through the brightness of fill b; null when they do not fit
function blendAlpha(a, b) {
    const lum = function (c) { const v = rgbOf(c); return (0.3 * v[0] + 0.59 * v[1] + 0.11 * v[2]) / 255; };
    if (b.t === "solid") { return withAlpha(a, lum(b.c) * (b.a === undefined ? 1 : b.a)); }
    if (!isGradient(b)) { return null; }
    if (a.t === "solid") {
        return { t: b.t, m: b.m.slice(), stops: b.stops.map(function (s) { return { o: s.o, c: a.c, a: lum(s.c) * s.a * (a.a === undefined ? 1 : a.a) }; }), ...(b.fx || b.fy ? { fx: b.fx, fy: b.fy } : {}) };
    }
    const size = meanScale(a.m) || 1;
    if (a.t !== b.t || !a.m.every(function (v, i) { return Math.abs(v - b.m[i]) < 0.01 * size; })) { return null; }
    const at = Array.from(new Set(a.stops.concat(b.stops).map(function (s) { return Math.round(s.o * 1000) / 1000; }))).sort(function (x, y) { return x - y; });
    return Object.assign({}, a, { stops: at.map(function (o) { const p = stopAt(a.stops, o), q = stopAt(b.stops, o); return { o: o, c: p.c, a: p.a * lum(q.c) * q.a }; }) });
}

/* ---------- the file ---------- */

// every operator list inside another one (patterns, drawn characters)
function eachList(ops, common, fn, seen) {
    if (!ops || seen.has(ops)) { return; }
    seen.add(ops);
    fn(ops);
    ops.argsArray.forEach(function (a) { if (Array.isArray(a) && a[0] === "TilingPattern" && a[2]) { eachList(a[2], common, fn, seen); } });
}

function getObj(store, id) {
    return new Promise(function (ok) {
        let done = false;
        const t = setTimeout(function () { if (!done) { done = true; ok(null); } }, 60000);
        store.get(id, function (v) { if (!done) { done = true; clearTimeout(t); ok(v); } });
    });
}

/*
    readPdf(bytes, o) -> { doc, notes, pages, fonts, text }
        pdfjs        the pdf.js library
        name         name of the document
        text         "auto" keeps text editable when its font is at hand,
                     "edit" always, "outline" never
        fontReady    async (["Family name", ...]) -> the family to use, or null
        encodeImage  async ({ width, height, data, opaque }) -> data: address
        password     async (again) -> text, or null to give up
        pages        [0, 2, ...] to read only some pages
        cMapUrl      folder of the character maps for Asian fonts
        progress     (part 0..1)
*/
export async function readPdf(bytes, o) {
    o = Object.assign({ text: "auto" }, o);
    const lib = o.pdfjs, OPS = lib.OPS;
    const task = lib.getDocument({
        data: bytes.slice(), disableFontFace: true, isEvalSupported: false, cMapUrl: o.cMapUrl, cMapPacked: true, verbosity: 0, stopAtErrors: false
    });
    let gaveUp = false;
    task.onPassword = function (use, reason) {
        const again = reason === lib.PasswordResponses.INCORRECT_PASSWORD;
        Promise.resolve(o.password ? o.password(again) : null).then(function (p) {
            if (p === null || p === undefined) { gaveUp = true; task.destroy(); } else { use(p); }
        });
    };
    let pdf;
    try { pdf = await (o.password ? task.promise : Promise.race([task.promise, new Promise(function (ok, no) {
        const old = task.onPassword;
        task.onPassword = function (u, r) { no(new Error("The file is protected by a password")); old(u, r); };
    })])); } catch (e) {
        if (gaveUp) { const x = new Error("The file is protected by a password"); x.cancelled = true; throw x; }
        throw /password/i.test(e.message) ? new Error("The file is protected by a password") : new Error("The file is damaged or not a PDF file");
    }
    try {
        const doc = newDoc({ name: o.name || "Untitled-1" });
        doc.root.children = [];
        defaultSwatches(doc);
        doc.artboards = [];
        const config = await pdf.getOptionalContentConfig().catch(function () { return null; });
        const list = (o.pages || Array.from({ length: pdf.numPages }, function (x, i) { return i; })).filter(function (i) { return i >= 0 && i < pdf.numPages; });
        const run = new Runner(doc, { OPS: OPS, config: config, fonts: new Map() });
        if (list.length > 100) { list.length = 100; run.notes.add("Only the first 100 pages were opened."); }
        const cols = Math.ceil(Math.sqrt(list.length));
        let x = 0, y = 0, rowH = 0;
        for (let i = 0; i < list.length; i++) {
            const page = await pdf.getPage(list[i] + 1), view = page.getViewport({ scale: 1 }), ops = await page.getOperatorList();
            if (i % cols === 0 && i) { x = 0; y += rowH + 40; rowH = 0; }
            const w = Math.round(view.width * 1000) / 1000, hh = Math.round(view.height * 1000) / 1000;
            doc.artboards.push({ id: doc.nextId++, name: NAMES.board + " " + (i + 1), x: x, y: y, w: w, h: hh });
            await prepare(run, page, ops, o);
            run.startPage({ objs: page.objs, common: page.commonObjs, matrix: mul(translate(x, y), view.transform), box: { x0: x, y0: y, x1: x + w, y1: y + hh } });
            run.run(ops.fnArray, ops.argsArray);
            run.endPage();
            x += w + 40;
            rowH = Math.max(rowH, hh);
            page.cleanup();
            if (o.progress) { o.progress((i + 1) / list.length); }
        }
        run.finish(doc.root);
        for (const p of run.pictures) {
            let href = null;
            try { href = o.encodeImage ? await o.encodeImage(p.img) : null; } catch (e) { href = null; }
            if (href) { p.node.href = href; } else { run.notes.add("Some pictures could not be read."); }
        }
        doc.root.children.forEach(function (l) { link(l, doc.root); });
        if (!doc.root.children.length) { doc.root.children.push(make(doc, "layer", { name: NAMES.layer + " 1", color: LAYER_COLORS[0], children: [] })); link(doc.root.children[0], doc.root); }
        const a = doc.artboards[0], paper = [[595.28, 841.89], [841.89, 1190.55], [419.53, 595.28], [297.64, 419.53], [1190.55, 1683.78]].some(function (p) {
            return Math.abs(Math.min(a.w, a.h) - p[0]) < 1 && Math.abs(Math.max(a.w, a.h) - p[1]) < 1;
        });
        doc.units = paper ? "mm" : "px";
        const fonts = Array.from(run.o.fonts.values());
        const lost = fonts.filter(function (f) { return !f.found; }).map(function (f) { return f.wish; });
        if (lost.length && o.text !== "outline") {
            run.notes.add((o.text === "edit" ? "These fonts are not on this device, another one is shown: " : "These fonts are not on this device, so their text was turned into outlines: ") + Array.from(new Set(lost)).join(", "));
        }
        return { doc: doc, notes: Array.from(run.notes), pages: pdf.numPages, fonts: fonts };
    } finally { task.destroy(); }
}

// set the parent links the model keeps
function link(node, parent) {
    Object.defineProperty(node, "_p", { value: parent, enumerable: false, configurable: true, writable: true });
    touch(node);
    if (node.children) { node.children.forEach(function (c) { link(c, node); }); }
}

// wait for the pictures and fonts a page uses
async function prepare(run, page, ops, o) {
    const pics = new Set(), fonts = new Set(), OPS = o.pdfjs.OPS;
    const look = function (l) {
        l.fnArray.forEach(function (fn, i) {
            const a = l.argsArray[i];
            if (fn === OPS.paintImageXObject) { pics.add(a[0]); }
            else if (fn === OPS.setFont) { fonts.add(a[0]); }
            else if (fn === OPS.setGState) { a[0].forEach(function (e) { if (e[0] === "Font") { fonts.add(e[1][0]); } }); }
        });
    };
    const seen = new Set();
    eachList(ops, page.commonObjs, look, seen);
    run.pics = new Map();
    const done = new Set();
    // drawn characters may use fonts and pictures of their own
    for (let round = 0; round < 3; round++) {
        for (const id of Array.from(fonts)) {
            if (done.has(id)) { continue; }
            done.add(id);
            const f = await getObj(page.commonObjs, id);
            if (!f) { continue; }
            if (f.isType3Font && f.charProcOperatorList) { Object.keys(f.charProcOperatorList).forEach(function (k) { eachList(f.charProcOperatorList[k], page.commonObjs, look, seen); }); continue; }
            if (run.o.fonts.has(f.name)) { continue; }
            const want = fontFromName(f.name);
            let family = null;
            if (o.text !== "outline" && o.fontReady) { family = await o.fontReady(want.names); }
            run.o.fonts.set(f.name, {
                family: family || want.family, wish: want.family, weight: f.black ? 900 : f.bold && want.weight < 600 ? 700 : want.weight, italic: want.italic || !!f.italic, found: !!family,
                use: o.text === "edit" || (o.text === "auto" && !!family)
            });
        }
    }
    for (const id of pics) { run.pics.set(id, await getObj(/^g_/.test(id) ? page.commonObjs : page.objs, id)); }
}
