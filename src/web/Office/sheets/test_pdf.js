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
