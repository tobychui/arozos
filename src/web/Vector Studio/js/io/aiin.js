/*
    Vector Studio - reading the PostScript-like code of AI files

    Files of version 8 and older are nothing but this code; newer ones carry
    it as private data beside the PDF pages, and EPS files as comments. Every
    line ends with an operator that takes what stands before it:

        x y m, L, C, V, Y        outline
        f s b n  F S B N         paint it (lower case closes it first)
        k Xa g x Xx, K XA G X    fill and stroke colour
        u U, *u *U, q Q W        groups, compound paths, clip groups
        Lb Ln LB                 layers
        Bb Bg BB                 gradients, defined in the setup part

    The page is y up here; everything is flipped while it is read.
*/

import { mul, pt, markSmooth, subsBox, growBox, boxOk } from "../core/geom.js";
import { hex, cmykToRgb, solid, cleanStops } from "../core/color.js";
import { newDoc, make, insert, touch, bounds, defaultSwatches, LAYER_COLORS, NAMES } from "../core/model.js";
import { STYLE } from "../core/text.js";
import { fontFromName } from "./fontname.js";

const MAX_OBJECTS = 400000;
// numbers of blend modes in the order the format counts them
const MODES = ["normal", "multiply", "screen", "overlay", "soft-light", "hard-light", "color-dodge", "color-burn", "darken", "lighten", "difference", "exclusion",
    "hue", "saturation", "color", "luminosity"];

function latin(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 32768) { s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); }
    return s;
}

// a string of the file: UTF-8 in newer files, one byte per letter in old ones
function decode(s) {
    if (!/[\x80-\xff]/.test(s)) { return s; }
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) { b[i] = s.charCodeAt(i); }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(b); } catch (e) { return new TextDecoder("windows-1252").decode(b); }
}

/* ---------- words of a line ---------- */

const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "", f: "" };

export function tokens(line, out) {
    const list = out || [];
    let i = 0;
    const n = line.length;
    while (i < n) {
        const c = line[i];
        if (c === " " || c === "\t") { i++; continue; }
        if (c === "%") { break; }
        if (c === "(") {
            let depth = 1, s = "";
            i++;
            while (i < n && depth) {
                const d = line[i];
                if (d === "\\") {
                    const e = line[i + 1], oct = /^[0-7]{1,3}/.exec(line.slice(i + 1, i + 4));
                    if (oct) { s += String.fromCharCode(parseInt(oct[0], 8) & 255); i += 1 + oct[0].length; continue; }
                    s += ESCAPES[e] === undefined ? e || "" : ESCAPES[e];
                    i += 2;
                    continue;
                }
                if (d === "(") { depth++; } else if (d === ")") { depth--; if (!depth) { i++; break; } }
                s += d;
                i++;
            }
            list.push({ s: s });
            continue;
        }
        if (c === "[" || c === "]") { list.push(c); i++; continue; }
        if (c === "<") { const e = line.indexOf(">", i); i = e < 0 ? n : e + 1; continue; }
        let j = i + 1;
        while (j < n && !/[\s()[\]<>%]/.test(line[j])) { j++; }
        const w = line.slice(i, j);
        list.push(/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(w) ? parseFloat(w) : w[0] === "/" ? { name: w.slice(1) } : { op: w });
        i = j;
    }
    return list;
}

function rgb(r, g, b) { return hex(Math.max(0, Math.min(1, r)) * 255, Math.max(0, Math.min(1, g)) * 255, Math.max(0, Math.min(1, b)) * 255); }
function cmyk(c, m, y, k, tint) {
    const t = tint === undefined ? 1 : 1 - tint, q = [c, m, y, k].map(function (v) { return Math.max(0, Math.min(1, v * t)) * 100; }), p = cmykToRgb(q[0], q[1], q[2], q[3]);
    return hex(p[0], p[1], p[2]);
}

/* ---------- gradients of the setup part ---------- */

function readGradients(lines) {
    const map = new Map();
    let cur = null;
    lines.forEach(function (line) {
        if (line.indexOf("%AI5_BeginGradient") === 0) { cur = null; return; }
        if (/ Bd\s*$/.test(line)) { const t = tokens(line); if (t[0] && t[0].s !== undefined) { cur = { t: t[1] === 1 ? "rad" : "lin", stops: [], mids: [] }; map.set(t[0].s, cur); } return; }
        if (!cur) { return; }
        if (line.indexOf("%AI5_EndGradient") === 0) { cur = null; return; }
        const q = /^(.*?)\s*%_B[sS]\s*$/.exec(line) || /^([^%].*?)\s+B[sS]\s*$/.exec(line);
        if (!q) { return; }
        const v = tokens(q[1]), n = v.filter(function (x) { return typeof x === "number"; });
        if (n.length < 4) { return; }
        const at = n[n.length - 1], mid = n[n.length - 2], style = n[n.length - 3];
        let c = "#000000";
        if (style === 0) { c = rgb(n[0], n[0], n[0]); }
        else if (style === 1) { c = cmyk(n[0], n[1], n[2], n[3]); }
        else if (style === 2 || style === 4 || (style === 6 && n.length >= 10)) { c = rgb(n[4], n[5], n[6]); }
        else if (style === 3) { c = cmyk(n[0], n[1], n[2], n[3], n[4]); }
        else if (style === 6 && n.length >= 6) { c = n.length >= 9 ? rgb(n[4], n[5], n[6]) : rgb(n[0], n[1], n[2]); }
        else if (n.length >= 7) { c = cmyk(n[0], n[1], n[2], n[3]); }
        cur.stops.push({ o: at / 100, c: c, a: style === 6 && n.length >= 9 ? n[n.length - 4] : 1, mid: mid });
    });
    map.forEach(function (g) { g.stops = cleanStops(g.stops); });
    return map;
}

/* ---------- the drawing ---------- */

class Code {
    constructor(doc, grads) {
        this.doc = doc;
        this.grads = grads;
        this.notes = new Set();
        this.count = 0;
        this.at = null;             // the open group or layer
        this.frames = [];
        this.subs = [];
        this.cur = null;
        this.g = { fill: solid("#000000"), stroke: solid("#000000"), sw: 1, cap: 0, join: 0, miter: 4, dash: null, dashOff: 0, rule: 0, op: 1, mode: 0, locked: 0 };
        this.compound = null;
        this.clip = false;
        this.text = null;
    }

    layer(name) {
        const l = make(this.doc, "layer", { name: name || NAMES.layer + " " + (this.doc.root.children.length + 1), color: LAYER_COLORS[this.doc.root.children.length % LAYER_COLORS.length], children: [] });
        insert(this.doc.root, l);
        return l;
    }
    here() { if (!this.at) { this.at = this.layer(""); } return this.at; }
    push(node) {
        if (++this.count > MAX_OBJECTS) { throw new Error("The file holds too many objects"); }
        if (this.g.locked) { node.locked = 1; }
        const h = this.here();
        h.children.push(node);
        Object.defineProperty(node, "_p", { value: h, enumerable: false, configurable: true, writable: true });
        return node;
    }
    open(kind) {
        const g = this.push(make(this.doc, "group", { children: [] }));
        this.frames.push({ at: this.at, kind: kind, node: g });
        this.at = g;
        return g;
    }
    shut(kind) {
        let i = this.frames.length - 1;
        while (i >= 0 && this.frames[i].kind !== kind) { i--; }
        if (i < 0) { return; }
        const f = this.frames[i];
        this.frames.length = i;
        this.at = f.at;
        const g = f.node, up = this.at.children;
        touch(g);
        if (g.children.length === 0) { up.splice(up.indexOf(g), 1); }
        // the shape that cuts comes first in the file and last in our groups
        if (g.clip) { const c = g.children.findIndex(function (k) { return k._cut; }); if (c >= 0) { g.children.push(g.children.splice(c, 1)[0]); } else { delete g.clip; } }
        touch(g);
    }

    move(x, y) { this.cur = { closed: false, pts: [pt(x, -y)] }; this.subs.push(this.cur); }
    line(x, y) { if (!this.cur) { this.move(x, y); return; } this.cur.pts.push(pt(x, -y)); }
    curve(a, b, c, d, x, y) {
        if (!this.cur) { this.move(a, b); }
        const l = this.cur.pts[this.cur.pts.length - 1], q = pt(x, -y);
        l.ox = a; l.oy = -b;
        q.ix = c; q.iy = -d;
        this.cur.pts.push(q);
    }

    paint(fill, stroke, close) {
        let subs = this.subs;
        this.subs = [];
        this.cur = null;
        if (!subs.length) { return; }
        subs.forEach(function (s) {
            const a = s.pts[0], b = s.pts[s.pts.length - 1];
            if (s.pts.length > 1 && Math.hypot(a.x - b.x, a.y - b.y) < 1e-3 && (close || fill)) { a.ix = b.ix; a.iy = b.iy; s.pts.pop(); s.closed = true; }
            if (close) { s.closed = true; }
            markSmooth(s);
        });
        // lone anchors draw nothing
        subs = subs.filter(function (s) { return s.pts.length > 1; });
        const g = this.g;
        if (this.compound) {
            const c = this.compound;
            c.subs = c.subs.concat(subs);
            if (!c.look) { c.look = this.look(fill, stroke, subs); }
            if (this.clip) { c.cut = true; this.clip = false; }
            return;
        }
        if (!subs.length) { return; }
        const p = make(this.doc, "path", Object.assign({ subs: subs, fill: null, stroke: null }, this.look(fill, stroke, subs)));
        if (this.clip) {
            this.clip = false;
            const f = this.frames[this.frames.length - 1];
            if (f && f.kind === "q" && !f.node.clip) { f.node.clip = 1; Object.defineProperty(p, "_cut", { value: true }); }
        } else if (!fill && !stroke) { return; }
        if (!fill && !stroke && g.rule) { p.rule = "evenodd"; }
        this.push(p);
    }

    look(fill, stroke, subs) {
        const g = this.g, o = {};
        if (g.rule && subs.length) { o.rule = "evenodd"; }
        if (fill) { o.fill = this.shade(g.fill, subs); }
        if (stroke) {
            o.stroke = this.shade(g.stroke, subs);
            o.sw = g.sw;
            if (g.cap) { o.cap = g.cap === 1 ? "round" : "square"; }
            if (g.join) { o.join = g.join === 1 ? "round" : "bevel"; } else if (g.miter !== 4) { o.miter = g.miter; }
            if (g.dash && g.dash.some(function (v) { return v > 0; })) { o.dash = g.dash.slice(); if (g.dashOff) { o.dashOff = g.dashOff; } }
        }
        if (g.op < 1) { o.opacity = Math.max(0, g.op); }
        if (MODES[g.mode] && g.mode) { o.blend = MODES[g.mode]; }
        return o;
    }

    // gradients are placed by the operators that follow their use
    shade(p, subs) {
        if (!p || !p.grad) { return p; }
        const g = this.grads.get(p.grad);
        if (!g) { return solid("#808080"); }
        const a = p.angle * Math.PI / 180, dx = Math.cos(a) * p.len, dy = Math.sin(a) * p.len;
        let m;
        if (g.t === "lin") { m = [dx, dy, -dy, dx, p.x, p.y]; } else { m = [p.len, 0, 0, p.len, p.x, p.y]; }
        if (p.m) { m = mul(p.m, m); }
        m = mul([1, 0, 0, -1, 0, 0], m);
        if (!(Math.abs(p.len) > 1e-6)) { const b = subsBox(subs); if (!boxOk(b)) { return solid(g.stops[0].c); } m = g.t === "lin" ? [b.x1 - b.x0 || 1, 0, 0, b.x1 - b.x0 || 1, b.x0, b.y0] : [(b.x1 - b.x0) / 2 || 1, 0, 0, (b.x1 - b.x0) / 2 || 1, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2]; }
        return { t: g.t, stops: g.stops.map(function (s) { return Object.assign({}, s); }), m: m };
    }

    /* ----- one operator with what stood before it ----- */

    op(o, a) {
        const g = this.g, n = function (i) { const v = a[i]; return typeof v === "number" ? v : 0; };
        const str = function () { const s = a.filter(function (x) { return x && x.s !== undefined; })[0]; return s ? s.s : ""; };
        const nums = a.filter(function (x) { return typeof x === "number"; });
        switch (o) {
            case "m": this.move(n(0), n(1)); break;
            case "l": case "L": this.line(n(0), n(1)); break;
            case "c": case "C": this.curve(n(0), n(1), n(2), n(3), n(4), n(5)); break;
            case "v": case "V": {
                const l = this.cur && this.cur.pts[this.cur.pts.length - 1];
                this.curve(l ? l.x : n(0), l ? -l.y : n(1), n(0), n(1), n(2), n(3));
                break;
            }
            case "y": case "Y": this.curve(n(0), n(1), n(2), n(3), n(2), n(3)); break;
            case "N": this.paint(false, false, false); break;
            case "n": this.paint(false, false, true); break;
            case "F": this.paint(true, false, false); break;
            case "f": this.paint(true, false, true); break;
            case "S": this.paint(false, true, false); break;
            case "s": this.paint(false, true, true); break;
            case "B": this.paint(true, true, false); break;
            case "b": this.paint(true, true, true); break;
            case "h": case "H": break;
            case "W": this.clip = true; break;

            case "g": g.fill = solid(rgb(n(0), n(0), n(0))); break;
            case "G": g.stroke = solid(rgb(n(0), n(0), n(0))); break;
            case "k": g.fill = solid(cmyk(n(0), n(1), n(2), n(3))); break;
            case "K": g.stroke = solid(cmyk(n(0), n(1), n(2), n(3))); break;
            // with seven numbers the first four are the same colour in CMYK
            case "Xa": g.fill = solid(nums.length >= 7 ? rgb(nums[4], nums[5], nums[6]) : rgb(n(0), n(1), n(2))); break;
            case "XA": g.stroke = solid(nums.length >= 7 ? rgb(nums[4], nums[5], nums[6]) : rgb(n(0), n(1), n(2))); break;
            case "x": g.fill = solid(cmyk(n(0), n(1), n(2), n(3), nums[4])); break;
            case "X": g.stroke = solid(cmyk(n(0), n(1), n(2), n(3), nums[4])); break;
            case "Xx": case "XX": case "Xk": case "XK": {
                const k = nums.length - 1, isRgb = nums[k] === 1, base = nums.length >= 9 ? 4 : 0, tint = nums[k - 1];
                const w = function (v) { return v + (1 - v) * (tint || 0); };
                const c = isRgb || nums.length === 5 ? rgb(w(nums[base]), w(nums[base + 1]), w(nums[base + 2])) : cmyk(nums[0], nums[1], nums[2], nums[3], tint);
                g[o === "Xx" || o === "Xk" ? "fill" : "stroke"] = solid(c);
                break;
            }
            case "p": g.fill = solid("#808080"); this.notes.add("Patterns are shown as plain grey."); break;
            case "P": g.stroke = solid("#808080"); this.notes.add("Patterns are shown as plain grey."); break;
            case "Bg": {
                const q = nums.slice(-11);
                if (q.length >= 5) {
                    const w = { grad: str(), x: q.length > 5 ? q[q.length - 10] : q[1], y: q.length > 5 ? q[q.length - 9] : q[2], angle: q.length > 5 ? q[q.length - 8] : q[3], len: q.length > 5 ? q[q.length - 7] : q[4] };
                    if (q.length >= 10) { w.m = q.slice(-6); }
                    g[this.strokeGrad ? "stroke" : "fill"] = w;
                }
                break;
            }
            case "Bb": case "BB": case "Bh": case "Bc": case "Bm": case "Xm": break;

            case "w": g.sw = Math.max(0.05, n(0)); break;
            case "J": g.cap = n(0); break;
            case "j": g.join = n(0); break;
            case "M": g.miter = Math.max(1, n(0)); break;
            case "d": {
                const e = a.indexOf("]"), s = a.indexOf("[");
                g.dash = s >= 0 && e > s ? a.slice(s + 1, e).filter(function (v) { return typeof v === "number"; }) : null;
                g.dashOff = typeof a[a.length - 1] === "number" && e >= 0 ? a[a.length - 1] : 0;
                break;
            }
            case "XR": g.rule = n(0); break;
            case "A": g.locked = n(0); break;
            case "Xy": g.mode = n(0); g.op = nums.length > 1 ? nums[1] : 1; break;

            case "u": this.open("u"); break;
            case "U": this.shut("u"); break;
            case "q": this.open("q"); break;
            case "Q": this.shut("q"); break;
            case "*u": if (this.compound) { this.compound.depth++; } else { this.compound = { subs: [], look: null, depth: 1 }; } break;
            case "*U": {
                const c = this.compound;
                if (!c || --c.depth > 0) { break; }
                this.compound = null;
                if (!c.subs.length) { break; }
                const p = make(this.doc, "path", Object.assign({ subs: c.subs, fill: null, stroke: null }, c.look));
                if (c.cut) {
                    const f = this.frames[this.frames.length - 1];
                    if (f && f.kind === "q" && !f.node.clip) { f.node.clip = 1; Object.defineProperty(p, "_cut", { value: true }); }
                }
                this.push(p);
                break;
            }

            case "Lb": {
                const l = make(this.doc, "layer", { name: "Layer", color: nums.length >= 10 ? hex(nums[nums.length >= 14 ? 8 : 7], nums[nums.length >= 14 ? 9 : 8], nums[nums.length >= 14 ? 10 : 9]) : LAYER_COLORS[0], children: [] });
                if (!n(0)) { l.hidden = 1; }
                if (nums.length > 2 && !n(2)) { l.locked = 1; }
                const up = this.at && this.at.type === "layer" ? this.at : this.doc.root;
                insert(up, l);
                this.frames.push({ at: this.at, kind: "L", node: l });
                this.at = l;
                this.g.locked = 0;
                break;
            }
            case "Ln": if (this.at && this.at.type === "layer") { this.at.name = decode(str()).slice(0, 200) || "Layer"; } break;
            case "LB": {
                let i = this.frames.length - 1;
                while (i >= 0 && this.frames[i].kind !== "L") { i--; }
                if (i >= 0) { this.at = this.frames[i].at; touch(this.frames[i].node); this.frames.length = i; }
                break;
            }

            /* type of old files */
            case "To": this.text = { kind: n(0), runs: [], m: [1, 0, 0, 1, 0, 0], size: 12, lead: 0, font: "Helvetica", align: 0, fill: null, stroke: null }; break;
            case "Tp": if (this.text) { this.text.m = nums.slice(0, 6); } break;
            case "Tf": if (this.text) { const f = a.filter(function (x) { return x && x.name; })[0]; this.text.font = f ? f.name.replace(/^_/, "") : "Helvetica"; this.text.size = n(1) || nums[0] || 12; } break;
            case "Ta": if (this.text) { this.text.align = n(0); } break;
            case "Tl": if (this.text) { this.text.lead = n(0); } break;
            case "Tx": case "Tj": if (this.text) { this.text.runs.push({ t: decode(str()).replace(/\r\n?/g, "\n"), font: this.text.font, size: this.text.size, fill: this.g.fill }); } break;
            case "TX": break;
            case "TO": this.type(); break;
            case "XI": this.notes.add("Pictures in this old format were left out."); break;
            default: break;
        }
    }

    type() {
        const t = this.text;
        this.text = null;
        if (!t || !t.runs.some(function (r) { return r.t.trim(); }) || t.m.length < 6) { return; }
        const s = function (r) { const f = fontFromName(r.font), o = { font: f.family, size: r.size, weight: f.weight }; if (f.italic) { o.italic = 1; } return o; };
        const first = s(t.runs[0]), base = Object.assign({}, STYLE, first), m = t.m;
        if (t.lead) { base.lead = t.lead; }
        const fill = t.runs[0].fill && !t.runs[0].fill.grad ? t.runs[0].fill : solid("#000000");
        this.push(make(this.doc, "text", {
            kind: "point", m: [m[0], -m[1], -m[2], m[3], m[4], -m[5]], align: ["left", "center", "right"][t.align] || "left", style: base, fill: fill, stroke: null,
            runs: t.runs.map(function (r) {
                const q = {}, o = s(r);
                Object.keys(o).forEach(function (k) { if (o[k] !== first[k]) { q[k] = o[k]; } });
                if (r.fill && !r.fill.grad && JSON.stringify(r.fill) !== JSON.stringify(fill)) { q.fill = r.fill; }
                return Object.keys(q).length ? { t: r.t, s: q } : { t: r.t };
            })
        }));
    }
}

/* ---------- finding the code in a file ---------- */

async function inflate(bytes) {
    const ds = new DecompressionStream("deflate"), w = ds.writable.getWriter(), r = ds.readable.getReader(), parts = [];
    // what follows the compressed part is reported as an error after the data came through
    w.write(bytes).catch(function () { });
    w.close().catch(function () { });
    let size = 0;
    try {
        for (;;) {
            const q = await r.read();
            if (q.done) { break; }
            size += q.value.length;
            if (size > 600e6) { throw new Error("The file is too large"); }
            parts.push(q.value);
        }
    } catch (e) { if (!parts.length || /too large/.test(e.message)) { throw e; } }
    const out = new Uint8Array(size);
    let at = 0;
    parts.forEach(function (p) { out.set(p, at); at += p.length; });
    return out;
}

function ascii85(text) {
    const out = [];
    let v = 0, n = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 126) { break; }
        if (c === 122 && n === 0) { out.push(0, 0, 0, 0); continue; }
        if (c < 33 || c > 117) { continue; }
        v = v * 85 + c - 33;
        if (++n === 5) { out.push((v / 16777216) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255); v = 0; n = 0; }
    }
    if (n > 1) {
        for (let k = n; k < 5; k++) { v = v * 85 + 84; }
        const b = [(v / 16777216) & 255, (v >> 16) & 255, (v >> 8) & 255];
        for (let k = 0; k < n - 1; k++) { out.push(b[k]); }
    }
    return new Uint8Array(out);
}

// private data -> its code as text
async function unpack(bytes) {
    const head = latin(bytes.subarray(0, 64));
    if (head.indexOf("%AI24_ZStandard_Data") >= 0) { throw new Error("This AI file was saved without PDF content, in a compression this app cannot read. Save it again with the PDF compatible option."); }
    const text = latin(bytes), k = text.indexOf("%AI12_CompressedData");
    if (k >= 0) { return latin(await inflate(bytes.subarray(k + 20))); }
    return text;
}

// true for files made of code rather than PDF pages
export function isCode(bytes) {
    if (bytes[0] === 0xC5 && bytes[1] === 0xD0) { return true; }
    return /^\s*%!PS/.test(latin(bytes.subarray(0, 64)).replace(/^\u00ef\u00bb\u00bf/, ""));
}

/*
    readCode(bytes, o) reads an old AI file or an EPS file with AI code;
    readPrivate(bytes, PDFLib, o) the private data of a newer AI file.
    Both -> { doc, notes }
*/
export async function readCode(bytes, o) {
    if (bytes[0] === 0xC5 && bytes[1] === 0xD0) {
        // a DOS EPS file: a table with the place of the PostScript part
        const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), at = v.getUint32(4, true), len = v.getUint32(8, true);
        bytes = bytes.subarray(at, Math.min(bytes.length, at + len));
    }
    let text = latin(bytes);
    const k = text.indexOf("%AI9_DataStream");
    if (k >= 0) {
        const body = text.slice(k + 15).split(/\r\n|\r|\n/).filter(function (l) { return l[0] === "%"; }).map(function (l) { return l.slice(1); }).join("");
        let data = ascii85(body);
        try { if (data[0] === 0x48 || data[0] === 0x78 || data[0] === 0x68) { data = await inflate(data); } text = await unpack(data); } catch (e) { if (!/ [mL]\s*[\r\n]/.test(text)) { throw e; } }
    }
    return build(text, o);
}

export async function readPrivate(bytes, P, o) {
    const pdf = await P.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }), N = P.PDFName, parts = [];
    const info = pdf.getPage(0).node.lookup(N.of("PieceInfo")), keys = info ? info.keys() : [];
    for (const key of keys) {
        const app = info.lookup(key), priv = app && app.lookup && app.lookup(N.of("Private"));
        if (!priv || !priv.lookup) { continue; }
        for (let i = 1; i < 100000; i++) {
            const s = priv.lookup(N.of("AIPrivateData" + i));
            if (!s || !s.dict) { break; }
            parts.push(P.decodePDFRawStream(s).decode());
        }
        if (parts.length) { break; }
    }
    if (!parts.length) { return null; }
    const all = new Uint8Array(parts.reduce(function (n, p) { return n + p.length; }, 0));
    let at = 0;
    parts.forEach(function (p) { all.set(p, at); at += p.length; });
    return build(await unpack(all), o);
}

function build(text, o) {
    const lines = text.split(/\r\n|\r|\n/), doc = newDoc({ name: (o && o.name) || "Untitled-1" });
    doc.root.children = [];
    defaultSwatches(doc);
    let from = lines.findIndex(function (l) { return l.indexOf("%AI5_BeginLayer") === 0; });
    if (from < 0) { from = lines.findIndex(function (l) { return l.indexOf("%%EndSetup") === 0; }); }
    if (from < 0) { from = lines.findIndex(function (l) { return l.indexOf("%%EndProlog") === 0; }); }
    if (from < 0) { throw new Error("This file holds PostScript code this app cannot read. Save it as SVG, PDF or a newer AI file."); }
    const head = lines.slice(0, from), code = new Code(doc, readGradients(head));
    let args = [], skip = null;
    for (let i = from; i < lines.length; i++) {
        const l = lines[i];
        if (skip) { if (l.indexOf(skip) === 0) { skip = null; } continue; }
        if (l[0] === "%") {
            if (/^%%(Trailer|PageTrailer|EOF)/.test(l)) { break; }
            // data of other kinds, never lines to draw
            const b = /^%AI\d+_Begin(TextDocument|Raster|PrivateData|SVGFilter|ThumbnailData)/.exec(l);
            if (b) { skip = l.replace("Begin", "End").slice(0, l.indexOf(b[1]) + b[1].length - 2); code.notes.add(b[1] === "TextDocument" ? "Type in this file could not be read." : "Pictures in this old format were left out."); }
            continue;
        }
        const t = tokens(l);
        for (const w of t) {
            if (w && w.op !== undefined) { code.op(w.op, args); args = []; } else { args.push(w); }
        }
        if (args.length > 5000) { args = []; }
    }
    const cut = function (n) { (n.children || []).forEach(cut); touch(n); };
    cut(doc.root);
    if (!code.count) { throw new Error("No drawing this app can read was found in the file. Save it as SVG, PDF or a PDF compatible AI file."); }
    boards(doc, lines, from);
    if (!doc.root.children.length) { code.layer(""); }
    return { doc: doc, notes: Array.from(code.notes) };
}

// artboards: a list in newer files, a size around a middle point in old ones
function boards(doc, lines, from) {
    const list = [], num2 = function (l) { const q = /^%_([-\d.eE]+) ([-\d.eE]+) \/RealPoint/.exec(l || ""); return q ? [parseFloat(q[1]), parseFloat(q[2])] : null; };
    let one = null, two = null, name = null, size = null, box = null, tpl = null;
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l[0] !== "%") { continue; }
        if (l.indexOf("(PositionPoint1)") > 0) { one = num2(lines[i - 1]); }
        else if (l.indexOf("(PositionPoint2)") > 0) { two = num2(lines[i - 1]); }
        else if (l.indexOf("/UnicodeString (Name)") > 0) { const q = tokens(l.slice(2)); name = q[0] && q[0].s; }
        else if (i < from && l.indexOf("%AI5_ArtSize:") === 0) { size = l.slice(13).trim().split(/\s+/).map(Number); }
        else if (i < from && l.indexOf("%AI3_TemplateBox:") === 0) { tpl = l.slice(17).trim().split(/\s+/).map(Number); }
        else if (i < from && l.indexOf("%%HiResBoundingBox:") === 0) { box = l.slice(19).trim().split(/\s+/).map(Number); }
        else if (i < from && !box && l.indexOf("%%BoundingBox:") === 0) { const q = l.slice(14).trim().split(/\s+/).map(Number); if (q.length === 4 && q.every(isFinite)) { box = q; } }
        if (one && two) { list.push({ x: Math.min(one[0], two[0]), y: -Math.max(one[1], two[1]), w: Math.abs(one[0] - two[0]), h: Math.abs(one[1] - two[1]), name: name ? decode(name) : null }); one = two = name = null; }
    }
    const ok = list.filter(function (a) { return a.w > 0.5 && a.h > 0.5; });
    if (!ok.length && size && tpl && size.length === 2 && size[0] < 14000 && size.concat(tpl).every(isFinite)) { ok.push({ x: tpl[0] - size[0] / 2, y: -tpl[1] - size[1] / 2, w: size[0], h: size[1] }); }
    if (!ok.length && box && box.length === 4 && box.every(isFinite) && box[2] > box[0] && box[3] > box[1]) { ok.push({ x: Math.floor(box[0]), y: Math.floor(-box[3]), w: Math.ceil(box[2] - box[0]) + 1, h: Math.ceil(box[3] - box[1]) + 1 }); }
    if (!ok.length) { const b = growBox(bounds(doc.root, true), 1); ok.push({ x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }); }
    doc.artboards = ok.map(function (a, i) { return { id: doc.nextId++, name: a.name || NAMES.board + " " + (i + 1), x: a.x, y: a.y, w: a.w, h: a.h }; });
}
