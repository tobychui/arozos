# tesseract — the OCR engine of ArozOS

Builds the text recognition engine that
[`src/mod/ocr`](../../src/mod/ocr/) embeds: **Tesseract 5.5.5** (LSTM engine
only) and **Leptonica 1.87.0** compiled to one WebAssembly module for WASI
preview 1, which ArozOS runs with wazero. The result is
`tesseract.wasm.gz` (about 0.7 MB) plus the licences of the code inside it.

```bash
cd scripts/tesseract
sh build.sh          # compile into dist/ (downloads sources and wasi-sdk)
bash install.sh      # copy dist/ into src/mod/ocr/engine/
```

`src/Makefile` does the same when `src/mod/ocr/engine/tesseract.wasm.gz` is
missing: every platform target depends on it, or run `make ocr-engine` in
`src/`. If `dist/` already holds a build it is installed without compiling.
`go build` alone does not build the engine, it needs the file in place.

## build.sh

Needs `sh`, `curl`, `tar`, `make` and `gzip`; no C compiler of the host is
used. Everything downloaded is checked against a pinned SHA-256:

- the Tesseract and Leptonica source releases;
- the wasi-sdk 34 toolchain for this machine (Linux x86_64 / arm64 /
  riscv64, macOS x86_64 / arm64). Elsewhere, or to use your own copy, set
  `WASI_SDK` to an extracted `wasi-sdk-34.0-<arch>-<os>` folder.

Options: `WORK` (downloads, toolchain and objects, default
`$TMPDIR/arozos-ocr-build`, kept between builds), `JOBS` (parallel compiles,
default 4), `OUT` (default `dist/tesseract.wasm.gz`; the licences go next
to it).

It generates the headers cmake / configure would (`version.h`,
`endianness.h`), turns the one `throw` of the engine (a damaged dropout
layer in a model) into a trap, which `mod/ocr` turns into an error, and runs
the `Makefile`. That compiles the Tesseract sources of
`cmake/SourceLists.cmake` without the legacy engine, the C API, renderers,
training tools and graphics, plus all of Leptonica with
`config/*/config_auto.h` (no image format libraries: the shim hands over raw
gray pixels).

## install.sh

Checks that `dist/tesseract.wasm.gz` is a gzipped WebAssembly module and
copies it with `LICENSE-tesseract.txt` and `LICENSE-leptonica.txt` into
`src/mod/ocr/engine/`. `bash install.sh <folder>` installs from another
folder holding the same three files.

## Files

| File | What it is |
|---|---|
| `build.sh` | Fetches and checks the sources and toolchain, prepares them, runs the Makefile |
| `Makefile` | The compile and link rules (run through `build.sh`) |
| `shim.cpp` | The functions Go calls (`ocr_init`, `ocr_set_variable`, `ocr_recognize`, `ocr_result`, ...). Change it and `workerExports` in `src/mod/ocr/worker.go` together |
| `wasi_stubs.c` | `tmpfile` / `mkstemp`, which WASI lacks, failing cleanly. Leptonica refers to them only in code OCR never reaches |
| `config/` | `config_auto.h` of Leptonica and Tesseract for this build |
| `install.sh` | Copies `dist/` into the Go module |

## Licences

Tesseract is Apache-2.0 and Leptonica BSD-2-Clause; both texts are copied
next to the built module and installed with it. The scripts here are part of
ArozOS (GPLv3).
