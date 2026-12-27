/*
    Photo Studio - the parts of a layered document: colours, gradients,
    layer styles, adjustments, patterns and paths, both ways between their
    bytes and the objects of core/model.js.
*/

import { readLut } from "./lut.js";
import { Reader, Writer, unpackRow, packRow } from "./bytes.js";
import { readDesc, writeDesc, get, has, dbl, px, pc, ang, num, bool, str, en, list, obj, desc } from "./descriptor.js";
import { fromHsb, fromLab, fromCmyk } from "../core/color.js";
import { ADJUST } from "../core/adjust.js";
import { pt } from "../core/path.js";

/* ---------- names ---------- */

const BM = { norm: "Nrml", diss: "Dslv", dark: "Drkn", "mul ": "Mltp", idiv: "CBrn", lbrn: "linearBurn", dkCl: "darkerColor", lite: "Lghn", scrn: "Scrn", "div ": "CDdg", lddg: "linearDodge", lgCl: "lighterColor", over: "Ovrl", sLit: "SftL", hLit: "HrdL", vLit: "vividLight", lLit: "linearLight", pLit: "pinLight", hMix: "hardMix", diff: "Dfrn", smud: "Xclu", fsub: "blendSubtraction", fdiv: "blendDivide", "hue ": "H   ", "sat ": "Strt", colr: "Clr ", "lum ": "Lmns" };
const swap = function (o) { const r = {}; Object.keys(o).forEach(function (k) { r[o[k]] = k; }); return r; };
const MB = Object.assign(swap(BM), { "Hue ": "hue ", linearHeight: "norm" }), GT = { linear: "Lnr ", radial: "Rdl ", angle: "Angl", reflected: "Rflc", diamond: "Dmnd" }, TG = swap(GT), BS = { inner: "InrB", outer: "OtrB", emboss: "Embs", pillow: "PlEb", stroke: "strokeEmboss" }, SB = swap(BS), TQ = { smooth: "SfBL", hard: "PrBL", chisel: "Slmt" }, QT = swap(TQ), SP = { "in": "InsF", mid: "CtrF", out: "OutF" }, PS = swap(SP);
const mode = function (d, k) { return MB[get(d, k || "Md  ", "Nrml")] || "norm"; }, modeV = function (m) { return en("BlnM", BM[m] || "Nrml"); };

export function readColor(d) {
    if (!d) { return [0, 0, 0]; }
    const g = function (k) { return Number(get(d, k, 0)) || 0; };
    switch (d.cls) {
        case "HSBC": return fromHsb(g("H   "), g("Strt"), g("Brgh"));
        case "CMYC": return fromCmyk(g("Cyn ") / 100, g("Mgnt") / 100, g("Ylw ") / 100, g("Blck") / 100);
        case "Grsc": { const v = 255 * (1 - g("Gry ") / 100); return [v, v, v]; }
        case "LbCl": return fromLab(g("Lmnc"), g("A   "), g("B   "));
    }
    return has(d, "redFloat") ? [g("redFloat") * 255, g("greenFloat") * 255, g("blueFloat") * 255] : [g("Rd  "), g("Grn "), g("Bl  ")];
}
export function colorV(c) { return obj("RGBC", { "Rd  ": dbl(c[0]), "Grn ": dbl(c[1]), "Bl  ": dbl(c[2]) }); }
export function readGradient(d) {
    const g = { name: String(get(d, "Nm  ", "Custom")).replace(/^\$\$\$.*=/, ""), stops: [], alphas: [], smooth: get(d, "Intr", 4096) / 4096 };
    get(d, "Clrs", []).forEach(function (q) { const t = get(q.v, "Type", "UsrS"); g.stops.push({ p: get(q.v, "Lctn", 0) / 4096, m: get(q.v, "Mdpn", 50) / 100, c: t === "FrgC" ? "fg" : t === "BckC" ? "bg" : readColor(get(q.v, "Clr ")) }); });
    get(d, "Trns", []).forEach(function (q) { g.alphas.push({ p: get(q.v, "Lctn", 0) / 4096, m: get(q.v, "Mdpn", 50) / 100, a: get(q.v, "Opct", 100) / 100 }); });
    // a midpoint is stored with the stop after it, here it belongs to the one before
    [g.stops, g.alphas].forEach(function (l) { l.sort(function (a, b) { return a.p - b.p; }); for (let i = 0; i < l.length; i++) { l[i].m = i + 1 < l.length ? l[i + 1].m : 0.5; } });
    if (g.stops.length < 2) { const c = g.stops[0] ? g.stops[0].c : [0, 0, 0]; g.stops = [{ p: 0, m: 0.5, c: c }, { p: 1, m: 0.5, c: g.stops[0] ? c : [255, 255, 255] }]; }
    if (!g.alphas.length) { g.alphas = [{ p: 0, a: 1, m: 0.5 }, { p: 1, a: 1, m: 0.5 }]; }
    return g;
}
export function gradientV(g) {
    const mid = function (l, i) { return num((i ? l[i - 1].m === undefined ? 0.5 : l[i - 1].m : 0.5) * 100); }, sort = function (l) { return l.slice().sort(function (a, b) { return a.p - b.p; }); }, s = sort(g.stops), a = sort(g.alphas);
    return obj("Grdn", { "Nm  ": str(g.name || "Custom"), GrdF: en("GrdF", "CstS"), Intr: dbl((g.smooth === undefined ? 1 : g.smooth) * 4096), Clrs: list(s.map(function (q, i) { return obj("Clrt", Object.assign(typeof q.c === "string" ? {} : { "Clr ": colorV(q.c) }, { Type: en("Clry", q.c === "fg" ? "FrgC" : q.c === "bg" ? "BckC" : "UsrS"), Lctn: num(q.p * 4096), Mdpn: mid(s, i) })); })), Trns: list(a.map(function (q, i) { return obj("TrnS", { Opct: pc(q.a * 100), Lctn: num(q.p * 4096), Mdpn: mid(a, i) }); })) }, "Gradient");
}
function readContour(d) { if (!d) { return null; } const p = get(d, "Crv ", []).map(function (q) { return [get(q.v, "Hrzn", 0), get(q.v, "Vrtc", 0)]; }); return p.length < 2 || (p.length === 2 && !p[0][0] && !p[0][1] && p[1][0] === 255 && p[1][1] === 255) ? null : { name: get(d, "Nm  ", ""), pts: p, smooth: !get(d, "Crv ", []).some(function (q) { return get(q.v, "Cnty", true) === false; }) }; }
function contourV(c) { return obj("ShpC", { "Nm  ": str(c ? c.name || "Custom" : "Linear"), "Crv ": list((c ? c.pts : [[0, 0], [255, 255]]).map(function (p) { return obj("CrPt", Object.assign({ Hrzn: dbl(p[0]), Vrtc: dbl(p[1]) }, c && c.smooth === false ? { Cnty: bool(false) } : null)); })) }); }

/* ---------- layer styles ---------- */

const KEYS = { DrSh: "drop", IrSh: "ishadow", OrGl: "oglow", IrGl: "iglow", ebbl: "bevel", ChFX: "satin", SoFi: "cover", GrFl: "gover", patternFill: "pover", FrFX: "stroke" };
export function readFx(d, pats) {
    const out = { on: get(d, "masterFXSwitch", true), list: [] }, k0 = get(d, "Scl ", 100) / 100;
    const one = function (key, e) {
        const t = KEYS[key], g = function (k, v) { return get(e, k, v); }, f = { t: t, on: g("enab", true), op: g("Opct", 100) / 100, mode: mode(e) };
        const pat = function () { const p = g("Ptrn"); return p ? pats(get(p, "Idnt", ""), get(p, "Nm  ", "")) : null; };
        if (t === "drop" || t === "ishadow") { Object.assign(f, { c: readColor(g("Clr ")), angle: g("lagl", 120), global: g("uglg", true), dist: g("Dstn", 5) * k0, spread: g("Ckmt", 0), size: g("blur", 5) * k0, noise: g("Nose", 0), cont: readContour(g("TrnS")) }); if (t === "drop") { f.knock = g("layerConceals", true); } }
        if (t === "oglow" || t === "iglow") { Object.assign(f, { spread: g("Ckmt", 0), size: g("blur", 5) * k0, noise: g("Nose", 0), range: g("Inpr", 50), cont: readContour(g("TrnS")), exact: g("GlwT") === "PrBL" }); if (has(e, "Grad")) { f.g = readGradient(g("Grad")); } f.c = has(e, "Clr ") ? readColor(g("Clr ")) : [255, 255, 190]; if (t === "iglow") { f.center = g("glwS") === "SrcC"; } }
        if (t === "bevel") { Object.assign(f, { style: SB[g("bvlS")] || "inner", tech: QT[g("bvlT")] || "smooth", depth: g("srgR", 100), down: g("bvlD") === "Out ", size: g("blur", 5) * k0, soft: g("Sftn", 0) * k0, angle: g("lagl", 120), alt: g("Lald", 30), global: g("uglg", true), hmode: mode(e, "hglM"), hc: readColor(g("hglC")), hop: g("hglO", 75) / 100, smode: mode(e, "sdwM"), sc: readColor(g("sdwC")), sop: g("sdwO", 75) / 100, cont: readContour(g("TrnS")) }); }
        if (t === "satin") { Object.assign(f, { c: readColor(g("Clr ")), angle: g("lagl", 19), dist: g("Dstn", 11) * k0, size: g("blur", 14) * k0, inv: g("Invr", true), cont: readContour(g("MpgS")) }); }
        if (t === "cover") { f.c = readColor(g("Clr ")); }
        const off = g("Ofst"), ph = g("phase");
        if (t === "gover" || (t === "stroke" && g("PntT") === "GrFl")) { const q = { g: readGradient(g("Grad")), type: TG[g("Type")] || "linear", angle: g("Angl", 90), scale: g("Scl ", 100), rev: g("Rvrs", false), align: g("Algn", true), ox: off ? get(off, "Hrzn", 0) : 0, oy: off ? get(off, "Vrtc", 0) : 0 }; if (t === "gover") { Object.assign(f, q); } else { f.fill = Object.assign({ t: "gradient" }, q); } }
        if (t === "pover" || (t === "stroke" && g("PntT") === "Ptrn")) { const q = { pat: pat(), scale: g("Scl ", 100), link: g("Algn", g("Lnkd", true)), ox: ph ? get(ph, "Hrzn", 0) : 0, oy: ph ? get(ph, "Vrtc", 0) : 0 }; if (t === "pover") { Object.assign(f, q); } else { f.fill = Object.assign({ t: "pattern" }, q); } }
        if (t === "stroke") { f.size = g("Sz  ", 3) * k0; f.pos = PS[g("Styl")] || "out"; if (!f.fill) { f.fill = { t: "color", c: readColor(g("Clr ")) }; } }
        out.list.push(f);
    };
    d.items.forEach(function (v, k) { if (KEYS[k] && v.t === "Objc" && !has(d, k + "Multi")) { one(k, v.v); } });
    // newer documents may hold several of a kind
    [["dropShadowMulti", "DrSh"], ["innerShadowMulti", "IrSh"], ["solidFillMulti", "SoFi"], ["gradientFillMulti", "GrFl"], ["frameFXMulti", "FrFX"]].forEach(function (m) { const l = get(d, m[0]); if (l) { out.list = out.list.filter(function (f) { return f.t !== KEYS[m[1]]; }); l.forEach(function (q) { one(m[1], q.v); }); } });
    out.list.forEach(function (f) { if (f.exact && !f.spread) { f.spread = 0; } });
    return out;
}
export function writeFx(fx) {
    const o = { "Scl ": pc(100), masterFXSwitch: bool(fx.on) }, use = {};
    fx.list.forEach(function (f) { if (!use[f.t]) { use[f.t] = f; } });
    const head = function (f) { return { enab: bool(f.on), "Md  ": modeV(f.mode), Opct: pc(f.op * 100) }; };
    Object.keys(KEYS).forEach(function (k) {
        const f = use[KEYS[k]];
        if (!f) { return; }
        let e = null;
        const patV = function (p) { return obj("Ptrn", { "Nm  ": str(p ? p.name : ""), Idnt: str(p ? p.id : "") }); }, off = function (q, u) { return obj("Pnt ", { Hrzn: u(q.ox || 0), Vrtc: u(q.oy || 0) }); };
        const grad = function (q) { return { Grad: gradientV(q.g), Angl: ang(q.angle || 0), Type: en("GrdT", GT[q.type] || "Lnr "), Rvrs: bool(q.rev), Algn: bool(q.align !== false), "Scl ": pc(q.scale || 100), Ofst: off(q, pc) }; };
        if (f.t === "drop" || f.t === "ishadow") { e = Object.assign(head(f), { "Clr ": colorV(f.c), uglg: bool(f.global !== false), lagl: ang(f.angle), Dstn: px(f.dist), Ckmt: px(f.spread || 0), blur: px(f.size), Nose: pc(f.noise || 0), AntA: bool(false), TrnS: contourV(f.cont) }); if (f.t === "drop") { e.layerConceals = bool(f.knock !== false); } }
        if (f.t === "oglow" || f.t === "iglow") { e = Object.assign(head(f), f.g ? { Grad: gradientV(f.g) } : { "Clr ": colorV(f.c) }, { GlwT: en("BETE", f.exact ? "PrBL" : "SfBL"), Ckmt: px(f.spread || 0), blur: px(f.size), Nose: pc(f.noise || 0), ShdN: pc(0), AntA: bool(false), TrnS: contourV(f.cont), Inpr: pc(f.range || 50) }); if (f.t === "iglow") { e.glwS = en("IGSr", f.center ? "SrcC" : "SrcE"); } }
        if (f.t === "bevel") { e = { enab: bool(f.on), hglM: modeV(f.hmode), hglC: colorV(f.hc), hglO: pc(f.hop * 100), sdwM: modeV(f.smode), sdwC: colorV(f.sc), sdwO: pc(f.sop * 100), bvlT: en("bvlT", TQ[f.tech] || "SfBL"), bvlS: en("BESl", BS[f.style] || "InrB"), uglg: bool(f.global !== false), lagl: ang(f.angle), Lald: ang(f.alt === undefined ? 30 : f.alt), srgR: pc(f.depth), blur: px(f.size), bvlD: en("BESs", f.down ? "Out " : "In  "), TrnS: contourV(f.cont), antialiasGloss: bool(false), Sftn: px(f.soft || 0), useShape: bool(false), useTexture: bool(false) }; }
        if (f.t === "satin") { e = Object.assign(head(f), { "Clr ": colorV(f.c), AntA: bool(false), Invr: bool(f.inv !== false), lagl: ang(f.angle), Dstn: px(f.dist), blur: px(f.size), MpgS: contourV(f.cont) }); }
        if (f.t === "cover") { e = Object.assign(head(f), { "Clr ": colorV(f.c) }); }
        if (f.t === "gover") { e = Object.assign(head(f), grad(f)); }
        if (f.t === "pover") { e = Object.assign(head(f), { Ptrn: patV(f.pat), "Scl ": pc(f.scale || 100), Algn: bool(f.link !== false), phase: off(f, dbl) }); }
        if (f.t === "stroke") { const q = f.fill; e = Object.assign({ enab: bool(f.on), Styl: en("FStl", SP[f.pos] || "OutF"), PntT: en("FrFl", q.t === "gradient" ? "GrFl" : q.t === "pattern" ? "Ptrn" : "SClr"), "Md  ": modeV(f.mode), Opct: pc(f.op * 100), "Sz  ": px(f.size) }, q.t === "gradient" ? grad(q) : q.t === "pattern" ? { Ptrn: patV(q.pat), "Scl ": pc(q.scale || 100), Lnkd: bool(q.link !== false), phase: off(q, dbl) } : { "Clr ": colorV(q.c) }); }
        o[k] = obj(k, e);
    });
    const w = new Writer();
    w.u32(0).u32(16);
    writeDesc(w, desc("null", o));
    return w.done();
}

/* ---------- fills ---------- */

export function readFill(key, d, pats) {
    const g = function (k, v) { return get(d, k, v); };
    if (key === "SoCo") { return { t: "color", c: readColor(g("Clr ")) }; }
    if (key === "GdFl") { const o = g("Ofst"); return { t: "gradient", g: readGradient(g("Grad")), type: TG[g("Type")] || "linear", angle: g("Angl", 90), scale: g("Scl ", 100), rev: g("Rvrs", false), dith: g("Dthr", false), align: g("Algn", true), ox: o ? get(o, "Hrzn", 0) : 0, oy: o ? get(o, "Vrtc", 0) : 0 }; }
    const p = g("Ptrn"), h = g("phase");
    return { t: "pattern", pat: p ? pats(get(p, "Idnt", ""), get(p, "Nm  ", "")) : null, scale: g("Scl ", 100), link: g("Algn", true), ox: h ? get(h, "Hrzn", 0) : 0, oy: h ? get(h, "Vrtc", 0) : 0 };
}
export function fillKey(f) { return f.t === "gradient" ? "GdFl" : f.t === "pattern" ? "PtFl" : "SoCo"; }
export function fillDesc(f, cls) {
    if (f.t === "gradient") { return desc(cls || "null", { Grad: gradientV(f.g), Angl: ang(f.angle || 0), Type: en("GrdT", GT[f.type] || "Lnr "), Dthr: bool(f.dith), Rvrs: bool(f.rev), Algn: bool(f.align !== false), "Scl ": pc(f.scale || 100), Ofst: obj("Pnt ", { Hrzn: pc(f.ox || 0), Vrtc: pc(f.oy || 0) }) }); }
    if (f.t === "pattern") { return desc(cls || "null", { Ptrn: obj("Ptrn", { "Nm  ": str(f.pat ? f.pat.name : ""), Idnt: str(f.pat ? f.pat.id : "") }), "Scl ": pc(f.scale || 100), Algn: bool(f.link !== false), phase: obj("Pnt ", { Hrzn: dbl(f.ox || 0), Vrtc: dbl(f.oy || 0) }) }); }
    return desc(cls || "null", { "Clr ": colorV(f.c) });
}
const AL = { "in": "strokeStyleAlignInside", mid: "strokeStyleAlignCenter", out: "strokeStyleAlignOutside" }, LA = swap(AL), CA = { butt: "strokeStyleButtCap", round: "strokeStyleRoundCap", square: "strokeStyleSquareCap" }, AC = swap(CA), JO = { miter: "strokeStyleMiterJoin", round: "strokeStyleRoundJoin", bevel: "strokeStyleBevelJoin" }, OJ = swap(JO);
export function readStrokeStyle(d, pats) {
    const c = get(d, "strokeStyleContent"), cls = c && c.cls, w = get(d, "strokeStyleLineWidth", 3);
    return { fillOn: get(d, "fillEnabled", true), stroke: { on: get(d, "strokeEnabled", true), w: w, pos: LA[get(d, "strokeStyleLineAlignment")] || "in", cap: AC[get(d, "strokeStyleLineCapType")] || "butt", join: OJ[get(d, "strokeStyleLineJoinType")] || "miter", dash: get(d, "strokeStyleLineDashSet", []).map(function (q) { return q.v; }), fill: c ? readFill(cls === "gradientLayer" ? "GdFl" : cls === "patternLayer" ? "PtFl" : "SoCo", c, pats) : { t: "color", c: [0, 0, 0] } } };
}
export function strokeDesc(shape) {
    const s = shape.stroke, none = function (v) { return { t: "UntF", u: "#Nne", v: v }; };
    return desc("strokeStyle", { strokeStyleVersion: num(2), strokeEnabled: bool(s.on), fillEnabled: bool(shape.fillOn !== false), strokeStyleLineWidth: px(s.w), strokeStyleLineDashOffset: { t: "UntF", u: "#Pnt", v: 0 }, strokeStyleMiterLimit: dbl(100), strokeStyleLineCapType: en("strokeStyleLineCapType", CA[s.cap] || CA.butt), strokeStyleLineJoinType: en("strokeStyleLineJoinType", JO[s.join] || JO.miter), strokeStyleLineAlignment: en("strokeStyleLineAlignment", AL[s.pos] || AL["in"]), strokeStyleScaleLock: bool(false), strokeStyleStrokeAdjust: bool(false), strokeStyleLineDashSet: list((s.dash || []).map(none)), strokeStyleBlendMode: en("BlnM", "Nrml"), strokeStyleOpacity: pc(100), strokeStyleContent: { t: "Objc", v: fillDesc(s.fill, s.fill.t === "gradient" ? "gradientLayer" : s.fill.t === "pattern" ? "patternLayer" : "solidColorLayer") }, strokeStyleResolution: dbl(72) });
}

/* ---------- adjustments ---------- */

const D16 = function (r) { if (r.u32() !== 16) { throw new Error("unknown version"); } return readDesc(r); };
const SEL = ["r", "y", "g", "c", "b", "m", "w", "n", "k"];
function space(r) { const s = r.u16(), v = [r.u16(), r.u16(), r.u16(), r.u16()]; return s === 1 ? fromHsb(v[0] / 65535 * 360, v[1] / 655.35, v[2] / 655.35) : s === 2 ? fromCmyk(1 - v[0] / 65535, 1 - v[1] / 65535, 1 - v[2] / 65535, 1 - v[3] / 65535) : s === 7 ? fromLab(v[0] / 100, (v[1] << 16 >> 16) / 100, (v[2] << 16 >> 16) / 100) : s === 8 ? [0, 1, 2].map(function () { return 255 - v[0] / 10000 * 255; }) : [v[0] / 257, v[1] / 257, v[2] / 257]; }
function spaceV(w, c) { w.u16(0); [0, 1, 2].forEach(function (i) { w.u16(Math.round(Math.max(0, Math.min(255, c[i])) * 257)); }); w.u16(0); }
// block key -> { t, p } or null
export function readAdjust(key, r) {
    const I = function () { return r.i16(); };
    let t, p;
    const make = function (k) { t = k; p = ADJUST[k].def(); };
    switch (key) {
        case "brit": make("bright"); p.b = I(); p.c = I(); p.legacy = true; break;
        case "CgEd": { make("bright"); const d = D16(r); p.b = get(d, "Brgh", 0); p.c = get(d, "Cntr", 0); p.legacy = get(d, "useLegacy", false); break; }
        case "levl": make("levels"); r.u16(); ["m", "r", "g", "b"].forEach(function (k) { p[k] = { b: I(), w: I(), ob: I(), ow: I(), g: I() / 100 }; }); break;
        case "curv": {
            make("curves");
            const map = r.u8(), v = r.u16(), bits = v === 1 ? r.u32() : 0, names = ["m", "r", "g", "b"];
            const points = function () { const n = r.u16(), l = []; for (let i = 0; i < n; i++) { const o = I(), x = I(); l.push([x, o]); } return l.length ? l : [[0, 0], [255, 255]]; };
            if (map) { p.maps = {}; for (let i = 0; i < 32; i++) { if (bits & (1 << i)) { const b = Array.from(r.bytes(256)); if (names[i]) { p.maps[names[i]] = b; } } } } else if (v === 4) { const n = r.u32(); for (let i = 0; i < n; i++) { const c = r.u16(), l = points(); if (names[c]) { p[names[c]] = l; } } } else { for (let i = 0; i < 32; i++) { if (bits & (1 << i)) { const l = points(); if (names[i]) { p[names[i]] = l; } } } }
            break;
        }
        case "expA": make("exposure"); r.u16(); p.e = r.f32(); p.o = r.f32(); p.g = r.f32(); break;
        case "vibA": { make("vibrance"); const d = D16(r); p.v = get(d, "vibrance", 0); p.s = get(d, "Strt", 0); break; }
        case "hue2": case "hue ": { make("hue"); r.u16(); p.colorize = !!r.u8(); r.u8(); p.co = [I(), I(), I()]; if (p.co[0] < 0) { p.co[0] += 360; } p.m = [I(), I(), I()]; ["r", "y", "g", "c", "b", "mg"].forEach(function (k) { p.rng[k] = [I(), I(), I(), I()]; p[k] = [I(), I(), I()]; }); break; }
        case "blnc": make("balance"); ["s", "m", "h"].forEach(function (k) { p[k] = [I(), I(), I()]; }); p.keep = !!r.u8(); break;
        case "blwh": { make("bw"); const d = D16(r); p.r = get(d, "Rd  ", 40); p.y = get(d, "Yllw", 60); p.g = get(d, "Grn ", 40); p.c = get(d, "Cyn ", 60); p.b = get(d, "Bl  ", 20); p.m = get(d, "Mgnt", 80); p.tint = get(d, "useTint", false); if (has(d, "tintColor")) { p.color = readColor(get(d, "tintColor")); } break; }
        case "phfl": { make("photo"); const v = r.u16(); if (v === 3) { const x = r.i32() / 32768 * 0.9642, y = r.i32() / 32768, z = r.i32() / 32768 * 0.8249, f = function (q) { return q > 0.008856 ? Math.cbrt(q) : 7.787 * q + 16 / 116; }; p.color = fromLab(116 * f(y) - 16, 500 * (f(x / 0.9642) - f(y)), 200 * (f(y) - f(z / 0.8249))); } else { p.color = space(r); } p.d = r.u32(); if (p.d > 100) { p.d /= 100; } p.keep = !!r.u8(); break; }
        case "mixr": { make("mixer"); r.u16(); p.mono = !!r.u16(); const ch = function () { const l = [I(), I(), I()]; I(); l.push(I()); return l; }; if (p.mono) { p.k = ch(); } else { p.r = ch(); p.g = ch(); p.b = ch(); if (r.left >= 10) { p.k = ch(); } } break; }
        case "clrL": { make("lookup"); r.u16(); const d = D16(r); p.name = get(d, "Nm  ", get(d, "LUT3DFileName", "")); p.file = get(d, "LUT3DFileData", null); p.fmt = get(d, "LUTFormat", ""); if (p.file) { try { const t = readLut(p.file, "x." + (/3DL/.test(p.fmt) ? "3dl" : /LOOK/.test(p.fmt) ? "look" : "cube")); p.size = t.size; p.data = t.data; if (!p.name) { p.name = t.name; } } catch (e) { /* shown without effect */ } } break; }
        case "nvrt": make("invert"); break;
        case "post": make("poster"); p.n = r.u16(); break;
        case "thrs": make("thresh"); p.t = r.u16(); break;
        case "grdm": {
            make("gmap");
            const v = r.u16(), g = { stops: [], alphas: [] };
            p.rev = !!r.u8(); p.dith = !!r.u8();
            if (v === 3) { r.skip(4); }
            g.name = r.uni();
            for (let i = r.u16(); i > 0; i--) { g.stops.push({ p: r.u32() / 4096, m: r.u32() / 100, c: space(r) }); r.skip(2); }
            for (let i = r.u16(); i > 0; i--) { g.alphas.push({ p: r.u32() / 4096, m: r.u32() / 100, a: r.u16() / 255 }); }
            r.u16(); g.smooth = r.u16() / 4096;
            [g.stops, g.alphas].forEach(function (l) { for (let i = 0; i < l.length; i++) { l[i].m = i + 1 < l.length ? l[i + 1].m : 0.5; } });
            if (g.stops.length > 1) { p.g = g; }
            break;
        }
        case "selc": make("select"); r.u16(); p.abs = r.u16() === 1; r.skip(8); SEL.forEach(function (k) { p[k] = [I(), I(), I(), I()]; }); break;
        default: return null;
    }
    return { t: t, p: p };
}
export const ADJ_KEYS = ["brit", "CgEd", "levl", "curv", "expA", "vibA", "hue2", "hue ", "blnc", "blwh", "phfl", "mixr", "clrL", "nvrt", "post", "thrs", "grdm", "selc"];
// -> [[key, bytes], ...]
export function writeAdjust(a) {
    const w = new Writer(256), p = a.p, I = function (v) { w.i16(Math.round(v)); }, D = function (o) { w.u32(16); writeDesc(w, desc("null", o)); }, out = function (k) { return [[k, w.done()]]; };
    switch (a.t) {
        case "bright": { I(p.b); I(p.c); I(127); w.u8(0).u8(0); const b = w.done(); w.p = 0; D({ Vrsn: num(1), Brgh: num(p.b), Cntr: num(p.c), means: num(127), "Lab ": bool(false), useLegacy: bool(p.legacy), Auto: bool(false) }); return [["brit", b], ["CgEd", w.done()]]; }
        case "levels": w.u16(2); for (let i = 0; i < 29; i++) { const l = p[["m", "r", "g", "b"][i]] || { b: 0, w: 255, ob: 0, ow: 255, g: 1 }; I(l.b); I(l.w); I(l.ob); I(l.ow); I(l.g * 100); } return out("levl");
        case "curves": {
            const names = ["m", "r", "g", "b"], use = names.map(function (k, i) { return [k, i]; }).filter(function (q) { return q[0] === "m" || JSON.stringify(p[q[0]]) !== "[[0,0],[255,255]]"; }), pts = function (k) { const l = p.maps && p.maps[k] ? [0, 32, 64, 96, 128, 160, 192, 224, 255].map(function (x) { return [x, p.maps[k][x]]; }) : p[k]; w.u16(l.length); l.forEach(function (q) { I(q[1]); I(q[0]); }); };
            w.u8(0).u16(1).u32(use.reduce(function (s, q) { return s | (1 << q[1]); }, 0));
            use.forEach(function (q) { pts(q[0]); });
            w.text("Crv ").u16(4).u32(use.length);
            use.forEach(function (q) { w.u16(q[1]); pts(q[0]); });
            return out("curv");
        }
        case "exposure": w.u16(1).f32(p.e).f32(p.o).f32(p.g); return out("expA");
        case "vibrance": D({ vibrance: num(p.v), Strt: num(p.s) }); return out("vibA");
        case "hue": w.u16(2).u8(p.colorize ? 1 : 0).u8(0); p.co.forEach(I); p.m.forEach(I); ["r", "y", "g", "c", "b", "mg"].forEach(function (k) { p.rng[k].forEach(I); p[k].forEach(I); }); return out("hue2");
        case "balance": ["s", "m", "h"].forEach(function (k) { p[k].forEach(I); }); w.u8(p.keep ? 1 : 0).u8(0); return out("blnc");
        case "bw": D({ "Rd  ": num(p.r), Yllw: num(p.y), "Grn ": num(p.g), "Cyn ": num(p.c), "Bl  ": num(p.b), Mgnt: num(p.m), useTint: bool(p.tint), tintColor: colorV(p.color), bwPresetKind: num(1), blackAndWhitePresetFileName: str("") }); return out("blwh");
        case "photo": w.u16(2); spaceV(w, p.color); w.u32(Math.round(p.d)).u8(p.keep ? 1 : 0).zeros(3); return out("phfl");
        case "mixer": { const ch = function (c) { I(c[0]); I(c[1]); I(c[2]); I(0); I(c[3]); }; w.u16(1).u16(p.mono ? 1 : 0); if (p.mono) { ch(p.k); w.zeros(30); } else { ch(p.r); ch(p.g); ch(p.b); ch(p.k); } return out("mixr"); }
        case "lookup": { let t = 'TITLE "' + String(p.name || "Table").replace(/"/g, "") + '"\nLUT_3D_SIZE ' + p.size + "\n"; const l = []; for (let i = 0; i + 2 < (p.data ? p.data.length : 0); i += 3) { l.push(p.data[i].toFixed(6) + " " + p.data[i + 1].toFixed(6) + " " + p.data[i + 2].toFixed(6)); } t += l.join("\n") + "\n"; w.u16(1); D(Object.assign({ lookupType: en("colorLookupType", "3DLUT"), "Nm  ": str(p.name || ""), Dthr: bool(true) }, p.data ? { LUTFormat: en("LUTFormatType", "LUTFormatCUBE"), dataOrder: en("colorLookupOrder", "rgbOrder"), tableOrder: en("colorLookupOrder", "bgrOrder"), LUT3DFileData: { t: "tdta", v: Uint8Array.from(t, function (c) { return c.charCodeAt(0); }) }, LUT3DFileName: str((p.name || "Table") + ".cube") } : null)); return out("clrL"); }
        case "invert": return out("nvrt");
        case "poster": w.u16(p.n).u16(0); return out("post");
        case "thresh": w.u16(p.t).u16(0); return out("thrs");
        case "gmap": {
            const g = p.g, s = g.stops, l = g.alphas;
            w.u16(1).u8(p.rev ? 1 : 0).u8(p.dith ? 1 : 0).uni(g.name || "Custom");
            w.u16(s.length); s.forEach(function (q, i) { w.u32(Math.round(q.p * 4096)).u32(Math.round((i ? s[i - 1].m : 0.5) * 100)); spaceV(w, typeof q.c === "string" ? q.c === "fg" ? [0, 0, 0] : [255, 255, 255] : q.c); w.u16(0); });
            w.u16(l.length); l.forEach(function (q, i) { w.u32(Math.round(q.p * 4096)).u32(Math.round((i ? l[i - 1].m : 0.5) * 100)).u16(Math.round(q.a * 255)); });
            w.u16(2).u16(Math.round((g.smooth === undefined ? 1 : g.smooth) * 4096)).u16(32).u16(0).u32(0).u16(0).u16(0).u32(2048).u16(3).zeros(8);
            for (let i = 0; i < 4; i++) { w.u16(32768); }
            w.u16(0);
            return out("grdm");
        }
        case "select": w.u16(1).u16(p.abs ? 1 : 0).zeros(8); SEL.forEach(function (k) { p[k].forEach(I); }); return out("selc");
    }
    return [];
}

/* ---------- patterns ---------- */

export function readPatterns(b, into) {
    const all = new Reader(b);
    while (all.left > 12) {
        const n = all.u32();
        if (!n || n > all.left) { break; }
        const r = all.part(n);
        all.skip(Math.min(all.left, (4 - n % 4) % 4));
        try { const p = readPattern(r); if (p) { into[p.id] = p; } } catch (e) { /* one broken pattern does not spoil the others */ }
    }
}
export function readPattern(r) {
    r.u32();
    const m = r.u32(), h = r.u16(), w = r.u16(), name = r.uni(), id = r.pascal(1);
    let pal = null;
    if (m === 2) { pal = r.bytes(768); r.skip(4); }
    const p = readPlanes(r, w, h);
    if (p.w * p.h > 1 << 26) { return null; }
    const o = new Uint8ClampedArray(p.w * p.h * 4), L = p.list;
    for (let i = 0, q = 0; i < p.w * p.h; i++, q += 4) {
        if (pal) { const c = L[0] ? L[0][i] * 3 : 0; o[q] = pal[c]; o[q + 1] = pal[c + 1]; o[q + 2] = pal[c + 2]; } else if (m === 1) { o[q] = o[q + 1] = o[q + 2] = L[0] ? L[0][i] : 0; } else { o[q] = L[0] ? L[0][i] : 0; o[q + 1] = L[1] ? L[1][i] : 0; o[q + 2] = L[2] ? L[2][i] : 0; }
        o[q + 3] = p.alpha ? p.alpha[i] : 255;
    }
    return { id: id, name: name.replace(/^\$\$\$.*=/, ""), w: p.w, h: p.h, d: o };
}
// a list of 8 bit planes with their own places, as patterns and brushes store them
export function readPlanes(r, w0, h0) {
    r.u32(); r.u32();
    const T = r.u32(), L = r.u32(), B = r.u32(), R = r.u32(), n = r.u32(), w = R - L, h = B - T, out = { w: w, h: h, list: [], alpha: null };
    if (!(w > 0 && h > 0 && w <= 30000 && h <= 30000 && n <= 56) || w * h > 1 << 27) { throw new Error("bad size"); }
    void w0; void h0;
    for (let i = 0; i < n + 2 && r.left >= 4; i++) {
        if (!r.u32()) { continue; }
        const len = r.u32();
        if (!len) { continue; }
        const q = r.part(len), dep = q.u32(), t = q.i32(), l = q.i32(), b = q.i32(), e = q.i32();
        q.u16();
        const zip = q.u8(), cw = e - l, ch = b - t, by = dep === 16 ? 2 : 1;
        if (cw <= 0 || ch <= 0 || cw > w || ch > h) { continue; }
        const o = new Uint8Array(w * h), row = new Uint8Array(cw * by), rows = [];
        if (zip === 1) { for (let y = 0; y < ch; y++) { rows.push(q.u16()); } }
        for (let y = 0; y < ch; y++) { if (zip === 1) { const s = q.bytes(rows[y]); row.fill(0); unpackRow(s, 0, s.length, row, 0, row.length); } else { row.set(q.bytes(cw * by)); } const at = (y + t - T) * w + l - L; for (let x = 0; x < cw; x++) { o[at + x] = row[x * by]; } }
        if (i >= n) { out.alpha = o; } else { out.list[i] = o; }
    }
    return out;
}
export function writePattern(w, p) { w.sized(function () { patternBody(w, p); }); w.pad(4); }
export function patternBody(w, p) {
    w.u32(1).u32(3).u16(p.h).u16(p.w).uni(p.name).pascal(p.id, 1);
    w.u32(3);
    w.sized(function () {
        w.u32(0).u32(0).u32(p.h).u32(p.w).u32(24);
        const plane = function (c) { w.u32(1); w.sized(function () { w.u32(8).u32(0).u32(0).u32(p.h).u32(p.w).u16(8).u8(1); const row = new Uint8Array(p.w), o = new Uint8Array(p.w * 2 + 16), rows = []; for (let y = 0; y < p.h; y++) { for (let x = 0; x < p.w; x++) { row[x] = p.d[(y * p.w + x) * 4 + c]; } rows.push(o.slice(0, packRow(row, 0, p.w, o, 0))); } rows.forEach(function (q) { w.u16(q.length); }); rows.forEach(function (q) { w.bytes(q); }); }); };
        plane(0); plane(1); plane(2);
        for (let i = 3; i < 25; i++) { w.u32(0); }
        plane(3);
    });
}

/* ---------- paths ---------- */

const OPS = ["xor", "add", "sub", "meet"];
export function readPath(r, W, H) {
    const out = [];
    let s = null, n = 0;
    out.inverse = false;
    while (r.left >= 26) {
        const k = r.u16(), q = r.part(24);
        if (k === 0 || k === 3) { n = q.u16(); const op = q.i16(); s = { closed: k === 0, op: OPS[op] || "add", pts: [] }; if (n < 100000) { out.push(s); } } else if (k === 1 || k === 2 || k === 4 || k === 5) {
            const f = function () { return q.i32() / 16777216; }, ay = f() * H, ax = f() * W, y = f() * H, x = f() * W, by = f() * H, bx = f() * W;
            if (s && s.pts.length < n) { const p = pt(x, y, ax, ay, bx, by); p.smooth = k === 1 || k === 4; s.pts.push(p); }
        } else if (k === 8) { out.inverse = q.u16() === 1; }
    }
    return out.filter(function (q) { return q.pts.length; });
}
export function writePath(w, subs, W, H) {
    const F = function (v) { w.i32(Math.max(-2147483648, Math.min(2147483647, Math.round(v * 16777216)))); };
    w.u16(6).zeros(24).u16(8).u16(subs.inverse ? 1 : 0).zeros(22);
    subs.forEach(function (s, i) {
        w.u16(s.closed ? 0 : 3).u16(s.pts.length).i16(Math.max(0, OPS.indexOf(s.op))).u16(1).u32(i).zeros(14);
        s.pts.forEach(function (p) { w.u16((s.closed ? 1 : 4) + (p.smooth ? 0 : 1)); F(p.ay / H); F(p.ax / W); F(p.y / H); F(p.x / W); F(p.by / H); F(p.bx / W); });
    });
}
