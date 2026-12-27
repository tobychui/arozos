/*
    Photo Studio - lossless JPEG (process 14), the compression inside DNG, CR2
    and newer ARW files

    decode() gives { w, h, n, bits, data: Uint16Array of w * h * n }.
*/

// a look-up table for codes of up to 16 bits: length << 8 | value
export function table(counts, values) {
    let max = 0;
    for (let i = 0; i < 16; i++) { if (counts[i]) { max = i + 1; } }
    const t = new Uint16Array(1 << max);
    let k = 0, p = 0;
    for (let len = 1; len <= max; len++) {
        for (let i = 0; i < counts[len - 1]; i++, p++) {
            const n = 1 << max - len;
            for (let j = 0; j < n; j++) { if (k < t.length) { t[k++] = len << 8 | values[p]; } }
        }
    }
    return { t: t, max: max };
}
export function info(b, at) {
    // { w, h, n, bits, sof } of any JPEG, or null
    if (b[at] !== 0xff || b[at + 1] !== 0xd8) { return null; }
    let p = at + 2;
    for (let i = 0; i < 200 && p + 9 < b.length; i++) {
        if (b[p] !== 0xff) { return null; }
        const m = b[p + 1];
        if (m === 0xff) { p++; continue; }
        const len = b[p + 2] << 8 | b[p + 3];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { return { bits: b[p + 4], h: b[p + 5] << 8 | b[p + 6], w: b[p + 7] << 8 | b[p + 8], n: b[p + 9], sof: m, sub: b[p + 11] }; }
        if (m === 0xda || m === 0xd9 || len < 2) { return null; }
        p += 2 + len;
    }
    return null;
}
export function decode(b, at, end) {
    end = Math.min(end === undefined ? b.length : end, b.length);
    const bad = function () { throw new Error("the picture data is damaged"); };
    if (b[at] !== 0xff || b[at + 1] !== 0xd8) { bad(); }
    let p = at + 2, w = 0, h = 0, n = 0, bits = 0, every = 0;
    const huff = [];
    let use = null, pred = 1, shift = 0;
    for (;;) {
        if (p + 4 > end || b[p] !== 0xff) { bad(); }
        const m = b[p + 1], len = b[p + 2] << 8 | b[p + 3], q = p + 4;
        if (len < 2 || p + 2 + len > end) { bad(); }
        if (m === 0xc3) {
            bits = b[q]; h = b[q + 1] << 8 | b[q + 2]; w = b[q + 3] << 8 | b[q + 4]; n = b[q + 5];
            if (!w || !h || n < 1 || n > 4 || bits < 2 || bits > 16 || w * h * n > 3e8) { bad(); }
            for (let i = 0; i < n; i++) { if (b[q + 7 + i * 3] !== 0x11) { throw new Error("this kind of raw data is not supported"); } }
        } else if (m === 0xc4) {
            let e = q;
            while (e + 17 <= p + 2 + len) { const id = b[e] & 15, c = b.subarray(e + 1, e + 17); let k = 0; for (let i = 0; i < 16; i++) { k += c[i]; } if (e + 17 + k > end) { bad(); } huff[id] = table(c, b.subarray(e + 17, e + 17 + k)); e += 17 + k; }
        } else if (m === 0xdd) { every = b[q] << 8 | b[q + 1]; } else if (m === 0xda) {
            const k = b[q];
            if (k !== n) { bad(); }
            use = [];
            for (let i = 0; i < k; i++) { const t = huff[b[q + 2 + i * 2] >> 4]; if (!t) { bad(); } use.push(t); }
            pred = b[q + 1 + k * 2]; shift = b[q + 3 + k * 2] & 15;
            p += 2 + len;
            break;
        } else if (m >= 0xc0 && m <= 0xcf) { throw new Error("this is not a lossless picture"); }
        p += 2 + len;
    }
    if (!w || !use) { bad(); }
    const row = w * n, out = new Uint16Array(row * h), first = 1 << bits - shift - 1, left = new Int32Array(n);
    let buf = 0, have = 0, over = 0, count = 0;
    // whole bytes are taken in until at least 25 bits are there; a marker reads as zeros
    const T0 = use.map(function (t) { return t.t; }), M0 = use.map(function (t) { return t.max; });
    for (let y = 0; y < h; y++) {
        let o = y * row, begin = y === 0;
        for (let x = 0; x < w; x++) {
            if (every && count === every) {
                // to the next restart marker
                have = buf = 0; count = 0; begin = true;
                while (p + 1 < end && !(b[p] === 0xff && b[p + 1] >= 0xd0 && b[p + 1] <= 0xd7)) { p++; }
                p += 2; over = 0;
            }
            count++;
            for (let c = 0; c < n; c++, o++) {
                while (have <= 24) { let v = 0; if (p < end && !over) { v = b[p++]; if (v === 0xff) { if (b[p] === 0) { p++; } else { over = 1; p--; v = 0; } } } else if (++over > 1 << 22) { bad(); } buf = buf << 8 | v; have += 8; }
                const max = M0[c], e = T0[c][buf >>> have - max & (1 << max) - 1], l = e >> 8, s = e & 255;
                if (!l) { bad(); }
                have -= l;
                let d = 0;
                if (s === 16) { d = 32768; } else if (s) {
                    while (have < s) { let v = 0; if (p < end && !over) { v = b[p++]; if (v === 0xff) { if (b[p] === 0) { p++; } else { over = 1; p--; v = 0; } } } else { over++; } buf = buf << 8 | v; have += 8; }
                    have -= s;
                    d = buf >>> have & (1 << s) - 1;
                    if (d < 1 << s - 1) { d -= (1 << s) - 1; }
                }
                let v;
                if (x === 0) { v = begin ? first : out[o - row]; } else if (begin || pred === 1) { v = left[c]; } else {
                    const a = left[c], u = out[o - row], q = out[o - row - n];
                    v = pred === 2 ? u : pred === 3 ? q : pred === 4 ? a + u - q : pred === 5 ? a + (u - q >> 1) : pred === 6 ? u + (a - q >> 1) : pred === 7 ? a + u >> 1 : a;
                }
                v = v + d & 0xffff;
                left[c] = v;
                out[o] = v;
            }
        }
    }
    if (shift) { for (let i = 0; i < out.length; i++) { out[i] <<= shift; } }
    return { w: w, h: h, n: n, bits: bits, data: out };
}
