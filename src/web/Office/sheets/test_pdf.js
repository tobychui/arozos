/*
    ArozOS Office Suite - Sheets PDF export tests (sheets_pdf.js)
    Run with: node test_pdf.js   (exits 1 on failure)

    Every case writes a real PDF with the shipped fonts and reads it back
    with pdf.js, so what is checked is what a reader finds in the file: which
    text, in which font, where on which page. There is no canvas here, so
    text no shipped font has is left out instead of drawn as a picture; the
    display list tells what would be one.
*/
"use strict";
var fs = require("fs");
var path = require("path");

var COMMON = path.join(__dirname, "../common");
global.window = global;
global.PDFLib = require(path.join(COMMON, "lib/pdf-lib.min.js"));
global.fontkit = require(path.join(COMMON, "lib/fontkit.umd.min.js"));
var fetched = [];
global.fetch = function (url) {
    fetched.push(path.basename(url));
    return Promise.resolve({
        ok: true,
        arrayBuffer: function () {
            var b = fs.readFileSync(path.join(__dirname, url));
            return Promise.resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
        }
    });
};
function load(file, name) {
    /* eslint-disable no-eval */
    (0, eval)(fs.readFileSync(file, "utf8") + "\nglobalThis." + name + " = " + name + ";");
}
// the parts of a page fonts.js and pdfcore.js ask for
global.document = {
    baseURI: "", addEventListener: function () { },
    createElement: function () { throw new Error("no canvas"); }
};
load(path.join(COMMON, "fonts.js"), "OfficeFonts");
load(path.join(COMMON, "pdfcore.js"), "OfficePdfCore");
load(path.join(COMMON, "pdfdraw.js"), "OfficePdfDraw");
load(path.join(COMMON, "charts.js"), "OfficeCharts");
load(path.join(__dirname, "sheets_pdf.js"), "SheetsPdf");
var pdfjs = require(path.join(COMMON, "lib/pdfjs/pdf.js"));
pdfjs.GlobalWorkerOptions.workerSrc = path.join(COMMON, "lib/pdfjs/pdf.worker.js");

var failures = 0, passes = 0;
function ok(name, cond, detail) {
    if (cond) { passes++; return; }
    failures++;
    console.log("FAIL " + name + (detail === undefined ? "" : "\n  " + detail));
}
function eq(name, got, want) {
    ok(name, JSON.stringify(got) === JSON.stringify(want),
        "got:  " + JSON.stringify(got) + "\n  want: " + JSON.stringify(want));
}

/* ---- making and reading ---- */
function cell(t, o) { return Object.assign({ t: t }, o); }
function sheet(name, colW, rows, rowH) {
    return {
        name: name, colW: colW, rowH: rowH || rows.map(function () { return 24; }),
        rows: rows.map(function (r) { return r.map(function (c) { return typeof c === "string" ? cell(c) : c; }); })
    };
}

// -> { pages: [[{ text, x, end, y, font }]], outline, job, fonts, bytes }
function make(sheets) {
    var job = null;
    var run = OfficePdfDraw.run;
    OfficePdfDraw.run = function (j, o) { job = j; return run(j, o); };
    fetched = [];
    return SheetsPdf.build({ model: { sheets: sheets }, title: "test" }).then(function (bytes) {
        OfficePdfDraw.run = run;
        var out = { pages: [], job: job, bytes: bytes.length, fonts: fetched.filter(function (f, i) { return fetched.indexOf(f) === i; }) };
        return pdfjs.getDocument({ data: bytes, verbosity: 0, disableFontFace: true }).promise.then(function (doc) {
            var chain = doc.getOutline().then(function (o) {
                out.outline = (o || []).map(function (e) { return e.title; });
            });
            for (var n = 1; n <= doc.numPages; n++) {
                chain = chain.then(function (num) {
                    return doc.getPage(num).then(function (page) {
                        return page.getOperatorList().then(function () { return page.getTextContent(); }).then(function (tc) {
                            return Promise.all(tc.items.filter(function (i) { return i.str.trim(); }).map(function (i) {
                                // a standard font has no file and goes by its own name
                                return new Promise(function (res) {
                                    if (/^g_/.test(i.fontName)) page.commonObjs.get(i.fontName, res);
                                    else res({ name: i.fontName });
                                }).then(function (font) {
                                    return {
                                        text: i.str, x: i.transform[4], end: i.transform[4] + i.width, y: i.transform[5],
                                        font: font.name.replace(/^[A-Z]{6}\+/, "")
                                    };
                                });
                            }));
                        }).then(function (items) {
                            out.pages.push(items);
                        });
                    });
                }.bind(null, n));
            }
            return chain.then(function () { return out; });
        });
    });
}
// the lines of a page, top down, each with its pieces from left to right
function linesOf(items) {
    var by = {};
    items.forEach(function (i) { var y = i.y.toFixed(1); (by[y] = by[y] || []).push(i); });
    return Object.keys(by).sort(function (a, b) { return b - a; }).map(function (y) {
        return by[y].sort(function (a, b) { return a.x - b.x; });
    });
}
function textOf(items) {
    return linesOf(items).map(function (ln) { return ln.map(function (i) { return i.text; }).join(""); }).join("\n");
}
function noOverlap(name, pdf) {
    pdf.pages.forEach(function (items, p) {
        linesOf(items).forEach(function (ln) {
            for (var i = 0; i + 1 < ln.length; i++) {
                ok(name + ": page " + (p + 1), ln[i].end <= ln[i + 1].x + 0.5,
                    JSON.stringify(ln[i].text) + " ends at " + ln[i].end.toFixed(1) + ", " +
                    JSON.stringify(ln[i + 1].text) + " starts at " + ln[i + 1].x.toFixed(1));
            }
        });
    });
}
function insidePage(name, pdf) {
    pdf.pages.forEach(function (items) {
        items.forEach(function (i) {
            ok(name + ": on the page", i.x > 33 && i.end < 842 - 33 && i.y > 33 && i.y < 595 - 33, JSON.stringify(i));
        });
    });
}
function fontOf(pdf, text) {
    for (var p = 0; p < pdf.pages.length; p++) {
        for (var i = 0; i < pdf.pages[p].length; i++) {
            if (pdf.pages[p][i].text.indexOf(text) >= 0) return pdf.pages[p][i].font;
        }
    }
    return "(" + text + " not found)";
}

/* ---- the cases ---- */
var cases = [];
function test(name, fn) { cases.push([name, fn]); }

test("western text needs no font file", function (name) {
    return make([
        sheet("Budget", [120, 80], [
            [cell("Item", { b: true, bg: "#dde5f0" }), cell("Cost", { b: true, bg: "#dde5f0", al: "r" })],
            ["Paper \u2013 \u201cA4\u201d", cell("\u20ac12.50", { al: "r" })],
            ["Caf\u00e9\u00a0cr\u00e8me", cell("7", { al: "r" })]
        ]),
        sheet("Notes", [200], [["remember the milk"]])
    ]).then(function (pdf) {
        eq(name + ": no fonts loaded", pdf.fonts, []);
        eq(name + ": text", pdf.pages.map(textOf), [
            "Budget\nItemCost\nPaper \u2013 \u201cA4\u201d\u20ac12.50\nCaf\u00e9 cr\u00e8me7", "Notes\nremember the milk"]);
        eq(name + ": bookmarks", pdf.outline, ["Budget", "Notes"]);
        // right-aligned values end just inside the 200 px wide table
        var ends = linesOf(pdf.pages[0]).slice(1).map(function (ln) { return ln[ln.length - 1].end; });
        ok(name + ": right aligned", ends.every(function (e) { return Math.abs(e - 178.9) < 0.3; }), ends);
    });
});

test("other scripts are real text", function (name) {
    var rows = [
        [cell("\u54c1\u540d", { b: true }), cell("\u6578\u91cf 12 \u500b", { b: true, al: "r" })],
        ["\u6771\u4eac\u90fd\u306e\u58f2\u308a\u4e0a\u3052", cell("\uff11\uff0c\uff12\uff13\uff14\u5186", { al: "r" })],
        ["\uc11c\uc6b8 \ub9e4\ucd9c", "\u56fd\u9645\u8d38\u6613"],
        ["\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440", cell("\u041c\u043e\u0441\u043a\u0432\u0430", { b: true, i: true })],
        ["Ti\u1ebfng Vi\u1ec7t", "\u0395\u03bb\u03bb\u03ac\u03b4\u03b1"]
    ];
    return make([sheet("\u9280\u5ea7\u5e97", [92, 92], rows)]).then(function (pdf) {
        var want = "\u9280\u5ea7\u5e97\n" + rows.map(function (r) {
            return r.map(function (c) { return c.t || c; }).join("");
        }).join("\n");
        eq(name + ": every character", textOf(pdf.pages[0]), want);
        eq(name + ": bookmark", pdf.outline, ["\u9280\u5ea7\u5e97"]);
        ok(name + ": Cyrillic font", /^NotoSans-Regular/.test(fontOf(pdf, "\u041f\u0440\u0438\u0432\u0435\u0442")), fontOf(pdf, "\u041f\u0440\u0438\u0432\u0435\u0442"));
        ok(name + ": bold italic Cyrillic", /BoldItalic/.test(fontOf(pdf, "\u041c\u043e\u0441\u043a\u0432\u0430")), fontOf(pdf, "\u041c\u043e\u0441\u043a\u0432\u0430"));
        ok(name + ": Japanese font", /NotoSansJP/.test(fontOf(pdf, "\u6771\u4eac")), fontOf(pdf, "\u6771\u4eac"));
        ok(name + ": Korean font", /NotoSansKR/.test(fontOf(pdf, "\uc11c\uc6b8")), fontOf(pdf, "\uc11c\uc6b8"));
        // two of these are not in the Japanese face: the cell stays in one font
        ok(name + ": simplified Chinese in one face", /NotoSans(TC|SC)/.test(fontOf(pdf, "\u56fd\u9645\u8d38\u6613")), fontOf(pdf, "\u56fd\u9645\u8d38\u6613"));
        // the CJK faces have no bold: it is stroked
        var bold = [].concat.apply([], pdf.job.pages[0].filter(function (op) { return op[0] === "text"; })
            .map(function (op) { return op[6]; })).filter(function (s) { return s[0] === "\u54c1\u540d"; });
        ok(name + ": bold Chinese is stroked", bold.length === 1 && bold[0][2] > 0, JSON.stringify(bold));
        noOverlap(name, pdf);
        ok(name + ": only the used characters are embedded", pdf.bytes < 200000, pdf.bytes + " bytes");
    });
});

test("only the needed fonts are fetched", function (name) {
    return make([sheet("S", [92], [["\u7e41\u9ad4\u4e2d\u6587"], ["\u2192 \u5b8c\u6210"]])]).then(function (pdf) {
        eq(name + ": Chinese", pdf.fonts, ["NotoSans-Regular.ttf", "NotoSansTC-Regular.ttf"]);
        return make([sheet("S", [92], [["\u041f\u0440\u0438\u0432\u0435\u0442"]])]);
    }).then(function (pdf) {
        eq(name + ": Cyrillic", pdf.fonts, ["NotoSans-Regular.ttf"]);
        return make([sheet("S", [92], [["\u0e44\u0e17\u0e22 \ud83d\ude00"]])]);
    }).then(function (pdf) {
        eq(name + ": Thai and emoji ask no CJK font", pdf.fonts, ["NotoSans-Regular.ttf"]);
    });
});

test("cells never overlap", function (name) {
    var ten = [];
    for (var i = 0; i < 10; i++) ten.push("\u8b80\u66f8\u5fc3\u5f97 alpha bravo " + i);
    var many = [];
    for (i = 0; i < 60; i++) many.push("\u5730\u5740 value " + i);
    return make([
        sheet("wide values", [92, 92, 92, 92, 92], [
            ["Submitted at", "Name", "Email", "Message", ""],
            ["2026-08-24 21:01:21", "Yami Odymel", "yami@foobar.com", "Where is my TeaCat", ""],
            ["2026-08-24 21:13:32", "\u694a\u5927\u660e", "alan@example.com", "\u9019\u53f0\u6a5f\u5668\u7121\u6cd5\u958b\u6a5f\uff0c\u8acb\u5354\u52a9", "98765432"]]),
        sheet("one long cell", [92, 92], [["id", new Array(60).join("\u5f88\u9577\u7684\u8a71")], ["1", "short"]]),
        sheet("ten columns", ten.map(function () { return 200; }), [ten]),
        sheet("sixty columns", many.map(function () { return 92; }), [many])
    ]).then(function (pdf) {
        eq(name + ": a page per sheet", pdf.pages.length, 4);
        noOverlap(name, pdf);
        insidePage(name, pdf);
        // pdf.js reads an ellipsis as three dots
        ok(name + ": a cut is marked", /id[\u5f88\u9577\u7684\u8a71]{15,}\.\.\.\n/.test(textOf(pdf.pages[1])), textOf(pdf.pages[1]));
    });
});

test("values that fit are whole", function (name) {
    var vals = ["2026-08-24 21:01:21", "Yami Odymel", "yami@foobar.com", "I need help with my DezKVM",
        "\u6211\u7684\u8a2d\u5099\u9700\u8981\u5354\u52a9", "98765432"];
    return make([sheet("contact-form", vals.map(function () { return 92; }), [vals])]).then(function (pdf) {
        eq(name, linesOf(pdf.pages[0])[1].map(function (i) { return i.text; }).join("|"), vals.join("|"));
    }).then(function () {
        // so wide that text and columns shrink a lot: still nothing is cut
        var many = [];
        for (var i = 0; i < 16; i++) many.push("\u7b2c" + i + "\u6b04\u7684\u6578\u503c");
        return make([sheet("shrunk", many.map(function () { return 60; }), [many])]);
    }).then(function (pdf) {
        ok(name + ": when shrunk", textOf(pdf.pages[0]).indexOf("\u2026") < 0, textOf(pdf.pages[0]));
    });
});

test("wrapped cells and line breaks", function (name) {
    var zh = "\u672c\u6a5f\u69cb\u5c07\u65bc\u4e0b\u9031\u4e00\u8d77\u8abf\u6574\u71df\u696d\u6642\u9593\uff0c\u8acb\u5404\u4f4d\u5ba2\u6236\u7559\u610f\u3002\u5982\u6709\u7591\u554f\uff0c\u6b61\u8fce\u8207\u6211\u5011\u806f\u7d61\u3002";
    var en = "The quick brown fox jumps over the lazy dog and runs away";
    return make([sheet("S", [120, 120, 92], [
        [cell(zh, { wrap: true }), cell(en, { wrap: true }), "one\n\u4e8c\nthree"]
    ])]).then(function (pdf) {
        var items = pdf.pages[0].slice().sort(function (a, b) { return b.y - a.y || a.x - b.x; });
        var col = function (from, to) {
            var lines = [], y = null;
            items.forEach(function (i) {
                if (i.x < from || i.x >= to || i.text === "S") return;
                if (y !== null && Math.abs(i.y - y) < 0.1) lines[lines.length - 1] += i.text;
                else lines.push(i.text);
                y = i.y;
            });
            return lines;
        };
        var a = col(0, 124), b = col(124, 214), c = col(214, 800);
        eq(name + ": all of the Chinese text", a.join(""), zh);
        ok(name + ": on several lines", a.length > 3, JSON.stringify(a));
        ok(name + ": no line begins with punctuation", !a.some(function (t) { return /^[\uff0c\u3002]/.test(t); }), JSON.stringify(a));
        eq(name + ": all of the English text, words whole", b.join(" "), en);
        eq(name + ": typed line breaks", c, ["one", "\u4e8c", "three"]);
    });
});

test("rows go over pages", function (name) {
    var rows = [];
    for (var i = 0; i < 100; i++) rows.push([String(i), "\u7b2c " + i + " \u884c"]);
    var long = "";
    for (i = 0; i < 400; i++) long += "\u6bb5\u843d" + i + "\u3002";
    return make([
        sheet("many", [92, 92], rows),
        sheet("tall", [150, 92], [["a", "b"], [cell(long, { wrap: true }), "x"], ["after", ""]]),
        sheet("after", [92], [["end"]])
    ]).then(function (pdf) {
        var all = pdf.pages.map(function (p) { return textOf(p); });
        var first = all.filter(function (t) { return /\u884c/.test(t); }).join("\n");
        ok(name + ": every row once", rows.every(function (r) { return first.split("\n").filter(function (l) { return l === r[0] + r[1]; }).length === 1; }));
        var tall = pdf.job.pages.length;
        ok(name + ": several pages", tall > 6, tall);
        var from = pdf.job.outline[1].page, to = pdf.job.outline[2].page;
        ok(name + ": the tall row takes pages", to - from > 2, to - from);
        eq(name + ": a cell taller than a page is whole", [].concat.apply([], pdf.pages.slice(from, to).map(function (items) {
            // the first column, without the heading and the cells around it
            return [].concat.apply([], linesOf(items)).filter(function (i) { return i.x < 140 && !/^[a-z]+$/.test(i.text); });
        })).map(function (i) { return i.text; }).join(""), long);
        eq(name + ": bookmarks point at the sheets", pdf.job.outline.map(function (o) {
            return all[o.page].split("\n")[0];
        }), ["many", "tall", "after"]);
        noOverlap(name, pdf);
        insidePage(name, pdf);
    });
});

test("odd content", function (name) {
    return make([
        sheet("", [92], []),
        sheet("\u0007", [], [[cell("a\tb\u0085c\u00add")], [null, cell("")], []]),
        sheet("e", [30], [["\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67 ok"], ["\u05e9\u05dc\u05d5\u05dd 12"], [cell("\u304b\u3099", { fc: "red", bg: "nonsense" })]])
    ]).then(function (pdf) {
        eq(name + ": sheets without a name", pdf.outline, ["Sheet 1", "Sheet 2", "e"]);
        eq(name + ": control characters", textOf(pdf.pages[1]), "Sheet 2\na b cd");
        // a decomposed kana is the one character it stands for
        eq(name + ": the rest", textOf(pdf.pages[2]), "e\n ok\n\u304c");
    });
});

/* ---- merged cells and charts ---- */
// what the display list has of a kind on a page
function opsOf(pdf, page, kind) { return pdf.job.pages[page].filter(function (o) { return o[0] === kind; }); }
// the thin lines of the grid: "v" upright, "h" level
function grid(pdf, page, way) {
    return opsOf(pdf, page, "rect").filter(function (o) { return (way === "v" ? o[3] : o[4]) < 1 && o[5][0] > 0.7; });
}
function near(a, b, d) { return Math.abs(a - b) <= (d || 0.6); }
function itemOf(pdf, page, text) {
    return pdf.pages[page].filter(function (i) { return i.text === text; })[0] || {};
}
// where a text is on the sheet: px from the page's corner
function px(v) { return v / 0.75; }
var MARGIN = 12 * 96 / 25.4, TOP = MARGIN + 8 * 96 / 25.4;

test("merged cells", function (name) {
    var s = sheet("S", [92, 92, 92, 92], [
        [cell("Report 2026", { b: true, al: "c", bg: "#1e9e40" }), "", "", ""],
        [cell("\u5317\u5340", { va: "m" }), "Q1", "10", "x"],
        ["", "Q2", "20", "y"],
        ["", "Q3", cell("both", { al: "c", va: "b" }), ""],
        ["end", "a", "", ""]
    ]);
    s.merges = [{ r: 0, c: 0, rs: 1, cs: 4 }, { r: 1, c: 0, rs: 3, cs: 1 }, { r: 3, c: 2, rs: 2, cs: 2 }];
    return make([s]).then(function (pdf) {
        eq(name + ": pages", pdf.pages.length, 1);
        var title = itemOf(pdf, 0, "Report 2026");
        ok(name + ": centred over four columns", near((px(title.x) + px(title.end)) / 2, MARGIN + 184, 1), JSON.stringify(title));
        var fill = opsOf(pdf, 0, "rect").filter(function (o) { return near(o[5][1], 0x9e / 255, 0.01); });
        ok(name + ": one coloured area", fill.length === 1 && near(fill[0][3], 368) && near(fill[0][4], 24), JSON.stringify(fill));
        var north = itemOf(pdf, 0, "\u5317\u5340"), q2 = itemOf(pdf, 0, "Q2"), q1 = itemOf(pdf, 0, "Q1");
        ok(name + ": in the middle of three rows", near(north.y, q2.y, 0.1), north.y + " / " + q2.y);
        ok(name + ": the cells beside it stay", near(px(q1.x), MARGIN + 92 + 6.8, 1), px(q1.x));
        var both = itemOf(pdf, 0, "both"), end = itemOf(pdf, 0, "end");
        ok(name + ": two by two, centred", near((px(both.x) + px(both.end)) / 2, MARGIN + 276, 1), JSON.stringify(both));
        ok(name + ": two by two, at the bottom", px(end.y) - px(both.y) > 0 && px(end.y) - px(both.y) < 8, end.y + " / " + both.y);
        // no line of the grid inside a merged cell
        var inside = function (x, y) {
            return grid(pdf, 0, "v").some(function (o) { return near(o[1], x) && o[2] < y && o[2] + o[4] > y; });
        };
        eq(name + ": upright lines", [
            inside(MARGIN + 92, TOP + 12), inside(MARGIN + 184, TOP + 12), inside(MARGIN + 368, TOP + 12),
            inside(MARGIN + 92, TOP + 36), inside(MARGIN + 276, TOP + 36), inside(MARGIN + 276, TOP + 84), inside(MARGIN + 276, TOP + 108)
        ], [false, false, true, true, true, false, false]);
        var above = function (x, y) {
            return grid(pdf, 0, "h").some(function (o) { return near(o[2], y) && o[1] < x && o[1] + o[3] > x; });
        };
        eq(name + ": level lines", [
            above(MARGIN + 40, TOP + 24), above(MARGIN + 40, TOP + 48), above(MARGIN + 40, TOP + 72), above(MARGIN + 40, TOP + 96),
            above(MARGIN + 130, TOP + 48), above(MARGIN + 250, TOP + 96), above(MARGIN + 130, TOP + 96), above(MARGIN + 250, TOP + 120)
        ], [true, false, false, true, true, false, true, true]);
        noOverlap(name, pdf);
    });
});

test("merged cells show their whole text", function (name) {
    var title = "\u672c\u5e74\u5ea6\u7b2c\u4e09\u5b63\u5404\u5206\u5e97\u92b7\u552e\u696d\u7e3e\u8207\u5eab\u5b58\u7d71\u8a08\u7e3d\u8868 (preliminary)";
    var note = "";
    for (var i = 0; i < 30; i++) note += "\u8aaa\u660e" + i + "\u3002";
    var a = sheet("wide", [92, 92], [[title, ""], ["a", "b"]]);
    a.merges = [{ r: 0, c: 0, rs: 1, cs: 2 }];
    var b = sheet("low", [92, 92], [[cell(note, { wrap: true }), "x"], ["", "y"], ["next", "z"]]);
    b.merges = [{ r: 0, c: 0, rs: 2, cs: 1 }];
    return make([a, b]).then(function (pdf) {
        eq(name + ": the columns grow", textOf(pdf.pages[0]), "wide\n" + title + "\nab");
        var note2 = [].concat.apply([], linesOf(pdf.pages[1])).filter(function (i) { return px(i.x) < MARGIN + 92 && !/^(low|next)$/.test(i.text); });
        eq(name + ": the rows grow", note2.map(function (i) { return i.text; }).join(""), note);
        ok(name + ": above the next row", itemOf(pdf, 1, "next").y < note2[note2.length - 1].y - 8);
    });
});

test("merged cells and pages", function (name) {
    // groups of eight rows with their name beside them: none is cut
    var rows = [], merges = [];
    for (var i = 0; i < 80; i++) {
        rows.push([i % 8 ? "" : "group " + i / 8, "row " + i]);
        if (i % 8 === 0) merges.push({ r: i, c: 0, rs: 8, cs: 1 });
    }
    var kept = sheet("kept", [92, 92], rows);
    kept.merges = merges;
    // one far higher than a page, with a text that needs all of it
    var long = "";
    for (i = 0; i < 900; i++) long += "\u6bb5" + i + "\u3002";
    var tall = sheet("tall", [150, 92], rows.map(function (r, n) { return [n === 5 ? cell(long, { wrap: true }) : "", r[1]]; }));
    tall.merges = [{ r: 5, c: 0, rs: 70, cs: 1 }];
    var label = sheet("label", [92, 92], rows.map(function (r, n) { return [n ? "" : "one label", r[1]]; }));
    label.merges = [{ r: 0, c: 0, rs: 80, cs: 1 }];
    return make([kept, tall, label]).then(function (pdf) {
        var from = pdf.job.outline.map(function (o) { return o.page; });
        for (var g = 0; g < 10; g++) {
            var on = [];
            for (var p = from[0]; p < from[1]; p++) {
                var here = pdf.pages[p].filter(function (i) { return /^row /.test(i.text) && Math.floor(i.text.substring(4) / 8) === g; });
                if (here.length) on.push(here.length);
                if (here.length) ok(name + ": its name is with group " + g, !!itemOf(pdf, p, "group " + g).text);
            }
            eq(name + ": group " + g + " is on one page", on, [8]);
        }
        eq(name + ": a text over several pages is whole", [].concat.apply([], pdf.pages.slice(from[1], from[2]).map(function (items) {
            return [].concat.apply([], linesOf(items)).filter(function (i) { return i.x < 140 && i.text !== "tall"; });
        })).map(function (i) { return i.text; }).join(""), long);
        eq(name + ": every row once", pdf.pages.slice(from[1], from[2]).reduce(function (n, items) {
            return n + items.filter(function (i) { return /^row /.test(i.text); }).length;
        }, 0), 80);
        eq(name + ": a label over pages once", pdf.pages.slice(from[2]).reduce(function (n, items) {
            return n + items.filter(function (i) { return i.text === "one label"; }).length;
        }, 0), 1);
        noOverlap(name, pdf);
        insidePage(name, pdf);
    });
});

function chart(x0, y0, x1, y1, o) {
    return { x0: x0, y0: y0, x1: x1, y1: y1, spec: Object.assign({
        type: "bar", title: "\u92b7\u552e Sales", labels: ["\u6771\u4eac", "\u041c\u043e\u0441\u043a\u0432\u0430", "Paris"],
        series: [{ name: "\u6578\u91cf", values: [12, 7, 3] }, { name: "Cost", values: [4, 5, 6] }], options: {}
    }, o) };
}
function frames(pdf, page) { return opsOf(pdf, page, "frame").map(function (o) { return o.slice(1, 5).map(Math.round); }); }

test("charts", function (name) {
    var s = sheet("S", [92, 92], [["Item", "Cost"], ["a", "1"]]);
    s.colW = [92, 92, 92, 92, 92, 92, 92];
    s.charts = [chart(3, 1, 7, 11), chart(0, 4, 2.5, 12, { type: "pie" }), chart(3, 12.5, 7, 20, { type: "line", title: "" })];
    return make([s]).then(function (pdf) {
        eq(name + ": pages", pdf.pages.length, 1);
        eq(name + ": where they are on the sheet", frames(pdf, 0), [
            [MARGIN + 276, TOP + 24, 368, 240], [MARGIN, TOP + 96, 230, 192], [MARGIN + 276, TOP + 300, 368, 180]
        ].map(function (f) { return f.map(Math.round); }));
        var text = pdf.pages[0].map(function (i) { return i.text; });
        ["\u6771\u4eac", "\u041c\u043e\u0441\u043a\u0432\u0430", "Paris", "\u6578\u91cf", "55%", "32%", "14%"].forEach(function (t) {
            ok(name + ": " + t + " is text", text.indexOf(t) >= 0, JSON.stringify(text));
        });
        ok(name + ": three slices", opsOf(pdf, 0, "poly").filter(function (o) { return o[3] === 0; }).length === 3);
        // the first slice is 12 of 22, clockwise from the top
        var slice = opsOf(pdf, 0, "poly")[0][1], cx = slice[0], cy = slice[1], r = cy - slice[3];
        var end = slice.slice(-2), turn = Math.atan2(end[0] - cx, cy - end[1]) / (2 * Math.PI);
        ok(name + ": a slice's size", near(slice[2], cx) && near((turn + 1) % 1, 12 / 22, 0.002) && near(Math.hypot(end[0] - cx, end[1] - cy), r), turn);
        ok(name + ": lines", opsOf(pdf, 0, "line").filter(function (o) { return o[1].length === 6; }).length === 2);
        insidePage(name, pdf);
        // wide charts make everything smaller, so that they fit
        var wide = sheet("W", [92], [["x"]]);
        wide.colW = [92, 1500];
        wide.charts = [chart(1, 0, 2, 10)];
        return make([wide]);
    }).then(function (pdf) {
        var f = opsOf(pdf, 0, "frame")[0];
        ok(name + ": a wide one fits the page", near(f[1] + f[3], 297 * 96 / 25.4 - MARGIN), JSON.stringify(f));
        insidePage(name + ": wide", pdf);
    });
});

test("charts and pages", function (name) {
    var rows = [];
    for (var i = 0; i < 60; i++) rows.push(["row " + i, ""]);
    var s = sheet("beside", [92, 92], rows);
    s.charts = [chart(3, 20, 6, 32), chart(3, 40, 6, 45, { type: "pie" })];
    var below = sheet("below", [92, 92], [["a", "b"]]);
    below.charts = [chart(0, 3, 4, 20), chart(4.5, 4, 8, 21), chart(0, 22, 4, 39)];
    var alone = sheet("alone", [92], [[""]]);
    alone.charts = [chart(1, 1, 5, 10)];
    var huge = sheet("huge", [92], [["a"]]);
    huge.charts = [chart(1, 0, 5, 80)];
    var widened = sheet("widened", [60, 92], [["a value that needs a wider column", "b"], [cell("one\ntwo\nthree\nfour"), ""], ["c", "d"]]);
    widened.charts = [chart(1, 1, 2, 2)];
    return make([s, below, alone, huge, widened]).then(function (pdf) {
        var from = pdf.job.outline.map(function (o) { return o.page; });
        for (var p = 0; p < pdf.pages.length; p++) {
            opsOf(pdf, p, "frame").forEach(function (f) {
                ok(name + ": whole on its page", f[2] >= MARGIN - 0.1 && f[2] + f[4] <= 210 * 96 / 25.4 - MARGIN + 0.1, p + ": " + JSON.stringify(f));
            });
        }
        // the first one does not fit after row 20 and takes its row along
        eq(name + ": moved with its row", [frames(pdf, 0).length, frames(pdf, 1).length], [0, 2]);
        ok(name + ": the row it begins in", near(px(595.28 - itemOf(pdf, 1, "row 20").y), MARGIN + 16, 2), JSON.stringify(itemOf(pdf, 1, "row 20")));
        eq(name + ": every row once", pdf.pages.slice(0, from[1]).reduce(function (n, items) {
            return n + items.filter(function (i) { return /^row /.test(i.text); }).length;
        }, 0), 60);
        eq(name + ": below the table", [frames(pdf, from[1]), frames(pdf, from[1] + 1), from[2] - from[1]], [
            [[MARGIN, TOP + 72, 384, 408].map(Math.round), [MARGIN + 434, TOP + 96, 350, 408].map(Math.round)],
            [[MARGIN, MARGIN, 384, 408].map(Math.round)], 2]);
        // a sheet of charts has no empty table
        eq(name + ": alone", [frames(pdf, from[2]), grid(pdf, from[2], "v").filter(function (o) { return o[4] > 20; }).length], [[[MARGIN + 92, TOP + 24, 400, 216].map(Math.round)], 0]);
        eq(name + ": higher than a page", from[4] - from[3], 1);
        // it covers the same cell, which is wider and higher here
        var w = opsOf(pdf, from[4], "frame")[0], b = itemOf(pdf, from[4], "b"), d = itemOf(pdf, from[4], "d");
        ok(name + ": on its cell", near(w[1], px(b.x) - 6.8, 1) && w[4] > 50 && near(w[2] + w[4], px(595.28 - d.y) - 16, 2), JSON.stringify([w, b, d]));
    });
});

process.exitCode = 1;      // stays when a case never comes to an end
var chain = Promise.resolve();
cases.forEach(function (c) {
    chain = chain.then(function () { return c[1](c[0]); }).catch(function (e) {
        failures++;
        console.log("FAIL " + c[0] + "\n  " + (e && e.stack || e));
    });
});
chain.then(function () {
    console.log(passes + " passed, " + failures + " failed");
    process.exit(failures ? 1 : 0);
});
