/*
    Photo Studio - retouching: stamps, healing, Patch, Content-Aware Move,
    Red Eye, blur, sharpen, smudge, dodge, burn and sponge
*/

import { app, T, now, live, commit, opt, tabOf, emit } from "../state.js";
import { tool } from "../bars.js";
import { stage, toScreen, redraw } from "../stage.js";
import { num, yes, mode, choice, kinds, noLines } from "./kit.js";
import { brushButton } from "../brushes.js";
import { paintTool, strengths } from "./paint.js";
import { compose, dab } from "../../core/brush.js";
import { Raster, meet, grow, samples } from "../../core/raster.js";
import { put, lead } from "../../core/model.js";
import { fill, heal, redEye } from "../../core/heal.js";
import { signed } from "../../core/blur.js";
import * as S from "../../core/select.js";
import { runFilter } from "../../core/filters.js";
import { patternPick } from "../dialogs/basic.js";
import { fail, run } from "../commands.js";
import { menu as selMenu } from "./select.js";
import * as O from "../ops.js";

const noAlt = function (k) { return k.ctrl ? "move" : null; };
const pixels = function (s) { if (s.t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } };

/* ---------- where the stamp and the healing brush take from ---------- */

/*
    app.clone = { at, list: [{ tab, x, y, w, h, angle, flipX, flipY } * 5], show, op, clip, auto, inv }
    Shared with the Clone Source panel.
*/
const blank = function () { return { tab: null, x: 0, y: 0, w: 100, h: 100, angle: 0, flipX: false, flipY: false, off: null }; };
app.clone = { at: 0, list: [blank(), blank(), blank(), blank(), blank()], show: true, op: 100, clip: true, auto: true, inv: false };
export const src = function () { return app.clone.list[app.clone.at]; };
function setSource(p) { const c = src(); c.tab = app.tab.id; c.x = p.x; c.y = p.y; c.off = null; stage.hud = [T("Source point set")]; setTimeout(noLines, 700); emit("clone"); }
// the picture the source is read from
function pictureOf(st, kind) {
    const b = O.canvasBox(st), l = lead(st);
    if (kind === "cur") { return l.r && l.kind === "pixel" ? { r: l.r, x: l.x, y: l.y } : { r: O.merged(st, b, { layers: [l] }), x: 0, y: 0 }; }
    if (kind === "below") { const i = st.layers.findIndex(function (q) { return q.id === l.id || (q.kids && has(q, l.id)); }); return { r: O.merged(put(st, { layers: st.layers.slice(0, i + 1) }), b), x: 0, y: 0 }; }
    return { r: O.merged(st, b), x: 0, y: 0 };
}
function has(g, id) { return g.kids.some(function (k) { return k.id === id || (k.kids && has(k, id)); }); }
/*
    Starts a stroke that copies from the source: gives read(x, y, w, h) in
    pixels of the target layer, from the place, size and turn that are set.
*/
function reader(s, p, o) {
    const c = src(), tab = c.tab !== null && tabOf(c.tab);
    if (!tab) { O.stop("Hold down Alt and click to choose a source point first."); }
    const same = tab === app.tab, st = same ? s.st : tab.hist.st, pic = same && s.t.ch === 1 ? { r: s.t.r, x: s.t.x, y: s.t.y } : pictureOf(st, o.samp || "cur");
    if (pic.r.max !== s.t.max) { pic.r = pic.r.toMax(s.t.max); }
    // aligned: the distance stays the same from stroke to stroke
    const first = !c.off || !o.align;
    if (first) { c.off = { px: p.x, py: p.y }; }
    const f = c.off, a = c.angle * Math.PI / 180, co = Math.cos(a), si = Math.sin(a), kx = (c.flipX ? -1 : 1) * c.w / 100, ky = (c.flipY ? -1 : 1) * c.h / 100, plain = kx === 1 && ky === 1 && !a;
    const back = function (x, y) { const dx = x - f.px, dy = y - f.py; return plain ? [c.x + dx, c.y + dy] : [c.x + (dx * co + dy * si) / kx, c.y + (dy * co - dx * si) / ky]; };
    s.from = back;
    const ox = Math.round(c.x - f.px), oy = Math.round(c.y - f.py), ch = pic.r.ch;
    const read = function (x, y, w, h) {
        if (plain) { return pic.r.readRect(x + s.t.x + ox - pic.x, y + s.t.y + oy - pic.y, w, h); }
        const e = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].map(function (q) { return back(q[0] + s.t.x, q[1] + s.t.y); }), x0 = Math.floor(Math.min(e[0][0], e[1][0], e[2][0], e[3][0])) - 2, y0 = Math.floor(Math.min(e[0][1], e[1][1], e[2][1], e[3][1])) - 2, W = Math.ceil(Math.max(e[0][0], e[1][0], e[2][0], e[3][0])) + 3 - x0, H = Math.ceil(Math.max(e[0][1], e[1][1], e[2][1], e[3][1])) + 3 - y0;
        const d = pic.r.readRect(x0 - pic.x, y0 - pic.y, W, H), n = samples(s.t.max, w * h * ch);
        for (let j = 0, i = 0; j < h; j++) { for (let k = 0; k < w; k++, i += ch) { const q = back(x + k + 0.5 + s.t.x, y + j + 0.5 + s.t.y), u = q[0] - x0 - 0.5, v = q[1] - y0 - 0.5, iu = Math.max(0, Math.min(W - 2, u | 0)), iv = Math.max(0, Math.min(H - 2, v | 0)), fu = u - iu, fv = v - iv, A = (iv * W + iu) * ch, B = A + ch, C = A + W * ch, D = C + ch, wa = (1 - fu) * (1 - fv), wb = fu * (1 - fv), wc = (1 - fu) * fv, wd = fu * fv; if (ch === 1) { n[i] = d[A] * wa + d[B] * wb + d[C] * wc + d[D] * wd; continue; } const a0 = d[A + 3] * wa, a1 = d[B + 3] * wb, a2 = d[C + 3] * wc, a3 = d[D + 3] * wd, t = a0 + a1 + a2 + a3; if (t) { for (let z = 0; z < 3; z++) { n[i + z] = (d[A + z] * a0 + d[B + z] * a1 + d[C + z] * a2 + d[D + z] * a3) / t; } n[i + 3] = t; } } }
        return n;
    };
    return read;
}
// a cross where it is read, and the picture under the brush
let over = null;
function cloneMarks(get) {
    return {
        temp: noAlt, cursor: "none",
        draw: function (c, s) {
            const m = stage.mouse, q = src();
            if (over) { const a = s(over[0], over[1]); [["rgba(0,0,0,.6)", 3], ["#fff", 1]].forEach(function (k) { c.strokeStyle = k[0]; c.lineWidth = k[1]; c.beginPath(); c.moveTo(a[0] - 7, a[1]); c.lineTo(a[0] + 7, a[1]); c.moveTo(a[0], a[1] - 7); c.lineTo(a[0], a[1] + 7); c.stroke(); }); return; }
            if (!m || !m.inside || stage.keys.alt || !app.clone.show || q.tab === null || stage.sizing) { return; }
            const tip = ghost(get(), m);
            if (!tip) { return; }
            const a = s(m.x - tip.w / 2, m.y - tip.h / 2), b = s(m.x + tip.w / 2, m.y + tip.h / 2);
            c.save(); c.globalAlpha = app.clone.op / 100; c.imageSmoothingEnabled = app.tab.view.z < 2;
            if (!app.tab.view.turn) { c.drawImage(tip.c, a[0], a[1], b[0] - a[0], b[1] - a[1]); }
            c.restore();
        }
    };
}
// a small picture of what would be copied here
let gh = null;
function ghost(o, m) {
    const q = src(), tab = tabOf(q.tab), size = Math.min(400, Math.max(2, Math.ceil(o.b.size)));
    if (!tab || o.b.size > 1500) { return null; }
    const st = tab === app.tab ? now() : tab.hist.st, f = q.off && o.align ? [m.x - q.off.px, m.y - q.off.py] : [0, 0], a = q.angle * Math.PI / 180, kx = (q.flipX ? -1 : 1) * q.w / 100, ky = (q.flipY ? -1 : 1) * q.h / 100, cx = q.x + (f[0] * Math.cos(a) + f[1] * Math.sin(a)) / kx, cy = q.y + (f[1] * Math.cos(a) - f[0] * Math.sin(a)) / ky, key = [st.id || 0, Math.round(cx), Math.round(cy), size, o.b.hard, q.w, q.h, q.angle, q.flipX, q.flipY, o.samp].join();
    if (gh && gh.key === key && gh.st === st) { return gh; }
    const span = Math.ceil(o.b.size / Math.min(Math.abs(kx), Math.abs(ky))), n = Math.min(size, span), box = { x: Math.round(cx - span / 2), y: Math.round(cy - span / 2), w: span, h: span };
    let d;
    try { d = O.look8(st, box, o.samp !== "cur"); } catch (e) { return null; }
    const c = document.createElement("canvas"), t = document.createElement("canvas");
    t.width = t.height = span; c.width = c.height = n;
    t.getContext("2d").putImageData(new ImageData(d instanceof Uint8ClampedArray ? d : Uint8ClampedArray.from(d), span, span), 0, 0);
    const g = c.getContext("2d"), rad = g.createRadialGradient(n / 2, n / 2, n / 2 * Math.min(0.97, o.b.hard / 100), n / 2, n / 2, n / 2);
    g.save(); g.translate(n / 2, n / 2); g.rotate(a); g.scale(kx, ky); const z = n / o.b.size; g.scale(z, z); g.drawImage(t, -span / 2, -span / 2); g.restore();
    rad.addColorStop(0, "#000"); rad.addColorStop(1, "transparent");
    g.globalCompositeOperation = "destination-in"; g.fillStyle = rad; g.beginPath(); g.arc(n / 2, n / 2, n / 2, 0, 7); g.fill();
    gh = { key: key, st: st, c: c, w: o.b.size, h: o.b.size };
    return gh;
}
const SAMPLE = [["cur", "Current Layer"], ["below", "Current & Below"], ["all", "All Layers"]];
const follow = function (t) { const down = t.down, move = t.move, up = t.up, ab = t.abort; t.down = function (p, e) { down.call(t, p, e); mark(t, p); }; t.move = function (p, e, l) { move.call(t, p, e, l); mark(t, p); }; t.up = function (p, e) { over = null; up.call(t, p, e); }; t.abort = function () { over = null; ab.call(t); }; };
let cur = null;
function mark(t, p) { over = cur && cur.from ? cur.from(p.x, p.y) : null; redraw("over"); }

const stampTool = paintTool("stamp", {
    name: "Clone Stamp Tool", icon: "stamp", def: { align: true, samp: "cur", b0: { size: 21, hard: 0 } }, hint: "Alt+click chooses where to copy from, then paint.",
    ready: function (p) { cur = null; if (p.alt) { setSource(p); return false; } },
    begin: function (s, p) { s.read = reader(s, p, s.o); cur = s; }, over: function (s) { return { src: s.read, color: null }; },
    more: cloneMarks(function () { return stampTool.opts(); }), pick: false,
    bar: function (b, get) { brushButton(b); b.sep(); mode(b, get); b.sep(); strengths(b, get); b.sep(); yes(b, get, "align", "Aligned"); choice(b, get, "samp", "Sample:", SAMPLE); }
});
follow(stampTool);

paintTool("patstamp", {
    name: "Pattern Stamp Tool", icon: "patstamp", def: { align: true, soft: false, b0: { size: 21, hard: 0 } }, hint: "Paints with a pattern.",
    begin: function (s, p) { const q = app.patterns.find(function (v) { return v.id === s.o.pat; }) || app.patterns[0]; if (!q) { O.stop("There are no patterns."); } s.pat = q; s.org = s.o.align ? [0, 0] : [Math.floor(p.x - q.w / 2), Math.floor(p.y - q.h / 2)]; },
    over: function (s) { const q = s.pat, k = s.t.max > 255 ? 257 : 1; return { color: null, src: function (x, y, w, h) { const ch = s.t.ch, o = samples(s.t.max, w * h * ch); for (let j = 0, i = 0; j < h; j++) { const v = (((y + j + s.t.y - s.org[1]) % q.h) + q.h) % q.h; for (let e = 0; e < w; e++, i += ch) { const u = (((x + e + s.t.x - s.org[0]) % q.w) + q.w) % q.w, z = (v * q.w + u) * 4; if (ch === 1) { o[i] = 0.3 * q.d[z] + 0.59 * q.d[z + 1] + 0.11 * q.d[z + 2]; } else { o[i] = q.d[z] * k; o[i + 1] = q.d[z + 1] * k; o[i + 2] = q.d[z + 2] * k; o[i + 3] = q.d[z + 3] * k; } } } return o; } }; },
    bar: function (b, get) { brushButton(b); b.sep(); mode(b, get); b.sep(); strengths(b, get); b.sep(); b.add(patternPick(app.patterns.find(function (v) { return v.id === get().pat; }), function (v) { get().pat = v.id; })); yes(b, get, "align", "Aligned"); }
});

/* ---------- healing ---------- */

// the painted place is mended once the button is let go
const HEAL = [["norm", "Normal"], ["replace", "Replace"], ["mul ", "Multiply"], ["scrn", "Screen"], ["dark", "Darken"], ["lite", "Lighten"], ["colr", "Color"], ["lum ", "Luminosity"]];
function around(s) { const q = O.canvasBox(s.st), c = { x: -s.t.x, y: -s.t.y, w: q.w, h: q.h }; return s.box && meet(s.box, c) ? { box: meet(s.box, c), all: c } : null; }
function maskOf(s, r) { const m = s.stroke.buf.readRect(r.x, r.y, r.w, r.h), sel = s.over.sel ? s.over.sel.readRect(r.x + s.t.x, r.y + s.t.y, r.w, r.h) : null, o = new Uint8ClampedArray(m.length); for (let i = 0; i < m.length; i++) { o[i] = m[i] / 257 * (sel ? sel[i] / 255 : 1); } return o; }
function putBack(s, r, d, m, name, how) {
    let t = s.t.r.edit();
    if (how && how !== "norm" && how !== "replace") { const buf = Raster.fromRect(1, 65535, r.x, r.y, r.w, r.h, Uint16Array.from(m, function (v) { return v * 257; })); t = compose(s.base, s.base, buf, r, { mode: how, lock: true, dx: 0, dy: 0, src: function (x, y, w, h) { const o = samples(s.t.max, w * h * 4); for (let j = 0; j < h; j++) { const p = ((y - r.y + j) * r.w + x - r.x) * 4; o.set(d.subarray(p, p + w * 4), j * w * 4); } return o; } }); } else { t.writeRect(r.x, r.y, r.w, r.h, d); }
    app.tab.fade = { st: s.st, label: name };
    commit(name, s.t.set(t));
}
const ink = function () { return { color: [90, 90, 90], op: 0.55, mode: "norm" }; };
paintTool("spotheal", {
    name: "Spot Healing Brush Tool", icon: "spotheal", hasFlow: false, def: { type: "aware", every: false, b0: { size: 19, hard: 80, space: 25 } }, hint: "Paint over spots and scratches; they are replaced with what is around them.",
    begin: pixels, over: ink,
    done: function (s) {
        const a = around(s);
        if (!a) { live(null); return; }
        const b = a.box, pad = Math.max(40, Math.round(Math.max(b.w, b.h) * (s.o.type === "aware" ? 1.4 : 0.9)));
        const r = meet(grow(b, Math.min(700, pad)), a.all), d = s.o.every ? O.merged(s.st, { x: r.x + s.t.x, y: r.y + s.t.y, w: r.w, h: r.h }).readRect(r.x + s.t.x, r.y + s.t.y, r.w, r.h) : s.t.r.readRect(r.x, r.y, r.w, r.h), m = maskOf(s, r);
        const send = s.o.type === "near" ? Promise.resolve(nearest(d, m, r, s.t.max)) : app.job("makeUp", { d: d, w: r.w, h: r.h, mask: Uint8Array.from(m), max: s.t.max, seed: 3 }, T("Healing..."));
        send.then(function (o) { putBack(s, r, o, m, "Spot Healing Brush", s.o.mode); }).catch(function (e) { live(null); fail(e); });
    },
    more: { temp: noAlt },
    bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "mode", "Mode:", HEAL); b.sep(); choice(b, get, "type", "Type:", [["near", "Proximity Match"], ["aware", "Content-Aware"]]); b.sep(); yes(b, get, "every", "Sample All Layers"); }
});
// a piece from beside the spot that fits its edge best
function nearest(d, m, r, max) {
    const w = r.w, h = r.h;
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (let i = 0; i < m.length; i++) { if (m[i]) { const x = i % w, y = i / w | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    let best = null;
    for (let i = 0; i < 24; i++) {
        const a = i / 24 * 6.283, dx = Math.round(Math.cos(a) * (bw + 3)), dy = Math.round(Math.sin(a) * (bh + 3));
        if (x0 + dx < 1 || y0 + dy < 1 || x1 + dx > w - 2 || y1 + dy > h - 2) { continue; }
        let e = 0;
        for (let y = y0; y <= y1; y += Math.max(1, bh >> 4)) { for (let x = x0; x <= x1; x += Math.max(1, bw >> 4)) { const p = (y * w + x) * 4, q = ((y + dy) * w + x + dx) * 4; if (m[p >> 2] < 128) { for (let c = 0; c < 3; c++) { e += Math.abs(d[p + c] - d[q + c]); } } } }
        if (!best || e < best.e) { best = { e: e, dx: dx, dy: dy }; }
    }
    if (!best) { return fill(d, w, h, Uint8Array.from(m), max, null, 3); }
    const s = d.slice();
    for (let y = Math.max(0, y0 - 1); y <= Math.min(h - 1, y1 + 1); y++) { for (let x = Math.max(0, x0 - 1); x <= Math.min(w - 1, x1 + 1); x++) { const p = (y * w + x) * 4, X = x + best.dx, Y = y + best.dy; if (X >= 0 && Y >= 0 && X < w && Y < h) { const q = (Y * w + X) * 4; for (let c = 0; c < 4; c++) { s[p + c] = d[q + c]; } } } }
    return heal(d, s, m, w, h, max);
}
const healTool = paintTool("heal", {
    name: "Healing Brush Tool", icon: "heal", hasFlow: false, def: { align: false, samp: "cur", from: "sampled", b0: { size: 19, hard: 80, space: 25 } }, hint: "Alt+click chooses the source. The texture is taken from there, light and color from where you paint.",
    ready: function (p) { cur = null; if (p.alt) { setSource(p); return false; } },
    begin: function (s, p) { pixels(s); if (s.o.from === "pattern") { const q = app.patterns.find(function (v) { return v.id === s.o.pat; }) || app.patterns[0]; s.read = function (x, y, w, h) { const o = samples(s.t.max, w * h * 4), k = s.t.max > 255 ? 257 : 1; for (let j = 0, i = 0; j < h; j++) { for (let e = 0; e < w; e++, i += 4) { const z = ((((y + j) % q.h + q.h) % q.h) * q.w + ((x + e) % q.w + q.w) % q.w) * 4; for (let c = 0; c < 4; c++) { o[i + c] = q.d[z + c] * k; } } } return o; }; return; } s.read = reader(s, p, s.o); cur = s; },
    over: function (s) { return { src: s.read, color: null, op: 1, mode: "norm" }; },
    done: function (s) {
        const a = around(s);
        if (!a) { live(null); return; }
        const r = meet(grow(a.box, 12), a.all), d = s.o.samp === "all" ? O.picture(s.st, { x: r.x + s.t.x, y: r.y + s.t.y, w: r.w, h: r.h }) : s.t.r.readRect(r.x, r.y, r.w, r.h), m = maskOf(s, r), q = s.read(r.x, r.y, r.w, r.h);
        if (s.o.mode === "replace") { commit("Healing Brush", s.t.set(s.live)); return; }
        putBack(s, r, heal(d, q, m, r.w, r.h, s.t.max), m, "Healing Brush", s.o.mode);
    },
    more: cloneMarks(function () { return healTool.opts(); }), pick: false,
    bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "mode", "Mode:", HEAL); b.sep(); choice(b, get, "from", "Source:", [["sampled", "Sampled"], ["pattern", "Pattern"]]); b.add(patternPick(null, function (v) { get().pat = v.id; })); b.sep(); yes(b, get, "align", "Aligned"); choice(b, get, "samp", "Sample:", SAMPLE); }
});
follow(healTool);

/* ---------- Patch and Content-Aware Move: draw around something, then drag it ---------- */

function patchLike(id, d) {
    const get = function () { return opt(id, d.def); };
    let g = null, m = null;
    const drawn = function (pts, op) { const st = now(), a = S.polygon(pts, st.w, st.h, true), s = S.combine(st.sel, a, op); commit(d.short + " Selection", put(st, { sel: s })); };
    const inside = function (p) { const s = now().sel; return s && s.pixel(Math.floor(p.x), Math.floor(p.y)) > 127; };
    return tool({
        id: id, name: d.name, icon: d.icon, opts: get, hint: d.hint, fine: true, menu: selMenu, temp: function (k) { return k.ctrl ? "move" : null; },
        cursor: function (p) { return m || (now() && inside(p) && !stage.keys.shift && !stage.keys.alt) ? "icon:move,3,2" : "icon:" + d.icon + ",3,16"; },
        down: function (p) {
            const op = p.shift && p.alt ? "meet" : p.shift ? "add" : p.alt ? "sub" : get().op || "new";
            if (inside(p) && op === "new") { const st = now(), t = O.target(st); if (t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); } m = { p: p, st: st, t: t, dx: 0, dy: 0 }; m.lift = O.pick(t.r, t.x, t.y, st.sel); return; }
            g = { op: op, pts: [[p.x, p.y]] };
        },
        move: function (p, e, l) {
            if (g) { l.forEach(function (q) { g.pts.push([q.x, q.y]); }); redraw("over"); return; }
            if (!m) { return; }
            m.dx = Math.round(p.x - m.p.x); m.dy = Math.round(p.y - m.p.y);
            if (p.shift) { if (Math.abs(m.dx) > Math.abs(m.dy)) { m.dy = 0; } else { m.dx = 0; } }
            if (!m.wait) { m.wait = requestAnimationFrame(function () { if (!m) { return; } m.wait = 0; live(d.show(m, get())); }); }
        },
        up: function () {
            if (g) { const q = g; g = null; noLines(); if (q.pts.length > 3) { drawn(q.pts, q.op); } else if (q.op === "new") { run("deselect"); } return; }
            const q = m;
            m = null;
            if (!q) { return; }
            cancelAnimationFrame(q.wait);
            if (!q.dx && !q.dy) { live(null); return; }
            d.go(q, get()).catch(function (e) { live(null); fail(e); });
        },
        abort: function () { g = m = null; live(null); },
        draw: function (c) { if (g) { const go = function () { c.beginPath(); g.pts.forEach(function (q, i) { const a = toScreen(q[0], q[1]); c[i ? "lineTo" : "moveTo"](a[0], a[1]); }); c.stroke(); }; c.lineWidth = 1; c.strokeStyle = "#fff"; go(); c.strokeStyle = "#000"; c.setLineDash([4, 4]); go(); c.setLineDash([]); } },
        bar: function (b) { d.bar(b, get); }
    });
}
const OPS = [["new", "selnew", "New selection"], ["add", "seladd", "Add to selection"], ["sub", "selsub", "Subtract from selection"], ["meet", "selmeet", "Intersect with selection"]];
const ADAPT = [["strictest", "Very Strict"], ["strict", "Strict"], ["medium", "Medium"], ["loose", "Loose"], ["loosest", "Very Loose"]];
// the selection in layer pixels, with some room
function hole(st, t, b, room) { const c = O.canvasBox(st), r = meet(grow(b, room), c), m = st.sel.readRect(r.x, r.y, r.w, r.h); return { r: r, m: m, l: { x: r.x - t.x, y: r.y - t.y, w: r.w, h: r.h } }; }
patchLike("patch", {
    name: "Patch Tool", short: "Patch", icon: "patch", def: { op: "new", how: "norm", dir: "source", clear: false, adapt: "medium", every: false }, hint: "Draw around a flaw, then drag it to a good place.",
    show: function (m, o) {
        const st = m.st, t = m.t;
        if (o.dir === "dest" && o.how === "norm") { return put(st, { sel: st.sel.shifted(m.dx, m.dy), layers: over1(st.layers, t.l.id, { r: m.lift, x: t.x + m.dx, y: t.y + m.dy }) }); }
        // the source shows in the hole while dragging
        const q = O.pick(t.r.shifted(-m.dx, -m.dy), t.x, t.y, st.sel);
        return put(st, { layers: over1(st.layers, t.l.id, { r: q, x: t.x, y: t.y }), sel: st.sel.shifted(m.dx, m.dy) });
    },
    go: async function (m, o) {
        const st = m.st, t = m.t, b = st.sel.bounds();
        if (o.how === "aware") {
            const h = hole(st, t, b, Math.max(60, Math.round(Math.max(b.w, b.h) * 0.8))), d = t.r.readRect(h.l.x, h.l.y, h.l.w, h.l.h), w = h.r.w, H = h.r.h, use = new Uint8Array(w * H), far = Math.round({ strictest: 0.05, strict: 0.2, medium: 0.4, loose: 0.8, loosest: 2 }[o.adapt] * Math.max(b.w, b.h));
            // taken from around the place it was dragged to
            for (let y = 0; y < H; y++) { for (let x = 0; x < w; x++) { const X = x + h.r.x - b.x - m.dx, Y = y + h.r.y - b.y - m.dy; use[y * w + x] = X >= -far && Y >= -far && X < b.w + far && Y < b.h + far ? 255 : 0; } }
            const some = use.some(function (v, i) { return v && !h.m[i]; }), out = await app.job("makeUp", { d: d, w: w, h: H, mask: Uint8Array.from(h.m), max: t.max, use: some ? use : null, seed: 5 }, T("Patching...")), r = t.r.edit();
            r.writeRect(h.l.x, h.l.y, h.l.w, h.l.h, out);
            commit("Patch", t.set(r));
            return;
        }
        const dest = o.dir === "dest", at = dest ? { x: b.x + m.dx, y: b.y + m.dy, w: b.w, h: b.h } : b, sel = dest ? st.sel.shifted(m.dx, m.dy) : st.sel, c = meet(grow(at, 10), O.canvasBox(st));
        if (!c) { live(null); return; }
        const L = { x: c.x - t.x, y: c.y - t.y }, d = t.r.readRect(L.x, L.y, c.w, c.h), k = dest ? -1 : 1, s = t.r.readRect(L.x + m.dx * k, L.y + m.dy * k, c.w, c.h), M = sel.readRect(c.x, c.y, c.w, c.h);
        if (o.clear) { texture(s, d, c.w, c.h); }
        const r = t.r.edit();
        r.writeRect(L.x, L.y, c.w, c.h, heal(d, s, M, c.w, c.h, t.max));
        commit("Patch", t.set(r, put(st, { sel: sel })));
    },
    bar: function (b, get) { kinds(b, get, "op", OPS); b.sep(); choice(b, get, "how", "Patch:", [["norm", "Normal"], ["aware", "Content-Aware"]]); choice(b, get, "dir", "", [["source", "Source"], ["dest", "Destination"]], { off: function () { return get().how !== "norm"; } }); choice(b, get, "adapt", "Adaptation:", ADAPT, { off: function () { return get().how !== "aware"; } }); yes(b, get, "clear", "Transparent", { title: "Takes only the texture, not the colors", off: function () { return get().how !== "norm"; } }); }
});
function over1(l, id, o) { return l.map(function (q) { return q.id === id ? Object.assign({}, q, { over: o }) : q.kids ? Object.assign({}, q, { kids: over1(q.kids, id, o) }) : q; }); }
// only the fine structure of s on the colours of d
function texture(s, d, w, h) { const b = runFilter("gauss", { d: s.slice(), w: w, h: h, max: d instanceof Uint16Array ? 65535 : 255 }, { r: 6 }, { fg: [0, 0, 0], bg: [255, 255, 255], x0: 0, y0: 0, W: w, H: h, seed: 1 }), max = d instanceof Uint16Array ? 65535 : 255; for (let i = 0; i < s.length; i += 4) { for (let c = 0; c < 3; c++) { s[i + c] = Math.max(0, Math.min(max, d[i + c] + s[i + c] - b[i + c])); } } }
patchLike("camove", {
    name: "Content-Aware Move Tool", short: "Content-Aware Move", icon: "camove", def: { op: "new", how: "move", adapt: "medium", every: false }, hint: "Draw around something and drag it away. The hole it leaves is filled and it is blended in where you drop it.",
    show: function (m) { return put(m.st, { sel: m.st.sel.shifted(m.dx, m.dy), layers: over1(m.st.layers, m.t.l.id, { r: m.lift, x: m.t.x + m.dx, y: m.t.y + m.dy }) }); },
    go: async function (m, o) {
        const st = m.st, t = m.t, b = st.sel.bounds();
        let r = t.r.edit();
        if (o.how === "move") {
            const h = hole(st, t, b, Math.max(60, Math.round(Math.max(b.w, b.h) * 0.8))), wide = S.expand(st.sel, st.w, st.h, 2) || st.sel, M = wide.readRect(h.r.x, h.r.y, h.r.w, h.r.h), use = new Uint8Array(M.length).fill(255);
            r.writeRect(h.l.x, h.l.y, h.l.w, h.l.h, await app.job("makeUp", { d: t.r.readRect(h.l.x, h.l.y, h.l.w, h.l.h), w: h.r.w, h: h.r.h, mask: Uint8Array.from(M), max: t.max, use: use, seed: 5 }, T("Moving...")));
        }
        // laid down with a soft edge whose width follows the adaptation
        const soft = { strictest: 1, strict: 3, medium: 6, loose: 10, loosest: 16 }[o.adapt], sel = st.sel.shifted(m.dx, m.dy), c = meet(grow({ x: b.x + m.dx, y: b.y + m.dy, w: b.w, h: b.h }, 10), O.canvasBox(st));
        if (c) { const L = { x: c.x - t.x, y: c.y - t.y }, d = r.readRect(L.x, L.y, c.w, c.h), s = t.r.readRect(L.x - m.dx, L.y - m.dy, c.w, c.h), M = sel.readRect(c.x, c.y, c.w, c.h), H = heal(d, s, M, c.w, c.h, t.max), dist = signed(Uint8ClampedArray.from(M, function (v) { return v > 127 ? 255 : 0; }), c.w, c.h); for (let i = 0; i < M.length; i++) { const k = Math.max(0, Math.min(1, -dist[i] / soft)), p = i * 4; if (M[i]) { for (let q = 0; q < 3; q++) { H[p + q] = H[p + q] + (s[p + q] - H[p + q]) * k; } } } r.writeRect(L.x, L.y, c.w, c.h, H); }
        commit("Content-Aware Move", t.set(r, put(st, { sel: sel })));
    },
    bar: function (b, get) { kinds(b, get, "op", OPS); b.sep(); choice(b, get, "how", "Mode:", [["move", "Move"], ["extend", "Extend"]]); choice(b, get, "adapt", "Adaptation:", ADAPT); }
});
(function () {
    const get = function () { return opt("redeye", { pupil: 50, dark: 50 }); };
    tool({
        id: "redeye", name: "Red Eye Tool", icon: "redeye", opts: get, cursor: "crosshair", hint: "Click a red eye.",
        down: function (p) {
            const st = now(), t = O.target(st);
            if (t.ch !== 4) { O.stop("This tool works on the pixels of a layer."); }
            const n = Math.max(24, Math.round(Math.max(st.w, st.h) / 22)), r = meet({ x: Math.round(p.x) - n, y: Math.round(p.y) - n, w: 2 * n, h: 2 * n }, O.canvasBox(st));
            if (!r) { return; }
            const o = get(), d = redEye(t.r.readRect(r.x - t.x, r.y - t.y, r.w, r.h), r.w, r.h, p.x - r.x, p.y - r.y, o.pupil, o.dark, t.max);
            if (!d) { O.stop("No red eye was found there."); }
            commit("Red Eye", t.set(O.mixIn(st, t, { x: r.x - t.x, y: r.y - t.y, w: r.w, h: r.h }, d)));
        },
        bar: function (b) { num(b, get, "pupil", { label: "Pupil Size:", min: 1, max: 100, unit: "%" }); num(b, get, "dark", { label: "Darken Amount:", min: 1, max: 100, unit: "%" }); }
    });
})();

/* ---------- blur, sharpen, smudge ---------- */

// every dab works on what the last one left
function direct(s, x, y, d, change) {
    const one = Raster.make(1, 65535, 0), b = dab(one, x, y, Object.assign({}, d, { cap: 1, flow: 1 })), q = O.canvasBox(s.st), c = meet(b, { x: -s.t.x, y: -s.t.y, w: q.w, h: q.h });
    if (!c) { return null; }
    const m = one.readRect(c.x, c.y, c.w, c.h), sel = s.over.sel ? s.over.sel.readRect(c.x + s.t.x, c.y + s.t.y, c.w, c.h) : null;
    for (let i = 0; i < m.length; i++) { m[i] = m[i] * (sel ? sel[i] / 255 : 1); }
    if (!s.own) { s.live = s.live.edit(); s.own = true; }
    change(c, m, s.live);
    return b;
}
const again = function (s) { s.own = false; return s.live; };
const strengthBar = function (b, get, more) { brushButton(b); b.sep(); choice(b, get, "mode", "Mode:", [["norm", "Normal"], ["dark", "Darken"], ["lite", "Lighten"], ["hue ", "Hue"], ["sat ", "Saturation"], ["colr", "Color"], ["lum ", "Luminosity"]]); b.sep(); num(b, get, "op", { label: "Strength:", min: 1, max: 100, unit: "%" }); b.sep(); yes(b, get, "every", "Sample All Layers"); if (more) { more(b, get); } };
function soft(id, name, icon, sharp) {
    paintTool(id, {
        name: name, icon: icon, hasFlow: false, def: { op: 50, every: false, detail: true, b0: { size: 13, hard: 0 } }, hint: sharp ? "Paint to sharpen." : "Paint to blur.",
        begin: function (s) { pixels(s); s.all = s.o.every ? O.merged(s.st, O.canvasBox(s.st)) : null; },
        dab: function (s, x, y, d) {
            return direct(s, x, y, d, function (c, m, r) {
                const e = grow(c, 2), w = e.w, h = e.h, a = s.all ? s.all.readRect(e.x + s.t.x, e.y + s.t.y, w, h) : r.readRect(e.x, e.y, w, h), o = r.readRect(c.x, c.y, c.w, c.h), k = s.o.op / 100 * d.flow, max = s.t.max, mo = s.o.mode;
                for (let j = 0, i = 0; j < c.h; j++) {
                    for (let z = 0; z < c.w; z++, i++) {
                        const t = m[i] / 65535 * k;
                        if (!t) { continue; }
                        const p = ((j + 2) * w + z + 2) * 4;
                        let R = 0, G = 0, B = 0, A = 0, n = 0;
                        const rad = sharp ? 1 : 2;
                        for (let v = -rad; v <= rad; v++) { for (let u = -rad; u <= rad; u++) { const q = p + (v * w + u) * 4, g = 1 / (1 + u * u + v * v), f = a[q + 3] * g; R += a[q] * f; G += a[q + 1] * f; B += a[q + 2] * f; A += f; n += g; } }
                        if (!A) { continue; }
                        const f = [R / A, G / A, B / A], q = i * 4;
                        for (let y1 = 0; y1 < 3; y1++) {
                            const was = o[q + y1];
                            let v = sharp ? was + (a[p + y1] - f[y1]) * 1.4 : f[y1];
                            // without halos: inside of what is around
                            if (sharp && s.o.detail) { let lo = Infinity, hi = -Infinity; for (let b1 = -1; b1 <= 1; b1++) { for (let u = -1; u <= 1; u++) { const g = a[p + (b1 * w + u) * 4 + y1]; lo = Math.min(lo, g); hi = Math.max(hi, g); } } const room = (hi - lo) * 0.15; v = Math.max(lo - room, Math.min(hi + room, v)); }
                            if (mo === "dark") { v = Math.min(v, was); } else if (mo === "lite") { v = Math.max(v, was); }
                            o[q + y1] = Math.max(0, Math.min(max, was + (v - was) * t));
                        }
                        if (!sharp && !s.t.lock) { o[q + 3] = o[q + 3] + (A / n - o[q + 3]) * t; }
                    }
                }
                r.writeRect(c.x, c.y, c.w, c.h, o);
            });
        },
        work: again, more: { modes: true, temp: noAlt },
        bar: function (b, get) { strengthBar(b, get, sharp ? function (q, g) { yes(q, g, "detail", "Protect Detail"); } : null); }
    });
}
soft("blur", "Blur Tool", "blur", false);
soft("sharpen", "Sharpen Tool", "sharpen", true);
paintTool("smudge", {
    name: "Smudge Tool", icon: "smudge", hasFlow: false, def: { op: 50, every: false, finger: false, b0: { size: 13, hard: 40, space: 8 } }, hint: "Pushes colors along like a finger in wet paint.",
    begin: function (s, p) { pixels(s); s.carry = null; s.finger = s.o.finger !== p.alt; s.all = s.o.every ? O.merged(s.st, O.canvasBox(s.st)) : null; },
    dab: function (s, x, y, d) {
        const n = Math.ceil(d.size) + 2, X = Math.round(x - n / 2), Y = Math.round(y - n / 2), max = s.t.max, k = Math.pow(s.o.op / 100, 0.6) * 0.98;
        const see = function (q) { const o = q.readRect(X, Y, n, n); if (s.all) { const a = s.all.readRect(X + s.t.x, Y + s.t.y, n, n); for (let i = 3; i < o.length; i += 4) { if (o[i] < max) { o[i - 3] = a[i - 3]; o[i - 2] = a[i - 2]; o[i - 1] = a[i - 1]; o[i] = a[i]; } } } return Float32Array.from(o); };
        if (!s.carry) { s.carry = see(s.live); if (s.finger) { const f = max > 255 ? 257 : 1; for (let i = 0; i < s.carry.length; i += 4) { s.carry[i] = s.fg[0] * f; s.carry[i + 1] = s.fg[1] * f; s.carry[i + 2] = s.fg[2] * f; s.carry[i + 3] = max; } } else { return { x: X, y: Y, w: 1, h: 1 }; } }
        const one = Raster.make(1, 65535, 0), b = dab(one, x, y, Object.assign({}, d, { cap: 1, flow: 1 })), m = one.readRect(X, Y, n, n), was = see(s.live), sel = s.over.sel ? s.over.sel.readRect(X + s.t.x, Y + s.t.y, n, n) : null, c = s.carry, out = s.live.readRect(X, Y, n, n), q = O.canvasBox(s.st);
        for (let i = 0, p = 0; i < m.length; i++, p += 4) {
            // premultiplied, so clear pixels do not bring their colour
            const a0 = was[p + 3], a1 = c[p + 3], A = a1 * k + a0 * (1 - k);
            if (A > 0) { for (let e = 0; e < 3; e++) { c[p + e] = (c[p + e] * a1 * k + was[p + e] * a0 * (1 - k)) / A; } }
            c[p + 3] = A;
            const gx = X + i % n + s.t.x, gy = Y + (i / n | 0) + s.t.y, t = m[i] / 65535 * (sel ? sel[i] / 255 : 1);
            if (!t || gx < 0 || gy < 0 || gx >= q.w || gy >= q.h) { continue; }
            const w0 = out[p + 3] * (1 - t), w1 = (s.t.lock ? out[p + 3] : A) * t, z = w0 + w1;
            if (z > 0) { for (let e = 0; e < 3; e++) { out[p + e] = (out[p + e] * w0 + c[p + e] * w1) / z; } }
            out[p + 3] = z;
        }
        if (!s.own) { s.live = s.live.edit(); s.own = true; }
        s.live.writeRect(X, Y, n, n, out);
        return b;
    },
    work: again, more: { modes: true, temp: noAlt },
    bar: function (b, get) { strengthBar(b, get, function (q, g) { yes(q, g, "finger", "Finger Painting", { title: "Starts with the foreground color" }); }); }
});

/* ---------- dodge, burn, sponge ---------- */

function tone(id, name, up) {
    paintTool(id, {
        name: name, icon: id, def: { range: "mid", op: 50, protect: true, b0: { size: 65, hard: 0 } }, hint: up ? "Paint to lighten. Alt darkens." : "Paint to darken. Alt lightens.", hasFlow: false,
        begin: function (s, p) { pixels(s); s.up = up !== p.alt; },
        over: function (s) {
            const max = s.t.max, r = s.o.range, light = s.up;
            return { color: null, mode: "norm", op: s.o.op / 100, lock: true, src: function (x, y, w, h, d) {
                const o = d.slice();
                for (let i = 0; i < o.length; i += 4) {
                    const v = [d[i] / max, d[i + 1] / max, d[i + 2] / max], L = 0.3 * v[0] + 0.59 * v[1] + 0.11 * v[2], k = r === "sh" ? (1 - L) * (1 - L) : r === "hi" ? L * L : 1 - Math.pow(2 * L - 1, 2) * 0.75, f = function (q) { return light ? (r === "sh" ? q + (1 - q) * 0.28 * k : r === "hi" ? Math.min(1, q * (1 + 0.45 * k)) : Math.pow(q, 1 / (1 + 0.75 * k))) : (r === "hi" ? q * (1 - 0.3 * k) : r === "sh" ? Math.max(0, (q - 0.28 * k * (1 - q)) ) : Math.pow(q, 1 + 0.75 * k)); };
                    if (s.o.protect) { const n = f(L), g = L > 0.001 ? n / L : 0, top = Math.max(v[0], v[1], v[2]) * g, sh = top > 1 ? (1 - n) / (top - n) : 1; for (let c = 0; c < 3; c++) { const q = L > 0.001 ? v[c] * g : n; o[i + c] = Math.max(0, Math.min(1, n + (q - n) * sh)) * max; } } else { for (let c = 0; c < 3; c++) { o[i + c] = Math.max(0, Math.min(1, f(v[c]))) * max; } }
                }
                return o;
            } };
        },
        more: { modes: false, temp: noAlt },
        bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "range", "Range:", [["sh", "Shadows"], ["mid", "Midtones"], ["hi", "Highlights"]]); b.sep(); num(b, get, "op", { label: "Exposure:", min: 1, max: 100, unit: "%" }); b.sep(); yes(b, get, "protect", "Protect Tones"); }
    });
}
tone("dodge", "Dodge Tool", true);
tone("burn", "Burn Tool", false);
paintTool("sponge", {
    name: "Sponge Tool", icon: "sponge", hasFlow: false, def: { how: "less", op: 50, vib: true, b0: { size: 65, hard: 0 } }, hint: "Paints colors stronger or weaker.", begin: pixels,
    over: function (s) {
        const max = s.t.max, more = s.o.how === "more", vib = s.o.vib;
        return { color: null, mode: "norm", op: s.o.op / 100, lock: true, src: function (x, y, w, h, d) { const o = d.slice(); for (let i = 0; i < o.length; i += 4) { const L = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2], sat = (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2])) / max, k = more ? 1 + 0.9 * (vib ? 1 - sat : 1) : vib ? 0.15 + sat * 0.1 : 0; for (let c = 0; c < 3; c++) { o[i + c] = Math.max(0, Math.min(max, L + (d[i + c] - L) * k)); } } return o; } };
    },
    more: { modes: false, temp: noAlt },
    bar: function (b, get) { brushButton(b); b.sep(); choice(b, get, "how", "Mode:", [["less", "Desaturate"], ["more", "Saturate"]]); b.sep(); num(b, get, "op", { label: "Flow:", min: 1, max: 100, unit: "%" }); b.sep(); yes(b, get, "vib", "Vibrance"); }
});
