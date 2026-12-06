# Photo

The gallery (`index.html`) and the photo viewer / editor (`embedded.html`,
see `embedded/README.md`).

## Gallery front end

| File | What it holds |
|------|---------------|
| `photo.js` | `photoListObject()`, the Alpine component: folders, search, the top right menus, settings dialog, indexing; also loading the photo of the full screen viewer (`showPhoto`), its info panel and Arozcast |
| `viewer.js` | `PhotoViewer`: the full screen viewer's placement, zoom and pan, side arrows and thumbnail strip |
| `layout.js` | Zoom steps, timeline sections (Day / Month / Year), waterfall column dealing, `PhotoPreviews` (loads waterfall previews for cards near the viewport) |
| `filters.js` | The Sort & filter panel: each control owns a *slot* and writes one search chip |
| `search.js` | Chip parsing and labels, suggestion icons, `aoPhotoBackend()` |
| `i18n.js`, `locale/photo.json` | `T()` and the six languages |

The top right of the gallery has two buttons: **Sort & filter** (sort order,
"Look in" this folder or all photos, rating, date range, camera, lens, file
type, orientation, "Contains text" once text has been read, and under *Camera settings & file details* ISO, aperture,
focal length, megapixels, shutter speed, time of day, file size), **View**
(timeline Off / Day / Month / Year, layout Grid / Waterfall, a 5 step zoom;
Ctrl / ⌘ + wheel zooms too). **Settings** is the button at the bottom of the
sidebar. The sidebar is resized by dragging its right edge (160 to 420 px,
never more than 45 % of the window; double click or Enter restores 210 px,
arrow keys step it). View choices and the sidebar width are kept in
`localStorage` (`ao-photo-view`).

- The search chips are the single description of a search. A panel control
  writes a chip with a `slot`; removing that chip clears the control. Typed
  chips have no slot. Everything goes to `backend/searchPhotos.js`, whose
  header lists the query syntax (including `-token` exclusions).
- The timeline orders by the date taken. EXIF times are the camera clock,
  stored by the index as if UTC, so they are read back in UTC; file times are
  real instants and read in local time (`photoImageDate`).
- Section keys must stay unique: a list that is not in date order would bring
  a month back, and duplicate `x-for` keys break Alpine. `setTimeline` sorts
  before grouping and `groupedImages` suffixes repeats.

## Full screen viewer

Clicking a photo opens the viewer over the gallery: the photo on the left,
the info panel on the right (Download and Cast at its top). It looks and
behaves like the embedded viewer (`embedded/js/viewer.js`); keep the two in
step.

- **Moving** goes through the gallery's whole list (`allImages`, the folder
  or the search results), not just the rendered cards: the round side
  arrows (shown while the mouse is over the photo, hidden on touch
  screens), the arrow keys, a swipe or drag, and the thumbnail strip at the
  bottom. Clicking a thumbnail opens it; scrolling the strip (a mouse wheel
  scrolls it sideways) opens the photo under its middle.
- **Zoom** works as in the embedded viewer: the photo is placed with a
  transform in CSS pixels, fitted to the stage but never enlarged above
  100 %. The wheel or a pinch zooms at the pointer (up to 6 x the fit),
  a double click toggles between fit and 100 % (2.5 x for small photos),
  dragging pans a zoomed photo; `+` / `-` / `0` zoom from the keyboard and
  Escape fits a zoomed photo before it closes the viewer.
- **Loading**: the card's thumbnail or waterfall preview stands in, laid
  out in the box the photo will take when the index knows its size; JPEG
  and PNG over 5 MB show a compressed copy from `backend/getCompressedImg.js`
  first. The photo replaces it once its `load` fired.

## Waterfall previews

System thumbnails are 480 px square crops, so the waterfall cannot use them.
`backend/previews.js` (with `previewlib.js`) draws upright, uncropped previews
(720 x 2160 at most) with the AGI `imagelib.renderPreview`, which reads JPEG,
PNG, WebP, GIF, HEIC and RAW and applies the EXIF orientation. The core
thumbnail code is not involved.

Where they are kept is a per user setting (Settings dialog, stored in
`index_meta` of the index database, which survives an index rebuild):

- **realtime** (default): drawn on every request and sent as a data URL;
  nothing stored. The blurred square thumbnail stands in until it loads
- **appdata**: `user:/.appdata/photo/previews/<hh>/<hash>.jpg`
- **custom**: the same layout inside a folder the user picks; it must be
  writable and outside the Photo library roots, and only files named like
  previews are ever deleted from it

A preview is drawn again when the photo is newer than it. The front end asks
`previews.js` for cached ones first (`generate: false`, up to 200 at a time),
then has the missing ones drawn a few per request, two requests at a time,
showing the square thumbnail until each arrives. The card shape comes from
the index (`width` / `height`, which follow the EXIF orientation since index
schema 2) and is corrected when a preview reports its real size.

## Text in photos

"Find text in photos" in the Settings dialog (off by default) reads the
words in photos with the AGI `ocr` library (`mod/ocr`, see its README) so
the search finds signs, screenshots, receipts and documents.

- **Settings** (in `index_meta`): `text_enabled` and `text_langs`, the
  languages to read with (at most four, `eng+chi_tra`). The first time it is
  turned on, the front end picks English plus the page's language when the
  server has it (`photoDefaultTextLangs`). Only languages the server has can
  be chosen; when an administrator removes one, reading stops and the dialog
  asks the user to choose again.
- **The text** is kept in the `photo_text` table of the index, one row per
  photo: the text (`text_body`), a lower case copy with white space folded
  that the search matches (`text_lc`), the confidence, and the `modified_date`
  and languages it was read with. A photo is read again when it changes or
  the languages change. Words under 60 % confidence, lone Latin letters,
  words made only of symbols (`|`, `…`) and lines left with one non CJK
  character are dropped (`ptxCleanText`). When what is left does not read
  like words (fewer than 3 letters in alphabet words and fewer than 2 CJK
  characters, so a lone page number "175" too) the photo gets no text and
  counts as "no text found". Changing the filter means bumping
  `PTX_FILTER_VERSION`: `ptxOpen` then cleans the stored text again once,
  without reading the photos. A photo that cannot be opened is stored with
  `text_state` 1 and no text, so it is not retried until it changes.
  "Forget the text" empties the table; an index rebuild keeps it, and the
  index prunes rows of photos that are gone.
- **While Photo is open**, after indexing, the front end calls
  `backend/readText.js` again and again; each call reads newest first for
  about 12 seconds (at most 24 photos). The index chip shows "Reading text…
  N photos to go".
- **At night**, if the user ticks "Keep reading new photos at night", the
  front end registers a scheduled task through the scheduler permission
  dialog (`ao_module_requestSchedulerPermission`). It runs `textreader.agi`
  every hour as the user; between 1:00 and 6:00 by the server's clock it
  reads for four minutes (scheduled scripts are stopped after five), at
  other hours it does nothing. The task is named `PhotoText_<username>`
  (task names are unique across users and at most 32 bytes, so long or
  non-ASCII names use a hash), and turning reading off removes it.
- **`textreader.agi`** holds all of the reading and sits in the app folder,
  not in `backend/`, because the scheduler only runs a plain file name inside
  the app folder. Scripts the scheduler runs cannot use `includes()`, so it
  is self contained: `readText.js` and `photoSettings.js` set
  `PHOTO_TEXT_LIBRARY` and include it as a library, and run on their own it
  does the nightly reading. `photo_text` is also created by
  `ensureSchema()` in `imagedb.js`, because every search joins it: keep the
  two definitions in step.
- **In the viewer**, the bottom of the info panel has a small "Show the
  text read in this photo (N)" toggle, folded by default because the
  recognition is often rough. Unfolded, it lists the text one label per
  line (the first 30, then a "+N more" button) with the languages it was
  read in, from `backend/getText.js`; it stays unfolded while browsing
  until the user folds it, but is not saved.
  It says so when no text was found, the photo could not be read, or it was
  not read yet; the section is hidden while reading is off and nothing was
  read.
- **Search**: plain words match the text as well as file names, cameras,
  lenses and folders. `text:"exit 3"` matches only the text (several
  `text:` chips must all match), `has:text` keeps photos with text and
  `-has:text` those without. Typing suggests a `text:"…"` chip with its photo count (two
  letters, or one CJK character).

## Backend scripts (`backend/`)

| Script | Purpose |
|--------|---------|
| `imagedb.js` | Shared: index schema (`photo_text` included), metadata extraction, query parser + SQL builder, exclude list |
| `indexPhotos.js` / `indexStatus.js` | Incremental indexing (also drops excluded and deleted photos) |
| `listFolder.js` | Folder listing with dates and upright sizes from the index |
| `searchPhotos.js` / `searchSuggest.js` / `searchFacets.js` | Search, autocomplete, the choices of the filter panel |
| `previewlib.js` / `previews.js` | Waterfall previews |
| `photoSettings.js` | Settings dialog: preview storage, cache size / clear, excluded folders, "Find text in photos" |
| `readText.js` | Reads the text in a few photos per call while Photo is open (the reading itself is `../textreader.agi`) |
| `getText.js` | The text read in one photo, for the viewer's info panel |
| `getRating.js` / `setRating.js` | Star ratings (kept in their own table) |

All backend scripts are ES5 (Otto VM).
