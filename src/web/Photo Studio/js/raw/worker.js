// Photo Studio - reading raw files beside the page: { id, name, a } -> { id, d } or { id, error }
import { openRaw, previews } from "./rawfile.js";
import { band, places, calibrate, likeness, whiteOf, fromXYZ, enc, usualDay } from "./cook.js";
import { unbase } from "./look.js";

let r = null, bytes = null;
const plain = function (o) { const q = Object.assign({}, o); delete q.tries; delete q.data; delete q.rgb; delete q.gains; return q; };
const JOBS = {
    open: async function (a) {
        bytes = a.bytes;
        r = await openRaw(bytes, a.name);
        const l = previews(bytes);
        if (!r.data && !r.rgb) { return { why: r.why || "", meta: r.meta, orient: r.orient || r.meta && r.meta.orient || 1, prev: l }; }
        // the usable part, inside of the sensor
        const c = r.crop, x = Math.max(0, Math.round(c.x)), y = Math.max(0, Math.round(c.y));
        r.crop = { x: x, y: y, w: Math.min(r.w - x, Math.round(c.w)), h: Math.min(r.h - y, Math.round(c.h)) };
        if (!(r.crop.w > 15 && r.crop.h > 15)) { r.crop = { x: 0, y: 0, w: r.w, h: r.h }; }
        r.active = r.active || r.crop;
        if (!r.white) { r.white = whiteOf(r.data, r.bits); }
        return Object.assign(plain(r), { prev: l, sensor: true });
    },
    cut: function (a) { return bytes.slice(a.at, a.end || bytes.length); },
    // pv: the preview reduced to a.w x a.h, three planes of linear light, or null
    match: function (a) {
        let p = places(r, r.data || r.rgb, a.w, a.h), k = a.pv ? likeness(p, a.pv) : 1;
        if (a.pv && r.tries && k < 0.6) { r.tries.forEach(function (f) { try { const d = f(), q = Object.assign({}, r, { data: d, white: r.sure ? r.white : whiteOf(d, r.bits) }), z = places(q, d, a.w, a.h), s = likeness(z, a.pv); if (s > k) { k = s; p = z; r.data = d; r.white = q.white; } } catch (e) { /* this reading does not fit the file */ } }); }
        const known = r.matrix ? fromXYZ(r.matrix) : null, use = a.pv && k > 0.6, c = calibrate(p, use ? a.pv : p.length === 3 ? p : [p[0], p[1], p[3]], { cfa: r.cfa && (r.sure || r.cfa.n === 6) ? (r.cfa.n === 2 ? r.cfa.c : r.cfa.c.slice(0, 4)) : r.cfa ? (use ? null : r.cfa.c) : null, neutral: r.neutral || (use ? null : undefined), matrix: known ? known.matrix : null });
        if (r.cfa && r.cfa.n === 2 && c.cfa) { r.cfa = { n: 2, c: c.cfa }; }
        const day = known ? known.day : usualDay(r.meta.make), neutral = r.neutral || c.neutral, matrix = known ? known.matrix : use ? c.matrix : null, n = a.w * a.h, L = new Float32Array(n);
        // the light of the small picture, balanced
        const col = p.length === 3 ? [[0], [1], [2]] : [0, 1, 2].map(function (q) { const o = []; r.cfa.c.slice(0, 4).forEach(function (v, i) { if (v === q) { o.push(i); } }); return o; }), top = Math.min.apply(null, neutral.map(function (q) { return 1 / q; }));
        for (let i = 0; i < n; i++) { const v = col.map(function (l, q) { let s = 0; l.forEach(function (e) { s += p[e][i]; }); return l.length ? s / l.length / neutral[q] / top : 0; }); L[i] = 0.25 * v[0] + 0.65 * v[1] + 0.1 * v[2]; }
        let ev = null;
        if (use) {
            // as bright as the camera made it
            const s = Float32Array.from(L).sort(), t = Float32Array.from({ length: n }, function (v, i) { return 0.2126 * a.pv[0][i] + 0.7152 * a.pv[1][i] + 0.0722 * a.pv[2][i]; }).sort(), l = [];
            for (let q = 0.3; q < 0.86; q += 0.05) { const i = Math.floor(q * n), v = enc(t[i]); if (v > 0.03 && v < 0.93 && s[i] > 1e-5) { l.push(Math.log2(unbase(v) / s[i])); } }
            l.sort(function (x, y) { return x - y; });
            if (l.length > 3) { ev = l[l.length >> 1]; }
        }
        const out = { neutral: neutral, matrix: matrix, day: day, ev: ev, like: k, cfa: r.cfa, white: r.white, light: L, gains: r.gains };
        if (r.rgb) { out.rgb = r.rgb; } else { out.data = r.data; }
        const move = [(r.rgb || r.data).buffer];
        r = null; bytes = null;
        return { out: out, move: move };
    },
    band: function (a) { const d = band(a); return { out: d, move: [d.buffer] }; },
    // linear values that already have three colours
    norm: function (a) { const o = new Uint16Array(a.d.length); for (let i = 0; i < o.length; i++) { const k = i % 3, v = (a.d[i] - a.black[k]) / Math.max(1, a.white - a.black[k]) * 65535; o[i] = v > 65535 ? 65535 : v > 0 ? v + 0.5 : 0; } return { out: o, move: [o.buffer] }; }
};
onmessage = async function (e) {
    const m = e.data;
    try { const d = await JOBS[m.name](m.a); if (d && d.move) { postMessage({ id: m.id, d: d.out }, d.move); } else { postMessage({ id: m.id, d: d }); } } catch (x) { postMessage({ id: m.id, error: x && x.message || String(x) }); }
};
