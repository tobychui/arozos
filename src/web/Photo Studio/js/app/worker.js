// Photo Studio - slow calculations beside the page: { id, name, a } -> { id, d } or { id, error }
import { runFilter } from "../core/filters.js";
import { fill, heal } from "../core/heal.js";
import { shadows, hdr, match, replace } from "../core/tone.js";
import { colorRange } from "../core/select.js";

const JOBS = {
    filter: function (a) { return runFilter(a.key, a.s, a.p, a.c); },
    makeUp: function (a) { return fill(a.d, a.w, a.h, a.mask, a.max, a.use, a.seed); },
    heal: function (a) { return heal(a.d, a.src, a.mask, a.w, a.h, a.max); },
    shadows: function (a) { return shadows(a.d, a.w, a.h, a.max, a.p); },
    hdr: function (a) { return hdr(a.d, a.w, a.h, a.max, a.p); },
    match: function (a) { return match(a.d, a.max, a.p, a.p.a, a.p.b); },
    replace: function (a) { const k = 255 / a.max, d = a.max === 255 ? a.d : Uint8ClampedArray.from(a.d, function (v) { return v * k; }); return replace(a.d, a.max, a.p, colorRange(d, a.w, a.h, { kind: "sampled", colors: a.p.colors, fuzz: a.p.fuzz })); },
    // the picture bent by a field of shifts, for Liquify
    liquify: function (a) {
        const g = a.g, G = a.gw, K = a.step, out = a.d.slice(), w = a.w, h = a.h, d = a.d;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const gx = x / K, gy = y / K, ix = Math.min(G - 2, gx | 0), iy = gy | 0, fx = gx - ix, fy = gy - iy, p = (iy * G + ix) * 2, q = p + G * 2;
                const dx = (g[p] * (1 - fx) + g[p + 2] * fx) * (1 - fy) + (g[q] * (1 - fx) + g[q + 2] * fx) * fy, dy = (g[p + 1] * (1 - fx) + g[p + 3] * fx) * (1 - fy) + (g[q + 1] * (1 - fx) + g[q + 3] * fx) * fy;
                if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) { continue; }
                const X = Math.max(0, Math.min(w - 1.001, x + dx)), Y = Math.max(0, Math.min(h - 1.001, y + dy)), sx = X | 0, sy = Y | 0, tx = X - sx, ty = Y - sy, i = (y * w + x) * 4, a0 = (sy * w + sx) * 4, b0 = a0 + (sx < w - 1 ? 4 : 0), c0 = a0 + (sy < h - 1 ? w * 4 : 0), e0 = c0 + (sx < w - 1 ? 4 : 0), k0 = (1 - tx) * (1 - ty) * d[a0 + 3], k1 = tx * (1 - ty) * d[b0 + 3], k2 = (1 - tx) * ty * d[c0 + 3], k3 = tx * ty * d[e0 + 3], s = k0 + k1 + k2 + k3;
                if (s > 0) { for (let c = 0; c < 3; c++) { out[i + c] = (d[a0 + c] * k0 + d[b0 + c] * k1 + d[c0 + c] * k2 + d[e0 + c] * k3) / s + 0.5; } }
                out[i + 3] = s + 0.5;
            }
        }
        return out;
    }
};
self.onmessage = function (e) {
    const m = e.data;
    try { const d = JOBS[m.name](m.a); self.postMessage({ id: m.id, d: d }, [d.buffer]); } catch (err) { self.postMessage({ id: m.id, error: String(err && err.message || err) }); }
};
