/*
    Photo Studio - filters with a preview, the filter gallery, and the
    corrections and mixtures that work like them

    While a dialog is open only the part of the picture on the screen is worked
    out, in other threads; every change stops what the one before had started.
*/

import { app, T, now, commit, live, on, emit } from "../state.js";
import { el, form, dialog, busy, select, numField, slideRow, iconBtn, hold, check, toggles, well, radio } from "../ui.js";
import { viewBox } from "../stage.js";
import { FILTERS, defaults } from "../../core/filters.js";
import { shadowsDef, hdrDef, stats } from "../../core/tone.js";
import { colorRange } from "../../core/select.js";
import { lay } from "../../core/blend.js";
import { meet, union, grow, outer, samples, Raster } from "../../core/raster.js";
import { put, walk, newId, layer } from "../../core/model.js";
import { filterTo, stopGroup, run as task } from "../jobs.js";
import { modeList } from "./basic.js";
import { fail } from "../commands.js";
import { newPicture } from "../files.js";
import * as O from "../ops.js";

const last = {}, clone = function (o) { return JSON.parse(JSON.stringify(o)); };
const row = function (l) { return el("div.form-row", el("span.form-label", l), Array.from(arguments).slice(1)); };
const cut = function (d, r, b, max) { const o = samples(max, b.w * b.h * 4); for (let y = 0; y < b.h; y++) { const s = ((y + b.y - r.y) * r.w + b.x - r.x) * 4; o.set(d.subarray(s, s + b.w * 4), y * b.w * 4); } return o; };

/*
    One thing being worked on:
        { name, reach(p), make(rect, p, group, part) -> samples, p }
    make() gets rectangles of the target's raster.
*/
function filterWork(key) {
    const f = FILTERS[key];
    return { name: f.name, reach: f.reach, wide: f.group === "Render", bind: function (w) { return function (r, p, group, part) { return filterTo(key, p, r, function (q) { return O.readRGBA(w.t, q); }, w.t.max, { x: w.t.x, y: w.t.y, W: w.st.w, H: w.st.h }, group, part); }; } };
}
function toneWork(job, name, reach) {
    return { name: name, reach: reach, stay: true, bind: function (w) { return async function (r, p, group) { const n = Math.min(1e9, reach(p)), q = n > 1e8 ? w.r : n ? meet(grow(r, Math.ceil(n)), w.r) : r, d = O.readRGBA(w.t, q); return cut(await task(job, { d: d, w: q.w, h: q.h, max: w.t.max, p: p }, group, [d.buffer]), q, r, w.t.max); }; } };
}
// what the work touches: the target, and the part of it that can change
function begin(work, again) {
    const st = now(), t = O.target(st, { again: again }), w = { st: st, t: t, tab: app.tab, label: work.name }, canvas = { x: -t.x, y: -t.y, w: st.w, h: st.h };
    w.r = O.region(st, t, work.wide);
    if (!w.r) { O.stop("There are no pixels here to change."); }
    // what spreads needs room around the pixels
    w.room = function (p) { const n = work.reach(p); return st.sel || t.ch === 1 || !n || work.stay ? w.r : n > 1e8 ? union(w.r, canvas) : union(w.r, meet(grow(w.r, Math.ceil(n)), union(w.r, canvas))); };
    w.make = work.bind(w);
    w.set = function (r, d) { return t.set(O.mixIn(st, t, r, d)); };
    return w;
}
async function finish(w, p, ready) {
    const r = w.room(p), group = {};
    let said = false;
    if (!ready) { app.busy = true; }
    const say = function (part) { if (said) { busy(T(w.label) + "...", part === undefined ? null : part, function () { stopGroup(group); }); } }, timer = setTimeout(function () { said = true; say(null); }, 250);
    try {
        const d = ready || await w.make(r, p, group, say);
        if (app.tab !== w.tab || now() !== w.st) { return; }
        app.tab.fade = { st: w.st, label: w.label };
        commit(w.label, w.set(r, d));
    } catch (e) { fail(e); } finally { clearTimeout(timer); busy(); app.busy = false; }
}
/*
    Shows results while the settings change. Gives { fresh(p, show), end(), done(p) };
    drawn(rect, samples) hears of every finished part.
*/
function trial(w, work, drawn) {
    let group = null, timer = 0, was = null, have = null, showing = true;
    const spot = function (p) { const all = w.room(p); if (work.reach(p) > 1e8) { return all; } const v = outer(viewBox()), b = meet(grow({ x: v.x - w.t.x, y: v.y - w.t.y, w: v.w, h: v.h }, 32), all); return b; };
    const go = async function () {
        const p = was, mine = {};
        if (group) { stopGroup(group); }
        group = mine;
        const r = spot(p);
        if (!r) { live(null); return; }
        note.classList.add("run");
        try {
            const d = await w.make(r, clone2(p), mine, null);
            if (group !== mine) { return; }
            have = { r: r, d: d, p: JSON.stringify(p) };
            if (showing) { live(w.set(r, d)); }
            if (drawn) { drawn(r, d); }
        } catch (e) { if (!e.quiet) { fail(e); } } finally { if (group === mine) { group = null; note.classList.remove("run"); } }
    };
    const off = on("view", function () { if (was && showing) { const r = spot(was), h = have && have.r; if (r && (!h || r.x < h.x || r.y < h.y || r.x + r.w > h.x + h.w || r.y + r.h > h.y + h.h)) { clearTimeout(timer); timer = setTimeout(go, 160); } } }), note = el("div.f-run");
    return {
        note: note,
        fresh: function (p, show) {
            const same = was && have && have.p === JSON.stringify(p);
            was = p; showing = show;
            if (!show) { live(null); if (!drawn) { return; } } else if (same) { live(w.set(have.r, have.d)); return; }
            clearTimeout(timer); timer = setTimeout(go, 50);
        },
        end: function () { clearTimeout(timer); if (group) { stopGroup(group); } group = null; off(); live(null); },
        done: function (p) { const r = w.room(p), k = have && have.p === JSON.stringify(p) && have.r.x === r.x && have.r.y === r.y && have.r.w === r.w && have.r.h === r.h ? have.d : null; this.end(); return finish(w, p, k); }
    };
}
const clone2 = function (p) { return Object.assign({}, p); };

/* ---------- filters ---------- */

const bend = function (a) { const n = a[5] - a[4]; return n > 400 ? 3 : n > 150 ? 2 : 1; };
function fields(key, p) {
    return FILTERS[key].args.map(function (a) {
        const v = p[a[0]] === undefined ? a[3] : p[a[0]];
        if (a[2] === "pick") { return { key: a[0], label: T(a[1]) + ":", type: "pick", value: v, options: a[4].map(function (q) { return [q[0], T(q[1])]; }) }; }
        if (a[2] === "check") { return { key: a[0], label: T(a[1]), type: "check", value: v }; }
        if (a[2] === "angle") { return { key: a[0], label: T(a[1]) + ":", type: "angle", value: v, min: -360, max: 360, unit: "\u00B0" }; }
        if (a[2] === "kernel") { return { type: "node", node: kernel(v, function (k) { p[a[0]] = k; p.fresh(); }) }; }
        return { key: a[0], label: T(a[1]) + ":", type: "slide", value: v, min: a[4], max: a[5], unit: a[6] ? (/^(%|px|\u00B0)$/.test(a[6]) ? a[6] : T(a[6])) : "", digits: a[4] % 1 || a[3] % 1 || a[5] <= 20 && a[4] < 0.5 && a[4] > 0 ? 1 : 0, curve: bend(a) };
    });
}
function kernel(v, put1) { v = v.slice(); return el("div.f-kernel", v.map(function (n, i) { return el("input.field.num", { type: "text", value: n || "", onchange: function () { v[i] = Math.max(-999, Math.min(999, parseInt(this.value, 10) || 0)); this.value = v[i] || ""; put1(v.slice()); } }); })); }
export function filterDialog(key) {
    const f = FILTERS[key], again = function () { filterDialog(key); }, work = filterWork(key);
    if (!f.args.length) { app.lastFilter = { name: f.name, key: key, p: {} }; return finish(begin(work, again), {}); }
    const w = begin(work, again), p0 = Object.assign(defaults(key), last[key]), N = 210;
    // a small view of the result; hold it down to see the picture without the filter
    const cv = el("canvas", { width: N, height: N }), box = el("div.f-box", cv), zoomed = el("span", "100%");
    let mid = null, z = 1, orig = null, shown = null, extra = {}, own = null, small = null, timer = 0, now1 = null, over = app.sampler;
    const far = function (p) { return work.reach(p) > 1e8; };
    const area = function () { const n = Math.ceil(N / z), all = w.room(now1); mid = mid || { x: Math.min(w.st.w, w.st.w / 2) - w.t.x, y: w.st.h / 2 - w.t.y }; const x = Math.round(Math.max(all.x, Math.min(all.x + all.w - n, mid.x - n / 2))), y = Math.round(Math.max(all.y, Math.min(all.y + all.h - n, mid.y - n / 2))); return { x: x, y: y, w: n, h: n }; };
    const paint = function (d, r) { const c = el("canvas", { width: r.w, height: r.h }), im = new ImageData(r.w, r.h), k = 255 / w.t.max; for (let i = 0; i < d.length; i++) { im.data[i] = d[i] * k; } c.getContext("2d").putImageData(im, 0, 0); const g = cv.getContext("2d"); g.imageSmoothingEnabled = z < 1; for (let i = 0; i < N; i += 8) { for (let j = 0; j < N; j += 8) { g.fillStyle = (i + j) / 8 % 2 ? "#ccc" : "#fff"; g.fillRect(i, j, 8, 8); } } g.drawImage(c, 0, 0, r.w * z, r.h * z); };
    const peek = async function () {
        const r = area(), mine = {};
        orig = { r: r, d: O.readRGBA(w.t, r) };
        if (far(now1)) { if (own) { shown = { r: r, d: part(own.r, own.d, r) }; paint(shown.d, r); } return; }
        if (small) { stopGroup(small); }
        small = mine;
        try { const d = await w.make(r, clone2(now1), mine, null); if (small === mine) { shown = { r: r, d: d }; small = null; paint(d, r); } } catch (e) { if (!e.quiet) { fail(e); } }
    };
    const part = function (R, d, r) { const o = O.readRGBA(w.t, r); for (let y = 0; y < r.h; y++) { for (let x = 0; x < r.w; x++) { const X = x + r.x - R.x, Y = y + r.y - R.y; if (X >= 0 && Y >= 0 && X < R.w && Y < R.h) { const i = (y * r.w + x) * 4, j = (Y * R.w + X) * 4; for (let c = 0; c < 4; c++) { o[i + c] = d[j + c]; } } } } return o; };
    const go = trial(w, work, function (r, d) { own = { r: r, d: d }; if (far(now1)) { peek(); } });
    box.addEventListener("pointerdown", function (e) {
        const x0 = e.clientX, y0 = e.clientY, r = area(), m0 = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
        if (orig) { paint(orig.d, orig.r); }
        hold(function (ev) { mid = { x: m0.x - (ev.clientX - x0) / z, y: m0.y - (ev.clientY - y0) / z }; const a = area(); orig = { r: a, d: O.readRGBA(w.t, a) }; paint(orig.d, a); }, function () { peek(); });
    });
    const zoom = function (k) { z = Math.max(0.5, Math.min(8, z * k)); zoomed.textContent = z * 100 + "%"; peek(); };
    const center = FILTERS[key].args.some(function (a) { return a[0] === "cx"; });
    app.sampler = {
        id: "filter", cursor: center ? "move" : "crosshair", up: function () { },
        down: function (q) { this.move(q); },
        move: function (q) { if (center) { const c = [q.x / w.st.w * 100, q.y / w.st.h * 100]; ["cx", "cy"].forEach(function (k, i) { const a = FILTERS[key].args.find(function (z1) { return z1[0] === k; }), v = Math.round(Math.max(a[4], Math.min(a[5], c[i]))); d.values[k] = v; d.boxes[k].set(v); }); d.fresh(); } else { mid = { x: q.x - w.t.x, y: q.y - w.t.y }; clearTimeout(timer); timer = setTimeout(peek, 40); } }
    };
    extra.fresh = function () { d.fresh(); };
    const kern = {}, list = fields(key, Object.assign(kern, p0, extra));
    const all = function (v) { const o = Object.assign({}, p0, v); FILTERS[key].args.forEach(function (a) { if (a[2] === "kernel") { o[a[0]] = kern[a[0]]; } }); return o; };
    const d = form(T(f.name), [{ type: "node", node: el("div.f-look", box, el("div.f-zoom", iconBtn("minus", T("Zoom Out"), function () { zoom(0.5); }), zoomed, iconBtn("plus", T("Zoom In"), function () { zoom(2); }))) }].concat(list), function (v) { const p = all(v); last[key] = p; app.lastFilter = { name: f.name, key: key, p: p }; emit("tool"); go.done(p); }, {
        cls: "filter", foot: go.note, gone: function () { app.sampler = over; clearTimeout(timer); if (small) { stopGroup(small); } },
        preview: function (v, show, off) { if (off) { go.end(); return; } now1 = all(v); go.fresh(now1, show); clearTimeout(timer); timer = setTimeout(peek, 60); }
    });
    return d;
}
export function again(withDialog) {
    const f = app.lastFilter;
    if (!f) { return; }
    if (f.key === "gallery") { if (withDialog) { gallery(); } else { const work = chain(); return finish(begin(work, function () { again(false); }), { list: f.p }); } return; }
    if (withDialog && FILTERS[f.key].args.length) { filterDialog(f.key); return; }
    return finish(begin(filterWork(f.key), function () { again(false); }), f.p);
}

/* ---------- the filter gallery ---------- */

// several filters one after the other
function chain() {
    const of = function (p) { return p.list.filter(function (q) { return q.on; }); }, reach = function (p) { return of(p).reduce(function (n, q) { return n + FILTERS[q.key].reach(Object.assign(defaults(q.key), q.p)); }, 0); };
    return { name: "Filter Gallery", reach: reach, bind: function (w) { return async function (r, p, group) {
        const l = of(p);
        let left = reach(p), a = left > 1e8 ? w.room(p) : grow(r, left), d = O.readRGBA(w.t, a);
        // the lowest entry comes first
        for (let i = l.length - 1; i >= 0; i--) { const q = l[i], from = d, A = a; d = await filterTo(q.key, q.p, A, function (b) { return pad(from, A, b, w.t.max); }, w.t.max, { x: w.t.x, y: w.t.y, W: w.st.w, H: w.st.h }, group, null); }
        return cut(d, a, r, w.t.max);
    }; } };
}
// a part of samples that may reach over their edge, which is repeated
function pad(d, r, b, max) { if (b.x === r.x && b.y === r.y && b.w === r.w && b.h === r.h) { return d.slice(); } const o = samples(max, b.w * b.h * 4); for (let y = 0; y < b.h; y++) { const Y = Math.max(0, Math.min(r.h - 1, y + b.y - r.y)); for (let x = 0; x < b.w; x++) { const X = Math.max(0, Math.min(r.w - 1, x + b.x - r.x)), i = (y * b.w + x) * 4, j = (Y * r.w + X) * 4; o[i] = d[j]; o[i + 1] = d[j + 1]; o[i + 2] = d[j + 2]; o[i + 3] = d[j + 3]; } } return o; }
const IN_GALLERY = [["Artistic", null], ["Distort", ["ripple", "pinch", "sphere", "zigzag"]], ["Stylize", ["emboss", "edges", "diffuse", "solar", "wind", "extrude"]], ["Pixelate", ["crystal", "facet", "mezzo", "mosaic", "pointil", "halftone"]], ["Blur", ["gauss", "surface", "motion"]]];
export function gallery() {
    const work = chain(), w = begin(work, gallery), list = app.lastFilter && app.lastFilter.key === "gallery" ? clone(app.lastFilter.p) : last.gallery ? clone(last.gallery) : [{ key: "poster", on: true, p: defaults("poster") }];
    let at = 0, z = 1, mid = { x: w.st.w / 2 - w.t.x, y: w.st.h / 2 - w.t.y }, group = null, timer = 0;
    const cv = el("canvas"), view = el("div.fg-view", cv), tree = el("div.fg-tree"), side = el("div.fg-side"), stack = el("div.fg-stack"), zoomed = el("span");
    const area = function () { const all = w.room({ list: list }), W = view.clientWidth || 500, H = view.clientHeight || 460, a = Math.min(all.w, Math.ceil(W / z)), b = Math.min(all.h, Math.ceil(H / z)); return { x: Math.round(Math.max(all.x, Math.min(all.x + all.w - a, mid.x - a / 2))), y: Math.round(Math.max(all.y, Math.min(all.y + all.h - b, mid.y - b / 2))), w: a, h: b }; };
    const paint = function (d, r) { cv.width = r.w; cv.height = r.h; cv.style.width = r.w * z + "px"; cv.style.height = r.h * z + "px"; const im = new ImageData(r.w, r.h), k = 255 / w.t.max; for (let i = 0; i < d.length; i++) { im.data[i] = d[i] * k; } cv.getContext("2d").putImageData(im, 0, 0); zoomed.textContent = z * 100 + "%"; };
    const go = async function () { const mine = {}, r = area(); if (group) { stopGroup(group); } group = mine; view.classList.add("run"); try { const d = await w.make(r, { list: clone(list) }, mine); if (group === mine) { group = null; paint(d, r); view.classList.remove("run"); } } catch (e) { if (!e.quiet) { fail(e); } } }, fresh = function () { clearTimeout(timer); timer = setTimeout(go, 70); };
    view.addEventListener("pointerdown", function (e) { const x = e.clientX, y = e.clientY, r = area(), m = { x: r.x + r.w / 2, y: r.y + r.h / 2 }; hold(function (ev) { mid = { x: m.x - (ev.clientX - x) / z, y: m.y - (ev.clientY - y) / z }; const a = area(); paint(O.readRGBA(w.t, a), a); }, fresh); });
    view.addEventListener("wheel", function (e) { e.preventDefault(); zoom(e.deltaY < 0 ? 2 : 0.5); }, { passive: false });
    const zoom = function (k) { z = Math.max(0.125, Math.min(8, z * k)); fresh(); };
    const keys = function (g) { return g[1] || Object.keys(FILTERS).filter(function (k) { return FILTERS[k].group === g[0]; }); };
    // small pictures of what the filters do, from the picture itself
    const tiny = function () { const n = 72, r = area(), s = Math.min(r.w, r.h), o = new Uint8ClampedArray(n * n * 4), k = 255 / w.t.max, d = O.readRGBA(w.t, { x: r.x + (r.w - s >> 1), y: r.y + (r.h - s >> 1), w: s, h: s }); for (let y = 0; y < n; y++) { for (let x = 0; x < n; x++) { const j = ((y * s / n | 0) * s + (x * s / n | 0)) * 4, i = (y * n + x) * 4; for (let c = 0; c < 4; c++) { o[i + c] = d[j + c] * k; } } } return o; };
    const cell = function (k, src) { const c = el("canvas", { width: 72, height: 72 }); filterTo(k, null, { x: 0, y: 0, w: 72, h: 72 }, function (b) { return pad(src, { x: 0, y: 0, w: 72, h: 72 }, b, 255); }, 255, { x: 0, y: 0, W: 72, H: 72 }, w).then(function (d) { c.getContext("2d").putImageData(new ImageData(Uint8ClampedArray.from(d), 72, 72), 0, 0); }, function () { }); return el("button.fg-cell", { type: "button", onclick: function () { list[at] = { key: k, on: true, p: last[k] ? clone(last[k]) : defaults(k) }; build(); fresh(); } }, c, el("span", T(FILTERS[k].name))); };
    const cells = {};
    const branch = function (g, open, src) { const b = el("div.fg-cells"), h = el("button.fg-group", { type: "button", onclick: function () { if (b.firstChild) { b.classList.toggle("shut"); } else { fill(); } h.classList.toggle("open", !b.classList.contains("shut")); } }, T(g[0])), fill = function () { keys(g).forEach(function (k) { cells[k] = cell(k, src); b.appendChild(cells[k]); }); mark(); }; tree.append(h, b); if (open) { fill(); h.classList.add("open"); } };
    const mark = function () { Object.keys(cells).forEach(function (k) { cells[k].classList.toggle("on", !!list[at] && list[at].key === k); }); };
    const build = function () {
        const q = list[at];
        side.replaceChildren.apply(side, q ? [el("b", T(FILTERS[q.key].name))].concat(FILTERS[q.key].args.map(function (a) {
            const v = q.p[a[0]], set = function (x) { q.p[a[0]] = x; fresh(); };
            return a[2] === "pick" ? row(T(a[1]) + ":", select(a[4].map(function (z1) { return [z1[0], T(z1[1])]; }), v, set)) : a[2] === "check" ? check(T(a[1]), v, set) : a[2] === "angle" ? row(T(a[1]) + ":", numField({ value: v, min: -360, max: 360, unit: "\u00B0", put: set })) : slideRow({ label: T(a[1]), min: a[4], max: a[5], value: v, digits: a[4] % 1 ? 1 : 0, curve: bend(a), put: set });
        })) : []);
        stack.replaceChildren.apply(stack, list.map(function (z1, i) { return el("div.fg-item" + (i === at ? ".on" : ""), iconBtn("eye", T("Show or hide"), function () { z1.on = !z1.on; build(); fresh(); }, z1.on ? "" : "dim"), el("button.grow", { type: "button", onclick: function () { at = i; build(); } }, T(FILTERS[z1.key].name))); }));
        mark();
    };
    const d = dialog({
        title: T("Filter Gallery"), cls: "gallery", clear: false,
        body: el("div.fg", el("div.fg-left", view, el("div.f-zoom", iconBtn("minus", T("Zoom Out"), function () { zoom(0.5); }), zoomed, iconBtn("plus", T("Zoom In"), function () { zoom(2); }))), tree, el("div.fg-right", side, el("div.grow"), stack, el("div.prop-foot", iconBtn("newitem", T("New effect layer"), function () { list.splice(at, 0, clone(list[at] || { key: "poster", on: true, p: defaults("poster") })); build(); fresh(); }), iconBtn("trash", T("Delete effect layer"), function () { if (list.length > 1) { list.splice(at, 1); at = Math.min(at, list.length - 1); build(); fresh(); } })))),
        gone: function () { clearTimeout(timer); if (group) { stopGroup(group); } stopGroup(w); },
        buttons: [{ label: T("OK"), main: true, run: function () { last.gallery = clone(list); app.lastFilter = { name: "Filter Gallery", key: "gallery", p: clone(list) }; finish(w, { list: list }); return true; } }, { label: T("Cancel"), cancel: true }]
    });
    const src = tiny();
    IN_GALLERY.forEach(function (g, i) { branch(g, !i, src); });
    build(); go();
    return d;
}

/* ---------- Fade ---------- */

export function fadeDialog() {
    const f = app.tab.fade, after = now(), a = O.target(after, { hidden: true }), b = O.target(f.st, { hidden: true }), r = union(shift(a.r.bounds(), a), shift(b.r.bounds(), b));
    if (!r) { return; }
    const plain = put(f.st, { sel: null }), at = { x: r.x - b.x, y: r.y - b.y, w: r.w, h: r.h }, d = O.readRGBA(a, { x: r.x - a.x, y: r.y - a.y, w: r.w, h: r.h });
    const made = function (v) { const q = O.mixIn(plain, b, at, d, { op: v.op / 100, mode: v.mode }); return a.set(a.x === b.x && a.y === b.y ? q : q.shifted(b.x - a.x, b.y - a.y), after); };
    form(T("Fade"), [{ key: "op", label: T("Opacity:"), type: "slide", value: 100, min: 0, max: 100, unit: "%" }, { key: "mode", label: T("Mode:"), type: "pick", value: "norm", options: modeList() }], function (v) { live(null); if (v.op < 100 || v.mode !== "norm") { const s = made(v), t = app.tab; commit("Fade " + f.label, s); t.fade = null; } }, { preview: function (v, show, off) { live(show && !off ? made(v) : null); } });
}
const shift = function (r, t) { return r && { x: r.x + t.x, y: r.y + t.y, w: r.w, h: r.h }; };

/* ---------- corrections that look around ---------- */

const S = function (key, label, value, min, max, unit, digits) { return { key: key, label: T(label), type: "slide", value: value, min: min, max: max, unit: unit === undefined ? "%" : unit, digits: digits || 0, curve: max > 400 ? 3 : 1 }; };
function tone(work, list, key, def, own) {
    const w = begin(work, own), go = trial(w, work), p0 = Object.assign(def, last[key]);
    list = list(p0);
    return form(T(work.name), list, function (v) { last[key] = Object.assign({}, v); go.done(Object.assign({}, p0, v)); }, { foot: go.note, preview: function (v, show, off) { if (off) { go.end(); } else { go.fresh(Object.assign({}, p0, v), show); } } });
}
const head = function (t) { return { type: "node", node: el("div.f-head", T(t)) }; };
export function shadowsDialog() {
    tone(toneWork("shadows", "Shadows/Highlights", function (p) { return Math.max(p.sa ? p.sr : 0, p.ha ? p.hr : 0) * 1.6 + 2; }), function (p) { return [head("Shadows"), S("sa", "Amount:", p.sa, 0, 100), S("st", "Tonal Width:", p.st, 0, 100), S("sr", "Radius:", p.sr, 0, 2500, "px"), head("Highlights"), S("ha", "Amount:", p.ha, 0, 100), S("ht", "Tonal Width:", p.ht, 0, 100), S("hr", "Radius:", p.hr, 0, 2500, "px"), head("Adjustments"), S("color", "Color Correction:", p.color, -100, 100, ""), S("mid", "Midtone Contrast:", p.mid, -100, 100, "")]; }, "shadows", shadowsDef(), shadowsDialog);
}
export function hdrDialog() {
    tone(toneWork("hdr", "HDR Toning", function () { return 1e9; }), function (p) { return [head("Edge Glow"), S("r", "Radius:", p.r, 1, 500, "px"), S("s", "Strength:", p.s, 0.1, 4, "", 2), head("Tone and Detail"), S("g", "Gamma:", p.g, 0.1, 3, "", 2), S("e", "Exposure:", p.e, -5, 5, "", 2), S("detail", "Detail:", p.detail, -100, 300), head("Advanced"), S("sh", "Shadow:", p.sh, -100, 100), S("hi", "Highlight:", p.hi, -100, 100), S("vib", "Vibrance:", p.vib, -100, 100), S("sat", "Saturation:", p.sat, -100, 100)]; }, "hdr", hdrDef(), hdrDialog);
}
// a thinned out picture of a document or a layer, for its statistics
function thin(st, id) { let L = 0; while ((st.w >> L) > 500 || (st.h >> L) > 500) { L++; } const w = Math.max(1, st.w >> L), h = Math.max(1, st.h >> L); return O.picture(st, { x: 0, y: 0, w: w, h: h }, Object.assign({ level: L, max: 255 }, id ? { layers: [id] } : null)); }
const layerList = function (st) { const l = [[0, T("Merged")]]; walk(st.layers, function (q) { if (q.kind !== "adjust" && q.kind !== "group") { l.push([q.id, q.name]); } return true; }); return [l[0]].concat(l.slice(1).reverse()); };
export function matchDialog() {
    const work = toneWork("match", "Match Color", function () { return 0; }), w = begin(work, matchDialog), go = trial(w, work), d0 = O.readRGBA(w.t, w.r), a = stats(d0, w.t.max), tabs = [[0, T("None")]].concat(app.tabs.map(function (t) { return [t.id, t.file.name]; }));
    let from = null, layerId = 0, b = null;
    const ls = select([[0, T("Merged")]], 0, function (v) { layerId = v; read(); d.fresh(); }), read = function () { b = from ? stats(thin(from === app.tab ? w.st : from.hist.st, layerId), 255) : null; };
    const src = select(tabs, 0, function (v) { from = app.tabs.find(function (t) { return t.id === v; }) || null; layerId = 0; ls.fill(from ? layerList(from.hist.st) : [[0, T("Merged")]]); ls.set(0); read(); d.fresh(); });
    const all = function (v) { return Object.assign({ a: b || v.neutral ? a : null, b: b || (v.neutral ? a : null) }, v); };
    const d = form(T("Match Color"), [head("Image Options"), S("lum", "Luminance", 100, 1, 200, ""), S("int", "Color Intensity", 100, 1, 200, ""), S("fade", "Fade", 0, 0, 100, ""), { key: "neutral", label: T("Neutralize"), type: "check", value: false }, head("Image Statistics"), { type: "node", node: row(T("Source:"), src) }, { type: "node", node: row(T("Layer:"), ls) }], function (v) { go.done(all(v)); }, { foot: go.note, preview: function (v, show, off) { if (off) { go.end(); } else { go.fresh(all(v), show); } } });
}
export function replaceDialog() {
    const work = toneWork("replace", "Replace Color", function () { return 0; }), w = begin(work, replaceDialog), go = trial(w, work), k = Math.min(1, 250 / Math.max(w.r.w, w.r.h)), W = Math.max(1, Math.round(w.r.w * k)), H = Math.max(1, Math.round(w.r.h * k)), mini = new Uint8ClampedArray(W * H * 4), q = 255 / w.t.max, cv = el("canvas", { width: W, height: H });
    for (let y = 0; y < H; y++) { const line = O.readRGBA(w.t, { x: w.r.x, y: w.r.y + Math.floor(y / k), w: w.r.w, h: 1 }); for (let x = 0; x < W; x++) { const s = Math.floor(x / k) * 4, i = (y * W + x) * 4; for (let c = 0; c < 4; c++) { mini[i + c] = line[s + c] * q; } } }
    let colors = [app.fg], mode = "new", show1 = "sel", fz = 40;
    const over = app.sampler, target = well(app.fg, function () { }, T("Color"));
    const draw = function () { const g = cv.getContext("2d"), im = g.createImageData(W, H); if (show1 === "sel") { const m = colorRange(mini, W, H, { kind: "sampled", colors: colors, fuzz: fz }); for (let i = 0; i < m.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = m[i]; im.data[i * 4 + 3] = 255; } } else { im.data.set(mini); } g.putImageData(im, 0, 0); target.set(colors[0]); };
    const take = function (c, e) { const m = e.shiftKey ? "add" : e.altKey ? "sub" : mode; if (m === "add") { colors.push(c); } else if (m === "sub") { const l = colors.filter(function (z) { return Math.hypot(z[0] - c[0], z[1] - c[1], z[2] - c[2]) > fz * 0.7; }); colors = l.length ? l : colors; } else { colors = [c]; } draw(); d.fresh(); };
    cv.addEventListener("pointerdown", function (e) { const r = cv.getBoundingClientRect(), i = (Math.min(H - 1, (e.clientY - r.top) / r.height * H | 0) * W + Math.min(W - 1, (e.clientX - r.left) / r.width * W | 0)) * 4; take([mini[i], mini[i + 1], mini[i + 2]], e); });
    app.sampler = { id: "range", cursor: "icon:eyedropper,2,21", move: function () { }, up: function () { }, down: function (p, e) { const c = w.t.r.pixel(Math.floor(p.x) - w.t.x, Math.floor(p.y) - w.t.y); if (w.t.ch === 4 && c[3]) { take([c[0] * q, c[1] * q, c[2] * q], e); } } };
    const all = function (v) { return { h: v.h, s: v.s, l: v.l, fuzz: v.fuzz, colors: colors.slice() }; };
    const d = form(T("Replace Color"), [head("Selection"), { type: "node", node: el("div.form-line", toggles([["new", "eyedropper", T("Eyedropper")], ["add", "pickadd", T("Add to Sample")], ["sub", "picksub", T("Subtract from Sample")]], mode, function (v) { mode = v; }), target) }, S("fuzz", "Fuzziness:", fz, 0, 200, ""), { type: "node", node: el("div.range-box", cv) }, { type: "node", node: radio("repshow", [["sel", T("Selection")], ["img", T("Image")]], show1, function (v) { show1 = v; draw(); }) }, head("Replacement"), S("h", "Hue:", 0, -180, 180, ""), S("s", "Saturation:", 0, -100, 100, ""), S("l", "Lightness:", 0, -100, 100, "")], function (v) { go.done(all(v)); }, { foot: go.note, gone: function () { app.sampler = over; }, preview: function (v, show, off) { if (off) { go.end(); return; } if (v.fuzz !== fz) { fz = v.fuzz; draw(); } go.fresh(all(v), show); } });
    draw();
}

/* ---------- Apply Image and Calculations ---------- */

const CH = [["rgb", "RGB"], ["r", "Red"], ["g", "Green"], ["b", "Blue"], ["gray", "Gray"], ["a", "Transparency"]];
// the fields that pick a document, a layer and a channel; .get(rect) gives RGBA samples of the present depth
function source(st0, grey) {
    const o = { tab: app.tab, layer: 0, ch: grey ? "gray" : "rgb", inv: false }, list = app.tabs.filter(function (t) { const s = t.hist.st; return s.w === st0.w && s.h === st0.h; });
    let changed = function () { };
    const st = function () { return o.tab === app.tab ? st0 : o.tab.hist.st; }, ls = select(layerList(st0), 0, function (v) { o.layer = v; changed(); }), chans = function () { return CH.filter(function (c) { return !(grey && c[0] === "rgb"); }).map(function (c) { return [c[0], T(c[1])]; }).concat(st().channels.map(function (c) { return ["c" + c.id, c.name]; }), st0.sel && o.tab === app.tab ? [["sel", T("Selection")]] : []); }, cs = select(chans(), o.ch, function (v) { o.ch = v; changed(); });
    const ds = select(list.map(function (t) { return [t.id, t.file.name]; }), app.tab.id, function (v) { o.tab = app.tabs.find(function (t) { return t.id === v; }); o.layer = 0; ls.fill(layerList(st())); ls.set(0); cs.fill(chans()); if (!chans().some(function (c) { return c[0] === o.ch; })) { o.ch = grey ? "gray" : "rgb"; } cs.set(o.ch); changed(); });
    return {
        rows: el("div.form", row(T("Source:"), ds), row(T("Layer:"), ls), row(T("Channel:"), cs, check(T("Invert"), false, function (v) { o.inv = v; changed(); }))), on: function (fn) { changed = fn; },
        get: function (max) {
            const s = st(), r = { x: 0, y: 0, w: s.w, h: s.h }, c = o.ch, own = c[0] === "c" ? s.channels.find(function (q) { return "c" + q.id === c; }).r : c === "sel" ? s.sel : null, d = own ? null : O.picture(s, r, Object.assign({ max: max }, o.layer ? { layers: [o.layer] } : null)), out = d || samples(max, r.w * r.h * 4), k = max / 255;
            if (own) { const m = own.readRect(0, 0, r.w, r.h); for (let i = 0; i < m.length; i++) { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = m[i] * k; out[i * 4 + 3] = max; } }
            if (!own && c !== "rgb") { const j = { r: 0, g: 1, b: 2, a: 3 }[c]; for (let i = 0; i < out.length; i += 4) { const v = j === undefined ? 0.3 * out[i] + 0.59 * out[i + 1] + 0.11 * out[i + 2] : out[i + j]; out[i] = out[i + 1] = out[i + 2] = v; if (j === 3) { out[i + 3] = max; } } }
            if (o.inv) { for (let i = 0; i < out.length; i += 4) { out[i] = max - out[i]; out[i + 1] = max - out[i + 1]; out[i + 2] = max - out[i + 2]; } }
            return out;
        }
    };
}
export function applyImageDialog() {
    const st = now(), t = O.target(st, { again: applyImageDialog }), s = source(st), r = { x: -t.x, y: -t.y, w: st.w, h: st.h };
    let src = null, d = null;
    const made = function (v) { src = src || s.get(t.max); return t.set(O.mixIn(st, Object.assign({}, t, { lock: t.lock || v.keep }), r, src, { op: v.op / 100, mode: v.mode, over: true })); };
    s.on(function () { src = null; if (d) { d.fresh(); } });
    d = form(T("Apply Image"), [{ type: "node", node: s.rows }, { key: "mode", label: T("Blending:"), type: "pick", value: "mul ", options: modeList() }, S("op", "Opacity:", 100, 1, 100), { key: "keep", label: T("Preserve Transparency"), type: "check", value: false }], function (v) { live(null); const n = made(v); app.tab.fade = { st: st, label: "Apply Image" }; commit("Apply Image", n); }, { preview: function (v, show, off) { live(show && !off ? made(v) : null); } });
}
export function calculationsDialog() {
    const st = now(), a = source(st, true), b = source(st, true);
    let A = null, B = null, d = null;
    const mix = function (v) { A = A || a.get(255); B = B || b.get(255); const o = B.slice(), op = v.op / 100, m = new Uint8ClampedArray(st.w * st.h); for (let i = 3; i < o.length; i += 4) { o[i] = 255; } lay(o, 255, A, function () { return op; }, v.mode, true); for (let i = 0; i < m.length; i++) { m[i] = o[i * 4]; } return Raster.fromRect(1, 255, 0, 0, st.w, st.h, m); };
    const grey = function (m) { const g = m.readRect(0, 0, st.w, st.h), px = new Uint8ClampedArray(g.length * 4); for (let i = 0; i < g.length; i++) { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = g[i]; px[i * 4 + 3] = 255; } return px; };
    a.on(function () { A = null; d.fresh(); }); b.on(function () { B = null; d.fresh(); });
    d = form(T("Calculations"), [head("Source 1"), { type: "node", node: a.rows }, head("Source 2"), { type: "node", node: b.rows }, { key: "mode", label: T("Blending:"), type: "pick", value: "mul ", options: modeList() }, S("op", "Opacity:", 100, 1, 100), { key: "to", label: T("Result:"), type: "pick", value: "ch", options: [["ch", T("New Channel")], ["doc", T("New Document")], ["sel", T("Selection")]] }], function (v) {
        live(null);
        const m = mix(v);
        if (v.to === "sel") { commit("Calculations", put(st, { sel: m.bounds() ? m : null })); return; }
        if (v.to === "ch") { const c = { id: newId(), name: T("Alpha %1", st.channels.length + 1), r: m, color: [255, 0, 0], a: 0.5 }; commit("Calculations", put(st, { channels: st.channels.concat([c]), target: c.id })); return; }
        newPicture({ w: st.w, h: st.h, max: 255, d: grey(m), gray: true, dpi: st.dpi }, T("Calculations"));
    }, { preview: function (v, show, off) { live(show && !off ? put(st, { sel: null, layers: [layer("pixel", { r: Raster.fromRect(4, 255, 0, 0, st.w, st.h, grey(mix(v))).toMax(st.max) })] }) : null); } });
}
