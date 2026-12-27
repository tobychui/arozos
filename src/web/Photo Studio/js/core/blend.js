/*
    Photo Studio - blend modes. The keys are the four letters documents use.
    The display blends on the graphics card (js/app/gl.js holds the same
    formulas); the functions here are for painting and filling.
*/

export const MODES = [
    ["norm", "Normal"], ["diss", "Dissolve"], null,
    ["dark", "Darken"], ["mul ", "Multiply"], ["idiv", "Color Burn"], ["lbrn", "Linear Burn"], ["dkCl", "Darker Color"], null,
    ["lite", "Lighten"], ["scrn", "Screen"], ["div ", "Color Dodge"], ["lddg", "Linear Dodge (Add)"], ["lgCl", "Lighter Color"], null,
    ["over", "Overlay"], ["sLit", "Soft Light"], ["hLit", "Hard Light"], ["vLit", "Vivid Light"], ["lLit", "Linear Light"], ["pLit", "Pin Light"], ["hMix", "Hard Mix"], null,
    ["diff", "Difference"], ["smud", "Exclusion"], ["fsub", "Subtract"], ["fdiv", "Divide"], null,
    ["hue ", "Hue"], ["sat ", "Saturation"], ["colr", "Color"], ["lum ", "Luminosity"]
];
export const MODE_IDS = MODES.filter(Boolean).map(function (m) { return m[0]; });
export function modeName(k) { const m = MODES.find(function (q) { return q && q[0] === k; }); return k === "pass" ? "Pass Through" : m ? m[1] : "Normal"; }

function burn(b, s) { return b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s); }
function dodge(b, s) { return b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s)); }
function hard(b, s) { return s <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s); }
const ONE = {
    "norm": function (b, s) { return s; }, "diss": function (b, s) { return s; },
    "dark": Math.min, "lite": Math.max,
    "mul ": function (b, s) { return b * s; }, "scrn": function (b, s) { return b + s - b * s; },
    "idiv": burn, "div ": dodge,
    "lbrn": function (b, s) { return Math.max(0, b + s - 1); }, "lddg": function (b, s) { return Math.min(1, b + s); },
    "over": function (b, s) { return hard(s, b); }, "hLit": hard,
    "sLit": function (b, s) { return s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b); },
    "vLit": function (b, s) { return s <= 0.5 ? burn(b, 2 * s) : dodge(b, 2 * s - 1); },
    "lLit": function (b, s) { return Math.max(0, Math.min(1, b + 2 * s - 1)); },
    "pLit": function (b, s) { return s <= 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1); },
    "hMix": function (b, s) { return b + s >= 1 ? 1 : 0; },
    "diff": function (b, s) { return Math.abs(b - s); }, "smud": function (b, s) { return b + s - 2 * b * s; },
    "fsub": function (b, s) { return Math.max(0, b - s); }, "fdiv": function (b, s) { return s <= 0 ? (b <= 0 ? 0 : 1) : Math.min(1, b / s); }
};
function L(c) { return 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]; }
function setL(c, l, o) {
    const d = l - L(c);
    let r = c[0] + d, g = c[1] + d, b = c[2] + d;
    const m = 0.3 * r + 0.59 * g + 0.11 * b, n = Math.min(r, g, b), x = Math.max(r, g, b);
    if (n < 0) { const k = m / (m - n); r = m + (r - m) * k; g = m + (g - m) * k; b = m + (b - m) * k; }
    if (x > 1) { const k = (1 - m) / (x - m); r = m + (r - m) * k; g = m + (g - m) * k; b = m + (b - m) * k; }
    o[0] = r; o[1] = g; o[2] = b;
}
function S(c) { return Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]); }
const tmp = [0, 0, 0];
function setS(c, s) { const n = Math.min(c[0], c[1], c[2]), d = S(c); for (let i = 0; i < 3; i++) { tmp[i] = d > 0 ? (c[i] - n) * s / d : 0; } return tmp; }
const ALL = {
    "hue ": function (b, s, o) { setL(setS(s, S(b)), L(b), o); }, "sat ": function (b, s, o) { setL(setS(b, S(s)), L(b), o); },
    "colr": function (b, s, o) { setL(s, L(b), o); }, "lum ": function (b, s, o) { setL(b, L(s), o); },
    "dkCl": function (b, s, o) { const p = L(s) < L(b) ? s : b; o[0] = p[0]; o[1] = p[1]; o[2] = p[2]; }, "lgCl": function (b, s, o) { const p = L(s) > L(b) ? s : b; o[0] = p[0]; o[1] = p[1]; o[2] = p[2]; }
};

// fn(backdrop, source, out) with values 0..1
export function blender(mode) {
    if (ALL[mode]) { return ALL[mode]; }
    const f = ONE[mode] || ONE.norm;
    return function (b, s, o) { o[0] = f(b[0], s[0]); o[1] = f(b[1], s[1]); o[2] = f(b[2], s[2]); };
}

/*
    Lay colour over RGBA samples in place.
        d, max     the samples and their largest value
        src        RGBA samples of the same size, or one colour [r, g, b] in d's scale
        cover(i)   how much of it, 0..1, for pixel i
        mode       blend mode key, or "clear" (makes transparent) or "behind"
        lock       keep the transparency as it is
*/
export function lay(d, max, src, cover, mode, lock) {
    const one = src && src.length === 3, n = d.length >> 2, f = mode === "norm" || mode === "diss" || mode === "clear" || mode === "behind" ? null : blender(mode), b = [0, 0, 0], s = [0, 0, 0], o = [0, 0, 0];
    let r = one ? src[0] : 0, g = one ? src[1] : 0, bl = one ? src[2] : 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
        let a = cover(i);
        if (a <= 0) { continue; }
        const ab = d[p + 3] / max;
        if (mode === "clear") { d[p + 3] = d[p + 3] * (1 - a) + 0.5 | 0; continue; }
        if (!one) { r = src[p]; g = src[p + 1]; bl = src[p + 2]; a *= src[p + 3] / max; if (a <= 0) { continue; } }
        if (mode === "diss") { if (a < 1 && noise(i) >= a) { continue; } a = 1; }
        if (mode === "behind") {
            const ar = ab + a * (1 - ab);
            if (ab >= 1 || ar <= 0) { continue; }
            const k = a * (1 - ab) / ar;
            d[p] = d[p] + (r - d[p]) * k + 0.5 | 0; d[p + 1] = d[p + 1] + (g - d[p + 1]) * k + 0.5 | 0; d[p + 2] = d[p + 2] + (bl - d[p + 2]) * k + 0.5 | 0; d[p + 3] = ar * max + 0.5 | 0;
            continue;
        }
        if (lock && ab <= 0) { continue; }
        const ar = lock ? ab : ab + a - ab * a, k = lock ? a : a / ar;
        let cr = r, cg = g, cb = bl;
        if (f && ab > 0) {
            b[0] = d[p] / max; b[1] = d[p + 1] / max; b[2] = d[p + 2] / max;
            s[0] = r / max; s[1] = g / max; s[2] = bl / max;
            f(b, s, o);
            const w = lock ? 1 : ab;
            cr = r + (o[0] * max - r) * w; cg = g + (o[1] * max - g) * w; cb = bl + (o[2] * max - bl) * w;
        }
        d[p] = d[p] + (cr - d[p]) * k + 0.5 | 0;
        d[p + 1] = d[p + 1] + (cg - d[p + 1]) * k + 0.5 | 0;
        d[p + 2] = d[p + 2] + (cb - d[p + 2]) * k + 0.5 | 0;
        if (!lock) { d[p + 3] = ar * max + 0.5 | 0; }
    }
}
function noise(i) { let x = Math.imul(i + 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return (x >>> 0) / 4294967296; }
