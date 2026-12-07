# mod/downloader

The download manager behind the Web Downloader WebApp and the AGI `downloader`
library. The package comment in [`downloader.go`](downloader.go) describes the
design (sources, network guard, staging, the files in `system/downloader`);
each source file starts with a comment on its part.

| File | Part |
|---|---|
| `manager.go` | Tasks, the scheduler (per user and server wide slots), persistence, retries, notifications, stats |
| `httpdl.go`, `stream.go` | Web downloads: ranges with work stealing, If-Range resume, rate limits |
| `ftpdl.go`, `sftpdl.go` | FTP / FTPS and SFTP (host keys trusted on first use) |
| `torrent.go`, `torrent_client.go` | BitTorrent: one anacrolix/torrent client for the server, per task storage |
| `netguard.go` | `newDialer`: the downloads' dialler, on top of [`mod/netguard`](../netguard/), which keeps non-admins off the local network |
| `names.go`, `request.go`, `probe.go`, `settings.go`, `task.go` | File names and conflicts, link and header checks, probing, settings with their ranges, the task record and its view |

## Rules

- **The host decides.** The package never imports the user system: the core
  passes a `Host` (`src/downloader.go`) that resolves folders, checks write
  access and quota and sends notifications. Tests use a fake host.
- **Every connection of a non-admin goes through the guard**: redirects, FTP
  data connections, SFTP, trackers, web seeds and `.torrent` links. A new way
  to connect must use `newDialer(allowPrivate)` (TCP), `newHTTPClient` or
  `netguard.PacketConn` (UDP), never a plain dialler. The guard checks the
  address actually dialled, so DNS rebinding does not get around it.
- **No C code, cgo on or off.** anacrolix/torrent would compile libutp (C++)
  and SQLite (C) when cgo is on. `src/go.mod` replaces both with empty stand-ins
  in [`src/third_party/`](../../third_party/), `torrent_client.go` sets
  `utp.Default = utp.PureGo`, and piece completion is bolt or in memory, never
  SQLite. Keep it that way when upgrading the torrent library; the cgo build in
  CI fails if the stand-ins miss a name.
- **Logins and header values stay on the server**: `TaskView` reports only
  `hasLogin` and header names.

## Tests

```bash
cd src
go test -timeout 240s ./mod/downloader/            # httptest servers and a local torrent swarm
go test -race -timeout 400s ./mod/downloader/      # needs cgo; the torrent tests run too
```

The torrent tests seed over localhost with DHT, trackers and port forwarding
off; `TestTorrentOverPureGoUTP` sends a torrent over uTP only, which checks the
pure Go uTP in cgo builds. The AGI library is tested in
`src/mod/agi/agi.downloader_test.go`.
