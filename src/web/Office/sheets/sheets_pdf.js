/*
    ArozOS Office - Sheets PDF export
    =================================
    Lays the workbook's print model (SheetsApp.buildPrintModel) out on A4
    landscape pages and writes down what to draw as a display list, which
    common/pdfworker.js (pdfdraw.js) turns into the file in a Web Worker.
    Docs and Slides make their PDFs with the same code, so text in any
    script the suite ships a font for is real text here too, and the export
    needs no server.

    The page: the sheet's name, then its cells with a thin grid. Columns grow
    to show their values in full, up to a limit; a sheet wider than the page
    is scaled down with its text, and rows go on to the next page. Merged
    cells are one cell, charts lie on the cells they cover on the sheet, and a
    page ends early rather than cut one of them. Every sheet is a bookmark.
    mod/office/pdf/sheet.go draws the plain cells for AGI scripts with fpdf's
    core fonts: keep the two sets of constants alike.

    What a character is drawn in, first match wins:
      Helvetica       what a standard PDF font can encode (cp1252)
      Noto Sans       Cyrillic, Greek, Vietnamese, ...
      Noto Sans CJK   Chinese, Japanese, Korean and many symbols. A text is
                      kept in one of the four faces when one has all of it
      a picture       what no shipped font has (Arabic, Thai, an emoji):
                      it looks right but is not text

    Usage:
        SheetsPdf.build({ model, title, onProgress }) -> Promise<Uint8Array>
        onProgress(done, total, stage): stage is "prepare", "page" or "save"

    All lengths are CSS px (96 to the inch), all text widths em.
*/

var SheetsPdf = (function () {
    "use strict";

    var C = OfficePdfCore;

    var MM = 96 / 25.4;
    var PAGE_W = 297 * MM, PAGE_H = 210 * MM;
    var MARGIN = 12 * MM;
    var USABLE_W = PAGE_W - 2 * MARGIN;
    var BOTTOM = PAGE_H - MARGIN;
    var ROOM = BOTTOM - MARGIN;
    var HEAD_SIZE = 16, HEAD_H = 6 * MM, HEAD_GAP = 2 * MM;

    var FONT = 12;               // cell text (9pt) before any scaling
    var FONT_MIN = 5 * 96 / 72;  // it does not shrink below 5pt
    var LEADING = 1.3;           // line height of a cell with several lines
    var PAD_X = 3.6 * MM;        // left + right inset of a cell, half on each side
    var PAD_Y = 1.6 * MM;        // top + bottom
    // a column may grow this many times its width, and to this share of the
    // page: one very long cell must not squeeze the others into slivers
    var GROW_MAX = 3, GROW_PAGE = 0.4;
    var DEF_COLW = 100, DEF_ROWH = 24;
    var CHART_PAD = 5;           // between a chart and its frame, as on the sheet

    var INK = "#1f2328";
    var GRID = [190 / 255, 194 / 255, 200 / 255];
    var LINE = 0.15 * MM;

    /* ---------------- characters ---------------- */

    // what cp1252 has beyond Latin-1; the standard fonts encode these too
    var CP1252 = /[\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]/;
    // scripts written right to left: only the browser can order such a line
    var RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
    var KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;
    var HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
    // marks that belong to the letter before them
    var COMBINING = /[\u0300-\u036f\u3099\u309a\u1100-\u11ff]/;
    // characters that may not begin or end a line of Chinese or Japanese
    var NO_START = /^[\u3001\u3002\uff0c\uff0e\uff1a\uff1b\uff01\uff1f\uff09\u300d\u300f\u3011\u300b\u3009\u3015\u2026\u30fc\u3005\u3041\u3043\u3045\u3047\u3049\u3063\u3083\u3085\u3087\u30a1\u30a3\u30a5\u30a7\u30a9\u30c3\u30e3\u30e5\u30e7,.:;!?)\]}%]/;
    var NO_END = /[\uff08\u300c\u300e\u3010\u300a\u3008\u3014(\[{]$/;

    // Han, kana, Hangul and their punctuation and full-width forms
    function isCjk(cp) {
        return (cp >= 0x1100 && cp <= 0x11FF) || (cp >= 0x2E80 && cp <= 0x9FFF) ||
            (cp >= 0xA960 && cp <= 0xA97F) || (cp >= 0xAC00 && cp <= 0xD7FF) ||
            (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE30 && cp <= 0xFE4F) ||
            (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x20000 && cp <= 0x3FFFF);
    }
    // scripts and emoji the CJK faces do not have either: not worth
    // fetching one (7 to 10 MB) to find that out
    function noFaceHas(cp) {
        return (cp >= 0x0530 && cp < 0x1100) || (cp >= 0x1F000 && cp < 0x20000);
    }

    // a cell's text as its lines; tabs, control characters and typographic
    // spaces are plain spaces
    function linesIn(text) {
        var t = String(text === null || text === undefined ? "" : text);
        if (COMBINING.test(t) && t.normalize) t = t.normalize("NFC");
        return t.split(/\r\n|\r|\n/).map(function (ln) {
            return ln.replace(/[\u0000-\u001f\u007f-\u00a0\u2002-\u200a\u202f]/g, " ");
        });
    }

    var segmenter = null;
    try { segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" }); }
    catch (e) { /* an older browser: code points will do */ }
    // what a reader sees as one character, so a cut never splits one
    function graphemes(text) {
        if (!segmenter) return Array.from(text);
        return Array.from(segmenter.segment(text), function (s) { return s.segment; });
    }

    /* ---------------- fonts ---------------- */

    var CJK_FACES = { tc: "Noto Sans TC", sc: "Noto Sans SC", jp: "Noto Sans JP", kr: "Noto Sans KR" };
    function facesFrom(first) {
        return [first].concat(["tc", "sc", "jp", "kr"].filter(function (k) { return k !== first; }))
            .map(function (k) { return CJK_FACES[k]; });
    }
    // Chinese and Japanese share characters but not how they are drawn. A
    // workbook with kana is Japanese, one with Hangul Korean; for any other
    // the browser's language says it, as it does for text on the screen.
    function homeOf(texts) {
        if (texts.some(function (t) { return KANA.test(t.text); })) return "jp";
        if (texts.some(function (t) { return HANGUL.test(t.text); })) return "kr";
        var lang = String((typeof navigator !== "undefined" && navigator.language) || "").toLowerCase();
        if (/^ja/.test(lang)) return "jp";
        if (/^ko/.test(lang)) return "kr";
        return /^zh-(cn|sg|hans)/.test(lang) || lang === "zh" ? "sc" : "tc";
    }

    /* Type answers what a text is drawn in and how wide that is, for the
       fonts prepare() has loaded. */
    function Type(fonts, home) {
        this.fonts = fonts;
        this.home = home;
        this.glyphs = {};
        this.widths = {};
        this.canvas = null;
    }
    Type.prototype.has = function (family, cp, bold, italic) {
        // a CJK face is one file for every style
        var key = family + (family === "Noto Sans" ? (bold ? "b" : "") + (italic ? "i" : "") : "") + cp;
        if (this.glyphs[key] === undefined) {
            var rec = this.fonts.shipped(family, bold, italic);
            if (!rec) return false;
            this.glyphs[key] = rec.kit.hasGlyphForCodePoint(cp);
        }
        return this.glyphs[key];
    };
    function isStd(cp) {
        return (cp >= 32 && cp <= 255) || (cp < 0x2200 && CP1252.test(String.fromCharCode(cp)));
    }
    // the CJK faces in the order this text asks them
    Type.prototype.order = function (text) {
        return facesFrom(KANA.test(text) ? "jp" : HANGUL.test(text) ? "kr" : this.home);
    };
    // the characters of a text only a CJK face may have
    Type.prototype.beyond = function (text, bold, italic) {
        var out = [];
        for (var i = 0; i < text.length; i++) {
            var cp = text.codePointAt(i);
            if (cp > 0xFFFF) i++;
            if (isStd(cp) || noFaceHas(cp) || C.ignorableCp(cp)) continue;
            if (!this.has("Noto Sans", cp, bold, italic)) out.push(cp);
        }
        return out;
    };
    // the CJK faces for this text, the one that has all of it first
    Type.prototype.cjkFor = function (text, bold, italic) {
        var self = this;
        var cps = this.beyond(text, bold, italic);
        if (!cps.length) return [];
        var order = this.order(text);
        var whole = order.filter(function (f) {
            return cps.every(function (cp) { return self.has(f, cp, bold, italic); });
        });
        return whole.length ? [whole[0]] : order;
    };
    Type.prototype.advance = function (family, ch, bold, italic) {
        var key = (family || "") + (bold ? "b" : "") + (italic ? "i" : "") + ch;
        var w = this.widths[key];
        if (w === undefined) {
            if (family) {
                var kit = this.fonts.shipped(family, bold, italic).kit;
                w = kit.glyphForCodePoint(ch.codePointAt(0)).advanceWidth / kit.unitsPerEm;
            } else {
                w = this.fonts.std("Helvetica", bold, italic).widthOfTextAtSize(ch, 1);
            }
            this.widths[key] = w;
        }
        return w;
    };
    // the family a picture of text is set in: the page's own
    function pageFamily() {
        try { return window.getComputedStyle(document.body).fontFamily; } catch (e) { return "sans-serif"; }
    }
    Type.prototype.pictureWidth = function (text, bold, italic) {
        try {
            if (!this.canvas) this.canvas = document.createElement("canvas").getContext("2d");
            this.canvas.font = (italic ? "italic " : "") + (bold ? "700" : "400") + " 100px " + pageFamily();
            return this.canvas.measureText(text).width / 100;
        } catch (e) {
            return graphemes(text).length;
        }
    };
    /* pieces cuts one line where the font changes:
           [{ text, face, w }]
       face is a shipped family, "" for Helvetica, null for a picture. */
    Type.prototype.pieces = function (text, bold, italic) {
        if (RTL.test(text)) return [{ text: text, face: null, w: this.pictureWidth(text, bold, italic) }];
        var out = [], cur = null;
        var cjk = /^[\x20-\xff]*$/.test(text) ? [] : this.cjkFor(text, bold, italic);
        for (var i = 0; i < text.length; i++) {
            var cp = text.codePointAt(i);
            var ch = String.fromCodePoint(cp);
            if (cp > 0xFFFF) i++;
            // a joiner inside an emoji stays with it, anywhere else it draws nothing
            if (C.ignorableCp(cp)) {
                if (cur && cur.face === null) cur.text += ch;
                continue;
            }
            var face = null;
            // a space stays in the font before it, so a copied text keeps it
            if (isStd(cp)) face = ch === " " && cur && cur.face ? cur.face : "";
            else if (this.has("Noto Sans", cp, bold, italic)) face = "Noto Sans";
            else {
                for (var k = 0; k < cjk.length && face === null; k++) {
                    if (this.has(cjk[k], cp, bold, italic)) face = cjk[k];
                }
            }
            if (!cur || cur.face !== face) {
                cur = { text: "", face: face, w: 0 };
                out.push(cur);
            }
            cur.text += ch;
            if (face !== null) cur.w += this.advance(face, ch, bold, italic);
        }
        for (var p = 0; p < out.length; p++) {
            if (out[p].face === null) out[p].w = this.pictureWidth(out[p].text, bold, italic);
        }
        return out;
    };
    Type.prototype.width = function (text, bold, italic) {
        return this.pieces(text, bold, italic).reduce(function (sum, p) { return sum + p.w; }, 0);
    };
    // fit cuts a text that is wider than max and marks the cut
    Type.prototype.fit = function (text, bold, italic, max) {
        if (this.width(text, bold, italic) <= max) return text;
        var dots = "\u2026";
        var room = max - this.width(dots, bold, italic);
        if (room < 0) return "";
        var chars = graphemes(text);
        var lo = 0, hi = chars.length;
        while (lo < hi) {
            var mid = (lo + hi + 1) >> 1;
            if (this.width(chars.slice(0, mid).join(""), bold, italic) <= room) lo = mid;
            else hi = mid - 1;
        }
        return chars.slice(0, lo).join("") + dots;
    };
    /* wrap breaks a line the way a wrapped cell does: at spaces, between
       Chinese and Japanese characters, and inside a word only when the word
       is wider than the cell. */
    Type.prototype.wrap = function (text, bold, italic, max) {
        if (this.width(text, bold, italic) <= max) return [text];
        var self = this;
        var units = [];
        graphemes(text).forEach(function (g) {
            var last = units.length ? units[units.length - 1] : null;
            var cjk = isCjk(g.codePointAt(0));
            var joins = last !== null && !/\s$/.test(last.text) &&
                ((!cjk && !last.cjk) || NO_START.test(g) || NO_END.test(last.text));
            if (last !== null && (/^\s/.test(g) || joins)) {
                last.text += g;
                last.cjk = cjk;
            } else {
                units.push({ text: g, cjk: cjk });
            }
        });
        var out = [], line = "", w = 0;
        function put(t) {
            var tw = self.width(t, bold, italic);
            // the spaces a line ends with may stick out
            var ink = self.width(t.replace(/\s+$/, ""), bold, italic);
            if (line !== "" && w + ink > max) {
                out.push(line);
                line = "";
                w = 0;
            }
            if (ink > max && graphemes(t).length > 1) {
                graphemes(t).forEach(put);
                return;
            }
            line += t;
            w += tw;
        }
        units.forEach(function (u) { put(u.text); });
        if (line !== "") out.push(line);
        return out.map(function (ln) { return ln.replace(/\s+$/, ""); });
    };

    function needsFont(text) {
        return Array.from(text).some(function (ch) {
            var cp = ch.codePointAt(0);
            return !isStd(cp) && !C.ignorableCp(cp);
        });
    }
    // every different text of the workbook that Helvetica cannot write
    function textsOf(model) {
        var seen = {}, out = [];
        function add(text, bold, italic) {
            linesIn(text).forEach(function (t) {
                if (/^[\x20-\xff]*$/.test(t) || !needsFont(t)) return;
                var key = (bold ? "b" : "") + (italic ? "i" : "") + ":" + t;
                if (seen[key]) return;
                seen[key] = true;
                out.push({ text: t, bold: bold, italic: italic });
            });
        }
        model.sheets.forEach(function (s) {
            add(s.name, true, false);
            s.rows.forEach(function (row) {
                row.forEach(function (c) { if (c && c.t) add(c.t, !!c.b, !!c.i); });
            });
            (s.charts || []).forEach(function (ch) {
                add(ch.spec.title, true, false);
                ch.spec.labels.forEach(function (t) { add(t, false, false); });
                ch.spec.series.forEach(function (o) { add(o.name, false, false); });
            });
        });
        return out;
    }

    /* prepare loads the faces the workbook needs and no others: Noto Sans
       for what Helvetica lacks, then the CJK faces one after the other for
       as long as a text has a character none of the loaded ones shows. */
    function prepare(model, fontkit) {
        var texts = textsOf(model);
        return PDFLib.PDFDocument.create().then(function (scratch) {
            var fonts = C.makeFonts(scratch, fontkit);
            var type = new Type(fonts, homeOf(texts));
            texts.forEach(function (t) { fonts.want("Noto Sans", t.bold, t.italic); });
            function round(k) {
                var missing = false;
                texts.forEach(function (t) {
                    var order = type.order(t.text);
                    var need = type.beyond(t.text, t.bold, t.italic).some(function (cp) {
                        // a symbol is in all of these faces or in none
                        if (k > 0 && !isCjk(cp)) return false;
                        return !order.slice(0, k).some(function (f) { return type.has(f, cp, t.bold, t.italic); });
                    });
                    if (need) {
                        fonts.want(order[k], t.bold, t.italic);
                        missing = true;
                    }
                });
                if (!missing) return Promise.resolve();
                return fonts.ready().then(function () { return k < 3 ? round(k + 1) : null; });
            }
            return fonts.ready().then(function () { return round(0); }).then(function () {
                // bold and italic these faces do not have are measured on a
                // canvas, which needs the page to have the font
                var styled = {};
                texts.forEach(function (t) {
                    if (!t.bold && !t.italic) return;
                    type.cjkFor(t.text, t.bold, t.italic).forEach(function (f) { styled[f] = true; });
                });
                var list = Object.keys(styled);
                return list.length ? OfficeFonts.preload(list) : null;
            }).then(function () { return type; });
        });
    }

    /* ---------------- layout ---------------- */

    function rgbOf(css, fallback) {
        var c = C.parseColor(css) || C.parseColor(fallback);
        return c ? [c.red, c.green, c.blue] : null;
    }
    function absUrl(u) {
        try { return new URL(u, document.baseURI).href; } catch (e) { return u; }
    }

    /* Layout writes the display list a row at a time: step() until it says
       false, then job is what pdfdraw.js draws. */
    function Layout(model, type, title) {
        this.sheets = model.sheets;
        this.type = type;
        this.job = { title: title || "", sheetW: PAGE_W, sheetH: PAGE_H, images: {}, pages: [], outline: [] };
        this.si = -1;
        this.ri = 0;
        this.rows = [];
        this.pictures = {};
        this.pages = [];
        this.page = null;
        this.y = 0;
        this.gridTop = 0;
        this.charts = [];       // of the sheet, not drawn yet, from the top down
        this.spans = [];        // row -> the merged cells it is part of
        this.open = [];         // merged cells that go on in the next row
    }
    Layout.prototype.step = function () {
        if (this.ri < this.rows.length) {
            this.row(this.ri);
            this.ri++;
            return true;
        }
        this.chartsBelow();
        this.closePage();
        this.si++;
        if (this.si < this.sheets.length) {
            this.begin(this.sheets[this.si]);
            return true;
        }
        this.job.pages = this.pages.map(function (p) {
            p.charts.sort(function (a, b) { return a.z - b.z; });
            return p.fills.concat(p.grid, p.texts, [].concat.apply([], p.charts.map(function (c) { return c.ops; })));
        });
        return false;
    };
    Layout.prototype.newPage = function () {
        this.closePage();
        this.page = { fills: [], grid: [], texts: [], charts: [] };
        this.pages.push(this.page);
        this.y = MARGIN;
        this.gridTop = this.y;
        this.gaps = {};         // column -> where its left line is left out
        this.ruled = null;      // where the last line over the whole width is
        var self = this;
        this.open.forEach(function (m) { m.parts.push({ page: self.page, y: MARGIN, end: MARGIN }); });
    };
    // the grid's upright lines run over all rows of the page, but not
    // through a merged cell
    Layout.prototype.closePage = function () {
        var p = this.page, end = this.y;
        if (!p) return;
        if (end > this.gridTop && this.widths.length) {
            var x = MARGIN;
            this.across(p, this.gridTop);
            if (this.ruled !== end) this.across(p, end);
            for (var c = 0; c <= this.widths.length; c++) {
                var from = this.gridTop;
                (this.gaps[c] || []).concat([[end, end]]).forEach(function (gap) {
                    if (gap[0] > from) p.grid.push(["rect", x - LINE / 2, from, LINE, gap[0] - from, GRID, 1]);
                    from = gap[1];
                });
                x += this.widths[c] || 0;
            }
        }
        this.open.forEach(function (m) { m.parts[m.parts.length - 1].end = end; });
        this.page = null;
    };
    // a line of the grid from left to right; row: leave out the merged
    // cells that go on below it
    Layout.prototype.across = function (p, y, row) {
        var skip = {}, x = MARGIN, from = MARGIN;
        (row === undefined ? [] : this.spans[row] || []).forEach(function (m) {
            if (m.r1 > row) for (var c = m.c0; c <= m.c1; c++) skip[c] = true;
        });
        function put(to) {
            if (to > from) p.grid.push(["rect", from - LINE / 2, y - LINE / 2, to - from + LINE, LINE, GRID, 1]);
        }
        this.widths.forEach(function (w, c) {
            if (skip[c]) {
                put(x);
                from = x + w;
            }
            x += w;
        });
        put(x);
        if (from === MARGIN) this.ruled = y;
    };
    Layout.prototype.begin = function (sheet) {
        this.sheet = sheet;
        this.widths = [];
        this.newPage();
        var name = linesIn(sheet.name).join(" ").replace(/\s+/g, " ").trim() || "Sheet " + (this.si + 1);
        this.job.outline.push({ title: name, level: 1, page: this.pages.length - 1, y: MARGIN });
        this.text(this.page.texts, this.type.fit(name, true, false, USABLE_W / HEAD_SIZE),
            { b: true }, HEAD_SIZE, MARGIN, MARGIN + HEAD_H / 2 + 0.3 * HEAD_SIZE);
        this.y = this.gridTop = MARGIN + HEAD_H + HEAD_GAP;

        this.charts = (sheet.charts || []).map(function (ch, z) {
            return { x0: ch.x0, y0: ch.y0, x1: ch.x1, y1: ch.y1, spec: ch.spec, z: z };
        }).sort(function (a, b) { return a.y0 - b.y0 || a.z - b.z; });
        this.ri = 0;
        this.rows = sheet.rows || [];
        // a sheet with nothing but charts has no table
        if (this.charts.length && !this.rows.some(function (row) {
            return row.some(function (c) { return c && (c.t || c.bg); });
        })) this.rows = [];
        this.heights = [];
        this.ready = [];
        this.keptTo = 0;
        this.columns();
    };

    /* ---- merged cells ---- */

    // join notes which merged cell covers what, in rows and columns
    Layout.prototype.join = function () {
        var spans = this.spans = [], rows = this.rows, lastC = this.widths.length - 1;
        (this.sheet.merges || []).forEach(function (m) {
            var s = {
                r0: m.r, r1: Math.min(m.r + m.rs, rows.length) - 1,
                c0: m.c, c1: Math.min(m.c + m.cs - 1, lastC), lines: [], parts: []
            };
            if (!(s.r0 >= 0 && s.c0 >= 0 && s.r1 >= s.r0 && s.c1 >= s.c0) || (s.r1 === s.r0 && s.c1 === s.c0)) return;
            // two over each other are a damaged file: the first one counts
            for (var r = s.r0; r <= s.r1; r++) {
                if ((spans[r] || []).some(function (o) { return o.c0 <= s.c1 && s.c0 <= o.c1; })) return;
            }
            s.cell = rows[s.r0][s.c0] || { t: "" };
            for (r = s.r0; r <= s.r1; r++) (spans[r] = spans[r] || []).push(s);
        });
    };
    Layout.prototype.spanAt = function (r, c) {
        var list = this.spans[r];
        if (!list) return null;
        for (var i = 0; i < list.length; i++) if (list[i].c0 <= c && c <= list[i].c1) return list[i];
        return null;
    };
    /* put draws a merged cell that has come to its end: its colour on every
       page it is on, and its text in the largest part, or in all of them one
       after the other when it is too long for that. */
    Layout.prototype.putMerged = function (m) {
        var self = this;
        var parts = m.parts.filter(function (p) { return p.end - p.y > 0.5; });
        if (!parts.length) return;
        var bg = m.cell.bg ? rgbOf(m.cell.bg) : null;
        var big = parts[0];
        parts.forEach(function (p) {
            if (bg) p.page.fills.push(["rect", m.x, p.y, m.w, p.end - p.y, bg, 1]);
            if (p.end - p.y > big.end - big.y + 0.5) big = p;
        });
        if (parts.length === 1 || this.heightOf(m.lines.length) <= big.end - big.y + 0.01) {
            this.lines(big.page.texts, m.cell, m.lines, m.x, big.y, m.w, big.end - big.y, vaOf(m.cell));
            return;
        }
        var from = 0;
        parts.forEach(function (p) {
            var n = self.linesFor(p.end - p.y);
            if (n < 1) return;
            self.lines(p.page.texts, m.cell, m.lines.slice(from, from + n), m.x, p.y, m.w, p.end - p.y, "t");
            from += n;
        });
    };

    /* ---- sizes ---- */

    /* columns: the widths the sheet has, wider where a value needs it, then
       scaled down together with the text when they are too wide for the page
       with the charts beside them. A wrapped cell shows its text in the width
       it has, and one merged over several columns makes all of them wider. */
    Layout.prototype.columns = function () {
        var self = this;
        var widths = this.widths, merged = [];
        var count = this.rows.reduce(function (n, row) { return Math.max(n, row.length); }, 0);
        this.scale = 1;
        for (var i = 0; i < count; i++) widths.push(this.colAt(i));
        this.join();
        var limits = widths.map(function (w) {
            return Math.max(w, Math.min(w * GROW_MAX, USABLE_W * GROW_PAGE));
        });
        function need(cell) {
            return linesIn(cell.t).reduce(function (most, t) {
                return Math.max(most, self.type.width(t, !!cell.b, !!cell.i) * FONT + PAD_X);
            }, 0);
        }
        this.rows.forEach(function (row, r) {
            row.forEach(function (cell, c) {
                if (!cell || !cell.t || cell.wrap) return;
                var m = self.spanAt(r, c);
                if (m && m.c1 > m.c0) {
                    if (m.r0 === r && m.c0 === c) merged.push(m);
                } else if (widths[c] < limits[c]) {
                    widths[c] = Math.max(widths[c], Math.min(need(cell), limits[c]));
                }
            });
        });
        merged.forEach(function (m) {
            var have = 0, room = 0, c;
            for (c = m.c0; c <= m.c1; c++) {
                have += widths[c];
                room += limits[c] - widths[c];
            }
            var part = room > 0 ? Math.min(1, (need(m.cell) - have) / room) : 0;
            for (c = m.c0; part > 0 && c <= m.c1; c++) widths[c] += (limits[c] - widths[c]) * part;
        });
        var total = widths.reduce(function (a, b) { return a + b; }, 0);
        var right = this.charts.reduce(function (most, ch) { return Math.max(most, self.xAt(ch.x1)); }, total);
        this.scale = right > USABLE_W ? USABLE_W / right : 1;
        for (var k = 0; k < widths.length; k++) widths[k] *= this.scale;
        this.tableW = total * this.scale;
        this.padX = PAD_X * this.scale;
        this.padY = PAD_Y * this.scale;
        this.font = Math.max(FONT * this.scale, FONT_MIN);
    };
    // the size of a column or row, also of those after the last used one
    Layout.prototype.colAt = function (c) {
        if (c < this.widths.length) return this.widths[c];
        return (this.sheet.colW && this.sheet.colW[c] > 0 ? this.sheet.colW[c] : DEF_COLW) * this.scale;
    };
    Layout.prototype.rowAt = function (r) {
        if (r < this.rows.length) return this.heightAt(r);
        return (this.sheet.rowH && this.sheet.rowH[r] > 0 ? this.sheet.rowH[r] : DEF_ROWH) * this.scale;
    };
    // how far right of the table's edge a chart's corner is
    Layout.prototype.xAt = function (pos) {
        var c = Math.floor(pos), x = (pos - c) * this.colAt(c);
        while (c-- > 0) x += this.colAt(c);
        return x;
    };
    // how far below the top of a row it is
    Layout.prototype.yFrom = function (row, pos) {
        var r = Math.floor(pos), y = (pos - r) * this.rowAt(r);
        while (r-- > row) y += this.rowAt(r);
        return y;
    };
    // the height n lines of text need, and how many fit into a height
    Layout.prototype.heightOf = function (n) {
        return this.font * (1 + (n - 1) * LEADING) + this.padY;
    };
    Layout.prototype.linesFor = function (h) {
        return Math.floor(((h - this.padY) / this.font - 1) / LEADING + 0.001) + 1;
    };
    // a cell's text as the lines it has in a width
    Layout.prototype.linesOf = function (cell, w) {
        var type = this.type, b = !!cell.b, i = !!cell.i;
        var max = (w - this.padX) / this.font;
        var lines = linesIn(cell.t);
        if (cell.wrap) lines = [].concat.apply([], lines.map(function (t) { return type.wrap(t, b, i, max); }));
        return lines.map(function (t) { return type.fit(t, b, i, max); });
    };
    // prepare a row: its cells' lines, how many there are, and its height
    Layout.prototype.prepare = function (r) {
        if (this.ready[r]) return this.ready[r];
        var self = this, row = this.rows[r], count = 1, x = MARGIN;
        var cells = this.widths.map(function (w, c) {
            var cell = row[c], m = self.spanAt(r, c), left = x;
            x += w;
            if (m) {
                if (m.r0 !== r || m.c0 !== c) return { lines: [] };
                for (var k = c + 1; k <= m.c1; k++) w += self.widths[k];
                m.x = left;
                m.w = w;
                if (cell && cell.t) m.lines = self.linesOf(cell, w);
                if (m.r1 > r) return { lines: [] };       // see putMerged
            }
            if (!cell || !cell.t) return { cell: cell, w: w, lines: [] };
            var lines = m ? m.lines : self.linesOf(cell, w);
            count = Math.max(count, lines.length);
            return { cell: cell, w: w, lines: lines };
        });
        var rowH = this.sheet.rowH && this.sheet.rowH[r] > 0 ? this.sheet.rowH[r] : DEF_ROWH;
        var text = this.heightOf(count);
        var h = Math.max(rowH * this.scale, text);
        if (text <= ROOM) h = Math.min(h, ROOM);
        // the last row of a merged cell is higher when its text needs that;
        // a text over several pages loses up to a line on each
        (this.spans[r] || []).forEach(function (m) {
            if (m.r1 !== r || m.r0 === r) return;
            var above = self.sumOf(m.r0, r - 1);        // this also makes its lines
            if (!m.lines.length) return;
            var need = self.heightOf(m.lines.length);
            if (need > ROOM / 2) need += (Math.ceil(need / ROOM) + 1) * (self.font * LEADING + self.padY);
            h = Math.max(h, need - above);
        });
        this.heights[r] = h;
        return this.ready[r] = { cells: cells, count: count, h: h };
    };
    Layout.prototype.heightAt = function (r) {
        return this.heights[r] === undefined ? this.prepare(r).h : this.heights[r];
    };
    Layout.prototype.sumOf = function (from, to) {
        var h = 0;
        for (var r = from; r <= to; r++) h += this.heightAt(r);
        return h;
    };

    /* ---- rows ---- */

    /* keep starts a new page when what begins with this row would be cut by
       the end of this one: charts, and merged cells up to half a page high
       (higher ones may go over pages, as that would leave too much empty). */
    Layout.prototype.keep = function (r) {
        if (r < this.keptTo) return;
        var self = this, end = r, h = 0, need = 0;
        for (var k = r; k <= end; k++) {
            (this.spans[k] || []).forEach(function (m) {
                if (m.r0 === k && m.r1 > end && self.sumOf(k, m.r1) <= ROOM / 2) end = m.r1;
            });
            this.charts.forEach(function (ch) {
                if (Math.floor(ch.y0) === k) need = Math.max(need, h + self.yFrom(k, ch.y1));
            });
            h += this.heightAt(k);
        }
        this.keptTo = end + 1;
        need = end > r ? Math.max(need, h) : need;
        if (this.y + need > BOTTOM + 0.01 && this.y > this.gridTop) this.newPage();
    };
    Layout.prototype.row = function (r) {
        var self = this;
        this.keep(r);
        var it = this.prepare(r);
        if (it.h <= ROOM && this.y + it.h > BOTTOM + 0.01 && this.y > MARGIN) this.newPage();
        while (this.charts.length && Math.floor(this.charts[0].y0) <= r) {
            var ch = this.charts.shift();
            this.chart(ch, this.y + this.yFrom(r, ch.y0), this.yFrom(r, ch.y1) - this.yFrom(r, ch.y0));
        }
        (this.spans[r] || []).forEach(function (m) {
            if (m.r0 !== r || m.r1 === r) return;
            m.parts.push({ page: self.page, y: self.y, end: self.y });
            self.open.push(m);
        });
        if (it.h <= ROOM) {
            this.band(it.cells, r, 0, it.count, it.h, false);
        } else {
            // higher than a page: its lines go on over as many as it takes
            for (var from = 0, left = it.h; from < it.count || left > 0.5;) {
                var free = BOTTOM - this.y;
                var n = Math.max(0, Math.min(this.linesFor(free), it.count - from));
                if (n < 1 && (from < it.count || free < 1)) {
                    this.newPage();
                    continue;
                }
                // a merged cell that ends here may need more than the lines do
                var h = Math.max(n > 0 ? this.heightOf(n) : 0, this.merged(r) ? Math.min(left, free) : 0);
                this.band(it.cells, r, from, n, h, true);
                from += n;
                left = this.merged(r) ? left - h : 0;
            }
        }
        this.across(this.page, this.y, r);
        this.open = this.open.filter(function (m) {
            if (m.r1 > r) return true;
            m.parts[m.parts.length - 1].end = self.y;
            self.putMerged(m);
            return false;
        });
        this.ready[r] = null;       // only its height is asked for from here on
    };
    // does a merged cell of several rows end in this one?
    Layout.prototype.merged = function (r) {
        return (this.spans[r] || []).some(function (m) { return m.r1 === r && m.r0 < r; });
    };
    function vaOf(cell) { return cell.va || (cell.wrap ? "t" : "m"); }
    // band draws n lines of a row's cells, from line "from" on, h high
    Layout.prototype.band = function (cells, r, from, n, h, cut) {
        var self = this;
        var x = MARGIN, y = this.y, p = this.page, last = null;
        cells.forEach(function (it, c) {
            var cell = it.cell;
            var bg = cell && cell.bg ? rgbOf(cell.bg) : null;
            if (!bg) last = null;
            else if (last && last.bg === cell.bg) last.op[3] += it.w;
            else p.fills.push((last = { bg: cell.bg, op: ["rect", x, y, it.w, h, bg, 1] }).op);
            if (it.lines.length) self.lines(p.texts, cell, it.lines.slice(from, from + n), x, y, it.w, h, cut ? "t" : vaOf(cell));
            x += self.widths[c];
        });
        (this.spans[r] || []).forEach(function (m) {
            for (var c = m.c0 + 1; c <= m.c1; c++) {
                var gaps = self.gaps[c] = self.gaps[c] || [], g = gaps[gaps.length - 1];
                if (g && Math.abs(g[1] - y) < 0.01) g[1] = y + h;
                else gaps.push([y, y + h]);
            }
        });
        this.y += h;
    };

    /* ---- text ---- */

    // lines puts a cell's lines into its box
    Layout.prototype.lines = function (out, cell, lines, x, y, w, h, va) {
        var self = this;
        var blockH = this.font * (1 + (lines.length - 1) * LEADING);
        var top = va === "t" ? y + this.padY / 2 : va === "b" ? y + h - this.padY / 2 - blockH : y + (h - blockH) / 2;
        lines.forEach(function (t, i) {
            if (!t.trim()) return;
            var free = w - self.padX - self.type.width(t, !!cell.b, !!cell.i) * self.font;
            var dx = cell.al === "r" ? free : cell.al === "c" ? free / 2 : 0;
            self.text(out, t, cell, self.font, x + self.padX / 2 + dx, top + (0.8 + i * LEADING) * self.font);
        });
    };
    // text puts one line on a page, from x on
    Layout.prototype.text = function (out, text, cell, size, x, baseline) {
        var self = this;
        var bold = !!cell.b, italic = !!cell.i;
        var css = C.parseColor(cell.fc) ? cell.fc : INK;
        var col = rgbOf(css);
        var x0 = x;
        this.type.pieces(text, bold, italic).forEach(function (pc) {
            if (pc.face === null) {
                self.picture(out, pc, bold, italic, css, size, x, baseline);
            } else if (pc.text.trim()) {
                var font = "s:Helvetica:" + (bold ? 1 : 0) + ":" + (italic ? 1 : 0), syn = null;
                if (pc.face) {
                    var face = OfficeFonts.faceFor(pc.face, bold, italic);
                    font = "f:" + absUrl(face.url);
                    if (face.synthBold || face.synthItalic) {
                        syn = C.synthStyle(face.family, bold ? 700 : 400, italic, size, pc.text, face.synthBold, face.synthItalic);
                    }
                }
                out.push(["text", x, baseline, size, col, 0,
                    [[pc.text, font, syn ? syn.bold : 0, syn ? syn.skew : 0, 1]], null, 0]);
            }
            x += pc.w * size;
        });
        if (cell.u) out.push(["rect", x0, baseline + size * 0.11, x - x0, Math.max(0.7, size * 0.06), col, 1]);
    };
    Layout.prototype.picture = function (out, pc, bold, italic, css, size, x, baseline) {
        var key = [pc.text, bold, italic, css, size].join("|");
        var up = size * 1.1;
        if (this.pictures[key] === undefined) {
            var pic = C.rasterText({
                size: size, italic: italic, weight: bold ? 700 : 400, family: pageFamily(), color: css
            }, pc.text, pc.w * size, size * 1.4, up);
            if (pic) {
                pic.id = "r" + Object.keys(this.job.images).length;
                this.job.images[pic.id] = { src: pic.src };
            }
            this.pictures[key] = pic;
        }
        var p = this.pictures[key];
        if (p) out.push(["image", p.id, x + p.x, baseline - up + p.y, p.w, p.h, null]);
    };

    /* ---- charts ---- */

    // the charts that begin after the last row, as far apart as on the sheet
    Layout.prototype.chartsBelow = function () {
        var self = this, end = this.rows.length, top = this.y, from = 0;
        this.charts.forEach(function (ch) {
            var at = self.yFrom(end, ch.y0), h = self.yFrom(end, ch.y1) - at;
            if (top + at - from + Math.min(h, ROOM) > BOTTOM + 0.01 && (self.y > self.gridTop || at > from || self.page.charts.length)) {
                self.newPage();
                top = MARGIN;
                from = at;
            }
            self.chart(ch, top + at - from, h);
        });
        this.charts = [];
    };
    /* chart draws one as the sheet shows it (common/charts.js), y from the
       top of the page and h high. Its text is text, in the fonts of the
       cells. It is laid out again for its size here, so nothing is
       stretched. */
    Layout.prototype.chart = function (ch, y, h) {
        var x = MARGIN + this.xAt(ch.x0), w = this.xAt(ch.x1) - this.xAt(ch.x0);
        if (y + h > BOTTOM) {
            if (BOTTOM - y < h / 2) y = Math.max(MARGIN, BOTTOM - h);
            h = BOTTOM - y;
        }
        if (w < 1 || h < 1) return;
        var s = this.scale, inset = CHART_PAD * s;
        var W = Math.max(80, w / s - 2 * CHART_PAD), H = Math.max(60, h / s - 2 * CHART_PAD);
        var k = Math.min((w - 2 * inset) / W, (h - 2 * inset) / H);
        if (!(k > 0)) return;
        var ops = [["rect", x, y, w, h, [1, 1, 1], 1], ["frame", x, y, w, h, GRID, LINE]];
        this.shapes(ops, OfficeCharts.elements(ch.spec, W, H), x + (w - W * k) / 2, y + (h - H * k) / 2, k);
        this.page.charts.push({ z: ch.z, ops: ops });
    };
    // a colour of a chart on white paper; the ink of its text is ours
    function paint(css, alpha) {
        var c = C.parseColor(css === "currentColor" ? INK : css) || C.parseColor(INK);
        var a = alpha === undefined ? 1 : Number(alpha);
        return [c.red, c.green, c.blue].map(function (v) { return 1 - (1 - v) * a; });
    }
    function hex(col) {
        return "#" + col.map(function (v) { return ("0" + Math.round(v * 255).toString(16)).slice(-2); }).join("");
    }
    Layout.prototype.shapes = function (ops, elements, x0, y0, k) {
        var self = this;
        function X(v) { return x0 + Number(v) * k; }
        function Y(v) { return y0 + Number(v) * k; }
        elements.forEach(function (e) {
            var a = e[1], fill = a.fill && a.fill !== "none" ? paint(a.fill, a.opacity) : null;
            var line = a.stroke ? paint(a.stroke, a["stroke-opacity"]) : null, lineW = (a["stroke-width"] || 1) * k;
            var pts;
            switch (e[0]) {
                case "rect":
                    ops.push(["rect", X(a.x), Y(a.y), a.width * k, a.height * k, fill, 1]);
                    break;
                case "line":
                    ops.push(["line", [X(a.x1), Y(a.y1), X(a.x2), Y(a.y2)], line, lineW]);
                    break;
                case "polyline":
                    pts = [];
                    a.points.split(" ").forEach(function (p) {
                        var xy = p.split(",");
                        pts.push(X(xy[0]), Y(xy[1]));
                    });
                    ops.push(["line", pts, line, lineW]);
                    break;
                case "circle":
                    ops.push(["ellipse", X(a.cx), Y(a.cy), a.r * k, a.r * k, fill || line, fill ? 0 : lineW]);
                    break;
                case "path":
                    // a slice of a pie: "M cx cy L x y A r r 0 large 1 x y Z"
                    var n = a.d.match(/-?[\d.]+(?:e[-+]?\d+)?/g).map(Number);
                    var from = Math.atan2(n[3] - n[1], n[2] - n[0]), to = Math.atan2(n[10] - n[1], n[9] - n[0]);
                    while (to <= from) to += 2 * Math.PI;
                    pts = [X(n[0]), Y(n[1])];
                    var steps = Math.max(1, Math.ceil((to - from) * 180 / Math.PI));     // a degree each
                    for (var i = 0; i <= steps; i++) {
                        var t = from + (to - from) * i / steps;
                        pts.push(X(n[0] + n[4] * Math.cos(t)), Y(n[1] + n[4] * Math.sin(t)));
                    }
                    ops.push(["poly", pts, fill, 0], ["poly", pts, [1, 1, 1], lineW * 0.6]);
                    break;
                case "text":
                    var str = linesIn(e[2]).join(" "), bold = a["font-weight"] >= 600, size = a["font-size"] * k;
                    var w = self.type.width(str, bold, false) * size;
                    var left = a["text-anchor"] === "middle" ? w / 2 : a["text-anchor"] === "end" ? w : 0;
                    self.text(ops, str, { b: bold, fc: hex(fill) }, size, X(a.x) - left, Y(a.y));
                    break;
            }
        });
    };

    // lay the pages out without holding the window for a long workbook
    function run(layout) {
        return new Promise(function (resolve, reject) {
            (function go() {
                try {
                    var until = Date.now() + 80;
                    while (Date.now() < until) {
                        if (!layout.step()) {
                            resolve(layout.job);
                            return;
                        }
                    }
                } catch (e) {
                    reject(e);
                    return;
                }
                setTimeout(go, 0);
            })();
        });
    }

    function build(o) {
        if (typeof PDFLib === "undefined") return Promise.reject(new Error("the PDF library failed to load"));
        if (!o || !o.model || !o.model.sheets.length) return Promise.reject(new Error("nothing to export"));
        var progress = o.onProgress || function () { };
        progress(0, 1, "prepare");
        return C.loadFontkit().then(function (fontkit) {
            return prepare(o.model, fontkit);
        }).then(function (type) {
            return run(new Layout(o.model, type, o.title));
        }).then(function (job) {
            return OfficePdfDraw.run(job, { onProgress: progress, loadFontkit: C.loadFontkit });
        });
    }

    return { build: build };
})();
