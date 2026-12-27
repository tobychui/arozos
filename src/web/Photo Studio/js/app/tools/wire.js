/*
    Photo Studio - edges for the Magnetic Lasso: the nearest strong edge, and
    a line along edges between two places. Only the part between the two
    places is looked at, so it stays quick in large pictures.
*/

import { wire } from "../../core/select.js";

export function flowEdge(st, d) {
    const W = st.w, H = st.h, g = new Float32Array(W * H);
    for (let i = 0, p = 0; i < g.length; i++, p += 4) { g[i] = 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2]; }
    const clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); }, e = function (x, y) { if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) { return 0; } const i = y * W + x; return Math.hypot(g[i + 1] - g[i - 1], g[i + W] - g[i - W]); };
    return {
        near: function (x, y, r, contrast) {
            x = clamp(Math.floor(x), 0, W - 1); y = clamp(Math.floor(y), 0, H - 1);
            let best = 0, at = [x, y];
            r = Math.min(40, Math.round(r));
            for (let v = Math.max(0, y - r); v <= Math.min(H - 1, y + r); v++) { for (let u = Math.max(0, x - r); u <= Math.min(W - 1, x + r); u++) { const q = Math.hypot(u - x, v - y); if (q > r) { continue; } const s = e(u, v) * (1 - q / r * 0.5); if (s > best) { best = s; at = [u, v]; } } }
            return best >= contrast * 2.55 * 0.5 ? at : [x, y];
        },
        line: function (a, b) {
            const m = 18, x0 = clamp(Math.min(a[0], b[0]) - m, 0, W - 1), y0 = clamp(Math.min(a[1], b[1]) - m, 0, H - 1), x1 = clamp(Math.max(a[0], b[0]) + m, 0, W - 1), y1 = clamp(Math.max(a[1], b[1]) + m, 0, H - 1), w = x1 - x0 + 1, h = y1 - y0 + 1;
            // a jump over half of the picture is a straight line
            if (w * h > 400000) { return [b]; }
            const c = new Float32Array(w * h);
            for (let y = 0; y < h; y++) { c.set(g.subarray((y0 + y) * W + x0, (y0 + y) * W + x0 + w), y * w); }
            return wire(c, w, h, [clamp(a[0], x0, x1) - x0, clamp(a[1], y0, y1) - y0], [clamp(b[0], x0, x1) - x0, clamp(b[1], y0, y1) - y0]).slice(1).map(function (p) { return [p[0] + x0, p[1] + y0]; });
        }
    };
}
