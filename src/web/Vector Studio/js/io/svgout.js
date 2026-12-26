/*
    Vector Studio - writing SVG

    A saved document is an ordinary SVG file. What SVG has no words for is
    kept beside the drawing in attributes of the vs: namespace, which other
    programs ignore:

        <metadata><vs:doc>   artboards, units, guides, swatches (JSON)
        vs:layer, vs:color   layers
        vs:name, vs:locked   object names and locks
        vs:fx                effects (the filter shows them elsewhere)
        vs:data, vs:h        an object whose drawing cannot be turned back
                             into it: type, arrowheads, width profiles, shape
                             effects. vs:h is the fingerprint of the drawing;
                             when another program changed it, the drawing wins.
*/

import { num, boxesTouch } from "../core/geom.js";
import { Defs, h, toV, toXml, esc } from "../core/render.js";
import { shapeEffects } from "../core/fx.js";
import { snapshot, bounds, defaultSwatches, UNITS } from "../core/model.js";
import { fingerprint, VS_NS } from "./xml.js";

function needsData(n) {
    return n.type === "text" || (n.type === "path" && (shapeEffects(n).length || n.prof || n.nib || n.arrS || n.arrE || n.sal));
}

export function dataOf(node) {
    const o = Object.assign({}, snapshot(node));
    delete o.id;
    delete o.children;
    // sorted, so that the same object always gives the same text
    const q = {};
    Object.keys(o).sort().forEach(function (k) { q[k] = o[k]; });
    // the same drawing always gives the same text; matrices keep more digits
    return JSON.stringify(q, function (k, v) {
        if (typeof v === "number") { const r = Array.isArray(this) ? 1e9 : 1e6; return Math.round(v * r) / r; }
        if (k === "rule" && v === "nonzero") { return undefined; }
        if ((k === "s" || k === "style") && v && typeof v === "object") {
            const r = {};
            Object.keys(v).sort().forEach(function (n) { r[n] = v[n]; });
            return r;
        }
        return v;
    });
}

export function artboardsBox(doc, list) {
    const l = list || doc.artboards;
    const x0 = Math.min.apply(null, l.map(function (a) { return a.x; })), y0 = Math.min.apply(null, l.map(function (a) { return a.y; }));
    return {
        x0: x0, y0: y0, x1: Math.max.apply(null, l.map(function (a) { return a.x + a.w; })), y1: Math.max.apply(null, l.map(function (a) { return a.y + a.h; }))
    };
}

export function docMeta(doc) {
    const plain = {};
    defaultSwatches(plain);
    const kept = doc.swatches.map(function (s) { const p = Object.assign({}, s); delete p.m; return p; });
    const o = {
        units: doc.units, artboards: doc.artboards.map(function (a) { return { name: a.name, x: a.x, y: a.y, w: a.w, h: a.h }; }),
        guides: doc.guides, grid: doc.grid
    };
    // the standard swatches need not be repeated in every file
    if (JSON.stringify(kept) !== JSON.stringify(plain.swatches)) { o.swatches = kept; }
    return o;
}

/*
    writeSvg(doc, o)
        native    keep everything needed to go on editing (default true)
        artboard  index of the only artboard to write
        box       write this area instead
        nodes     write only these objects
        size      { w, h } of the picture when it differs from the area
        paper     fill colour behind the drawing
*/
export function writeSvg(doc, o) {
    o = o || {};
    const native = o.native !== false, defs = new Defs("g"), ids = new Set();
    const box = o.box || artboardsBox(doc, o.artboard === undefined ? null : [doc.artboards[o.artboard]]);

    function idFor(name, fallback) {
        let id = String(name || fallback).trim().replace(/[^\w\u00C0-\u9FFF\uAC00-\uD7AF.-]+/g, "_");
        if (!/^[A-Za-z_\u00C0-\uD7AF]/.test(id)) { id = "_" + id; }
        let k = id, i = 1;
        while (ids.has(k) || /^g\d+$/.test(k)) { k = id + "_" + (++i); }
        ids.add(k);
        return k;
    }

    function decorate(v, node) {
        if (node.type === "layer") { v.attrs = Object.assign({ id: idFor(node.name, "Layer") }, v.attrs); }
        else if (node.name) { v.attrs = Object.assign({ id: idFor(node.name) }, v.attrs); }
        if (!native) { return v; }
        const a = v.attrs;
        if (needsData(node)) {
            a["vs:h"] = fingerprint(v);
            a["vs:data"] = dataOf(node);
            return v;
        }
        if (node.name) { a["vs:name"] = node.name; }
        if (node.locked) { a["vs:locked"] = "1"; }
        if (node.fx) { a["vs:fx"] = JSON.stringify(node.fx); }
        if (node.type === "layer") { a["vs:layer"] = "1"; a["vs:color"] = node.color; }
        if (node.type === "raw") { a["vs:raw"] = [node.box.x0, node.box.y0, node.box.x1, node.box.y1].map(function (q) { return num(q); }).join(" "); }
        if (v.tag === "g" && v.kids.length === 1 && v.kids[0].tag && (node.type === "image" || node.type === "raw" || node.clip) && a.filter) { a["vs:wrap"] = "1"; }
        return v;
    }
    defs.decorate = native ? decorate : null;

    function out(node) {
        if (!native && node.hidden) { return null; }
        if (!native && node.type !== "layer" && !boxesTouch(bounds(node, true), box)) { return null; }
        const v = toV(node, defs, out);
        if (!native && node.children && !v.kids.length) { return null; }
        if (node.type === "raw" && v.attrs.filter && native) {
            // the box belongs to the inner element
            v.kids[0].attrs["vs:raw"] = [node.box.x0, node.box.y0, node.box.x1, node.box.y1].map(function (q) { return num(q); }).join(" ");
            const w = decorate(v, node);
            delete w.attrs["vs:raw"];
            return w;
        }
        return decorate(v, node);
    }

    const kids = (o.nodes || doc.root.children).map(function (n) { return out(n); }).filter(Boolean);
    const w = box.x1 - box.x0, hh = box.y1 - box.y0, unit = doc.units === "px" ? "" : doc.units;
    const size = o.size || { w: w, h: hh }, k = o.size ? 1 : UNITS[doc.units] || 1;
    const attrs = {
        xmlns: "http://www.w3.org/2000/svg", "xmlns:xlink": "http://www.w3.org/1999/xlink", version: "1.1",
        width: num(size.w / k, 4) + (o.size ? "" : unit), height: num(size.h / k, 4) + (o.size ? "" : unit),
        viewBox: [box.x0, box.y0, w, hh].map(function (v) { return num(v, 4); }).join(" ")
    };
    if (native) { attrs["xmlns:vs"] = VS_NS; }
    if (o.paper) { kids.unshift(h("rect", { x: num(box.x0), y: num(box.y0), width: num(w), height: num(hh), fill: o.paper })); }
    const head = [];
    if (native && !o.nodes) { head.push(h("metadata", {}, [h("vs:doc", {}, [JSON.stringify(docMeta(doc))])])); }
    if (defs.list.length) { head.push(h("defs", {}, defs.list)); }
    // vs:doc holds text: write it by hand so that it stays on one line
    const parts = head.concat(kids).map(function (v) {
        return v.tag === "metadata" ? "  <metadata><vs:doc>" + v.kids[0].kids[0].replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</vs:doc></metadata>" : toXml(v, "  ");
    });
    return '<?xml version="1.0" encoding="UTF-8"?>\n<svg' + Object.keys(attrs).map(function (a) { return " " + a + '="' + esc(attrs[a]) + '"'; }).join("") + ">\n" + parts.join("\n") + "\n</svg>\n";
}

