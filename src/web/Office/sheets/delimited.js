/*
    ArozOS Office Sheets - delimited text (.csv / .tsv)
    ===================================================

    The parser, and the check for a .csv that is tab separated inside: some
    programs (EasyEDA's BOM export for one) write tabs and still name the
    file .csv. Pure functions with no DOM, so test_delimited.js runs them
    under Node.
*/
var SheetsDelimited = (function () {
    "use strict";

    var SAMPLE_CHARS = 65536;   // how much of a file the check reads
    var STEADY_SHARE = 0.8;     // rows that must agree on the column count

    /* State-machine parser: quoted fields, embedded delimiters/newlines,
       doubled quotes, CRLF and a UTF-8 BOM. */
    function parse(text, delim) {
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        var rows = [], row = [], field = "", inQ = false;
        var i = 0, n = text.length;
        while (i < n) {
            var ch = text.charAt(i);
            if (inQ) {
                if (ch === '"') {
                    if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
                    inQ = false; i++; continue;
                }
                field += ch; i++; continue;
            }
            if (ch === '"' && field === "") { inQ = true; i++; continue; }
            if (ch === delim) { row.push(field); field = ""; i++; continue; }
            if (ch === "\r") { i++; continue; }
            if (ch === "\n") { row.push(field); field = ""; rows.push(row); row = []; i++; continue; }
            field += ch; i++;
        }
        if (field !== "" || row.length) { row.push(field); rows.push(row); }
        return rows;
    }

    // how well the text reads as a table with this delimiter: the columns of
    // its first row, and whether (nearly) every row has the same number
    function shape(text, delim, truncated) {
        var rows = parse(text, delim);
        if (truncated && rows.length > 1) rows.pop();   // cut mid-row
        var first = 0, total = 0, best = 0, width = 0, counts = {};
        rows.forEach(function (row) {
            if (row.length === 1 && row[0].trim() === "") return;
            var w = row.length;
            if (!total) first = w;
            total++;
            counts[w] = (counts[w] || 0) + 1;
            if (counts[w] > best) { best = counts[w]; width = w; }
        });
        return { first: first, steady: width > 1 && best >= total * STEADY_SHARE };
    }

    /*
        Is this text tab separated rather than comma separated? Tabs have to
        make a regular table. Commas inside the cells ("C1,C2") usually do
        not; when they happen to ("1,5" in every row), the first row decides,
        because a header rarely holds the other delimiter.
    */
    function looksTabbed(text) {
        text = String(text || "");
        var truncated = text.length > SAMPLE_CHARS;
        var sample = truncated ? text.substring(0, SAMPLE_CHARS) : text;
        if (sample.indexOf("\t") < 0) return false;
        var tab = shape(sample, "\t", truncated);
        if (!tab.steady) return false;
        var comma = shape(sample, ",", truncated);
        return !comma.steady || tab.first > comma.first;
    }

    return { parse: parse, looksTabbed: looksTabbed };
})();

if (typeof module !== "undefined" && module.exports) {
    module.exports = SheetsDelimited;
}
