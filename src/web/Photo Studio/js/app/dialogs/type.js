/*
    Photo Studio - Warp Text
*/

import { T, now, commit, live } from "../state.js";
import { form, radio } from "../ui.js";
import { chosen, patch } from "../../core/model.js";
import { redraw } from "../render.js";
import { WARPS } from "../type.js";
import { stop } from "../ops.js";

export function warpDialog() {
    const st = now(), l = chosen(st).filter(function (q) { return q.kind === "text"; });
    if (!l.length) { stop("No type layer is selected."); }
    const w = Object.assign({ style: "warpArc", bend: 50, h: 0, v: 0, turn: false }, l[0].text.warp && l[0].text.warp.style !== "warpNone" ? l[0].text.warp : null);
    const made = function (v) { const q = v.style === "warpNone" ? null : { style: v.style, bend: v.bend, h: v.h, v: v.v, turn: w.turn }; return l.reduce(function (s, k) { return patch(s, k.id, function (z) { return redraw(Object.assign({}, z, { text: Object.assign({}, z.text, { warp: q }) }), st); }); }, st); };
    const d = form(T("Warp Text"), [
        { key: "style", label: T("Style:"), type: "pick", value: w.style, options: WARPS.map(function (q) { return q && [q[0], T(q[1])]; }) },
        { type: "node", node: radio("warpdir", [[false, T("Horizontal")], [true, T("Vertical")]], w.turn, function (v) { w.turn = v; d.fresh(); }) },
        { key: "bend", label: T("Bend:"), type: "slide", value: w.bend, min: -100, max: 100, unit: "%" }, { key: "h", label: T("Horizontal Distortion:"), type: "slide", value: w.h, min: -100, max: 100, unit: "%" }, { key: "v", label: T("Vertical Distortion:"), type: "slide", value: w.v, min: -100, max: 100, unit: "%" }
    ], function (v) { live(null); commit("Warp Text", made(v)); }, { preview: function (v, on, off) { live(on && !off ? made(v) : null); }, sync: function (v, b) { ["bend", "h", "v"].forEach(function (k) { b[k].row.classList.toggle("off", v.style === "warpNone"); }); } });
}
