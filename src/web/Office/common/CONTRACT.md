# ArozOS Office Suite — shared framework contract

This folder (`src/web/Office/common/`) is shared by the three Office webapps:

| App | Folder | Own format | `appType` | Accent |
|---|---|---|---|---|
| Docs (word processor) | `Office/docs/` | `.docx` | `document` | blue |
| Sheets (spreadsheet) | `Office/sheets/` | `.xlsx` | `spreadsheet` | green |
| Slides (presentation) | `Office/slides/` | `.pptx` | `presentation` | orange |

Apps are registered in `Office/init.agi` (already done — do not edit it).

## Rules (mandatory)

1. **No literal Unicode emoji anywhere in source.** Use Semantic UI icons
   (`<i class="save icon"></i>`), inline SVG, or generate characters at runtime
   from code points (`String.fromCodePoint(0x1F600)`). Typographic chars
   (✓ → • − …) are fine.
2. **No dependency on other webapps** (`src/web/<OtherApp>/…`). Allowed:
   the system-wide shared folder `src/web/script/` (jquery, ao_module,
   semantic) and everything under `Office/common/`.
3. ES5-compatible style preferred (the rest of the codebase uses it); `const`/
   `let`/arrow functions are acceptable but no build step — code must run
   directly in the browser.
4. Every page must work both inside an ArozOS FloatWindow **and** standalone in
   a plain browser tab (ao_module handles this; never call `parent.*` directly).
5. **Never call `ao_module_*` or `ao_root` directly — go through
   `OfficePlatform`** (see below). The suite ships in two hosts and that layer
   is the only thing that knows which one it is running in.

## Standard page skeleton

```html
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Docs</title>
    <link rel="stylesheet" href="../../script/semantic/semantic.min.css">
    <link rel="stylesheet" href="../common/office.css">
    <link rel="stylesheet" href="app.css">
    <script src="../../script/jquery.min.js"></script>
    <script src="../../script/ao_module.js"></script>
    <!-- host layer: mode.js picks the host, share.js reads ?request= share
         links, recents.js is the browser-side recent document store, wasm.js
         lazily loads the Office format code (the web edition's open and
         save), platform.js is the abstraction itself.
         All five must load before office.js. -->
    <script src="../common/mode.js"></script>
    <script src="../common/share.js"></script>
    <script src="../common/recents.js"></script>
    <script src="../common/wasm.js"></script>
    <script src="../common/platform.js"></script>
    <script src="../common/fonts.js"></script>
    <script src="../common/hotkeys.js"></script>
    <!-- the ribbon and its drawn icons (before office.js, which builds the
         title bar the ribbon's tabs sit in) -->
    <script src="../common/icons.js"></script>
    <script src="../common/ribbon.js"></script>
    <script src="../common/office.js"></script>
    <script src="../common/colorpicker.js"></script>
    <script src="../common/clipboard.js"></script>
    <!-- optional: ../common/sketch.js (Draw tab), ../common/charts.js, ../common/textedit.js,
         ../common/lib/marked.min.js, ../common/lib/pdf-lib.min.js +
         ../common/pdfcore.js + ../common/pdfdraw.js,
         ../common/lib/html2canvas.min.js -->
    <!-- with fonts.js: ../common/fonts/fonts.css declares the shipped
         document faces; an app that lets the user pick a font needs it -->
</head>
<body data-officeapp="docs">   <!-- docs | sheets | slides -->
    <!-- app builds its own ribbon (OfficeRibbon) or toolbar + workspace;
         framework injects the title bar (prepend) and statusbar (append) -->
    <div class="of-toolbar of-noprint" id="toolbar">…</div>
    <div class="of-workspace" id="workspace">…</div>
    <script src="app.js"></script>
</body>
</html>
```

Body becomes a column flexbox (`.of-app`): title bar / your content / statusbar.
Toolbar helpers: `.of-tbtn`, `.of-tsep`, `.of-tselect`, `.of-tinput`,
`.of-tcolor` (see office.css). Theme via CSS variables `--of-*`; dark mode =
`body.dark` (framework toggles it — style your app for both).

## OfficeApp.init(config)

Call once on `$(document).ready`. The framework then: injects chrome, binds
standard shortcuts, applies theme/zoom, loads the input file from the window
hash (open-with / embedded mode) or calls `create()`, offers crash-draft
recovery, starts autosave, guards unload.

```js
OfficeApp.init({
    appName: "Docs",             // window title suffix
    appType: "document",         // envelope "app" field — document|spreadsheet|presentation
    appIcon: "../img/docs.svg",
    extension: ".docx",          // the app's own format: .docx | .xlsx | .pptx
    nativeLabel: "Word document (.docx)",   // how Save as names it
    fileTypeName: "Document",
    defaultFileName: "New Document",

    // --- document hooks (required) ---
    serialize:   function(){ return bodyObject; },   // editor -> JSON-able body
    deserialize: function(body){ … },                // body -> editor
    create:      function(){ … },                    // blank document

    // --- saving the own format (optional) — see "Documents" below ---
    prepareNative: function(copy){ … return promise; }, // finish a private
                                 // copy of the body for the OOXML writer

    // --- foreign-format import (optional) ---
    importers: {
        ".txt": function(text, filename){ … },       // load text into editor
        ".md":  function(text, filename){ … }
    },
    // binary formats the framework must NOT fetch as text (e.g. .odp);
    // the handler gets the vpath and converts it (OfficePlatform.convertIn)
    binaryImporters: {
        ".odp": function(filepath, filename){ … }
    },
    // the Office 97-2003 format of the app's kind: opened through
    // OfficePlatform.documentLoad like the own format (the Go side converts
    // it to OOXML first), but as an import - Save asks for a new file.
    // No handler: the framework does all of it
    legacyExtensions: [".doc", ".dot"],

    // formats the app reads but never writes (Docs: PDF), listed under
    // File > Import; the result is a NEW document named after the file,
    // attached to nothing - see "Import formats" below
    importFormats: [ { ext: ".pdf", label, icon, load(fp, fn, done, fail, progress) } ],

    // --- foreign-format saving (optional) — see "Save formats" below ---
    saveFormats: [ { ext, label, icon, oneWay, exportOnly, unsupported, save }, … ],

    // --- undo/redo (recommended: use OfficeUndoStack) ---
    onUndo: function(){ undo.undo(); },
    onRedo: function(){ undo.redo(); },
    canUndo: function(){ return undo.canUndo(); },   // optional, for menu graying
    canRedo: function(){ return undo.canRedo(); },

    // --- clipboard (optional; default = execCommand / navigator.clipboard) ---
    onCut: fn, onCopy: fn, onPaste: fn, onPasteText: function(text){…},

    // --- ribbon (all three apps): the title bar shows File as a menu and
    //     the ribbon's tabs; the app builds the tabs with OfficeRibbon
    //     (see below) and the four entries after this one are ignored ---
    ribbon: true,

    // --- menus (an app without a ribbon) ---
    menus: [ { title: "Insert", items: [ …items… ] }, … ],  // placed between Edit and View
    // a menu may carry when: fn -> bool (contextual, e.g. Docs' Table menu);
    // it starts hidden - call OfficeApp.updateMenus() (e.g. on selection
    // change) to re-evaluate visibility
    fileMenuExtras: [ …items… ],   // e.g. Export submenu — after Save As
    editMenuExtras: [ …items… ],   // after Cut/Copy/Paste
    viewMenuExtras: [ …items… ],   // after zoom/theme

    // --- view ---
    zoomTarget: "#page",           // selector; framework sets CSS zoom on it…
    onZoomChanged: function(pct){…},  // …or handle zoom yourself (omit zoomTarget)
    onThemeChanged: function(isDark){…},
    onBeforePrint: fn, onAfterPrint: fn,
    onBeforeSave: fn
});
```

**Menu item shape** (also used by `showContextMenu`):
`{ label, icon /*semantic icon name, e.g. "save"*/,
   svg /*or an OfficeIcons name, e.g. "tableInsertAbove", in the same column*/,
   key /*display, e.g. "Ctrl+B"*/,
   action: fn, enabled: fn->bool, checked: bool|fn /*renders ✓, replaces icon*/,
   sub: array|fn->array, sep: true,
   html /*trusted markup shown instead of the label (a picture of the choice,
          e.g. a line sample); the label becomes the tooltip. Build it in the
          app - never from document or user content*/ }`
Menus re-render every time they open, so `checked`/`enabled`/`sub` are re-evaluated.
`key` is display-only — bind the real shortcut with `registerShortcut`.

## OfficeApp API

Lifecycle: `newDocument() open() openPath(fp,fn) save(cb) saveAs(cb)
print() requestClose(done, cancelled) markDirty() isDirty() getFilePath()
getFileName() getMeta() wasImported()` (`requestClose` asks about unsaved
changes before a window goes away: `done()` = it may close, `cancelled()` =
the person kept it)
— **call `OfficeApp.markDirty()` after every user edit**; it drives the title
asterisk, autosave and crash drafts.

UI: `setStatus(msg, "info"|"error", timeoutMs /*0=sticky*/)`,
`addStatusItem(id, html)` / `updateStatusItem(id, html)` (word count etc.),
`dialog({title, body /*html or $el*/, wide, dismissable, buttons:[{label, primary,
danger, action(close, $body)}]})`, `confirm(title, msgHtml, yesLabel, noLabel,
cb(bool))`, `prompt(title, label, defVal, cb(value|null))`, `toast(msg, type)`,
`showContextMenu(x, y, items)`, `showBusy(msg)` / `hideBusy()`,
`showProgress({title, anchor})` -> `{set(done, total, msg), message(msg),
close()}`.

`showBusy` blocks the whole page; `showProgress` puts a small panel in the
top-right of `anchor` and leaves the document usable. Use the second one for
work the user has no reason to wait on - but then the work must run from a
snapshot, or editing on will change what it produces.

`beginDrag(pointerdownEvent, {move(ev), end(ev, cancelled), cursor})` ->
`cancel()`. Call it from a pointerdown to own the rest of a drag: a
transparent full-window `.of-drag-overlay` takes pointer capture, so moves
and the release keep arriving when the cursor outruns the dragged element or
the element is re-rendered mid-drag (which silently drops a capture held by
the element itself). Removed on release, pointercancel or window blur.

Features: `registerShortcut("Ctrl+B", fn)` (Cmd normalized to Ctrl),
`print()`, `setZoom(pct, {transient})` (a transient zoom - a phone fitting the
page - is not saved as the next session's) `getZoom() zoomIn() zoomOut()`,
`toggleTheme() isDark()`, `clipboard("cut"|"copy"|"paste")` (the Edit
commands for a ribbon's Clipboard group), `showClipboardPane()` (the
Clipboard group's dialog launcher, also Edit > Clipboard...),
`autosaveEnabled()` /
`setAutosave(on)`, `titleBarSlot()`.

Storage: `getSetting(key, def)` / `setSetting(key, val)` (per-app localStorage),
`getRecents()`.

Conversion without a person: `convertTo(dest, done(notes), fail(msg))` writes
the open document to a path, in the format its extension names. For a page of
another app that loads the editor in a frame with
`index.html?job=convert#[{"filepath": ..., "filename": ...}]`: the editor then
makes no drafts, recents or autosaves, and a dialog or an error ends the job
as failed instead of waiting for someone. The Agents app converts this way
(`Agents/js/convert.js`).

VFS: `vfsLoad(path, cb(text), errcb)` (GET `media?file=`),
`vfsSave(path, content, cb, errcb(errmsg))` (AGI filesaver backend).
For other backend needs write an `.agi` script under your app folder and call
`ao_module_agirun("Office/<app>/backend/x.agi", {…}, cb)`.

**Big payloads must go through `OfficeApp.agirunLarge(script, params, field,
cb(data), errcb(msg), timeout)`.** The AGI gateway parses POST parameters with
Go's `r.ParseForm`, which caps a urlencoded body at **10 MB**; past that the
parse fails, *every* parameter disappears and the still-uploading connection is
reset (the browser just reports a network error). `agirunLarge` posts inline
while `params[field]` stays under 64 KB; above that it gzips the field
(`CompressionStream`) and uploads it to `tmp:/.appdata/Office/tmp/` through the
system upload endpoint (streamed to disk, so the payload never has to fit in
the host's RAM), passing the vpath as `<field>File` instead. A document body
gzips to a fifth or less of its size, where urlencoding would have doubled it,
which is what keeps a save quick on a slow link. (Without `CompressionStream`
it posts inline up to 4 MB and uploads uncompressed past that.) Backend scripts
must accept both — read `dataFile` with `office.readPayload()` (which gunzips)
and `filelib.deleteFile()` it right after (see `slides/backend/convert.agi`).
It also unifies error handling: `errcb` fires for transport failures *and* for
`{error: …}` replies. The framework already routes every document save,
session snapshot and export of all three apps through it.

Utils: `escapeHtml basename dirname extOf stripExt`.

Reserved shortcuts (framework): Ctrl+S/Shift+S/O/Alt+N/P/=/-/0, Ctrl+Z/Y via
your hooks, Ctrl+/ (shortcuts help). Register everything else yourself.

## OfficePlatform (common/platform.js) — the host abstraction

The suite runs in three hosts from one code base, and this is the seam:

| host | where | file dialogs | documents | open / save / conversions |
|---|---|---|---|---|
| `arozos` | the ArozOS desktop | `ao_module_openFileSelector` | ArozOS virtual file system | the AGI backends → `mod/office` |
| `standalone` | any static web server ("ArozOS Office Web") | `<input type=file>` / drag and drop / `?open=<relative path>` | the visitor's device; `Save` downloads the file back | the same `mod/office` code compiled to WebAssembly (always shipped) |
| `native` | the standalone build inside a desktop shell ("ArozOS Office for macOS", `apps/ArozOS Office Mac`) | the system Open / Save dialogs (`OfficeNative`, `common/native.js`) | real files, as `native:/<handle>/<name>`; Save writes back in place | the same WebAssembly module |

The mode is one line in `common/mode.js` (`window.OFFICE_STANDALONE`, plus
`window.OFFICE_WASM`), which `apps/arozos_office/generate.go` rewrites in
its output tree; the native host is the standalone build when a shell
answers (`OfficeNative.available()`). Never test those flags — ask
`OfficePlatform`.

### Two capability questions, deliberately separate

```js
OfficePlatform.hasBackend()   // is there an ArozOS server?
                              // gate storage, AGI scripts and accounts
                              // on this
OfficePlatform.canConvert()   // does this build carry mod/office - the code
                              // that opens and saves every document and
                              // converts ODF? True in ArozOS and in the
                              // standalone build. Gate conversions on this.
```

They are not the same question and must not be conflated: the standalone
build can write a .docx but has no AGI scripts and no accounts.

```js
OfficePlatform.mode()               // "arozos" | "standalone" | "native"
OfficePlatform.isStandalone()       // !hasBackend()
OfficePlatform.requireBackend(what) // guards: toast + return false when the
OfficePlatform.requireConvert(what) // capability is missing
OfficePlatform.tracksRecents()      // false in standalone (paths do not outlive the page)
OfficePlatform.autosavesToFile()    // false in standalone (autosave would download)
OfficePlatform.prefersNewWindows()  // true in native: another document opens
                                    // beside this one, not in its place
OfficePlatform.openNewWindow()      // a new blank document in another window;
                                    // false = this host has none (start in place)
OfficePlatform.print(done)          // print the page; done() once the print
                                    // dialog is finished with it (at once in a
                                    // browser, later behind a native panel)

// dialogs - cb gets [{filepath, filename}] / {filepath, filename}
OfficePlatform.pickOpen({filter:["docx","txt"], multiple, memoryKey}, cb)
OfficePlatform.pickSave({defaultName, ext, memoryKey, forceOverwrite}, cb)

// the app's own format: a .docx / .xlsx / .pptx <-> the envelope. Only the
// framework calls these (openPath / writeNative).
OfficePlatform.documentLoad(path, cb(envelopeJson), errcb)
OfficePlatform.documentSave(path, envelopeJson, cb, errcb, progress)
// progress(stage, percent) is optional: "compress", "upload" (percent
// sent), "server" - what the close-time save panel shows

// foreign formats (ODF). One descriptor names both mechanisms; the host
// picks. wasm:null marks a conversion that is still server-only.
OfficePlatform.convertIn({agi, action, wasm}, srcPath, cb(bodyJson), errcb)
OfficePlatform.convertOut({agi, action, wasm}, destPath, bodyJson,
                          cb({mediaZip}), errcb)

// io - OfficeApp.vfsLoad / vfsSave / blobToSrc / mediaUrl / agirunLarge all
// forward to these, so app code normally keeps using OfficeApp
readText writeText writeBytes documentLoad documentSave
readBytes        // (path, cb(Uint8Array), errcb): a file the client converts
                 // itself (a PDF Docs imports) - media?file= in ArozOS, the
                 // picked File in the web edition
sessionSave sessionLoad sessionDelete
agirun agirunLarge prepareWorkdir mediaUrl blobToSrc
cacheBlob        // a render made for saving (a chart PNG, a poster frame):
                 // uploaded once in ArozOS and linked, so later saves do
                 // not carry it again; a data URL in the web edition
loadInputFiles adoptDroppedFile setWindowTitle setWindowTheme
openDocument     // open a document in a second window of this app;
                 // false = nowhere to open it from (standalone downloads)
```

`writeBytes(path, Uint8Array, cb, errcb)` is for a file the client
rendered itself. In ArozOS it base64s the payload down the same
oversized-payload path as every export and lands in
`common/backend/binsaver.agi` -> `office.writeBinaryFile`; in the
standalone edition it is a download. The PDF exports are the reason it
exists (see the Office README).

**Adding a foreign format conversion:** add the converter to
[`src/wasm/office/convert.go`](../../../wasm/office/convert.go) (and its
pairing test), then call `OfficePlatform.convertIn/convertOut` with a
descriptor naming the AGI action *and* the wasm converter. Gate the menu
entry on `canConvert()` and guard the handler with `requireConvert()`.
A `saveFormats` writer gets `needsConvert: true`.

**Adding something that needs the server outright:** guard with
`requireBackend()`, build the menu entry behind `hasBackend()`, and mark a
writer `needsBackend: true`. The framework filters both flags out of Save As,
save-back and autosave for you, and `cfg.binaryImporters` and
`cfg.legacyExtensions` are dropped wholesale when `canConvert()` is false —
nothing else is needed for an importer.

**Legacy formats (`cfg.legacyExtensions`).** Docs lists `.doc` / `.dot`,
Sheets `.xls` / `.xlt`, Slides `.ppt` / `.pot` / `.pps`. `openPath` sends
such a file through `OfficePlatform.documentLoad`, exactly as it does the
app's own format; the platform needs nothing special because
`office.loadDocument` (ArozOS) and the wasm `documentLoad` (standalone)
recognise the legacy file by its content and convert it first. The
envelope that comes back is loaded as an **import** (`loadLegacyEnvelope`):
`filepath` stays null, the status bar says to Save it as the own format,
and Save goes to Save As with the native extension. The file is still added
to the recent list, so reopening it imports it again. Never offer a legacy
format in `saveFormats` - there is no writer for them.

`OfficeRecents` (`common/recents.js`) is the suite's *browser-side* recent
document list, and the thing that makes the home page work. A file the visitor
picked is a `File` that dies with the page, so a recent document here is a
**copy of the document**, not a pointer to one: the index (name, app, size,
time) lives in `localStorage` so it can be read synchronously, and the bytes
live in IndexedDB. `OfficePlatform` writes to it on every open and save in the
standalone host, and resolves `recent:/<id>` back out of it.

```js
OfficeRecents.supported()                          // is there anywhere to store?
OfficeRecents.index()                              // newest first, synchronous
OfficeRecents.remember({name, app, ext, bytes}, cb(id), errcb)
OfficeRecents.load(id, cb(Uint8Array), errcb)
OfficeRecents.touch(id) / forget(id, cb) / clear(cb)
```

Entries are keyed by name + app, so re-saving updates one entry rather than
piling up copies, and both a count and a total-bytes cap evict the oldest.

**Entry points.** Any page can point an app at something to load, in either
host — this is how the home page opens templates and recent documents:

| link | effect |
|---|---|
| `?open=<relative path>` | open a document published next to the app (web edition) |
| `?template=<relative path>.json` | load that envelope as a **new unsaved document**, so Save asks for a name instead of writing back over the template |
| `?recent=<id>` | reopen one of this browser's recent documents |

Paths must be relative; `fetchRelative` refuses anything with a scheme, so
`?open=` cannot be turned into a fetch of another site. A template is a plain
envelope JSON file (`templates/*.json`), read over HTTP **in both hosts** and
loaded straight into the editor - no conversion - which is what lets
`templates/` work in ArozOS as well as in the web edition.

`OfficeWasm` (`common/wasm.js`) loads the WebAssembly module
(`Office/common/wasm/office.wasm`, built from
[`src/wasm/office`](../../../wasm/office)) the first time a document is opened
or saved — never on page load, since the module is several MB. Only
`platform.js` calls it; the suite goes through `documentLoad` /
`documentSave` and `convertIn` / `convertOut`.

## OfficeRibbon (common/ribbon.js) — the ribbon

All three apps use an Office-style ribbon instead of a menubar and a flat
toolbar. The title bar (built by `office.js`) holds the app icon, the
AutoSave switch, the **File** and **Edit** menus (dropdowns, Google Docs
style) and the ribbon's **tabs**; the app's `#toolbar` element becomes the
ribbon panel under it. An app opts in with `ribbon: true` in
`OfficeApp.init` — the framework then shows File and Edit (Undo, Redo, Cut,
Copy, Paste + the app's `editMenuExtras`) as menus and ignores `menus` /
`viewMenuExtras`, so every other command must be reachable from a ribbon tab
(or a right-click menu). Save / Undo / Redo buttons do not go on the
ribbon; the clipboard commands go there only as the shared Clipboard group,
which every Home tab adds first:

```js
R.clipboardGroup(home, {
    pasteMenu: function () { return [/* Paste first, then its variants */]; },
    copyMenu: function () { return [/* Copy first, then other ways to copy */]; },
    painter: { id: "docPainter", title: "...", active: fn, start: function (sticky) {} }
});
```

A group can carry a dialog launcher in its corner with
`group.launcher({ title, onClick })`. A tab click closes an open menu.

```js
var R = OfficeRibbon;
var home = R.tab("home", "Home");                 // first tab without when() is selected
var g = home.group({ id: "font", label: "Font", icon: "font",   // or svg: "<OfficeIcons name>"
                     priority: 9 });              // higher = folds later
g.row([$fontSelect, R.button({ svg: "growFont", title: "Increase font size",
                               key: "Ctrl+]", onClick: fn })]);
g.row([R.button({ icon: "bold", title: "Bold", key: "Ctrl+B", cmd: "bold", onClick: fn }), "|",
       R.colorButton({ id: "x", svg: "fontColor", title: "Font color", value: "#d0342c",
                       allowNone, noneLabel, onPick: function (hex) { … } })]);
home.group({ id: "clip", label: "Clipboard", svg: "paste", priority: 1 })
    .add(R.big({ svg: "paste", label: "Paste", onClick: fn, menu: itemsFn }))   // big = icon over label
    .stack([R.button({ icon: "cut", label: "Cut", showLabel: true, onClick: fn }), …]);
R.tab("pictureformat", "Picture Format", { contextual: true, when: fn });     // shown while when() holds
```

- **Group layouts**: `row(items)` adds a line of small controls (consecutive
  rows stack into one column - two rows is the usual group), `stack(items)`
  up to three labelled small buttons, `add(el)` anything as a column of its
  own (a big button, a gallery, a select). `"|"` in a row is a separator.
- **Controls**: `button`, `dropdown` (opens `menu` items, or calls
  `onOpen(anchorEl, rect)` for a picker of the app's own), `split` (face runs
  `onClick`, caret opens the menu), `big` (with both `onClick` and `menu` it
  is two buttons: the icon runs the command, the label + caret under it
  opens the menu), `toggle` (a switch), `colorButton` (the face
  applies the last colour, the caret picks; `colorOf(sel)` / `setColor(sel,
  hex)`), `gallery` (`items: [{key, label, html | build($tile), active,
  onClick}]`, `extra` entries under the full list). Every control takes `id`,
  `cmd` (`data-cmd`), `title`, `key` (shown in the tooltip only - bind it with
  `registerShortcut`), `cls`, `mobile: false` (left out on a phone),
  `desktop: false` (only on a phone) and the state functions below. Icons:
  `icon` (Semantic UI name), `svg` (an `OfficeIcons` name), `iconHtml`, or
  `text`.
- **State**: `active()`, `enabled()`, `visible()` on a control and `when()`
  on a tab are re-read by `OfficeRibbon.refresh()`; `OfficeApp.updateMenus()`
  calls it, and so should the app's selection-change handler. Toggling
  `.active` on an id by hand still works. Look buttons up by id or by
  `.of-rb-btn[data-cmd=…]`, **not** under `#toolbar`: a folded group's
  controls are moved into a popup outside it while it is open.
- **Widths** (`fit()`, on every resize): wide - everything shows; narrower -
  galleries give up tiles, then groups fold into a big button of their own
  (lowest `priority` first, then from the right) that opens the group's real
  controls in a popup; the title bar first closes its tabs up, then turns
  them into one "Home ▾" picker (`fitStrip`). **Phone** (`body.of-narrow`,
  ≤ 600px): the tab picker, and the active tab as one line of icons that
  scrolls sideways; galleries and `mobile: false` controls are left out.
- Buttons swallow `mousedown` (`keepFocus`), so a command never takes the
  caret out of the document; a `<select>` or input in the ribbon does take
  focus, so an app that keeps an edit open across it must treat focus inside
  `.of-ribbon, .of-rb-popup` as still editing (Slides' `onEditFocusOut`).
- `OfficeRibbon.setMinimized(on)` (the chevron at the right of the title bar,
  or a double-click on a tab) collapses the panel; a tab click then shows it
  over the document until the next click elsewhere.

`OfficeApp.titleBarSlot()` is the right-hand corner of the title bar, for an
app's own buttons (Slides puts Slideshow there).

## OfficeIcons (common/icons.js) and OfficeSketch (common/sketch.js)

`OfficeIcons.get(name)` returns an inline SVG for the Office glyphs Semantic
UI does not have (grow / shrink font, borders, format painter, vertical
alignment, AutoSum, slide sorter, …), drawn on a 24px grid: strokes take the
text colour, `.acc` / `.accs` parts the app's accent, so they suit every app
and both themes. Add new glyphs there - never an emoji.

`OfficeSketch.open({title, pen, aspect, onInsert(blob, w, h)})` is the Draw
tab's drawing canvas (Docs and Slides): pens, highlighters, a stroke eraser,
undo / redo; Insert hands back a transparent PNG trimmed to the drawing and
rendered at twice its size (`w`/`h` are the CSS size to show it at).
`OfficeSketch.PENS` and `penIcon(pen)` are the presets the ribbon shows.

## OfficeHotkeys (common/hotkeys.js) — shared keyboard registry

**All keyboard shortcuts must go through OfficeHotkeys** — never add your
own window/document `keydown` listeners for shortcuts. One capture-phase
listener dispatches everything, `Ctrl+/` shows an auto-generated help
dialog, and Cmd normalizes to Ctrl. `OfficeApp.registerShortcut(combo, fn,
opts)` is a thin wrapper (adds menu-closing, defaults `allowInInput` +
`inDialogs` to true); use `OfficeHotkeys.register` directly for guarded or
editor-mode bindings:

```js
OfficeHotkeys.register("Ctrl+Shift+G", handler, {
    id: "slides.ungroup",        // stable id: re-register replaces, unregister(id)
    description: "Ungroup",      // shown in Ctrl+/ help; omit to hide
    group: "Objects",            // help dialog section
    when: function(e){...},      // gate; falsy = skip (next handler / native)
    allowInInput: false,         // default: skipped while typing in inputs /
                                 // textarea / contenteditable
    inDialogs: false             // default: skipped while a dialog is open
});
// handler returns false -> falls through (next handler, then browser default)
// registered later wins (LIFO): app bindings shadow framework ones
```

Do NOT consume Ctrl+C/X/V in hotkey handlers — bind the native
`copy`/`cut`/`paste` events instead so the system clipboard stays in sync
(see slides.js: object copies ride the system clipboard as marker JSON
`{"app":"arozos-slides-objects",...}` and paste checks that marker first).
If you want them listed in the help dialog, register them with a
`return false` handler (documentation-only entry).
Slides is fully migrated; Sheets and Docs still have legacy app-level
keydown listeners (migrate them the same way).

## OfficeUndoStack

```js
var undo = new OfficeUndoStack({ limit: 100, apply: restoreFn });
undo.init(snapshot());                  // after create/deserialize
undo.push(snapshot());                  // after a discrete change
undo.pushDebounced(snapshot, 500);      // during typing (coalesces)
undo.flushDebounced(snapshot);          // force pending push
undo.undo(); undo.redo(); undo.canUndo(); undo.canRedo();
```
`apply(state)` must restore the editor **and NOT push**. Call
`OfficeApp.markDirty()` in apply too (undo changes the doc).

## The envelope (handled by framework)

```json
{
  "type": "arozos/office",
  "app": "document | spreadsheet | presentation",
  "version": 1,
  "meta": { "title": "…", "createdAt": 0, "modifiedAt": 0,
             "revision": 3, "generator": "ArozOS Office/1.0" },
  "body": { /* what your serialize() returned */ }
}
```

Your app owns only `body`. **Document your body schema in a comment at the top
of your app.js** so the other apps / future importers can read it. The
envelope is what the editor holds, what session snapshots store, what a
template file is, and what every `.docx` / `.xlsx` / `.pptx` the suite writes
carries inside it (next section).

## Documents: .docx / .xlsx / .pptx

Each app's own format is the Office format of its kind (`cfg.extension`).
Opening goes through `OfficePlatform.documentLoad` and saving through
`documentSave`, which run `office.loadDocument` / `office.saveDocument`
(`common/backend/document.agi`) in ArozOS and the same Go code as WebAssembly
in the web edition ([`mod/office/native.go`](../../../mod/office/native.go)):

- **Save** renders the body to OOXML *and* embeds the envelope in the
  package (`arozos/document.json`, its media as assets shared with the OOXML
  parts where the bytes are the same), with a fingerprint of every OOXML
  part. Word, Excel and PowerPoint ignore the extra parts and open the file
  as the plain document it also is.
- **Open** returns the embedded envelope when the fingerprint still matches
  — so what the suite saved comes back exactly, including what OOXML cannot
  hold — and imports the OOXML otherwise: a file from another program, or
  one of ours that another program has since saved.
- **Media never crosses the network as base64.** A picture from storage is a
  `media?file=` link; the server reads it into the file on save, and on
  open writes the file's media into the window's working folder
  (`tmp:/.appdata/Office/cache/<window>/<doc>/`) and links it. In the web
  edition media is inline, since there is no file system.
- **`cfg.prepareNative(copy)`** is the app's chance to add what only the
  browser can make before the body is written: Slides renders its charts to
  PNG and grabs video poster frames, Docs renders SVG / WebP / BMP pictures
  to PNG (`data-export-src`), Sheets marks array formulas with their spill
  range. `copy` is a private deep copy; it may be changed in place, and a
  Promise may be returned. What it leaves there is what the OOXML shows
  *and* what is embedded, so add, never take away. Cache the renders
  (`OfficePlatform.cacheBlob`): autosave runs this every 25 seconds.
- Saves are serialised by the framework, and an edit made while one is
  under way keeps the document dirty.

## Save formats (`saveFormats`) — living in a foreign file

By default a document can only be *saved* into the app's own format; a
`.csv` or `.odt` you opened was an import, and Save became Save As. Declaring
`saveFormats` lets an app write other formats too:

```js
saveFormats: [{
    ext: ".csv",
    label: "CSV (.csv)",              // shown in the Save as submenu
    icon: "file alternate outline",   // semantic icon name
    oneWay: true,                     // optional; a rendering such as PDF
    exportOnly: true,                 // optional; written, not edited (HTML,
                                      // Markdown): File > Export, not Save as
    hidden: true,                     // optional; save-back only, kept out of
                                      // the Save as list (a second extension
                                      // for a format already listed, .htm)
    noAutosave: true,                 // optional; too expensive to run on a
                                      // timer - autosave skips it and keeps
                                      // the session snapshot instead
    unsupported: function(){ return ["2 charts"]; },   // null/[] = fine
    save: function(fp, fn, done, fail){ … }            // fail(msg) on error
}]
```

What the framework then does:

- **File > Save as** turns into a format picker — the app's own format first
  (still `Ctrl+Shift+S`), then one entry per format **the app edits**. With
  no `saveFormats` it stays the plain "Save as..." command it has always been.
  A `oneWay` rendering (PDF) and an `exportOnly` format (Docs' HTML, Markdown,
  plain text) are never in it: they belong in the app's File > Export menu
  (`fileMenuExtras`), whose entries call `OfficeApp.exportFormat(ext)` — a
  copy written through the entry's `save`, the document staying on its own
  file. Export never repeats a Save as format.
- **Opening one of these formats keeps the document attached to that file**:
  `filepath`/`filename` stay the original (`sales.csv`, not `sales.xlsx`), so
  `Ctrl+S` writes straight back in the same format. An imported format with
  **no** matching entry is read-only as before — `filepath` is null and Save
  falls through to Save As.
- **`unsupported()` is a veto, not a warning.** A foreign format holds less
  than the app's own format does, so return a list of plain-string reasons ("2
  charts", "3 sheets — a delimited text file holds only one") when the
  document would lose content. The framework refuses the write and offers
  "Save as `<native ext>`..." instead, or "Save a copy..." in that format
  without them (`exportFormat`: a lossy copy the document does not move
  onto). Reasons are escaped, never treated as
  markup. Return `null`/`[]` when the format fits. Keep purely cosmetic
  losses (fonts, colors, column widths) *out* of the list — vetoing on those
  nags on every save.
- **`oneWay: true`** marks a rendering (PDF): it is written, but the document
  keeps its own path and stays dirty, because you cannot reopen it.
- **`loses()`** is the warning: the same kind of list, for a format that is
  written all the same. Only `convertTo` asks for it, and hands it to the
  page that ordered the conversion.
- **Autosave** writes a foreign format only while `unsupported()` passes, and
  never writes one marked `noAutosave`; in either case it silently skips the
  file and falls back to the session snapshot rather than popping a dialog.
  `noAutosave` is for writers whose *preparation* is the expensive part,
  which is fine once on Ctrl+S and wrong every 25 seconds. (The app's own
  format always autosaves; its preparation is cached.)
- **A warning strip appears under the toolbar** for as long as the open file
  is not in the app's own format, because living in a foreign file means
  everything that format cannot hold is dropped on every save. Its **Convert
  to `<native ext>`** button asks where to put a native copy, writes it, and
  opens it in a window of its own (`OfficePlatform.openDocument`) — this
  editor stays on the original file. The framework owns all of it
  (`updateForeignBanner` / `convertToNative`, `.of-fmtbanner` in
  `office.css`); apps need do nothing, and a native document never sees it.

All three apps declare `saveFormats`; Sheets is the reference implementation
(`sheets/sheets_io.js`, `SAVE_FORMATS`).

**A file named after the wrong format (`sniffImport`).** Some programs write
tab separated text into a `.csv`. `sniffImport(text, ext)` gets the text of
every file opened through `importers` and returns null, or
`{ext, title, message, yes, no}` to ask whether to reopen it as `ext` (plain
strings, escaped by the framework). On yes the file is read by the importer of
`ext` and, until another one is opened, saved, autosaved and named in the
banner as that format, under its own file name. A format picked in Save as
always wins.

## Import formats (`importFormats`) — reading what is never written

Some formats can be read but not written back, and must not become the
file the document lives in: a PDF opened in Docs is an *import*, not an
open. Such a format is declared once and the framework does the rest:

```js
importFormats: [{
    ext: ".pdf",
    label: "PDF document (.pdf)",        // shown under File > Import
    icon: "file pdf outline",            // semantic icon name
    needsBackend: false,                 // optional, as for saveFormats
    needsConvert: false,
    load: function (filepath, filename, done, fail, progress) {
        // read the file (OfficePlatform.readBytes), convert it, then:
        done(body);                      // a body for cfg.deserialize
        // fail("message") on error; fail("cancelled") gives up quietly
        // progress("Reading page 3 of 9...") updates the busy panel
    }
}]
```

- **File > Import** (after Open recent) lists the formats; picking one asks
  for a file of that type (discarding unsaved changes first, as Open does).
- The result is a **new document named after the file**: `report.pdf`
  becomes `report.docx`, `filepath` stays null and the status bar says
  "Imported report.pdf - use Save to store it as .docx". Save therefore goes
  to Save As with the app's own extension - it never writes the source.
  The document starts clean, like a legacy import.
- `openPath` routes the extension to the importer too, so Open recent, a
  drop on the web edition and the open-with hash behave the same. Do not
  register the extension as a file association in `init.agi`: the format
  belongs to another app (a PDF double-click opens the PDF viewer).
- The framework shows a busy panel for the whole load; `load` only reports.

## Media, session snapshots and the close guard

**Never store large media as base64 in the model**: use
`OfficeApp.mediaUrl(vpath)` for storage picks and
`OfficeApp.blobToSrc(blob, name, cb, errcb)` for device/pasted blobs
(<=32 KB stays inline, bigger streams to the window's own
`tmp:/.appdata/Office/uploads/<window>/` via the system upload endpoint - an
inline picture would ride along on every save, a link is uploaded once). The
server reads both forms into the file at save time.

**Working copies are per window and temporary.** Everything under
`tmp:/.appdata/Office/` belongs to one editor window (`INSTANCE` in
`platform.js`): it is deleted when the window closes clean
(`OfficePlatform.releaseWorkdir()`, called by the close guard and on
`pagehide`), kept fresh while the window is open, and otherwise removed by the
nightly tmp sweep a day later. So never hand a working-copy link to another
window without copying it: a paste handler that inserts objects or HTML from
another window calls `OfficePlatform.adoptSrc(src, cb)` for each picture link
(`isForeignWorkingCopy(src)` says whether it has to), which copies it into this
window's own uploads. Slides (`adoptPastedMedia`) and Docs
(`adoptPastedImages`) do this. The framework also writes rolling session snapshots to
`user:/.appdata/Office/session/<app>.osession` (a small zip of the envelope
and its media, `office.packToFile`, written on the autosave tick while the
document is not saved to its own file; a save to the app's own format
deletes the snapshot instead of uploading the document twice) and offers "Restore from previous session" on blank startup. That
dialog's **Discard** button deletes the snapshot (document.agi
`session-delete`) so it stops prompting; **Start fresh** keeps it for a
later launch. The framework also intercepts the floatWindow close button
(overriding `ao_module_close`); a desktop shell goes through the same
`OfficeApp.requestClose` when its window's close button, Cmd+W or Quit is
used. With **AutoSave on** and a file the document can be written back to,
closing simply saves and closes. Otherwise (AutoSave off, never saved, a
format that cannot hold the document, or that save failed) it asks:
Cancel / Close without saving / Save & close. Either save runs behind a
modal progress panel (`saveWithProgress`: preparing, compressing, the
upload percentage, then the server write), so a large save never looks
like a frozen window; only a save that worked closes it.

## OfficeClipboard (common/clipboard.js) — cross-app copy/paste

Each app keeps a high-fidelity **text/plain** clipboard format (Slides
object JSON, Sheets TSV / chart-marker JSON). To move content *between*
apps, on copy also write a shared **text/html** snapshot, and on paste
consume it only after your own text/plain marker is absent.

```js
OfficeClipboard.imageHtml(src, w, h)     // "<img ...>"
OfficeClipboard.tableHtml(rows, {headerRow})   // rows: [[cellHtml,...]]
OfficeClipboard.svgImageSrc(svg)         // rasterizable SVG -> data: URL
OfficeClipboard.parse(html)  // -> {images:[{src,w,h}], tables:[[[cellEl]]],
                             //     text, html, hasContent}
OfficeClipboard.isMarker(text)   // true = another app's raw marker JSON;
                                 // never insert it as plain text
OfficeClipboard.writeAsync({html, text})  // menu-driven copies (no event);
                                          // noHistory: true keeps it out of
                                          // the Clipboard pane
OfficeClipboard.history()     // [{text, html, app, t}], newest first
OfficeClipboard.record({text, html}) / removeFromHistory(i) / clearHistory()
```

Copies reach the Clipboard pane's history on their own: `writeAsync`
records what it writes, and a window-level `copy` / `cut` listener records
what the app's own handler put on the event (or the selection, when the
app left the copy to the browser). Write menu copies through `writeAsync`,
not `navigator.clipboard` directly, so they are collected too.

Copy pattern (in a `copy`/`cut` event handler): set BOTH
`e.clipboardData.setData("text/plain", myMarker)` and
`setData("text/html", OfficeClipboard.imageHtml/tableHtml(...))`, then
`preventDefault()`. Paste pattern: honour your own marker first; else
`OfficeClipboard.parse(getData("text/html"))` and place images/tables/
text; guard the plain-text fallback with `!OfficeClipboard.isMarker(t)`
so a foreign marker never lands as literal JSON. Media picks stay as
`media?file=` links — Docs and Slides sit at the same `Office/<app>/`
depth, so the relative URL resolves in both.

## OfficeColorPicker (common/colorpicker.js) — shared color picker

The suite-wide replacement for `<input type="color">` (never use the native
input). A Google-Docs-style square-swatch palette + custom HSV picker +
eyedropper; recent custom colors persist in localStorage across all apps.

```js
OfficeColorPicker.open({ anchor: el, value: "#ff0000",
    allowNone: true, noneLabel: "No fill",
    onPick: function(hex){ /* "#rrggbb", or "" when none picked */ } });
OfficeColorPicker.close(); OfficeColorPicker.isOpen();
OfficeColorPicker.contains(node);   // focus-inside checks

// toolbar drop-in: a <button> that keeps input[type=color] semantics —
// .val() get/set plus "input"/"change" events on pick. After a
// programmatic .val(x), trigger "of-cp-refresh" to repaint the chip.
var $c = OfficeColorPicker.swatchInput({ id, title, value, allowNone, noneLabel });
```

## OfficeTextEditBar (common/textedit.js) — shared floating format bar

A PowerPoint-style mini toolbar (two rows) that floats above a
contenteditable element while it is being edited: row 1 = font family,
size, B/I/U, alignment; row 2 = text color, highlight (both via
OfficeColorPicker), insert/remove link. Operates on the live selection via
`document.execCommand`; the host just serializes the resulting innerHTML
afterwards. Used by Slides and Docs. `contains(node)` also treats focus
inside the color picker popup as "still editing" — hosts must use it in
their focusout checks.

```js
OfficeTextEditBar.show({
    anchor: el,                    // DOM element to float above
    fontSize: 24,                  // initial value in the size box
    onFontSize: function(px){…}    // fallback when no text is selected:
});                                // apply size to the whole object
OfficeTextEditBar.reposition();    // anchor moved/resized/zoomed
OfficeTextEditBar.hide();
OfficeTextEditBar.contains(node);  // host focusout check: focus inside the
                                   // bar still counts as "editing"
OfficeTextEditBar.isVisible();
// a host's own font controls while editing (the Slides ribbon):
OfficeTextEditBar.hasTextSelection();
OfficeTextEditBar.applyFontFamily(name); OfficeTextEditBar.applyFontSizePx(px);
```

Menu note: submenus (`sub:` items) render as body-level floating panels, so
they are never clipped by a scrolling menu — `closeAllMenus()` (and any menu
item click) removes them all. Context menus clamp to the viewport and scroll
when taller than it.

## Slides Stage 2 additions (slides.js)

Slide objects may carry: `group` (shared id; grouped objects select/move as
one), `props.anim` ("fade"|"slide"|"zoom" entrance, revealed click-by-click
in present mode), `props.link` ("#N" -> slide N, or an http(s) URL, followed
on click while presenting). New object types `video` / `audio` link their
media (the .pptx shows the poster frame; the file itself travels in the
editor copy the .pptx embeds). Each slide has
`transition` ("none"|"fade"|"slide"|"zoom"), written as PowerPoint's
fade / push / zoom, and `props.link` becomes an `a:hlinkClick`. A slide may
carry `hidden: true` ("Skip slide"): present.js walks past it except through
a click link, and pptx writes it as `<p:sld show="0">`. Text boxes support `<ul>`/`<ol>`
lists via execCommand; htmlToLines (mod/office) flattens them to bullet/number
prefixes for .pptx. present.js adds transitions, click-to-reveal animations,
laser pointer (L), interactive links, and a presenter-view popup.

## Imported-deck fidelity props (slides.js)

A deck opened from a `.pptx` / `.odp` carries the typography and geometry of
the file it came from, which the editor's own objects do not have. Every one
of these is **optional** — a document made in the editor omits them and falls
back to the stylesheet, so nothing here changes how a new deck looks.

| prop | on | meaning |
|---|---|---|
| `fontFamily` | text, shape | CSS font stack (latin + east-asian face, then a generic) |
| `valign` | text, shape | `top` / `middle` / `bottom` — the text box's vertical anchor |
| `pad` | text, shape | text insets `[top, right, bottom, left]` in px |
| `lineHeight` | text, shape | unitless line-height multiplier |
| `crop` | image | `[left, top, right, bottom]` fractions clipped off the source |
| `mask` | image | a shaped crop: a `SHAPE_KINDS` kind the picture is clipped to |
| `orig` | image | `{x,y,w,h}` the frame before the first crop — Reset image |
| `flipH` / `flipV` | image | mirrored horizontally / vertically |
| `recolor` | image | a re-colour preset key (`RECOLORS` in `slides_image.js`) |
| `bright` / `contrast` | image | adjustment offsets; 0 = leave alone, range ≈ -0.9..1 |
| `radius` | image, shape | corner radius in px |
| `opacity` | image | 0..1; 0 means fully opaque |
| `points` | line | the polyline a bent connector follows, relative to `x`/`y` |
| `arrowStart` | line | arrow head at the first point |
| `cellFill` | table | per-cell background colours, `rows`-shaped |
| `cellPad` | table | cell insets `[t, r, b, l]` in px |
| `cellAnchor` | table | per-cell vertical alignment: `""` (top), `middle`, `bottom` |
| `merges` | table | merged cells, `[row, col, rowSpan, colSpan]` per anchor; covered cells stay in `rows`, empty |
| `styled` | table | came with a table style: `cellFill`, the run colours / weights and the rules (`stroke`, `strokeW`, `"none"` = none) are the style's, and the editor adds no heading look |
| `html` | shape | rich paragraph HTML, used in place of the plain `text` |
| `fill` | shape, image | may be `#rrggbbaa` (a fill with alpha); on an image it is painted behind the picture |
| `fillGrad` | shape, image | a gradient fill `{kind, angle, cx, cy, stops}` (`fill` then holds its first colour) |
| `geom` | shape (`kind: "custom"`) | an imported freeform: `{paths: [{w, h, d, noFill, noStroke}]}`, M/L/C/Z in each path's own space |
| `adj` | shape, image | the preset's guides, for the presets drawn to PowerPoint's formulas; on an image, those of its `mask` (written to the picture's `prstGeom`) |
| `ph` | text | a placeholder: `title`, `subtitle` or `body`. Empty, the canvas prompts in it; written to and read from .pptx as `<p:ph>` |

A slide may carry `bgImage` (`{src, x, y, w, h, tile, opacity}`, placed in
slide px) or `bgGrad` (as `fillGrad`) besides `bg`. They are painted by the
slide surface's `::before` (`.sl-hasbg`, from `--sl-bgfill` / `--sl-bgop`),
not by a child element, so a surface's children stay exactly its objects -
`slides_pdf.js` and the hit testing count on that. The background dialog
keeps them until a colour (or the theme's background) is chosen.

The deck's `size` is 960 wide and as tall as the source's shape (960x720
for a 4:3 PowerPoint deck). `setSlideSize()` publishes it as `--sl-w`,
`--sl-h` and `--sl-ar`, which every slide surface in `slides.css` uses;
`SlidesApp.slideSize()` answers it for `present.js` and the exporters.

`props.html` is the same restricted HTML text objects use: one `<div>` per
paragraph carrying `text-align` / `line-height` / margins / `padding-left`,
one `<span>` per run carrying font, size, weight and colour, and — for a
bulleted paragraph — an absolutely positioned marker span that reproduces
PowerPoint's hanging indent. `renderObjectEl` renders it as-is, so anything
written into it must already be escaped.

**Cropping is a view, never a change to the pixels.** The object frame says
which part of the picture is visible; `props.crop` says which part of the
source that is. The two are tied together by one identity, which the crop
tool, the renderer and both format writers all rely on:

```
fullWidth = frame.w / (1 - crop.left - crop.right)      // and the same for h
fullLeft  = frame.x - crop.left * fullWidth             // where the whole picture sits
```

While the crop tool is open (`startCrop`, double-click a picture or the
toolbar's crop button) the object itself is hidden — `.sl-obj.sl-cropping` —
and `#slCrop` draws the whole picture ghosted with the kept part at full
strength on top. Dragging a grip moves the *frame*; dragging the picture
moves the *source underneath it*. Enter or a click outside applies, Esc
restores. **Reset image** clears `crop`, `mask`, `adj` and `radius`, puts the frame
back to `props.orig` (stamped the first time a picture is trimmed) and
corrects the height to the source's own aspect ratio.

`mask` maps onto a `prstGeom` on the `p:pic` in .pptx, so a shaped crop made
here and one made in PowerPoint are the same thing; the renderer draws it as
a `clip-path` built from `SlidesShapes.points()` at the frame's own size and
with the picture's `adj` - stated in percentages, so the clip follows the
frame as it is dragged. That is why the crop shapes are
the catalogue's polygons and not all of it: a curved outline would have to be
restated in pixels at every size.

## Picture tools (slides/slides_image.js)

`SlidesImageTools` owns everything that acts on a selected picture, so
`slides.js` stays about the document and the canvas. It never touches the
model directly — `init()` takes a host object of callbacks (`getImage`,
`commit`, `startCrop`, `setMask`, `resetImage`, …) and slides.js drives it
with `sync()` / `reposition()` from `setSel`, `commit` and `renderOverlay`.
**`init()` must run before `OfficeApp.init()`**: loading a document selects
objects, and that syncs the tools.

Three pieces:

- the **floating picture bar** — the text-edit bar's chrome (`.of-textedit-bar`,
  `.of-te-btn`) anchored under a selected image: crop, reset, format options.
  Crop and the crop shapes are one split control, the caret opening the grid.
- the **shape grid** — the crop shapes as icons rather than names, drawn by
  `shapeIcon()` from the same `SlidesShapes` geometry the canvas uses, so an icon
  cannot drift from the mask it applies.
- the **format panel** — `#slFormatPanel`, docked to the right of `#slMain`
  (it is a flex sibling, so the canvas re-fits itself via `relayout`): size,
  rotation and flips, position and align-to-slide, re-colour and the
  brightness / contrast / transparency adjustments.

`imageFilter(props)` is the single place that turns `recolor` + `bright` +
`contrast` into a CSS filter, so the canvas, the thumbnails, present mode and
the panel's own swatches cannot disagree — the swatches are the picture
itself seen through each filter, so the preview *is* the result.

The presentation body may also carry `fonts`: `[{family, weight, style, src}]`
where `src` is a font-file data URL taken from the source deck's embedded
fonts. `normalizeBody` installs them as `@font-face` rules in a single
page-level `<style id="slEmbeddedFonts">`, shared by the editor, the
thumbnails, present mode and print.

## OfficeCharts (common/charts.js) — for Sheets and Slides

```js
var svg = OfficeCharts.renderToString(spec, width, height); // svg string
OfficeCharts.render(containerEl, spec);                     // fit container
OfficeCharts.elements(spec, width, height); // the shapes, [[tag, attributes, text], ...]
                                            // for drawing it elsewhere (the Sheets PDF)
// spec: { type:"bar"|"line"|"pie", title, labels:[…],
//         series:[{name, values:[…], color?}],
//         options:{ legend, gridlines, stacked } }
```
Text inherits `currentColor` → theme-aware automatically.

## Document fonts (common/fonts/, OFL)

`OfficeFonts` (`common/fonts.js`) owns the families the suite ships with
itself and the rules for falling back between them. Read
[`fonts/README.md`](fonts/README.md) before touching the files.

```js
OfficeFonts.MENU                    // family names for a font picker
OfficeFonts.stack("Arial")          // -> "Arial, Noto Sans, Noto Sans TC, …"
OfficeFonts.isShipped("Noto Sans TC")
OfficeFonts.faceFor(family, bold, italic)   // -> { url, synthBold, … } | null
OfficeFonts.preload(["Noto Sans TC"])       // -> Promise
OfficeFonts.substitute(families, skip, { lines: "powerpoint" })  // -> Promise<changed>
OfficeFonts.familiesIn(htmlOrJson)          // families its font-family rules name
OfficeFonts.substituteOf(family)            // -> { via, adjust, kind, twin } | null
OfficeFonts.ready()                         // -> Promise, substitutions in place
```

**A missing font keeps its width.** `substitute()` gives every family a
document names that this machine lacks an `@font-face` of its own. A family
with a metric twin the suite ships (`TWINS`: Calibri -> Carlito) is drawn in
that file, unscaled (`twin: true`). Any other is drawn from the closest
installed face (a metric twin first - Liberation Sans for Arial - else one of
the same kind) and scaled with `size-adjust` until its average advance on a
fixed sample (pangrams plus plain prose, so letters weigh as in real text)
matches the original's (`METRICS`, measured from the real font files). Lines then break
where they did for the document's author. The stand-in is measured in this
browser, so whatever face `local()` really resolved is what gets scaled.
Vertical metrics come along: with `lines: "powerpoint"` (Slides) ascent and
descent are stated so they add up to PowerPoint's 1.2 em line, which puts the
baseline where PowerPoint does; without it (Docs) the stand-in keeps the
fallback face's line height, the one the Docs layout was tuned to (a twin
keeps the line height of its kind's usual stand-in, Arial for sans). A family
the document embeds (`skip`) or one that is installed is left alone - except
that under the PowerPoint line model an installed font in `METRICS` gets a
face of itself to restate its metrics, kept only when every style draws
exactly what the installed font does. The PDF core embeds a twin's shipped
face and draws any other substituted family in the standard font of its
stand-in's kind (`resolveChar`). Neither the editors nor the PDF core apply
standard ligatures (`font-variant-ligatures: no-common-ligatures`,
`embedFont(..., { features: { liga: false } })`): Office never joins "ti".

**Every font-family a document carries must go through `stack()`.** A bare
family name sends any character it has no glyph for to whatever the machine
happens to have — and a system font's bytes cannot be embedded, so that text
can only reach a PDF as a picture. The tail `stack()` appends is what keeps
it exportable. This applies on the Go side too: `fonts.StackFor`
(`mod/office/pptx/text.go`) appends the same list to every stack an import
writes, and the two lists have to stay in step.

## Slides shape geometry (slides/slides_shapes.js)

`SlidesShapes` owns every shape the Slides editor draws, named after the
PresentationML preset it is. Paths use only `M`, `L`, `C` and `Z`, which is
what lets the canvas, `clip-path: path()` and the PDF exporter share one
geometry.

```js
SlidesShapes.path(kind, w, h, adj) // "M0 0L100 0..." ("" if unknown)
SlidesShapes.customPath(geom, w, h, which) // a "custom" shape's paths, stretched over w x h
SlidesShapes.detail(kind, w, h, adj) // markings to stroke, or ""
SlidesShapes.points(kind, w, h, adj) // polygon corners, or null for a curved one
SlidesShapes.handles(kind, w, h, adj)  // [[x, y], ...] its adjustment handles
SlidesShapes.dragHandle(kind, i, w, h, x, y, adj) // every guide, with handle i at (x, y)
SlidesShapes.icon(kind, size)      // the same outline as a small SVG
SlidesShapes.canonical(kind)       // preset spelling -> catalogue name
SlidesShapes.isOpen / evenOdd / label / defaultSize / CATEGORIES
```

Adding a shape means adding it here and nowhere else - the picker, the
crop-shape grid, the canvas and the export all read from this one table.
Keep the names in step with `prstToShapeKind` (`mod/office/pptx/reader.go`).

The common presets follow PowerPoint's own formulas (`presetShapeDefinitions`):
their features are sized from the shorter side and read the guides a deck
states (`av(adj, "adj", default)`), so a long flat chevron keeps a shallow
point and a deck's own `<a:avLst>` is honoured - every preset that has
adjustments except the ribbons and scrolls. Angle guides (pie,
chord, arc, block arc, circular arrow) are 60000ths of a degree, clockwise
from three o'clock, and *visual*: `Path.arcTo(wR, hR, stAng, swAng)` is
PresentationML's own arc, continuing from the pen, and converts them to the
ellipse's parameter itself. A geometry function is called as `pts(w, h, adj)` /
`path(w, h, adj)` (and `detail(w, h, adj)`); one that ignores `adj` draws
at its defaults.

An entry with `adj: { defaults, handles }` can be reshaped on the canvas:
each handle is `{ pos(w, h, a), set(w, h, x, y) }` - where its yellow
diamond sits for the resolved guides `a`, and the guides that put it at a
dragged point. `ssLen()` builds the usual one (a length in the shorter side
along one axis), `share()` a share of one side, `polar()` an angle on the
frame's ellipse, and `fit()` any other: it only needs the handle's position
and finds the guide value that puts it nearest the pointer, which is how the
curved arrows, braces and arrow callouts (guides with no simple inverse) get
theirs. The defaults must
be PowerPoint's, because `dragHandle` writes every guide and the `.pptx`
writer passes them on as they are; the stars are the one exception (they
keep the editor's older, rounder default until a handle is dragged).

`ALIASES` holds the three names the editor used before this file existed
(`round`, `arrow`, `star`). They are not shapes any more - `normalizeBody()`
rewrites them through `canonical()` as a document loads, so nothing
downstream has to know about them.

## OfficePdfRead (common/pdfread.js) — reading a PDF's pages

The front half of a PDF import: each page as plain data an app rebuilds a
document from (Docs: `docs/docs_pdfimport.js`). It loads pdf.js on first use
and walks the page's operator list with a reader's graphics and text state,
so text keeps its font, size and colour. Coordinates are PDF points from the
page's top-left.

```js
OfficePdfRead.open(bytes, { password: function (retry, cb) { cb(pw | null); } })
    .then(function (doc) {
        doc.numPages;
        return doc.page(1);              // counts from 1
    }).then(function (page) {
        page.width; page.height;         // pt
        page.runs;     // [{text, x0, x1, top, bottom, base, size, color, invisible,
                       //   angle, spaceBefore, letterSpacing, vertical,
                       //   font: {family, bold, italic, mono, serif, symbol, raw}}]
        page.images;   // [{x0, y0, x1, y1, mask, canvas() -> Promise<canvas|null>}]
        page.shapes;   // [{x0, y0, x1, y1, fill, stroke, lw, rect, curve, segs}]
        page.links;    // [{x0, y0, x1, y1, url}]
        page.render([x0, y0, x1, y1], scale);   // a region as a canvas
        page.release();                  // when done with the page
    });
OfficePdfRead.familyOf("ABCDEF+TimesNewRomanPS-BoldMT")   // "Times New Roman"
```

A picture's canvas carries `_opaque` (no transparency in the source), which
is how an importer chooses JPEG over PNG.

## Vendored libs (common/lib/, MIT unless noted)

- `pdfjs/` — pdf.js 2.7.570 (Apache-2.0, `pdfjs/LICENSE`) with its
  `cmaps/` for CJK text, the same build Drive ships. **Loaded on demand** by
  `common/pdfread.js` (the PDF import only); never from a page's `<script>`.

- `marked.min.js` — Markdown → HTML (Docs import)
- `pdf-lib.min.js` — PDF generation (global `PDFLib`). Used by the Slides
  and Docs PDF exports, which build the file in the browser out of real PDF
  objects (`slides/slides_pdf.js`, `docs/docs_pdf.js`) on the shared
  `common/pdfcore.js` (`OfficePdfCore`: font resolution against the shipped
  faces, text runs, clip paths, raster fallback) — load it after pdf-lib.
  Docs and Slides hand the actual PDF assembly to a Web Worker:
  `common/pdfworker.js` (which `importScripts` pdf-lib, fontkit and
  `common/pdfdraw.js`) turns a plain-data job into the file - Docs writes a
  display list, Slides a recording of its pdf-lib calls
  (`OfficePdfDraw.recorder()`). Load `pdfdraw.js` in the page too: it
  starts the worker (`OfficePdfDraw.run`) and is the fallback when none
  can start.
- `fontkit.umd.min.js` — `@pdf-lib/fontkit`, which is what lets `pdf-lib`
  embed a font of our own. **Loaded on demand, not from the page**: it is
  the largest script here and only an export needs it (`loadFontkit` in
  `common/pdfcore.js` injects the tag). Its subsetter has sharp edges that the
  shipped fonts are built to avoid — see `fonts/README.md`.
- `html2canvas.min.js` — DOM → canvas (Slides PNG export). **Not** the
  first choice for the PDF export's raster fallback: it re-implements
  layout over a clone and re-wraps mixed-script text. That path uses an
  SVG `<foreignObject>` so the browser lays out its own content, and only
  falls back here if that fails outright.

## Start-up splash (common/splash.js)

An app can show a splash while it starts and opens its document (all three do):
`<script src="../common/splash.js" data-app="Docs" data-size="1080x700"></script>` as the **first element of `<body>`**, with the
app's stylesheets and scripts after it rather than in `<head>` (they would hold
the first paint back). Inside a web desktop float window it is a coloured card
in a small window that grows to `data-size` when ready, both centred on the desktop
(register the app with an `InitFWSize` of 480x320 so the window opens at that
size); in a full tab the same card fills the page. Its artwork comes from
`img/splash/` (`<app>.svg`, `arozos.svg`, and the `shape_top` / `shape_bottom`
masks); `data-icon` overrides the icon. Apps other than docs/sheets/slides get
the suite card (ArozOS mark and a progress bar). It
styles itself. `OfficeApp` drives it: `setStatus` / `showBusy` text becomes its
status line, and it goes away when the opened document is on screen, a dialog
opens, or an error is reported. An app with an asynchronous importer calls
`OfficeApp.documentLoaded()` when the document is in, and
`OfficeApp.splashStep(msg, fn)` to show a step before synchronous work (it runs
`fn` straight away when there is no splash).

## Testing without a full ArozOS server

`python -m http.server 8123 --directory src/web` then open
`http://localhost:8123/Office/docs/index.html`. ao_module tolerates running
outside the desktop; `vfsLoad/vfsSave` and file selectors will fail politely
(no ArozOS backend) — all pure-front-end features must still work. Run
`node --check app.js` for syntax. Do not add build steps.
