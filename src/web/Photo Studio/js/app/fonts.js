/*
    Photo Studio - fonts. A layer names a font by its PostScript name, as
    files do; the browser wants a family, a weight and a style. The lists
    come from what the computer has, from the ArozOS font library and, when
    the user allows it, from the browser's list of all installed fonts.
*/

import { emit } from "./state.js";

// family -> [regular, bold, italic, bold italic] PostScript names
const KNOWN = {
    "Arial": ["ArialMT", "Arial-BoldMT", "Arial-ItalicMT", "Arial-BoldItalicMT"], "Arial Black": ["Arial-Black"], "Arial Narrow": ["ArialNarrow", "ArialNarrow-Bold", "ArialNarrow-Italic", "ArialNarrow-BoldItalic"], "Bahnschrift": ["Bahnschrift"], "Calibri": ["Calibri", "Calibri-Bold", "Calibri-Italic", "Calibri-BoldItalic"], "Cambria": ["Cambria", "Cambria-Bold", "Cambria-Italic", "Cambria-BoldItalic"], "Candara": ["Candara", "Candara-Bold", "Candara-Italic", "Candara-BoldItalic"], "Comic Sans MS": ["ComicSansMS", "ComicSansMS-Bold", "ComicSansMS-Italic", "ComicSansMS-BoldItalic"], "Consolas": ["Consolas", "Consolas-Bold", "Consolas-Italic", "Consolas-BoldItalic"], "Constantia": ["Constantia", "Constantia-Bold", "Constantia-Italic", "Constantia-BoldItalic"], "Corbel": ["Corbel", "Corbel-Bold", "Corbel-Italic", "Corbel-BoldItalic"], "Courier New": ["CourierNewPSMT", "CourierNewPS-BoldMT", "CourierNewPS-ItalicMT", "CourierNewPS-BoldItalicMT"], "Franklin Gothic Medium": ["FranklinGothic-Medium", null, "FranklinGothic-MediumItalic"], "Gabriola": ["Gabriola"], "Garamond": ["Garamond", "Garamond-Bold", "Garamond-Italic"], "Georgia": ["Georgia", "Georgia-Bold", "Georgia-Italic", "Georgia-BoldItalic"], "Impact": ["Impact"], "Ink Free": ["InkFree"], "Lucida Console": ["LucidaConsole"], "Lucida Sans Unicode": ["LucidaSansUnicode"], "Palatino Linotype": ["PalatinoLinotype-Roman", "PalatinoLinotype-Bold", "PalatinoLinotype-Italic", "PalatinoLinotype-BoldItalic"], "Segoe Print": ["SegoePrint", "SegoePrint-Bold"], "Segoe Script": ["SegoeScript", "SegoeScript-Bold"], "Segoe UI": ["SegoeUI", "SegoeUI-Bold", "SegoeUI-Italic", "SegoeUI-BoldItalic"], "Sylfaen": ["Sylfaen"], "Tahoma": ["Tahoma", "Tahoma-Bold"], "Times New Roman": ["TimesNewRomanPSMT", "TimesNewRomanPS-BoldMT", "TimesNewRomanPS-ItalicMT", "TimesNewRomanPS-BoldItalicMT"], "Trebuchet MS": ["TrebuchetMS", "TrebuchetMS-Bold", "TrebuchetMS-Italic", "Trebuchet-BoldItalic"], "Verdana": ["Verdana", "Verdana-Bold", "Verdana-Italic", "Verdana-BoldItalic"],
    "Helvetica": ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"], "Helvetica Neue": ["HelveticaNeue", "HelveticaNeue-Bold", "HelveticaNeue-Italic", "HelveticaNeue-BoldItalic"], "Avenir": ["Avenir-Book", "Avenir-Black", "Avenir-BookOblique"], "Avenir Next": ["AvenirNext-Regular", "AvenirNext-Bold", "AvenirNext-Italic", "AvenirNext-BoldItalic"], "Futura": ["Futura-Medium", "Futura-Bold", "Futura-MediumItalic"], "Gill Sans": ["GillSans", "GillSans-Bold", "GillSans-Italic", "GillSans-BoldItalic"], "Optima": ["Optima-Regular", "Optima-Bold", "Optima-Italic", "Optima-BoldItalic"], "Didot": ["Didot", "Didot-Bold", "Didot-Italic"], "Baskerville": ["Baskerville", "Baskerville-Bold", "Baskerville-Italic", "Baskerville-BoldItalic"], "Menlo": ["Menlo-Regular", "Menlo-Bold", "Menlo-Italic", "Menlo-BoldItalic"], "American Typewriter": ["AmericanTypewriter", "AmericanTypewriter-Bold"], "Marker Felt": ["MarkerFelt-Thin"], "Papyrus": ["Papyrus"], "Brush Script MT": ["BrushScriptMT"],
    "Roboto": ["Roboto-Regular", "Roboto-Bold", "Roboto-Italic", "Roboto-BoldItalic"], "Open Sans": ["OpenSans-Regular", "OpenSans-Bold", "OpenSans-Italic", "OpenSans-BoldItalic"], "Lato": ["Lato-Regular", "Lato-Bold", "Lato-Italic", "Lato-BoldItalic"], "Montserrat": ["Montserrat-Regular", "Montserrat-Bold", "Montserrat-Italic", "Montserrat-BoldItalic"], "Noto Sans": ["NotoSans-Regular", "NotoSans-Bold", "NotoSans-Italic", "NotoSans-BoldItalic"], "Noto Serif": ["NotoSerif-Regular", "NotoSerif-Bold", "NotoSerif-Italic", "NotoSerif-BoldItalic"], "DejaVu Sans": ["DejaVuSans", "DejaVuSans-Bold", "DejaVuSans-Oblique", "DejaVuSans-BoldOblique"], "Liberation Sans": ["LiberationSans", "LiberationSans-Bold", "LiberationSans-Italic", "LiberationSans-BoldItalic"], "Ubuntu": ["Ubuntu", "Ubuntu-Bold", "Ubuntu-Italic", "Ubuntu-BoldItalic"],
    "Microsoft JhengHei": ["MicrosoftJhengHeiRegular", "MicrosoftJhengHeiBold"], "PMingLiU": ["PMingLiU"], "MingLiU": ["MingLiU"], "DFKai-SB": ["DFKaiShu-SB-Estd-BF"], "Microsoft YaHei": ["MicrosoftYaHei", "MicrosoftYaHei-Bold"], "SimSun": ["SimSun"], "SimHei": ["SimHei"], "KaiTi": ["KaiTi"], "FangSong": ["FangSong"], "Meiryo": ["Meiryo", "Meiryo-Bold", "Meiryo-Italic", "Meiryo-BoldItalic"], "Yu Gothic": ["YuGothic-Regular", "YuGothic-Bold"], "Yu Mincho": ["YuMincho-Regular", "YuMincho-Demibold"], "MS Gothic": ["MS-Gothic"], "MS Mincho": ["MS-Mincho"], "Malgun Gothic": ["MalgunGothic", "MalgunGothicBold"], "Batang": ["Batang"], "Gulim": ["Gulim"],
    "PingFang TC": ["PingFangTC-Regular", "PingFangTC-Semibold"], "PingFang HK": ["PingFangHK-Regular", "PingFangHK-Semibold"], "PingFang SC": ["PingFangSC-Regular", "PingFangSC-Semibold"], "Hiragino Sans": ["HiraginoSans-W3", "HiraginoSans-W6"], "Hiragino Mincho ProN": ["HiraMinProN-W3", "HiraMinProN-W6"], "Apple SD Gothic Neo": ["AppleSDGothicNeo-Regular", "AppleSDGothicNeo-Bold"], "Noto Sans TC": ["NotoSansTC-Regular", "NotoSansTC-Bold"], "Noto Sans SC": ["NotoSansSC-Regular", "NotoSansSC-Bold"], "Noto Sans JP": ["NotoSansJP-Regular", "NotoSansJP-Bold"], "Noto Sans KR": ["NotoSansKR-Regular", "NotoSansKR-Bold"], "Noto Serif TC": ["NotoSerifTC-Regular", "NotoSerifTC-Bold"], "Source Han Sans TC": ["SourceHanSansTC-Regular", "SourceHanSansTC-Bold"]
};
const STYLES = ["Regular", "Bold", "Italic", "Bold Italic"], CSS = [[400, false], [700, false], [400, true], [700, true]];
const TAIL = ", \"Noto Sans\", \"Noto Sans TC\", \"Microsoft JhengHei\", \"PingFang TC\", \"Noto Sans JP\", \"Noto Sans KR\", sans-serif";

const cv = document.createElement("canvas").getContext("2d"), known = new Map();
// a family the computer lacks is drawn as wide as the fallback
export function hasFont(name) {
    if (known.has(name)) { return known.get(name); }
    const s = "mmmmwwwillii@\u6c38\u3042", w = function (f) { cv.font = "72px " + f; return cv.measureText(s).width; }, yes = ["monospace", "serif", "sans-serif"].some(function (f) { return w("\"" + name + "\"," + f) !== w(f); });
    known.set(name, yes);
    return yes;
}

/* ---------- the list ---------- */

// family -> [{ ps, style, weight, italic }]
const FAM = new Map(), BYPS = new Map();
let library = [];
function add(family, faces) { const old = FAM.get(family) || []; faces.forEach(function (f) { if (!old.some(function (o) { return o.ps === f.ps; })) { old.push(f); BYPS.set(f.ps, Object.assign({ family: family }, f)); } }); old.sort(function (a, b) { return a.weight - b.weight || (a.italic ? 1 : 0) - (b.italic ? 1 : 0); }); FAM.set(family, old); }
let started = false;
function start() {
    if (started) { return; }
    started = true;
    Object.keys(KNOWN).forEach(function (n) { KNOWN[n].forEach(function (ps, i) { if (ps) { BYPS.set(ps, { family: n, ps: ps, style: STYLES[i], weight: CSS[i][0], italic: CSS[i][1] }); } }); if (hasFont(n)) { const l = []; KNOWN[n].forEach(function (ps, i) { if (ps) { l.push({ ps: ps, style: STYLES[i], weight: CSS[i][0], italic: CSS[i][1] }); } }); add(n, l); } });
}
export function families() { start(); return Array.from(FAM.keys()).sort(function (a, b) { return a.localeCompare(b); }); }
export function stylesOf(family) { start(); return FAM.get(family) || []; }
export function fontOfFamily(family, like) { const l = stylesOf(family); if (!l.length) { return family.replace(/ /g, ""); } const w = like ? like.weight : 400, it = like ? like.italic : false; return l.slice().sort(function (a, b) { return Math.abs(a.weight - w) + (a.italic === it ? 0 : 1000) - Math.abs(b.weight - w) - (b.italic === it ? 0 : 1000); })[0].ps; }

const WEIGHTS = [[/thin|hairline/i, 100], [/extra ?light|ultra ?light/i, 200], [/light/i, 300], [/semi ?bold|demi/i, 600], [/extra ?bold|ultra ?bold/i, 800], [/black|heavy/i, 900], [/bold/i, 700], [/medium/i, 500]];
// "MyriadPro-BoldIt" -> { family: "Myriad Pro", weight: 700, italic: true, has }
export function fontInfo(ps) {
    start();
    const k = BYPS.get(ps);
    if (k) { return Object.assign({ has: hasFont(k.family) || library.includes(k.family) }, k); }
    const m = /^(.*?)-([^-]+)$/.exec(ps), base = (m ? m[1] : ps).replace(/(PSMT|PS|MT)$/, "") || ps, style = m ? m[2].replace(/MT$/, "") : "", w = WEIGHTS.find(function (q) { return q[0].test(style); });
    const words = base.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2"), tries = [words, base, ps.replace(/-/g, " "), words.replace(/ (Pro|Std|LT)$/, "")];
    const fam = tries.find(function (n) { return FAM.has(n) || hasFont(n); }), r = { ps: ps, family: fam || words, style: style ? style.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\bIt\b/, "Italic") : "Regular", weight: w ? w[1] : 400, italic: /ital|obli|it$/i.test(style), has: !!fam };
    BYPS.set(ps, r);
    return r;
}
export function cssFont(ps, size, bold, italic) { const f = fontInfo(ps); return (f.italic || italic ? "italic " : "") + (bold ? Math.max(700, f.weight) : f.weight) + " " + size + "px \"" + f.family.replace(/["\\]/g, "") + "\"" + TAIL; }

/* ---------- more fonts ---------- */

export async function loadLibrary() {
    start();
    let data = null;
    try { const r = await fetch("../system/fonts/faces", { credentials: "same-origin" }); data = r.ok ? await r.json() : null; } catch (e) { return; }
    if (!data || !Array.isArray(data.families)) { return; }
    const base = "../" + String(data.base || "/SystemAO/locale/fonts/").replace(/^\/+/, ""), RANGE = /^[Uu]\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?(\s*,\s*[Uu]\+[0-9A-Fa-f?]+(-[0-9A-Fa-f]+)?)*$/, NAMES = { 100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black" };
    data.families.forEach(function (fam) {
        const name = String(fam && fam.name || "").replace(/["'\\<>;{}]/g, "").trim(), faces = (fam && fam.faces || []).filter(function (f) { return f && /^[0-9a-f]{4,64}$/.test(f.key); });
        if (!name || !faces.length) { return; }
        library.push(name);
        const out = [];
        faces.forEach(function (f) {
            const lo = Math.max(1, Math.min(1000, parseInt(f.weightMin, 10) || 400)), hi = Math.max(lo, Math.min(1000, parseInt(f.weightMax, 10) || lo)), italic = !!f.italic;
            (f.slices || []).filter(function (s) { return s && /^[a-z0-9_-]{1,140}$/.test(s.name) && (!s.range || RANGE.test(s.range)); }).forEach(function (s) {
                const o = { weight: hi > lo ? lo + " " + hi : String(lo), style: italic ? "italic" : "normal" };
                if (s.range) { o.unicodeRange = s.range; }
                try { document.fonts.add(new FontFace(name, "url(\"" + base + "slice/" + f.key + "/" + s.name + ".woff2\") format(\"woff2\")", o)); } catch (e) { /* one slice less */ }
            });
            (hi > lo ? [100, 200, 300, 400, 500, 600, 700, 800, 900].filter(function (w) { return w >= lo && w <= hi; }) : [lo]).forEach(function (w) { const st = NAMES[Math.round(w / 100) * 100] || "Regular"; out.push({ ps: name.replace(/ /g, "") + "-" + (st === "Regular" && italic ? "" : st) + (italic ? "Italic" : ""), style: st === "Regular" && italic ? "Italic" : st + (italic ? " Italic" : ""), weight: w, italic: italic }); });
        });
        known.set(name, true);
        add(name, out);
    });
    if (library.length) { emit("presets", { kind: "fonts" }); }
}
export function canAskAll() { return typeof window.queryLocalFonts === "function"; }
export async function askAll() {
    const l = await window.queryLocalFonts(), by = new Map();
    l.forEach(function (f) { if (!by.has(f.family)) { by.set(f.family, []); } const w = WEIGHTS.find(function (q) { return q[0].test(f.style); }); by.get(f.family).push({ ps: f.postscriptName, style: f.style, weight: w ? w[1] : 400, italic: /ital|obli/i.test(f.style) }); });
    by.forEach(function (faces, fam) { known.set(fam, true); FAM.delete(fam); add(fam, faces); });
    emit("presets", { kind: "fonts" });
    return by.size;
}
// text drawn before its web font has arrived would come out in another font
export async function ready(list, sample) { if (!document.fonts || !document.fonts.load) { return; } await Promise.all(Array.from(new Set(list)).map(function (ps) { return document.fonts.load(cssFont(ps, 20), sample || "Aa").catch(function () { return null; }); })); }
