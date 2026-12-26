/*
    Outlines from pixels.
*/
import { check, near, done } from "./check.mjs";
import { traceMask, traceImage, contours, areaSum } from "../js/core/trace.js";
import { subsBox, insideSubs } from "../js/core/geom.js";

const W = 200, H = 160;
// a soft edged disc with a hole, like a drawn letter
const mask = new Uint8Array(W * H), cover = function (d) { return Math.max(0, Math.min(1, 0.5 - d)); };
for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
        const r = Math.hypot(x + 0.5 - 90, y + 0.5 - 80);
        mask[y * W + x] = Math.round(255 * Math.min(cover(r - 60), 1 - cover(r - 25)));
    }
}
const ring = traceMask(mask, W, H, { err: 0.3 });
check("a ring has two outlines", ring.length === 2, ring.length);
near("its area", areaSum(ring), Math.PI * (3600 - 625), 25);
const b = subsBox(ring);
near("left edge", b.x0, 30, 0.25);
near("lower edge", b.y1, 140, 0.25);
check("few anchors", ring.every(function (s) { return s.pts.length <= 10; }), ring.map(function (s) { return s.pts.length; }).join());
check("the hole is a hole", !insideSubs(ring, "nonzero", 90, 80) && insideSubs(ring, "nonzero", 45, 80));

const sq = new Uint8Array(W * H);
for (let y = 20; y < 70; y++) { for (let x = 30; x < 110; x++) { sq[y * W + x] = 255; } }
const box = traceMask(sq, W, H, { err: 0.5, corner: 40 });
const bb = subsBox(box);
check("a square", box.length === 1 && Math.abs(bb.x0 - 30) < 0.6 && Math.abs(bb.x1 - 110) < 0.6 && Math.abs(bb.y0 - 20) < 0.6 && Math.abs(bb.y1 - 70) < 0.6, JSON.stringify(bb));
check("a picture that is covered up to its edge", contours(new Uint8Array(16).fill(255), 4, 4, 128).length === 1);

const img = { width: 60, height: 40, data: new Uint8ClampedArray(60 * 40 * 4) };
for (let i = 0; i < 2400; i++) {
    const x = i % 60, y = Math.floor(i / 60), c = x < 30 ? [220, 30, 40] : y < 20 ? [20, 60, 200] : [250, 250, 250];
    img.data.set([c[0], c[1], c[2], 255], i * 4);
}
const col = traceImage(img, { mode: "color", colors: 3, min: 4 });
check("three colours", col.length === 3 && col.map(function (c) { return c.c; }).sort().join() === "#143cc8,#dc1e28,#fafafa", col.map(function (c) { return c.c; }).join());
check("the largest lies at the back", col[0].c === "#dc1e28" && areaSum(col[0].subs) > 2300, areaSum(col[0].subs));
const bw = traceImage(img, { mode: "mono", level: 100, noWhite: 1 });
check("black and white", bw.length === 1 && Math.abs(areaSum(bw[0].subs) - 1800) < 50, bw.length && areaSum(bw[0].subs));
check("no white area", traceImage(img, { mode: "color", colors: 3, min: 4, noWhite: 1 }).every(function (c) { return c.c !== "#fafafa"; }));

// the blurry pixels between areas must not take a colour away from a small area
const soft = { width: 320, height: 220, data: new Uint8ClampedArray(320 * 220 * 4) }, mix = function (a, b, t) { return a.map(function (v, k) { return v + (b[k] - v) * t; }); };
const part = function (d) { return Math.max(0, Math.min(1, 0.5 - d)); };
for (let y = 0; y < 220; y++) {
    for (let x = 0; x < 320; x++) {
        const r = Math.hypot(x + 0.5 - 110, y + 0.5 - 110), t = (x * 320 + y * 220) / (320 * 320 + 220 * 220);
        let c = mix([251, 227, 176], [142, 198, 230], t);
        c = mix(c, [192, 57, 43], part(r - 70));
        c = mix(c, [31, 58, 95], part(Math.max(y - 180, Math.abs(x - 250) - (y - 40) * 0.38)));
        c = mix(c, [255, 255, 255], part(r - 30));
        soft.data.set([c[0], c[1], c[2], 255], (y * 320 + x) * 4);
    }
}
const six = traceImage(soft, { mode: "color", colors: 6, min: 16 }).map(function (c) { return c.c; });
check("a small white area keeps its colour", six.includes("#ffffff"), six.join());

done("tracing");
