/*
    Vector Studio - reading SVG

    readSvg(text) builds a document from any SVG file. Nothing of the file is
    ever put into the page as markup: known elements become objects, scripts,
    event handlers and links to other places are left behind, and the few
    things the app cannot edit (masks, patterns, foreign filters) are kept as
    "raw" objects whose markup is rebuilt from a list of allowed elements.
*/

import {
    IDENT, mul, apply, translate, rotateAt, parseD, mapSubs, polySub, subsBox, boxOk, meanScale, det,
    segsOf, segTangent, cloneSubs, subLength
} from "../core/geom.js";
import { parseColor, solid, clamp, cleanStops } from "../core/color.js";
import { ellipse, rect, roundRect } from "../core/shapes.js";
import { cleanEffect } from "../core/fx.js";
import { newDoc, make, insert, bounds, boundsOf, transform, UNITS, BLENDS, LAYER_COLORS, defaultSwatches, addLayer } from "../core/model.js";
import { STYLE, widthOf, clearMeasure } from "../core/text.js";
import { h, toXml } from "../core/render.js";
import { parseXml, elements, textContent, fingerprint } from "./xml.js";
import { cleanNode, cleanMeta, safeImage, numOr } from "./clean.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const INHERITED = ["fill", "fill-opacity", "fill-rule", "stroke", "stroke-opacity", "stroke-width", "stroke-linecap", "stroke-linejoin",
    "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "font-family", "font-size", "font-weight", "font-style", "letter-spacing",
    "text-anchor", "visibility", "color", "clip-rule", "marker-start", "marker-mid", "marker-end"];
const OWN = ["opacity", "display", "mix-blend-mode", "clip-path", "mask", "filter", "stop-color", "stop-opacity", "text-decoration",
    "baseline-shift", "white-space", "transform", "text-decoration-line", "marker", "font", "overflow", "isolation"];
const START = {
    fill: "#000", "fill-opacity": "1", "fill-rule": "nonzero", stroke: "none", "stroke-opacity": "1", "stroke-width": "1",
    "stroke-linecap": "butt", "stroke-linejoin": "miter", "stroke-miterlimit": "4", "stroke-dasharray": "none", "stroke-dashoffset": "0",
    "font-family": "", "font-size": "16", "font-weight": "400", "font-style": "normal", "letter-spacing": "normal", "text-anchor": "start",
    visibility: "visible", color: "#000", "clip-rule": "nonzero", "marker-start": "none", "marker-mid": "none", "marker-end": "none"
};
const MAX_USE = 50000;

/* ---------- small readers ---------- */

const LEN = { px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, "in": 96, q: 96 / 101.6 };

// a length in user units; ref answers percentages, em the font size
function len(v, d, ref, em) {
    if (v === undefined || v === null || v === "") { return d; }
    const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([a-z%]*)/i.exec(v);
    if (!m) { return d; }
    const n = parseFloat(m[1]), u = m[2].toLowerCase();
    if (!u) { return n; }
    if (u === "%") { return n / 100 * (ref || 0); }
    if (u === "em" || u === "rem") { return n * (em || 16); }
    if (u === "ex" || u === "ch") { return n * (em || 16) / 2; }
    return LEN[u] ? n * LEN[u] : n;
}

function numbers(v) { return (String(v || "").match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || []).map(parseFloat); }

export function parseTransform(v) {
    let m = IDENT;
    const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
    let q;
    while ((q = re.exec(String(v || "")))) {
        const a = numbers(q[2]), deg = /rad/.test(q[2]) ? 180 / Math.PI : 1;
        let t = null;
        switch (q[1]) {
            case "matrix": if (a.length >= 6) { t = a.slice(0, 6); } break;
            case "translate": t = translate(a[0] || 0, a[1] || 0); break;
            case "translateX": t = translate(a[0] || 0, 0); break;
            case "translateY": t = translate(0, a[0] || 0); break;
            case "scale": t = [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0]; break;
            case "rotate": t = rotateAt((a[0] || 0) * deg, a[1] || 0, a[2] || 0); break;
            case "skewX": t = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
            case "skewY": t = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
        }
        if (t && t.every(isFinite)) { m = mul(m, t); }
    }
    return m;
}

// where preserveAspectRatio puts a w x h content in a box
function fitBox(par, x, y, w, hh, vw, vh) {
    if (!(vw > 0) || !(vh > 0)) { return translate(x, y); }
    let sx = w / vw, sy = hh / vh;
    const p = String(par || "xMidYMid meet").trim();
    if (/^none/.test(p)) { return [sx, 0, 0, sy, x, y]; }
    const s = /slice/.test(p) ? Math.max(sx, sy) : Math.min(sx, sy);
    const ax = /xMin/.test(p) ? 0 : /xMax/.test(p) ? 1 : 0.5, ay = /YMin/.test(p) ? 0 : /YMax/.test(p) ? 1 : 0.5;
    sx = sy = s;
    return [s, 0, 0, s, x + (w - vw * s) * ax, y + (hh - vh * s) * ay];
}

// pixel size of a PNG, JPEG, GIF or WebP data URL
export function imageSize(href) {
    const c = href.indexOf(",");
    if (!/;base64/i.test(href.slice(0, c))) { return null; }
    let b;
    try { b = atob(href.slice(c + 1, c + 1 + 90000 - (90000 % 4)).replace(/\s/g, "").replace(/=+$/, "").replace(/^((?:.{4})*).{1}$/, "$1")); } catch (e) { return null; }
    const u16 = function (i) { return b.charCodeAt(i) << 8 | b.charCodeAt(i + 1); }, l16 = function (i) { return b.charCodeAt(i + 1) << 8 | b.charCodeAt(i); };
    if (b.slice(1, 4) === "PNG") { return { w: u16(18) + u16(16) * 65536, h: u16(22) + u16(20) * 65536 }; }
    if (b.slice(0, 3) === "GIF") { return { w: l16(6), h: l16(8) }; }
    if (b.charCodeAt(0) === 0xFF && b.charCodeAt(1) === 0xD8) {
        let i = 2;
        while (i + 9 < b.length) {
            if (b.charCodeAt(i) !== 0xFF) { i++; continue; }
            const m = b.charCodeAt(i + 1);
            if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) { return { w: u16(i + 7), h: u16(i + 5) }; }
            i += 2 + u16(i + 2);
        }
    }
    return null;
}

/* ---------- style sheets ---------- */

function parseCss(text, rules) {
    text = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--|-->/g, "");
    // at-rules with a block of their own are skipped, @media content is not
    text = text.replace(/@(import|charset|namespace)[^;]*;/gi, "").replace(/@(font-face|page|keyframes|-webkit-keyframes)[^{]*\{(?:[^{}]*|\{[^{}]*\})*\}/gi, "");
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(text))) {
        const decl = parseDecl(m[2]);
        m[1].split(",").forEach(function (sel) {
            sel = sel.trim();
            if (!sel || sel[0] === "@" || /[:[+~]/.test(sel)) { return; }
            const parts = sel.replace(/\s*>\s*/g, " > ").split(/\s+/).map(function (p) {
                if (p === ">") { return ">"; }
                const c = { tag: null, id: null, cls: [] };
                (p.match(/[.#]?[^.#]+/g) || []).forEach(function (t) {
                    if (t[0] === ".") { c.cls.push(t.slice(1)); } else if (t[0] === "#") { c.id = t.slice(1); } else if (t !== "*") { c.tag = t; }
                });
                return c;
            });
            const spec = parts.reduce(function (s, p) { return p === ">" ? s : s + (p.id ? 10000 : 0) + p.cls.length * 100 + (p.tag ? 1 : 0); }, 0);
            rules.push({ parts: parts, spec: spec, n: rules.length, decl: decl });
        });
    }
}

function parseDecl(text) {
    const out = [];
    String(text || "").split(/;(?![^(]*\))/).forEach(function (d) {
        const c = d.indexOf(":");
        if (c < 1) { return; }
        const k = d.slice(0, c).trim().toLowerCase(), raw = d.slice(c + 1).trim(), imp = /!\s*important\s*$/i.test(raw);
        out.push([k, imp ? raw.replace(/!\s*important\s*$/i, "").trim() : raw, imp]);
    });
    return out;
}

function matchOne(c, el) {
    if (c.tag && c.tag !== el.tag) { return false; }
    if (c.id && c.id !== el.attrs.id) { return false; }
    if (c.cls.length) {
        const l = " " + (el.attrs["class"] || "").replace(/\s+/g, " ") + " ";
        for (let i = 0; i < c.cls.length; i++) { if (l.indexOf(" " + c.cls[i] + " ") < 0) { return false; } }
    }
    return true;
}

function matches(parts, el) {
    let i = parts.length - 1;
    if (!matchOne(parts[i], el)) { return false; }
    let e = el.up;
    for (i--; i >= 0; i--) {
        if (parts[i] === ">") {
            i--;
            if (!e || !matchOne(parts[i], e)) { return false; }
            e = e.up;
            continue;
        }
        while (e && !matchOne(parts[i], e)) { e = e.up; }
        if (!e) { return false; }
        e = e.up;
    }
    return true;
}

/* ---------- allowed markup of raw objects ---------- */

const RAW_TAGS = new Set(("g path rect circle ellipse line polyline polygon text tspan textPath image use symbol defs linearGradient radialGradient stop " +
    "pattern mask clipPath marker svg filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap " +
    "feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight " +
    "feSpecularLighting feSpotLight feTile feTurbulence").split(" "));

function safeValue(k, v) {
    if (/^on/i.test(k) || !/^[A-Za-z][\w:-]*$/.test(k)) { return null; }
    if (k === "href" || k === "xlink:href") { return /^#/.test(v) ? v : safeImage(v); }
    if (/:/.test(k) && k !== "xml:space") { return null; }
    if (/javascript:|expression\s*\(|@import|<|\\/i.test(v)) { return null; }
    if (/url\s*\(/i.test(v) && !/^\s*url\(\s*['"]?#[^)]*\)\s*(none|#?\w+)?\s*$/i.test(v)) { return null; }
    return v;
}

// raw markup -> checked markup ("" when nothing is left)
export function cleanMarkup(text) {
    let root;
    try { root = parseXml("<g xmlns:xlink=\"http://www.w3.org/1999/xlink\">" + text + "</g>"); } catch (e) { return ""; }
    const go = function (el) {
        if (typeof el === "string") { return el; }
        if (!RAW_TAGS.has(el.tag)) { return null; }
        const a = {};
        Object.keys(el.attrs).forEach(function (k) {
            if (k === "style") {
                const d = parseDecl(el.attrs.style).filter(function (p) { return safeValue(p[0], p[1]) !== null; });
                if (d.length) { a.style = d.map(function (p) { return p[0] + ":" + p[1]; }).join(";"); }
                return;
            }
            const v = safeValue(k, el.attrs[k]);
            if (v !== null) { a[k === "href" ? "xlink:href" : k] = v; }
        });
        return h(el.tag, a, el.kids.map(go).filter(function (k) { return k !== null; }));
    };
    return root.kids.map(go).filter(function (k) { return k && typeof k !== "string"; }).map(function (v) { return toXml(v, ""); }).join("");
}

/* ---------- the reader ---------- */

class Reader {
    constructor(doc, root, opts) {
        this.doc = doc;
        this.root = root;
        this.opts = opts || {};
        this.native = false;
        this.ids = new Map();
        this.rules = [];
        this.notes = new Set();
        this.links = [];
        this.used = 0;
        this.rawCount = 0;
        const walk = (el, up) => {
            el.up = up;
            if (el.attrs.id && !this.ids.has(el.attrs.id)) { this.ids.set(el.attrs.id, el); }
            if (el.tag === "style") { parseCss(textContent(el), this.rules); }
            elements(el).forEach((k) => { walk(k, el); });
        };
        walk(root, null);
        this.rules.sort(function (a, b) { return a.spec - b.spec || a.n - b.n; });
    }

    note(text) { this.notes.add(text); }

    // the declared properties of one element
    declared(el) {
        if (el.decl) { return el.decl; }
        const out = Object.create(null), strong = Object.create(null);
        INHERITED.concat(OWN).forEach(function (k) { if (el.attrs[k] !== undefined) { out[k] = el.attrs[k]; } });
        const put = function (d) {
            d.forEach(function (p) {
                if (p[2]) { strong[p[0]] = p[1]; }
                if (p[0] === "marker") { ["marker-start", "marker-mid", "marker-end"].forEach(function (k) { out[k] = p[1]; }); }
                else if (p[0] === "font") {
                    const m = /(?:^|\s)([\d.]+[a-z%]*)(?:\/\S+)?\s+(.+)$/i.exec(p[1]);
                    if (m) { out["font-size"] = m[1]; out["font-family"] = m[2]; }
                    if (/bold/i.test(p[1])) { out["font-weight"] = "700"; }
                    if (/italic|oblique/i.test(p[1])) { out["font-style"] = "italic"; }
                } else { out[p[0]] = p[1]; }
            });
        };
        this.rules.forEach(function (r) { if (matches(r.parts, el)) { put(r.decl); } });
        put(parseDecl(el.attrs.style));
        Object.assign(out, strong);
        el.decl = out;
        return out;
    }

    // computed style: inherited values from the parent plus the element's own
    style(el, parent) {
        const d = this.declared(el), st = {};
        INHERITED.forEach(function (k) {
            const v = d[k];
            st[k] = v === undefined || v === "inherit" ? parent[k] : v;
        });
        if (d["font-size"] !== undefined) {
            const p = parseFloat(parent["font-size"]) || 16, words = { "xx-small": 9, "x-small": 10, small: 13, medium: 16, large: 18, "x-large": 24, "xx-large": 32, smaller: p / 1.2, larger: p * 1.2 };
            st["font-size"] = String(words[d["font-size"]] || len(d["font-size"], p, p, p));
        }
        OWN.forEach(function (k) { if (d[k] !== undefined) { st[k] = d[k]; } });
        return st;
    }

    urlId(v) {
        const m = /^\s*url\(\s*['"]?#([^'")]*)['"]?\s*\)/.exec(v || "");
        return m ? m[1] : null;
    }

    hrefOf(el) { return el.attrs.href !== undefined ? el.attrs.href : el.attrs["xlink:href"]; }

    /* ----- paints ----- */

    gradient(id) {
        // attributes and stops may come from other gradients
        const chain = [];
        let el = this.ids.get(id);
        while (el && chain.indexOf(el) < 0 && chain.length < 20) {
            chain.push(el);
            const ref = this.hrefOf(el);
            el = ref && ref[0] === "#" ? this.ids.get(ref.slice(1)) : null;
        }
        const top = chain[0];
        if (!top || (top.tag !== "linearGradient" && top.tag !== "radialGradient")) { return null; }
        const get = function (k) { for (let i = 0; i < chain.length; i++) { if (chain[i].attrs[k] !== undefined) { return chain[i].attrs[k]; } } return undefined; };
        const src = chain.filter(function (c) { return elements(c).some(function (k) { return k.tag === "stop"; }); })[0];
        let last = 0;
        const stops = !src ? [] : elements(src).filter(function (k) { return k.tag === "stop"; }).map((s) => {
            const st = this.declared(s), color = st["stop-color"] === "currentColor" ? "#000" : st["stop-color"];
            const c = parseColor(color === undefined ? "#000" : color) || { c: "#000000", a: 1 };
            const o = clamp(len(s.attrs.offset, 0, 1), last, 1);
            last = o;
            return { o: o, c: c.c, a: clamp(c.a * numOr(st["stop-opacity"], 1), 0, 1) };
        });
        return { tag: top.tag, get: get, stops: stops };
    }

    // box: the object's box in its own space; m: that space to the document
    paint(v, st, alpha, box, m) {
        v = (v || "none").trim();
        if (v === "currentColor") { v = st.color; }
        if (v === "none" || v === "context-fill" || v === "context-stroke") { return null; }
        const id = this.urlId(v);
        if (id === null) {
            const c = parseColor(v);
            if (!c) { return null; }
            const a = clamp(c.a * alpha, 0, 1);
            return a <= 0 ? null : solid(c.c, a);
        }
        const g = this.gradient(id);
        if (!g) {
            const rest = v.replace(/^\s*url\([^)]*\)\s*/, "");
            return rest ? this.paint(rest, st, alpha, box, m) : null;
        }
        if (!g.stops.length) { return null; }
        g.stops.forEach(function (s) { s.a *= alpha; });
        if (g.stops.length === 1) { return solid(g.stops[0].c, g.stops[0].a); }
        const user = g.get("gradientUnits") === "userSpaceOnUse", ref = user ? null : 1;
        const vw = this.view ? this.view.w : 100, vh = this.view ? this.view.h : 100;
        const lx = function (k, d) { return len(g.get(k), user && /%$/.test(d) ? parseFloat(d) / 100 * vw : user ? 0 : parseFloat(d) / 100, ref || vw); };
        const ly = function (k, d) { return len(g.get(k), user ? parseFloat(d) / 100 * vh : parseFloat(d) / 100, ref || vh); };
        let unit = mul(m, user ? IDENT : boxOk(box) ? [box.x1 - box.x0 || 1e-6, 0, 0, box.y1 - box.y0 || 1e-6, box.x0, box.y0] : IDENT);
        unit = mul(unit, parseTransform(g.get("gradientTransform")));
        if (g.get("spreadMethod") === "reflect" || g.get("spreadMethod") === "repeat") { this.note("Repeating gradients are shown without repeating."); }
        const p = { stops: cleanStops(g.stops) };
        if (g.tag === "linearGradient") {
            const x1 = lx("x1", "0%"), y1 = ly("y1", "0%"), x2 = lx("x2", "100%"), y2 = ly("y2", "0%");
            if (Math.hypot(x2 - x1, y2 - y1) < 1e-9) { const l = p.stops[p.stops.length - 1]; return solid(l.c, l.a); }
            p.t = "lin";
            p.m = mul(unit, [x2 - x1, y2 - y1, y1 - y2, x2 - x1, x1, y1]);
        } else {
            const cx = lx("cx", "50%"), cy = ly("cy", "50%"), r = len(g.get("r"), user ? Math.hypot(vw, vh) / Math.SQRT2 / 2 : 0.5, ref || Math.hypot(vw, vh) / Math.SQRT2);
            if (r <= 0) { const l = p.stops[p.stops.length - 1]; return solid(l.c, l.a); }
            p.t = "rad";
            p.m = mul(unit, [r, 0, 0, r, cx, cy]);
            const fx = (len(g.get("fx"), cx, ref || vw) - cx) / r, fy = (len(g.get("fy"), cy, ref || vh) - cy) / r;
            if (Math.abs(fx) + Math.abs(fy) > 1e-6) { const k = Math.min(1, 0.99 / Math.hypot(fx, fy)); p.fx = fx * k; p.fy = fy * k; }
        }
        return Math.abs(det(p.m)) < 1e-12 ? solid(p.stops[0].c, p.stops[0].a) : p;
    }

    looks(node, st, m, box) {
        const k = meanScale(m) || 1, em = parseFloat(st["font-size"]) || 16;
        node.fill = this.paint(st.fill, st, len(st["fill-opacity"], 1, 1), box, m);
        node.stroke = this.paint(st.stroke, st, len(st["stroke-opacity"], 1, 1), box, m);
        const w = len(st["stroke-width"], 1, this.view ? Math.hypot(this.view.w, this.view.h) / Math.SQRT2 : 100, em) * k;
        if (node.stroke && w > 0) {
            node.sw = w;
            if (st["stroke-linecap"] === "round" || st["stroke-linecap"] === "square") { node.cap = st["stroke-linecap"]; }
            if (st["stroke-linejoin"] === "round" || st["stroke-linejoin"] === "bevel") { node.join = st["stroke-linejoin"]; }
            const ml = parseFloat(st["stroke-miterlimit"]);
            if (ml >= 1 && ml !== 4) { node.miter = ml; }
            if (st["stroke-dasharray"] && st["stroke-dasharray"] !== "none") {
                const d = st["stroke-dasharray"].split(/[\s,]+/).filter(Boolean).map(function (v) { return Math.abs(len(v, 0, 100, em)) * k; });
                if (d.some(function (v) { return v > 0; })) {
                    node.dash = d.length % 2 ? d.concat(d) : d;
                    const o = len(st["stroke-dashoffset"], 0, 100, em) * k;
                    if (o) { node.dashOff = o; }
                }
            }
        } else { node.stroke = null; }
        if (st["fill-rule"] === "evenodd") { node.rule = "evenodd"; }
    }

    /* ----- outlines ----- */

    outline(el) {
        const a = el.attrs, vw = this.view ? this.view.w : 100, vh = this.view ? this.view.h : 100, vd = Math.hypot(vw, vh) / Math.SQRT2;
        const n = function (k, r, d) { return len(a[k], d === undefined ? 0 : d, r); };
        switch (el.tag) {
            case "path": return parseD(a.d !== undefined ? a.d : "").filter(function (s) { return s.pts.length; });
            case "rect": {
                const w = n("width", vw), hh = n("height", vh);
                if (!(w > 0) || !(hh > 0)) { return []; }
                let rx = a.rx === undefined || a.rx === "auto" ? null : n("rx", vw), ry = a.ry === undefined || a.ry === "auto" ? null : n("ry", vh);
                if (rx === null) { rx = ry === null ? 0 : ry; }
                if (ry === null) { ry = rx; }
                return rx > 0 && ry > 0 ? roundRect(n("x", vw), n("y", vh), w, hh, rx, ry) : rect(n("x", vw), n("y", vh), w, hh);
            }
            case "circle": { const r = n("r", vd); return r > 0 ? ellipse(n("cx", vw), n("cy", vh), r, r) : []; }
            case "ellipse": { const rx = n("rx", vw), ry = n("ry", vh); return rx > 0 && ry > 0 ? ellipse(n("cx", vw), n("cy", vh), rx, ry) : []; }
            case "line": return [polySub([{ x: n("x1", vw), y: n("y1", vh) }, { x: n("x2", vw), y: n("y2", vh) }], false)];
            case "polyline": case "polygon": {
                const v = numbers(a.points), p = [];
                for (let i = 0; i + 1 < v.length; i += 2) { p.push({ x: v[i], y: v[i + 1] }); }
                return p.length ? [polySub(p, el.tag === "polygon")] : [];
            }
        }
        return null;
    }

    /* ----- things kept as they are ----- */

    needsRaw(el, st) {
        if (st.mask && st.mask !== "none" && this.urlId(st.mask) !== null) { return true; }
        if (st.filter && st.filter !== "none" && el.attrs["vs:fx"] === undefined) { return true; }
        return ["fill", "stroke"].some((k) => {
            // text and groups pass paints on; only what draws counts
            if (/^(g|svg|a|symbol|switch|use)$/.test(el.tag)) { return false; }
            const id = this.urlId(st[k]), t = id !== null && this.ids.get(id);
            return !!t && t.tag === "pattern";
        });
    }

    rawNode(el, st, m) {
        const prefix = "r" + this.doc.nextId + "-", need = new Map(), self = this;
        const rename = function (v) {
            return v.replace(/url\(\s*['"]?#([^'")]*)['"]?\s*\)/g, function (all, id) { want(id); return "url(#" + prefix + safeId(id) + ")"; });
        };
        const safeId = function (id) { return id.replace(/[^\w.-]/g, function (c) { return "_" + c.charCodeAt(0).toString(16); }); };
        function want(id) {
            if (need.has(id) || !self.ids.has(id)) { return; }
            need.set(id, null);
            need.set(id, build(self.ids.get(id)));
        }
        function build(e) {
            if (typeof e === "string") { return e; }
            if (!RAW_TAGS.has(e.tag) || (e.space && e.space !== SVG_NS)) { return null; }
            const a = {}, d = self.declared(e);
            Object.keys(e.attrs).forEach(function (k) {
                if (k === "style" || k === "class" || d[k] !== undefined) { return; }
                let v = e.attrs[k];
                if (k === "id") { a.id = prefix + safeId(v); return; }
                if (k === "href" || k === "xlink:href") {
                    if (v[0] === "#") { want(v.slice(1)); v = "#" + prefix + safeId(v.slice(1)); }
                    k = "xlink:href";
                }
                a[k] = rename(v);
            });
            const css = [];
            Object.keys(d).forEach(function (k) {
                if (/^(mix-blend-mode|isolation|white-space)$/.test(k)) { css.push(k + ":" + d[k]); } else { a[k] = rename(d[k]); }
            });
            if (css.length) { a.style = css.join(";"); }
            return h(e.tag, a, e.kids.map(build).filter(function (k) { return k !== null; }));
        }
        const v = build(el);
        if (!v) { return null; }
        // what the element would have inherited
        const outer = {};
        INHERITED.forEach(function (k) { if (st.above[k] !== START[k] && st.above[k] !== undefined) { outer[k] = rename(String(st.above[k])); } });
        const defs = Array.from(need.values()).filter(Boolean);
        const markup = cleanMarkup(toXml(h("g", outer, (defs.length ? [h("defs", {}, defs)] : []).concat([v])), ""));
        if (!markup) { return null; }
        const box = this.rawBox(el, st);
        if (!boxOk(box)) { return null; }
        this.rawCount++;
        return make(this.doc, "raw", { svg: markup, m: m.slice(), box: box });
    }

    // the box of a raw element: read it once more as if it were editable
    rawBox(el, st) {
        const was = this.measuring, notes = new Set(this.notes);
        this.measuring = true;
        const list = this.element(el, st.above, IDENT);
        this.measuring = was;
        this.notes = notes;
        const b = boundsOf(list, true), d = st.filter && st.filter !== "none" ? Math.max(b.x1 - b.x0, b.y1 - b.y0) * 0.1 : 0;
        return { x0: b.x0 - d, y0: b.y0 - d, x1: b.x1 + d, y1: b.y1 + d };
    }

    /* ----- text ----- */

    text(el, st, m) {
        const chunks = [];
        let cur = null, base = 0, any = false;
        const self = this, keep = el.attrs["xml:space"] === "preserve" || /^(pre|break-spaces)/.test(st["white-space"] || "");
        const start = function (x, y, s) {
            cur = { x: x, y: y, anchor: s["text-anchor"], runs: [] };
            chunks.push(cur);
            base = 0;
        };
        const styleOf = function (s) {
            const size = parseFloat(s["font-size"]) || 16, w = s["font-weight"];
            const o = {
                font: String(s["font-family"] || "").split(",")[0].trim().replace(/^['"]|['"]$/g, "") || "Arial", size: size,
                weight: w === "bold" || w === "bolder" ? 700 : w === "normal" || w === "lighter" ? 400 : Math.round(numOr(w, 400, 1, 1000)),
                italic: /italic|oblique/.test(s["font-style"]) ? 1 : 0
            };
            const ls = s["letter-spacing"];
            if (ls && ls !== "normal") { o.track = len(ls, 0, size, size) / size * 1000; }
            // "Family-BoldItalic" names one face of a family
            const f = /^(.+?)-(?:(Thin|Light|Regular|Roman|Medium|SemiBold|Bold|Black|Heavy)?(Italic|Oblique|It)?(?:MT)?)$/i.exec(o.font);
            if (f && (f[2] || f[3])) {
                const W = { thin: 100, light: 300, regular: 400, roman: 400, medium: 500, semibold: 600, bold: 700, black: 900, heavy: 900 };
                o.font = f[1].replace(/PS$/, "").replace(/([a-z])([A-Z])/g, "$1 $2");
                if (f[2]) { o.weight = W[f[2].toLowerCase()]; }
                if (f[3]) { o.italic = 1; }
            }
            return o;
        };
        const go = function (e, s, deco) {
            const a = e.attrs, em = parseFloat(s["font-size"]) || 16, xs = a.x === undefined ? null : a.x.split(/[\s,]+/).filter(Boolean), ys = a.y === undefined ? null : a.y.split(/[\s,]+/).filter(Boolean);
            const dx = a.dx === undefined ? 0 : len(a.dx, 0, 100, em), dy = a.dy === undefined ? 0 : len(a.dy, 0, 100, em);
            if (xs || ys || !cur || (dx && e.tag === "tspan" && !cur.runs.length)) {
                const px = cur ? cur.x : 0, py = cur ? cur.y : 0;
                start((xs ? len(xs[0], 0, 100, em) : px) + dx, (ys ? len(ys[0], 0, 100, em) : py) + dy, s);
            } else if (dy) { base -= dy; }
            const line = (s["text-decoration-line"] || s["text-decoration"] || "");
            deco = { under: deco.under || /underline/.test(line) ? 1 : 0, strike: deco.strike || /line-through/.test(line) ? 1 : 0 };
            const shift = s["baseline-shift"], up = shift === "super" ? em * 0.4 : shift === "sub" ? -em * 0.2 : len(shift, 0, em, em);
            e.kids.forEach(function (k) {
                if (typeof k === "string") {
                    let t = keep ? k.replace(/[\n\t\r]/g, " ") : k.replace(/[\n\t\r ]+/g, " ");
                    if (!keep && (!any || / $/.test(any))) { t = t.replace(/^ /, ""); }
                    if (!t) { return; }
                    any = t;
                    const o = Object.assign(styleOf(s), deco);
                    if (base + up) { o.base = base + up; }
                    cur.runs.push({ t: t, s: o, st: s });
                    return;
                }
                if (k.space && k.space !== SVG_NS) { return; }
                if (k.tag === "tspan" || k.tag === "a" || k.tag === "tref") {
                    const ks = self.style(k, s);
                    if (ks.display !== "none") { go(k, ks, deco); }
                } else if (k.tag === "textPath") {
                    const ks = self.style(k, s), ref = self.hrefOf(k), p = ref && self.ids.get(ref.slice(1));
                    if (p) {
                        const subs = mapSubs(parseTransform(self.declared(p).transform), self.outline(p) || []);
                        start(0, 0, ks);
                        cur.path = subs.slice(0, 1);
                        cur.off = k.attrs.startOffset;
                        go({ tag: "tspan", attrs: {}, kids: k.kids }, ks, deco);
                        cur = null;
                    }
                }
            });
        };
        const rot = numbers(el.attrs.rotate);
        go(el, st, { under: 0, strike: 0 });
        const list = chunks.filter(function (c) { return c.runs.length && c.runs.some(function (r) { return r.t.trim(); }); });
        if (!list.length) { return []; }
        const l = list[list.length - 1], lr = l.runs[l.runs.length - 1];
        if (!keep) { lr.t = lr.t.replace(/ $/, ""); }
        const wide = function (c) { return c.runs.reduce(function (w, r) { return w + widthOf(r.t, Object.assign({}, STYLE, r.s)); }, 0); };
        // pieces that continue a line (other programs place every kerned part)
        const joined = [];
        list.forEach(function (c) {
            const p = joined[joined.length - 1];
            if (p && !p.path && !c.path && p.anchor !== "middle" && p.anchor !== "end" && Math.abs(p.y - c.y) < 0.01 && c.x > p.x) {
                const size = c.runs[0].s.size, gap = c.x - (p.x + wide(p));
                if (gap > -0.6 * size && gap < 0.45 * size) {
                    if (gap > 0.18 * size && !/ $/.test(p.runs[p.runs.length - 1].t)) { p.runs[p.runs.length - 1].t += " "; }
                    p.runs = p.runs.concat(c.runs);
                    return;
                }
            }
            joined.push(Object.assign({}, c));
        });
        // lines below each other at even distances are one text
        const blocks = [];
        joined.forEach(function (c) {
            const b = blocks[blocks.length - 1], p = b && b.lines[b.lines.length - 1];
            const step = p ? c.y - p.y : 0, size = c.runs[0].s.size;
            if (b && !c.path && !b.lines[0].path && Math.abs(c.x - p.x) < 0.02 * size + 0.01 && c.anchor === p.anchor && step > size * 0.6 && step < size * 3.2 &&
                (b.lead === undefined || Math.abs(step - b.lead) < size * 0.02)) { b.lead = step; b.lines.push(c); return; }
            blocks.push({ lines: [c], lead: undefined });
        });
        const ident = m;
        return blocks.map(function (b) {
            const f = b.lines[0], runs = [];
            b.lines.forEach(function (c, i) {
                if (i) { runs[runs.length - 1].t += "\n"; }
                c.runs.forEach(function (r) { runs.push({ t: r.t, s: Object.assign({}, r.s), st: r.st }); });
            });
            const style = Object.assign({}, runs[0].s);
            if (b.lead) { style.lead = b.lead; }
            const node = {
                kind: "point", align: f.anchor === "middle" ? "center" : f.anchor === "end" ? "right" : "left", style: style,
                m: mul(ident, translate(f.x, f.y)), fill: null, stroke: null
            };
            if (rot.length && rot[0]) { node.m = mul(node.m, rotateAt(rot[0], 0, 0)); }
            if (f.path && f.path.length && f.path[0].pts.length > 1) {
                node.kind = "path";
                node.path = f.path;
                node.off = /%$/.test(f.off || "") ? parseFloat(f.off) / 100 * subLength(f.path[0]) : len(f.off, 0, 0);
            }
            const tmp = { fill: null }, box = null;
            self.looks(tmp, runs[0].st, m, box);
            node.fill = tmp.fill;
            if (tmp.stroke) { node.stroke = tmp.stroke; node.sw = tmp.sw; if (tmp.join) { node.join = tmp.join; } }
            node.runs = runs.map(function (r) {
                const s = {};
                Object.keys(r.s).forEach(function (k) { if (r.s[k] !== (style[k] === undefined ? STYLE[k] : style[k])) { s[k] = r.s[k]; } });
                if (r.st.fill !== runs[0].st.fill || r.st["fill-opacity"] !== runs[0].st["fill-opacity"]) {
                    s.fill = self.paint(r.st.fill, r.st, len(r.st["fill-opacity"], 1, 1), null, m);
                }
                return Object.keys(s).length ? { t: r.t, s: s } : { t: r.t };
            });
            return make(self.doc, "text", node);
        });
    }

    /* ----- markers ----- */

    markers(el, st, subs, m) {
        const ids = ["marker-start", "marker-mid", "marker-end"].map((k) => { return this.urlId(st[k]); });
        if (!ids.some(function (i) { return i !== null; }) || !/^(path|line|polyline|polygon)$/.test(el.tag)) { return []; }
        const out = [], sw = len(st["stroke-width"], 1, 100);
        const place = (id, x, y, ang, atStart) => {
            const mk = id !== null && this.ids.get(id);
            if (!mk || mk.tag !== "marker" || this.used++ > MAX_USE) { return; }
            const a = mk.attrs, o = a.orient || "0", w = len(a.markerWidth, 3), hh = len(a.markerHeight, 3), k = a.markerUnits === "userSpaceOnUse" ? 1 : sw;
            let r = /^auto/.test(o) ? ang : parseFloat(o) || 0;
            if (o === "auto-start-reverse" && atStart) { r += 180; }
            let t = mul(mul(translate(x, y), rotateAt(r, 0, 0)), [k, 0, 0, k, 0, 0]);
            const vb = numbers(a.viewBox);
            const v = vb.length === 4 ? fitBox(a.preserveAspectRatio, 0, 0, w, hh, vb[2], vb[3]) : IDENT;
            const vm = vb.length === 4 ? mul(v, translate(-vb[0], -vb[1])) : IDENT, ref = apply(vm, len(a.refX, 0), len(a.refY, 0));
            t = mul(mul(t, translate(-ref.x, -ref.y)), vm);
            const mst = this.style(mk, START);
            mst["marker-start"] = mst["marker-mid"] = mst["marker-end"] = "none";
            elements(mk).forEach((c) => { this.element(c, mst, mul(m, t)).forEach(function (n) { out.push(n); }); });
        };
        const deg = function (d) { return Math.atan2(d.y, d.x) * 180 / Math.PI; };
        subs.forEach(function (s, si) {
            const segs = segsOf(s);
            if (!segs.length) { return; }
            segs.forEach(function (g, i) {
                if (i === 0) { if (si === 0) { place(ids[0], g[0], g[1], deg(segTangent(g, 0)), true); } }
                if (i < segs.length - 1) {
                    const a = segTangent(g, 1), b = segTangent(segs[i + 1], 0);
                    place(ids[1], g[6], g[7], deg({ x: a.x + b.x, y: a.y + b.y }), false);
                } else if (si === subs.length - 1) { place(ids[2], g[6], g[7], deg(segTangent(g, 1)), false); }
            });
        });
        return out;
    }

    /* ----- elements ----- */

    // the objects an element stands for (none, one or several)
    element(el, above, m) {
        if ((el.space && el.space !== SVG_NS) || this.used > MAX_USE) { return []; }
        const st = this.style(el, above);
        st.above = above;
        if (st.display === "none" && !this.native) { return []; }
        const t = mul(m, parseTransform(st.transform || el.attrs.transform));
        if (det(t) === 0 || !t.every(isFinite)) { return []; }

        const own = this.nativeNode(el, m);
        if (own) { return [own]; }
        if (!this.measuring && this.needsRaw(el, st)) {
            const r = this.rawNode(el, st, m);
            if (r) {
                if (el.attrs.id) { r.name = el.attrs.id; }
                return [r];
            }
        }
        let list = [];
        const kids = (e, s, mm) => { elements(e).forEach((k) => { list = list.concat(this.element(k, s, mm)); }); };
        let grouped = false;
        switch (el.tag) {
            case "g": case "a": grouped = true; kids(el, st, t); break;
            case "svg": {
                const v = this.viewport(el, t);
                const was = this.view;
                this.view = v.view;
                grouped = true;
                kids(el, st, v.m);
                this.view = was;
                break;
            }
            case "switch": {
                const pick = elements(el).filter(function (k) { return k.tag !== "foreignObject" && !k.attrs.requiredExtensions; })[0];
                if (pick) { list = this.element(pick, st, t); }
                break;
            }
            case "use": {
                const ref = this.hrefOf(el), target = ref && ref[0] === "#" ? this.ids.get(ref.slice(1)) : null;
                if (!target || this.used++ > MAX_USE || (el.busy || 0) > 0) { break; }
                for (let p = el; p; p = p.up) { if (p === target) { return []; } }
                if ((this.depth || 0) > 40) { break; }
                this.depth = (this.depth || 0) + 1;
                const at = mul(t, translate(len(el.attrs.x, 0, 100), len(el.attrs.y, 0, 100)));
                if (target.tag === "symbol") {
                    const ss = this.style(target, st), vb = numbers(target.attrs.viewBox);
                    const w = len(el.attrs.width || target.attrs.width, vb[2] || 100, this.view ? this.view.w : 100), hh = len(el.attrs.height || target.attrs.height, vb[3] || 100, this.view ? this.view.h : 100);
                    kids(target, ss, vb.length === 4 ? mul(mul(at, fitBox(target.attrs.preserveAspectRatio, 0, 0, w, hh, vb[2], vb[3])), translate(-vb[0], -vb[1])) : at);
                } else { list = this.element(target, st, at); }
                grouped = list.length > 1;
                this.depth--;
                break;
            }
            case "text": list = this.text(el, st, t); break;
            case "image": list = this.image(el, t); break;
            default: {
                const subs = this.outline(el);
                if (!subs || !subs.length) { return []; }
                const node = make(this.doc, "path", { subs: mapSubs(t, subs), fill: null, stroke: null });
                this.looks(node, st, t, subsBox(subs));
                const mk = this.markers(el, st, subs, t);
                if (st.visibility === "hidden" || st.visibility === "collapse") { return []; }
                list = [node];
                mk.forEach(function (n) { list.push(n); });
            }
        }
        return this.wrap(el, st, list, t, grouped);
    }

    // clip paths, opacity, names: what applies to the element as a whole
    wrap(el, st, list, t, grouped) {
        if (!list.length) { return []; }
        const op = clamp(len(st.opacity, 1, 1), 0, 1), blend = BLENDS.indexOf(st["mix-blend-mode"]) > 0 ? st["mix-blend-mode"] : null;
        const clip = this.urlId(st["clip-path"]), a = el.attrs;
        const name = a["vs:name"] || (this.native ? null : a["data-name"] || labelOf(a) || niceId(a.id));
        let node;
        const plain = clip === null && op === 1 && !blend && a["vs:fx"] === undefined;
        if (list.length === 1 && (!grouped || (!this.native && plain && !name))) { node = list[0]; }
        else if (list.length > 1 && !grouped && plain && !name && el.tag !== "text") { node = make(this.doc, "group", { children: list }); }
        else if (a["vs:wrap"] && list.length === 1) { node = list[0]; }
        else { node = make(this.doc, "group", { children: list }); }
        if (clip !== null && this.ids.has(clip)) {
            const top = this.clipShape(this.ids.get(clip), t, node);
            if (top) {
                if (node.type === "group" && !node.clip && grouped) { insert(node, top); node.clip = 1; }
                else { node = make(this.doc, "group", { children: [node, top], clip: 1 }); }
            }
        }
        if (op < 1) { node.opacity = (node.opacity === undefined ? 1 : node.opacity) * op; }
        if (blend) { node.blend = blend; }
        if (name && !node.name) { node.name = String(name).slice(0, 200); }
        if (a["vs:locked"]) { node.locked = 1; }
        if (st.display === "none") { node.hidden = 1; }
        if (a["vs:fx"]) {
            try { const fx = JSON.parse(a["vs:fx"]).map(cleanEffect).filter(Boolean); if (fx.length) { node.fx = fx; } } catch (e) { /* written by something else */ }
        }
        return [node];
    }

    clipShape(def, t, node) {
        if (def.tag !== "clipPath" || this.used++ > MAX_USE) { return null; }
        let m = t;
        if (def.attrs.clipPathUnits === "objectBoundingBox") {
            const b = boundsOf([node], false);
            if (!boxOk(b)) { return null; }
            // boxes are measured in the document here, which fits unturned content
            m = [b.x1 - b.x0, 0, 0, b.y1 - b.y0, b.x0, b.y0];
        }
        m = mul(m, parseTransform(this.declared(def).transform || def.attrs.transform));
        const st = this.style(def, START), was = this.measuring;
        const list = [];
        this.measuring = true;
        elements(def).forEach((k) => { this.element(k, st, m).forEach(function (n) { list.push(n); }); });
        this.measuring = was;
        if (list.length === 1 && list[0].type === "text") { return list[0]; }
        const subs = [];
        let rule = "nonzero";
        const take = function (n) {
            if (n.type === "path") { cloneSubs(n.subs).forEach(function (s) { subs.push(s); }); }
            else if (n.children) { n.children.forEach(take); }
        };
        list.forEach(take);
        elements(def).forEach((k) => { if (this.style(k, st)["clip-rule"] === "evenodd") { rule = "evenodd"; } });
        if (!subs.length) { return make(this.doc, "path", { subs: rect(-1e5, -1e5, 0.01, 0.01), fill: null, stroke: null }); }
        const p = make(this.doc, "path", { subs: subs, fill: null, stroke: null });
        if (rule === "evenodd") { p.rule = rule; }
        return p;
    }

    image(el, t) {
        const a = el.attrs, href = safeImage((this.hrefOf(el) || "").trim());
        const w = len(a.width, 0, this.view ? this.view.w : 100), hh = len(a.height, 0, this.view ? this.view.h : 100), x = len(a.x, 0, 100), y = len(a.y, 0, 100);
        if (!href) {
            const link = (this.hrefOf(el) || "").trim();
            if (!link || !(w > 0) || !(hh > 0)) { return []; }
            // stands in until the app finds the file next to the document
            const n = make(this.doc, "image", { href: MISSING, w: w, h: hh, m: mul(t, translate(x, y)), name: link.split(/[\\/]/).pop().slice(0, 100) });
            if (!this.measuring) { this.links.push({ node: n, href: link }); }
            return [n];
        }
        const s = imageSize(href) || { w: w || 100, h: hh || 100 };
        if (!(s.w > 0) || !(s.h > 0)) { return []; }
        const m = fitBox(a.preserveAspectRatio, x, y, w || s.w, hh || s.h, s.w, s.h);
        return [make(this.doc, "image", { href: href, w: s.w, h: s.h, m: mul(t, m) })];
    }

    // objects the app wrote itself, if their drawing was not touched since
    nativeNode(el, m) {
        if (!this.native) { return null; }
        const a = el.attrs;
        let n = null;
        if (a["vs:data"] !== undefined && a["vs:h"] === fingerprint(el)) {
            try { n = cleanNode(this.doc, JSON.parse(a["vs:data"]), cleanMarkup); } catch (e) { n = null; }
        } else if (a["vs:raw"] !== undefined && el.tag === "g" && !this.measuring) {
            const b = numbers(a["vs:raw"]), svg = cleanMarkup(el.kids.map(function (k) { return typeof k === "string" ? "" : rawText(k); }).join(""));
            if (b.length === 4 && svg) {
                n = make(this.doc, "raw", { svg: svg, m: parseTransform(a.transform), box: { x0: b[0], y0: b[1], x1: b[2], y1: b[3] } });
                ["vs:name", "vs:locked"].forEach(function (k) { if (a[k]) { n[k.slice(3)] = k === "vs:locked" ? 1 : a[k]; } });
                if (a.opacity !== undefined) { n.opacity = numOr(a.opacity, 1, 0, 1); }
                if (a.display === "none") { n.hidden = 1; }
                const bl = /mix-blend-mode:([\w-]+)/.exec(a.style || "");
                if (bl && BLENDS.indexOf(bl[1]) > 0) { n.blend = bl[1]; }
            }
        }
        // a group around it may have been moved by another program
        if (n && !(Math.abs(m[0] - 1) + Math.abs(m[3] - 1) + Math.abs(m[1]) + Math.abs(m[2]) + Math.abs(m[4]) + Math.abs(m[5]) < 1e-9)) { transform(n, m); }
        return n;
    }

    // nested and outer <svg>: the matrix of the content and its size
    viewport(el, m) {
        const a = el.attrs, vb = numbers(a.viewBox), w = len(a.width, vb[2] || 100, this.view ? this.view.w : vb[2] || 100), hh = len(a.height, vb[3] || 100, this.view ? this.view.h : vb[3] || 100);
        let t = mul(m, translate(len(a.x, 0, 100), len(a.y, 0, 100)));
        if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { t = mul(mul(t, fitBox(a.preserveAspectRatio, 0, 0, w, hh, vb[2], vb[3])), translate(-vb[0], -vb[1])); }
        return { m: t, view: vb.length === 4 ? { w: vb[2], h: vb[3] } : { w: w, h: hh } };
    }
}

// parsed elements back to text, for raw content of our own files
function rawText(el) {
    const go = function (e) { return typeof e === "string" ? e : h(e.tag, e.attrs, e.kids.map(go)); };
    return toXml(go(el), "");
}

export const MISSING = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><path d="M0 0H100V100H0ZM0 0L100 100M100 0L0 100" fill="#eee" stroke="#c33"/></svg>');

function labelOf(a) {
    const k = Object.keys(a).filter(function (n) { return /:label$/.test(n); })[0];
    return k ? a[k] : null;
}

// ids that look like names people gave; "_x5F_" stands for an escaped sign
function niceId(id) {
    if (!id || /^(path|rect|g|svg|circle|ellipse|text|tspan|image|use|polygon|polyline|line|layer|group|SVGID)[-_]?[\d_-]*$/i.test(id)) { return null; }
    return id.replace(/_x([0-9A-Fa-f]{2,4})_/g, function (all, c) { return String.fromCharCode(parseInt(c, 16)); }).replace(/_\d+_$/, "").replace(/_/g, " ").trim() || null;
}

function isLayer(el, native) {
    if (el.tag !== "g") { return false; }
    if (native) { return el.attrs["vs:layer"] !== undefined; }
    return Object.keys(el.attrs).some(function (k) { return /:groupmode$/.test(k) && el.attrs[k] === "layer"; });
}

/*
    readSvg(text, opts) -> { doc, notes, links, native }
    links are pictures stored outside the file: [{ node, href }].
*/
export function readSvg(text, opts) {
    const root = parseXml(text);
    if (root.tag !== "svg") { throw new Error("This is not an SVG file"); }
    clearMeasure();
    const doc = newDoc({ name: (opts && opts.name) || "Untitled-1" });
    doc.root.children.slice().forEach(function (l) { l._p = null; });
    doc.root.children = [];
    const r = new Reader(doc, root, opts), a = root.attrs;
    const metaEl = elements(root).filter(function (e) { return e.tag === "metadata"; }).map(function (e) {
        return elements(e).filter(function (k) { return k.tag === "doc" && k.space === "urn:arozos:vector-studio:1"; })[0];
    }).filter(Boolean)[0];
    let meta = null;
    if (metaEl) { try { meta = JSON.parse(textContent(metaEl)); } catch (e) { meta = null; } }
    r.native = !!meta || root.kids.some(function (k) { return typeof k !== "string" && k.attrs["vs:layer"] !== undefined; });

    let m = IDENT;
    const vb = numbers(a.viewBox), ok = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
    if (meta) {
        cleanMeta(doc, meta);
        r.view = ok ? { w: vb[2], h: vb[3] } : { w: doc.artboards[0].w, h: doc.artboards[0].h };
    } else {
        // px are document units; printed sizes keep their real size (72 per inch)
        const size = function (v, d) {
            const q = /^\s*([\d.]+(?:e[-+]?\d+)?)\s*([a-z%]*)\s*$/i.exec(v || "");
            if (!q || q[2] === "%" || !(parseFloat(q[1]) > 0)) { return { v: d, u: null }; }
            const u = q[2].toLowerCase();
            if (UNITS[u] && u !== "px") { return { v: parseFloat(q[1]) * UNITS[u], u: u }; }
            return { v: u === "em" || u === "rem" ? parseFloat(q[1]) * 16 : parseFloat(q[1]), u: null };
        };
        const w = size(a.width, ok ? vb[2] : 0), hh = size(a.height, ok ? vb[3] : 0);
        if (w.u) { doc.units = w.u; }
        defaultSwatches(doc);
        const W = w.v || 0, H = hh.v || 0;
        r.view = ok ? { w: vb[2], h: vb[3] } : { w: W || 800, h: H || 600 };
        if (ok) { m = mul(fitBox(a.preserveAspectRatio, 0, 0, W, H, vb[2], vb[3]), translate(-vb[0], -vb[1])); }
        doc.artboards = [{ id: doc.nextId++, name: "Artboard 1", x: 0, y: 0, w: W || 800, h: H || 600 }];
        r.noSize = !W || !H;
    }

    const st = r.style(root, START);
    const tops = elements(root).filter(function (e) {
        return !/^(defs|metadata|title|desc|style|script|linearGradient|radialGradient|clipPath|mask|pattern|filter|symbol|marker)$/.test(e.tag) && !(e.space && e.space !== SVG_NS);
    });
    // a file whose top level holds nothing but named groups: those are its layers
    const marked = tops.some(function (e) { return isLayer(e, r.native); });
    const groups = !marked && !r.native && tops.length > 1 && tops.every(function (e) {
        const d = r.declared(e);
        return e.tag === "g" && e.attrs.id && !d.opacity && !d["clip-path"] && !d.mask && !d.filter && !e.attrs.transform;
    });
    let loose = null;
    tops.forEach(function (e) {
        if (isLayer(e, r.native) || groups) {
            const s = r.style(e, st), t = mul(m, parseTransform(r.declared(e).transform || e.attrs.transform));
            const read = function (el, s2, t2) {
                const kids = [];
                elements(el).forEach(function (k) {
                    if (isLayer(k, r.native) && r.native) { const l = read(k, r.style(k, s2), t2); kids.push(l); return; }
                    r.element(k, s2, t2).forEach(function (n) { kids.push(n); });
                });
                const at = el.attrs, l = make(doc, "layer", {
                    name: String(at["vs:name"] || labelOf(at) || at["data-name"] || niceId(at.id) || at.id || "Layer").slice(0, 200),
                    color: /^#[0-9a-f]{6}$/i.test(at["vs:color"]) ? at["vs:color"] : LAYER_COLORS[doc.root.children.length % LAYER_COLORS.length], children: kids
                });
                const own = r.style(el, st), op = clamp(len(own.opacity, 1, 1), 0, 1);
                if (op < 1) { l.opacity = op; }
                if (BLENDS.indexOf(own["mix-blend-mode"]) > 0) { l.blend = own["mix-blend-mode"]; }
                if (at["vs:locked"]) { l.locked = 1; }
                if (own.display === "none") { l.hidden = 1; }
                return l;
            };
            // hidden layers are read as well: they can be shown again
            const was = s.display;
            s.display = undefined;
            const l = read(e, s, t);
            if (was === "none") { l.hidden = 1; }
            insert(doc.root, l);
            loose = null;
            return;
        }
        const list = r.element(e, st, m);
        if (!list.length) { return; }
        if (!loose) { loose = addLayer(doc); }
        list.forEach(function (n) { insert(loose, n); });
    });
    // a single unnamed wrapper around everything says nothing
    if (!r.native && doc.root.children.length === 1) {
        const l = doc.root.children[0];
        if (l.children.length === 1 && l.children[0].type === "group") {
            const g = l.children[0];
            if (!g.clip && !g.fx && !g.blend && (g.opacity === undefined || g.opacity === 1)) {
                l.children = [];
                if (g.name) { l.name = g.name; }
                g.children.slice().forEach(function (c) { insert(l, c); });
            }
        }
    }
    if (!doc.root.children.length) { addLayer(doc); }
    if (r.noSize) {
        const b = bounds(doc.root, true);
        if (boxOk(b)) {
            const ab = doc.artboards[0];
            ab.x = Math.min(0, Math.floor(b.x0)); ab.y = Math.min(0, Math.floor(b.y0));
            ab.w = Math.max(1, Math.ceil(b.x1) - ab.x); ab.h = Math.max(1, Math.ceil(b.y1) - ab.y);
        }
    }
    if (r.rawCount && !r.native) { r.note("Some objects use masks, patterns or filters. They are shown as they are, but only as a whole can they be moved, scaled and turned."); }
    if (r.used > MAX_USE) { r.note("The file repeats too many symbols. Some were left out."); }
    return { doc: doc, notes: Array.from(r.notes), links: r.links, native: r.native };
}
