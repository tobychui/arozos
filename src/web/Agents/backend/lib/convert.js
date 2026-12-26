/*
    Agents: documents in other formats

    The Office suite can read and write them, and its apps draw a PDF the way
    the document looks, with its fonts.  They do that in a browser, so the
    page of the conversation has them do it in a hidden frame
    (js/convert.js).  This list says which app takes which file; both sides
    use it.
*/

var AgentConvert = (function () {
    var APPS = {
        docs: {name: "Docs", from: ["docx", "doc", "dot", "odt", "md", "html", "htm", "txt", "pdf"], to: ["pdf", "docx", "odt", "md", "html", "txt"]},
        slides: {name: "Slides", from: ["pptx", "ppt", "pot", "pps", "odp"], to: ["pdf", "pptx", "odp"]},
        sheets: {name: "Sheets", from: ["xlsx", "xls", "xlt", "ods", "csv", "tsv"], to: ["pdf", "xlsx", "ods", "csv", "tsv"]}
    };

    function extension(path) {
        var m = /\.([a-z0-9]+)$/i.exec(String(path || ""));
        return m ? m[1].toLowerCase() : "";
    }

    // The app that opens this file, "" when none does
    function app(path) {
        var ext = extension(path);
        for (var k in APPS) if (APPS[k].from.indexOf(ext) >= 0) return k;
        return "";
    }

    // Why this cannot work, "" when it can
    function problem(path, output) {
        var a = app(path), to = extension(output), from = extension(path);
        if (!a) return "." + (from || "?") + " is not a document this can read; it reads " + Object.keys(APPS).map(function (k) { return APPS[k].from.join(", "); }).join("; ");
        if (from === to) return "path and output have the same format";
        if (APPS[a].to.indexOf(to) < 0) return "a ." + from + " file can become " + APPS[a].to.filter(function (t) { return t !== from; }).join(", ") + ", but not ." + (to || "?");
        return "";
    }

    return {APPS: APPS, app: app, problem: problem, extension: extension};
})();
