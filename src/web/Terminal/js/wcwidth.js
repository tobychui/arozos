/*
    Terminal: screen width of text

    How many columns xterm.js gives a character (its default Unicode 6
    tables, so most emoji take one): 2 for East Asian wide characters, 0
    for combining marks, zero width spaces and control characters, else 1.
    backend/shell/applets.js (charWidth) is the server copy: change both.

        TermWidth.char(codePoint)   0, 1 or 2
        TermWidth.text(string)      columns of a string, ANSI escapes skipped
        TermWidth.strip(string)     the string without ANSI escapes
        TermWidth.codePoints(s)     [{ch, cp}] one entry per character
*/
(function (root) {
    "use strict";

    var ZERO_WIDTH = [0x0300, 0x036F, 0x0483, 0x0489, 0x0591, 0x05BD, 0x05BF, 0x05C7, 0x0610, 0x061A,
                      0x064B, 0x065F, 0x0670, 0x0670, 0x06D6, 0x06ED, 0x0E31, 0x0E31, 0x0E34, 0x0E3A,
                      0x0E47, 0x0E4E, 0x1160, 0x11FF, 0x200B, 0x200F, 0x202A, 0x202E, 0x2060, 0x2064,
                      0x20D0, 0x20FF, 0x302A, 0x302F, 0x3099, 0x309A, 0xFE00, 0xFE0F, 0xFE20, 0xFE2F,
                      0xFEFF, 0xFEFF];

    function charWidth(cp) {
        if (cp < 32 || (cp >= 0x7F && cp < 0xA0)) return 0;
        if (cp < 0x300) return 1;
        for (var i = 0; i < ZERO_WIDTH.length; i += 2) {
            if (cp < ZERO_WIDTH[i]) break;
            if (cp <= ZERO_WIDTH[i + 1]) return 0;
        }
        if (cp >= 0x1100 && (cp <= 0x115F || cp === 0x2329 || cp === 0x232A ||
            (cp >= 0x2E80 && cp <= 0xA4CF && cp !== 0x303F) || (cp >= 0xAC00 && cp <= 0xD7A3) ||
            (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE10 && cp <= 0xFE19) ||
            (cp >= 0xFE30 && cp <= 0xFE6F) || (cp >= 0xFF00 && cp <= 0xFF60) ||
            (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x20000 && cp <= 0x2FFFD) ||
            (cp >= 0x30000 && cp <= 0x3FFFD))) return 2;
        return 1;
    }

    // CSI ... final, OSC ... BEL/ST, and two-character escapes
    var ANSI = /\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_78=>()][0-9A-Za-z]?)/g;

    function strip(s) { return String(s).replace(ANSI, ""); }

    function codePoints(s) {
        var out = [];
        for (var i = 0; i < s.length; i++) {
            var cp = s.charCodeAt(i), ch = s.charAt(i);
            if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.length) {
                var lo = s.charCodeAt(i + 1);
                if (lo >= 0xDC00 && lo <= 0xDFFF) {
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    ch = s.substring(i, i + 2);
                    i++;
                }
            }
            out.push({ch: ch, cp: cp});
        }
        return out;
    }

    function textWidth(s) {
        var list = codePoints(strip(s)), n = 0;
        for (var i = 0; i < list.length; i++) n += charWidth(list[i].cp);
        return n;
    }

    var api = {char: charWidth, text: textWidth, strip: strip, codePoints: codePoints, ANSI: ANSI};
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.TermWidth = api;
})(this);
