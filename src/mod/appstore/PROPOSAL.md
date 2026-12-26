# App Store for Container Apps: proposal

Status: approved 2026-12-25. Phases 1 (browsing), 2 (install) and 3 (open) are
built; 4 (updates) and 5 (v2 stores) are not. Section 10 lists what was built
differently from this plan. Written against `master` (`fbbb7fb8`).

Goal: an administrator browses CasaOS-compatible app stores inside the Container
Apps web app, switches between sources, adds their own, and installs an app
without writing a compose file. The result is an ordinary ArozOS compose stack.

## 1. What the store files contain

| Source | Result | Apps |
|---|---|---|
| `casaos-appstore.paodayag.dev/linuxserver.zip` | 3.0 MB, redirects to the GitHub branch zip | 249 |
| `casaos-appstore.paodayag.dev/coolstore.zip` | 1.4 MB, redirects to the GitHub branch zip | 62 |
| `icewhale.bigbeartechworld.com/big-bear-casaos.zip` | **Dead.** The hostname has no DNS record | - |

Big Bear's GitHub repository and its newer jsDelivr address also return 404. The
only copy found is the fork `ReCasaOS/big-bear-casaos`, last pushed in January
2024, so its images are about three years old. It should not be a preset.

The zips are the whole store, not an index pointing elsewhere:

```
<Repo>-main/
├── store-config.json          store id, localized name, maintainer
├── category-list.json         nine categories
├── supported-languages.json
└── Apps/<App>/docker-compose.yml   one compose file with an x-casaos block
```

`x-casaos` carries title, tagline, description, icon, category, version,
architectures, tips, `main` (the web service), `port_map` (the web port),
`scheme` and `index` (the start path). LinuxServer is translated into 27
languages including zh_TW, zh_CN, ja_JP and ko_KR; Coolstore is English only.

Parsing all 249 LinuxServer apps straight from the zip took 0.11 s on the
development PC, and a one-language list is 122 KB. Both hosts answer a
conditional request with `304`, so checking for changes costs almost nothing.

### What stops these files from running as they are

Counted over all 311 apps:

| Finding | Count | Consequence |
|---|---|---|
| Host port shared with another app | 249 of 303 apps with ports | Port remapping is required, not optional. 113 apps want port 3000 |
| Wants port 8080, the ArozOS default | 34 | Fails on a default ArozOS installation |
| Data under `/DATA/...` | 303 | A CasaOS path. Must map to a folder the admin chose |
| `$PUID`, `$PGID`, `$TZ`, `$AppID` | 278 | CasaOS fills these in. Plain compose leaves them empty |
| Runs on amd64 only | 50 | Must be hidden or marked on ARM boards |
| Privileged, host network or Docker socket | 15 | Needs a clear warning. The 10 on the host network cannot be remapped |
| Passwords written into the file | 20 | Mostly the word `casaos`. Offer generated ones |
| No web port given | 23 | Includes Jellyfin, Emby, Syncthing. Installs, but the admin picks the web port |
| Web port not among the published ports | 3 | Same handling |
| Mounts a single file that must already exist | traefik | Creating a folder in its place would break it |
| Needs CasaOS itself | casaos-toolbox | Mounts `/usr/bin/casaos-cli`. Mark as not supported |
| Project name compose refuses | 1 | `linuxserver-changedetection.io` contains a dot |

## 2. What the administrator sees

Container Apps gets a third admin tab: **Apps | Store | Manage**. It is only
shown when Docker and compose are usable. Other users see no change.

- **Browse:** source switcher (one source or all), categories, search, app tiles
  with icon, title and tagline. Apps this machine cannot run are hidden by
  default. Installed apps show *Open* or *Update*.
- **Manage sources:** add by URL, enable, disable, remove, refresh, with the last
  refresh time and error of each. A dead source keeps its last good catalogue and
  says so.
- **Settings:** updates are manual. Automatic updates are an opt-in, see section 6.
- **App page:** description, screenshots, architectures, the store's own tips, and
  what the app will be allowed to do on the host.
- **Install dialog**, already filled in:
  - web port and other ports, moved to free ones where needed
  - folders, each changeable to a folder on a local drive (for example an existing
    media library)
  - settings from `environment` with the store's descriptions; fixed passwords can
    be replaced by generated ones
  - how the app opens and who may open it
  - *Show compose file*, for review and editing before anything runs
- **Progress** continues when the window is closed and can be reopened.

After installing, the stack is also visible and editable in Docker Manager.

## 3. How it fits the existing code

```
store zip ──> catalogue ──> install plan ──> compose stack ──> Container Apps entry
            mod/appstore   mod/appstore     mod/docker        mod/appproxy
```

Already there and reused: stack storage, validation and start at boot
(`mod/docker/compose.go`), the engine architecture (`GetEngineStatus`), published
apps with groups and desktop pins (`mod/appproxy`), and the nightly task manager.

New package `src/mod/appstore/`, which knows nothing of ArozOS users or of the
Docker CLI. The core passes both in, as `appproxy` does.

| File | Purpose |
|---|---|
| `source.go` | Source list, conditional download, size limits, last good copy |
| `catalog.go` | Reads a store zip into app records without unpacking it to disk |
| `render.go` | Turns a store compose file plus the admin's answers into a plain one |
| `ports.go` | Finds free host ports |
| `risk.go` | Lists what an app gets access to |
| `project.go` | The compose file as a YAML tree: services, ports, mounts, settings |
| `plan.go` | What the install dialog is filled in with, and the last check before a start |
| `folders.go` | Creates and deletes the folders of apps |
| `install.go`, `jobs.go` | Install and uninstall, as background jobs with a log |
| `images.go` | Icon and screenshot cache |
| `handlers.go`, `handlers_install.go` | Admin endpoints under `/system/appstore/` |

Wiring goes into `src/appstore.go`, the page into `ContainerApps/js/store.js`
(the page is one 800 line file today) and strings into its six-language locale.

**Dependency:** `go.yaml.in/yaml/v3` (MIT and Apache-2.0). It is already in
`go.mod` as an indirect dependency and becomes a direct one.

**State:** sources and settings in an `appstore` table of the system database;
downloaded zips and pictures in `system/cache/appstore/`, which can be deleted at
any time; each installed app's answers, source and version in `appstore.json`
inside its own stack folder, so it disappears with the stack.

### Rendering

The compose file is edited as a YAML tree, so everything the renderer does not
know stays as the author wrote it.

1. Project name made valid and unique.
2. `$PUID`, `$PGID`, `$TZ`, `$AppID` replaced by values; a `$` in an admin's
   answer is escaped as `$$`.
3. `/DATA/...` mapped to the data folder. Missing folders are created with the
   right owner first. A path that looks like a file is never created as a folder.
4. Host ports replaced with free ones, checked against ArozOS itself, other
   containers and what is really listening.
5. All `x-casaos` blocks removed, which the runtime does not need.
6. The result checked by `docker compose config`, as today.

### Changes to existing code

- **Progress:** `DeployStack` returns only when every image is downloaded, and
  `streamCommandToWS` kills the command when the page closes. Installs need a
  background job with a log that a page can attach to.
- **Stack names:** `stackNameRegex` accepts capital letters, but compose requires
  lowercase project names. New names should be lowercase only.
- **Container Apps:** `Endpoint` gets a start path (krusader needs
  `/vnc.html?...`) and the *direct* mode below.

## 4. How installed apps open

Container Apps has two modes. *Path* mode shares the desktop's origin, so it asks
the admin to trust the container. *Subdomain* mode needs its own hostname.
Neither is a safe automatic choice for a third-party app.

Proposed: a third mode, **direct**, that opens `http://<host>:<port>/` in a new
tab, as CasaOS does. It works for every app with no path rewriting, and is the
default after an install. The admin can switch to the other modes later. The
*trusted* flag is never set by the store.

Limits to state in the dialog: the port must be reachable, so it does not work
through Cloudflare or a single forwarded port; ArozOS login does not protect it;
and browsers send a host's cookies to every port, so the container can receive the
ArozOS session cookie. The last point is already true today for anyone who opens a
container's port on the same hostname. For path and subdomain mode, the port can be
bound to `127.0.0.1`, so the app is only reachable through ArozOS.

## 5. Security

Installing from a store runs someone else's code with, in practice, root access.

- Every endpoint is administrator only, `POST` for changes, with a CSRF token.
- Adding a source shows that its maintainer decides what gets installed.
- Privileged mode, host network, Docker socket, devices, added capabilities and
  host paths outside the data folder are listed before the install, and the
  dangerous ones need a separate confirmation.
- Nothing updates by itself unless an admin turned that on. A manual update shows
  what changed first, including any new access it asks for. An automatic update
  that asks for new access is never applied: it waits for the admin.
- Zips are untrusted input: limits on download size, entry count, unpacked size and
  compose size, and YAML alias expansion bounded.
- Icon and screenshot addresses come from the store, not the admin, so they are
  fetched through `netguard` with private addresses blocked. The browser asks by app
  id, never by URL. SVGs are served so that scripts in them cannot run.
- Store texts are shown as text, never as HTML.

## 6. Update and uninstall

**Updates are manual by default.** ArozOS contacts a store only when an admin opens
it for the first time, adds a source or presses *Check for updates*. Two separate
switches, both off, turn on automatic updates:

| Switch | What it does every night | Phase |
|---|---|---|
| Update app lists automatically | Downloads changed store lists. Installed apps stay as they are | 1 |
| Update installed apps automatically | Installs new versions of installed apps | 4 |

They are in the settings of the App Store and on System Settings > Containers >
Docker Engine, and are the same setting in both places. They are separate because a
new app list is harmless, while a new version of an app can break it.

- **Update:** a check compares a hash of each app's folder, so changes that keep the
  image tag are noticed too. The new file is rendered with the saved answers. If the
  stack was edited in Docker Manager, the admin chooses between keeping the edit and
  taking the new file; an automatic update skips it. The previous file is kept.
- **Uninstall:** stops the stack and removes it and its Container Apps entry. App
  data stays unless a separate box is ticked.

## 7. Licences

No store content ships with ArozOS, only addresses, and each server downloads for
itself. That matters because LinuxServer-AppStore is GPL-3.0 and Coolstore names no
licence at all. Test fixtures must be written for the tests, not copied. In the
interface, call it "App Store" and describe sources as "CasaOS-compatible".

## 8. Phases

Each ends in something usable and reviewable.

1. **Catalogue (built):** sources, download, parsing, icons, browsing in the new tab
   and the opt-in switch for updating the lists. Installs nothing. *Done when* both working stores can be browsed,
   filtered and searched, and a dead source is reported properly.
2. **Install (built):** rendering, ports, access summary, background jobs, install dialog,
   uninstall. *Done when* a single-container app, one with a database, and one with
   a port conflict install and restart with the server.
3. **Open (built):** direct mode, start path, automatic Container Apps entry, desktop pin.
4. **Updates:** update badge, changes shown, edited stacks, and the opt-in switch for
   updating installed apps automatically.
5. **Optional: v2 stores.** ZimaOS stores now publish a static `store.json` with one
   file per app. Phase 1 recognises such an address and says it is not supported;
   reading one means a second reader next to `ReadCatalogue`. Neither working source
   above needs it.

**Testing:** the development PC has no Docker. Phases 2 to 4 are tested by the owner
on a Linux machine with Docker. Rendering is a pure function and has table tests for
the rows of the table in section 1. Before phase 2 was handed over, all 311 apps of
both stores were rendered and accepted by the library Docker Compose itself uses, and
the pages were driven against a stand-in `docker` program. Never tested here: a real
pull, a real container, folder owners on Linux and the restart with the server.

## 9. Decisions

Made by the owner on 2026-12-25.

| # | Question | Decision |
|---|---|---|
| 1 | Default way to open an installed app | Direct port, section 4 |
| 2 | Where `/DATA` points | Ask once at the first install, suggest `<root>/containers`, allow any local drive |
| 3 | Preset sources | LinuxServer and Coolstore, both on. Big Bear left out |
| 4 | Official CasaOS store | Not a preset. It was one in phase 1 (`casaos.app/store/main.zip`, off) and was removed on the owner's request; its address can still be added by hand |
| 5 | Updates | Manual, unless an admin turns on automatic updates, section 6 |

## 10. What was built differently

- **Folders:** `/DATA/AppData/<name>` of an app that is already used by another one
  becomes `<name>-2`. An app that would write into the own folder of another app asks
  first (access kind `shared`): Sonarr reading the downloads of qBittorrent is fine,
  two copies of a database on the same files are not.
- **Answers are kept** in the `appstore` table when an app is uninstalled without its
  data, or did not start, and fill in the dialog the next time: a database only opens
  with the password it was made with. The answers of a copy that is still installed
  are never used for a second one.
- **Uninstall** deletes only folders exactly one level below `AppData` that no other
  stack uses, and lists them in the dialog. Media folders are never deleted.
- **A failed or canceled install** is undone: containers, stack and empty folders. An
  app that starts but keeps restarting stays, with a warning and its last messages.
- **A restart of the server** in the middle of an install does not undo it. The stack
  starts like any other, which pulls what is missing, and `ResumeInstalls` then adds
  the Container Apps entry.
- **Ports inside the container** follow the ones outside for apps that need both to be
  the same, such as qBittorrent (`samePorts` in `render.go`).
- **HTTPS port of desktop programs:** 98 LinuxServer apps (Audacity, Chromium, ...)
  answer HTTP on 3000 and HTTPS on 3001, and their page needs HTTPS in the browser. The
  store names 3000. On the owner's decision that stays the default, and the install
  dialog only points to the other port (`httpsPort` in `plan.go`).
- **The time zone** comes from `mod/time/timezone.Local()`, which works on Windows too.
- **Direct mode** is opened through `/app/<slug>/`, which checks the login and the
  groups and then redirects to the port. That decides who gets the link, not who can
  reach the port.
- **Not built:** binding the port to `127.0.0.1` when an app is switched to path or
  subdomain mode (section 4). The port stays reachable directly; an administrator can
  change the port line in Docker Manager.
