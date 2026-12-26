/*
    Vector Studio - from objects to SVG elements

    The screen and the saved file are drawn by the same code: toV() turns an
    object into light elements { tag, attrs, kids }, which the canvas makes
    into DOM nodes and the SVG writer into text. displayList() is the step
    before it - the plain filled and stroked outlines of a path - and is also
    what the PDF writer, hit testing and Expand work from.
*/

import { toD, num, subsBox, growBox, boxOk, inv, mul, isIdent, IDENT } from "./geom.js";
import { strokeOutline, arrowed, profileFn, ARROWS } from "./offset.js";
import { shapeEffects, lookEffects, applyShapeEffects } from "./fx.js";
import { isGradient } from "./color.js";
import { plainShape, rect } from "./shapes.js";
import { layoutText, fontStack, STYLE } from "./text.js";
import { hasStroke, bounds } from "./model.js";

export function h(tag, attrs, kids) { return { tag: tag, attrs: attrs || {}, kids: kids || [] }; }

/* ---------- plain outlines ---------- */

/*
    What a path paints, bottom to top:
        { subs, rule, fill }                        a filled area
        { subs, stroke: { paint, w, cap, join, miter, dash, dashOff }, clip }
    clip is "i" (keep the inside of the path) or "o" (keep the outside); such
    strokes are twice as wide.
*/
export function displayList(node) {
    if (node._list && !node._dirty) { return node._list; }
    const list = [], sh = shapeEffects(node);
    const subs = sh.length ? applyShapeEffects(node.subs, sh) : node.subs;
    if (node.fill) { list.push({ subs: subs, rule: node.rule || "nonzero", fill: node.fill }); }
    if (hasStroke(node)) {
        const o = { w: node.sw, cap: node.cap || "butt", join: node.join || "miter", miter: node.miter || 4, dash: node.dash, dashOff: node.dashOff };
        let line = subs, heads = [];
        if (ARROWS[node.arrS] || ARROWS[node.arrE]) {
            const a = arrowed(subs, node.sw, node.arrS, node.arrE, node.arrK);
            line = a.line;
            heads = a.heads;
        }
        if (profileFn(node.prof) || node.nib) {
            list.push({ subs: strokeOutline(line, Object.assign({ profile: node.prof, nib: node.nib }, o)), rule: "nonzero", fill: node.stroke, part: "stroke" });
        } else {
            const clip = (node.sal === "i" || node.sal === "o") && subs.some(function (s) { return s.closed; }) ? node.sal : null;
            const st = { paint: node.stroke, w: clip ? node.sw * 2 : node.sw, cap: o.cap, join: o.join, miter: o.miter, dash: o.dash && o.dash.length ? o.dash : null, dashOff: o.dashOff || 0 };
            const item = { subs: line, stroke: st };
            if (clip) { item.clip = clip; item.shape = subs; item.rule = node.rule || "nonzero"; }
            list.push(item);
        }
        if (heads.length) { list.push({ subs: heads, rule: "nonzero", fill: node.stroke, part: "stroke" }); }
    }
    Object.defineProperty(node, "_list", { value: list, enumerable: false, configurable: true, writable: true });
    return list;
}

// a rectangle around a clip shape with the shape cut out
export function outsideOf(subs, w) {
    const b = growBox(subsBox(subs), w * 6 + 10);
    return rect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0).concat(subs);
}

/* ---------- definitions (gradients, clip paths, filters) ---------- */

export class Defs {
    constructor(prefix) { this.prefix = prefix; this.n = 0; this.list = []; this.known = new Map(); }
    add(key, make) {
        if (key && this.known.has(key)) { return this.known.get(key); }
        const id = this.prefix + (++this.n);
        this.list.push(make(id));
        if (key) { this.known.set(key, id); }
        return id;
    }
}

export function matrixText(m) { return "matrix(" + m.map(function (v, i) { return num(v, i < 4 ? 6 : 3); }).join(" ") + ")"; }

function gradientV(p, id, local) {
    const m = local ? mul(local, p.m) : p.m;
    const stops = p.stops.map(function (s) {
        const a = { offset: num(s.o, 4), "stop-color": s.c };
        if (s.a < 1) { a["stop-opacity"] = num(s.a, 3); }
        return h("stop", a);
    });
    // written with plain coordinates when the space is not skewed
    const even = Math.abs(m[0] - m[3]) < 1e-6 * Math.abs(m[0] || 1) + 1e-9 && Math.abs(m[1] + m[2]) < 1e-6 * Math.abs(m[1] || 1) + 1e-9;
    const a = { id: id, gradientUnits: "userSpaceOnUse" };
    if (p.t === "lin") {
        if (even) { Object.assign(a, { x1: num(m[4]), y1: num(m[5]), x2: num(m[4] + m[0]), y2: num(m[5] + m[1]) }); }
        else { Object.assign(a, { x1: "0", y1: "0", x2: "1", y2: "0", gradientTransform: matrixText(m) }); }
        return h("linearGradient", a, stops);
    }
    if (even) {
        const r = Math.hypot(m[0], m[1]);
        Object.assign(a, { cx: num(m[4]), cy: num(m[5]), r: num(r) });
        if (p.fx || p.fy) { a.fx = num(m[0] * p.fx + m[2] * p.fy + m[4]); a.fy = num(m[1] * p.fx + m[3] * p.fy + m[5]); }
    } else {
        Object.assign(a, { cx: "0", cy: "0", r: "1", gradientTransform: matrixText(m) });
        if (p.fx || p.fy) { a.fx = num(p.fx, 4); a.fy = num(p.fy, 4); }
    }
    return h("radialGradient", a, stops);
}

// sets fill / stroke attributes; local maps document space to the element's
export function paintAttrs(attrs, key, paint, defs, local) {
    if (!paint) { attrs[key] = "none"; return; }
    if (paint.t === "solid") {
        attrs[key] = paint.c;
        if (paint.a !== undefined && paint.a < 1) { attrs[key + "-opacity"] = num(paint.a, 3); }
        return;
    }
    if (isGradient(paint)) {
        const k = JSON.stringify(paint) + (local ? local.join() : "");
        attrs[key] = "url(#" + defs.add(k, function (id) { return gradientV(paint, id, local); }) + ")";
    }
}

/* ---------- filters ---------- */

function filterV(list, id, box) {
    const kids = [], f = function (tag, a, k) { kids.push(h(tag, a, k)); };
    let cur = "SourceGraphic";
    list.forEach(function (e, i) {
        const n = "e" + i, sd = num((e.blur || 0) / 2, 3);
        const flood = { "flood-color": e.c, "flood-opacity": num((e.a === undefined ? 100 : e.a) / 100, 3), result: n + "f" };
        if (e.type === "blur") { f("feGaussianBlur", { in: cur, stdDeviation: num(e.blur / 2, 3), result: n }); }
        else if (e.type === "shadow" || e.type === "glow") {
            f("feGaussianBlur", { in: cur, stdDeviation: sd, result: n + "b" });
            if (e.type === "shadow") { f("feOffset", { in: n + "b", dx: num(e.dx), dy: num(e.dy), result: n + "b" }); }
            f("feFlood", flood);
            f("feComposite", { in: n + "f", in2: n + "b", operator: "in", result: n + "s" });
            f("feMerge", { result: n }, [h("feMergeNode", { in: n + "s" }), h("feMergeNode", { in: cur })]);
        } else if (e.type === "inner") {
            f("feGaussianBlur", { in: cur, stdDeviation: sd, result: n + "b" });
            f("feFlood", flood);
            f("feComposite", { in: n + "f", in2: n + "b", operator: "out", result: n + "s" });
            f("feComposite", { in: n + "s", in2: cur, operator: "in", result: n + "s" });
            f("feMerge", { result: n }, [h("feMergeNode", { in: cur }), h("feMergeNode", { in: n + "s" })]);
        } else if (e.type === "feather") {
            // shrink the opaque area first, so that the edge fades inwards
            f("feMorphology", { in: cur, operator: "erode", radius: sd, result: n + "m" });
            f("feGaussianBlur", { in: n + "m", stdDeviation: sd, result: n + "b" });
            f("feComposite", { in: cur, in2: n + "b", operator: "in", result: n });
        }
        cur = n;
    });
    return h("filter", {
        id: id, filterUnits: "userSpaceOnUse", x: num(box.x0, 2), y: num(box.y0, 2), width: num(Math.max(1, box.x1 - box.x0), 2),
        height: num(Math.max(1, box.y1 - box.y0), 2), "color-interpolation-filters": "sRGB"
    }, kids);
}

/* ---------- objects ---------- */

function common(node, v, defs) {
    if (node.opacity !== undefined && node.opacity < 1) { v.attrs.opacity = num(node.opacity, 3); }
    if (node.blend && node.blend !== "normal") { v.attrs.style = "mix-blend-mode:" + node.blend; }
    const look = lookEffects(node);
    if (look.length) {
        const b = bounds(node, true);
        if (boxOk(b)) {
            // filters are measured in the space of the element they sit on
            const el = v.attrs.transform ? h("g", {}, [v]) : v;
            if (el !== v) {
                ["opacity", "style"].forEach(function (k) { if (v.attrs[k] !== undefined) { el.attrs[k] = v.attrs[k]; delete v.attrs[k]; } });
            }
            el.attrs.filter = "url(#" + defs.add(null, function (id) { return filterV(look, id, growBox(b, 2)); }) + ")";
            return el;
        }
    }
    return v;
}

function pathAttrs(subs) {
    const p = plainShape(subs);
    if (p && p.kind === "rect") { return ["rect", { x: num(p.x), y: num(p.y), width: num(p.w), height: num(p.h) }]; }
    if (p) {
        const a = { cx: num(p.x + p.w / 2), cy: num(p.y + p.h / 2) };
        if (Math.abs(p.w - p.h) < 1e-3) { a.r = num(p.w / 2); return ["circle", a]; }
        a.rx = num(p.w / 2);
        a.ry = num(p.h / 2);
        return ["ellipse", a];
    }
    return ["path", { d: toD(subs) }];
}

function strokeAttrs(a, st, defs) {
    paintAttrs(a, "stroke", st.paint, defs);
    if (st.w !== 1) { a["stroke-width"] = num(st.w); }
    if (st.cap !== "butt") { a["stroke-linecap"] = st.cap; }
    if (st.join !== "miter") { a["stroke-linejoin"] = st.join; }
    if (st.join === "miter" && st.miter !== 4) { a["stroke-miterlimit"] = num(st.miter); }
    if (st.dash) {
        a["stroke-dasharray"] = st.dash.map(function (v) { return num(v); }).join(" ");
        if (st.dashOff) { a["stroke-dashoffset"] = num(st.dashOff); }
    }
}

function itemV(it, defs) {
    const s = pathAttrs(it.subs), a = s[1];
    if (it.stroke) {
        a.fill = "none";
        strokeAttrs(a, it.stroke, defs);
        if (it.clip) {
            const out = it.clip === "o", subs = out ? outsideOf(it.shape, it.stroke.w) : it.shape;
            a["clip-path"] = "url(#" + defs.add(null, function (id) {
                return h("clipPath", { id: id }, [h("path", { d: toD(subs), "clip-rule": out ? "evenodd" : it.rule })]);
            }) + ")";
        }
    } else {
        paintAttrs(a, "fill", it.fill, defs);
        if (it.rule === "evenodd" && it.subs.length + (s[0] === "path" ? 1 : 0) > 1) { a["fill-rule"] = "evenodd"; }
    }
    return h(s[0], a);
}

function pathV(node, defs) {
    const list = displayList(node);
    if (!list.length) {
        const s = pathAttrs(node.subs);
        s[1].fill = "none";
        return h(s[0], s[1]);
    }
    // fill and stroke of the same outline fit one element
    if (list.length === 2 && list[0].subs === list[1].subs && list[1].stroke && !list[1].clip) {
        const v = itemV(list[0], defs);
        strokeAttrs(v.attrs, list[1].stroke, defs);
        return v;
    }
    if (list.length === 1) { return itemV(list[0], defs); }
    return h("g", {}, list.map(function (it) { return itemV(it, defs); }));
}

function fontAttrs(a, st, base) {
    const set = function (k, v, was) { if (!base || v !== was) { a[k] = v; } };
    set("font-family", fontStack(st.font), base && fontStack(base.font));
    set("font-size", num(st.size), base && num(base.size));
    if (base ? st.weight !== base.weight : st.weight !== 400) { a["font-weight"] = String(st.weight); }
    if (base ? !st.italic !== !base.italic : st.italic) { a["font-style"] = st.italic ? "italic" : "normal"; }
    if (base ? st.track !== base.track || st.size !== base.size : st.track) { a["letter-spacing"] = num(st.track / 1000 * st.size, 3); }
    const deco = function (s) { return ((s.under ? "underline" : "") + (s.strike ? " line-through" : "")).trim() || "none"; };
    if (base ? deco(st) !== deco(base) : deco(st) !== "none") { a["text-decoration"] = deco(st); }
}

export function textV(node, defs) {
    const lay = layoutText(node), base = Object.assign({}, STYLE, node.style), local = inv(node.m) || IDENT;
    const a = { transform: matrixText(node.m), "xml:space": "preserve" };
    if (isIdent(node.m)) { delete a.transform; }
    fontAttrs(a, base);
    paintAttrs(a, "fill", node.fill, defs, local);
    if (hasStroke(node)) {
        paintAttrs(a, "stroke", node.stroke, defs, local);
        a["stroke-width"] = num(node.sw / Math.sqrt(Math.abs(node.m[0] * node.m[3] - node.m[1] * node.m[2]) || 1));
        if (node.join && node.join !== "miter") { a["stroke-linejoin"] = node.join; }
    }
    const kids = [];
    if (lay.glyphs) {
        // one tspan per run, every character placed and turned by itself
        let run = null;
        lay.glyphs.forEach(function (g) {
            if (!g.shown || /\s/.test(g.ch)) { return; }
            if (!run || run.st !== g.st || run.fill !== g.fill) { run = { st: g.st, fill: g.fill, t: "", x: [], y: [], r: [] }; kids.push(run); }
            run.t += g.ch;
            const n = Array.from(g.ch).length;
            for (let i = 0; i < n; i++) {
                run.x.push(num(g.x, 2)); run.y.push(num(g.y, 2)); run.r.push(num(Math.atan2(g.ty, g.tx) * 180 / Math.PI, 2));
            }
        });
        return h("text", a, kids.map(function (r) {
            const t = { x: r.x.join(" "), y: r.y.join(" "), rotate: r.r.join(" ") };
            fontAttrs(t, r.st, base);
            delete t["letter-spacing"];
            if (r.fill) { paintAttrs(t, "fill", r.fill, defs, local); }
            return h("tspan", t, [r.t]);
        }));
    }
    lay.lines.forEach(function (l) {
        if (l.over && !node._editing) { return; }
        l.parts.forEach(function (p) {
            if (!p.text) { return; }
            const t = { x: num(p.x, 2), y: num(l.y - p.st.base, 2) };
            fontAttrs(t, p.st, base);
            if (p.fill) { paintAttrs(t, "fill", p.fill, defs, local); }
            kids.push(h("tspan", t, [p.text]));
        });
    });
    return h("text", a, kids);
}

// the outlines that cut a clip group
export function clipKids(node, defs) {
    if (node.type === "path") { return [h("path", { d: toD(node.subs), "clip-rule": node.rule || "nonzero" })]; }
    if (node.type === "text") {
        const v = textV(node, defs);
        return [defs.decorate ? defs.decorate(v, node) : v];
    }
    if (node.children) { return node.children.reduce(function (l, c) { return l.concat(clipKids(c, defs)); }, []); }
    if (node.type === "image") { return [h("path", { d: toD(rect(0, 0, node.w, node.h)), transform: matrixText(node.m) })]; }
    return [];
}

/*
    toV(node, defs, kidsOf): the element of an object. kidsOf supplies the
    elements of a group's children (the canvas keeps its own and passes null).
*/
export function toV(node, defs, kidsOf) {
    let v;
    switch (node.type) {
        case "path": v = pathV(node, defs); break;
        case "text": v = textV(node, defs); break;
        case "image": v = h("image", { width: num(node.w), height: num(node.h), transform: matrixText(node.m), preserveAspectRatio: "none", "xlink:href": node.href }); break;
        case "raw": v = h("g", { transform: matrixText(node.m) }, [{ raw: node.svg }]); break;
        default: {
            const clip = node.clip && node.children.length > 0;
            const list = clip ? node.children.slice(0, -1) : node.children;
            v = h("g", {}, kidsOf ? list.map(function (c) { return kidsOf(c, defs); }).filter(Boolean) : []);
            if (clip) {
                const top = node.children[node.children.length - 1];
                v.attrs["clip-path"] = "url(#" + defs.add(null, function (id) { return h("clipPath", { id: id }, clipKids(top, defs)); }) + ")";
                // effects of a clip group apply to what is left of it
                if (lookEffects(node).length) { v = h("g", {}, [v]); }
            }
        }
    }
    v = common(node, v, defs);
    if (node.hidden) { v.attrs.display = "none"; }
    return v;
}

/* ---------- elements to text ---------- */

export function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/\n/g, "&#10;").replace(/\t/g, "&#9;").replace(/\r/g, "&#13;");
}

export function toXml(v, pad) {
    if (typeof v === "string") { return esc(v); }
    if (v.raw !== undefined) { return v.raw; }
    const a = Object.keys(v.attrs).map(function (k) { return " " + k + '="' + esc(v.attrs[k]) + '"'; }).join("");
    if (!v.kids.length) { return pad + "<" + v.tag + a + "/>"; }
    // text must not gain spaces from indenting
    const inline = v.tag === "text" || v.tag === "tspan" || v.kids.some(function (k) { return typeof k === "string" || k.raw !== undefined; });
    if (inline) { return pad + "<" + v.tag + a + ">" + v.kids.map(function (k) { return toXml(k, ""); }).join("") + "</" + v.tag + ">"; }
    return pad + "<" + v.tag + a + ">\n" + v.kids.map(function (k) { return toXml(k, pad + "  "); }).join("\n") + "\n" + pad + "</" + v.tag + ">";
}

