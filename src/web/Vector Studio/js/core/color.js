/*
    Vector Studio - colours and paints

    Colours are "#rrggbb" strings. A paint is
        null                                    nothing
        { t: "solid", c, a }                    a is the opacity, 1 when missing
        { t: "lin" | "rad", stops, m, fx, fy }  stops: [{ o, c, a }]
    The matrix m of a gradient maps its unit space to the document: a linear
    gradient runs from 0,0 to 1,0; a radial one fills the circle of radius 1
    around 0,0 with its focus at fx, fy.
*/

import { mul, det, inv } from "./geom.js";

export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

export function hex(r, g, b) {
    return "#" + [r, g, b].map(function (v) {
        return ("0" + Math.round(clamp(v, 0, 255)).toString(16)).slice(-2);
    }).join("");
}

export function rgbOf(c) {
    const n = parseInt(String(c).slice(1), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHsb(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d > 0) {
        if (mx === r) { h = ((g - b) / d + 6) % 6; } else if (mx === g) { h = (b - r) / d + 2; } else { h = (r - g) / d + 4; }
    }
    return [h * 60, mx > 0 ? d / mx * 100 : 0, mx * 100];
}

export function hsbToRgb(h, s, b) {
    h = (((h % 360) + 360) % 360) / 60;
    s = clamp(s, 0, 100) / 100;
    b = clamp(b, 0, 100) / 100;
    const f = function (n) { const k = (n + h) % 6; return 255 * (b - b * s * Math.max(0, Math.min(k, 4 - k, 1))); };
    return [f(5), f(3), f(1)];
}

export function hslToRgb(h, s, l) {
    s = clamp(s, 0, 100) / 100;
    l = clamp(l, 0, 100) / 100;
    const a = s * Math.min(l, 1 - l);
    const f = function (n) { const k = (n + ((h % 360) + 360) % 360 / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    return [f(0), f(8), f(4)];
}

// plain conversions without a colour profile
export function rgbToCmyk(r, g, b) {
    const k = 1 - Math.max(r, g, b) / 255;
    if (k >= 1) { return [0, 0, 0, 100]; }
    return [(1 - r / 255 - k) / (1 - k) * 100, (1 - g / 255 - k) / (1 - k) * 100, (1 - b / 255 - k) / (1 - k) * 100, k * 100];
}
export function cmykToRgb(c, m, y, k) {
    const f = function (v) { return 255 * (1 - clamp(v, 0, 100) / 100) * (1 - clamp(k, 0, 100) / 100); };
    return [f(c), f(m), f(y)];
}

export function mix(a, b, t) {
    const p = rgbOf(a), q = rgbOf(b);
    return hex(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t);
}

const NAMES = "aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 " +
    "blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e " +
    "coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b " +
    "darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 " +
    "darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f " +
    "darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff " +
    "firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 " +
    "gray 808080 grey 808080 green 008000 greenyellow adff2f honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 " +
    "khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 " +
    "lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a " +
    "lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 " +
    "lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 " +
    "mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 " +
    "midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 " +
    "olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee " +
    "palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 " +
    "rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 " +
    "seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa " +
    "springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 " +
    "white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32";
let nameMap = null;

// a CSS colour: { c, a }, or null when it is not one
export function parseColor(text) {
    const s = String(text || "").trim().toLowerCase();
    let m = /^#([0-9a-f]{3,8})$/.exec(s);
    if (m) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) { h = h.replace(/./g, "$&$&"); }
        if (h.length === 6) { return { c: "#" + h, a: 1 }; }
        if (h.length === 8) { return { c: "#" + h.slice(0, 6), a: parseInt(h.slice(6), 16) / 255 }; }
        return null;
    }
    m = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(s);
    if (m) {
        const p = m[2].split(/[\s,/]+/).filter(Boolean);
        if (p.length < 3) { return null; }
        const v = function (t, full) { return /%$/.test(t) ? parseFloat(t) / 100 * full : parseFloat(t); };
        const a = p.length > 3 ? clamp(v(p[3], 1), 0, 1) : 1;
        const c = m[1] === "rgb" ? [v(p[0], 255), v(p[1], 255), v(p[2], 255)] : hslToRgb(parseFloat(p[0]), parseFloat(p[1]), parseFloat(p[2]));
        return c.every(isFinite) ? { c: hex(c[0], c[1], c[2]), a: isFinite(a) ? a : 1 } : null;
    }
    if (s === "transparent") { return { c: "#000000", a: 0 }; }
    if (!nameMap) {
        nameMap = new Map();
        const l = NAMES.split(" ");
        for (let i = 0; i < l.length; i += 2) { nameMap.set(l[i], "#" + l[i + 1]); }
    }
    return nameMap.has(s) ? { c: nameMap.get(s), a: 1 } : null;
}

/* ---------- paints ---------- */

export function solid(c, a) { return a === undefined || a >= 1 ? { t: "solid", c: c } : { t: "solid", c: c, a: a }; }
export function isGradient(p) { return !!p && (p.t === "lin" || p.t === "rad"); }

export function clonePaint(p) {
    if (!p) { return null; }
    const o = Object.assign({}, p);
    if (p.stops) { o.stops = p.stops.map(function (s) { return Object.assign({}, s); }); }
    if (p.m) { o.m = p.m.slice(); }
    return o;
}

export function mapPaint(m, p) {
    if (!isGradient(p) || !p.m) { return p; }
    const o = clonePaint(p);
    o.m = mul(m, p.m);
    return o;
}

// lay a gradient across a box; angle in degrees, counter-clockwise
export function fitGradient(p, box, angle) {
    const o = clonePaint(p), cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
    const w = Math.max(1e-3, box.x1 - box.x0), h = Math.max(1e-3, box.y1 - box.y0);
    if (p.t === "lin") {
        const a = (angle || 0) * Math.PI / 180, c = Math.cos(a), s = -Math.sin(a);
        const l = Math.abs(w * c) + Math.abs(h * s);
        o.m = [c * l, s * l, -s * l, c * l, cx - c * l / 2, cy - s * l / 2];
    } else {
        const r = Math.max(w, h) / 2;
        o.m = [r, 0, 0, r, cx, cy];
    }
    return o;
}

export function gradientAngle(p) { return p.m ? Math.round(-Math.atan2(p.m[1], p.m[0]) * 1800 / Math.PI) / 10 : 0; }

export function cleanStops(stops) {
    const out = (stops || []).map(function (s) {
        return { o: clamp(+s.o || 0, 0, 1), c: /^#[0-9a-f]{6}$/i.test(s.c) ? s.c.toLowerCase() : "#000000", a: s.a === undefined ? 1 : clamp(+s.a, 0, 1) };
    }).sort(function (a, b) { return a.o - b.o; });
    if (!out.length) { return [{ o: 0, c: "#ffffff", a: 1 }, { o: 1, c: "#000000", a: 1 }]; }
    if (out.length === 1) { out.push(Object.assign({}, out[0], { o: 1 })); }
    return out;
}

export function stopAt(stops, t) {
    if (t <= stops[0].o) { return stops[0]; }
    for (let i = 1; i < stops.length; i++) {
        if (t <= stops[i].o) {
            const a = stops[i - 1], b = stops[i], f = (t - a.o) / Math.max(1e-9, b.o - a.o);
            return { o: t, c: mix(a.c, b.c, f), a: a.a + (b.a - a.a) * f };
        }
    }
    return stops[stops.length - 1];
}

// the paint colour at a point of the document
export function paintAt(p, x, y) {
    if (!p) { return null; }
    if (p.t === "solid") { return p.c; }
    if (!isGradient(p) || !p.m || Math.abs(det(p.m)) < 1e-12) { return p.stops ? p.stops[0].c : "#808080"; }
    const i = inv(p.m), u = i[0] * x + i[2] * y + i[4], v = i[1] * x + i[3] * y + i[5];
    return stopAt(p.stops, clamp(p.t === "lin" ? u : Math.hypot(u, v), 0, 1)).c;
}

// a value read from a file or from storage
export function cleanPaint(p) {
    if (!p || typeof p !== "object") { return null; }
    if (p.t === "solid" && /^#[0-9a-f]{6}$/i.test(p.c)) { return solid(p.c.toLowerCase(), p.a === undefined ? 1 : clamp(+p.a || 0, 0, 1)); }
    if (p.t === "lin" || p.t === "rad") {
        const o = { t: p.t, stops: cleanStops(p.stops), m: Array.isArray(p.m) && p.m.length === 6 && p.m.every(isFinite) ? p.m.map(Number) : [100, 0, 0, 100, 0, 0] };
        if (p.fx || p.fy) { o.fx = clamp(+p.fx || 0, -1, 1); o.fy = clamp(+p.fy || 0, -1, 1); }
        return o;
    }
    return null;
}

/* ---------- library ---------- */

export const SWATCHES = [
    { name: "Basic", colors: ["#ffffff", "#000000", "#ed1c24", "#ffde17", "#00a651", "#00aeef", "#2e3192", "#ec008c"] },
    { name: "Default", colors: ["#c1272d", "#ed1c24", "#f15a24", "#f7931e", "#fbb03b", "#fcee21", "#d9e021", "#8cc63f", "#39b54a", "#009245",
        "#006837", "#22b573", "#00a99d", "#29abe2", "#0071bc", "#2e3192", "#1b1464", "#662d91", "#93278f", "#9e005d", "#d4145a", "#ed1e79"] },
    { name: "Browns", colors: ["#c7b299", "#998675", "#736357", "#534741", "#c69c6d", "#a67c52", "#8c6239", "#754c24", "#603813", "#42210b"] },
    { name: "Grays", colors: ["#000000", "#1a1a1a", "#333333", "#4d4d4d", "#666666", "#808080", "#999999", "#b3b3b3", "#cccccc", "#e6e6e6", "#f2f2f2"] },
    { name: "Web", colors: ["#1abc9c", "#2ecc71", "#3498db", "#9b59b6", "#34495e", "#f1c40f", "#e67e22", "#e74c3c", "#ecf0f1", "#95a5a6"] }
];

export const GRADIENTS = [
    { t: "lin", stops: [{ o: 0, c: "#ffffff", a: 1 }, { o: 1, c: "#000000", a: 1 }] },
    { t: "rad", stops: [{ o: 0, c: "#ffffff", a: 1 }, { o: 1, c: "#000000", a: 1 }] },
    { t: "lin", stops: [{ o: 0, c: "#fbb03b", a: 1 }, { o: 1, c: "#ed1c24", a: 1 }] },
    { t: "lin", stops: [{ o: 0, c: "#29abe2", a: 1 }, { o: 1, c: "#1b1464", a: 1 }] },
    { t: "lin", stops: [{ o: 0, c: "#d9e021", a: 1 }, { o: 1, c: "#009245", a: 1 }] },
    { t: "lin", stops: [{ o: 0, c: "#ff7bac", a: 1 }, { o: 0.5, c: "#93278f", a: 1 }, { o: 1, c: "#1b1464", a: 1 }] },
    { t: "lin", stops: [{ o: 0, c: "#000000", a: 1 }, { o: 1, c: "#000000", a: 0 }] },
    { t: "rad", stops: [{ o: 0, c: "#fcee21", a: 1 }, { o: 1, c: "#f15a24", a: 1 }] }
];

// matching colours for the Color Guide: hue turns and share of saturation and brightness
export const HARMONIES = {
    "Complementary": [[0, 1, 1], [0, 0.6, 1], [0, 1, 0.6], [180, 1, 1], [180, 0.6, 1]],
    "Split Complementary": [[0, 1, 1], [0, 0.5, 1], [150, 1, 1], [210, 1, 1], [210, 0.6, 0.8]],
    "Analogous": [[-30, 1, 1], [-15, 1, 1], [0, 1, 1], [15, 1, 1], [30, 1, 1]],
    "Triad": [[0, 1, 1], [0, 0.6, 0.8], [120, 1, 1], [240, 1, 1], [240, 0.6, 1]],
    "Tetrad": [[0, 1, 1], [90, 1, 1], [180, 1, 1], [270, 1, 1], [0, 0.5, 0.7]],
    "Pentagram": [[0, 1, 1], [72, 1, 1], [144, 1, 1], [216, 1, 1], [288, 1, 1]],
    "Monochromatic": [[0, 1, 1], [0, 0.75, 1], [0, 0.5, 1], [0, 1, 0.75], [0, 1, 0.5]]
};

export function harmony(c, rule) {
    const v = rgbToHsb.apply(null, rgbOf(c));
    return (HARMONIES[rule] || HARMONIES.Complementary).map(function (h) {
        const r = hsbToRgb(v[0] + h[0], v[1] * h[1], v[2] * h[2]);
        return hex(r[0], r[1], r[2]);
    });
}
