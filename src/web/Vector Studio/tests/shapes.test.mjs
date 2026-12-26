/*
    Vector Studio - shapes of the drawing tools, and live effects
*/

import { check, near, done } from "./check.mjs";
import * as H from "../js/core/shapes.js";
import { EFFECTS, newEffect, cleanEffect, scaleEffect, applyShapeEffect, applyShapeEffects, effectMargin } from "../js/core/fx.js";
import { subsBox, subArea, mapSubs, rotateAt, cloneSubs } from "../js/core/geom.js";

const area = function (subs) { return Math.abs(subs.reduce(function (a, s) { return a + subArea(s); }, 0)); };
const box = function (subs) { const b = subsBox(subs); return [b.x0, b.y0, b.x1, b.y1].map(function (v) { return Math.round(v * 100) / 100; }).join(); };
const finite = function (subs) { return subs.every(function (s) { return s.pts.every(function (p) { return [p.x, p.y, p.ix, p.iy, p.ox, p.oy].every(isFinite); }); }); };

near("rectangle", area(H.rect(10, 20, 30, 40)), 1200, 1e-6);
near("ellipse", area(H.ellipse(0, 0, 50, 30)), Math.PI * 1500, 3);
check("ellipse box", box(H.ellipse(100, 100, 50, 30)) === "50,70,150,130", box(H.ellipse(100, 100, 50, 30)));
near("rounded rectangle", area(H.roundRect(0, 0, 100, 60, 10)), 6000 - (4 - Math.PI) * 100, 0.5);
check("a radius larger than the side is cut", box(H.roundRect(0, 0, 100, 20, 500)) === "0,0,100,20");
check("polygon has its sides", H.polygon(0, 0, 10, 7)[0].pts.length === 7);
near("first corner points up", H.polygon(0, 0, 10, 5)[0].pts[0].y, -10, 1e-9);
check("star has two corners a point", H.star(0, 0, 10, 5, 6)[0].pts.length === 12);
[1, 10, 80].forEach(function (n) { const s = H.spiral(0, 0, 100, 80, n, 0); check("spiral with " + n + " segments", finite(s) && Math.hypot(s[0].pts[0].x, s[0].pts[0].y) > 99.9); });
check("arc runs from corner to corner", box(H.arc(0, 0, 40, 30, 50)) === "0,0,40,30", box(H.arc(0, 0, 40, 30, 50)));
check("grid lines", H.gridLines(0, 0, 10, 10, 3, 2).length === 5);
check("spokes", H.polarLines(0, 0, 10, 10, 8).length === 8);

// plain shapes are recognised for tidy files
check("rectangle is recognised", H.plainShape(H.rect(1, 2, 3, 4)).kind === "rect");
check("ellipse is recognised", H.plainShape(H.ellipse(1, 2, 3, 4)).kind === "ellipse");
check("a turned rectangle is not", H.plainShape(mapSubs(rotateAt(20, 0, 0), H.rect(1, 2, 30, 40))) === null);
check("a quarter turn still is", H.plainShape(mapSubs(rotateAt(90, 0, 0), H.rect(1, 2, 30, 40))).kind === "rect");
check("a diamond is not a rectangle", H.plainShape(H.polygon(0, 0, 10, 4)) === null);

/* ---------- effects ---------- */

const base = H.rect(0, 0, 200, 100), effect = function (type, o) { return Object.assign(newEffect(type), o); };
near("rounded corners take their part", area(applyShapeEffect(base, effect("round", { r: 20 }))), 20000 - (4 - Math.PI) * 400, 1);
check("zig zag moves by its size", box(applyShapeEffect(base, effect("zigzag", { size: 5 }))) === "-5,-5,205,105", box(applyShapeEffect(base, effect("zigzag", { size: 5 }))));
const rough = effect("roughen", { size: 4 });
check("roughen repeats exactly", JSON.stringify(applyShapeEffect(base, rough)) === JSON.stringify(applyShapeEffect(base, rough)));
check("another variation differs", JSON.stringify(applyShapeEffect(base, rough)) !== JSON.stringify(applyShapeEffect(base, effect("roughen", { size: 4, seed: 2 }))));
check("twist by nothing", Math.abs(area(applyShapeEffect(base, effect("twist", { a: 0 }))) - 20000) < 1);

EFFECTS.warp.set.style[4].forEach(function (style) {
    [-100, -40, 0, 40, 100].forEach(function (bend) {
        const s = applyShapeEffect(base, effect("warp", { style: style, bend: bend }));
        check(style + " " + bend, finite(s));
        if (!bend) { near(style + " without bend", area(s), 20000, 1); }
    });
});
// an arc is a part of a ring, whatever the shape of the box
[[200, 100], [100, 200], [100, 100]].forEach(function (z) {
    const s = applyShapeEffect(H.rect(0, 0, z[0], z[1]), effect("warp", { style: "arc", bend: 50 })), w = z[0] / 2, a = Math.PI / 4, r = w / Math.sin(a), cx = w, cy = z[1] / 2 + r;
    const d = s[0].pts.map(function (p) { return Math.hypot(p.x - cx, p.y - cy); });
    near("arc, outer edge of " + z, Math.max.apply(null, d), r + z[1] / 2, 0.5);
    near("arc, inner edge of " + z, Math.min.apply(null, d), Math.max(0, r - z[1] / 2), 0.5);
});
const up = subsBox(applyShapeEffect(base, effect("warp", { style: "arc", bend: 50 }))), down = subsBox(applyShapeEffect(base, effect("warp", { style: "arc", bend: -50 })));
near("bending the other way is the mirror image", up.y1 - up.y0, down.y1 - down.y0, 0.01);
near("mirrored about the middle", up.y0 - 50, 50 - down.y1, 0.01);

const before = JSON.stringify(base);
applyShapeEffects(cloneSubs(base), Object.keys(EFFECTS).filter(function (k) { return EFFECTS[k].kind === "shape"; }).map(newEffect));
check("effects leave the path itself alone", JSON.stringify(base) === before);
check("a point has nothing to warp", finite(applyShapeEffect([{ closed: false, pts: [{ x: 5, y: 5, ix: 5, iy: 5, ox: 5, oy: 5, s: 0 }] }], effect("warp"))));

// settings from files
check("unknown effects are dropped", cleanEffect({ type: "constructor" }) === null && cleanEffect(null) === null);
check("settings stay within limits", cleanEffect({ type: "blur", blur: 1e9, on: 1 }).blur === 500);
check("bad settings get the default", cleanEffect({ type: "shadow", c: "url(x)", dx: "a" }).c === "#000000" && cleanEffect({ type: "shadow", dx: "a" }).dx === 7);
near("lengths grow with the object", scaleEffect(newEffect("shadow"), 2).dx, 14, 1e-9);
near("angles do not", scaleEffect(newEffect("twist"), 2).a, 45, 1e-9);
check("a shadow paints beyond the object", effectMargin({ fx: [newEffect("shadow")] }) >= 7 + 5);
check("an effect that is off does not", effectMargin({ fx: [Object.assign(newEffect("shadow"), { on: 0 })] }) === 0);
done("shapes and effects");
