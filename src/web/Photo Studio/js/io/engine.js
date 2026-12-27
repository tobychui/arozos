/*
    Photo Studio - the text inside type layers: a small language of
    << /Name value >>, [ lists ], numbers, true, false and (strings in UTF-16)

    decode() gives plain objects, encode() writes them; toText() and
    fromText() change between them and the text of a layer:

        { s, runs: [{ n, font, size, color, ... }], paras: [{ n, align, ... }],
          box: null | [x, y, w, h], m: [a, b, c, d, tx, ty], aa, vert, warp }
    where n is how many characters a run has.
*/

export function decode(b) {
    let p = 0;
    const n = b.length, ws = function () { while (p < n && (b[p] <= 32)) { p++; } };
    const word = function () { let s = ""; while (p < n && b[p] > 32 && "[]<>/(".indexOf(String.fromCharCode(b[p])) < 0) { s += String.fromCharCode(b[p++]); } return s; };
    const val = function (z) {
        ws();
        if (z > 80 || p >= n) { throw new Error("bad text data"); }
        const c = String.fromCharCode(b[p]);
        if (c === "<" && b[p + 1] === 60) {
            p += 2;
            const o = {};
            for (;;) { ws(); if (p >= n) { return o; } if (b[p] === 62) { p += 2; return o; } if (b[p] !== 47) { throw new Error("bad text data"); } p++; const k = word(); o[k] = val(z + 1); }
        }
        if (c === "[") { p++; const l = []; for (;;) { ws(); if (p >= n) { return l; } if (b[p] === 93) { p++; return l; } l.push(val(z + 1)); } }
        if (c === "(") {
            p++;
            const q = [];
            while (p < n && b[p] !== 41) { if (b[p] === 92) { p++; } q.push(b[p++]); }
            p++;
            let s = "";
            const two = q[0] === 254 && q[1] === 255;
            for (let i = two ? 2 : 0; i < q.length; i += two ? 2 : 1) { s += String.fromCharCode(two ? q[i] * 256 + (q[i + 1] || 0) : q[i]); }
            return s;
        }
        if (c === "/") { p++; return { ref: word() }; }
        const w = word();
        if (w === "true" || w === "false") { return w === "true"; }
        if (w === "null" || !w) { if (!w) { p++; } return null; }
        const v = parseFloat(w);
        return isNaN(v) ? w : v;
    };
    return val(0);
}
// numbers that must keep a decimal point
const REAL = /Size|Color|Values|Bounds|Point|Matrix|Tracking$|Scale|Shift|Leading$|Indent|Space|Autoleading|Strength|Offset|Angle|Zone|Axis|XY|Width/;
const INTS = /^(FauxBold|Font|Kerning|Tracking|FontCaps|FontBaseline|Justification|Hanging|BurasagariType|AutoKerning|Language|StyleRunAlignment|Type|FillFlag|WritingDirection|Procession|ShapeType|FontType|Synthetic|NoBreak|HyphenateCapitalized|PreHyphen|PostHyphen|ConsecutiveHyphens|HyphenatedWordSize|AntiAlias|TheNormal.*|IsJoinable|RunLengthArray|EveryLineComposer|LeadingType|KinsokuOrder|Kinsoku.*|MojiKumi.*|DiacriticPos|OutlineWidth|GridLeading.*|Script|CharacterDirection|HindiNumbers|Kashida|DefaultRunLength)$/;
export function encode(o) {
    const out = [];
    const put = function (s) { for (let i = 0; i < s.length; i++) { out.push(s.charCodeAt(i)); } };
    const tabs = function (z) { for (let i = 0; i < z; i++) { out.push(9); } };
    const text = function (s) { out.push(40, 254, 255); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); [c >> 8, c & 255].forEach(function (q) { if (q === 40 || q === 41 || q === 92) { out.push(92); } out.push(q); }); } out.push(41); };
    const no = function (v, k) { if (!isFinite(v)) { v = 0; } if (Number.isInteger(v)) { return INTS.test(k) || !REAL.test(k) ? String(v) : v + ".0"; } return v.toFixed(5).replace(/0+$/, "").replace(/^(-?)0\./, "$1."); };
    const val = function (v, z, k) {
        if (v === null || v === undefined) { put("null"); } else if (typeof v === "number") { put(no(v, k)); } else if (typeof v === "boolean") { put(v ? "true" : "false"); } else if (typeof v === "string") { text(v); } else if (Array.isArray(v)) {
            if (v.every(function (q) { return typeof q !== "object"; })) { put("["); v.forEach(function (q) { put(" "); val(q, z, k); }); put(" ]"); } else { put("[\n"); v.forEach(function (q) { val(q, z, k); put("\n"); }); tabs(z); put("]"); }
        } else if (v.ref) { put("/" + v.ref); } else { put("\n"); tabs(z); put("<<\n"); Object.keys(v).forEach(function (q) { tabs(z + 1); put("/" + q + " "); val(v[q], z + 1, q); put("\n"); }); tabs(z); put(">>"); }
    };
    put("\n");
    val(o, 0, "");
    put("\n");
    return Uint8Array.from(out);
}

/* ---------- to and from the text of a layer ---------- */

const ALIGN = ["left", "right", "center", "jleft", "jright", "jcenter", "jall"];
function col(c) { const v = c && c.Values; return v && v.length >= 4 ? [v[1] * 255, v[2] * 255, v[3] * 255] : v && v.length === 2 ? [v[1] * 255, v[1] * 255, v[1] * 255] : [0, 0, 0]; }
export function toText(e) {
    const D = e.EngineDict || {}, R = e.ResourceDict || e.DocumentResources || {}, fonts = (R.FontSet || []).map(function (f) { return f.Name || ""; }), s = String(D.Editor && D.Editor.Text || "").replace(/\r/g, "\n").replace(/\x03/g, "\v"), base = R.StyleSheetSet && R.StyleSheetSet[R.TheNormalStyleSheet || 0] && R.StyleSheetSet[R.TheNormalStyleSheet || 0].StyleSheetData || {};
    const runs = [], paras = [], S = D.StyleRun || {}, P = D.ParagraphRun || {};
    (S.RunArray || []).forEach(function (r, i) {
        const q = Object.assign({}, base, r.StyleSheet && r.StyleSheet.StyleSheetData);
        runs.push({ n: S.RunLengthArray[i] || 0, font: fonts[q.Font || 0] || "Arial", size: q.FontSize || 12, color: col(q.FillColor), bold: !!q.FauxBold, italic: !!q.FauxItalic, under: !!q.Underline, strike: !!q.Strikethrough, track: q.Tracking || 0, lead: q.AutoLeading === false ? q.Leading || 0 : 0, hs: (q.HorizontalScale === undefined ? 1 : q.HorizontalScale) * 100, vs: (q.VerticalScale === undefined ? 1 : q.VerticalScale) * 100, base: q.BaselineShift || 0, caps: q.FontCaps === 2 ? "all" : q.FontCaps === 1 ? "small" : "", pos: q.FontBaseline === 1 ? "sup" : q.FontBaseline === 2 ? "sub" : "" });
    });
    (P.RunArray || []).forEach(function (r, i) { const q = r.ParagraphSheet && r.ParagraphSheet.Properties || {}; paras.push({ n: P.RunLengthArray[i] || 0, align: ALIGN[q.Justification || 0] || "left", first: q.FirstLineIndent || 0, start: q.StartIndent || 0, end: q.EndIndent || 0, before: q.SpaceBefore || 0, after: q.SpaceAfter || 0, auto: q.AutoLeading || 1.2, hyph: !!q.AutoHyphenate }); });
    const sh = D.Rendered && D.Rendered.Shapes, kid = sh && sh.Children && sh.Children[0], ph = kid && kid.Cookie && kid.Cookie.Photoshop, bb = ph && ph.BoxBounds;
    return { s: s, runs: runs, paras: paras, box: bb && ph.ShapeType === 1 ? [bb[0], bb[1], bb[2] - bb[0], bb[3] - bb[1]] : null, vert: !!(sh && sh.WritingDirection === 2), at: ph && ph.PointBase };
}
export function fromText(t) {
    const fonts = [], font = function (f) { let i = fonts.indexOf(f); if (i < 0) { i = fonts.push(f) - 1; } return i; }, s = t.s.replace(/\n/g, "\r").replace(/\v/g, "\x03") + (/\n$/.test(t.s) ? "" : "\r"), extra = s.length - t.s.length;
    const C = function (c) { return { Type: 1, Values: [1, c[0] / 255, c[1] / 255, c[2] / 255] }; };
    const sheet = function (r) { return { Font: font(r.font), FontSize: r.size, FauxBold: !!r.bold, FauxItalic: !!r.italic, AutoLeading: !r.lead, Leading: r.lead || r.size * 1.2, HorizontalScale: (r.hs || 100) / 100, VerticalScale: (r.vs || 100) / 100, Tracking: Math.round(r.track || 0), AutoKerning: true, Kerning: 0, BaselineShift: r.base || 0, FontCaps: r.caps === "all" ? 2 : r.caps === "small" ? 1 : 0, FontBaseline: r.pos === "sup" ? 1 : r.pos === "sub" ? 2 : 0, Underline: !!r.under, Strikethrough: !!r.strike, Ligatures: true, DLigatures: false, BaselineDirection: 2, Tsume: 0, StyleRunAlignment: 2, Language: 0, NoBreak: false, FillColor: C(r.color), StrokeColor: C([0, 0, 0]), FillFlag: true, StrokeFlag: false, FillFirst: true, YUnderline: 1, OutlineWidth: 1, CharacterDirection: 0, HindiNumbers: false, Kashida: 1, DiacriticPos: 2 }; };
    const para = function (p) { return { Justification: Math.max(0, ALIGN.indexOf(p.align)), FirstLineIndent: p.first || 0, StartIndent: p.start || 0, EndIndent: p.end || 0, SpaceBefore: p.before || 0, SpaceAfter: p.after || 0, AutoHyphenate: !!p.hyph, HyphenatedWordSize: 6, PreHyphen: 2, PostHyphen: 2, ConsecutiveHyphens: 8, Zone: 36, WordSpacing: [0.8, 1, 1.33], LetterSpacing: [0, 0, 0], GlyphSpacing: [1, 1, 1], AutoLeading: p.auto || 1.2, LeadingType: 0, Hanging: false, Burasagari: false, KinsokuOrder: 0, EveryLineComposer: false }; };
    const fit = function (list) { const l = list.map(function (r) { return r.n; }); l[l.length - 1] += extra; return l; };
    const runs = t.runs.map(function (r) { return { StyleSheet: { StyleSheetData: sheet(r) } }; }), paras = t.paras.map(function (p) { return { ParagraphSheet: { DefaultStyleSheet: 0, Properties: para(p) }, Adjustments: { Axis: [1, 0, 1], XY: [0, 0] } }; });
    const box = t.box, plain = sheet({ font: t.runs[0].font, size: 12, color: [0, 0, 0] });
    font("AdobeInvisFont");
    const set = fonts.map(function (f) { return { Name: f, Script: 0, FontType: 0, Synthetic: 0 }; });
    const RD = function () { return { KinsokuSet: [], MojiKumiSet: [], TheNormalStyleSheet: 0, TheNormalParagraphSheet: 0, ParagraphSheetSet: [{ Name: "Normal RGB", DefaultStyleSheet: 0, Properties: para({ align: "left" }) }], StyleSheetSet: [{ Name: "Normal RGB", StyleSheetData: plain }], FontSet: set, SuperscriptSize: 0.583, SuperscriptPosition: 0.333, SubscriptSize: 0.583, SubscriptPosition: 0.333, SmallCapSize: 0.7 }; };
    const base = { ShapeType: box ? 1 : 0, TransformPoint0: [1, 0], TransformPoint1: [0, 1], TransformPoint2: [0, 0] };
    return {
        EngineDict: {
            Editor: { Text: s },
            ParagraphRun: { DefaultRunData: { ParagraphSheet: { DefaultStyleSheet: 0, Properties: {} }, Adjustments: { Axis: [1, 0, 1], XY: [0, 0] } }, RunArray: paras, RunLengthArray: fit(t.paras), IsJoinable: 1 },
            StyleRun: { DefaultRunData: { StyleSheet: { StyleSheetData: {} } }, RunArray: runs, RunLengthArray: fit(t.runs), IsJoinable: 2 },
            GridInfo: { GridIsOn: false, ShowGrid: false, GridSize: 18, GridLeading: 22, GridColor: { Type: 1, Values: [0, 0, 0, 1] }, GridLeadingFillColor: { Type: 1, Values: [0, 0, 0, 1] }, AlignLineHeightToGridFlags: false },
            AntiAlias: t.aa === "none" ? 0 : t.aa === "crisp" ? 2 : t.aa === "strong" ? 3 : t.aa === "smooth" ? 1 : 4, UseFractionalGlyphWidths: true,
            Rendered: { Version: 1, Shapes: { WritingDirection: t.vert ? 2 : 0, Children: [{ ShapeType: box ? 1 : 0, Procession: 0, Lines: { WritingDirection: t.vert ? 2 : 0, Children: [] }, Cookie: { Photoshop: Object.assign({ ShapeType: box ? 1 : 0 }, box ? { BoxBounds: [box[0], box[1], box[0] + box[2], box[1] + box[3]] } : { PointBase: [0, 0] }, { Base: base }) } }] } }
        },
        ResourceDict: RD(), DocumentResources: RD()
    };
}
