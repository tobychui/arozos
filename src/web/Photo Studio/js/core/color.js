/*
    Photo Studio - colour spaces. Colours are arrays of 0..255 unless a
    function says otherwise.
*/

export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
export function lum(r, g, b) { return 0.3 * r + 0.59 * g + 0.11 * b; }

export function toHex(c) { return "#" + [0, 1, 2].map(function (i) { return Math.round(clamp(c[i], 0, 255)).toString(16).padStart(2, "0"); }).join(""); }
export function fromHex(s) {
    let h = String(s).trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(h)) { h = h.replace(/./g, "$&$&"); }
    return /^[0-9a-f]{6}$/i.test(h) ? [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)] : null;
}
export function css(c, a) { return "rgba(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + "," + (a === undefined ? 1 : a) + ")"; }

// h 0..360, s and b 0..100
export function toHsb(c) {
    const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255, mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
    let h = 0;
    if (d) { h = mx === r ? (g - b) / d : mx === g ? 2 + (b - r) / d : 4 + (r - g) / d; h = (h * 60 + 360) % 360; }
    return [h, mx ? d / mx * 100 : 0, mx * 100];
}
export function fromHsb(h, s, b) {
    h = ((h % 360) + 360) % 360 / 60; s /= 100; b /= 100;
    const i = Math.floor(h), f = h - i, p = b * (1 - s), q = b * (1 - s * f), t = b * (1 - s * (1 - f));
    const c = [[b, t, p], [q, b, p], [p, b, t], [p, q, b], [t, p, b], [b, p, q]][i % 6];
    return [c[0] * 255, c[1] * 255, c[2] * 255];
}
function lin(v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
function gam(v) { return 255 * clamp(v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055, 0, 1); }
// D50 Lab, as documents store it
export function toLab(c) {
    const r = lin(c[0]), g = lin(c[1]), b = lin(c[2]);
    const f = function (t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; };
    const x = f((0.4360747 * r + 0.3850649 * g + 0.1430804 * b) / 0.96422), y = f(0.2225045 * r + 0.7168786 * g + 0.0606169 * b), z = f((0.0139322 * r + 0.0971045 * g + 0.7141733 * b) / 0.82521);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
export function fromLab(L, a, b) {
    const y = (L + 16) / 116, x = y + a / 500, z = y - b / 200;
    const f = function (t) { return t > 0.206893 ? t * t * t : (t - 16 / 116) / 7.787; };
    const X = f(x) * 0.96422, Y = f(y), Z = f(z) * 0.82521;
    return [gam(3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z), gam(-0.9787684 * X + 1.9161415 * Y + 0.0334540 * Z), gam(0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z)];
}
// c, m, y, k 0..1 of ordinary coated paper to sRGB (a polynomial fitted to a press profile)
export function fromCmyk(c, m, y, k) {
    const r = 255 + c * (-4.387332384609988 * c + 54.48615194189176 * m + 18.82290502165302 * y + 212.25662451639585 * k - 285.2331026137004) + m * (1.7149763477362134 * m - 5.6096736904047315 * y - 17.873870861415444 * k - 5.497006427196366) + y * (-2.5217340131683033 * y - 21.248923337353073 * k + 17.5119270841813) + k * (-21.86122147463605 * k - 189.48180835922747);
    const g = 255 + c * (8.841041422036149 * c + 60.118027045597366 * m + 6.871425592049007 * y + 31.159100130055922 * k - 79.2970844816548) + m * (-15.310361306967817 * m + 17.575251261109482 * y + 131.35250912493976 * k - 190.9453302588951) + y * (4.444339102852739 * y + 9.8632861493405 * k - 24.86741582555878) + k * (-20.737325471181034 * k - 187.80453709719578);
    const b = 255 + c * (0.8842522430003296 * c + 8.078677503112928 * m + 30.89978309703729 * y - 0.23883238689178934 * k - 14.183576799673286) + m * (10.49593273432072 * m + 63.02378494754052 * y + 50.606957656360734 * k - 112.23884253719248) + y * (0.03296041114873217 * y + 115.60384449646641 * k - 193.58209356861505) + k * (-22.33816807309886 * k - 180.12613974708367);
    return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
}
// a plain separation, 0..100, for the colour picker
export function toCmyk(c) {
    const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255, k = 1 - Math.max(r, g, b);
    return k >= 1 ? [0, 0, 0, 100] : [(1 - r - k) / (1 - k) * 100, (1 - g - k) / (1 - k) * 100, (1 - b - k) / (1 - k) * 100, k * 100];
}
export function plainCmyk(c, m, y, k) { return [c, m, y].map(function (v) { return 255 * (1 - v / 100) * (1 - k / 100); }); }

// all values 0..1, result written to o
export function rgbHsl(r, g, b, o) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (d > 1e-7) { s = d / (l > 0.5 ? 2 - mx - mn : mx + mn); h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h /= 6; }
    o[0] = h; o[1] = s; o[2] = l;
}
export function hslRgb(h, s, l, o) {
    if (s <= 0) { o[0] = o[1] = o[2] = l; return; }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    for (let i = 0; i < 3; i++) {
        let t = h + (1 - i) / 3;
        t -= Math.floor(t);
        o[i] = t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
    }
}
