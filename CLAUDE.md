# CLAUDE.md

Guidance for Claude Code (and human contributors) working in this repository.

## What ArozOS is

ArozOS is a self-hosted, web-based cloud desktop / NAS operating system written
in Go. It runs as a single binary on everything from a Raspberry Pi to a desktop
server. The Go module lives in [`src/`](src/) (module path `imuslab.com/arozos`);
the repository root holds docs, the installer and release tooling.

License: **GPLv3** (see [`LICENSE`](LICENSE)).

## What AGI is

In this codebase **AGI** stands for **ArOZ Online JavaScript Gateway Interface**
— *not* "Artificial General Intelligence". It is the server-side JavaScript
runtime that powers ArozOS web apps: module scripts with a `.agi` (or `.js`)
extension are executed inside a sandboxed [Otto](https://github.com/robertkrimen/otto)
JavaScript VM, **one fresh VM per request/script**, with permission-checked
access to ArozOS functions (file system, database, sharing, image/zip/
ffmpeg helpers, SQLite, WebSockets, an LLM/`aimodel` chat library, and more).

- **Where it lives:** [`src/mod/agi/`](src/mod/agi/) (`agi*.go`); the runtime
  version is the `AgiVersion` constant in [`src/mod/agi/agi.go`](src/mod/agi/agi.go).
  The gateway is constructed in [`src/agi.go`](src/agi.go) (`AGIInit`, run from
  [`src/startup.go`](src/startup.go)) via `agi.NewGateway(agi.AgiSysInfo{…})`.
- **Built-in globals & functions:** core globals (`USERNAME`, `USERICON`,
  `HTTP_RESP`, `LOADED_MODULES`, …) and functions (`sendResp`, `sendJSONResp`,
  `registerModule`, `requirelib`, `includes`, `execd`, the `…DBItem` DB helpers,
  …) are injected per VM by `injectStandardLibs` / `injectUserFunctions`
  ([`src/mod/agi/agi.user.go`](src/mod/agi/agi.user.go)).
- **JavaScript level:** Otto parses ECMAScript 5 only. Every VM also gets
  the ES2015+ built-ins that need no new syntax (`Map`, `Set`, `Array.from`,
  `Object.assign`, `padStart`, a stable `sort`, ...) from
  [`agi.polyfill.js`](src/mod/agi/agi.polyfill.js), and UTF-16 correct
  string positions from [`agi.strings.go`](src/mod/agi/agi.strings.go), both
  installed by `installJSExtensions`. The docs playground keeps copies of
  these files (`scripts/agidocgen/playground/`, checked by
  `TestCopiesMatchAGI`): change both. Keep the polyfills ES5 and cheap to
  install, since they run for every request.
- **Loadable libraries** — pulled in on demand with `requirelib("name")`;
  registered in `LoadAllFunctionalModules`
  ([`src/mod/agi/moduleManager.go`](src/mod/agi/moduleManager.go)): `filelib`,
  `imagelib`, `http`, `share`, `appdata`, `sysinfo`, `ziplib` (incl. 7z; RAR read only,
  [`src/mod/filesystem/rarfile/`](src/mod/filesystem/rarfile/)),
  `sqlite`, `aimodel`, `sharedspace` (multi-user collaboration spaces with
  texts/images/files, revision-synced documents, open/public/private ACLs and
  optional persistence, [`src/mod/sharedspace/`](src/mod/sharedspace/); web
  clients reach the same spaces via `/system/sharedspace/*` + WebSocket),
  `meetroom` (MeetRoom room creation/control, gated by MeetRoom module
  permission), `git` (version control over folders in the user's file system —
  clone/status/stage/commit/branch/diff/fetch/pull/push via go-git with no `git`
  binary on the host, plus encrypted per-user HTTPS credentials,
  [`src/mod/git/`](src/mod/git/); the GitApp WebApp is its front end), `email`
  (IMAP / SMTP mail client — accounts with password or Google / Microsoft OAuth
  sign-in, sanitised reading, drafts, undo / scheduled sending through a
  server-side outbox, contacts, labels and snooze; mail data and the encrypted
  secrets live in their own `system/mail/mail.db`,
  [`src/mod/email/`](src/mod/email/); the Mail WebApp is its front end),
  `audio` (tones, alarm presets and WAV / MP3 files on the server's own sound
  card, or the Linux PC speaker, for physical alarms; administrators only,
  no CGO, [`src/mod/audio/`](src/mod/audio/)), `ocr` (reads the text in
  pictures with Tesseract compiled to WebAssembly and run by wazero, so
  nothing is installed on the host; `eng`, `chi_tra`, `jpn` and `deu` are
  embedded and admins add other languages in System Settings > AI
  Integration > Text Recognition, [`src/mod/ocr/`](src/mod/ocr/), read its
  `README.md`; the embedded engine file is built by
  [`scripts/tesseract/`](scripts/tesseract/), which `make` in `src/` runs
  when the file is missing; the Photo app's text search uses it),
  `downloader` (server side downloads that survive the page and a restart:
  web links with several connections, resume and checksums, FTP / SFTP,
  magnet links and `.torrent` files through anacrolix/torrent; per user
  queues and limits under admin caps, no LAN for non-admins,
  [`src/mod/downloader/`](src/mod/downloader/); the Web Downloader WebApp is
  its front end and the desktop's background task panel lists its
  downloads), `mcp` (the user's MCP servers and their tools, also through the
  `mcp` option of `llm.chat`; see "What the MCP servers are"), `backup` (the user's Backup Center backups: list them and
  their health, runs and snapshots, start a backup or a check, pause or
  resume; making and restoring stays in the app, `src/backup.agi.go`), and
  `ffmpeg` (only when ffmpeg is on the host), plus
  `websocket` and `scheduler` which are injected only in an HTTP request
  context.
- **Errors:** a native function that fails throws a named, catchable error
  with `return g.RaiseError(vm, errName, err)` (names in
  [`src/mod/agi/error.go`](src/mod/agi/error.go); `g.raisePermissionDenied`
  for paths), which also logs the script, line and user. Never return
  `false` / `null` to signal a failure; those stay for yes/no answers
  (`fileExists`). Throw only on the goroutine running the VM, never from a
  background goroutine. `git` and `email` keep their `{success, error}`
  envelopes and only log.
- **Execution entry points:**
  - **`init.agi`** — a web app's startup/registration script, scanned at boot
    from `./web/*/init.agi` (`InitiateAllWebAppModules`) and run with **system
    scope only** (no user functions); used to `registerModule(…)`.
  - **Front-end calls** — `/system/ajgi/interface` (logged-in users) and
    `/api/ajgi/interface` (token auth; this is the `-rpt` callback subservices
    receive). Both run scripts scoped to the invoking user's permissions.
  - **Serverless / external endpoints**, plus nightly tasks and user-approved
    scheduled (cron) tasks.
- **Request fields are globals, by design:** every POST field becomes a
  variable of the script. It never replaces one the gateway set, such as
  `USERNAME`, and only a JSON body sets `POST_data`
  ([`src/mod/agi/agi.request.go`](src/mod/agi/agi.request.go)); a new global
  that only some scripts get belongs in `reservedGlobals`, here and in the
  playground's `engine.go`. POSTs of other origins, which include other ports
  and subdomains of the same host, are refused by `origin.RequireOwn`
  ([`src/mod/security/origin/`](src/mod/security/origin/)), as they are on
  every endpoint of the permission router (rule 4).
- **Running scripts and ending them:** every VM is registered while it runs
  ([`agi.vm_registry.go`](src/mod/agi/agi.vm_registry.go)): `ListRuntimes`
  and `StopRuntime` serve the Task Manager and the AGI Runtimes settings page.
  Stopping keeps interrupting the VM until it returns, so a script cannot
  catch its way out, and cancels the context of `delay()`, `http` and
  WebSocket calls. A new native function that can block must watch
  `g.scriptContext(vm)` (or have its own timeout) to be endable.
- **Full API reference:** [`src/mod/agi/README.md`](src/mod/agi/README.md). When
  you change AGI functions or signatures, also update the in-app help data file
  [`src/web/Terminal/docs/api.json`](src/web/Terminal/docs/api.json) to match
  (one object per library section; the README's maintainer note explains how).
  A new function bumps `AgiVersion` and gets it as its entry's `since`; a
  changed one gets a `changes` entry (`{version, note}`). The docs show both
  next to the function name.
- **Unit Tester:** [`src/web/UnitTest/`](src/web/UnitTest/) (read its
  `README.md`) runs a test script per AGI function on the live server. A new or
  changed function gets a script in `backend/`, written with
  `lib/unittest.js`: `unittest(function (t) {...})`, which gives it a folder
  of its own on `tmp:/` and removes what it made, also when it fails.
- **Developer docs and playground:** [`scripts/agidocgen/`](scripts/agidocgen/)
  builds the AGI documentation site into the gitignored `docs/agi/` from
  api.json plus its own `reference/*.md` and `pages/*.md`, and prints the drift
  between them. Its playground runs scripts in the browser with Otto compiled
  to WebAssembly (`scripts/agidocgen/playground/`), so a change to an AGI
  function's behaviour belongs there too when the playground runs that
  library. Read its `README.md`.

## What the MCP servers are

Tools for the AI model from other programs, through the Model Context Protocol.
Administrators add global servers for everybody, every user adds private ones
for themselves, and each user switches the ones they want on or off.

- **Where it lives:** the client, the list of servers and the HTTP handlers in
  [`src/mod/aiservers/mcp/`](src/mod/aiservers/mcp/) (start with `doc.go`),
  wired in [`src/mcp.go`](src/mcp.go) (`/system/mcp/*`, table `mcp` of the
  system database, which scripts cannot read), the page
  [`mcpservers.html`](src/web/SystemAO/advance/mcpservers.html) in System
  Settings > AI Integration, the AGI library in
  [`agi.mcp.go`](src/mod/agi/agi.mcp.go). The Agents app picks servers per chat.
- **Protocol:** Streamable HTTP only, both the stateless version of 2026 and
  the older ones with sessions. No stdio servers (they would need programs on
  the host) and no OAuth sign-in, only a token or headers.
- **Secrets:** tokens and headers are sealed with a key in `system/mcp/`, never
  sent back to a browser, and never sent to another host than the one they were
  saved for. Other users do not see the address of a global server.
- **Network:** private servers of users who are not administrators go through
  `netguard`, so they cannot be on the local network.
- **Everything a server sends is untrusted**, its descriptions and its word
  that a tool only reads included. Keep the size limits. Agents quotes what a
  server says about itself in the prompt; `llm.chat` with `mcp` has nobody to
  ask, so it only runs tools marked as read only unless the script's `approve`
  option decides (`mcpApproval`).
- **Access:** `/system/mcp/*` is for users who may open Agents or System
  Settings (`mayUseMCP`).

## What a WebApp is

A **WebApp** (a.k.a. a *module*) is a user-facing application that shows up on
the ArozOS desktop. Each one is a folder under [`src/web/`](src/web/) — e.g.
`Photo/`, `Music/`, `NotepadA/`, `Calendar/`, `Code Studio/` — holding the
front-end assets (HTML/JS/CSS) plus an optional `init.agi` and any backend
`.agi` scripts it calls.

- **Registration:** a web app announces itself from its `init.agi` by calling
  `registerModule(JSON.stringify(moduleLaunchInfo))`. The launch-info object
  maps field-for-field to the `ModuleInfo` struct in
  [`src/mod/modules/module.go`](src/mod/modules/module.go): `Name`, `Desc`,
  `Group`, `IconPath`, `Version`, `StartDir`, `SupportFW`/`LaunchFWDir`,
  `SupportEmb`/`LaunchEmb`, `InitFWSize`, `InitEmbSize`, `SupportedExt`,
  `OpenToAll`, `HideInLauncher`. See
  [`src/web/Photo/init.agi`](src/web/Photo/init.agi) for a minimal example.
- **`Group` (start menu category):** use one of `Media`, `Office`, `Internet`
  (shown as *Network*), `Engineering` (e.g. Gerber Viewer, 3D Viewer),
  `Development` (Code Studio, GitApp, Terminal, SQLite Admin, …), `System Tools`,
  `Utilities` or `Internals`; anything else lands under *Other*. The desktop maps groups
  to categories in `listMenuCategories` ([`src/web/script/desktop/state.js`](src/web/script/desktop/state.js),
  used by `listMenuCategoryOf` in `launcher.js`),
  and adds a *Container Apps* category (published container apps, not
  modules) only when `/system/appproxy/apps` reports `Containers: true`.
  The group is also a **permission** decision: `Utilities`, `System Tools`
  modules are open to every user (`modules.IsUniversalGroup`);
  every other group needs a permission group grant, unless the module sets
  `OpenToAll`.
- **`HideInLauncher`** leaves a module out of the launchers of the desktop and
  the mobile home (`isLaunchableModule`, `mobileHomeIsApp`), for one that is
  opened from somewhere else, like the input methods.
- **`Internals`** is for tools that look into the system itself (Task Manager,
  Device Manager, Task Scheduler, Unit Tester). They are in the menu a right click on the dock's launcher
  button opens (`launcherBuildButtonMenu` in `launcher.js`), and in the app
  launcher and its search only when the user turned on *Show internal tools*
  (System Settings > Desktop & Themes > Start Menu, preference
  `startmenu-internals`). They cannot be uninstalled. The mobile home has no
  such menu, so it lists them like other apps.
- **Launch modes:** full page (`StartDir`), **floatWindow** (`SupportFW` +
  `LaunchFWDir`, sized by `InitFWSize`), and **embedded** (`SupportEmb` +
  `LaunchEmb`, sized by `InitEmbSize`) — embedded is what loads when a file is
  opened *with* the module. `SupportedExt` registers the file-type associations
  that let the module become a default opener.
- **Go-side handling:** `ModuleHandler`
  ([`src/mod/modules/module.go`](src/mod/modules/module.go)) holds the
  loaded-module list; `RegisterModuleFromAGI` is the hook `init.agi` drives, and
  module visibility is filtered per user by `GetModuleListJSONForUser` (users
  only see modules they have permission for).
- **Backend script permission:** a request for `<Folder>/…/x.agi` is allowed
  when the user may access a module named `<Folder>` *or any module registered
  from that folder* (`ModuleInfo.SourceFolder`, set from the `init.agi` path;
  `static.CheckUserAccessToScript`). So one folder may register several modules
  with other names (`Office/` → Docs, Sheets, Slides), and any of them unlocks
  the folder's shared backend scripts.
- **Scope reminder:** `init.agi` runs with **system scope** (registration /
  system functions only — don't call user or file functions there); backend
  `.agi` scripts invoked from the front end run with the **invoking user's**
  scope. Subservices (below) also register through `ModuleInfo`, so they appear
  on the desktop just like WebApps.
- **Disabling:** an admin can switch a module off without removing it
  (System Settings > Add & Remove Module, `/system/modules/setEnabled`,
  [`src/mod/modules/disable.go`](src/mod/modules/disable.go)). The choice is
  kept as `disabled/<name>` in the `module` table and applied when the module
  registers, so it survives restarts. A disabled module sits on
  `ModuleHandler.DisabledModule` instead of `LoadedModule`; once every module of
  a folder is off, its files (except images) and AGI scripts are refused
  (`serveDisabledModuleFolder`, `ScriptFolderDisabled`). System Setting, System
  Tools, the Desktop and any module a group boots into cannot be disabled.

## What the input methods are

Users can type Zhuyin (Taiwan), Jyutping (Hong Kong), Cangjie, Quick, Japanese
and Korean in every text field of the desktop and Drive, with nothing installed on their computer.
Each picks theirs in System Settings > Desktop & Themes > Input Methods, with
the hotkey that switches between them (Ctrl+Space at first); the button in the
desktop tray and Drive's top bar shows only when one besides English is on.

- **Where it lives:** the shared part in
  [`src/web/script/ime/`](src/web/script/ime/) (read its `README.md` first: the
  host, what an input method has to provide, how to add one), the switchers in
  [`script/desktop/ime.js`](src/web/script/desktop/ime.js) and
  [`Drive/js/ime.js`](src/web/Drive/js/ime.js), the choices and learned words
  per user in [`src/mod/ime/`](src/mod/ime/) and [`src/ime.go`](src/ime.go)
  (`/system/ime/*`, table `ime`).
- **An input method is a WebApp** of the group `IME` with an `ime.json`
  (`ZhuyinIME`, `JyutpingIME`, `JapaneseIME`, `KoreanIME`, and `CangjieIME`, whose
  `ime.json` lists two: Cangjie and Quick), open to all users. Its page is
  opened from the settings page only (`HideInLauncher`). It runs in
  the browser only: no key is sent to the server, except the words a user
  picked, which are kept to rank them higher.
- **Dictionaries** are compiled by [`scripts/imedict/`](scripts/imedict/) from
  McBopomofo, Mozc, the Cangjie3-Plus and Cangjie5 tables and the Hanja list
  of libhangul; the Jyutping one and its engine are Alan Yeung's. The
  `dict/NOTICE.txt` next to each must ship with it.
- **Tests** run in node (`node "web/ZhuyinIME/tests/ime.test.js"` from `src/`).
  A field that must see the raw keys, as in a game, gets `data-ime="off"`.

## What Setup is

The first-run guide. On a new installation the `administrator` group boots into
the **Setup** interface module (`permission.SetupWizardModule`, folder
[`src/web/Setup/`](src/web/Setup/), read its `README.md`)
instead of the desktop: server name (with the Runtime settings under Advanced
settings, saved through `/system/bootflags`), workspace (Desktop or Drive), disks and folders,
network drives, who uses the server (just me, everyone admin, or a limited
group), accounts and drive access, and file sharing. Finishing or skipping it
calls `/system/setup/finish`, which sets the admins' interface and disables the
wizard. Backend endpoints are in [`src/setupwizard.go`](src/setupwizard.go);
the disk listing and the format safety checks (Linux only, nothing on the disk
may be in use) in [`src/mod/setupwizard/`](src/mod/setupwizard/).

Usernames of new accounts must pass `auth.ValidateUsername`
([`src/mod/auth/username.go`](src/mod/auth/username.go)), which
`CreateUserAccount` runs for every way an account is made: letters of any
script and digits, then `. - _ @`, no spaces, separators, `..` or Windows
device names. Existing accounts are not checked.

## What a SubService is

A **SubService** lets ArozOS launch an **independent binary web server** (written
in any language) as a child process and **reverse-proxy it under the main
server**, so it appears as a normal ArozOS module. Reach for it when a feature
needs a real native binary rather than a sandboxed AGI script — heavy compute,
an existing Go/Rust/… server, or third-party software such as Syncthing.

- **Where it lives:** package [`src/mod/subservice/`](src/mod/subservice/)
  (`SubService`, `SubServiceRouter`); wiring + boot-time scan in
  [`src/subservice.go`](src/subservice.go) (`SubserviceInit`, run from
  [`src/startup.go`](src/startup.go)). Disable it all with the
  `-disable_subservice` flag; reverse-proxy ports start at `subserviceBasePort`
  (`12810`, [`src/flags.go`](src/flags.go)).
- **Folder convention:** drop the binary in `./subservice/<name>/`, named for
  its platform — `<name>.exe` (Windows) or `<name>_<GOOS>_<GOARCH>` (e.g.
  `demo_linux_amd64`); on Linux an apt-installed binary on `PATH` is preferred.
- **Lifecycle:** ArozOS probes the binary with `<bin> -info` (it must print its
  `ModuleInfo` as JSON — or ship a `moduleInfo.json` instead), then launches it
  as `<bin> -port <port> -rpt http://localhost:<parentPort>/api/ajgi/interface`
  (the `-rpt` URL is the AGI callback so the service can call ArozOS APIs back).
  The reverse-proxy URL prefix is the directory part of `StartDir` and must not
  collide with a reserved path (`web`, `system`, `ws`, …,
  [`src/subservice.go`](src/subservice.go)). A failed proxy is auto-restarted.
- **Auth:** proxied requests are permission-checked (per-module access) and get
  `aouser`, `aotoken` and `X-Forwarded-Host` headers injected; routing happens
  in the authenticated branch of [`src/main.router.go`](src/main.router.go).
- **Marker files** (next to the binary): `.disabled` (skip at boot; toggle in
  the admin UI), `.noproxy` (run but don't proxy — compatibility mode),
  `.startscript` (launch `start.sh`/`start.bat` instead of the binary),
  `.intport` (pass the port without a leading `:`), `moduleInfo.json` (static
  info, skips the `-info` probe).
- **Admin endpoints:** `/system/subservice/{list,kill,start}` (admin only).
  Full guide: the "Subservice Logics and Configuration" section of
  [`src/README.md`](src/README.md).

## What subservices are

A **subservice** is a *separate* program — usually a small Go web server, but it
can be any binary — that ArozOS launches as a child process and stitches into the
desktop through an authenticated reverse proxy. Subservices are how you extend
ArozOS in the language/runtime of your choice, or wrap an existing third-party web
app (e.g. Syncthing), *without* touching the core binary. Contrast with AGI, which
runs JavaScript *inside* the core: a subservice runs *outside* it as its own OS
process and only talks back through the gateway.

A complete, buildable example is the "demo" service at
[aroz-online/ArozOS-Subservice-Example](https://github.com/aroz-online/ArozOS-Subservice-Example).
The canonical reference is the **"Subservice Logics and Configuration"** section of
[`src/README.md`](src/README.md).

Key points:

- **Where it lives in code:** the launcher, reverse proxy and lifecycle logic are
  in [`src/mod/subservice/`](src/mod/subservice/); the wiring (scan directory,
  admin endpoints, graceful shutdown) is in
  [`src/subservice.go`](src/subservice.go). Disable the whole subsystem with the
  `-disable_subservice` flag.
- **Where services live on disk:** one folder per service under
  `./subservice/<name>/` at the ArozOS root. The executable must be named after
  the folder with a platform suffix — `<name>_<GOOS>_<GOARCH>` (e.g.
  `demo_linux_amd64`) or `<name>.exe` on Windows. (On Linux, a system-installed
  binary found via `which <name>` is used if present.)
- **Startup handshake:** the core first reads the module's metadata — from a
  `moduleInfo.json` in the folder, or by running `<binary> -info` and parsing the
  JSON it prints — then relaunches the binary as a long-running web server with
  `-port :<port>` (the next free port from base `12810`) and
  `-rpt "http://localhost:<arozosPort>/api/ajgi/interface"` (the AGI gateway the
  subservice calls back into for filesystem/user access).
- **Routing & desktop integration:** the reverse-proxy endpoint is the *directory*
  of `StartDir`, so `StartDir: "demo/home.html"` proxies `/demo/*` to the service.
  The metadata is registered as a normal module, so the service appears on the
  desktop like a built-in app, gated by per-module permission. The endpoint must
  not collide with reserved paths (`web`, `system`, `SystemAO`, `img`, `ws`, …).
  If the proxied process stops responding, the core kills and restarts it.
- **Control files** (empty marker files dropped in the service folder):
  `.disabled` (skip at boot — an admin can re-enable it in System Settings),
  `.noproxy` (compatibility mode: just run the binary, no port/proxy injection),
  `.startscript` (run `start.sh`/`start.bat` instead of the binary, e.g. to wrap
  Syncthing), `.intport` (pass the port as `12810` instead of `:12810`).
- **Admin control at runtime:** the endpoints
  `/system/subservice/{list,kill,start}` and the UI in
  [`src/web/SystemAO/modules/subservices.html`](src/web/SystemAO/modules/subservices.html)
  let an admin start and stop services without restarting ArozOS.

Minimal example — a `./subservice/demo/` folder with a binary and its metadata:

```
subservice/demo/
├── demo_linux_amd64        # binary, named <folder>_<GOOS>_<GOARCH>
├── demo.exe                # a Windows build (optional, one per target)
└── moduleInfo.json         # metadata — OR print the same JSON on `-info`
```

```json
{
    "Name": "Demo Subservice",
    "Desc": "A simple subservice showing how subservices work in ArozOS",
    "Group": "Development",
    "IconPath": "demo/icon.png",
    "Version": "0.0.1",
    "StartDir": "demo/home.html",
    "SupportFW": true,
    "LaunchFWDir": "demo/home.html",
    "SupportEmb": true,
    "LaunchEmb": "demo/embedded.html",
    "InitFWSize": [720, 480],
    "InitEmbSize": [720, 480],
    "SupportedExt": [".txt", ".md"]
}
```

```go
// The binary answers -info (and exits), then serves its web UI on -port.
func main() {
    info := flag.Bool("info", false, "Print module info as JSON and exit")
    port := flag.String("port", ":8000", "Listen address assigned by ArozOS")
    flag.String("rpt", "", "ArozOS AGI gateway endpoint for callbacks")
    flag.Parse()

    if *info {
        // Same JSON as moduleInfo.json above; StartDir's dir ("demo") is the proxy endpoint.
        fmt.Println(`{"Name":"Demo Subservice","Group":"Development","StartDir":"demo/home.html","Version":"0.0.1"}`)
        return
    }

    http.Handle("/demo/", http.StripPrefix("/demo/", http.FileServer(http.Dir("./web"))))
    http.ListenAndServe(*port, nil) // ArozOS reverse-proxies /demo/* here
}
```

### Webapp vs. subservice

Both a **webapp** and a **subservice** register the same `ModuleInfo` and, once
loaded, look identical on the desktop. The difference is *what runs the code* and
*where it lives*:

| | Webapp | Subservice |
|---|---|---|
| **What it is** | Static front-end (HTML/CSS/JS) plus optional server-side AGI scripts | A standalone compiled binary (any language) |
| **Lives in** | `src/web/<AppName>/`, served by the core's static file server | `./subservice/<name>/`, run as its own executable |
| **Process model** | No process of its own — backend logic runs as JavaScript *inside* the core's Otto VM (one fresh VM per request) | Its own OS process on its own port, reached through a reverse proxy |
| **How it registers** | An `init.agi` startup script calls `registerModule(...)` from inside the VM | The core reads `-info` / `moduleInfo.json` when it launches the binary |
| **Talks to the host via** | AGI globals/libraries in-VM (`requirelib("filelib")`, …) | HTTP calls back to the `-rpt` AGI gateway endpoint |
| **Reach for it when** | A standard ArozOS app whose logic fits the AGI/JS sandbox | You need native code, heavy/long-running work, a non-Go runtime, or to wrap an existing third-party server |

In short: a **webapp** is front-end assets + JavaScript executed *inside* ArozOS
through AGI, while a **subservice** is an *external* program ArozOS launches,
supervises and reverse-proxies. Use a webapp by default; reach for a subservice
when the work doesn't fit the in-core JavaScript sandbox.

## System locale files and fonts

The translation files of the system pages (SystemAO, the desktop, File
Manager, System Settings) live in [`src/system/locale/`](src/system/locale/),
not in the web root, and are still loaded from their old address
`/SystemAO/locale/<file>.json`: the router hands every request below that path
to the locale server ([`src/mod/locale/`](src/mod/locale/), wired in
[`src/locale.fonts.go`](src/locale.fonts.go)). Add new system locale files
there; WebApps keep their own `<App>/locale/` folder in the web root.

- **Fonts are not set per locale file.** A language's font is picked in System
  Settings > Desktop & Themes > System Fonts: per user, else the admin's
  default, else the factory default in
  [`src/system/locale/fonts/defaults.json`](src/system/locale/fonts/defaults.json).
  When a language uses a library font, the server puts it in front of the
  file's own `fontFamily` and adds `systemFont` and `fontCSS` to that
  language's block; [`applocale.js`](src/web/script/applocale.js) links
  `fontCSS` once per page and, instead of inline fonts, adds a style sheet
  that puts the system font in front of every `font-family` rule naming a
  general UI font (Segoe UI, Arial, Lato, Microsoft JhengHei, ...), so text
  created later gets it too. Rules naming any other font (monospace, icon
  fonts, an app's own web fonts) are the app's choice and stay. Files whose
  languages use no library font are sent byte for byte. No font ships with
  the system: every language defaults to the device fonts.
- **Font library** ([`src/mod/locale/fonts/`](src/mod/locale/fonts/)): one
  folder per family in `src/system/locale/fonts/`. Admins upload TTF, OTF,
  WOFF or WOFF2; uploads are validated and WOFF is unpacked. Big TrueType
  fonts are cut on demand into WOFF2 slices with disjoint `unicode-range`s (a
  "ui" slice holding the characters of the interface strings, then 2000
  codepoints each), cached in `system/cache/fonts/`. API:
  `/system/fonts/{list,preference,faces}` for users,
  `/system/fonts/{default,upload,delete}` for admins. The Office apps use
  library families as document fonts: `faces` lists every face's slices and,
  when its licence (OS/2 fsType) allows embedding, the whole font at
  `/SystemAO/locale/fonts/file/<key>.ttf` that the PDF export embeds
  (`OfficeFonts` in `web/Office/common/fonts.js`); a family Office ships
  itself keeps its own file.

## What the share:/ drive is

Files and folders other users shared with someone appear as a read only
virtual drive, `share:/`, shown in the File Manager sidebar as *Shared with me*
(sentinel `%share%`, right above the trash bin) instead of among the devices.

- **Backend:** the abstraction
  [`src/mod/filesystem/abstractions/sharefs/`](src/mod/filesystem/abstractions/sharefs/)
  resolves every path against the requesting user's shares on every call and
  reads from the owner's drive; its real paths are `sharefs/<signed user>/...`
  and never exist on the host. What a user sees (only shares addressed to them
  by user or group - not link-only, signed-in or password shares), the unique
  names at the root and the merged permissions come from
  [`src/mod/share/drive.go`](src/mod/share/drive.go); wiring in
  [`src/file_system.share.go`](src/file_system.share.go). The handler is mounted
  in the base pool by `LoadBaseStoragePool`, is skipped by `listRoots` and the
  trash scan, and counts as a network drive (`arozfs.IsNetworkDrive("share")`).
  `share` is therefore a reserved storage id. Copy and zip of a shared item
  whose owner disallows downloads are refused by `sharedDriveCopyDenied`;
  files on the drive cannot be shared again.
- **File Manager:** [`js/explorer/shared.js`](src/web/SystemAO/file_system/js/explorer/shared.js)
  registers a *drive view* (`registerSpecialView` with a `root`, see
  `specialview.js`): the drive is listed like any directory, but toolbar,
  context menu (`data-opr` entries) and the file operation host functions ask
  `driveViewAllows` / `driveViewBlocks` first, using
  `/system/file_system/share/sharedWithMe`.

## Who can use a drive

Every drive (File System Handler) has one **access list**: a level per
permission group plus a **default access** level, set on the Storage Pools page
([`poolList.html`](src/web/SystemAO/storage/poolList.html)). A pool is only where
a drive is configured; its group is the drive's *home group*. This replaced the
per pool "other permission" and bridging a drive into another pool.

- **Where it lives:** the rules, the calculation and the rule file in
  [`src/mod/storage/access/`](src/mod/storage/access/); wiring in
  [`src/storage.access.go`](src/storage.access.go), endpoints
  (`/system/storage/drives`, `/system/storage/access`, `.../access/explain`) in
  [`src/storage.pool.go`](src/storage.pool.go). `User.GetAllFileSystemHandler`
  and `GetPathAccessPermission` ([`src/mod/user/`](src/mod/user/)) are the only
  two places that ask, and both walk every pool, not just the user's groups.
- **How a level is decided, first match wins:** `user:/` and `tmp:/` are open to
  everyone; home group members get read write; admins get read write on the
  system pool (built-in drives included); then the highest row of the user's
  groups, which may be None; then the default access. A read only drive caps it at
  Read. Defaults (`access.DefaultRule`) keep the old behaviour: system pool
  open, group pools closed, so a drive with no saved rule needs no entry.
- **Rules are stored** in `system/storage.access.json` (not in `system/storage/`,
  whose files are named after groups). A file that cannot be read closes every
  drive to non admins rather than reopening them. The rule of `cluster:/` is a
  replicated cluster setting instead, because all members serve the same files.
- **Drive ids are global:** a rule and every path lookup find a drive by id
  alone. New drives are checked against all pools. Old duplicates are only
  flagged, since renaming would break paths; a rule then applies to all of them.
- **Writing to a drive must check `CanWrite`.** A user can now see a drive they
  may only read, so a write that skips the check is a bypass, not a harmless
  shortcut. `GetFSHandlerSubpathFromVpath` and `GetFsHandlerByUUID` search every
  pool, so anything using them must call `CanRead` / `CanWrite` itself. SFTP and
  WebDAV write straight to the drive and ask per operation; Samba keeps its own
  copy of the outcome in smb.conf, updated by `SyncDriveAccess`.
- **After a rule change** call `driveAccessChanged()`: it clears the per user
  quota managers and updates the Samba shares.

## What the Task Manager and the Device Manager are

Two WebApps that show what the host is doing and what it is made of. Both read
the system directly (Win32 API, `/proc` and `/sys`, IOKit on macOS): no CGO
and no helper programs.

- **Task Manager** ([`src/web/Task Manager/`](src/web/Task%20Manager/), group
  Internals with `OpenToAll`, back end [`src/taskmgr.go`](src/taskmgr.go) at
  `/system/taskmgr/*`): looks and works like the Windows 10 one, with
  Processes, Performance, Users (admins) and Details, on purpose without
  Startup, App history and Services. Users see and end their own AGI scripts;
  admins those of everybody, and they see the processes of the host, which
  cannot be ended here. Addresses and mount points are only sent to admins,
  and with `-enable_hwman=false` only scripts are shown.
  Most scripts end within milliseconds, so the registry remembers the last run
  of each for 10 seconds (`RecentRuntimes`) and the lists show it greyed out.
  CPU use is the share of all processors, as Windows shows it.
- **Measuring:** [`src/mod/info/perfmon/`](src/mod/info/perfmon/) takes a
  sample a second, only while somebody asks (it stops 30 seconds after the
  last request), and [`src/mod/info/procinfo/`](src/mod/info/procinfo/) lists
  the processes, also for the AGI `sysinfo` library. The graphs run about one
  sample behind, so they can move all the time (`TM.time` in `js/graph.js`).
- **Device Manager** ([`src/web/Device Manager/`](src/web/Device%20Manager/),
  back end [`src/devicemgr.go`](src/devicemgr.go) at `/system/devicemgr/*`,
  registered from Go, on Windows, Linux and macOS): devices by type, by
  connection, disks on their controllers, and the USB tree with free ports.
  It is in the group `Internals` and needs a grant, as serial numbers
  are in the list. The page polls the cheap `revision` and loads the list
  again when it changes.
- **Finding devices:** [`src/mod/info/hwdev/`](src/mod/info/hwdev/) builds the
  tree with SetupAPI on Windows, from sysfs on Linux and from the IOKit
  registry on macOS (`scan_ioreg.go`), plus the memory
  modules from [`src/mod/info/smbios/`](src/mod/info/smbios/). The Linux
  parsers read through `sysfs.Tree` ([`src/mod/info/sysfs/`](src/mod/info/sysfs/))
  and the macOS ones through `macinfo.Host` ([`src/mod/info/macinfo/`](src/mod/info/macinfo/)),
  so their tests run on every system from a tree in memory. A new `class`
  needs a name in `DM.className` and an icon in `js/icons.js`, a new detail
  key a line in `js/details.js`, all with their translations.

## What Backup Center is

Mirror, sync and versioned backups of a user's folders to another drive or
a backup server (SFTP, SMB, FTP, WebDAV, S3), run by the server on a
schedule or when a USB disk is plugged in, with safety checks that stop a run before
it removes or rewrites much of a backup (mass deletion, files that look
encrypted, bit rot). Versioned backups keep deduplicated, optionally
encrypted snapshots with retention rules. Every user has it (group System
Tools).

- **Where it lives:** the engine and `arozbackup`, the restore command, in
  [`src/mod/backup/`](src/mod/backup/) (read its `README.md`, `FORMAT.md`
  and `PROPOSAL.md` first; section 8 lists what each phase built
  differently from the plan). Jobs, schedules, the run queue, guard
  decisions and run history are in `mod/backup/manager/`, stored in
  `system/backup/backup.db` (never `ao.db`). The host and the
  `/system/backup/*` endpoints are in [`src/backup.go`](src/backup.go), the
  web app in [`src/web/Backup Center/`](src/web/Backup%20Center/), and
  running backups also show as `bk:` rows in the desktop background task
  panel.
- **The engine stays apart:** nothing in `mod/backup` except `manager/`
  imports the rest of ArozOS (`imports_test.go`), so `arozbackup` builds and
  restores without a server. It never makes backups.
- **Access:** a job belongs to the user who made it. Every run resolves its
  folders again through `backupHost.Resolve` and the adapter asks
  `CanRead` / `CanWrite` as the owner on every operation, so a drive the
  owner lost access to fails the run. `share:/`, `tmp:/` and unmounted
  drives are refused. Admins may list every user's jobs (`all=true`).
- **Backup disks:** a drive whose layout (Storage Pools) is `backup` keeps a
  folder per user and is left out of `GetAllFileSystemHandler`, so File
  Manager, the file servers and AGI never see it; Backup Center reaches it
  through `GetBackupDrives` / `GetBackupDriveFromVirtualPath`. Anything new
  that lists drives for backups must use those, and nothing else should.
- **Restore tool in releases:** `make backuptools` (run by `make web`)
  builds `arozbackup` for every platform into `dist/` and into
  `system/backup/tools/` of `web.tar.gz`; Backup Center copies those files
  into `.arozbackup/tools/` of a backup on request.
- **Versioned backups and restoring:** the repository engine is
  `mod/backup/repo`, run by `manager/versioned.go`. A tripped safety check
  never pauses a versioned run: the snapshot is marked suspect and the last
  good one pinned. Passphrases are sealed in `system/backup/` (`manager/secrets.go`)
  for scheduled runs and never sent to the browser; the user gets a recovery
  kit instead. The read side (snapshots, search, diff, restore, the File
  Manager properties Backups tab, import of a backup found on a disk) is
  [`src/backup.snapshots.go`](src/backup.snapshots.go).
- **Self-repair (recovery records):** a job can keep Reed-Solomon parity with
  its backup (`recovery` percent in the job settings; 10 for new versioned
  backups, 0 for new mirrors; package `mod/backup/recovery`, FORMAT.md
  section 7). The Repair task (`manager/repair.go`, `TaskRepair`) reads the
  whole backup and repairs it from the records, then for mirrors from the
  source; `arozbackup repair -from` also takes a second copy. Anything that
  writes, replaces or deletes files or packs of a backup must keep the
  records in step (`mirror/protect.go`, `repo/protect.go`), and a failure
  there only warns, never fails the run.
- **Parity sets (A6, B5):** `mod/backup/parity` protects a group of
  ordinary drives with one or two parity drives (RAID 6 over files,
  snapshot style: a sync updates it, a scrub checks it, `Fix` and
  `Rebuild` repair; FORMAT.md 6.3). Administrators run sets from the
  Parity page (`manager/parity.go`, `manager/paritytasks.go`, host and
  `/system/backup/parity/*` endpoints in
  [`src/backup.parity.go`](src/backup.parity.go)): whole local drives only,
  syncs behind the same safety checks as mirrors, a counter of what is not
  protected yet, deleted files brought back until the next sync, and a
  rebuild wizard. A set's drives are locked together (`lock.AcquireAll`).
  `arozbackup parity` checks, fixes and rebuilds sets, but never syncs.
  Files read back from the drives are untrusted: keep the content and
  segment parsers covered by `parse_test.go`.
- **Health checks and disks (phase B4):** each job's `checks` schedule a
  health check that reads a slice of the backup a day (`scrub` task) and a
  restore test (`drill` task, `manager/drill.go`) that restores a few
  files into the cache folder and compares them with the originals.
  Damage they find stays in the job's state until a full repair. Every
  6 hours the manager asks the host for the SMART state of the disks under
  each job (`mod/disk/smart/health*.go`, `smartctl -j`, only with hardware
  management allowed; a warning on a source disk starts a backup at once)
  and the free space of its backup drive, from which `manager/space.go`
  forecasts when it fills; the host side is
  [`src/backup.health.go`](src/backup.health.go). A drive that is not
  mounted makes `Resolve` wrap `ErrUnavailable`, so runs wait for it
  instead of failing.
- **One bad file, name, disk block or clock costs only itself:** the rules are
  in "When something goes wrong" of `mod/backup/README.md`. Names that are not
  text or hold a backslash go through `source.FromOS` / `ToOS`, times through
  `internal/times`, and every check whether two backup folders are the same
  through `manager/places.go` (`findPlace`), which knows links and drives with
  a folder per user.
- **Server settings (`system:/`):** an admin-only source holding the
  server's `system/` folder, with databases in use exported first
  (`database.Opened`, `Export`), in
  [`src/backup.system.go`](src/backup.system.go). It is only ever an
  encrypted versioned backup, since it holds password hashes and keys, and
  new drives may not take the id `system` (`validateNewDrive`).
- **The `snapshots:/` drive:** a read-only drive
  ([`src/mod/filesystem/abstractions/snapshotfs/`](src/mod/filesystem/abstractions/snapshotfs/),
  mounted by [`src/backup.drive.go`](src/backup.drive.go)) listing each
  versioned backup and its snapshots as folders, so apps open backed up
  files in place. It is mounted only while the user has a versioned backup,
  and `snapshots` is a reserved storage id. The File Manager greys out
  writes there through a drive view
  ([`js/explorer/snapshots.js`](src/web/SystemAO/file_system/js/explorer/snapshots.js)).
- **Backup servers:** saved per user in `manager/remotes.go`, endpoints
  `/system/backup/remotes/*` in [`src/backup.remotes.go`](src/backup.remotes.go).
  A job on one has the target `remote:/<server id>/<folder>`, so `remote`
  is a reserved storage id. Passwords and SSH keys are sealed like
  passphrases and never sent back; host keys and certificates are trusted
  on first use. Non-admins connect through `netguard`; a server an admin
  shares connects as the admin, keeps other users below `users/<name>/`,
  hides its address from them and counts their quota. The backends are in
  `mod/backup/backend/` (`remote` holds what they share, `connect` opens a
  location URL); they take the caller's dialer, never dial on their own.
- **Copies, live jobs and vaults (B6):** a job keeps up to three copies
  of its backup elsewhere (`manager/copies.go`, task `copy`, schedule
  `after`): the same repository object for object (`repo.Copy`), or a
  mirror of a mirror (`mirror.Target.Source`); repairs fetch from them.
  Mirror and sync jobs may run `live`: `manager/live.go` watches the
  folder (`github.com/syncthing/notify`, build-tagged `watch_notify.go`),
  runs only the changed paths (`mirror.RunOptions.Only`) and compares
  everything daily. An admin can make this server a vault that keeps
  other ArozOS servers' encrypted versioned backups (`manager/vault.go`,
  protocol in `manager/peer`, FORMAT.md section 8): invites, requests
  signed with the cluster's `acn` signing against the vault's own trust
  list, at most 4 MiB a request. It is served at `/backup/peer/*` outside
  the session router (so `backup` is a reserved subservice path) and the
  admin endpoints are in [`src/backup.vault.go`](src/backup.vault.go). A
  vault folder never overlaps a backup, and only encrypted versioned
  backups may target a vault (`checkVaultTarget`).

## What ArozAD is

ArozAD offers the users and permission groups of one ArozOS server as a
directory over LDAP, so other ArozOS servers, NAS boxes and apps sign people
in with them. Off by default; System Settings > Security & Auth > ArozAD. It is
not a Windows domain.

- **Where it lives:** [`src/mod/auth/actdir/`](src/mod/auth/actdir/) (read its
  `README.md` first, `PROPOSAL.md` for the reasons), with the LDAP protocol in
  its `ldapserver/`; wiring and the `/system/actdir/*` endpoints in
  [`src/actdir.go`](src/actdir.go), the page in
  [`actdir.html`](src/web/SystemAO/advance/actdir.html). The code, endpoints
  and files are called `actdir`; "ArozAD" is only what people read, in Go through
  `actdir.ProductName`.
- **Three roles:** on its own, directory server, or joined to one with a join
  code. Never two at once, and not next to a cluster identity origin on
  another node.
- **Joined server:** `AuthAgent.DirectoryAuth` decides sign-ins for every
  name without a local account of its own. Accounts of the directory are
  mirrored at the first sign-in, follow its groups through a mapping the
  administrator picks, and are removed when they leave it; their name is then
  held until an administrator releases it, as their files stay.
- **Passwords and groups of a managed account cannot be changed here.** Change
  passwords through `AuthAgent.ChangePassword` (an administrator, refused for
  managed accounts) or `ChangeOwnPassword` (the owner, with the old password,
  which reaches the directory), never by writing the hash. Ask
  `managedByDirectory` before changing groups.
- **The LDAP page** ([`src/mod/auth/ldap/`](src/mod/auth/ldap/)) is something
  else: it signs people in from a foreign LDAP server through a button on the
  login page.
- **`ldapserver` parses input of anybody on the network:** limits and tests
  in `parse_test.go` for everything new, also with `GOARCH=386`.

## What the built-in SMB server is

A pure Go SMB 2.1 to 3.1.1 server, so Windows Explorer can open ArozOS drives
with no Samba install. It is experimental and off by default: an admin turns it
on in System Settings > File Servers, and each user then sets their own SMB
password there.

- **Where it lives:** the protocol is the separate MIT-licensed module
  [`github.com/tobychui/smbsrv`](https://github.com/tobychui/smbsrv) (its
  `internal/` holds `wire`, `crypt`, `auth`, `rpc` and `state`; `wsd` is the
  WS-Discovery and LLMNR responder for the Windows Network view), required in
  [`src/go.mod`](src/go.mod). ArozOS keeps only the parts that import ArozOS
  code: the backend [`src/mod/storage/smbserver/aroz/`](src/mod/storage/smbserver/aroz/),
  in the same split as `sftpserver.Access`, which stages files of WebDAV, FTP
  and S3 drives that have no random access (`staged.go`), keeps named streams
  in `.metadata/.streams` and maps Previous Versions onto `.metadata/.localver`;
  and the file server entry, settings, endpoints and announcements in
  [`src/mod/fileservers/servers/smbserv/`](src/mod/fileservers/servers/smbserv/),
  wired in [`src/smbserver.go`](src/smbserver.go). smbsrv logs through
  `log/slog`; ArozOS passes `logger.NewSlog("SMB")` / `logger.NewSlog("WSD")`.
- **`.metadata` must stay hidden:** smbsrv only hides a folder and refuses
  writes into it when the share names it through `smbsrv.InternalShare`, which
  the aroz share does (`InternalFolder`). Keep that method;
  `TestMetadataFolderIsProtected` fails without it.
- **macOS and Time Machine:** the admin toggle "macOS support and Time
  Machine" (setting `apple`, off by default; changing it restarts the server)
  turns on smbsrv's AAPL answers (`smbsrv.Config.Apple`): Finder info in
  listings and zero file ids for Macs. Each user picks one of their writable
  local drives for backups (`tm/<username>`, endpoint
  `/system/storage/smb/timemachine`); it is served to them as the
  `TimeMachine` share rooted at `Time Machine` on their user drive or
  `Time Machine/<username>` on a shared one (`aroz/timemachine.go`), with full
  sync, the admin's per user size limit (`tmlimit`, GB, reported as the disk
  size through `smbsrv.TimeMachineShare`), and no trash bin. Bonjour announces
  it as `_adisk._tcp` while anyone has picked a drive (`discovery.go`).
- **Changing the protocol:** fix it in the smbsrv repository, tag a release
  and bump it here with `go get github.com/tobychui/smbsrv@vX.Y.Z`. To try an
  untagged smbsrv checkout against ArozOS, point a `go.work` outside the
  repository at both (`GOWORK=/path/go.work`) rather than committing a
  `replace` line. Rules that are easy to break there: a lease is a promise to
  break before anything makes the client's cache wrong, so every new way to
  change a file must call `breakForWrite`, `breakForOpen` or `breakHandles`
  first, and leases stay limited to drives the validator can check for changes
  made around the server (`PollableShare`). Ask `CanRead` / `CanWrite` on every
  operation, not once at connect. Every request on a session must be signed or
  arrive encrypted; interim `STATUS_PENDING` responses and lease break
  notifications stay unsigned. Grant credits as charge plus request minus one
  (`TestWindowsStyleCopyPipelines`).
- **Passwords:** NTLM needs the NT hash, which cannot come from the stored login
  hash, so SMB has its own password per user, sealed in the system database with
  a key in `system/smb/` (`aroz/credentials.go`, hashed with `smbsrv.NTHash`).
  Changing or revoking it drops that user's live sessions.
- **Debugging:** `-smb_capture <folder>` writes a pcap and a trace log with no
  root. Windows sends a login derived from the signed in user's real password on
  its own, so captures blank every NTLM response: keep it that way, and never
  commit a raw capture.
- **Testing:** real clients count most. Protocol tests (`go-smb2`, `smbclient`
  on every dialect and cipher, `rpcclient`, Wireshark where installed) run in
  the smbsrv repository with `go test ./...`; here,
  `go test ./mod/storage/smbserver/... ./mod/fileservers/servers/smbserv/...`
  covers the backend and the file server entry. The macOS client
  (`mount_smbfs`) asks for leases and durable handles, which makes it a good
  check of breaks. Windows cannot host it on 445, so test from a Windows client
  against another machine.

## What Container Apps are

**Container Apps** publish a web server running on another port (usually a
Docker container's published port) through a built-in reverse proxy, so it is
reachable on the ArozOS port itself (and therefore through Cloudflare or a
single forwarded port) and can be pinned to the desktop by every user.

- **Where it lives:** [`src/mod/appproxy/`](src/mod/appproxy/) (routing,
  rewriting, detection, subdomain login hand-off); wiring and endpoints in
  [`src/appproxy.go`](src/appproxy.go). `mrouter` calls
  `appProxyManager.HandleRequest` **before any other branch**
  ([`src/main.router.go`](src/main.router.go)); `app` is a reserved
  subservice path. Records live in the `appproxy` table of the system DB.
- **Three modes:** *path* (`/app/<slug>/`, same origin as the desktop, so it
  requires the admin's "I trust this container" flag), *subdomain* (its own
  hostname; `/app/<slug>/` on the ArozOS host issues a one-time ticket and
  redirects to `https://<hostname>/__appproxy/claim`, which sets an HttpOnly
  `ao_appsess` cookie) and *direct* (not proxied: a redirect to the app's own
  port after the login and group check, which does not protect the port
  itself; what the app store uses). `/app/<slug>/` is always the canonical
  entry point; `StartPath` is the page of the app that opens first.
- **Root paths in path mode:** "catch root requests" 307-redirects requests
  whose Referer is an app page back under `/app/<slug>/` (so they never hit
  the ArozOS web root); "rewrite root paths" rewrites HTML/CSS and injects
  `/app/<slug>/__appproxy/shim.js` (patches fetch/XHR/WebSocket/history/DOM
  setters). The redirect alone loses to the browser cache and `pushState`, so
  most apps need the rewrite. ArozOS cookies (`ao_*`) are never forwarded.
- **UI:** the `ContainerApps` web app (all users see the apps they may open and
  pin them; admins publish/edit and get a detection verdict from
  `/system/appproxy/admin/probe`), a "Publish as app" action in Docker Manager,
  and the `app` desktop shortcut type, which asks `/system/appproxy/launch`
  how to open on every launch so admin changes apply to existing shortcuts.
- **App store:** the Store tab (administrators, only on a host with Docker and
  its compose plugin) lists the apps of CasaOS-compatible stores, zip files of
  compose files with an `x-casaos` block. Backend
  [`src/mod/appstore/`](src/mod/appstore/), wired in
  [`src/appstore.go`](src/appstore.go), endpoints `/system/appstore/*`; tab in
  [`js/store.js`](src/web/ContainerApps/js/store.js), install dialog, jobs and
  uninstall in [`js/install.js`](src/web/ContainerApps/js/install.js). An
  installed app is an ordinary compose stack of `mod/docker` with an
  `appstore.json` beside it, published in direct mode (`Endpoint.Stack` links
  the two; deleting the stack removes the entry). Updating apps is not built
  yet: read [`PROPOSAL.md`](src/mod/appstore/PROPOSAL.md), section 10 for what
  differs from the plan. Whatever an app gets outside its container must show
  up in `risk.go`, where unknown compose settings count as dangerous, and an
  uninstall may only delete folders `ownFolders` returns. Store files are untrusted
  input, so keep the size limits, and keep store and picture downloads on the
  guarded transports. App lists are only updated on request unless an
  administrator turned on the nightly update (one setting, shown in the Store
  tab and on the Docker Engine settings page). Write test fixtures yourself
  rather than copying a real store's files: not every store has a licence.

## What the Cluster is

Several independent ArozOS installations can form a **cluster** that exposes one
logical computer (namespace, identity, compute) while each node keeps its own
hardware, OS and storage and keeps working standalone when the cluster is away.
The runtime lives in [`src/mod/cluster/`](src/mod/cluster/) and is documented in
[`src/mod/cluster/README.md`](src/mod/cluster/README.md) — read that first.
All nine phases are built and verified: membership, identity, metadata store,
the `cluster:/` drive, replication, the AGI library and event bus, jobs,
map/reduce and scheduling.
[`src/mod/cluster/TASKS.md`](src/mod/cluster/TASKS.md) is kept as the design
record, with every deviation from the original plan listed at the top; read it
before changing how a phase works, but start new work from the packages below.

- **ACN** ([`src/mod/cluster/acn/`](src/mod/cluster/acn/)) is the node-to-node
  protocol: Ed25519 node keys, signed requests with replay protection, and a
  transport that routes **direct** (advertised URL, Cloudflare-friendly),
  over a **tunnel** (a NAT-only node keeps one WebSocket open to a reachable
  member) or by **relay** through the tunnel host. It is mounted at
  `/cluster/acn/*` in [`src/main.router.go`](src/main.router.go) *before* the
  user-session check; `cluster` is a reserved subservice path. Register new
  signed endpoints with `acn.Server.HandleFunc` and call peers with
  `acn.Transport.DoJSON` — never talk to node addresses directly.
- **Membership** ([`src/mod/cluster/membership/`](src/mod/cluster/membership/))
  is the cluster agent: create / join (pasteable join tokens) / leave, records
  merged last-writer-wins by gossip, heartbeats, computed node states, health
  and capability manifests ([`src/mod/cluster/capability/`](src/mod/cluster/capability/)).
  Admin API `/system/cluster/*` and the System Settings tabs Cluster
  Settings ([`cluster.html`](src/web/SystemAO/cluster/cluster.html)), Cluster
  Info ([`clusterinfo.html`](src/web/SystemAO/cluster/clusterinfo.html)) and
  Cluster Jobs; all three are localized through
  [`src/system/locale/cluster.json`](src/system/locale/cluster.json)
  (server messages included, via `CL.tr`), so add new user-facing strings and
  server messages there. Wiring in [`src/cluster.go`](src/cluster.go);
  `-disable_cluster` turns the whole feature off.
- **Identity** ([`src/mod/cluster/identity/`](src/mod/cluster/identity/)):
  one member is the *identity origin*; other members forward logins to it
  through the auth agent's `ForwardAuth` hook (password hash only), mirror the
  account locally, pull the origin's account directory as a fallback when the
  origin is unreachable, and write password changes back. Cross-node requests
  carry signed user assertions (`X-Aroz-User`). Password changes in core code
  must call `clusterNotifyPasswordChanged` after writing the hash.
- **Metadata store** ([`src/mod/cluster/metadata/`](src/mod/cluster/metadata/)):
  the replicated namespace index (file records with their copies, volumes,
  folder replica policies). Records merge last-writer-wins by version; a
  quorum-free leader lease (first joiner) serialises decisions and drives a
  replicated log with catch-up and snapshots. Write through
  `Submit(kind, record)`, read through `Stat` / `ListDir` / `Volumes` /
  `PolicyFor`; new cluster tables go through `membership.RegisterClusterTable`.
  The disk copy is written behind (`persist.go`, batched through
  `database.WriteBatch`): never add a synced disk write inside the store
  lock, or a write burst starves lease renewal and the leader loses its lease.
- **Storage and the `cluster:/` drive**
  ([`src/mod/cluster/storage/`](src/mod/cluster/storage/),
  [`src/mod/filesystem/abstractions/clusterfs/`](src/mod/filesystem/abstractions/clusterfs/)):
  admins contribute folders (volumes); files stay whole files inside them.
  The drive is only mounted while the node is in a cluster that has at least
  one volume (`clusterSyncDrive`), so otherwise nothing sees or scans it.
  Nightly maintenance of a drive shared by the cluster belongs to the master
  node (the metadata leader) alone, through
  `nightly.TaskOption{MasterNodeOnly: true}` and `nightlyShouldMaintainFsh`,
  so expired trash and old version history are not swept once per member.
  The abstraction also answers `arozfs.StorageInfoProvider`, which is what
  puts the copies of a file, their nodes, volumes and states in the File
  Manager properties dialog (`src/cluster.fsinfo.go`).
  Writes spool and hash locally, get placed by the leader, are copied
  (locally or by the 4 MiB chunked, SHA-256 verified `store/*` protocol) and
  only then published. The core mounts the drive into the base storage pool
  whenever the node is in a cluster (`clusterMountDrive` in `src/cluster.go`),
  so every app, WebDAV and the AGI `filelib` see `cluster:/` unchanged.
- **Replication** ([`src/mod/cluster/replication/`](src/mod/cluster/replication/)):
  a planner on the metadata leader keeps every file at its folder policy's
  copy count (pull tasks to nodes without a copy, in-place repair of stale
  copies, drop of extras, evacuation of retiring volumes, stale marking for
  nodes offline over 10 minutes); workers pull with `storage.Service.PullCopy`
  and report back under a task lease. A nightly pass re-checksums local copies.
- **Jobs** ([`src/mod/cluster/jobs/`](src/mod/cluster/jobs/)): AGI job scripts
  defining `run(job)` are captured at submit time, scheduled by the metadata
  leader on capability match and input locality, executed per node through
  `agi.Gateway.ExecuteJobScript` (core adapter `src/cluster.jobs.go`) with
  progress, logs, leases, timeouts and cancellation. AGI: `cluster.jobs.*`.
- **Scheduling** ([`src/mod/cluster/scheduling/`](src/mod/cluster/scheduling/)):
  one weighted scorer answers "which node?" for jobs, write placement and
  replication. Weights (locality, free CPU/RAM/disk, queue depth, network
  distance, health, wanted features) are a replicated cluster setting edited
  on the Cluster Settings page; every score carries its factors, so
  `/system/cluster/sched/explain?job=<id>` can show why a node won. Heartbeat
  round trips feed `NodeView.LatencyMs`, and a volume under 5 % free goes
  read only with a `node.diskfull` event. For a second copy the planner also
  scores site diversity, using a pairwise latency matrix collected on demand
  from the members (`GET /cluster/acn/latency`, cached two minutes) instead of
  gossiping latency vectors.
- **State** lives in its own key-value file `system/cluster.db` (never `ao.db`)
  and the node key in `system/cluster/node.key`.
- **Design rules:** whole files, never chunked storage; cross-node transfers in
  ≤4 MB hash-verified chunks (Cloudflare limits); metadata consistency by
  leader lease + replicated log (no Raft, 2-node clusters must work); jobs are
  `.agi` scripts because nodes differ in architecture; keep everything portable
  (build-tagged files for syscalls, see `capability/diskusage_*.go`).

## Build, run and test

All Go commands run from `src/`:

```bash
cd src
go mod tidy
go build              # produces ./arozos
./arozos -port 8080   # run (sudo only needed for hardware/WiFi features)

go test ./...         # run the test suite
go vet ./...          # static checks
gofmt -l .            # list unformatted files (should be empty)
make binary           # cross-compile every supported OS/arch (see Makefile)
```

## Mandatory contribution rules

These six rules are enforced on **new and changed code** by a Claude Code
`PostToolUse` hook (during editing) and by CI (on every pull request). Both call
[`scripts/check-conventions.sh`](scripts/check-conventions.sh). Existing legacy
code is grandfathered — CI only inspects the lines a change adds — but do not add
new violations, and prefer fixing nearby ones when you touch them.

### 1. Use the managed logger, never the standard `log` package

New code must send log output through the system logger so it lands in the
managed, rotated system log instead of bare stdout.

```go
import "imuslab.com/arozos/mod/info/logger"

// Good — title, message, and the originating error (nil if none):
logger.PrintAndLog("ModuleName", "could not open config", err)

// Bad — bypasses the system log:
log.Println("could not open config", err)   // and log.Printf/Fatal/Panic
```

The package-level `logger.PrintAndLog` delegates to the system-wide logger wired
up in [`src/main.go`](src/main.go); you do not need your own `*logger.Logger`
instance. A library that takes a `*slog.Logger` gets `logger.NewSlog("Title")`,
which writes its records through `PrintAndLog`. The only file allowed to wrap the standard `log` package is the logger
implementation itself ([`src/mod/info/logger/`](src/mod/info/logger/)).

*Enforced as an ERROR* (blocks CI) on added `log.Print*` / `log.Fatal*` /
`log.Panic*` calls.

### 2. New functions ship with tests

Every package under `src/mod/` is expected to carry a `*_test.go` file, and new
functions must come with table-driven Go tests (see
[`src/mod/info/logger/logger_test.go`](src/mod/info/logger/logger_test.go) for
the house style: `t.TempDir()`, `t.Fatalf`/`t.Errorf`, one `Test…` per behaviour).

```bash
cd src && go test ./mod/yourpackage/    # must pass before you push
```

*Enforced* by the CI `go test ./...` gate; the convention checker additionally
*warns* when a touched `mod/` package has no test file at all.

### 3. Dependencies must be MIT / commercial-use-OK

Any module added to [`src/go.mod`](src/go.mod) must be licensed **MIT, BSD-2/3,
Apache-2.0, MPL-2.0, or ISC** — permissive, GPL-compatible, and fine for
commercial redistribution. **Do not add GPL/AGPL/LGPL, source-available
(BSL/SSPL), or unknown-licensed modules.** When unsure, state the dependency's
license in your summary so it can be reviewed before merge.

```bash
go install github.com/google/go-licenses@latest   # optional audit helper
go-licenses report imuslab.com/arozos
```

*Enforced* by a CI reminder whenever `go.mod`/`go.sum` changes — verify the
license of each new dependency before merging.

The list in System Settings > About > Open Source is generated by
[`scripts/licensegen/`](scripts/licensegen/) (read its `README.md`): run it
after changing a dependency, and add vendored JavaScript, engines, fonts or
artwork to its `components.json`. `src/license_list_test.go` fails when a
`go.mod` module is missing from the list.

### 4. New endpoints get the right security control

Register authenticated endpoints through the permission router, not raw
`http.HandleFunc`, so they inherit login, per-module permission and (optionally)
admin/LAN/CSRF checks:

```go
import prout "imuslab.com/arozos/mod/prouter"

router := prout.NewModuleRouter(prout.RouterOption{
    ModuleName:    "System Setting",
    AdminOnly:     true,            // gate admin-only actions
    UserHandler:   userHandler,
    DeniedHandler: func(w http.ResponseWriter, r *http.Request) {
        utils.SendErrorResponse(w, "Permission Denied")
    },
})
router.HandleFunc("/system/yourmodule/list", yourListHandler)
router.HandlePost("/system/yourmodule/action", yourHandler) // changes something
```

The login cookie also comes with a link on another website and with a form of
another port or subdomain, such as a container app next to ArozOS. The router
refuses the forms and WebSockets of others, but a link is a GET like any other:

- **An endpoint that changes something is registered with `HandlePost`**, or
  reads what it changes with `utils.PostPara` / `PostBool` / `PostInt`, which
  read the body only, never the address.
- `utils.FormPara` takes a value from the body or the address. Use it only in
  handlers that look something up.
- A raw endpoint that acts with the login cookie is wrapped in `origin.Guard`.

Use raw `http.HandleFunc` **only** for deliberately public endpoints (e.g. the
`/public/...` registration pages) and treat all request input as untrusted —
validate parameters with `mod/utils` helpers and never interpolate user input
into shell commands or file paths. See
[`src/main.router.go`](src/main.router.go) and
[`src/register.go`](src/register.go) for the patterns.

*Enforced* by a CI/hook *warning* on every added raw `http.HandleFunc`, prompting
a deliberate "authenticated vs. intentionally public" decision.

### 5. Stay portable — no system dependencies, cross-platform safe

ArozOS ships as one self-contained binary that must build and run across the
targets in the [`Makefile`](src/Makefile) (Linux amd64/386/arm/arm64/mipsle/
riscv64, macOS, Windows). Therefore:

- **No hardcoded OS paths.** Build paths with `filepath.Join`, and resolve
  locations via `os.TempDir()`, `os.UserHomeDir()`, or paths relative to the
  binary — never literal `"/usr/..."`, `"/etc/..."` or `"C:\\..."`.
- **No shelling out to platform tools** in shared code. Avoid making features
  depend on external binaries. When a platform-specific call (`exec.Command`,
  `syscall`) is unavoidable, isolate it in a build-tagged file — `foo_linux.go`,
  `foo_windows.go`, `foo_darwin.go`, or behind a `//go:build` constraint — and
  provide a fallback for other platforms. See
  [`src/mod/network/wifi/`](src/mod/network/wifi/) for the pattern.
- Cross-compile to sanity-check: `cd src && GOOS=windows GOARCH=amd64 go build ./...`.

*Enforced as an ERROR* on added hardcoded OS path literals, and as a *warning*
when `exec.Command`/`syscall` appears in a non-build-tagged file.

### 6. No emoji — use an icon library or draw an SVG

**Literal Unicode emoji (😀 🎉 📁 ✅ …) must never appear in the program** — not
in front-end source (HTML/JS/CSS), not in Go source, not in log/UI strings.
Emoji render inconsistently across platforms, fonts and themes, break the visual
language of the desktop, and are not searchable/styleable. Instead, either
**draw the glyph yourself as an inline/local SVG**, or **reuse one of the icon
libraries the existing web apps already ship** (below). This rule is about
*emoji glyphs*; ordinary typographic characters (✓ check marks, → arrows, curly
quotes, em-dashes) are fine.

**Icon resolution order — pick the first that fits:**

1. **Semantic UI icons** — the project's primary, font-based icon set, used by
   virtually every web app. Loaded from
   [`src/web/script/semantic/semantic.min.css`](src/web/script/semantic/);
   write `<i class="download icon"></i>`, `<i class="folder open icon"></i>`,
   `<i class="trash icon"></i>`, etc. Reach for this first for standard UI
   glyphs (the [full set](https://fomantic-ui.com/elements/icon.html) covers
   most needs). See [`src/web/Photo/`](src/web/Photo/) and the SystemAO pages
   for examples.
2. **A local SVG you draw/add** — for app-specific glyphs Semantic UI lacks, or
   custom branding. The web apps ship ~340 of these; keep new ones in the app's
   own `img/` folder (e.g. [`src/web/SystemAO/desktop/img/icons/`](src/web/SystemAO/desktop/img/icons/),
   [`src/web/Musicify/img/`](src/web/Musicify/img/)) and reference them with
   `<img src="img/youricon.svg" ...>` or inline `<svg>…</svg>`.
3. **A font already bundled by that app** — e.g. Material Icons in
   [`src/web/OnScreenKeyboard/`](src/web/OnScreenKeyboard/) or Codicon in
   `Code Studio` (Monaco). Use these **only inside the app that already ships
   them**; don't add a new icon-font dependency (especially a remote CDN one)
   for a new app — prefer option 1 or 2.

Never substitute a raw emoji character for any of the above.

```html
<!-- Good — Semantic UI icon -->
<button class="ui button"><i class="save icon"></i> Save</button>
<!-- Good — local SVG you drew -->
<img src="img/artist.svg" style="width:22px;height:22px;">
<!-- Bad — literal emoji -->
<button class="ui button">💾 Save</button>
```

*Enforced as an ERROR* on added lines (Go and front-end HTML/JS/CSS) that
contain a Unicode emoji.

## How enforcement works

| Mechanism | When it runs | What it does |
|-----------|--------------|--------------|
| `PostToolUse` hook ([`.claude/settings.json`](.claude/settings.json)) | After Claude edits a Go or front-end (HTML/JS/CSS) file | Runs the checker on that file and feeds any finding back so Claude self-corrects |
| GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) | On every push / PR | `gofmt`, `go build`, `go test ./...`, and the diff-scoped convention checker (blocking; scans Go for rules 1–5 and Go + front-end for the emoji rule 6); plus module-wide `go vet` (advisory — never fails CI on grandfathered legacy code) |
| [`scripts/check-conventions.sh`](scripts/check-conventions.sh) | Manually or from the above | Single source of truth for the rules above |

Run it yourself before pushing:

```bash
sh scripts/check-conventions.sh src/path/to/file.go     # check specific files
sh scripts/check-conventions.sh --diff origin/master     # check everything you changed
```

**Escape hatch:** in the rare, justified case where a line must keep a raw
`log`/path literal, append the marker `arozos-lint-ignore` to that line with a
short comment explaining why. Use it sparingly — it is reviewed.

## Repository layout cheatsheet

- [`src/`](src/) — Go module root; `main*.go` boot the server, `*.go` are feature handlers.
- [`src/mod/`](src/mod/) — self-contained library packages (each with its own tests).
- [`src/mod/info/logger/`](src/mod/info/logger/) — the system logger (rule 1).
- [`src/mod/prouter/`](src/mod/prouter/) — permission/auth router (rule 4).
- [`src/mod/agi/`](src/mod/agi/) — the AGI JavaScript gateway runtime (see "What AGI is"); API reference in [`src/mod/agi/README.md`](src/mod/agi/README.md).
- [`src/mod/storage/access/`](src/mod/storage/access/) — drive access lists (see "Who can use a drive").
- [`src/mod/storage/smbserver/aroz/`](src/mod/storage/smbserver/aroz/) — the ArozOS backend of the built-in SMB server; the protocol itself is the `github.com/tobychui/smbsrv` module (see "What the built-in SMB server is").
- [`src/mod/fileservers/servers/syncserv/`](src/mod/fileservers/servers/syncserv/) — the Sync Server file server: `/api/syncserver/upload` for phone automations (an iOS Shortcut every night). It is deliberately outside the session router and signs every request in itself (`Username` header plus `Authorization: Bearer`, or `X-User-Name` plus `X-User-Cred` behind proxies that strip `Authorization`, with a per user sync password or the login password). Each user picks a folder, type and date folders, and skip or replace; files are matched by name, and names received in the last 30 days are remembered. Wired in [`src/syncserver.go`](src/syncserver.go).
- [`src/mod/modules/`](src/mod/modules/) — module registry and the `ModuleInfo` struct shared by WebApps and SubServices, plus disabling modules (see "What a WebApp is").
- [`src/mod/backup/`](src/mod/backup/) — the Backup Center engine (mirror / sync, and the versioned repository in `repo/`), its ArozOS side `manager/`, and `cmd/arozbackup`, the restore command that ships with releases and runs without a server (see "What Backup Center is"). The engine must not import the rest of ArozOS (only `manager/` may; `imports_test.go` enforces it), and the command never makes backups. Read its `README.md`, `FORMAT.md` and `PROPOSAL.md` (decisions in section 11).
- [`src/mod/ime/`](src/mod/ime/) — input method choices and learned words per user; the input methods run in the browser from [`src/web/script/ime/`](src/web/script/ime/) (see "What the input methods are").
- [`src/mod/setupwizard/`](src/mod/setupwizard/) — disk inspection and format checks of the first-run Setup module (see "What Setup is").
- [`src/mod/auth/actdir/`](src/mod/auth/actdir/) — ArozAD: the LDAP directory server and joining another ArozOS (see "What ArozAD is").
- [`src/mod/email/`](src/mod/email/) — IMAP / SMTP backend of the `email` AGI library and the Mail WebApp ([`src/web/Mail/`](src/web/Mail/)).
- [`src/mod/downloader/`](src/mod/downloader/) — download manager behind the `downloader` AGI library and the Web Downloader WebApp ([`src/web/Web Downloader/`](src/web/Web%20Downloader/)); state in `system/downloader/`, desktop endpoint `/system/downloader/tasks` in [`src/downloader.go`](src/downloader.go).
- [`src/mod/netguard/`](src/mod/netguard/) — keeps connections that a non-admin causes off the local network (loopback, private, link local and other special purpose addresses, checked when dialling, so redirects and DNS rebinding are covered). The downloader and the AGI `http` library dial through `netguard.Dialer`; use it for any new feature that connects to a host a user typed in.
- [`src/mod/webpage/`](src/mod/webpage/) — reads a web page as Markdown behind the AGI function `http.readPage`, which the Agents tool `web_fetch` uses; pages are untrusted, so keep the size limits and the hostile page test.
- [`src/third_party/`](src/third_party/) — local modules that `go.mod` points at with `replace`: the Syncthing packages ArozOS embeds, and two empty pure Go stand-ins (`go-libutp`, `llsqlite-adapter`) for the C libraries anacrolix/torrent would otherwise compile when cgo is on, so cgo and non-cgo builds alike use its pure Go uTP and no SQLite. The downloader sets `utp.Default = utp.PureGo`; keep the replace lines when upgrading the torrent library.
- [`src/mod/office/`](src/mod/office/) — converters behind the `office` AGI library and the Office suite ([`src/web/Office/`](src/web/Office/), read its `README.md` first): one package per format — `docx` / `xlsx` / `pptx` and `odf` import and export, import-only `doc` / `xls` / `ppt` for Office 97-2003 (converted to OOXML), `pdf`; the map is in [`doc.go`](src/mod/office/doc.go).
- [`src/mod/filesystem/metadata/pdfrender/`](src/mod/filesystem/metadata/pdfrender/) — pure Go PDF page renderer behind the File Manager's PDF thumbnails (`mod/filesystem/metadata/pdf.go`); parses untrusted files, so read its `README.md` rules before changing it.
- [`src/mod/locale/`](src/mod/locale/) — serves [`src/system/locale/`](src/system/locale/) at `/SystemAO/locale/` and the system font library (see "System locale files and fonts").
- [`src/mod/info/`](src/mod/info/) — reading the host: `perfmon` (load samples), `procinfo` (processes), `hwdev` (device tree), `smbios` (mainboard and memory modules), `sysfs` (Linux `/sys` and `/proc`, replaceable in tests), `macinfo` (the IOKit registry, sound and network names of macOS through purego, without CGO; replaceable in tests too. Ask it only for the properties you need, some are huge), `threadtime` (CPU time of one thread); see "What the Task Manager and the Device Manager are".
- [`src/mod/info/wininfo/`](src/mod/info/wininfo/) — Windows hardware and system information (CPU, memory, drives, disks, USB, network adapters) through the Win32 API. Use it instead of starting PowerShell, `wmic` or helper programs: a console program ArozOS starts shares its console window, and PowerShell's `-WindowStyle Hidden` once hid the window ArozOS was started from.
- [`src/mod/subservice/`](src/mod/subservice/) — reverse-proxied binary subservices (see "What a SubService is"); wired up in [`src/subservice.go`](src/subservice.go).
- [`src/mod/docker/`](src/mod/docker/) — Docker management through the `docker` CLI (System Settings > Containers and the Docker Manager app), wired in [`src/docker.go`](src/docker.go). Build every call with `dockerCommand` / `composeCommand` ([`command.go`](src/mod/docker/command.go)), never `exec.Command("docker")`: on macOS the CLI, its helpers and the engine socket have to be looked up first ([`engine.go`](src/mod/docker/engine.go): Docker Desktop, OrbStack, Colima), because launchd's `PATH` has none of them. Compose calls get only known variables of ArozOS's environment (`composeEnvironment`), as a compose file can put any it sees into a container. The engine belongs to the logged in user there and may start after ArozOS, so an installed engine app is enough to turn the feature on.
- [`src/mod/appproxy/`](src/mod/appproxy/) — Container Apps reverse proxy (see "What Container Apps are").
- [`src/mod/appstore/`](src/mod/appstore/) — app stores of Container Apps (see "What Container Apps are").
- [`src/web/`](src/web/) — front-end assets and WebApps (one folder per module; see "What a WebApp is").
- [`src/web/Agents/`](src/web/Agents/) — the Agents WebApp: chat plus tools on the AI Model, with memory, skills and private chats; read its `README.md`. Its `bash` tool is the Terminal's shell over MCP ([`src/web/Terminal/backend/mcp/`](src/web/Terminal/backend/mcp/)). A new library the shell loads must also be wrapped in `backend/lib/guard.js`, or private chats can reach the saved data through it. What the agent can read or change in System Settings is the list in `backend/lib/settings.js`; its test fails when an endpoint used there is renamed or removed. The skills that come with the app are in `skills/<name>/`; documents are converted by an Office editor in a hidden frame (`?job=convert`).
- [`src/mod/aiservers/llm/`](src/mod/aiservers/llm/) — the AI server client behind the `llm` AGI library and System Settings > AI Integration > AI Model: OpenAI compatible servers, LM Studio, OpenAI's Responses API (GPT and Codex) and Anthropic, one file each. All take and give the same messages, tools and thinking; a new kind goes into `ValidFormat`, the settings page and its locale file.
- [`src/mod/aiservers/mcp/`](src/mod/aiservers/mcp/) — MCP client and the global and private MCP servers (see "What the MCP servers are").
- [`src/web/script/desktop/`](src/web/script/desktop/) — scripts and styles of the web desktop; `desktop.html` holds only its markup. Read its `README.md` (load order, the `parent.` API WebApps call) before changing it, and `PROPOSAL.md` for the planned redesign.
- [`src/system/`](src/system/) — runtime data and config (not shipped in release).
- [`docs/`](docs/) — the os.aroz.org website (GitHub Pages). Its pages are generated by
  [`scripts/sitegen/`](scripts/sitegen/) (a separate, standard-library-only Go module; read its
  `README.md`): edit the JSON, templates and styles there and run `go run .`, never the HTML in `docs/`.
  `docs/agi/` is the exception: the AGI developer docs, built locally by
  [`scripts/agidocgen/`](scripts/agidocgen/) and gitignored.
