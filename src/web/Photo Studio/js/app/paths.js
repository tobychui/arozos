/*
    Photo Studio - which path is being edited: the one chosen in the Paths
    panel, the outline of a shape layer or a vector mask
*/

import { T } from "./state.js";
import { put, lead, alter, patch } from "../core/model.js";
import { shiftSubs, mapSubs, sub, trace } from "../core/path.js";
import { redraw, vmaskRaster } from "./render.js";
import { newId } from "../core/model.js";

const like = function (to, from) { if (from && from.inverse) { to.inverse = true; } return to; };
// active(st) -> { kind, name, subs (document pixels), set(subs, state) -> state } or null
export function active(st) {
    if (!st) { return null; }
    const p = st.path && st.paths.find(function (q) { return q.id === st.path; });
    if (p) { return { kind: "path", id: p.id, name: p.name, subs: p.subs, set: function (subs, s) { s = s || st; return put(s, { paths: s.paths.map(function (q) { return q.id === p.id ? Object.assign({}, q, { subs: subs }) : q; }) }); } }; }
    const l = lead(st);
    if (!l || st.active.length !== 1 || st.path === "none") { return null; }
    if (l.kind === "shape") { return { kind: "shape", l: l, name: T("%1 Shape Path", l.name), subs: like(shiftSubs(l.shape.subs, l.x, l.y), l.shape.subs), set: function (subs, s) { s = s || st; return alter(s, l.id, function (q) { return redraw(q, s, { x: 0, y: 0, shape: Object.assign({}, q.shape, { subs: like(subs, l.shape.subs) }) }); }); } }; }
    if (l.vmask) { return { kind: "vmask", l: l, name: T("%1 Vector Mask", l.name), subs: l.vmask.subs, set: function (subs, s) { s = s || st; like(subs, l.vmask.subs); return patch(s, l.id, { vmask: Object.assign({}, l.vmask, { subs: subs, r: vmaskRaster(subs, s.w, s.h) }) }); } }; }
    return null;
}
// subs added to the path that is edited, or a new work path
export function addSubs(st, subs, fresh) {
    const a = !fresh && active(st);
    if (a && a.kind === "path") { return a.set(a.subs.concat(subs)); }
    const p = { id: newId(), name: T("Work Path"), subs: subs, work: true };
    return put(st, { paths: st.paths.filter(function (q) { return !q.work; }).concat([p]), path: p.id });
}
export function toPath2D(subs, m) { const p = new Path2D(); trace(m ? mapSubs(subs, function (x, y) { return m(x, y); }) : subs, p); return p; }
export { sub, mapSubs, shiftSubs };
