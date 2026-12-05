# mod/ocr

Reads the text in pictures. It backs the AGI `ocr` library
(`mod/agi/agi.ocr.go`), the **Text Recognition** page in System Settings >
AI Integration (`src/ocr.go`, `web/SystemAO/advance/ocr.html`) and the text
search of the Photo app (`web/Photo/textreader.agi`).

## How it works

The engine is **Tesseract 5.5.5** (LSTM engine only) with **Leptonica
1.87.0**, compiled to one WebAssembly module for WASI preview 1
(`engine/tesseract.wasm.gz`, 0.7 MB) and run by
[wazero](https://github.com/tetratelabs/wazero). There is no CGO, no system
library and no external program, so it builds and behaves the same on every
target in the Makefile. wazero compiles the module to machine code on amd64
and arm64 on first use (half a second on a desktop, longer on small boards;
kept in `system/cache/ocr` so a restart skips it) and interprets it
elsewhere, which is several times slower.

- **Nothing runs until the first picture.** `NewEngine` only records options.
- **Workers.** Each worker is one WebAssembly instance holding the models of
  one language set (`eng+chi_tra`). One picture is read at a time, two on
  machines with 8 or more CPUs; the rest wait. A worker is reused for the
  same languages, reloaded for others, rebuilt after a trap or once its
  memory passes 768 MB (hard limit 1.5 GB), and freed after two idle
  minutes. The compiled module is dropped after ten.
- **Time limits.** Tesseract stops itself at the reading's timeout and
  returns what it read (`Partial`); the context is a hard stop 30 s later.
- **Preparing the page** (`prepare.go`). The caller passes an upright
  picture. It is made 8 bit gray (transparent parts white), scaled down to
  `MaxSide` (2400) or up when it is small (screenshots read better bigger),
  and smoothed with a 3x3 binomial filter when its noise, measured with
  Immerkær's estimate, is 2 gray levels or more. Photos from phones in dim
  light measure 3 to 15 and screenshots under 1. Without the smoothing the
  noise breaks the page into specks and the layout analysis finds no text.
- **Thresholding.** Every worker sets `thresholding_method=2` (Sauvola,
  `engineVariables` in `worker.go`), which picks black and white from the
  neighbourhood of each pixel. Tesseract's default, one Otsu threshold for
  the page, loses text in shadows and on uneven backgrounds.
  `TestUnevenLightReads` and `TestNoisyPhotoReads` fail without these two.

## Languages

The models are the "fast" LSTM models of
[tesseract-ocr/tessdata_fast](https://github.com/tesseract-ocr/tessdata_fast),
pinned to one commit in `catalog.go` so a download is always the same file.

- **Built in** (embedded, gzipped, in `tessdata/`): `eng`, `chi_tra`, `jpn`,
  `deu`.
- **Added** by administrators into `system/ocr/tessdata/` as
  `<code>.traineddata`: downloaded from the pinned commit (`catalog.go`
  lists every model with its size) or uploaded (at most 96 MB, checked to be
  a Tesseract model). An added model replaces a built-in one of the same
  code; removing it brings the built-in one back.
- `osd` and `equ` are left out: they need the legacy engine, which this
  build does not have.

Admin endpoints (`src/ocr.go`, all admin only): `/system/ocr/languages`,
`/system/ocr/download`, `/system/ocr/upload`, `/system/ocr/remove` and
`/system/ocr/test` (reads an uploaded picture, for the settings page).

## The engine file

`engine/tesseract.wasm.gz` and the two licence files next to it are built
outside the Go module, by [`scripts/tesseract/`](../../../scripts/tesseract/)
(read its `README.md`): `build.sh` compiles the pinned Tesseract and
Leptonica into `scripts/tesseract/dist/`, and `install.sh` copies the result
here. `go build` needs the file, since it is embedded; `make` in `src/` runs
both scripts when it is missing (`make ocr-engine`). Rebuild only to change
Tesseract, Leptonica or the C shim; when the shim's exports change, change
`workerExports` in `worker.go` with them.

## Licences

| Part | Licence | Where |
|---|---|---|
| Tesseract (in `engine/tesseract.wasm.gz`) | Apache-2.0 | `engine/LICENSE-tesseract.txt` |
| Leptonica (in `engine/tesseract.wasm.gz`) | BSD-2-Clause | `engine/LICENSE-leptonica.txt` |
| tessdata_fast models (built in and downloaded) | Apache-2.0 | `tessdata/LICENSE` |
| wazero (Go module) | Apache-2.0 | its module |

The rest of this package is part of ArozOS (GPLv3).

## Tests

```bash
cd src && go test ./mod/ocr/ ./mod/agi/ -run 'OCR|Recognize|Prepare|Noise|Smooth|Language|Reads'
```

The tests read pictures drawn with the Go fonts, so they need no files.
`language_test.go` serves downloads from a local test server instead of
GitHub.
