# licensegen

Builds `src/web/SystemAO/info/license/licenses.json`, the list shown in System
Settings > About > Open Source. Never edit that file by hand.

```
cd scripts/licensegen
go mod download -C ../../src   # once, so the license files are on disk
go run .
```

It collects:

- **Go modules** linked into a release binary (`go list -deps` for every
  target of `src/Makefile`), with the license files from the module cache, and
  the Go standard library. Nothing to maintain unless it stops on a module
  whose license it cannot find or recognise: review that license (see rule 3
  in `CLAUDE.md`), then add a `goOverrides` entry.
- **Fonts**: every TTF / OTF in the `fontDirs` of `components.json`, read from
  the font's own name table.
- **Everything else** (vendored JavaScript, WebAssembly engines, artwork, Go
  code copied into the tree): the `components` of `components.json`.

## When to run it

- After adding, removing or upgrading a Go dependency. A test in `src/`
  (`license_list_test.go`) fails when `go.mod` names a module the list does
  not know.
- After vendoring a JavaScript library, engine, font or picture. Nothing
  detects this: add the entry to `components.json` yourself.

## An entry of components.json

```json
{"name": "jQuery", "version": "3.4.1", "category": "web", "license": "MIT",
 "url": "https://jquery.com/", "copyright": "Copyright (c) ...",
 "usedBy": ["Desktop"], "note": "", "files": []}
```

`category` is `web`, `go`, `engine`, `font` or `media`. `files` are license
files relative to `src/`; without them `texts/<license>.txt` is used with the
copyright line filled in.
