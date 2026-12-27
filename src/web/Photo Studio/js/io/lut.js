/*
    Photo Studio - colour tables from CUBE, 3DL and LOOK files

    readLut() gives { name, size, data: Float32Array RGB, red fastest }.
*/

export function readLut(b, name) {
    if (b.length > 64 << 20) { throw new Error("too big"); }
    const text = new TextDecoder().decode(b), ext = String(name).toLowerCase().split(".").pop(), nice = String(name).replace(/\.[^.]+$/, "");
    if (ext === "look" || /<look/i.test(text.slice(0, 400))) {
        const s = /<size>\s*"?(\d+)/i.exec(text), d = /<data>\s*"?([\s\da-f]+)/i.exec(text), n = s ? +s[1] : 0, hex = d ? d[1].replace(/\s+/g, "") : "";
        if (!(n >= 2 && n <= 129) || hex.length < n * n * n * 24) { throw new Error("unknown table"); }
        const o = new Float32Array(n * n * n * 3), v = new DataView(new ArrayBuffer(4));
        // little endian floats in hex, red fastest
        for (let i = 0; i < o.length; i++) { for (let k = 0; k < 4; k++) { v.setUint8(k, parseInt(hex.substr(i * 8 + k * 2, 2), 16)); } const f = v.getFloat32(0, true); o[i] = isFinite(f) ? f : 0; }
        return { name: nice, size: n, data: o };
    }
    const nums = [];
    let size = 0, one = 0, lo = [0, 0, 0], hi = [1, 1, 1], title = "", grid = null, i = 0;
    while (i < text.length) {
        let e = text.indexOf("\n", i);
        if (e < 0) { e = text.length; }
        const l = text.slice(i, e).trim();
        i = e + 1;
        if (!l || l[0] === "#" || l[0] === "<") { continue; }
        const p = l.split(/\s+/);
        if (/^[-+.\d]/.test(p[0])) { const v = p.map(Number); if (ext === "3dl" && !grid && v.length > 3) { grid = v; continue; } if (v.length >= 3 && v.slice(0, 3).every(isFinite)) { nums.push(v[0], v[1], v[2]); } continue; }
        const k = p[0].toUpperCase();
        if (k === "LUT_3D_SIZE") { size = +p[1]; } else if (k === "LUT_1D_SIZE") { one = +p[1]; } else if (k === "DOMAIN_MIN") { lo = p.slice(1, 4).map(Number); } else if (k === "DOMAIN_MAX") { hi = p.slice(1, 4).map(Number); } else if (k === "TITLE") { title = l.slice(5).trim().replace(/^"|"$/g, ""); }
    }
    if (ext === "3dl") {
        const n = Math.round(Math.cbrt(nums.length / 3));
        if (n < 2 || n > 129 || n * n * n * 3 !== nums.length) { throw new Error("unknown table"); }
        let top = 0;
        for (const v of nums) { if (v > top) { top = v; } }
        const max = [255, 1023, 4095, 16383, 65535].find(function (m) { return top <= m; }) || top, o = new Float32Array(nums.length);
        for (let q = 0; q < n * n * n; q++) { const r = Math.floor(q / n / n), g = Math.floor(q / n) % n, bl = q % n, to = (bl * n * n + g * n + r) * 3; for (let c = 0; c < 3; c++) { o[to + c] = nums[q * 3 + c] / max; } }
        return { name: nice, size: n, data: o };
    }
    if (one && !size) {
        if (one < 2 || one > 65536 || nums.length < one * 3) { throw new Error("unknown table"); }
        // a curve per channel becomes a table
        const n = 33, o = new Float32Array(n * n * n * 3), at = function (x, c) { const f = Math.max(0, Math.min(1, (x - lo[c]) / ((hi[c] - lo[c]) || 1))) * (one - 1), q = Math.min(one - 2, Math.floor(f)); return nums[q * 3 + c] + (nums[q * 3 + 3 + c] - nums[q * 3 + c]) * (f - q); };
        for (let z = 0, q = 0; z < n; z++) { for (let y = 0; y < n; y++) { for (let x = 0; x < n; x++, q += 3) { o[q] = at(x / (n - 1), 0); o[q + 1] = at(y / (n - 1), 1); o[q + 2] = at(z / (n - 1), 2); } } }
        return { name: title || nice, size: n, data: o };
    }
    if (!(size >= 2 && size <= 129) || nums.length < size * size * size * 3) { throw new Error("unknown table"); }
    let o = Float32Array.from(nums.slice(0, size * size * size * 3));
    if (lo.some(function (v) { return v !== 0; }) || hi.some(function (v) { return v !== 1; })) {
        const src = o, n = size, r3 = function (x, y, z, c) { const cl = function (v) { return Math.max(0, Math.min(n - 1, v)); }, X = cl(x), Y = cl(y), Z = cl(z), a = Math.min(n - 2, X | 0), b1 = Math.min(n - 2, Y | 0), d = Math.min(n - 2, Z | 0); let s = 0; for (let k = 0; k < 8; k++) { const i1 = a + (k & 1), j = b1 + (k >> 1 & 1), m = d + (k >> 2); s += src[(m * n * n + j * n + i1) * 3 + c] * (k & 1 ? X - a : 1 - X + a) * (k & 2 ? Y - b1 : 1 - Y + b1) * (k & 4 ? Z - d : 1 - Z + d); } return s; };
        o = new Float32Array(src.length);
        for (let z = 0, q = 0; z < n; z++) { for (let y = 0; y < n; y++) { for (let x = 0; x < n; x++, q += 3) { const p = [x, y, z].map(function (v, c) { return (v / (n - 1) - lo[c]) / ((hi[c] - lo[c]) || 1) * (n - 1); }); for (let c = 0; c < 3; c++) { o[q + c] = r3(p[0], p[1], p[2], c); } } } }
    }
    return { name: title || nice, size: size, data: o };
}
