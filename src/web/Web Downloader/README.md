# Web Downloader

A download manager WebApp: web links, FTP / FTPS, SFTP, magnet links and
`.torrent` files, downloaded by the server into the user's drives. Downloads
run in the server's download manager ([`src/mod/downloader`](../../mod/downloader/)),
so they keep going after the window closes and continue after a restart.
Group `Internet`; it opens `.torrent` files (`SupportedExt`).

## Files

| File | What it holds |
|---|---|
| `init.agi` | Registers the module (version 2.0, float window and embedded mode, both `index.html`) |
| `index.html` | Markup only: sidebar (filters with counts, totals, settings), toolbar, the list, the details panel, the add / settings / remove dialogs, context menu, toasts, drop overlay |
| `css/downloader.css` | Styles; CSS variables with a `body.dark` override. Below 1080px the details panel overlays the list, below 680px the sidebar is a drawer and dialogs are bottom sheets |
| `js/common.js` | `WD`: icons (inline SVG drawn for this app), `WD.T` (locale with `{name}` placeholders), formatting, `WD.api`, toasts |
| `js/list.js` | State and polling (1 s while something moves, 4 s otherwise, slower in a hidden tab), rows updated in place, details panel, context menu, keyboard, paste and drag and drop, theme, start-up |
| `js/dialogs.js` | Add dialog (probe as you type, torrent file list, advanced options), settings (Downloads, BitTorrent, and Server for admins), remove dialog |
| `agi/api.agi` | The only backend script, see below |
| `locale/web_downloader.json` | zh-tw, zh-hk, zh-cn, en-us, ja-jp, ko-kr. `strings` by key, `titles` by the English `title` attribute; placeholders are set from code |

No other app's files are loaded; the page uses jQuery, `ao_module.js` and
`applocale.js` from `web/script`.

## Backend

`agi/api.agi` is one POST endpoint: `opr` names the operation and `data` holds
its arguments as JSON. It answers the result as JSON, or `{error}`.

| `opr` | Arguments | Notes |
|---|---|---|
| `list`, `settings` | | `{tasks, stats}` and the settings object of `downloader.settings()` |
| `get` | `id` | |
| `probe` | `url` or `torrent` / `torrentPath`, plus the add options | |
| `add` | `urls[]` or `torrent` / `torrentPath`, plus `folder`, `name`, `connections`, `headers`, `username`, `password`, `checksum`, `conflict`, `paused`, `files` | Returns `{added, failed: [{url, error}]}`: each link is added on its own |
| `pause`, `resume`, `stopSeeding`, `remove` | `id` or `ids[]` (`remove` also takes `deleteFiles`) | `{ok, failed}`, or `{error}` when every id failed |
| `move` | `id`, `where` (`top` / `bottom`) | |
| `setFiles` | `id`, `files[]` | |
| `pauseAll`, `resumeAll` | | |
| `clear` | `which` (`completed` / `failed` / `finished`) | |
| `saveSettings`, `saveServerSettings` | `settings` | Server settings are for administrators |

Each operation is a call of the AGI `downloader` library; its reference is the
"downloader API" section of [`src/mod/agi/README.md`](../../mod/agi/README.md).

## Desktop

- Adding a download calls `parent.backgroundTaskSoon()`, and the desktop's
  background task panel lists running, queued and paused downloads next to
  file operations, with pause / resume and cancel
  (`/system/downloader/tasks`, [`src/downloader.go`](../../downloader.go)).
  A download row opens this app.
- A finished or failed download sends a notification when the user's
  "notify" setting is on.
- Opening a `.torrent` file with the app opens the add dialog with it.

## Rules

- Users who are not administrators cannot download from the local network;
  the manager enforces it on every connection, the page only shows the error.
- Logins and header values are never sent back to the page: a task only
  reports `hasLogin` and the header names.
- No emoji (CLAUDE.md rule 6): icons are the SVGs in `js/common.js`.
