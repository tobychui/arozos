/*
    Vector Studio - font names found in files

    PDF, AI and EPS files name fonts like "ABCDEF+MyriadPro-SemiboldIt".
    fontFromName() gives the family people know, its weight and slant, and
    the names to look for on this device, best first.
*/

const WEIGHTS = [
    [/thin|hairline/i, 100], [/extra-?light|ultra-?light/i, 200], [/semi-?light|demi-?light/i, 350], [/light/i, 300], [/semi-?bold|demi-?bold|demi/i, 600],
    [/extra-?bold|ultra-?bold/i, 800], [/black|heavy/i, 900], [/medium/i, 500], [/bold|(^|[^a-z])bd/i, 700], [/book|regular|roman|normal/i, 400]
];

// names that differ from the one in the file by more than spaces
const KNOWN = {
    arialmt: "Arial", arial: "Arial", helvetica: "Helvetica", timesnewromanps: "Times New Roman", timesnewromanpsmt: "Times New Roman", timesnewroman: "Times New Roman",
    times: "Times New Roman", couriernewps: "Courier New", couriernewpsmt: "Courier New", couriernew: "Courier New", courier: "Courier New",
    microsoftjhenghei: "Microsoft JhengHei", microsoftyahei: "Microsoft YaHei", pmingliu: "PMingLiU", mingliu: "MingLiU", simsun: "SimSun", simhei: "SimHei",
    msgothic: "MS Gothic", msmincho: "MS Mincho", msungstd: "PMingLiU", mhei: "Microsoft JhengHei", comicsansms: "Comic Sans MS", trebuchetms: "Trebuchet MS"
};

export function fontFromName(ps) {
    let n = String(ps || "").replace(/^[A-Z]{6}\+/, "").replace(/#([0-9a-f]{2})/gi, function (a, c) { return String.fromCharCode(parseInt(c, 16)); }).replace(/[^\p{L}\p{N} ,_+.-]/gu, "").slice(0, 100);
    if (!n) { n = "Arial"; }
    const cut = n.search(/[-,]/);
    let base = cut > 0 ? n.slice(0, cut) : n;
    const tail = cut > 0 ? n.slice(cut + 1) : (/(Bold|Italic|Oblique|Light|Medium|Black|Semibold)+$/.exec(n) || [""])[0];
    if (cut < 0 && tail && tail.length < n.length) { base = n.slice(0, n.length - tail.length); }
    let weight = 400;
    for (const w of WEIGHTS) { if (w[0].test(tail)) { weight = w[1]; break; } }
    const italic = /ital|obli|slanted|(^|[a-z])It($|[A-Z])/.test(tail) || /(^|[^a-z])it$/i.test(tail) || /Italic|Oblique/i.test(tail);
    const key = base.replace(/[\s_]+/g, "").toLowerCase().replace(/(ps)?mt$/, function (m) { return KNOWN[base.toLowerCase()] ? m : ""; });
    const spaced = base.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/ (PS|MT|PSMT|Std|Pro|OT|LT)$/, function (m, s) { return /Std|Pro/.test(s) ? " " + s : ""; }).trim();
    const known = KNOWN[key] || KNOWN[base.replace(/[\s_]+/g, "").toLowerCase()];
    const names = Array.from(new Set([known, spaced, base, spaced.replace(/ (Std|Pro)$/, "")].filter(Boolean)));
    return { family: names[0], names: names, weight: weight, italic: italic };
}
