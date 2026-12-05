/*
    searchPhotos.js

    Search the per-user photo index. Accepts an iOS-style free-text query and/or
    a structured filter object, and returns matching photos. Search covers — but
    is not limited to — file name, folder, resolution, shooting parameters
    (camera, lens, ISO, aperture, shutter, focal length), the date and hour a
    photo was taken, its file size, its file modification date and the text
    read in it ("Find text in photos", see ../textreader.agi).

    Request body (JSON, all optional):
      {
        "q": "canon iso:1600 f/2.8 2023 landscape",  // free-text query
        "filters": { ... },                          // structured overrides
        "folder": "user:/Photo/Trip",                // only this folder + below
        "sort": "taken_desc",                        // see buildOrderBy()
        "limit": 1000,
        "offset": 0
      }

    Response (JSON):
      { results: [ {filepath, filesize, ...} ], total, limit, offset, query }

    Each result carries `filepath` and `filesize`, so the existing Photo grid /
    viewer renders them with no further changes.

    Free-text query tokens (combine freely, all AND-ed together; several values
    of one filter, like two cameras, are OR-ed):
      canon              free text -> file name / camera / lens / make / folder
                         and the text read in the photo
      text:"exit 3"      only the text read in the photo (each text: must match)
      has:text           photos with text read in them (-has:text: without)
      name:beach         file name contains
      model:"EOS R5"     camera model
      make:sony          camera make
      lens:50            lens model contains
      iso:1600           ISO equals (or 800-3200, >800, <1600)
      f/2.8  aperture:2  aperture (or 1.4-2.8)
      focal:50  50mm     focal length mm (or 24-70)
      shutter:<=1/1000   exposure time (1/250..1/30, >=1 for long exposures)
      mp:24  mp:>20      megapixels
      width:>4000        pixel width   (also w:)
      height:>3000       pixel height  (also h:)
      size:>5mb          file size (kb / mb / gb; MB when no unit)
      landscape          orientation (portrait / square)
      .jpg  raw          file type / RAW group (type:jpg,heic,raw)
      in:trip            folder path contains; folder:"user:/Photo/Trip" is
                         that folder and every folder below it
      2023  year:2023    taken in year
      taken:2023-01..2023-06   taken date range  (before:/after: also work)
      hour:22..4         hour of the day taken (camera clock, wraps midnight)
      modified:>2024-01-01     file modified date
      rating:>=4  rating:5  rating:3-5   user star rating (0 = unrated)
      -token             leave out what the token matches (-raw, -in:screenshots)
*/

includes("imagedb.js");

function main() {
    var rawBody = (typeof POST_data !== "undefined") ? POST_data : "{}";
    var payload = {};
    try {
        payload = JSON.parse(rawBody) || {};
    } catch (e) {
        payload = {};
    }

    var q = payload.q || "";
    var filters = payload.filters || {};
    var sort = payload.sort || "taken_desc";

    var limit = parseInt(payload.limit);
    if (isNaN(limit) || limit <= 0) {
        limit = 500;
    }
    if (limit > 5000) {
        limit = 5000;
    }
    var offset = parseInt(payload.offset);
    if (isNaN(offset) || offset < 0) {
        offset = 0;
    }

    var db = openIndexDB();
    if (db == null) {
        sendJSONResp(JSON.stringify({ error: "index unavailable", results: [], total: 0 }));
        return;
    }

    var filter = parseSearchQuery(q);
    applyExplicitFilters(filter, filters);
    if (payload.folder) {
        // "This folder" scope of the filter panel
        filter.folder.push("" + payload.folder);
    }

    var w = buildWhere(filter);
    var orderBy = buildOrderBy(sort);

    // The ratings (a `rating:` filter, and every result carries its stars, 0 =
    // unrated) and the text read in the photos are LEFT JOINed (PHOTO_FROM).
    var from = PHOTO_FROM;

    var countRow = db.queryRow("SELECT COUNT(*) AS c " + from + " WHERE " + w.clause, w.args);
    var total = countRow ? countRow.c : 0;

    var rows = db.query(
        "SELECT photos.filepath AS filepath, filename, filesize, ext, width, height, megapixels, orientation," +
        " taken_date, modified_date, camera_make, camera_model, lens_model, focal_length," +
        " aperture, shutter, shutter_label, iso, has_exif," +
        " IFNULL(photo_ratings.rating, 0) AS rating " + from + " WHERE " + w.clause +
        " ORDER BY " + orderBy + " LIMIT ? OFFSET ?",
        w.args.concat([limit, offset])
    );
    db.close();

    sendJSONResp(JSON.stringify({
        results: rows,
        total: total,
        limit: limit,
        offset: offset,
        query: q
    }));
}

main();
