/*
    readText.js

    Reads the text in a few photos per request while Photo is open ("Find
    text in photos" in the settings, off by default). The front end calls it
    after indexing and keeps calling while `done` is false, showing the
    progress in the index chip. The reading itself is in ../textreader.agi,
    shared with the nightly scheduled task.

    Request body (JSON, all optional):
      { "action": "read" | "status",   // status only counts
        "budget": 12 }                 // seconds to read for (at most 30)

    Response (JSON):
      { available, enabled, langs, missing, read, failed, total, pending,
        withText, done, error }
      read / failed are this request's photos; total, pending and withText
      describe the whole library. done is true when nothing is left to read or
      reading cannot go on (off, no engine, a language removed: see error).
*/

var PHOTO_TEXT_LIBRARY = true;
includes("../textreader.agi");

var READ_BUDGET_DEFAULT = 12;
var READ_BUDGET_MAX = 30;
var READ_MAX_PHOTOS = 24;

function main() {
    var payload = {};
    try {
        payload = JSON.parse((typeof POST_data !== "undefined") ? POST_data : "{}") || {};
    } catch (e) {
        payload = {};
    }
    var budget = parseFloat(payload.budget);
    if (isNaN(budget) || budget <= 0) {
        budget = READ_BUDGET_DEFAULT;
    }
    budget = Math.min(budget, READ_BUDGET_MAX);

    var reply = { available: PTX_HAS_OCR, enabled: false, langs: [], missing: [], read: 0, failed: 0,
        total: 0, pending: 0, withText: 0, done: true, error: "" };

    var db = ptxOpen();
    if (db == null) {
        reply.error = "index unavailable";
        sendJSONResp(JSON.stringify(reply));
        return;
    }
    var st = ptxSettings(db);
    reply.enabled = st.enabled;
    reply.langs = st.langs;
    reply.missing = st.missing;

    if (payload.action !== "status" && st.enabled && PTX_HAS_OCR) {
        var r = ptxReadSome(db, st, budget, READ_MAX_PHOTOS);
        reply.read = r.read;
        reply.failed = r.failed;
        reply.error = r.error;
    }

    var counts = ptxCounts(db, st.langs.join("+"));
    db.close();
    reply.total = counts.total;
    reply.pending = counts.pending;
    reply.withText = counts.withText;
    reply.done = !st.enabled || !PTX_HAS_OCR || reply.error !== "" || counts.pending === 0;
    sendJSONResp(JSON.stringify(reply));
}

main();
