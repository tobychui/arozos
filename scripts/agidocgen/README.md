# agidocgen — the AGI developer documentation

This folder builds the AGI documentation site (reference, guides and a
browser playground) into [`docs/agi/`](../../docs/agi/). That folder is
**gitignored and built locally**: nothing here changes the published
os.aroz.org site or its links. The HTML is generated; edit the sources here
and run the generator, never the files in `docs/agi/`.

```bash
cd scripts/agidocgen
go run .                  # build docs/agi, including the playground engine (WebAssembly)
go run . -serve :8132     # build, then serve it at http://localhost:8132/agi/
go run . -nowasm          # skip the WebAssembly build (the playground then shows an error)
go test ./...             # generator tests, engine tests, and every sample run through the engine
```

The `agi-docs` entry in [`.claude/launch.json`](../../.claude/launch.json)
runs the `-serve` form. The server only serves files: after editing a source,
run `go run .` again and reload the page.

It is its own Go module (`imuslab.com/arozos/agidocgen`), so it never touches
the ArozOS build in `src/`. Dependencies: `github.com/robertkrimen/otto`
(MIT, the same interpreter ArozOS uses), `github.com/yuin/goldmark` (MIT),
and their indirect `golang.org/x/text` (BSD-3) and `gopkg.in/sourcemap.v1`
(BSD-2).

## Where the content comes from

| Source | What it gives the site |
|---|---|
| [`src/web/Terminal/docs/api.json`](../../src/web/Terminal/docs/api.json) | The function list of every library: names, signatures, return types, one-line descriptions, examples and versions (`since`, `changes`, see below). The same file is the Terminal app's in-app help, so the two never disagree |
| [`src/mod/agi/agi.go`](../../src/mod/agi/agi.go) | The runtime version (`AgiVersion`) shown in the header |
| `pages/*.md` | Guides (introduction, paths, libraries, runtime, ...). Front matter: `title`, `summary`, `order` |
| `reference/<library>.md` | The long-form text of each library page, seeded from [`src/mod/agi/README.md`](../../src/mod/agi/README.md). A heading that starts with a backticked signature (`` ## `filelib.readFile(vpath)` → `string` ``) becomes a function card and is paired with its api.json entry |
| `samples/NN-<id>.agi` | Playground samples (see below) |
| `templates/`, `static/`, `icons/` | Page templates, styles and scripts, and the inline SVG icons (the sitegen icons are reused too) |

A library page lists every api.json function of its section. Functions that
have a heading in the Markdown get its text; the rest are placed after their
api.json neighbour with the api.json description. Every build prints a
**drift report**: functions documented in Markdown but missing from api.json
(so the Terminal's help lacks them), api.json functions without a heading,
and pages or sections that exist on one side only. Fix drift by adding the
missing entries to api.json (one object per library section, see the
maintainer note in the AGI README) or a heading to the reference page.

## Version labels

Every api.json entry names the AGI version it first shipped in, and may list
later versions that changed it:

```json
"since": "3.0",
"changes": [{ "version": "4.1", "note": "Reads RAR archives." }]
```

The card shows `v3.0` next to the function name, a `changed v4.1` label and
the note under the description; the function index of each page has a version
column. A version is the `AgiVersion` constant
([`src/mod/agi/agi.go`](../../src/mod/agi/agi.go)) of the build that first
had the function, and `1.0` for functions older than the constant (it first
appeared as `1.1` in October 2020). The first labels were traced from git
history: the first commit that defined each function, and the `AgiVersion`
in that commit's tree.

When you add a function, bump `AgiVersion` and give the entry that version as
`since`; when you change what an existing one does, add a `changes` entry.
The drift report lists entries without `since`, versions newer than
`AgiVersion`, and changes that are not after `since` and in order, and
`TestAPIVersionLabels` fails on them.

## The playground

`playground.html` runs AGI scripts in the browser with the real Otto
interpreter, compiled to WebAssembly.

| Path | Role |
|---|---|
| `playground/` | The engine (package `playground`): a fresh VM per run, the AGI globals and functions, an in-memory drive with `user:/`, `tmp:/` and `web:/`, and the libraries. Pure Go, tested natively |
| `cmd/agiwasm/` | The WebAssembly entry point (`GOOS=js GOARCH=wasm`); exposes `agiPlayground.run/wsPush/wsClose/defaults` |
| `static/playground/worker.js` | Loads `agi.wasm` in a Web Worker. Stopping a run terminates the worker and starts a new one |
| `static/assets/playground.js` | The page: file tree, editor, output, tool windows, samples. The workspace (files, request, mocks, stored state) is kept in IndexedDB |

How the engine matches ArozOS:

- **Two run modes, decided by where the script is saved.** In `web:/` (the
  WebApp folder) it runs like `/system/ajgi/interface`: POST fields become
  globals, a JSON body also sets `POST_data`, and `includes()` / `execd()`
  resolve against the script's folder. On `user:/` or `tmp:/` it runs like a
  serverless endpoint with `REQ_METHOD`, `getPara`, `postPara` and `readBody`,
  and relative paths start at the script's folder.
- **Runs natively:** the core functions and DB, user functions, `filelib`,
  `imagelib` (JPEG, PNG, GIF), `ziplib` (zip, tar, tar.gz, gz; not 7z),
  `appdata`, `share`, `notification`, `scheduler`, `websocket` and `delay`.
  The database, shares, scheduled tasks, accounts and llm usage outlive a run
  (the page sends them with every run), as they would on a server.
- **Mocked, answered from the tool windows:** `http` (rules by method and URL),
  `llm` (fixed, echo or rules; streaming chunks), `cnn` (one JSON envelope per
  function), `sqlite` and `sysinfo` (Services window), and every other library
  in api.json (`git`, `email`, `office`, `ocr`, ...), whose functions return
  the JSON set in the Services window. An api.json entry whose `sig` has no
  parentheses (`ocr.version`) is a value, not a function: it holds the
  Services answer, or `null`. Every mocked call is listed in the output's
  Services tab with the rule that answered it.
- `render.go` (`playModes`) decides the "Runs in the playground" or "Mocked in
  the playground" pill of each reference page; keep it in step with
  `playground.NativeLibs` (a test checks this).

### Samples

Each `samples/NN-<id>.agi` starts with a header; `NN-` only orders the menu:

```js
/*---
title: Call a web API
group: Services
summary: http.get and http.request answered by the rules in the HTTP window.
path: web:/Playground/http-mock.agi
setup: {"request":{...},"mocks":{"http":{"rules":[...]}},"files":[{"path":"user:/a.txt","text":"..."}]}
---*/
```

`path` defaults to `web:/Playground/<id>.agi`. `setup` is one line of JSON:
`request` (`method`, `form`, `json`, `query`), `user`, `mocks` (same shape as
the engine's `Mocks`) and `files` to create when missing. `TestSamplesRun`
runs every sample against the page's starting drive, so a sample that breaks
fails `go test`.
