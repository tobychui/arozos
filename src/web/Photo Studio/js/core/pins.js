/*
    Photo Studio - Puppet Warp: a sheet that follows pins, and the map for
    Content-Aware Scale

    pinMap([{ x0, y0, x, y }], how) -> fn(x, y) -> [x, y]: moving least
    squares. how: "rigid" keeps sizes, "normal" gives way a little,
    "distort" stretches like rubber.
*/

export function pinMap(pins, how) {
    const n = pins.length;
    if (!n) { return function (x, y) { return [x, y]; }; }
    if (n === 1) { const p = pins[0]; return function (x, y) { return [x + p.x - p.x0, y + p.y - p.y0]; }; }
    const w = new Float64Array(n), give = how === "distort" ? 1 : how === "normal" ? 0.4 : 0;
    return function (x, y) {
        let s = 0, px = 0, py = 0, qx = 0, qy = 0;
        for (let i = 0; i < n; i++) { const p = pins[i], d = (p.x0 - x) * (p.x0 - x) + (p.y0 - y) * (p.y0 - y); if (d < 1e-6) { return [p.x, p.y]; } const k = w[i] = 1 / (d * Math.sqrt(d)); s += k; px += k * p.x0; py += k * p.y0; qx += k * p.x; qy += k * p.y; }
        px /= s; py /= s; qx /= s; qy /= s;
        // the turn and growth that fits the pins around here best, as a complex number
        let a = 0, b = 0, m = 0;
        for (let i = 0; i < n; i++) { const p = pins[i], u = p.x0 - px, v = p.y0 - py, U = p.x - qx, V = p.y - qy; a += w[i] * (U * u + V * v); b += w[i] * (V * u - U * v); m += w[i] * (u * u + v * v); }
        const r = Math.hypot(a, b), size = m ? r / m : 1, k = r ? Math.pow(size, give) / r : 0;
        a = r ? a * k : 1; b *= k;
        return [a * (x - px) - b * (y - py) + qx, b * (x - px) + a * (y - py) + qy];
    };
}

/*
    Content-aware scaling. The picture is looked at in small; seams with
    little detail are taken out (or doubled) there, and how much every place
    gives way is turned into a smooth map for the full size.
        shrink(d, w, h, N, keep) -> Float32Array (N + 1) * h: for every row
        where the new column borders come from in the old width
    d is brightness 0..1, keep (or null) 0..1 marks what must not change.
*/
export function seams(d, w, h, N, keep) {
    const cut = Math.abs(w - N), out = new Float32Array((N + 1) * h), grow = N > w, gone = new Uint16Array(w * h), n = grow ? Math.min(cut, Math.floor(w * 0.5)) : Math.min(cut, w - 1);
    const a = Float32Array.from(d), k = keep ? Float32Array.from(keep) : null, at = new Uint16Array(w * h), cost = new Float32Array(w * h), from = new Int8Array(w * h);
    for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { at[y * w + x] = x; } }
    let W = w;
    for (let s = 0; s < n; s++, W--) {
        for (let y = 0; y < h; y++) {
            const o = y * w;
            for (let x = 0; x < W; x++) {
                const l = a[o + Math.max(0, x - 1)], r = a[o + Math.min(W - 1, x + 1)], u = y ? a[o - w + x] : a[o + x], c = Math.abs(r - l);
                let e = Math.abs(r - l) + Math.abs(a[o + x] - u) * 0.5 + (k ? k[o + x] * 4 : 0);
                if (y) {
                    // what the new neighbours would differ by counts too
                    let b = cost[o - w + x] + c, f = 0;
                    if (x > 0) { const q = cost[o - w + x - 1] + c + Math.abs(u - l); if (q < b) { b = q; f = -1; } }
                    if (x < W - 1) { const q = cost[o - w + x + 1] + c + Math.abs(u - r); if (q < b) { b = q; f = 1; } }
                    e += b; from[o + x] = f;
                }
                cost[o + x] = e;
            }
        }
        let x = 0;
        const last = (h - 1) * w;
        for (let i = 1; i < W; i++) { if (cost[last + i] < cost[last + x]) { x = i; } }
        for (let y = h - 1; y >= 0; y--) {
            const o = y * w, f = from[o + x];
            gone[o + at[o + x]] = 1;
            for (let i = x; i < W - 1; i++) { a[o + i] = a[o + i + 1]; at[o + i] = at[o + i + 1]; if (k) { k[o + i] = k[o + i + 1]; } }
            if (y) { x = Math.max(0, Math.min(W - 2, x + f)); }
        }
    }
    // how wide every old column becomes, softened over the rows near it
    const width = new Float32Array(w * h), more = grow ? cut / n : 0;
    for (let i = 0; i < width.length; i++) { width[i] = grow ? 1 + gone[i] * more : 1 - gone[i]; }
    const R = Math.max(1, Math.round(h / 90)), row = new Float32Array(w), C = Math.max(1, Math.round(w / 160));
    for (let y = 0; y < h; y++) {
        row.fill(0);
        let c = 0;
        for (let j = Math.max(0, y - R); j <= Math.min(h - 1, y + R); j++) { c++; for (let x = 0; x < w; x++) { row[x] += width[j * w + x]; } }
        const soft = new Float32Array(w);
        let sum = 0;
        for (let x = 0; x < w; x++) { let v = 0, m = 0; for (let i = Math.max(0, x - C); i <= Math.min(w - 1, x + C); i++) { v += row[i]; m++; } soft[x] = v / m / c + 1e-4; sum += soft[x]; }
        let p = 0, x = 0;
        for (let i = 0; i <= N; i++) { const t = i / N * sum; while (x < w - 1 && p + soft[x] < t) { p += soft[x]; x++; } out[y * (N + 1) + i] = Math.min(w, x + (t - p) / soft[x]); }
    }
    return out;
}
