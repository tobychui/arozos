/*
    Photo Studio - the shapes of the Custom Shape tool. All of them are drawn
    for this app and lie in a square from 0 to 1.
*/

import { app } from "../state.js";
import { pt, sub, ellipse, rect, polygon, roundRect, mapSubs, bounds } from "../../core/path.js";

// a path written like SVG (M L C Z, absolute, in a box of 100) as subpaths
function draw(d, op) {
    const t = d.match(/[MLCZ]|-?[\d.]+/g), out = [];
    let i = 0, p = null, c = "";
    const n = function () { return +t[i++] / 100; };
    while (i < t.length) {
        if (/[MLCZ]/.test(t[i])) { c = t[i++]; }
        if (c === "M") { p = []; out.push(sub(p, false, out.length ? op || "xor" : "add")); p.push(pt(n(), n())); c = "L"; } else if (c === "L") { p.push(pt(n(), n())); } else if (c === "C") { const a = p[p.length - 1], x1 = n(), y1 = n(), x2 = n(), y2 = n(), x = n(), y = n(); p[p.length - 1] = pt(a.x, a.y, a.ax, a.ay, x1, y1); p.push(pt(x, y, x2, y2)); } else { out[out.length - 1].closed = true; const f = p[0], l = p[p.length - 1]; if (p.length > 2 && Math.hypot(f.x - l.x, f.y - l.y) < 1e-6) { p.pop(); p[0] = pt(f.x, f.y, l.ax, l.ay, f.bx, f.by); } }
    }
    return out;
}
// brought to fill the square, k is width by height
function unit(subs) { const b = bounds(subs); return { subs: mapSubs(subs, function (x, y) { return [(x - b.x) / b.w, (y - b.y) / b.h]; }), k: b.w / b.h }; }
const make = function (id, name, subs) { return Object.assign({ id: id, name: name }, unit(subs)); };
const inner = function (s) { s.op = "xor"; return s; };
const ring = function (a, b) { return [ellipse(0.5 - a, 0.5 - a, 2 * a, 2 * a), inner(ellipse(0.5 - b, 0.5 - b, 2 * b, 2 * b))]; };
let list = null;
function built() {
    const rays = function (n, a, b, w) { const o = []; for (let i = 0; i < n; i++) { const t = i / n * 2 * Math.PI, c = Math.cos(t), s = Math.sin(t); o.push(sub([pt(0.5 + c * a - s * w, 0.5 + s * a + c * w), pt(0.5 + c * b, 0.5 + s * b), pt(0.5 + c * a + s * w, 0.5 + s * a - c * w)])); } return o; };
    const gear = function (n) { const p = []; for (let i = 0; i < n; i++) { const t = i / n * 2 * Math.PI, d = Math.PI / n; [[-0.62, 0.37], [-0.4, 0.5], [0.4, 0.5], [0.62, 0.37]].forEach(function (q) { p.push(pt(0.5 + Math.cos(t + d * q[0]) * q[1], 0.5 + Math.sin(t + d * q[0]) * q[1])); }); } return [sub(p), inner(ellipse(0.34, 0.34, 0.32, 0.32))]; };
    const flower = function (n) { const p = []; for (let i = 0; i < n; i++) { const t = i / n * 2 * Math.PI, d = Math.PI / n, at = function (a, r) { return [0.5 + Math.cos(a) * r, 0.5 + Math.sin(a) * r]; }, a = at(t - d, 0.18), b = at(t, 0.5), l = at(t - d * 1.1, 0.5), r = at(t + d * 1.1, 0.5); p.push(pt(a[0], a[1], a[0], a[1], l[0] * 0.5 + a[0] * 0.5, l[1] * 0.5 + a[1] * 0.5)); p.push(pt(b[0], b[1], b[0] + (l[0] - b[0]) * 0.6, b[1] + (l[1] - b[1]) * 0.6, b[0] + (r[0] - b[0]) * 0.6, b[1] + (r[1] - b[1]) * 0.6)); } return [sub(p), inner(ellipse(0.41, 0.41, 0.18, 0.18))]; };
    return [
        make("heart", "Heart", draw("M50 92 C20 66 4 50 4 30 C4 14 16 5 28 5 C38 5 46 11 50 20 C54 11 62 5 72 5 C84 5 96 14 96 30 C96 50 80 66 50 92 Z")),
        make("star5", "5 Point Star", [polygon(0.5, 0.5, 0.5, 5, -Math.PI / 2, 50)]), make("star4", "4 Point Star", [polygon(0.5, 0.5, 0.5, 4, -Math.PI / 2, 60)]), make("star8", "8 Point Star", [polygon(0.5, 0.5, 0.5, 8, -Math.PI / 2, 40)]), make("seal", "Seal", [polygon(0.5, 0.5, 0.5, 24, -Math.PI / 2, 14)]), make("burst", "Starburst", [polygon(0.5, 0.5, 0.5, 16, -Math.PI / 2, 45)]),
        make("sun", "Sun", [ellipse(0.28, 0.28, 0.44, 0.44)].concat(rays(12, 0.29, 0.5, 0.055))), make("moon", "Crescent Moon", draw("M62 4 C34 4 12 24 12 50 C12 76 34 96 62 96 C70 96 77 94 83 91 C62 88 46 72 46 50 C46 28 62 12 83 9 C77 6 70 4 62 4 Z")), make("cloud", "Cloud", draw("M26 78 C12 78 3 69 3 57 C3 46 11 38 22 37 C24 22 36 12 51 12 C64 12 75 20 79 32 C90 33 98 42 98 54 C98 68 88 78 74 78 Z")), make("drop", "Raindrop", draw("M50 3 C60 24 80 44 80 65 C80 83 67 97 50 97 C33 97 20 83 20 65 C20 44 40 24 50 3 Z")), make("flash", "Lightning", draw("M58 2 L16 56 L45 56 L36 98 L84 38 L54 38 L70 2 Z")),
        make("arrow1", "Arrow 1", draw("M2 36 L58 36 L58 12 L98 50 L58 88 L58 64 L2 64 Z")), make("arrow2", "Arrow 2", draw("M2 26 L64 26 L98 50 L64 74 L2 74 L26 50 Z")), make("arrow3", "Arrow 3", draw("M2 46 L78 46 L60 28 L66 22 L96 50 L66 78 L60 72 L78 54 L2 54 Z")), make("arrow4", "Curved Arrow", draw("M8 88 C10 48 34 28 62 28 L62 8 L96 42 L62 76 L62 54 C42 54 24 62 8 88 Z")), make("arrow5", "Double Arrow", draw("M2 50 L26 22 L26 40 L74 40 L74 22 L98 50 L74 78 L74 60 L26 60 L26 78 Z")), make("chevron", "Chevron", draw("M10 5 L50 5 L92 50 L50 95 L10 95 L52 50 Z")),
        make("talk1", "Talk 1", draw("M12 6 C6 6 3 10 3 16 L3 62 C3 68 6 72 12 72 L22 72 L18 96 L46 72 L88 72 C94 72 97 68 97 62 L97 16 C97 10 94 6 88 6 Z")), make("talk2", "Talk 2", draw("M50 5 C23 5 3 21 3 41 C3 54 11 64 23 71 C23 80 18 88 10 94 C24 93 34 87 41 77 C44 77 47 77 50 77 C77 77 97 61 97 41 C97 21 77 5 50 5 Z")), make("think", "Thought", draw("M28 62 C14 62 4 54 4 42 C4 31 12 24 22 23 C25 12 36 5 50 5 C63 5 73 11 77 21 C89 22 97 31 97 42 C97 54 88 62 74 62 Z", "add").concat([ellipse(0.26, 0.68, 0.14, 0.12), ellipse(0.16, 0.86, 0.08, 0.07)])),
        make("check", "Checkmark", draw("M4 54 L18 38 L38 60 L82 10 L97 24 L39 91 Z")), make("cross", "X", draw("M20 4 L50 34 L80 4 L96 20 L66 50 L96 80 L80 96 L50 66 L20 96 L4 80 L34 50 L4 20 Z")), make("plus", "Plus", draw("M36 4 L64 4 L64 36 L96 36 L96 64 L64 64 L64 96 L36 96 L36 64 L4 64 L4 36 L36 36 Z")), make("no", "No Symbol", ring(0.5, 0.39).concat([sub([pt(0.2, 0.27), pt(0.27, 0.2), pt(0.8, 0.73), pt(0.73, 0.8)])])),
        make("frame", "Square Frame", [rect(0, 0, 1, 1), inner(rect(0.1, 0.1, 0.8, 0.8))]), make("circleframe", "Circle Frame", ring(0.5, 0.42)), make("ringthin", "Thin Circle Frame", ring(0.5, 0.47)), make("badge", "Banner", draw("M4 22 L24 22 L24 14 L76 14 L76 22 L96 22 L86 44 L96 66 L72 66 L72 58 L28 58 L28 66 L4 66 L14 44 Z")), make("ticket", "Ticket", draw("M4 20 L96 20 L96 40 C88 40 84 45 84 50 C84 55 88 60 96 60 L96 80 L4 80 L4 60 C12 60 16 55 16 50 C16 45 12 40 4 40 Z")), make("tag", "Tag", draw("M4 48 L48 4 L96 4 L96 52 L52 96 Z M74 16 C69 16 65 20 65 25 C65 30 69 34 74 34 C79 34 83 30 83 25 C83 20 79 16 74 16 Z")),
        make("hexagon", "Hexagon", [polygon(0.5, 0.5, 0.5, 6, 0)]), make("triangle", "Triangle", [polygon(0.5, 0.5, 0.5, 3, -Math.PI / 2)]), make("diamondcard", "Diamond Card", draw("M50 3 C58 20 72 38 88 50 C72 62 58 80 50 97 C42 80 28 62 12 50 C28 38 42 20 50 3 Z")), make("spade", "Spade Card", draw("M50 4 C58 24 94 40 94 63 C94 76 84 83 74 83 C66 83 58 78 54 70 C55 82 59 90 66 97 L34 97 C41 90 45 82 46 70 C42 78 34 83 26 83 C16 83 6 76 6 63 C6 40 42 24 50 4 Z")), make("club", "Club Card", draw("M50 4 C39 4 31 12 31 23 C31 30 34 36 39 40 C36 39 33 38 29 38 C17 38 7 47 7 59 C7 71 17 80 28 80 C36 80 43 75 47 68 C46 81 42 90 35 97 L65 97 C58 90 54 81 53 68 C57 75 64 80 72 80 C83 80 93 71 93 59 C93 47 83 38 71 38 C67 38 64 39 61 40 C66 36 69 30 69 23 C69 12 61 4 50 4 Z")),
        make("gear", "Gear", gear(10)), make("flower", "Flower", flower(6)), make("leaf", "Leaf", draw("M92 6 C40 6 10 26 10 60 C10 68 12 75 15 81 C30 56 48 40 70 28 C50 44 32 62 20 89 L12 97 L18 98 L25 88 C31 91 37 92 44 92 C78 92 92 58 92 6 Z")), make("paw", "Paw", [ellipse(0.05, 0.32, 0.2, 0.26), ellipse(0.26, 0.06, 0.2, 0.28), ellipse(0.54, 0.06, 0.2, 0.28), ellipse(0.75, 0.32, 0.2, 0.26)].concat(draw("M50 44 C34 44 18 66 18 80 C18 90 26 95 34 95 C41 95 45 92 50 92 C55 92 59 95 66 95 C74 95 82 90 82 80 C82 66 66 44 50 44 Z"))),
        make("note", "Eighth Note", draw("M38 4 L48 4 C50 22 78 26 76 56 C72 44 60 38 48 36 L48 78 C48 89 38 96 27 96 C17 96 10 91 10 83 C10 74 19 67 29 67 C32 67 35 68 38 69 Z")), make("mail", "Envelope", [roundRect(0.02, 0.18, 0.96, 0.64, 0.04)].concat(draw("M10 26 L50 56 L90 26 L90 33 L50 63 L10 33 Z", "xor").map(inner))), make("home", "Home", draw("M50 6 L98 50 L84 50 L84 94 L60 94 L60 64 L40 64 L40 94 L16 94 L16 50 L2 50 Z")), make("search", "Search", ring(0.36, 0.26).map(function (s) { return mapSubs([s], function (x, y) { return [x - 0.12, y - 0.12]; })[0]; }).concat([sub([pt(0.6, 0.68), pt(0.68, 0.6), pt(0.99, 0.91), pt(0.91, 0.99)])]))
    ];
}
export function toolShapes() { if (!list) { list = built(); } return list.concat(app.shapes); }
// an outline of the document as a shape to keep
export function shapeOf(id, name, subs) { return make(id, name, subs); }
