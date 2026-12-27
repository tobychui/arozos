/*
    Photo Studio - small pictures of rasters for the panels

    A raster never changes, so its picture is kept with it (made) and only
    drawn again when the layer has another raster, place or size.
*/

import { TS } from "../core/raster.js";
import { fillPixels } from "./render.js";
import { trace, mapSubs } from "../core/path.js";
import { icon } from "./ui.js";

const made = new WeakMap();
// size of a thumbnail with the shape of the document
export function thumbSize(st, n) { const k = n / Math.max(st.w, st.h); return [Math.max(4, Math.round(st.w * k)), Math.max(4, Math.round(st.h * k))]; }

/*
    small(r, x, y, box, W, H) -> RGBA 8 bit, box in document pixels, the raster
    placed at x, y. Every pixel is the mean of up to 4 x 4 places.
*/
export function small(r, x, y, box, W, H) {
    const out = new Uint8ClampedArray(W * H * 4), kx = box.w / W, ky = box.h / H, n = Math.max(1, Math.min(4, Math.ceil(Math.max(kx, ky)))), div = r.max > 255 ? 257 : 1, one = r.ch === 1;
    let key = "", t = null;
    for (let v = 0, o = 0; v < H; v++) {
        for (let u = 0; u < W; u++, o += 4) {
            let a = 0, R = 0, G = 0, B = 0;
            for (let j = 0; j < n; j++) {
                const py = Math.floor(box.y + (v + (j + 0.5) / n) * ky) - y, ty = Math.floor(py / TS);
                for (let i = 0; i < n; i++) {
                    const px = Math.floor(box.x + (u + (i + 0.5) / n) * kx) - x, tx = Math.floor(px / TS), k = tx + "," + ty;
                    if (k !== key) { key = k; t = r.tile(tx, ty); }
                    if (one) { a += t ? t[(py - ty * TS) * TS + px - tx * TS] : r.fill; continue; }
                    if (!t) { continue; }
                    const p = ((py - ty * TS) * TS + px - tx * TS) * 4, q = t[p + 3];
                    a += q; R += t[p] * q; G += t[p + 1] * q; B += t[p + 2] * q;
                }
            }
            if (one) { out[o] = out[o + 1] = out[o + 2] = a / (n * n) / div; out[o + 3] = 255; } else if (a) { out[o] = R / a / div; out[o + 1] = G / a / div; out[o + 2] = B / a / div; out[o + 3] = a / (n * n) / div; }
        }
    }
    return out;
}
export function canvasOf(d, w, h, cls) { const c = document.createElement("canvas"); c.width = w; c.height = h; if (cls) { c.className = cls; } c.getContext("2d").putImageData(d instanceof ImageData ? d : new ImageData(d, w, h), 0, 0); return c; }
// the kept picture of a raster, shown with W x H CSS pixels
export function thumb(r, x, y, box, W, H) {
    const q = Math.min(2, Math.max(1, Math.round(devicePixelRatio || 1))), key = [x, y, box.x, box.y, box.w, box.h, W, H, q].join();
    let m = made.get(r);
    if (!m || m.key !== key) { m = { key: key, d: small(r, x, y, box, W * q, H * q) }; made.set(r, m); }
    const c = canvasOf(m.d, W * q, H * q);
    c.style.width = W + "px"; c.style.height = H + "px";
    return c;
}
// what stands for a layer in the lists
export function layerPic(st, l, n) {
    const s = thumbSize(st, n), W = s[0], H = s[1];
    if (l.kind === "group") { return icon(l.open ? "folderopen" : "folder"); }
    if (l.kind === "adjust") { const w = document.createElement("span"); w.className = "adj-pic"; w.appendChild(icon({ mixer: "mixer2" }[l.adj.t] || l.adj.t)); return w; }
    if (l.kind === "text") { const w = document.createElement("span"); w.className = "text-pic"; w.textContent = "T"; return w; }
    if (l.kind === "fill") { return fillPic(l.fill, W, H); }
    return l.r ? thumb(l.r, l.x, l.y, { x: 0, y: 0, w: st.w, h: st.h }, W, H) : document.createElement("canvas");
}
// a picture of a fill of any kind
export function fillPic(f, W, H) { const b = { x: 0, y: 0, w: W, h: H }; let d; try { d = fillPixels(f.t === "pattern" ? Object.assign({}, f, { scale: Math.min(100, (f.scale || 100) / 4) }) : Object.assign({}, f, { ox: 0, oy: 0 }), b, b, 255); } catch (e) { d = new Uint8ClampedArray(W * H * 4); } return canvasOf(new Uint8ClampedArray(d), W, H); }
export function pathPic(st, subs, n) {
    const s = thumbSize(st, n), c = document.createElement("canvas"), k = s[0] / st.w, x = c.getContext("2d"), p = new Path2D();
    c.width = s[0]; c.height = s[1];
    x.fillStyle = "#9a9a9a"; x.fillRect(0, 0, s[0], s[1]);
    trace(mapSubs(subs, function (a, b) { return [a * k, b * k]; }), p);
    x.fillStyle = "#fff"; x.fill(p, "evenodd"); x.strokeStyle = "#333"; x.lineWidth = 0.8; x.stroke(p);
    return c;
}
