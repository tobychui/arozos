/*
    Photo Studio - descriptors, the tree of named values layered documents
    use for styles, text and fills.

    A descriptor is { cls, name, items: Map(key -> value) }, a value is
    { t: four letter type, v, u: unit, e: enum type }.
*/

// four letters, yet written like long names
const LONG = { warp: 1, time: 1, hold: 1, list: 1 };

function id(r) { const n = r.u32(); return r.text(n || 4); }
function putId(w, s) { if (s.length === 4 && !LONG[s]) { w.u32(0); } else { w.u32(s.length); } w.text(s); }

export function readDesc(r, depth) {
    if ((depth || 0) > 60) { throw new Error("nested too deeply"); }
    const d = { name: r.uni(), cls: id(r), items: new Map() }, n = r.u32();
    for (let i = 0; i < n; i++) { const k = id(r); d.items.set(k, value(r, r.text(4), (depth || 0) + 1)); }
    return d;
}
function value(r, t, z) {
    switch (t) {
        case "Objc": case "GlbO": return { t: t, v: readDesc(r, z) };
        case "VlLs": { const n = r.u32(), l = []; for (let i = 0; i < n; i++) { l.push(value(r, r.text(4), z + 1)); } return { t: t, v: l }; }
        case "doub": return { t: t, v: r.f64() };
        case "UntF": { const u = r.text(4); return { t: t, u: u, v: r.f64() }; }
        case "UnFl": { const u = r.text(4), n = r.u32(), l = []; for (let i = 0; i < n; i++) { l.push(r.f64()); } return { t: t, u: u, v: l }; }
        case "TEXT": return { t: t, v: r.uni() };
        case "enum": { const e = id(r); return { t: t, e: e, v: id(r) }; }
        case "long": return { t: t, v: r.i32() };
        case "comp": return { t: t, v: [r.u32(), r.u32()] };
        case "bool": return { t: t, v: r.u8() !== 0 };
        case "type": case "GlbC": { const n = r.uni(); return { t: t, n: n, v: id(r) }; }
        case "alis": case "tdta": case "Pth ": { const n = r.u32(); return { t: t, v: r.bytes(n).slice() }; }
        case "ObAr": { const n = r.u32(), d = readDesc(r, z); return { t: t, n: n, v: d }; }
        case "obj ": { const n = r.u32(), l = []; for (let i = 0; i < n; i++) { const k = r.text(4), q = { k: k }; if (k === "prop" || k === "Clss" || k === "Enmr" || k === "rele") { q.name = r.uni(); q.cls = id(r); if (k === "prop") { q.v = id(r); } else if (k === "Enmr") { q.e = id(r); q.v = id(r); } else if (k === "rele") { q.v = r.u32(); } } else if (k === "Idnt" || k === "indx") { q.v = r.u32(); } else if (k === "name") { q.name = r.uni(); q.cls = id(r); q.v = r.uni(); } else { throw new Error("unknown reference " + k); } l.push(q); } return { t: t, v: l }; }
    }
    throw new Error("unknown value " + t);
}
export function writeDesc(w, d) { w.uni(d.name || ""); putId(w, d.cls); w.u32(d.items.size); d.items.forEach(function (v, k) { putId(w, k); w.text(v.t); putValue(w, v); }); }
function putValue(w, v) {
    switch (v.t) {
        case "Objc": case "GlbO": writeDesc(w, v.v); break;
        case "VlLs": w.u32(v.v.length); v.v.forEach(function (q) { w.text(q.t); putValue(w, q); }); break;
        case "doub": w.f64(v.v); break;
        case "UntF": w.text(v.u).f64(v.v); break;
        case "UnFl": w.text(v.u).u32(v.v.length); v.v.forEach(function (q) { w.f64(q); }); break;
        case "TEXT": w.uni(v.v); break;
        case "enum": putId(w, v.e); putId(w, v.v); break;
        case "long": w.i32(v.v); break;
        case "comp": w.u32(v.v[0]).u32(v.v[1]); break;
        case "bool": w.u8(v.v ? 1 : 0); break;
        case "type": case "GlbC": w.uni(v.n); putId(w, v.v); break;
        case "alis": case "tdta": case "Pth ": w.u32(v.v.length).bytes(v.v); break;
        case "ObAr": w.u32(v.n); writeDesc(w, v.v); break;
        case "obj ": w.u32(v.v.length); v.v.forEach(function (q) { w.text(q.k); if (q.k === "Idnt" || q.k === "indx") { w.u32(q.v); return; } w.uni(q.name); putId(w, q.cls); if (q.k === "prop") { putId(w, q.v); } else if (q.k === "Enmr") { putId(w, q.e); putId(w, q.v); } else if (q.k === "rele") { w.u32(q.v); } else if (q.k === "name") { w.uni(q.v); } }); break;
    }
}

/* ---------- making and asking ---------- */

export function get(d, k, def) { const v = d && d.items && d.items.get(k); return v === undefined ? def : v.v; }
export function has(d, k) { return !!(d && d.items && d.items.has(k)); }
export const dbl = function (v) { return { t: "doub", v: v }; }, px = function (v) { return { t: "UntF", u: "#Pxl", v: v }; }, pc = function (v) { return { t: "UntF", u: "#Prc", v: v }; }, ang = function (v) { return { t: "UntF", u: "#Ang", v: v }; }, num = function (v) { return { t: "long", v: Math.round(v) }; }, bool = function (v) { return { t: "bool", v: !!v }; }, str = function (v) { return { t: "TEXT", v: v }; }, en = function (e, v) { return { t: "enum", e: e, v: v }; }, list = function (v) { return { t: "VlLs", v: v }; }, raw = function (v) { return { t: "tdta", v: v }; };
export function desc(cls, o, name) { return { cls: cls, name: name || "", items: new Map(Object.entries(o)) }; }
export function obj(cls, o, name) { return { t: "Objc", v: desc(cls, o, name) }; }
