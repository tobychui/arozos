/*
    Photo Studio - work given to other threads

    job(name, args, text)     one task; a message with a Stop button appears
                              when it takes longer than a moment
    filterTo(...)             a filter over a part of a raster, cut into strips
                              when it only looks at what is near
*/

import { app, T } from "./state.js";
import { busy } from "./ui.js";
import { FILTERS, defaults } from "../core/filters.js";
import { grow, samples } from "../core/raster.js";

const N = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
let pool = [], serial = 1, queue = [];
function make() {
    const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" }), o = { w: w, now: null };
    w.onmessage = function (e) { const t = o.now; o.now = null; if (t) { if (e.data.error) { t.no(new Error(e.data.error)); } else { t.yes(e.data.d); } } next(); };
    w.onerror = function (e) { const t = o.now; o.now = null; pool = pool.filter(function (p) { return p !== o; }); w.terminate(); if (t) { t.no(new Error(e.message || "worker")); } next(); };
    pool.push(o);
    return o;
}
function next() { while (queue.length) { let f = pool.find(function (p) { return !p.now; }); if (!f && pool.length < N) { f = make(); } if (!f) { return; } const t = queue.shift(); f.now = t; f.w.postMessage({ id: t.id, name: t.name, a: t.a }, t.move || []); } }
export function run(name, a, group, move) { return new Promise(function (yes, no) { queue.push({ id: serial++, name: name, a: a, yes: yes, no: no, group: group, move: move }); next(); }); }
export const STOPPED = Object.assign(new Error("stopped"), { quiet: true });
// everything of a group ends at once
export function stopGroup(group) {
    queue = queue.filter(function (t) { if (t.group === group) { t.no(STOPPED); return false; } return true; });
    pool.slice().forEach(function (p) { if (p.now && p.now.group === group) { p.w.terminate(); pool = pool.filter(function (q) { return q !== p; }); const t = p.now; p.now = null; t.no(STOPPED); } });
    next();
}
export async function job(name, a, text) {
    const g = {}, t = setTimeout(function () { busy(text || T("Working..."), null, function () { stopGroup(g); }); }, 350);
    app.busy = true;
    try { return await run(name, a, g); } finally { clearTimeout(t); busy(); app.busy = false; }
}
app.job = job;

/*
    key on samples of get(rect) for the rectangle r; place = { x, y, W, H } is
    where the raster lies on the canvas. part(0..1) reports progress. Gives RGBA samples of r.
*/
export async function filterTo(key, p, r, get, max, place, group, part) {
    const f = FILTERS[key], q = Object.assign(defaults(key), p), reach = Math.min(1e9, Math.ceil(f.reach(q))), c = { fg: app.fg, bg: app.bg, W: place.W, H: place.H, seed: q.seed || 1 }, grainy = /rand\(c\.seed/.test(f.run.toString());
    const one = async function (b) {
        // the pixels around it are needed too, but not from far outside of the canvas
        const n = reach > 1e8 ? { x: Math.min(b.x, -place.x), y: Math.min(b.y, -place.y), w: 0, h: 0 } : grow(b, reach);
        if (reach > 1e8) { n.w = Math.max(b.x + b.w, place.W - place.x) - n.x; n.h = Math.max(b.y + b.h, place.H - place.y) - n.y; }
        const d = get(n), o = await run("filter", { key: key, p: q, c: Object.assign({}, c, { x0: n.x + place.x, y0: n.y + place.y, seed: grainy ? c.seed + b.y : c.seed }), s: { d: d, w: n.w, h: n.h, max: max } }, group, [d.buffer]);
        if (n.x === b.x && n.y === b.y && n.w === b.w && n.h === b.h) { return o; }
        const out = samples(max, b.w * b.h * 4);
        for (let y = 0; y < b.h; y++) { const s = ((y + b.y - n.y) * n.w + b.x - n.x) * 4; out.set(o.subarray(s, s + b.w * 4), y * b.w * 4); }
        return out;
    };
    const strips = reach < r.h / 3 && r.w * r.h > 300000 && f.group !== "Render" ? Math.min(N * 2, Math.ceil(r.w * r.h / 250000), Math.floor(r.h / Math.max(16, reach))) : 1;
    if (strips < 2) { if (part) { part(null); } return one(r); }
    const out = samples(max, r.w * r.h * 4), step = Math.ceil(r.h / strips), list = [];
    let done = 0;
    for (let y = 0; y < r.h; y += step) { const h = Math.min(step, r.h - y); list.push(one({ x: r.x, y: r.y + y, w: r.w, h: h }).then(function (o) { out.set(o, y * r.w * 4); done++; if (part) { part(done * step / r.h); } })); }
    await Promise.all(list);
    return out;
}
