/*
    Photo Studio - pixels in tiles

    A Raster is an endless sheet of pixels cut into 256 x 256 tiles; tiles
    that hold nothing but the fill value are not kept. Rasters inside a
    document state never change: edit() returns a copy that shares every tile
    until that tile is written to. This is what makes undo, previews and the
    history brush cheap, and it lets the display find out by itself which
    tiles differ between two states.

    ch    4 (RGBA, colours not multiplied with alpha) or 1 (masks)
    max   255 or 65535
    fill  the value of missing tiles (masks only; RGBA is always transparent)
*/

export const TS = 256;
const TA = TS * TS;
let serial = 1;

class Tile { constructor(d) { this.d = d; this.id = serial++; this.b = undefined; } }
const keyOf = function (tx, ty) { return (ty + 32768) * 65536 + tx + 32768; };
export const keyX = function (k) { return (k % 65536) - 32768; };
export const keyY = function (k) { return Math.floor(k / 65536) - 32768; };

export function samples(max, n) { return max > 255 ? new Uint16Array(n) : new Uint8ClampedArray(n); }

export class Raster {
    constructor(ch, max, fill) {
        this.ch = ch || 4;
        this.max = max || 255;
        this.fill = fill || 0;
        this.tiles = new Map();
        this.own = null;
        this.box = undefined;
    }

    // a copy that may be written to
    edit() {
        const r = new Raster(this.ch, this.max, this.fill);
        r.tiles = new Map(this.tiles);
        r.own = new Set();
        return r;
    }
    static make(ch, max, fill) { const r = new Raster(ch, max, fill); r.own = new Set(); return r; }
    static fromRect(ch, max, x, y, w, h, data, fill) { const r = Raster.make(ch, max, fill); if (w > 0 && h > 0) { r.writeRect(x, y, w, h, data); } return r.trim(); }

    tile(tx, ty) { const t = this.tiles.get(keyOf(tx, ty)); return t ? t.d : null; }
    // the tile's samples for writing; made when it does not exist yet
    tileW(tx, ty) {
        const k = keyOf(tx, ty);
        let t = this.tiles.get(k);
        if (!this.own) { throw new Error("raster is read only"); }
        this.box = undefined;
        if (!t) { t = new Tile(samples(this.max, TA * this.ch)); if (this.fill) { t.d.fill(this.fill); } this.own.add(k); this.tiles.set(k, t); }
        else if (!this.own.has(k)) { t = new Tile(t.d.slice()); this.own.add(k); this.tiles.set(k, t); }
        else { t.id = serial++; t.b = undefined; }
        return t.d;
    }
    putTile(tx, ty, d) { const k = keyOf(tx, ty); this.box = undefined; if (d) { this.tiles.set(k, new Tile(d)); this.own.add(k); } else { this.tiles.delete(k); } }
    dropTile(tx, ty) { this.box = undefined; this.tiles.delete(keyOf(tx, ty)); }

    // visit the tiles touched by a rectangle: fn(tx, ty, x0, y0, x1, y1) with coordinates inside the tile
    static cover(x, y, w, h, fn) {
        if (w <= 0 || h <= 0) { return; }
        const ax = Math.floor(x / TS), bx = Math.floor((x + w - 1) / TS), ay = Math.floor(y / TS), by = Math.floor((y + h - 1) / TS);
        for (let ty = ay; ty <= by; ty++) {
            for (let tx = ax; tx <= bx; tx++) {
                const ox = tx * TS, oy = ty * TS;
                fn(tx, ty, Math.max(0, x - ox), Math.max(0, y - oy), Math.min(TS, x + w - ox), Math.min(TS, y + h - oy));
            }
        }
    }

    readRect(x, y, w, h, out) {
        const c = this.ch, o = out || samples(this.max, w * h * c), self = this;
        if (!out && this.fill) { o.fill(this.fill); }
        Raster.cover(x, y, w, h, function (tx, ty, x0, y0, x1, y1) {
            const d = self.tile(tx, ty), n = (x1 - x0) * c;
            for (let yy = y0; yy < y1; yy++) {
                const to = ((ty * TS + yy - y) * w + tx * TS + x0 - x) * c;
                if (d) { const from = (yy * TS + x0) * c; o.set(d.subarray(from, from + n), to); } else if (out) { o.fill(self.fill, to, to + n); }
            }
        });
        return o;
    }
    writeRect(x, y, w, h, data) {
        const c = this.ch, self = this;
        Raster.cover(x, y, w, h, function (tx, ty, x0, y0, x1, y1) {
            const d = self.tileW(tx, ty), n = (x1 - x0) * c;
            for (let yy = y0; yy < y1; yy++) {
                const from = ((ty * TS + yy - y) * w + tx * TS + x0 - x) * c;
                d.set(data.subarray(from, from + n), (yy * TS + x0) * c);
            }
        });
        return this;
    }
    fillRect(x, y, w, h, v) {
        const c = this.ch, self = this, one = Array.isArray(v) ? v : [v];
        Raster.cover(x, y, w, h, function (tx, ty, x0, y0, x1, y1) {
            const d = self.tileW(tx, ty);
            for (let yy = y0; yy < y1; yy++) {
                let i = (yy * TS + x0) * c;
                if (c === 1) { d.fill(one[0], i, i + x1 - x0); continue; }
                for (let xx = x0; xx < x1; xx++, i += 4) { d[i] = one[0]; d[i + 1] = one[1]; d[i + 2] = one[2]; d[i + 3] = one[3]; }
            }
        });
        return this;
    }
    // one pixel: an array, or a number where there is one channel
    pixel(x, y) {
        const tx = Math.floor(x / TS), ty = Math.floor(y / TS), d = this.tile(tx, ty), i = ((y - ty * TS) * TS + x - tx * TS) * this.ch;
        if (this.ch === 1) { return d ? d[i] : this.fill; }
        return d ? [d[i], d[i + 1], d[i + 2], d[i + 3]] : [0, 0, 0, 0];
    }

    each(fn) { this.tiles.forEach(function (t, k) { fn(t.d, keyX(k), keyY(k), t); }); }
    // a new raster whose tiles are fn(samples, tx, ty) -> samples or null
    map(fn) { const r = Raster.make(this.ch, this.max, this.fill); this.each(function (d, tx, ty) { const o = fn(d, tx, ty); if (o) { r.putTile(tx, ty, o); } }); return r; }

    // where something is: alpha above 0, or a mask value that is not the fill value
    bounds() {
        if (this.box !== undefined) { return this.box; }
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        const c = this.ch, f = this.fill;
        this.each(function (d, tx, ty, t) {
            if (t.b === undefined) { t.b = tileBounds(d, c, f); }
            const b = t.b;
            if (b) { x0 = Math.min(x0, tx * TS + b[0]); y0 = Math.min(y0, ty * TS + b[1]); x1 = Math.max(x1, tx * TS + b[2]); y1 = Math.max(y1, ty * TS + b[3]); }
        });
        this.box = x1 > x0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
        return this.box;
    }
    // tiles without content are let go
    trim() {
        const c = this.ch, f = this.fill, gone = [];
        this.tiles.forEach(function (t, k) { if (t.b === undefined) { t.b = tileBounds(t.d, c, f); } if (!t.b) { gone.push(k); } });
        gone.forEach(function (k) { this.tiles.delete(k); }, this);
        return this;
    }
    get empty() { return !this.bounds(); }

    // samples of another depth; the same raster when nothing has to change
    toMax(max) {
        if (max === this.max) { return this; }
        const up = max > this.max, r = this.map(function (d) { const o = samples(max, d.length); for (let i = 0; i < d.length; i++) { o[i] = up ? d[i] * 257 : (d[i] * 255 + 32767) / 65535 | 0; } return o; });
        r.max = max;
        r.fill = up ? this.fill * 257 : Math.round(this.fill / 257);
        return r;
    }
    // everything outside of the rectangle is dropped
    cropTo(x, y, w, h) {
        const r = Raster.make(this.ch, this.max, this.fill), self = this, c = this.ch;
        Raster.cover(x, y, w, h, function (tx, ty, x0, y0, x1, y1) {
            const t = self.tiles.get(keyOf(tx, ty));
            if (!t) { return; }
            if (x0 === 0 && y0 === 0 && x1 === TS && y1 === TS) { r.tiles.set(keyOf(tx, ty), t); return; }
            const o = r.tileW(tx, ty);
            for (let yy = y0; yy < y1; yy++) { o.set(t.d.subarray((yy * TS + x0) * c, (yy * TS + x1) * c), (yy * TS + x0) * c); }
        });
        return r;
    }
    // the same pixels at another place; shares nothing unless the shift fits the tiles
    shifted(dx, dy) {
        if (!dx && !dy) { return this; }
        const r = Raster.make(this.ch, this.max, this.fill);
        if (dx % TS === 0 && dy % TS === 0) { this.tiles.forEach(function (t, k) { r.tiles.set(keyOf(keyX(k) + dx / TS, keyY(k) + dy / TS), t); }); return r; }
        this.each(function (d, tx, ty) { r.writeRect(tx * TS + dx, ty * TS + dy, TS, TS, d); });
        return r;
    }
}

function tileBounds(d, c, f) {
    let x0 = TS, y0 = TS, x1 = -1, y1 = -1;
    const at = c === 4 ? 3 : 0, no = c === 4 ? 0 : f;
    for (let y = 0; y < TS; y++) {
        const row = y * TS * c + at, end = row + TS * c;
        let i = row;
        while (i < end && d[i] === no) { i += c; }
        if (i >= end) { continue; }
        const a = (i - row) / c;
        let j = end - c;
        while (d[j] === no) { j -= c; }
        const b = (j - row) / c;
        if (a < x0) { x0 = a; }
        if (b > x1) { x1 = b; }
        if (y < y0) { y0 = y; }
        y1 = y;
    }
    return x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1];
}

// rectangles (in raster coordinates) of the tiles that are not the same in both
export function changed(a, b) {
    if (a === b) { return []; }
    const out = [], add = function (k) { out.push({ x: keyX(k) * TS, y: keyY(k) * TS, w: TS, h: TS }); };
    if (!a || !b || a.fill !== b.fill) { return null; }
    a.tiles.forEach(function (t, k) { if (b.tiles.get(k) !== t) { add(k); } });
    b.tiles.forEach(function (t, k) { if (!a.tiles.has(k)) { add(k); } });
    return out;
}

/* ---------- rectangles ---------- */

export function union(a, b) {
    if (!a) { return b; }
    if (!b) { return a; }
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x: x, y: y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
export function meet(a, b) {
    if (!a || !b) { return null; }
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
    return w > 0 && h > 0 ? { x: x, y: y, w: w, h: h } : null;
}
export function grow(r, n) { return r ? { x: r.x - n, y: r.y - n, w: r.w + 2 * n, h: r.h + 2 * n } : null; }
export function outer(r) { const x = Math.floor(r.x), y = Math.floor(r.y); return { x: x, y: y, w: Math.ceil(r.x + r.w) - x, h: Math.ceil(r.y + r.h) - y }; }
