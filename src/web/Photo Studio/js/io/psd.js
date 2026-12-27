/*
    Photo Studio - layered documents (PSD and PSB), read

    readPSD(bytes, { flat }) gives { st, comp, notes }: the document state,
    the finished picture stored with it (a Raster, or null) and a list of
    things to tell the user. Nothing here needs the page, so it runs in a
    worker and in the tests.

    What is not understood is kept: unknown blocks of a layer in layer.keep,
    unknown resources and blocks of the document in st.file, and the bytes of
    styles, texts, adjustments and smart objects in layer.src next to the
    object they were read into: as long as the layer still has that very
    object, the writer puts the old bytes back.
*/

import { Reader, inflate, unpackRow } from "./bytes.js";
import { readDesc, get, has } from "./descriptor.js";
import { decode, toText } from "./engine.js";
import { readFx, readFill, readStrokeStyle, readAdjust, readPatterns, readPath, ADJ_KEYS } from "./psdparts.js";
import { Raster, samples, TS } from "../core/raster.js";
import { layer, document as makeDoc, newId } from "../core/model.js";
import { fillSubs } from "../core/select.js";
import { fromCmyk, fromLab, toLab } from "../core/color.js";
import { MODE_IDS } from "../core/blend.js";

const BIG = { LMsk: 1, Lr16: 1, Lr32: 1, Layr: 1, Mt16: 1, Mt32: 1, Mtrn: 1, Alph: 1, FMsk: 1, lnk2: 1, FEid: 1, FXid: 1, PxSD: 1 };
const COLORS = ["none", "red", "orange", "yellow", "green", "blue", "violet", "gray"];
export const MODES = ["bitmap", "gray", "indexed", "rgb", "cmyk", "", "", "multi", "duotone", "lab"];

/* ---------- channels ---------- */

// one plane -> Uint8Array (8 bit or less) or Uint16Array (16 and 32 bit)
async function plane(r, zip, w, h, depth, big, lens) {
    const row = depth === 1 ? (w + 7) >> 3 : w * depth / 8, n = row * h;
    let raw;
    if (zip === 0) { raw = r.left >= n ? r.bytes(n) : (function () { const o = new Uint8Array(n); o.set(r.bytes(r.left)); return o; }()); } else if (zip === 1) {
        if (!lens) { lens = []; for (let y = 0; y < h; y++) { lens.push(big ? r.u32() : r.u16()); } }
        raw = new Uint8Array(n);
        for (let y = 0; y < h; y++) { const m = Math.min(lens[y], r.left), s = r.bytes(m); unpackRow(s, 0, m, raw, y * row, row); }
    } else if (zip === 2 || zip === 3) {
        const d = await inflate(r.bytes(r.left));
        raw = d.length >= n ? d : (function () { const o = new Uint8Array(n); o.set(d); return o; }());
        if (zip === 3) {
            raw = raw === d ? d : raw;
            for (let y = 0; y < h; y++) {
                const a = y * row;
                if (depth === 8) { for (let x = 1; x < w; x++) { raw[a + x] += raw[a + x - 1]; } } else if (depth === 16) { let v = raw[a] * 256 + raw[a + 1]; for (let x = 1; x < w; x++) { const p = a + x * 2; v = (v + raw[p] * 256 + raw[p + 1]) & 65535; raw[p] = v >> 8; raw[p + 1] = v & 255; } } else if (depth === 32) { for (let x = 1; x < row; x++) { raw[a + x] += raw[a + x - 1]; } const t = raw.slice(a, a + row); for (let x = 0; x < w; x++) { for (let k = 0; k < 4; k++) { raw[a + x * 4 + k] = t[k * w + x]; } } }
            }
        }
    } else { throw new Error("unknown compression " + zip); }
    if (depth === 8) { return raw.length === n ? raw : raw.subarray(0, n); }
    if (depth === 1) { const o = new Uint8Array(w * h); for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) { o[y * w + x] = raw[y * row + (x >> 3)] >> (7 - (x & 7)) & 1 ? 0 : 255; } } return o; }
    const o = new Uint16Array(w * h);
    if (depth === 16) { for (let i = 0, p = 0; i < o.length; i++, p += 2) { o[i] = raw[p] << 8 | raw[p + 1]; } return o; }
    // light values: brought to the brightness curve of a screen
    const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0; i < o.length; i++) { const f = v.getFloat32(i * 4); o[i] = f <= 0 || f !== f ? 0 : f >= 1 ? 65535 : 65535 * (f <= 0.0031308 ? f * 12.92 : 1.055 * Math.pow(f, 1 / 2.4) - 0.055) + 0.5; }
    o.linear = true;
    return o;
}
// planes of a colour mode -> RGBA Raster; p[i] may be missing; a: alpha or null
function toRaster(x, y, w, h, max, mode, p, a, pal, clear) {
    const r = Raster.make(4, max), full = max, k = max / 255, lin = !!(p[0] && p[0].linear);
    void lin;
    const color = mode === "cmyk" || (mode === "multi" && p.length >= 3) ? function (i, o, q) { const c = fromCmyk(1 - (p[0] ? p[0][i] / max : 1), 1 - (p[1] ? p[1][i] / max : 1), 1 - (p[2] ? p[2][i] / max : 1), 1 - (p[3] && mode === "cmyk" ? p[3][i] / max : 1)); o[q] = c[0] * k; o[q + 1] = c[1] * k; o[q + 2] = c[2] * k; } : mode === "lab" ? function (i, o, q) { const c = fromLab(p[0][i] / max * 100, p[1] ? p[1][i] / k - 128 : 0, p[2] ? p[2][i] / k - 128 : 0); o[q] = c[0] * k; o[q + 1] = c[1] * k; o[q + 2] = c[2] * k; } : null;
    if (w <= 0 || h <= 0) { return r; }
    Raster.cover(x, y, w, h, function (tx, ty, x0, y0, x1, y1) {
        const o = samples(max, TS * TS * 4);
        let any = false;
        for (let yy = y0; yy < y1; yy++) {
            let i = (ty * TS + yy - y) * w + tx * TS + x0 - x, q = (yy * TS + x0) * 4;
            for (let xx = x0; xx < x1; xx++, i++, q += 4) {
                const al = a ? a[i] : full;
                if (!al) { continue; }
                any = true;
                if (color) { color(i, o, q); } else if (mode === "indexed") { const c = p[0][i]; if (c === clear) { continue; } o[q] = pal[c]; o[q + 1] = pal[c + 256]; o[q + 2] = pal[c + 512]; } else if (mode === "rgb") { o[q] = p[0] ? p[0][i] : 0; o[q + 1] = p[1] ? p[1][i] : 0; o[q + 2] = p[2] ? p[2][i] : 0; } else { o[q] = o[q + 1] = o[q + 2] = p[0] ? p[0][i] : 0; }
                o[q + 3] = al;
            }
        }
        if (any) { r.putTile(tx, ty, o); }
    });
    return r;
}
function toMask(x, y, w, h, d, fill) {
    const eight = d instanceof Uint16Array ? (function () { const o = new Uint8Array(d.length); for (let i = 0; i < d.length; i++) { o[i] = d[i] / 257 + 0.5; } return o; }()) : d;
    return Raster.fromRect(1, 255, x, y, w, h, eight, fill);
}

/* ---------- the parts of a file ---------- */

function resources(r) {
    const out = [];
    while (r.left >= 12) {
        const sig = r.text(4);
        if (!/^(8BIM|MeSa|AgHg|PHUT|DCSR)$/.test(sig)) { break; }
        const id = r.u16(), name = r.pascal(2), n = r.u32();
        if (n > r.left) { break; }
        out.push([id, name, r.bytes(n).slice(), sig]);
        if (n % 2 && r.left) { r.skip(1); }
    }
    return out;
}
function blocks(r, big, wide) {
    const out = [];
    while (r.left >= 12) {
        if (!r.u[r.p]) { r.skip(1); continue; }
        const sig = r.text(4);
        if (sig !== "8BIM" && sig !== "8B64") { break; }
        const key = r.text(4), n = big && (BIG[key] || sig === "8B64") ? r.u64() : r.u32();
        if (n > r.left) { out.cut = true; break; }
        out.push([key, r.part(n), sig]);
        if (n % 2 && r.left) { r.skip(1); }
        void wide;
    }
    return out;
}
function record(r, big) {
    const q = { t: r.i32(), l: r.i32(), b: r.i32(), r: r.i32(), ch: [] }, n = r.u16();
    if (n > 60) { throw new Error("too many channels"); }
    for (let i = 0; i < n; i++) { q.ch.push({ id: r.i16(), n: big ? r.u64() : r.u32() }); }
    if (r.text(4) !== "8BIM") { throw new Error("damaged layer record"); }
    q.mode = r.text(4); q.op = r.u8(); q.clip = r.u8() !== 0; q.flags = r.u8(); r.skip(1);
    const x = r.part(r.u32()), m = x.part(x.u32());
    if (m.left >= 18) {
        const k = q.mask = { t: m.i32(), l: m.i32(), b: m.i32(), r: m.i32(), fill: m.u8(), flags: m.u8() };
        if (k.flags & 16 && m.left) { const p = m.u8(); if (p & 1) { k.den = m.u8() / 255; } if (p & 2) { k.fea = m.f64(); } if (p & 4) { k.vden = m.u8() / 255; } if (p & 8) { k.vfea = m.f64(); } }
        if (m.left >= 18) { k.real = { flags: m.u8(), fill: m.u8(), t: m.i32(), l: m.i32(), b: m.i32(), r: m.i32() }; }
    }
    const br = x.part(x.u32());
    if (br.left >= 8) { const l = []; for (let i = 0; i < 4 && br.left >= 8; i++) { const v = function () { const e = br.bytes(4); return [e[0], e[1], e[2], e[3]]; }; l.push([v(), v()]); } q.bif = l; }
    q.name = x.pascal(4);
    q.blocks = blocks(x, big);
    return q;
}

export async function readPSD(bytes, o) {
    o = o || {};
    const R = new Reader(bytes), notes = [];
    if (R.text(4) !== "8BPS") { throw new Error("not a layered document"); }
    const ver = R.u16(), big = ver === 2;
    if (ver !== 1 && ver !== 2) { throw new Error("unknown version"); }
    R.skip(6);
    const nch = R.u16(), H = R.u32(), W = R.u32(), depth = R.u16(), modeNo = R.u16();
    if (!W || !H || W > 300000 || H > 300000 || W * H > 400000000 || nch < 1 || nch > 56 || [1, 8, 16, 32].indexOf(depth) < 0) { throw new Error("bad size"); }
    let mode = MODES[modeNo] || "rgb";
    const max = depth > 8 ? 65535 : 255, pal = R.bytes(R.u32());
    const palette = pal.length >= 768 ? pal : null, res = resources(R.part(R.u32())), rget = function (id) { const q = res.find(function (e) { return e[0] === id; }); return q ? new Reader(q[2]) : null; };
    if (mode === "indexed" && !palette) { mode = "gray"; }

    const lm = R.part(big ? R.u64() : R.u32()), st = makeDoc({ w: W, h: H, max: max, layers: [] }), file = st.file = { mode: mode, res: [], blocks: [], pats: {}, links: {}, big: big };
    let recs = [], trans = false, src = null, globals = [];
    if (lm.left >= 4) {
        const li = lm.part(Math.min(lm.left - (big ? 8 : 4), big ? lm.u64() : lm.u32()));
        if (li.left > 2) { src = li; }
        if (lm.left >= 4) { const n = lm.u32(); lm.skip(Math.min(n, lm.left)); }
        globals = blocks(lm, big, true);
        const deep = globals.find(function (g) { return g[0] === "Lr16" || g[0] === "Lr32" || g[0] === "Layr"; });
        if (deep && deep[1].left > 2) { src = deep[1]; }
        if (globals.some(function (g) { return g[0] === "Mt16" || g[0] === "Mt32" || g[0] === "Mtrn"; })) { trans = true; }
    }
    globals.forEach(function (g) {
        const raw = g[1].u.slice(g[1].p, g[1].end);
        if (/^Pat[t23]$/.test(g[0])) { readPatterns(raw, file.pats); file.blocks.push([g[0], raw]); } else if (/^lnk[23DE]$/.test(g[0])) { links(raw, file.links); file.blocks.push([g[0], raw]); } else if (!/^(Lr16|Lr32|Layr|Mt16|Mt32|Mtrn)$/.test(g[0])) { file.blocks.push([g[0], raw]); }
    });
    const pats = function (id, name) { return file.pats[id] || Object.values(file.pats).find(function (p) { return p.name === name; }) || null; };

    if (src && !o.flat) {
        const n = src.i16();
        if (n < 0) { trans = true; }
        for (let i = 0; i < Math.abs(n); i++) { recs.push(record(src, big)); }
        for (const q of recs) {
            q.planes = {};
            for (const c of q.ch) {
                const d = src.part(Math.min(c.n, src.left));
                if (d.left < 2) { continue; }
                const m = c.id === -3 && q.mask && q.mask.real ? q.mask.real : c.id < -1 ? q.mask : q, w = m ? m.r - m.l : 0, h = m ? m.b - m.t : 0;
                if (w <= 0 || h <= 0 || w > 300000 || h > 300000 || w * h > 400000000) { continue; }
                try { q.planes[c.id] = await plane(d, d.u16(), w, h, depth, big); } catch (e) { q.bad = true; }
            }
            finish(q);
        }
    }
    function finish(q) {
        const w = q.r - q.l, h = q.b - q.t, need = { rgb: 3, cmyk: 4, lab: 3 }[mode] || 1, p = [];
        for (let i = 0; i < need; i++) { p.push(q.planes[i]); }
        q.pic = w > 0 && h > 0 && (q.planes[0] || q.planes[-1]) ? toRaster(0, 0, w, h, max, mode, p, q.planes[-1] || (q.ch.some(function (c) { return c.id === -1; }) ? null : null), palette, -1) : null;
        const m = q.mask;
        if (m) {
            const real = m.real && q.planes[-3] ? m.real : null, u = real || (m.flags & 8 && !real && (q.blocks.some(function (b) { return b[0] === "vmsk" || b[0] === "vsms"; })) ? null : m);
            if (u) { const d = q.planes[real ? -3 : -2], fill = u.fill === 255 ? 255 : 0; let r = d ? toMask(0, 0, u.r - u.l, u.b - u.t, d, fill) : new Raster(1, 255, fill); if (u.flags & 4) { r = invertMask(r); } q.m = { x: d ? u.l : 0, y: d ? u.t : 0, r: r, on: !(u.flags & 2), link: !(u.flags & 1), den: m.den === undefined ? 1 : m.den, fea: m.fea || 0 }; }
        }
        q.planes = null;
    }

    /* the layers as a tree; places inside text, smart objects and shapes are relative to x and y of the layer */
    const stack = [[]];
    let textual = false;
    recs.forEach(function (q, i) {
        const B = {}, keep = [];
        q.blocks.forEach(function (b) { B[b[0]] = b[1]; });
        const uni = function () { try { return new Reader(B.luni.u, B.luni.p, B.luni.end).uni(); } catch (e) { return null; } }, name = B.luni ? uni() || q.name : q.name, raw = function (k) { return B[k].u.slice(B[k].p, B[k].end); }, part = function (k) { return new Reader(B[k].u, B[k].p, B[k].end); };
        let sect = 0, gmode = null;
        const sk = B.lsct ? "lsct" : B.lsdk ? "lsdk" : null;
        if (sk) { const s = part(sk); sect = s.u32(); if (s.left >= 8) { s.skip(4); gmode = s.text(4); } }
        if (sect === 3) { stack.push([]); return; }
        const common = { name: name, on: !(q.flags & 2), op: q.op / 255, fo: B.iOpa ? part("iOpa").u8() / 255 : 1, mode: MODE_IDS.indexOf(q.mode) >= 0 ? q.mode : "norm", clip: q.clip, mask: q.m || null, tag: B.lclr ? Math.min(7, part("lclr").u16()) : 0 };
        if (B.lspf) { const f = part("lspf").u32(); if (f & 0x80000007) { common.lock = { alpha: !!(f & 1), paint: !!(f & 2), move: !!(f & 4), all: f >= 0x80000000 || (f & 7) === 7 }; } }
        if (q.bif && q.bif.some(function (e) { return e.some(function (v) { return v[0] || v[1] || v[2] !== 255 || v[3] !== 255; }); })) { common.bif = { k: q.bif[0], r: q.bif[1], g: q.bif[2], b: q.bif[3] }; }
        const used = { luni: 1, lsct: 1, lsdk: 1, iOpa: 1, lclr: 1, lspf: 1, lyid: 1 };
        // the blocks an object was read from
        const own = function (what, obj, keys) { src[what] = [obj, keys.filter(function (k) { return B[k]; }).map(function (k) { return [k, raw(k)]; })]; keys.forEach(function (k) { used[k] = 1; }); };
        const src = common.src = {};
        if (B.lyid) { common.no = part("lyid").u32(); }
        const safe = function (what, fn) { try { fn(); } catch (e) { notes.push(what + ": " + (name || "?")); } };
        const fk = ["lmfx", "lfxs", "lfx2"].find(function (k) { return B[k]; });
        if (fk) { safe("style", function () { const s = part(fk); s.u32(); if (s.u32() !== 16) { throw new Error(); } const f = readFx(readDesc(s), pats); if (f.list.length) { common.fx = f; own("fx", f, ["lfx2", "lfxs", "lrFX", "lmfx"]); } }); }
        const vk = B.vmsk ? "vmsk" : B.vsms ? "vsms" : null;
        if (vk) { safe("vector mask", function () { const s = part(vk); s.u32(); const f = s.u32(), subs = readPath(s, W, H); if (f & 1) { subs.inverse = !subs.inverse; } common.vmask = { subs: subs, on: !(f & 4), link: !(f & 2), fea: q.mask && q.mask.vfea || 0, r: subs.length ? fillSubs(subs, { x: 0, y: 0, w: W, h: H }, false, subs.inverse) : new Raster(1, 255, 255) }; used.vmsk = used.vsms = 1; }); }
        if (sect === 1 || sect === 2) {
            const kids = stack.length > 1 ? stack.pop() : [];
            keepRest();
            stack[stack.length - 1].push(layer("group", Object.assign(common, { mode: gmode === "pass" || (!gmode && q.mode === "pass") ? "pass" : MODE_IDS.indexOf(gmode) >= 0 ? gmode : common.mode, kids: kids, open: sect === 1, keep: keep })));
            return;
        }
        let l = null;
        const ak = ["CgEd", "brit"].concat(ADJ_KEYS.slice(2)).find(function (k) { return B[k]; });
        if (ak) { safe("adjustment", function () { const a = readAdjust(ak, part(ak)); if (a) { own("adj", a, ADJ_KEYS); l = layer("adjust", Object.assign(common, { adj: a })); } }); }
        const ck = ["SoCo", "GdFl", "PtFl"].find(function (k) { return B[k]; });
        if (!l && (ck || B.vscg)) {
            safe("fill", function () {
                let f;
                if (ck) { const s = part(ck); s.u32(); f = readFill(ck, readDesc(s), pats); used[ck] = 1; } else { const s = part("vscg"), k = s.text(4); s.u32(); f = readFill(k, readDesc(s), pats); }
                used.vscg = 1;
                if (common.vmask && common.vmask.subs.length) { const sh = { subs: common.vmask.subs, fill: f, fillOn: true, stroke: null }; if (B.vstk) { const s = part("vstk"); s.u32(); Object.assign(sh, readStrokeStyle(readDesc(s), pats)); used.vstk = 1; } common.vmask = null; l = layer("shape", Object.assign(common, { shape: sh, r: q.pic ? q.pic.shifted(q.l, q.t) : new Raster(4, max), stale: !q.pic || q.pic.empty })); src.shape = [sh, q.blocks.filter(function (b) { return /^(SoCo|GdFl|PtFl|vscg|vstk|vmsk|vsms|vogk)$/.test(b[0]); }).map(function (b) { return [b[0], raw(b[0])]; })]; used.vogk = 1; } else { l = layer("fill", Object.assign(common, { fill: f })); }
            });
        }
        if (!l && B.TySh) {
            safe("text", function () {
                const s = part("TySh"); s.u16();
                const m = [s.f64(), s.f64(), s.f64(), s.f64(), s.f64(), s.f64()];
                s.u16(); s.u32();
                const d = readDesc(s), e = decode(get(d, "EngineData")), t = toText(e);
                s.u16(); s.u32();
                const wd = readDesc(s), ws = get(wd, "warpStyle", "warpNone");
                t.m = m; t.aa = { Anno: "none", antiAliasSharp: "sharp", AnCr: "crisp", AnSt: "strong", AnSm: "smooth" }[get(d, "AntA")] || "sharp"; t.vert = get(d, "Ornt") === "Vrtc";
                if (ws !== "warpNone") { t.warp = { style: ws, bend: get(wd, "warpValue", 0), h: get(wd, "warpPerspective", 0), v: get(wd, "warpPerspectiveOther", 0), turn: get(wd, "warpRotate") === "Vrtc" }; }
                m[4] -= q.l; m[5] -= q.t; own("text", t, ["TySh"]); textual = true;
                l = layer("text", Object.assign(common, { text: t, x: q.l, y: q.t, r: q.pic || new Raster(4, max) }));
            });
        }
        const so = ["SoLd", "SoLE"].find(function (k) { return B[k]; });
        if (!l && so) {
            safe("smart object", function () {
                const s = part(so); s.u32(); s.u32(); s.u32();
                const d = readDesc(s), t = get(d, "Trnf", []).map(function (v) { return v.v; }), z = get(d, "Sz  "), wp = get(d, "warp"), bent = wp && get(wp, "warpStyle", "warpNone") !== "warpNone" && !(get(wp, "warpStyle") === "warpCustom" && plainMesh(wp));
                l = layer("smart", Object.assign(common, { x: q.l, y: q.t, r: q.pic || new Raster(4, max), smart: { id: get(d, "Idnt", ""), q: [0, 2, 4, 6].map(function (i) { return [t[i] - q.l, t[i + 1] - q.t]; }), w: z ? get(z, "Wdth", 0) : 0, h: z ? get(z, "Hght", 0) : 0, res: get(d, "Rslt", 72), fixed: !!bent || has(d, "filterFX") } }));
                own("smart", l.smart, ["PlLd", "SoLd", "SoLE"]);
            });
        }
        if (!l) {
            const sn = B.lnsr ? part("lnsr").text(4) : "", bg = i === 0 && !q.ch.some(function (c) { return c.id === -1; }) && (sn === "bgnd" || !!(q.flags & 1));
            l = layer("pixel", Object.assign(common, { x: q.l, y: q.t, r: q.pic || new Raster(4, max) }));
            if (bg) { l.bg = true; l.lock = null; l.name = "Background"; used.lnsr = 1; }
        }
        keepRest();
        l.keep = keep;
        stack[stack.length - 1].push(l);
        function keepRest() { q.blocks.forEach(function (b) { if (!used[b[0]]) { keep.push([b[0], b[1].u.slice(b[1].p, b[1].end), b[2]]); } }); }
        q.made = l;
    });
    while (stack.length > 1) { const k = stack.pop(); k.forEach(function (l) { stack[stack.length - 1].push(l); }); }
    st.layers = stack[0];
    file.txt = textual ? textKey(st) : "";

    /* the finished picture and the other channels */
    let comp = null;
    const base = { rgb: 3, cmyk: 4, lab: 3, indexed: 1, gray: 1, duotone: 1, bitmap: 1, multi: Math.min(nch, 4) }[mode] || 1, extra = [];
    const real = rget(1057), has57 = !real || real.left < 5 || (real.u32(), real.u8() !== 0);
    if (R.left > 2 && (o.comp !== false || !st.layers.length || nch > base)) {
        try {
            const zip = R.u16(), lens = [];
            if (zip === 1) { for (let c = 0; c < nch; c++) { const l = []; for (let y = 0; y < H; y++) { l.push(big ? R.u32() : R.u16()); } lens.push(l); } }
            const p = [];
            let whole = null;
            if (zip > 1) { const row = depth === 1 ? (W + 7) >> 3 : W * depth / 8; whole = await plane(R.part(R.left), zip, W, H * nch, depth, big); void row; }
            for (let c = 0; c < nch; c++) { p.push(whole ? whole.subarray(c * W * H, (c + 1) * W * H) : await plane(R, zip, W, H, depth, big, lens[c])); }
            const alpha = trans && nch > base ? p[base] : null;
            for (let c = base + (alpha ? 1 : 0); c < nch; c++) { extra.push(p[c]); }
            const ti = rget(1047), clear = ti && mode === "indexed" && ti.left >= 2 ? ti.u16() : -1;
            if (alpha && mode === "rgb") { unmatte(p, alpha, max, W * H); }
            if (has57 || !st.layers.length) { comp = toRaster(0, 0, W, H, max, mode, p.slice(0, base), alpha, palette, clear); }
        } catch (e) { if (!st.layers.length) { throw e; } }
    }
    if (!st.layers.length) { if (!comp) { throw new Error("there is no picture in this file"); } st.layers = [layer("pixel", trans || mode === "indexed" && comp.pixel(0, 0)[3] === 0 ? { name: "Layer 0", r: comp } : { name: "Background", bg: true, r: comp })]; }

    /* resources */
    const names = [], ui = rget(1045), pn = rget(1006), di = rget(1077);
    try { if (ui) { while (ui.left >= 4) { names.push(ui.uni()); } } else if (pn) { while (pn.left) { names.push(pn.pascal(1)); } } } catch (e) { /* names are nice to have */ }
    if (trans && extra.length < names.length) { names.splice(0, names.length - extra.length); }
    if (di) { di.u32(); }
    st.channels = extra.map(function (d, i) { let c = [255, 0, 0], a = 0.5, kind = 0; if (di && di.left >= 13) { const s = di.u16(), v = [di.u16(), di.u16(), di.u16(), di.u16()]; a = di.u16() / 100; kind = di.u8(); if (s === 0) { c = [v[0] / 257, v[1] / 257, v[2] / 257]; } } return { id: "c" + newId(), name: names[i] || "Alpha " + (i + 1), r: toMask(0, 0, W, H, d, 0), color: c, a: a > 0 && a <= 1 ? a : 0.5, spot: kind === 2, on: false }; });
    const rs = rget(1005);
    if (rs && rs.left >= 4) { const v = rs.u32() / 65536; if (v > 0.5 && v < 30000) { st.dpi = Math.round(v * 1000) / 1000; } }
    const gr = rget(1032);
    if (gr && gr.left >= 16) { gr.u32(); gr.skip(8); const n = gr.u32(); for (let i = 0; i < n && gr.left >= 5; i++) { const at = gr.u32() / 32; st.guides.push({ at: at, v: gr.u8() === 0 }); } }
    const an = rget(1037), al = rget(1049);
    st.light = an && an.left >= 4 ? an.i32() : 120;
    st.alt = al && al.left >= 4 ? al.i32() : 30;
    const sl = rget(1069), first = rget(1024);
    const byId = new Map();
    recs.forEach(function (q) { const b = q.blocks.find(function (e) { return e[0] === "lyid"; }); if (b && q.made) { byId.set(new Reader(b[1].u, b[1].p, b[1].end).u32(), q.made.id); } });
    if (sl && sl.left >= 2) { for (let n = sl.u16(); n > 0 && sl.left >= 4; n--) { const id = byId.get(sl.u32()); if (id) { st.active.push(id); } } }
    if (!st.active.length) { const q = first && recs[first.u16()], top = q && q.made || st.layers[st.layers.length - 1]; st.active = [top.id]; }
    const prof = res.find(function (e) { return e[0] === 1039; });
    if (prof && depth < 32 && (mode === "rgb" || mode === "gray")) { st.icc = prof[2]; }
    res.forEach(function (e) {
        if (e[0] === 1025 || (e[0] >= 2000 && e[0] < 2998)) { try { const subs = readPath(new Reader(e[2]), W, H); st.paths.push({ id: "p" + newId(), name: e[0] === 1025 ? "Work Path" : e[1] || "Path", subs: subs, work: e[0] === 1025 }); } catch (x) { /* a broken path is left out */ } return; }
        if ([1005, 1006, 1024, 1026, 1032, 1033, 1036, 1037, 1045, 1047, 1049, 1053, 1057, 1069, 1072, 1077, 1007, 1039].indexOf(e[0]) < 0) { file.res.push(e); }
    });
    if (recs.some(function (q) { return q.bad; })) { notes.push("damaged"); }
    if (mode !== "rgb" && mode !== "gray") { notes.push("mode:" + mode); }
    if (depth === 32) { notes.push("deep"); }
    if (mode === "gray" || mode === "duotone" || mode === "bitmap") { st.mode = "gray"; }
    return { st: st, comp: comp, notes: notes };
}
// the picture is stored on white; the pure colours are found again
function unmatte(p, a, max, n) { for (let c = 0; c < 3; c++) { const d = p[c] = p[c].slice(); for (let i = 0; i < n; i++) { const k = a[i]; if (k > 0 && k < max) { const v = (d[i] - max + k) * max / k; d[i] = v < 0 ? 0 : v > max ? max : v + 0.5; } } } }
function invertMask(r) { const o = r.map(function (d) { return d.map(function (v) { return 255 - v; }); }); o.fill = 255 - r.fill; return o; }
function plainMesh(w) { const e = get(w, "customEnvelopeWarp"), m = e && e.items.get("meshPoints"), b = get(w, "bounds"); if (!m || m.t !== "ObAr" || !b) { return false; } const h = get(m.v, "Hrzn"), v = get(m.v, "Vrtc"); if (!h || !v || h.length !== 16) { return false; } const x0 = get(b, "Left", 0), y0 = get(b, "Top ", 0), W = get(b, "Rght", 0) - x0, H = get(b, "Btom", 0) - y0; return h.every(function (q, i) { return Math.abs(q - x0 - W * (i % 4) / 3) < 0.6 && Math.abs(v[i] - y0 - H * Math.floor(i / 4) / 3) < 0.6; }); }
export function textKey(st) { const l = []; (function go(q) { q.forEach(function (e) { if (e.kind === "text") { l.push(e.id); } if (e.kids) { go(e.kids); } }); }(st.layers)); return l.join(); }

// files inside the document
export function links(b, into) {
    const all = new Reader(b);
    while (all.left > 16) {
        const n = all.u64();
        if (!n || n > all.left) { break; }
        const r = all.part(n);
        if (n % 4 && all.left) { all.skip(Math.min(all.left, 4 - n % 4)); }
        try {
            const raw = r.u.slice(r.p, r.end), kind = r.text(4), v = r.u32(), id = r.pascal(1), name = r.uni(), type = r.text(4);
            r.skip(4);
            const size = r.u64();
            if (r.u8()) { r.u32(); readDesc(r); }
            if (kind === "liFE") { r.u32(); readDesc(r); if (v > 3) { r.skip(16); } r.skip(8); }
            into[id] = { id: id, name: name, type: type, raw: raw, data: kind === "liFD" && size <= r.left ? raw.subarray(raw.length - r.left, raw.length - r.left + size) : null };
        } catch (e) { /* left out */ }
    }
}
export { COLORS, toLab };
