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
    is scaled down with its text, and rows go on to the next page. Every sheet
    is a bookmark. mod/office/pdf/sheet.go draws the same page for AGI
    scripts with fpdf's core fonts: keep the two sets of constants alike.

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
        this.page = null;
        this.y = 0;
        this.gridTop = 0;
    }
    Layout.prototype.step = function () {
        if (this.ri < this.rows.length) {
            this.row(this.rows[this.ri], this.sheet.rowH ? this.sheet.rowH[this.ri] : 0);
            this.ri++;
            return true;
        }
        this.closePage();
        this.si++;
        if (this.si >= this.sheets.length) return false;
        this.open(this.sheets[this.si]);
        return true;
    };
    Layout.prototype.newPage = function () {
        this.closePage();
        this.page = { fills: [], grid: [], texts: [] };
        this.y = MARGIN;
        this.gridTop = this.y;
    };
    // the grid's upright lines run over all rows of the page
    Layout.prototype.closePage = function () {
        var p = this.page;
        if (!p) return;
        if (this.y > this.gridTop && this.widths.length) {
            var x = MARGIN, h = this.y - this.gridTop;
            p.grid.push(["rect", x - LINE / 2, this.gridTop - LINE / 2, this.tableW + LINE, LINE, GRID, 1]);
            for (var c = 0; c <= this.widths.length; c++) {
                p.grid.push(["rect", x - LINE / 2, this.gridTop, LINE, h, GRID, 1]);
                x += this.widths[c] || 0;
            }
        }
        this.job.pages.push(p.fills.concat(p.grid, p.texts));
        this.page = null;
    };
    Layout.prototype.open = function (sheet) {
        this.sheet = sheet;
        this.widths = [];
        this.newPage();
        var name = linesIn(sheet.name).join(" ").replace(/\s+/g, " ").trim() || "Sheet " + (this.si + 1);
        this.job.outline.push({ title: name, level: 1, page: this.job.pages.length, y: MARGIN });
        this.text(this.type.fit(name, true, false, USABLE_W / HEAD_SIZE),
            { b: true }, HEAD_SIZE, MARGIN, MARGIN + HEAD_H / 2 + 0.3 * HEAD_SIZE);
        this.y = this.gridTop = MARGIN + HEAD_H + HEAD_GAP;

        this.ri = 0;
        this.rows = sheet.rows || [];
        this.columns();
    };
    /* columns: the widths the sheet has, wider where a value needs it, then
       scaled down together with the text when they are too wide for the page.
       A wrapped cell shows its text in the width it has. */
    Layout.prototype.columns = function () {
        var self = this;
        var widths = this.widths;
        var count = this.rows.reduce(function (n, row) { return Math.max(n, row.length); }, 0);
        for (var i = 0; i < count; i++) widths.push(this.sheet.colW && this.sheet.colW[i] > 0 ? this.sheet.colW[i] : DEF_COLW);
        var limits = widths.map(function (w) {
            return Math.max(w, Math.min(w * GROW_MAX, USABLE_W * GROW_PAGE));
        });
        this.rows.forEach(function (row) {
            row.forEach(function (cell, c) {
                if (!cell || !cell.t || cell.wrap || widths[c] >= limits[c]) return;
                linesIn(cell.t).forEach(function (t) {
                    var need = self.type.width(t, !!cell.b, !!cell.i) * FONT + PAD_X;
                    if (need > widths[c]) widths[c] = Math.min(need, limits[c]);
                });
            });
        });
        var total = widths.reduce(function (a, b) { return a + b; }, 0);
        this.scale = total > USABLE_W ? USABLE_W / total : 1;
        for (var k = 0; k < widths.length; k++) widths[k] *= this.scale;
        this.tableW = total * this.scale;
        this.padX = PAD_X * this.scale;
        this.padY = PAD_Y * this.scale;
        this.font = Math.max(FONT * this.scale, FONT_MIN);
    };
    // the height n lines of text need
    Layout.prototype.heightOf = function (n) {
        return this.font * (1 + (n - 1) * LEADING) + this.padY;
    };
    Layout.prototype.row = function (row, rowH) {
        var self = this;
        var count = 1;
        var cells = this.widths.map(function (w, c) {
            var cell = row[c];
            if (!cell || !cell.t) return { cell: cell, lines: [] };
            var max = (w - self.padX) / self.font;
            var lines = linesIn(cell.t);
            if (cell.wrap) {
                lines = [].concat.apply([], lines.map(function (t) {
                    return self.type.wrap(t, !!cell.b, !!cell.i, max);
                }));
            }
            count = Math.max(count, lines.length);
            return {
                cell: cell,
                lines: lines.map(function (t) { return self.type.fit(t, !!cell.b, !!cell.i, max); })
            };
        });
        var room = BOTTOM - MARGIN;
        var h = Math.max((rowH > 0 ? rowH : DEF_ROWH) * this.scale, this.heightOf(count));
        if (this.heightOf(count) <= room) {
            h = Math.min(h, room);
            if (this.y + h > BOTTOM) this.newPage();
            this.band(cells, 0, count, h, false);
            return;
        }
        // more lines than a page holds: they go on over as many as it takes
        for (var from = 0; from < count;) {
            var n = Math.floor(((BOTTOM - this.y - this.padY) / this.font - 1) / LEADING) + 1;
            if (n < 1) {
                this.newPage();
                continue;
            }
            n = Math.min(n, count - from);
            this.band(cells, from, n, this.heightOf(n), true);
            from += n;
        }
    };
    // band draws n lines of a row's cells, from line "from" on, h high
    Layout.prototype.band = function (cells, from, n, h, cut) {
        var self = this;
        var x = MARGIN, y = this.y, p = this.page, last = null;
        cells.forEach(function (it, c) {
            var w = self.widths[c], cell = it.cell;
            var bg = cell && cell.bg ? rgbOf(cell.bg) : null;
            if (!bg) last = null;
            else if (last && last.bg === cell.bg) last.op[3] += w;
            else {
                last = { bg: cell.bg, op: ["rect", x, y, w, h, bg, 1] };
                p.fills.push(last.op);
            }
            var lines = it.lines.slice(from, from + n);
            var va = cut ? "t" : (cell && cell.va) || (cell && cell.wrap ? "t" : "m");
            var blockH = self.font * (1 + (lines.length - 1) * LEADING);
            var top = va === "t" ? y + self.padY / 2 : va === "b" ? y + h - self.padY / 2 - blockH : y + (h - blockH) / 2;
            lines.forEach(function (t, i) {
                if (!t.trim()) return;
                var free = w - self.padX - self.type.width(t, !!cell.b, !!cell.i) * self.font;
                var dx = cell.al === "r" ? free : cell.al === "c" ? free / 2 : 0;
                self.text(t, cell, self.font, x + self.padX / 2 + dx, top + (0.8 + i * LEADING) * self.font);
            });
            x += w;
        });
        this.y += h;
        p.grid.push(["rect", MARGIN - LINE / 2, this.y - LINE / 2, this.tableW + LINE, LINE, GRID, 1]);
    };
    // text puts one line on the page, from x on
    Layout.prototype.text = function (text, cell, size, x, baseline) {
        var self = this;
        var bold = !!cell.b, italic = !!cell.i;
        var css = C.parseColor(cell.fc) ? cell.fc : INK;
        var col = rgbOf(css);
        var x0 = x;
        this.type.pieces(text, bold, italic).forEach(function (pc) {
            if (pc.face === null) {
                self.picture(pc, bold, italic, css, size, x, baseline);
            } else if (pc.text.trim()) {
                var font = "s:Helvetica:" + (bold ? 1 : 0) + ":" + (italic ? 1 : 0), syn = null;
                if (pc.face) {
                    var face = OfficeFonts.faceFor(pc.face, bold, italic);
                    font = "f:" + absUrl(face.url);
                    if (face.synthBold || face.synthItalic) {
                        syn = C.synthStyle(face.family, bold ? 700 : 400, italic, size, pc.text, face.synthBold, face.synthItalic);
                    }
                }
                self.page.texts.push(["text", x, baseline, size, col, 0,
                    [[pc.text, font, syn ? syn.bold : 0, syn ? syn.skew : 0, 1]], null, 0]);
            }
            x += pc.w * size;
        });
        if (cell.u) this.page.texts.push(["rect", x0, baseline + size * 0.11, x - x0, Math.max(0.7, size * 0.06), col, 1]);
    };
    Layout.prototype.picture = function (pc, bold, italic, css, size, x, baseline) {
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
        if (p) this.page.texts.push(["image", p.id, x + p.x, baseline - up + p.y, p.w, p.h, null]);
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
