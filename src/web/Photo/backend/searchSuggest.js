/*
    searchSuggest.js

    Autocomplete suggestions for the Photo search box (iOS-style). Given the
    partial query the user is typing, returns a small, ranked, de-duplicated list
    of suggestions drawn from the actual contents of the per-user index:

      - When the box is empty: popular facets (top cameras, recent years,
        orientation, common file types) so there is always something to tap.
      - While typing: completions for the active (last) token — text read in
        the photos (as a text:"..." chip), matching camera
        models, lenses, folders, file names, years, file types, plus smart filter
        tokens (iso:..., f/..., shutter / size / time of day presets) when the
        user starts typing a known filter keyword. A leading "-" asks for the
        same completions as exclusions.

    Each suggestion: { type, label, value, hint }
      type  -> drives the icon on the front-end
               (camera/lens/date/type/file/folder/filter/rating/shutter/size/time/text)
      label -> what is shown to the user (the front-end translates the
               labels that are not data)
      value -> text inserted into the query box when picked
      hint  -> small right-aligned note (usually a photo count)

    Request body (JSON): { "q": "partial query" }
    Response (JSON):      { suggestions: [...], query }
*/

includes("imagedb.js");

// Presets offered for the filter keywords, as query tokens
var SHUTTER_PRESETS = [
    ["shutter:<=1/1000", "Faster than 1/1000 s"],
    ["shutter:1/1000..1/250", "1/1000 - 1/250 s"],
    ["shutter:1/250..1/30", "1/250 - 1/30 s"],
    ["shutter:1/30..1", "1/30 - 1 s"],
    ["shutter:>=1", "Long exposure (1 s or longer)"]
];
var SIZE_PRESETS = [
    ["size:<1mb", "Under 1 MB"],
    ["size:1mb..5mb", "1 - 5 MB"],
    ["size:5mb..20mb", "5 - 20 MB"],
    ["size:>20mb", "Over 20 MB"]
];
var TIME_PRESETS = [
    ["hour:5..11", "Morning", ["morning", "sunrise"]],
    ["hour:12..16", "Afternoon", ["afternoon", "noon"]],
    ["hour:17..20", "Evening", ["evening", "sunset"]],
    ["hour:21..4", "Night", ["night", "midnight"]]
];

function buildSuggestions(db, q) {
    var out = [];
    var lower = ("" + q).toLowerCase();

    function add(type, label, value, hint) {
        if (label === null || label === undefined || ("" + label).length === 0) {
            return;
        }
        out.push({ type: type, label: "" + label, value: "" + value, hint: hint || "" });
    }

    // ---- Empty box: show popular facets -------------------------------------
    if (lower.length === 0) {
        var cams = db.query("SELECT camera_model AS m, COUNT(*) AS c FROM photos" +
            " WHERE camera_model IS NOT NULL AND camera_model <> ''" +
            " GROUP BY camera_model ORDER BY c DESC LIMIT 4");
        for (var i = 0; i < cams.length; i++) {
            add("camera", cams[i].m, "model:\"" + cams[i].m + "\"", cams[i].c + " photos");
        }

        var yrs = db.query("SELECT strftime('%Y', taken_date, 'unixepoch') AS y, COUNT(*) AS c" +
            " FROM photos WHERE taken_date IS NOT NULL GROUP BY y ORDER BY y DESC LIMIT 4");
        for (var j = 0; j < yrs.length; j++) {
            add("date", yrs[j].y, yrs[j].y, yrs[j].c + " photos");
        }

        add("filter", "Landscape", "landscape", "orientation");
        add("filter", "Portrait", "portrait", "orientation");

        var exts = db.query("SELECT ext, COUNT(*) AS c FROM photos" +
            " WHERE ext IS NOT NULL AND ext <> '' GROUP BY ext ORDER BY c DESC LIMIT 3");
        for (var k = 0; k < exts.length; k++) {
            add("type", "." + exts[k].ext, "." + exts[k].ext, exts[k].c + " photos");
        }

        // Top-rated quick facet — only shown once the user has rated something.
        var topRated = db.queryRow("SELECT COUNT(*) AS c FROM photo_ratings WHERE rating >= 4");
        if (topRated && topRated.c > 0) {
            add("rating", "4★ & up", "rating:>=4", topRated.c + " photos");
        }

        // Photos with text in them, once some text has been read
        var withText = db.queryRow("SELECT COUNT(*) AS c FROM photo_text JOIN photos ON photos.filepath = photo_text.filepath" +
            " WHERE photo_text.text_lc <> ''");
        if (withText && withText.c > 0) {
            add("text", "Contains text", "has:text", withText.c + " photos");
        }
        return out;
    }

    // ---- Typing: complete the active (last) token ---------------------------
    var parts = ("" + q).split(/\s+/);
    var lastToken = parts[parts.length - 1].toLowerCase();
    var prefix = parts.slice(0, parts.length - 1).join(" ");

    // "-word": the same completions, inserted as exclusions
    var neg = false;
    if (lastToken.length > 1 && lastToken.charAt(0) === "-") {
        neg = true;
        lastToken = lastToken.substring(1);
    }

    function withPrefix(tok) {
        return (prefix ? prefix + " " : "") + (neg ? "-" : "") + tok;
    }

    var like = "%" + lastToken + "%";
    var a, list;

    // Text read in the photos: offered as a text:"..." chip first, since a
    // plain word may also hit file names and cameras. One CJK character is
    // already a word; Latin text needs two letters.
    var textTerm = lastToken.replace(/^text:/, "").replace(/"/g, "");
    if (textTerm.length >= 2 || (textTerm.length === 1 && textTerm.charCodeAt(0) > 0x2e7f)) {
        var tc = db.queryRow("SELECT COUNT(*) AS c FROM photo_text JOIN photos ON photos.filepath = photo_text.filepath" +
            " WHERE photo_text.text_lc LIKE ?", ["%" + textTerm + "%"]);
        if (tc && tc.c > 0) {
            add("text", textTerm, withPrefix("text:\"" + textTerm + "\""), tc.c + " photos");
        }
    }
    if (lastToken.length >= 2 && ("has:text".indexOf(lastToken) === 0 || "text".indexOf(lastToken) === 0)) {
        var ht = db.queryRow("SELECT COUNT(*) AS c FROM photo_text JOIN photos ON photos.filepath = photo_text.filepath" +
            " WHERE photo_text.text_lc <> ''");
        if (ht && ht.c > 0) {
            add("text", "Contains text", withPrefix("has:text"), ht.c + " photos");
        }
    }

    // Smart filter-keyword completions.
    if (lastToken.indexOf("iso") === 0) {
        list = db.query("SELECT DISTINCT iso FROM photos WHERE iso IS NOT NULL ORDER BY iso LIMIT 6");
        for (a = 0; a < list.length; a++) {
            add("filter", "ISO " + list[a].iso, withPrefix("iso:" + list[a].iso), "");
        }
    }
    if (/^f\/?\d*\.?\d*$/.test(lastToken)) {
        list = db.query("SELECT DISTINCT aperture FROM photos WHERE aperture IS NOT NULL ORDER BY aperture LIMIT 6");
        for (a = 0; a < list.length; a++) {
            var av = Math.round(list[a].aperture * 10) / 10;
            add("filter", "f/" + av, withPrefix("f/" + av), "");
        }
    }
    // Star-rating completions: "rating", "star(s)" or a run of asterisks.
    if (lastToken.indexOf("rating") === 0 || lastToken.indexOf("star") === 0 || /^\*+$/.test(lastToken)) {
        for (var rs = 5; rs >= 1; rs--) {
            var rc = db.queryRow("SELECT COUNT(*) AS c FROM photo_ratings WHERE rating >= ?", [rs]);
            add("rating", rs + "★ & up", withPrefix("rating:>=" + rs), (rc && rc.c ? rc.c + " photos" : ""));
        }
    }
    // Shutter speed presets: "shutter", "exposure", "long", "fast".
    if (lastToken.length >= 2 && ("shutter".indexOf(lastToken) === 0 || "exposure".indexOf(lastToken) === 0 ||
            lastToken.indexOf("shutter") === 0 || lastToken === "long" || lastToken === "fast")) {
        for (a = 0; a < SHUTTER_PRESETS.length; a++) {
            add("shutter", SHUTTER_PRESETS[a][1], withPrefix(SHUTTER_PRESETS[a][0]), "");
        }
    }
    // File size presets.
    if (lastToken.length >= 2 && ("size".indexOf(lastToken) === 0 || lastToken.indexOf("size") === 0)) {
        for (a = 0; a < SIZE_PRESETS.length; a++) {
            add("size", SIZE_PRESETS[a][1], withPrefix(SIZE_PRESETS[a][0]), "");
        }
    }
    // Time of day presets ("night", "morning", "hour", "time").
    for (a = 0; a < TIME_PRESETS.length; a++) {
        var words = TIME_PRESETS[a][2];
        var hit = lastToken.length >= 3 && ("hour".indexOf(lastToken) === 0 || "time".indexOf(lastToken) === 0);
        for (var wi = 0; wi < words.length && !hit; wi++) {
            hit = lastToken.length >= 3 && words[wi].indexOf(lastToken) === 0;
        }
        if (hit) {
            add("time", TIME_PRESETS[a][1], withPrefix(TIME_PRESETS[a][0]), "");
        }
    }

    // Camera models.
    list = db.query("SELECT camera_model AS m, COUNT(*) AS c FROM photos" +
        " WHERE LOWER(IFNULL(camera_model,'')) LIKE ?" +
        " GROUP BY camera_model ORDER BY c DESC LIMIT 4", [like]);
    for (a = 0; a < list.length; a++) {
        add("camera", list[a].m, withPrefix("model:\"" + list[a].m + "\""), list[a].c + " photos");
    }

    // Lenses.
    list = db.query("SELECT lens_model AS l, COUNT(*) AS c FROM photos" +
        " WHERE LOWER(IFNULL(lens_model,'')) LIKE ?" +
        " GROUP BY lens_model ORDER BY c DESC LIMIT 3", [like]);
    for (a = 0; a < list.length; a++) {
        add("lens", list[a].l, withPrefix("lens:\"" + list[a].l + "\""), list[a].c + " photos");
    }

    // Folders whose own name contains the token (with what is below them).
    if (lastToken.length >= 2) {
        list = db.query("SELECT folder AS f, COUNT(*) AS c FROM photos" +
            " WHERE LOWER(folder) LIKE ? GROUP BY folder ORDER BY c DESC LIMIT 40", [like]);
        var folderSeen = 0;
        for (a = 0; a < list.length && folderSeen < 3; a++) {
            var fname = ("" + list[a].f).split("/").pop();
            if (fname.toLowerCase().indexOf(lastToken) >= 0) {
                add("folder", fname, withPrefix("folder:\"" + list[a].f + "\""), list[a].c + " photos");
                folderSeen++;
            }
        }
    }

    // File names.
    list = db.query("SELECT filename FROM photos WHERE filename_lc LIKE ?" +
        " ORDER BY filename_lc LIMIT 6", [like]);
    for (a = 0; a < list.length; a++) {
        add("file", list[a].filename, withPrefix(list[a].filename), "file name");
    }

    // Years.
    if (/^\d{1,4}$/.test(lastToken)) {
        list = db.query("SELECT strftime('%Y', taken_date, 'unixepoch') AS y, COUNT(*) AS c" +
            " FROM photos WHERE taken_date IS NOT NULL GROUP BY y HAVING y LIKE ?" +
            " ORDER BY y DESC LIMIT 4", [lastToken + "%"]);
        for (a = 0; a < list.length; a++) {
            add("date", list[a].y, withPrefix(list[a].y), list[a].c + " photos");
        }
    }

    // Months (match by name prefix; the filter matches that month across all years).
    if (/^[a-z]+$/.test(lastToken)) {
        var MN = ["January", "February", "March", "April", "May", "June",
            "July", "August", "September", "October", "November", "December"];
        for (a = 0; a < MN.length; a++) {
            if (MN[a].toLowerCase().indexOf(lastToken) === 0) {
                var mc = db.queryRow("SELECT COUNT(*) AS c FROM photos WHERE taken_date IS NOT NULL" +
                    " AND CAST(strftime('%m', taken_date, 'unixepoch') AS INTEGER) = ?", [a + 1]);
                add("date", MN[a], withPrefix("month:" + (a + 1)), (mc && mc.c ? mc.c + " photos" : ""));
            }
        }
    }

    // File types.
    if (lastToken.charAt(0) === "." || lastToken.length <= 4) {
        var ex = lastToken.replace(/^\./, "");
        list = db.query("SELECT ext, COUNT(*) AS c FROM photos WHERE ext LIKE ?" +
            " GROUP BY ext ORDER BY c DESC LIMIT 3", [ex + "%"]);
        for (a = 0; a < list.length; a++) {
            add("type", "." + list[a].ext, withPrefix("." + list[a].ext), list[a].c + " photos");
        }
    }

    // De-duplicate by inserted value and cap the list length.
    var seen = {};
    var dedup = [];
    for (var d = 0; d < out.length; d++) {
        if (!seen[out[d].value]) {
            seen[out[d].value] = true;
            dedup.push(out[d]);
        }
    }
    return dedup.slice(0, 12);
}

function main() {
    var rawBody = (typeof POST_data !== "undefined") ? POST_data : "{}";
    var payload = {};
    try {
        payload = JSON.parse(rawBody) || {};
    } catch (e) {
        payload = {};
    }
    var q = payload.q || "";

    var db = openIndexDB();
    if (db == null) {
        sendJSONResp(JSON.stringify({ suggestions: [], query: q }));
        return;
    }

    var suggestions = buildSuggestions(db, q);
    db.close();

    sendJSONResp(JSON.stringify({ suggestions: suggestions, query: q }));
}

main();
