# Vector Studio

A vector drawing editor for ArozOS that opens and saves AI, SVG and PDF
files. New drawings are saved as AI unless another format is picked
(`NEW_KIND` in `js/io/formats.js`). Everything runs in the browser. The ArozOS
backend is only used to read and write files, for preferences
(`backend/prefs.js`) and for the fonts of the system font library.

**Naming rule:** the app, its code, comments, icons and UI text never name
another vendor's editor or its products. File formats are named by their
format names (SVG, AI, PDF, EPS).

## File formats

| Format | Open | Save | How |
|---|---|---|---|
| `.svg`, `.svgz` | yes | yes | ordinary SVG; what SVG has no words for travels in `vs:` attributes that other programs ignore (`js/io/svgout.js`) |
| `.ai` (version 9 and newer) | yes | yes | these files are PDF files; the PDF copy of the drawing is read |
| `.ai` (version 8 and older), `.eps` made by such a program | yes | no | the PostScript-like drawing code is read (`js/io/aiin.js`) |
| `.eps` of any other kind | no | no | would need a PostScript interpreter; the user gets a message |
| `.pdf` | yes | yes | one artboard per page |
| `.png`, `.jpg`, `.webp`, `.gif`, `.bmp` | placed as a picture | PNG, JPG and WebP by export | |

- **A file the app saved opens exactly as it was.** SVG objects that cannot be
  rebuilt from their drawing (type, arrowheads, width profiles, shape effects)
  carry their data and a fingerprint of the drawing; AI and PDF files carry the
  whole document and a checksum of what the pages draw. When another program
  changed the drawing, the fingerprint no longer fits and the drawing wins.
- **AI files written here are PDF 1.x files with the `.ai` ending**, without the
  private data of any other program. Type is written as outlines, so it looks
  the same everywhere but is no longer editable text in other programs. Soft
  effects (shadow, glow, blur, feather) become pictures.
- **The first save over a file from another program asks**, because details only
  that program knows are lost.

## What is left out

Gradient meshes (read as pictures), perspective grids, symbols, charts, live
paint, live blends (a blend becomes a group of objects), type in vertical lines
or inside free shapes, CMYK documents (colours are converted to RGB), and more
than one fill or stroke per object.

## Files

ES modules, no build step. `js/core` and `js/io` never touch the page, so the
tests run them in plain Node; what they need from a browser comes in through
`env` objects (`js/app/env.js`).

| File | What it holds |
|---|---|
| `js/core/geom.js` | matrices, paths, curves: length, nearest point, splitting, fitting |
| `js/core/boolean.js` | one arrangement of outlines that answers every pathfinder question; also cleans stroke outlines |
| `js/core/offset.js` | strokes as shapes: dashes, joins, width profiles, nibs, arrowheads, offset paths |
| `js/core/shapes.js` | outlines of the shape tools |
| `js/core/fx.js` | live effects: "shape" effects change the outline, "look" effects are SVG filters |
| `js/core/color.js` | colours, paints, gradients, harmonies |
| `js/core/text.js` | type: styled runs, line breaking, type on a path, caret |
| `js/core/model.js` | the document tree, bounds, transforms, snapshots, history |
| `js/core/ops.js` | commands on objects (pathfinder, join, blend, expand, align, ...) |
| `js/core/render.js` | objects to SVG elements, for the screen and for files |
| `js/core/trace.js` | pixels to outlines (Image Trace, outlines of device fonts) |
| `js/io/xml.js`, `svgin.js`, `svgout.js` | reading and writing SVG |
| `js/io/pdfin.js`, `pdfout.js`, `fontname.js` | reading and writing PDF and AI |
| `js/io/aiin.js` | reading the drawing code of old AI and EPS files |
| `js/io/clean.js` | checks every object that comes from a file, the clipboard or a recovery copy |
| `js/io/formats.js` | which reader and writer belongs to which file, decided by content |
| `js/app/state.js` | the shared state (`app`, tabs) and the events the parts use to talk |
| `js/app/stage.js`, `snap.js` | the canvas, hit testing, smart guides |
| `js/app/commands.js`, `menus.js` | every command (`CMD`), menus, context menu, keyboard, clipboard |
| `js/app/bars.js`, `dock.js`, `panels/` | tabs, toolbar, control bar, status bar, dock and its 18 panels |
| `js/app/paint.js`, `pick.js` | the look of the selection, choosing colours |
| `js/app/files.js` | open, place, save, export, autosave, recovery copies, closing |
| `js/app/env.js` | text widths, fonts, pictures, loading the big libraries on first use |
| `js/app/ui.js`, `icons.js`, `thumb.js` | building blocks, icons, small pictures |
| `js/app/tools/` | the tools; `kit.js` explains what a tool is |

## Ideas worth knowing before changing things

- **Every change ends with `touch(node)` and one `commit(label)`.** `touch`
  drops cached values and tells the canvas what to draw again; `commit` makes
  one step of undo. Names starting with an underscore are caches, never saved.
- **The screen is live SVG**, one element per object, with a canvas on top for
  handles and guides. Only changed objects are made again.
- **`displayList()` is the common ground** of screen, PDF, hit testing and
  Expand. A new kind of paint belongs there first.
- **Files are untrusted.** Text of a file never becomes markup of the page: SVG
  is read by `xml.js`, objects pass `clean.js`, and markup the app keeps
  without understanding it is rebuilt from a list of allowed elements
  (`cleanMarkup` in `svgin.js`). Links to other places are never followed;
  pictures next to an SVG in the same ArozOS folder are read through `/media`.
- **`/media` answers refusals with status 200 and `{"error": ...}`**;
  `fetchFile` in `files.js` turns that into an error.
- **Saving in place** happens automatically only for files the app wrote
  itself, after the time set in Preferences. Everything else gets a recovery
  copy in IndexedDB. Windows ask each other over a `BroadcastChannel` which
  drawings are open, so those are not offered for recovery.
- **Fonts:** outlines use the real curves of fonts from the ArozOS font
  library. A page cannot read the fonts of the device, so their letters are
  drawn very large and traced.
- **Words:** `T("English text")` is looked up in `locale/vectorstudio.json`,
  where the English text is the key. `tests/locale.test.mjs` fails when a text
  has no translation or a translation is no longer used. The language's fonts
  are in the `:lang()` rules of `css/style.css`.

## Tests

```
node tests/run.mjs            # from this folder, Node 20 or newer
node tests/run.mjs boolean    # only files with this in their name
```

Third-party code is listed in `lib/LICENSES.md`.
