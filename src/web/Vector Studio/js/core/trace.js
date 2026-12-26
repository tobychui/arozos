/*
    Vector Studio - from pixels to outlines

    traceMask() follows the edge of the covered area of a picture with less
    than pixel precision (marching squares) and fits curves to it. Create
    Outlines uses it for fonts that are only known as drawn letters; Image
    Trace splits a picture into a few colours first.
*/

import { fitSub, subArea, polySub, markSmooth } from "./geom.js";
import { hex } from "./color.js";

/*
    contours(mask, w, h, level) -> closed lines of { x, y } around every area
    where the mask (0..255 per pixel) is above the level. Pixel centres are at
    .5; what lies outside of the picture counts as empty.
*/
export function contours(mask, w, h, level) {
    const W = w + 1, next = new Map(), at = function (x, y) { return x < 0 || y < 0 || x >= w || y >= h ? 0 : mask[y * w + x]; };
    const cut = function (a, b) { const d = b - a; return Math.abs(d) < 1e-9 ? 0.5 : Math.max(0.001, Math.min(0.999, (level - a) / d)); };
    // edges of the grid of pixel centres: 2 per cell corner (right of it, below it)
    const right = function (x, y) { return ((y + 1) * (W + 1) + x + 1) * 2; }, down = function (x, y) { return ((y + 1) * (W + 1) + x + 1) * 2 + 1; };
    const place = function (e) {
        const v = e & 1, k = e >> 1, y = Math.floor(k / (W + 1)) - 1, x = k % (W + 1) - 1;
        return v ? { x: x + 0.5, y: y + 0.5 + cut(at(x, y), at(x, y + 1)) } : { x: x + 0.5 + cut(at(x, y), at(x + 1, y)), y: y + 0.5 };
    };
    const go = function (a, b) { const l = next.get(a); if (l === undefined) { next.set(a, b); } else if (Array.isArray(l)) { l.push(b); } else { next.set(a, [l, b]); } };
    for (let y = -1; y < h; y++) {
        for (let x = -1; x < w; x++) {
            const a = at(x, y), b = at(x + 1, y), c = at(x + 1, y + 1), d = at(x, y + 1);
            const k = (a > level ? 1 : 0) | (b > level ? 2 : 0) | (c > level ? 4 : 0) | (d > level ? 8 : 0);
            if (k === 0 || k === 15) { continue; }
            const t = right(x, y), r = down(x + 1, y), q = right(x, y + 1), l = down(x, y);
            // the covered side is kept on the right hand
            switch (k) {
                case 1: go(l, t); break;
                case 2: go(t, r); break;
                case 3: go(l, r); break;
                case 4: go(r, q); break;
                case 6: go(t, q); break;
                case 7: go(l, q); break;
                case 8: go(q, l); break;
                case 9: go(q, t); break;
                case 11: go(q, r); break;
                case 12: go(r, l); break;
                case 13: go(r, t); break;
                case 14: go(t, l); break;
                default: {
                    const full = (a + b + c + d) / 4 > level;
                    if (k === 5) { if (full) { go(l, q); go(r, t); } else { go(l, t); go(r, q); } }
                    else if (full) { go(t, l); go(q, r); } else { go(t, r); go(q, l); }
                }
            }
        }
    }
    const out = [];
    while (next.size) {
        const first = next.keys().next().value, line = [];
        let e = first;
        do {
            line.push(place(e));
            const n = next.get(e);
            if (n === undefined) { break; }
            if (Array.isArray(n)) { const g = n.pop(); if (n.length === 1) { next.set(e, n[0]); } e = g; } else { next.delete(e); e = n; }
        } while (e !== first);
        if (line.length > 2) { out.push(line); }
    }
    return out;
}

function areaOf(line) {
    let a = 0;
    for (let i = 0, n = line.length; i < n; i++) { const p = line[i], q = line[(i + 1) % n]; a += p.x * q.y - q.x * p.y; }
    return a / 2;
}

/*
    traceMask(mask, w, h, o) -> subpaths in pixels
        level    what counts as covered (128)
        err      how far a curve may lie from the edge (0.4)
        corner   angle in degrees that makes a corner (40)
        reach    length over which the angle is measured (4)
        min      smallest area kept (1)
*/
export function traceMask(mask, w, h, o) {
    o = Object.assign({ level: 128, err: 0.4, corner: 40, reach: 4, min: 1 }, o);
    return contours(mask, w, h, o.level).filter(function (l) { return Math.abs(areaOf(l)) >= o.min; }).map(function (l) {
        const s = fitSub(l, o.err, { closed: true, corner: o.corner, reach: o.reach });
        return s && s.pts.length > 1 ? markSmooth(s) : polySub(l, true);
    });
}

function soften(mask, w, h) {
    const out = new Float32Array(w * h), at = function (x, y) { return mask[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))]; };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            out[y * w + x] = (at(x - 1, y - 1) + at(x + 1, y - 1) + at(x - 1, y + 1) + at(x + 1, y + 1) + 2 * (at(x, y - 1) + at(x, y + 1) + at(x - 1, y) + at(x + 1, y)) + 4 * at(x, y)) / 16;
        }
    }
    return out;
}

/* ---------- few colours ---------- */

// median cut, then a few rounds of k-means; returns [[r, g, b], ...]
export function palette(px, count) {
    let boxes = [px];
    const range = function (b) {
        let best = 0, ch = 0;
        for (let c = 0; c < 3; c++) {
            let lo = 255, hi = 0;
            for (let i = c; i < b.length; i += 3) { if (b[i] < lo) { lo = b[i]; } if (b[i] > hi) { hi = b[i]; } }
            if (hi - lo > best) { best = hi - lo; ch = c; }
        }
        return { size: best, ch: ch };
    };
    while (boxes.length < count) {
        let pick = -1, most = 0, r = null;
        boxes.forEach(function (b, i) { const q = range(b), s = q.size * Math.sqrt(b.length); if (q.size > 4 && s > most) { most = s; pick = i; r = q; } });
        if (pick < 0) { break; }
        const b = boxes[pick], idx = [];
        let sum = 0;
        for (let i = 0; i < b.length; i += 3) { idx.push(i); sum += b[i + r.ch]; }
        const mid = sum / idx.length, lo = [], hi = [];
        idx.forEach(function (i) { (b[i + r.ch] <= mid ? lo : hi).push(b[i], b[i + 1], b[i + 2]); });
        if (!lo.length || !hi.length) { break; }
        boxes.splice(pick, 1, lo, hi);
    }
    let cols = boxes.map(function (b) {
        const s = [0, 0, 0];
        for (let i = 0; i < b.length; i += 3) { s[0] += b[i]; s[1] += b[i + 1]; s[2] += b[i + 2]; }
        return s.map(function (v) { return v / (b.length / 3 || 1); });
    });
    for (let round = 0; round < 6; round++) {
        const sum = cols.map(function () { return [0, 0, 0, 0]; });
        for (let i = 0; i < px.length; i += 3) { const s = sum[nearest(cols, px[i], px[i + 1], px[i + 2])]; s[0] += px[i]; s[1] += px[i + 1]; s[2] += px[i + 2]; s[3]++; }
        cols = cols.map(function (c, k) { const s = sum[k]; return s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : c; });
    }
    return cols;
}

function nearest(cols, r, g, b) {
    let best = 0, d = Infinity;
    for (let k = 0; k < cols.length; k++) {
        const x = cols[k][0] - r, y = cols[k][1] - g, z = cols[k][2] - b, q = 0.3 * x * x + 0.59 * y * y + 0.11 * z * z;
        if (q < d) { d = q; best = k; }
    }
    return best;
}

export const TRACE = {
    "Default": { mode: "mono", level: 128 },
    "High Fidelity Photo": { mode: "color", colors: 30, err: 0.6, min: 6 },
    "Low Fidelity Photo": { mode: "color", colors: 16, err: 1.2, min: 20 },
    "3 Colors": { mode: "color", colors: 3, err: 0.8, min: 16 },
    "6 Colors": { mode: "color", colors: 6, err: 0.8, min: 16 },
    "16 Colors": { mode: "color", colors: 16, err: 0.8, min: 12 },
    "Shades of Gray": { mode: "gray", colors: 8, err: 0.8, min: 12 },
    "Black and White Logo": { mode: "mono", level: 128, err: 0.6, min: 8 },
    "Silhouettes": { mode: "mono", level: 200, err: 1.5, min: 40 }
};

/*
    traceImage(img, o) -> [{ c, subs }] from back to front, in pixels.
    img is { width, height, data } in RGBA; see-through pixels stay empty.
        mode     "mono", "gray" or "color"
        level    brightness that becomes black in mono (0..255)
        colors   how many colours or greys
        err, corner, min   as in traceMask
        noWhite  leave white areas out
*/
export function traceImage(img, o) {
    o = Object.assign({ mode: "color", level: 128, colors: 6, err: 0.8, corner: 50, reach: 4, min: 10, noWhite: 0 }, o);
    const w = img.width, h = img.height, d = img.data, n = w * h, rank = new Uint8Array(n).fill(255), out = [];
    const edge = function (mask, c) {
        const subs = traceMask(soften(mask, w, h), w, h, { level: 127.5, err: o.err, corner: o.corner, reach: o.reach, min: o.min });
        if (subs.length) { out.push({ c: c, subs: subs }); }
    };
    const lum = function (i) { return 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; };
    if (o.mode === "mono") {
        const m = new Uint8Array(n);
        for (let i = 0; i < n; i++) { m[i] = d[i * 4 + 3] > 127 && lum(i * 4) < o.level ? 255 : 0; }
        if (!o.noWhite) {
            const all = new Uint8Array(n);
            for (let i = 0; i < n; i++) { all[i] = d[i * 4 + 3] > 127 ? 255 : 0; }
            edge(all, "#ffffff");
        }
        edge(m, "#000000");
        return out;
    }
    // the blurry pixels between two areas must not use up a colour of their own
    const differs = function (a, b) { return Math.abs(d[a] - d[b]) + Math.abs(d[a + 1] - d[b + 1]) + Math.abs(d[a + 2] - d[b + 2]) > 36; };
    const between = function (i) {
        const x = i % w, y = (i - x) / w, a = i * 4;
        return (x > 0 && differs(a, a - 4)) || (x < w - 1 && differs(a, a + 4)) || (y > 0 && differs(a, a - w * 4)) || (y < h - 1 && differs(a, a + w * 4));
    };
    const step = Math.max(1, Math.floor(n / 60000)), flat = [], rest = [];
    for (let i = 0; i < n; i += step) {
        if (d[i * 4 + 3] < 128) { continue; }
        const l = between(i) ? rest : flat;
        if (o.mode === "gray") { const g = lum(i * 4); l.push(g, g, g); } else { l.push(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]); }
    }
    // a busy photo is nearly all edges, there everything counts
    const px = flat.length > rest.length ? flat : flat.concat(rest);
    if (!px.length) { return out; }
    const cols = palette(px, Math.max(2, Math.min(64, o.colors))), count = cols.map(function () { return 0; });
    for (let i = 0; i < n; i++) {
        if (d[i * 4 + 3] < 128) { continue; }
        const g = o.mode === "gray" ? lum(i * 4) : 0;
        rank[i] = o.mode === "gray" ? nearest(cols, g, g, g) : nearest(cols, d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
        count[rank[i]]++;
    }
    // large areas first; each one also runs below everything in front of it, so no gaps show
    const order = cols.map(function (c, k) { return k; }).filter(function (k) { return count[k]; }).sort(function (a, b) { return count[b] - count[a]; }), pos = [];
    order.forEach(function (k, i) { pos[k] = i; });
    order.forEach(function (k, i) {
        const c = cols[k], m = new Uint8Array(n);
        if (o.noWhite && c[0] > 245 && c[1] > 245 && c[2] > 245) { return; }
        for (let q = 0; q < n; q++) { m[q] = rank[q] !== 255 && pos[rank[q]] >= i && !(o.noWhite && i === 0 && pos[rank[q]] !== i) ? 255 : 0; }
        edge(m, hex(c[0], c[1], c[2]));
    });
    return out;
}

// how much of a drawing is covered: used to check a tracing
export function areaSum(subs) { return Math.abs(subs.reduce(function (a, s) { return a + subArea(s); }, 0)); }
