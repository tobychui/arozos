/*
    Terminal: full-screen drawing for nano and the pager

        TermScreen.cells(line, opts)    a line as screen cells
            opts.tabSize (8), opts.raw (keep SGR colour codes, drop other
            escapes), opts.startCol (column the line starts at, for tabs)
            cell: {t: text drawn, w: columns, i: index in line, p: index in
                   the plain text (raw: without the escapes), c: column,
                   sgr: colour codes in effect (raw), ctrl: shown as ^X}
        TermScreen.plain(line, raw)     the text that searching looks at
        TermScreen.row(cells, from, width, styleOf)
                                        cells from column "from" as one
            row of at most width columns: {text, width}; styleOf(cell)
            returns extra SGR codes ("7" reverse) or ""
        new TermScreen(host)            draws frames, rewriting only the rows
            that changed: screen.draw(rows, cursor) with rows a list of
            {text, width} (or plain strings) and cursor {row, col} or null;
            screen.invalidate() redraws everything next time
*/
(function (root) {
    "use strict";

    var W = root.TermWidth || (typeof require === "function" ? require("./wcwidth.js") : null);
    var ESC = "\x1b";
    var SGR = /^\x1b\[([0-9;:]*)m/;

    function spaces(n) { return n > 0 ? new Array(n + 1).join(" ") : ""; }

    function cells(line, opts) {
        opts = opts || {};
        var tab = opts.tabSize || 8, raw = !!opts.raw, out = [], col = opts.startCol || 0, sgr = "", p = 0;
        var i = 0, n = line.length;
        while (i < n) {
            var ch = line.charAt(i), cp = line.charCodeAt(i), len = 1;
            if (raw && ch === ESC) {
                var m = SGR.exec(line.substring(i, i + 64));
                if (m) {
                    sgr = m[1] === "" || m[1] === "0" ? "" : sgr + m[0];
                    i += m[0].length;
                    continue;
                }
                W.ANSI.lastIndex = 0;
                var any = W.ANSI.exec(line.substring(i, i + 256));
                if (any && any.index === 0) { i += any[0].length; continue; }
            }
            if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < n) {
                var lo = line.charCodeAt(i + 1);
                if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); len = 2; }
            }
            var cell;
            if (ch === "\t") {
                var tw = tab - (col % tab);
                cell = {t: spaces(tw), w: tw};
            } else if (cp < 32 || cp === 127) {
                cell = {t: "^" + (cp === 127 ? "?" : String.fromCharCode(cp + 64)), w: 2, ctrl: true};
            } else if (cp >= 0x80 && cp < 0xA0) {
                cell = {t: "?", w: 1, ctrl: true};
            } else {
                var w = W.char(cp);
                if (w === 0 && out.length && !out[out.length - 1].ctrl) {
                    // a combining mark joins the character before it
                    out[out.length - 1].t += line.substring(i, i + len);
                    i += len;
                    p += len;
                    continue;
                }
                cell = w === 0 ? {t: " ", w: 1} : {t: line.substring(i, i + len), w: w};
            }
            cell.i = i;
            cell.p = p;
            cell.c = col;
            cell.sgr = sgr;
            out.push(cell);
            col += cell.w;
            i += len;
            p += len;
        }
        return out;
    }

    function plain(line, raw) { return raw ? line.replace(W.ANSI, "") : line; }

    // One screen row from the cells starting at column "from".
    function row(list, from, width, styleOf) {
        var text = "", used = 0, cur = "", k = 0;
        while (k < list.length && list[k].c + list[k].w <= from) k++;
        // a wide character cut by the left edge shows as spaces
        if (k < list.length && list[k].c < from) { text += spaces(list[k].c + list[k].w - from); used = list[k].c + list[k].w - from; k++; }
        for (; k < list.length; k++) {
            var cell = list[k];
            if (used + cell.w > width) break;
            var extra = styleOf ? styleOf(cell) : "";
            var style = (cell.sgr || "") + (extra ? ESC + "[" + extra + "m" : "");
            if (style !== cur) { text += ESC + "[0m" + style; cur = style; }
            text += cell.t;
            used += cell.w;
        }
        if (cur !== "") text += ESC + "[0m";
        return {text: text, width: used};
    }

    function TermScreen(host) {
        this.host = host;
        this.prev = [];
    }
    TermScreen.prototype.invalidate = function () { this.prev = []; };
    TermScreen.prototype.draw = function (rows, cursor) {
        var out = ESC + "[?25l", cols = this.host.cols();
        for (var r = 0; r < rows.length; r++) {
            var item = typeof rows[r] === "string" ? {text: rows[r], width: W.text(rows[r])} : rows[r];
            var key = item.text + "|" + cols;
            if (this.prev[r] === key) continue;
            this.prev[r] = key;
            out += ESC + "[" + (r + 1) + ";1H" + ESC + "[0m" + item.text + ESC + "[0m";
            // at the right edge the cursor waits there: clearing would erase the last cell
            if (item.width < cols) out += ESC + "[K";
        }
        this.prev.length = rows.length;
        if (cursor) out += ESC + "[" + (cursor.row + 1) + ";" + (cursor.col + 1) + "H" + ESC + "[?25h";
        this.host.write(out);
    };

    TermScreen.cells = cells;
    TermScreen.plain = plain;
    TermScreen.row = row;
    TermScreen.spaces = spaces;

    if (typeof module === "object" && module.exports) module.exports = TermScreen;
    else root.TermScreen = TermScreen;
})(this);
