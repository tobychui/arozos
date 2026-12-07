---
title: downloader
section: downloader
order: 285
---

The server side download manager behind the Web Downloader app
(`src/mod/downloader`). Downloads run on the server, so they go on
after the page or script that started them ends, and they continue where they
stopped after a restart. It downloads:

- web links (`http`, `https`), with several connections at once when the
  server supports ranges, resume, retries and an optional checksum check;
- `ftp` / `ftps` and `sftp` links (log in with `username` / `password`, or in
  the link);
- BitTorrent: magnet links and `.torrent` files, with file selection, seeding
  to a ratio or time limit, DHT, PEX and UPnP. Every build uses the pure Go
  code of the torrent library, whether it was built with cgo or not.

Every download belongs to the calling user; another user's downloads are never
visible. Folders are virtual paths (default `user:/Download/`) and the user must
be allowed to write there, otherwise the call throws `PermissionDenied`. Users
who are not administrators cannot download from the local network (private,
loopback and link-local addresses), not even through a redirect. Other
failures throw a `DownloaderError`, whose message is meant for the user.

Downloads of network drives (WebDAV, SMB, SFTP, ...) are written to a local
staging folder and moved to the drive once complete. A download counts toward
the user's storage quota.

## `downloader.add(options)` → task

Adds a download and starts it as soon as a slot is free. Exactly one of `url`,
`torrent` and `torrentPath` is needed:

| Field | Description |
|---|---|
| `url` | `http(s)`, `ftp(s)`, `sftp` or `magnet:` link. A link to a `.torrent` file downloads what the torrent describes |
| `torrent` | Contents of a `.torrent` file, base64 (a `data:` URL is fine), at most 10 MB |
| `torrentPath` | A `.torrent` file on the user's drives |
| `folder` | Destination folder; the user's default folder when empty |
| `name` | File name; the server's name (`Content-Disposition`, then the link) when empty |
| `connections` | Connections of a web download, `1` to the server's limit; the user's setting when `0` |
| `headers` | Extra request headers of a web download, `{name: value}` |
| `username`, `password` | Login: HTTP basic auth, FTP or SFTP. Kept until the download is removed, never sent back |
| `checksum` | `"sha256:<hex>"`, `"sha1:"`, `"sha512:"`, `"md5:"` or a bare hex digest, checked when the download completes |
| `conflict` | `"rename"` (keep both, add a number) or `"overwrite"` when the name is taken; the user's setting when empty |
| `paused` | `true` adds it without starting |
| `files` | Indexes of the torrent's files to download; all when empty |

```javascript
requirelib("downloader");
var task = downloader.add({
    url: "https://example.com/ubuntu.iso",
    folder: "user:/Download/ISO/",
    connections: 8,
    checksum: "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
});
sendJSONResp(task);
```

## `downloader.probe(options)` → object

Looks at a link (or `torrent` / `torrentPath`) without downloading it. Takes
the options of `add`, or a link as a string. Returns `{kind, name, size,
resumable, contentType, infoHash, files, trackers}`: `kind` is `http`, `ftp`,
`sftp` or `torrent` (magnet links too), `size` is `-1` when unknown, and `files` lists a
torrent's files as `{path, size}` (padding files have an empty path). A magnet
link is not resolved: it has no `files` until it is added. Gives up after 30
seconds.

## `downloader.list()` → `{tasks, stats}`

Every download of the user, in queue order, and the totals `stats = {down, up,
active, queued, total, torrent}` (`down` / `up` in bytes per second, `torrent`
tells whether torrents can be added).

## `downloader.get(id)` → task

One download. Throws when the id is not one of the user's downloads.

## `downloader.pause(id)` → `true`

Pauses a download. A web download that cannot resume starts over when it is
resumed.

## `downloader.resume(id)` → `true`

Queues a paused or failed download again and resets its retry count.

## `downloader.retry(id)` → `true`

Another name for `resume`, for a failed download.

## `downloader.stopSeeding(id)` → `true`

Ends seeding of a torrent and marks it completed.

## `downloader.remove(id, deleteFiles)` → `true`

Removes the download from the list. An unfinished download always loses its
partial data; `deleteFiles: true` also deletes a finished download's files.

## `downloader.move(id, where)` → `true`

Moves a download to the `"top"` or `"bottom"` of the queue.

## `downloader.setFiles(id, indexes)` → `true`

Changes which files of a torrent are downloaded, by their index in
`task.torrent.files`. At least one file must stay selected.

## `downloader.pauseAll()` → `true`

Pauses every download of the user.

## `downloader.resumeAll()` → `true`

Queues every paused download of the user again (failed downloads stay
failed).

## `downloader.clear(which)` → number

Removes finished downloads from the list (their files stay): `"completed"`,
`"failed"` or `"finished"` (both, the default). Returns how many were removed.

## `downloader.settings()` → object

`{user, admin}` plus, for administrators, `server` and `serverStats`, and for
other users `limits = {maxConnections, torrentEnabled}`.

User settings (`user`):

| Field | Description |
|---|---|
| `folder` | Default destination folder |
| `maxActive` | Downloads running at the same time |
| `connections` | Connections per web download |
| `speedLimit` | Bytes per second over all web, FTP and SFTP downloads, `0` for no limit |
| `autoRetry` | Automatic retries after a network error |
| `conflict` | `"rename"` or `"overwrite"` |
| `seedRatio` | Upload / download ratio torrents seed to, `0.1` to `100` (lower values become `0.1`); use `noSeed` to not seed at all |
| `seedHours` | Longest seeding time, `0` for no time limit |
| `noSeed` | `true` stops torrents as soon as they are downloaded instead of seeding; turning it on also stops torrents that are seeding |
| `notify` | Send a notification when a download finishes or fails |

Server settings (`server`, administrators):

| Field | Description |
|---|---|
| `maxActive` | Downloads running at the same time over all users, `0` for no limit |
| `maxConnections` | The most connections a user may pick |
| `maxDownloadRate` | Bytes per second over everything, `0` for no limit |
| `maxUploadRate` | Torrent upload, bytes per second, `0` for no limit |
| `torrentEnabled` | Allow magnet links and `.torrent` files |
| `torrentPort` | Port the torrent client listens on |
| `torrentUpnp` | Ask the router to forward that port |
| `torrentLan` | Let trackers and web seeds be on the local network |

`serverStats` is `{running, queued, seeding, users, down, up, torrentPort,
torrentError}` over every user.

## `downloader.saveSettings(settings)` → saved settings

Saves the settings and returns them as saved: values out of range are brought
back into range, and an empty folder becomes the default.

## `downloader.saveServerSettings(settings)` → saved settings

Administrators only (`PermissionDenied` otherwise).

## The task object

| Field | Description |
|---|---|
| `id`, `kind`, `url`, `name`, `folder`, `path` | `kind` is `http`, `ftp`, `sftp` or `torrent`; a magnet link is a `torrent` with a `url`. `path` is `folder` + `name` |
| `state` | `queued`, `running`, `paused`, `seeding`, `completed` or `failed` |
| `phase` | While running: `connecting`, `metadata` (magnet waiting for the torrent's info), `downloading`, `verifying`, `moving` |
| `error` | Why it failed, or why it waits to retry (`retryAt`, unix ms) |
| `size`, `done`, `progress` | Bytes; `size` and `progress` (0 to 100) are `-1` while the size is unknown |
| `speed`, `upSpeed`, `eta` | Bytes per second; `eta` in seconds, `-1` when unknown |
| `connections` | Open connections, or connected peers of a torrent |
| `resumable` | Can continue where it stopped |
| `created`, `started`, `finished`, `order` | Unix ms; `order` is the queue position, smallest first |
| `checksum`, `checksumOk` | The expected digest and, once complete, whether it matched |
| `segments` | `[{start, end, done}]` of a multi connection download |
| `attempts` | Automatic retries used |
| `headers`, `hasLogin` | Names of the extra headers and whether a login is kept (values are never sent back) |
| `torrent` | `{infoHash, peers, seeds, uploaded, ratio, seedRatio, seedUntil, files: [{index, path, size, done, selected}]}` |
