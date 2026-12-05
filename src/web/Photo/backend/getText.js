/*
    getText.js

    The text read in one photo ("Find text in photos"), for the labels at the
    bottom of the viewer's info panel. Only reads the index; nothing is
    recognized here (see backend/readText.js and ../textreader.agi).

    Request body (JSON):
      { "filepath": "user:/Photo/sign.jpg" }

    Response (JSON):
      { enabled,      // reading is on for this user
        state,        // "read", "unreadable" (the picture could not be
                      // opened), "pending" (not read yet, or changed since)
                      // or "none" (reading is off and nothing was read)
        lines,        // the text, one entry per line, empty when none found
        langs,        // languages it was read with, e.g. ["eng", "chi_tra"]
        confidence,   // mean word confidence 0-100
        readAt }      // unix seconds
      A photo read before it changed, or with other languages, keeps its
      old text (that is what the search finds) with state "pending".
*/

var PHOTO_TEXT_LIBRARY = true;
includes("../textreader.agi");

function main() {
    var payload = {};
    try {
        payload = JSON.parse((typeof POST_data !== "undefined") ? POST_data : "{}") || {};
    } catch (e) {
        payload = {};
    }
    var reply = { enabled: false, state: "none", lines: [], langs: [], confidence: 0, readAt: 0 };
    var filepath = "" + (payload.filepath || "");
    if (filepath === "") {
        sendJSONResp(JSON.stringify(reply));
        return;
    }

    var db = ptxOpen();
    if (db == null) {
        sendJSONResp(JSON.stringify(reply));
        return;
    }
    var st = ptxSettings(db);
    reply.enabled = st.enabled;
    var row = null;
    try {
        row = db.queryRow(
            "SELECT photo_text.text_state AS state, photo_text.text_body AS body, photo_text.text_langs AS langs," +
            " photo_text.text_conf AS conf, photo_text.text_read_at AS readAt, photo_text.text_mtime AS textMtime," +
            " photos.modified_date AS mtime" +
            " FROM photo_text LEFT JOIN photos ON photos.filepath = photo_text.filepath" +
            " WHERE photo_text.filepath = ?", [filepath]);
    } catch (e) {
        row = null; // no photos table yet: nothing indexed
    }
    db.close();

    if (!row) {
        reply.state = st.enabled ? "pending" : "none";
        sendJSONResp(JSON.stringify(reply));
        return;
    }

    var seen = {};
    var lines = ("" + (row.body || "")).split("\n");
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].replace(/\s+/g, " ").trim();
        if (line !== "" && !seen[line]) {
            seen[line] = true;
            reply.lines.push(line);
        }
    }
    reply.langs = ptxParseLangs(row.langs || "");
    reply.confidence = row.conf || 0;
    reply.readAt = row.readAt || 0;
    var changed = (row.textMtime === null ? -1 : row.textMtime) !== (row.mtime === null || row.mtime === undefined ? -1 : row.mtime);
    if (st.enabled && (changed || (row.langs || "") !== st.langs.join("+"))) {
        reply.state = "pending";
    } else {
        reply.state = row.state === 1 ? "unreadable" : "read";
    }
    sendJSONResp(JSON.stringify(reply));
}

main();
