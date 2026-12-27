/*
    Photo Studio - a raw file as a picture the raw window can work with

    { raw, w, h, levels: [{ w, h, d: Uint16 RGB }, ...], turn, flip, meta,
      cam { matrix, day }, neutral, ev, noise, light {l, w, h}, note }
    levels[0] is the full picture as the sensor saw it, each further one half
    as large. turn and flip say how the camera was held.
*/

import { lin, USUAL, lightFrom } from "./cook.js";
import { noiseOf, auto } from "./look.js";

const T0 = [[0, false], [0, true], [2, false], [2, true], [3, true], [1, false], [1, true], [3, false]];
// how to turn a picture (quarters to the right, after mirroring) for an orientation of 1 to 8
export function upright(o) { const t = T0[(o || 1) - 1] || T0[0]; return { turn: t[0], flip: t[1] }; }

class Crew {
    constructor(n) { this.free = []; this.wait = []; this.all = []; this.n = n; this.id = 1; this.dead = false; }
    add() {
        const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" }), o = { w: w, now: null }, me = this;
        w.onmessage = function (e) { const t = o.now; o.now = null; if (e.data.error) { t.no(new Error(e.data.error)); } else { t.yes(e.data.d); } me.next(); };
        w.onerror = function (e) { const t = o.now; o.now = null; if (t) { t.no(new Error(e.message || "worker")); } };
        this.all.push(o);
        return o;
    }
    run(name, a, move, on) { const me = this; return new Promise(function (yes, no) { me.wait.push({ name: name, a: a, move: move || [], yes: yes, no: no, on: on }); me.next(); }); }
    next() {
        for (let i = 0; i < this.wait.length; i++) {
            const t = this.wait[i];
            let o = t.on ? (t.on.now ? null : t.on) : this.all.find(function (q) { return !q.now; });
            if (!o && !t.on && this.all.length < this.n) { o = this.add(); }
            if (!o) { continue; }
            this.wait.splice(i--, 1);
            o.now = t;
            o.w.postMessage({ id: this.id++, name: t.name, a: t.a }, t.move);
        }
    }
    end() { this.dead = true; const l = this.all.map(function (o) { o.w.terminate(); return o.now; }).concat(this.wait); this.all = []; this.wait = []; l.forEach(function (t) { if (t) { t.no(Object.assign(new Error("stopped"), { quiet: true })); } }); }
}
async function bitmap(bytes, o) { return createImageBitmap(new Blob([bytes], { type: "image/jpeg" }), Object.assign({ imageOrientation: "none", colorSpaceConversion: "none" }, o)); }
function pixels(b, w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d", { willReadFrequently: true }); x.imageSmoothingQuality = "high"; x.drawImage(b, 0, 0, w, h); return x.getImageData(0, 0, w, h).data; }

// all levels from the full picture
export function levels(d, w, h) {
    const out = [{ w: w, h: h, d: d }];
    while (Math.max(w, h) > 500) {
        const W = w >> 1, H = h >> 1, o = new Uint16Array(W * H * 3), row = w * 3;
        for (let y = 0, i = 0; y < H; y++) { let p = y * 2 * row; for (let x = 0; x < W; x++, i += 3, p += 6) { o[i] = d[p] + d[p + 3] + d[p + row] + d[p + row + 3] + 2 >> 2; o[i + 1] = d[p + 1] + d[p + 4] + d[p + row + 1] + d[p + row + 4] + 2 >> 2; o[i + 2] = d[p + 2] + d[p + 5] + d[p + row + 2] + d[p + row + 5] + 2 >> 2; } }
        d = o; w = W; h = H;
        out.push({ w: w, h: h, d: d });
    }
    return out;
}
const ONE = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
// a finished picture (Uint8 or Uint16 RGBA) for the same window
export function fromRGBA(d, w, h, max, note) {
    const o = new Uint16Array(w * h * 3), k = max > 255 ? 1 : 257;
    // empty places are grey, so they do not count as shadows
    for (let i = 0, p = 0; p < o.length; i += 4, p += 3) { if (!d[i + 3]) { o[p] = o[p + 1] = o[p + 2] = 30000; continue; } o[p] = d[i] * k; o[p + 1] = d[i + 1] * k; o[p + 2] = d[i + 2] * k; }
    return done({ raw: false, w: w, h: h, levels: levels(o, w, h), turn: 0, flip: false, meta: {}, cam: { matrix: ONE, day: [1, 1, 1] }, neutral: [1, 1, 1], ev: 0, note: note || "", deep: max > 255 });
}
function done(p) {
    const s = p.levels[p.levels.length - 1], l = new Float32Array(s.w * s.h), m = p.neutral.map(function (q) { return 1 / q; }), g = Math.min.apply(null, m);
    for (let i = 0; i < l.length; i++) { const v = [0, 1, 2].map(function (k) { const q = s.d[i * 3 + k] / 65535; return (p.raw ? q : lin(q)) * m[k] / g; }), z = p.cam.matrix[0].map(function (q, k) { return 0.2126 * q + 0.7152 * p.cam.matrix[1][k] + 0.0722 * p.cam.matrix[2][k]; }); l[i] = Math.max(1e-6, z[0] * v[0] + z[1] * v[1] + z[2] * v[2]); }
    p.light = { l: l, w: s.w, h: s.h };
    if (p.ev === null) { p.ev = (p.extra || 0) + Math.max(-1, Math.min(3, auto(l.map(function (v) { return v * Math.pow(2, p.extra || 0); }), true).exposure)); }
    const f = p.levels[0], W = Math.min(900, f.w), H = Math.min(700, f.h), x0 = f.w - W >> 1, y0 = f.h - H >> 1, cut = new Uint16Array(W * H * 3);
    for (let y = 0; y < H; y++) { const q = ((y + y0) * f.w + x0) * 3; cut.set(f.d.subarray(q, q + W * 3), y * W * 3); }
    p.noise = p.raw ? noiseOf(cut, W, H, m.map(function (q) { return q / g * Math.pow(2, p.ev); })) : [0.004, 0.006];
    p.shot = lightFrom(p.cam, p.neutral);
    return p;
}

export async function loadRaw(bytes, name, step) {
    const crew = new Crew(Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1))), tell = function (t, k) { if (step) { step(t, k, function () { crew.end(); }); } };
    try {
        tell("Reading the raw file...", null);
        const first = crew.add(), copy = bytes.slice(), r = await crew.run("open", { bytes: copy, name: name }, [copy.buffer], first), o = upright(r.orient);
        // the picture the camera stored, for a kind that cannot be read
        const stored = async function () {
            for (const p of r.prev || []) {
                try {
                    const b = await bitmap(cuts ? cuts(p.at) : await crew.run("cut", { at: p.at }, null, first)), d = pixels(b, b.width, b.height), q = fromRGBA(d, b.width, b.height, 255, "preview");
                    b.close();
                    q.meta = r.meta || {}; q.turn = o.turn; q.flip = o.flip;
                    // some store it already turned
                    if (o.turn & 1 && q.h > q.w) { q.turn = 0; q.flip = false; }
                    return q;
                } catch (e) { if (crew.dead) { throw e; } }
            }
            throw new Error(r.why || "this kind of raw data is not supported");
        };
        let cuts = null;
        if (!r.sensor) { return await stored(); }
        const c = r.crop, W = Math.min(192, c.w >> 2), H = Math.max(8, Math.round(W * c.h / c.w));
        let pv = null;
        const p = (r.prev || []).filter(function (q) { return q.w >= 300 && q.w * q.h < 4e7 && Math.abs(Math.log(q.w / q.h * c.h / c.w)) < 0.12; }).sort(function (x, y) { return x.w - y.w; })[0];
        if (p) { try { const b = await bitmap(await crew.run("cut", { at: p.at }, null, first)), d = pixels(b, W, H); b.close(); pv = [0, 1, 2].map(function (k) { const q = new Float32Array(W * H); for (let i = 0; i < q.length; i++) { q[i] = lin(d[i * 4 + k] / 255); } return q; }); } catch (e) { if (crew.dead) { throw e; } pv = null; } }
        const m = await crew.run("match", { w: W, h: H, pv: pv }, null, first);
        // read, but it does not look like the picture of the camera: the reading is wrong
        if (pv && m.like < 0.5 && !r.sure) { cuts = function (at) { return bytes.subarray(at); }; return await stored(); }
        const full = new Uint16Array(c.w * c.h * 3), mul = m.neutral.map(function (q) { return 1 / q; }), low = Math.min.apply(null, mul), jobs = [];
        tell("Building the picture...", 0);
        const size = Math.max(64, Math.min(512, Math.ceil(c.h / (crew.n * 3)))), pad = 8;
        let ready = 0;
        for (let y = 0; y < c.h; y += size) {
            const from = c.y + y, to = Math.min(c.y + c.h, from + size), top = Math.max(0, from - pad), end = Math.min(r.h, to + pad), put = function (d) { full.set(d, y * c.w * 3); ready++; tell("Building the picture...", ready / Math.ceil(c.h / size)); };
            if (m.rgb) { const d = new Uint16Array((to - from) * c.w * 3); for (let i = from; i < to; i++) { const q = (i * r.w + c.x) * 3; d.set(m.rgb.subarray(q, q + c.w * 3), (i - from) * c.w * 3); } jobs.push(crew.run("norm", { d: d, black: r.black, white: m.white }, [d.buffer]).then(put)); continue; }
            const d = m.data.slice(top * r.w, end * r.w);
            jobs.push(crew.run("band", { w: r.w, h: end - top, top: top, from: from, to: to, x0: c.x, x1: c.x + c.w, cfa: m.cfa, black: r.black, white: m.white, mul: mul.map(function (q) { return q / low; }), d: d, gains: m.gains || [], active: r.active }, [d.buffer]).then(put));
        }
        await Promise.all(jobs);
        return done({ raw: true, w: c.w, h: c.h, levels: levels(full, c.w, c.h), turn: o.turn, flip: o.flip, meta: r.meta, cam: { matrix: m.matrix || USUAL, day: m.day }, neutral: m.neutral, ev: m.ev, extra: r.exposure || 0, note: "", deep: true, like: m.like });
    } finally { crew.end(); }
}
