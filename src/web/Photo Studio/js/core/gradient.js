/*
    Photo Studio - gradients
        { name, stops: [{ p, c: [r, g, b] | "fg" | "bg", m }], alphas: [{ p, a, m }], smooth }
    p 0..1, a 0..1; m is the place of the middle between this stop and the next, 0..1.
*/

const C = function (p, c, m) { return { p: p, c: c, m: m === undefined ? 0.5 : m }; }, A = function (p, a) { return { p: p, a: a, m: 0.5 }; };
const full = [A(0, 1), A(1, 1)];
export const GRADIENTS = [
    { name: "Foreground to Background", stops: [C(0, "fg"), C(1, "bg")], alphas: full },
    { name: "Foreground to Transparent", stops: [C(0, "fg"), C(1, "fg")], alphas: [A(0, 1), A(1, 0)] },
    { name: "Black, White", stops: [C(0, [0, 0, 0]), C(1, [255, 255, 255])], alphas: full },
    { name: "Red, Green", stops: [C(0, [230, 0, 27]), C(1, [0, 96, 27])], alphas: full },
    { name: "Violet, Orange", stops: [C(0, [41, 10, 89]), C(1, [255, 124, 0])], alphas: full },
    { name: "Blue, Red, Yellow", stops: [C(0, [10, 0, 178]), C(0.5, [255, 0, 0]), C(1, [255, 252, 0])], alphas: full },
    { name: "Blue, Yellow, Blue", stops: [C(0, [11, 1, 184]), C(0.5, [253, 250, 3]), C(1, [11, 2, 170])], alphas: full },
    { name: "Orange, Yellow, Orange", stops: [C(0, [255, 110, 2]), C(0.5, [255, 255, 0]), C(1, [255, 109, 0])], alphas: full },
    { name: "Violet, Green, Orange", stops: [C(0, [111, 21, 108]), C(0.5, [0, 96, 27]), C(1, [253, 124, 0])], alphas: full },
    { name: "Yellow, Violet, Orange, Blue", stops: [C(0, [249, 230, 0]), C(0.35, [111, 21, 108]), C(0.65, [253, 124, 0]), C(1, [0, 40, 116])], alphas: full },
    { name: "Copper", stops: [C(0, [151, 70, 26]), C(0.3, [251, 216, 197]), C(0.83, [108, 46, 22]), C(1, [239, 219, 205])], alphas: full },
    { name: "Chrome", stops: [C(0, [41, 137, 204]), C(0.5, [255, 255, 255]), C(0.52, [144, 106, 0]), C(0.64, [217, 159, 0]), C(1, [255, 255, 255])], alphas: full },
    { name: "Spectrum", stops: [C(0, [255, 0, 0]), C(0.17, [255, 0, 255]), C(0.33, [0, 0, 255]), C(0.5, [0, 255, 255]), C(0.67, [0, 255, 0]), C(0.83, [255, 255, 0]), C(1, [255, 0, 0])], alphas: full },
    { name: "Transparent Rainbow", stops: [C(0, [255, 0, 0]), C(0.3, [255, 252, 0]), C(0.45, [1, 180, 57]), C(0.6, [0, 234, 255]), C(0.8, [0, 3, 144]), C(1, [255, 0, 198])], alphas: [A(0, 0), A(0.2, 1), A(0.8, 1), A(1, 0)] },
    { name: "Transparent Stripes", stops: [C(0, "fg"), C(1, "fg")], alphas: [A(0, 1), A(0.249, 1), A(0.25, 0), A(0.499, 0), A(0.5, 1), A(0.749, 1), A(0.75, 0), A(1, 0)] }
];

function at(list, t, get) {
    if (t <= list[0].p) { return get(list[0], list[0], 0); }
    for (let i = 0; i + 1 < list.length; i++) {
        const a = list[i], b = list[i + 1];
        if (t <= b.p) {
            const d = b.p - a.p, u = d > 0 ? (t - a.p) / d : 1, m = Math.max(0.01, Math.min(0.99, a.m === undefined ? 0.5 : a.m));
            return get(a, b, u < m ? u / m / 2 : 0.5 + (u - m) / (1 - m) / 2);
        }
    }
    return get(list[list.length - 1], list[list.length - 1], 0);
}
function real(c, fg, bg) { return c === "fg" ? fg || [0, 0, 0] : c === "bg" ? bg || [255, 255, 255] : c; }

// n RGBA entries, 0..255, colours not multiplied
export function table(g, n, fg, bg, reverse) {
    const s = g.stops.slice().sort(function (a, b) { return a.p - b.p; }), l = (g.alphas && g.alphas.length ? g.alphas : full).slice().sort(function (a, b) { return a.p - b.p; }), out = new Float32Array(n * 4), k = g.stops.length < 3 ? 0 : g.smooth === undefined ? 1 : g.smooth;
    for (let i = 0; i < n; i++) {
        const t = reverse ? 1 - i / (n - 1) : i / (n - 1);
        // smoothness rounds the way from stop to stop a little
        const ease = function (u) { return u + (u * u * (3 - 2 * u) - u) * 0.35 * k; };
        at(s, t, function (a, b, u) { const p = real(a.c, fg, bg), q = real(b.c, fg, bg), e = ease(u); for (let c = 0; c < 3; c++) { out[i * 4 + c] = p[c] + (q[c] - p[c]) * e; } });
        out[i * 4 + 3] = 255 * at(l, t, function (a, b, u) { return a.a + (b.a - a.a) * ease(u); });
    }
    return out;
}

/*
    place(type, x0, y0, x1, y1) -> fn(x, y) -> 0..1 (not limited)
    linear, radial, angle, reflected, diamond
*/
export function place(type, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0, n = dx * dx + dy * dy || 1e-9, len = Math.sqrt(n), base = Math.atan2(dy, dx);
    if (type === "radial") { return function (x, y) { return Math.hypot(x - x0, y - y0) / len; }; }
    if (type === "angle") { return function (x, y) { const a = (Math.atan2(y - y0, x - x0) - base) / (2 * Math.PI); return a - Math.floor(a); }; }
    if (type === "reflected") { return function (x, y) { return Math.abs((x - x0) * dx + (y - y0) * dy) / n; }; }
    if (type === "diamond") { return function (x, y) { const u = ((x - x0) * dx + (y - y0) * dy) / n, v = ((y - y0) * dx - (x - x0) * dy) / n; return Math.abs(u) + Math.abs(v); }; }
    return function (x, y) { return ((x - x0) * dx + (y - y0) * dy) / n; };
}
// ends of a gradient that fills a box at an angle, as fill layers and layer styles use it
export function boxLine(type, b, angle, scale, ox, oy) {
    const a = -angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), k = (scale || 100) / 100, cx = b.x + b.w / 2 + (ox || 0), cy = b.y + b.h / 2 + (oy || 0);
    const reach = (type === "radial" || type === "angle" || type === "diamond" ? Math.max(b.w, b.h) / 2 : Math.min(Math.abs(c) > 1e-6 ? b.w / 2 / Math.abs(c) : Infinity, Math.abs(s) > 1e-6 ? b.h / 2 / Math.abs(s) : Infinity)) * k;
    return type === "linear" ? [cx - c * reach, cy - s * reach, cx + c * reach, cy + s * reach] : [cx, cy, cx + c * reach, cy + s * reach];
}
