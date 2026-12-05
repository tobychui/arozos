---
title: ocr
section: ocr
order: 195
---

The `ocr` library reads the text in pictures. The engine is Tesseract
compiled to WebAssembly and run inside ArozOS (`mod/ocr`), so nothing has
to be installed on the host and it works on every platform ArozOS builds
for. English (`eng`), Traditional Chinese (`chi_tra`), Japanese (`jpn`) and
German (`deu`) ship with ArozOS; an administrator adds others in **System
Settings > AI Integration > Text Recognition** (downloaded from
tessdata_fast or uploaded as a `.traineddata` file). The library is missing
(`requirelib` returns `false`) only when the host started without the
engine.

Reading takes a moment: about half a second to a few seconds per picture,
more with each language added. The server reads one picture at a time (two
on machines with 8 or more CPUs) and queues the rest, so read in the
background or a few pictures per request, as the Photo app does.

## `ocr.recognize(file, options)` → object
Reads the text in a picture: JPEG, PNG, GIF, BMP, TIFF, WebP, HEIC, or the
embedded preview of a camera RAW file, up to 80 MB and 120 megapixels
(the same loader as `imagelib.renderPreview`). `file` is a virtual path the
user may read; a path relative to the script is accepted. The picture is
turned upright by its EXIF orientation, made gray, scaled (see `maxSide`,
small pictures are enlarged) and smoothed when it is noisy, as photos
taken in dim light are.

Options (all optional):

| Option | Default | Meaning |
|---|---|---|
| `languages` | `"eng"` | Languages in the picture: `"eng+chi_tra"` or `["eng", "chi_tra"]`, at most 6. Each must be installed. |
| `mode` | `"auto"` | Page layout: `auto` (columns and blocks in reading order), `sparse` (as much text as possible in no order: busy photos), `column`, `block`, `line`, `word` |
| `minConfidence` | `0` | Words read with less confidence (0-100) are left out. 60 keeps most real words and drops most noise. |
| `maxSide` | `2400` | The longer side is scaled down to this many pixels |
| `timeout` | `120` | Seconds; at most 600. When it runs out, the text read so far is returned with `partial: true`. |
| `lines` | `true` | `false` leaves out `lines` (smaller result when only the text is wanted) |

Returns:

```javascript
{
    text: "PLATFORM 9\nExit to Harbour Road",  // lines joined with \n, blocks with a blank line
    confidence: 96.4,        // mean word confidence, 0-100 (0 when nothing was read)
    lines: [{ text, confidence, block, box: {x, y, w, h},
              words: [{ text, confidence, box: {x, y, w, h} }] }],
    width: 2400, height: 1600,   // the picture, upright; boxes are in these pixels
    languages: ["eng"],
    partial: false,
    duration: 1098           // milliseconds
}
```

Chinese and Japanese lines keep no spaces between characters. A picture
without text returns `text: ""`, not an error.

Throws `OCRError` when the picture cannot be opened (`cannot open picture
<vpath>: ...`), an option is wrong, a language is not installed or the
reading fails; `PermissionDenied` when the user may not read the file.

```javascript
requirelib("ocr");
try {
    var r = ocr.recognize("user:/Photo/receipt.jpg", { languages: "eng+chi_tra", minConfidence: 60, lines: false });
    sendJSONResp({ text: r.text });
} catch (e) {
    sendJSONResp({ error: e.message });
}
```

## `ocr.languages()` → array
The languages that can be used now: `[{ code, name, builtin, added,
installed, size }]`, `name` in English, `added` when an administrator
downloaded or uploaded it (an added model replaces a built-in one of the
same code), `size` in bytes.

## `ocr.hasLanguage(code)` → boolean
`true` when `code` can be used now. Check before reading with a language a
user chose earlier: an administrator may have removed it since.

## `ocr.version`
The Tesseract version of the engine, e.g. `"5.5.5"`.
