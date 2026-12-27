# Photo Studio

A layered photo editor for ArozOS with a raw developer in front of it. It opens
and saves PSD files, and its menus, tools, panels and keys follow the desktop
editor photographers know from that format. It replaces Pixel Studio and shares
no code with it, except for parts of the raw decoder, which were taken over and
reworked.

Everything runs in the browser and needs WebGL 2. The ArozOS backend only reads
and writes files, preferences (`backend/prefs.js`) and larger presets
(`backend/files.js`). No third-party JavaScript is used.

**Naming rule:** the app, its code, comments, icons and UI text never name
another vendor's editor or its products. File formats go by their format names
(PSD, PSB, ABR, DNG). The few vendor words left in `js/io` are values the file
formats themselves require.

## File formats

| Format | Open | Save | Notes |
|---|---|---|---|
| `.psd`, `.psb` | yes | yes | 8 and 16 bit RGB and grayscale with layers, masks, effects, type, shapes, smart objects, channels, paths and guides. CMYK, Lab, indexed and 32 bit files are converted when opened, with a note |
| `.ora` | yes | yes | layers as pixels |
| `.jpg`, `.png`, `.webp`, `.avif`, `.gif`, `.bmp`, `.tif` | yes | yes | PNG and TIFF also with 16 bit. AVIF only where the browser can write it |
| `.heic`, `.heif`, `.tga`, `.svg` | yes | no | HEIC through the browser or the server's `/media` |
| `.arw`, `.dng`, `.nef`, `.cr2`, `.cr3`, `.orf`, `.raf`, `.rw2`, `.pef`, `.srw` and others | yes | no | through the raw window; its settings are remembered per file |
| `.abr`, `.pat`, `.grd`, `.asl`, `.csh`, `.aco`, `.ase`, `.act`, `.gpl`, `.cube`, `.3dl`, `.look` | presets | some | brushes, patterns, gradients, styles, shapes, swatches, colour tables |

- **What the app does not understand stays in the file.** A layer keeps the
  original bytes of each part next to the object read from it (`layer.src`) and
  unknown blocks in `layer.keep`. The writer uses the bytes again as long as the
  object is still the same one.
- **Documents with a wide colour profile** keep their numbers. The screen, flat
  files and the clipboard get them converted to sRGB (`wide`, `toSRGB` in
  `js/core/icc.js`); *Edit > Convert to sRGB* changes the document itself.
- **A raw file whose data cannot be read** (CR3, compressed RAF) opens with the
  picture the camera stored in it, and the window says so.
- **Raw formats tested with real files so far: ARW and DNG.** The readers of the
  other formats were written from their descriptions, so try a file of the camera
  before relying on one.

## What is left out

Timeline, slices, 3D, smart filters, brush texture and dual brush, the Contour
and Texture pages of bevels, knockout and channel choices in the Blending
Options, noise gradients, CMYK documents. The crop tool moves the box, not the
picture. The raw window has no spot removal, red eye tool, adjustment brush or
graduated filter. Notes, colour samplers and counts last until the document is
closed.

## How it is built

ES modules, no build step. `js/core` and `js/io` never touch the page, so the
tests run them in Node.

- **A document is a value that never changes.** Every edit makes a new state
  that shares what stayed the same; the history is a list of states
  (`History` in `js/core/model.js`). Never write into a state: use `patch`,
  `put` and `commit`. Pixels are `Raster`s, tiles of 256 px that are copied only
  when written. Old steps go when they hold more than 1.6 GB.
- **The renderer** (`js/app/gl.js`) draws a state with WebGL 2 in pages and only
  repeats what differs from the last state. A layer field it draws from must be
  in `LOOK` (`js/core/model.js`), or changes to it stay invisible. The same code makes the pixels for
  saving, so the screen and the file agree. Effects, blend modes and text edges
  were fitted to PSD files with a stored composite; check with such files after
  changing `shaders.js`.
- **Filters** run in workers (`js/app/jobs.js`), tools and dialogs load on first
  use. A tool is an object with `down`, `move`, `up`, `bar` and so on
  (`js/app/tools/*`), a command a `cmd(...)` line in `js/app/menus.js`.
- **Keys** are part of the command and can be changed by the user. Browsers keep
  Ctrl+N, Ctrl+T and Ctrl+W, so Alt+N, Alt+T and Alt+W do the same.
- **Files from outside are untrusted.** Readers check lengths, sizes and depth;
  keep that up and add a damaged-file test for every new format.

| Folder | What it holds |
|---|---|
| `js/core/` | pixels, blending, adjustments, filters, brushes, selections, paths, transforms, healing |
| `js/io/` | file formats: PSD (`psd.js`, `psdparts.js`, `psdwrite.js`, type in `engine.js`), PNG, TIFF, ORA, GIF, BMP, TGA, presets, colour tables |
| `js/raw/` | raw files: containers (`rawfile.js`), decompression, demosaicing (`cook.js`), settings and looks (`look.js`), the graphics card part (`gldev.js`) |
| `js/app/` | the interface: `state.js` (app state, `T()`), `menus.js`, `commands.js`, `stage.js` (canvas), `ops.js` and `docops.js` (what commands do), `develop.js` (raw window), `files.js`, `tools/`, `panels/`, `dialogs/` |
| `backend/` | AGI scripts for preferences and preset files |
| `locale/` | translations; the English text is the key |
| `img/` | the icons, drawn as SVG. `desktop_icon.psd` and `file_icon.psd` are the sources of the icons Pixel Studio had, not of the ones in use |

Every file starts with a comment on what it holds.

## Texts

Every text goes through `T("...")`. A new one needs an entry in every language of
`locale/photostudio.json`, which the locale test checks (`"Name..."` uses the
text of `"Name"`). Dialogs are in the page, never `alert` or `confirm`.

## Tests

```bash
node tests/run.mjs          # all
node tests/run.mjs psd      # the files whose name contains "psd"
```

`tests/gl.html` checks the renderer against the reference in `js/core/blend.js`;
open it through a web server (`window.results` holds the outcome).
