# mod/backup

The backup engine of the ArozOS Backup Center, and `arozbackup`, a command
that inspects, verifies, repairs and restores its backups on any machine,
without ArozOS.

Backups are kept in a documented format ([FORMAT.md](FORMAT.md)) on a local
disk or on an SFTP, SMB, FTP, WebDAV or S3 server, so a backup stays readable
when the server that made it is gone. The plan, the
milestones and the owner's decisions are in [PROPOSAL.md](PROPOSAL.md).

**Status: milestone A5 of 6, and phases B1, B2 and B3 of the integration.**
Mirror and sync backups to any ArozOS drive work, with safety guards, a
recycle area, verification and resumable runs. Versioned backups keep
deduplicated, optionally encrypted snapshots with retention rules, and can
be browsed and restored from the Backup Center web app
(`src/web/Backup Center/`), the `snapshots:/` drive and the File Manager.
Both kinds also go to backup servers (SFTP, SMB, FTP, WebDAV, S3), which
the restore command reads directly. A backup can keep recovery records
(called self-repair in the web app), so damage to it can be repaired without
the source. Parity sets come next. The format is not frozen.

| Milestone | Delivers | State |
|---|---|---|
| A1 | storage contracts and conformance suite, local backend, fault injection, local source, manifest, `info` and `version` | done |
| A2 | mirror and sync engine, safety guards, locks, resumable runs; `mirror verify`, `recycle` and `unlock` | done |
| A3 | versioned repository: chunking, packs, encryption, snapshots, retention, restore; scan cache, job runner | done |
| A4 | SFTP, S3, WebDAV, SMB and FTP backends | done |
| A5 | Reed-Solomon recovery records, scrub and self-repair, repair from a second copy; `repair` | done |
| A6 | parity sets across several drives | next |

## The arozbackup command

It ships with every ArozOS release, for every platform ArozOS runs on, and
needs no server. It never makes backups: ArozOS does. Point it at the folder
that contains the `.arozbackup` folder:

```
arozbackup info D:\Backup                        what backup this is, its settings and recent runs
arozbackup mirror verify D:\Backup               read every file and compare it with its hash
arozbackup mirror verify -mark D:\Backup         and record damage, so the next run copies it again
arozbackup repair D:\Backup                      read everything and repair the damage
arozbackup recycle list D:\Backup                runs whose replaced or removed files are kept
arozbackup recycle list D:\Backup <run>          the files one run set aside
arozbackup recycle restore -to D:\Restored D:\Backup <run> [path...]
arozbackup unlock D:\Backup                      remove locks a crashed run left behind
```

A mirror or sync backup holds plain files: copy them back with any file
manager. A versioned backup needs the command to read it:

```
arozbackup snapshots D:\Backup                   the snapshots, oldest first
arozbackup ls D:\Backup latest [folder]          the files of a snapshot
arozbackup find D:\Backup "*.jpg"                every version of matching files
arozbackup cat D:\Backup <snapshot> <file>       one file to standard output
arozbackup diff D:\Backup <snapshot> <snapshot>  what changed between two snapshots
arozbackup restore -to D:\Restored [-path folder] D:\Backup latest
arozbackup serve D:\Backup                       browse it in a web browser or as a WebDAV drive
arozbackup check [-read-data] D:\Backup          check that every snapshot can be restored
arozbackup repair D:\Backup                      read everything and repair the damage
arozbackup key passwd D:\Backup                  change the passphrase
arozbackup key recovery -out kit.txt D:\Backup   make a new recovery kit
```

An encrypted backup asks for its passphrase, or takes `-password-file`,
`-recovery-kit` or `AROZBACKUP_PASSWORD`. Every command that only reads
opens the backup read-only, so inspecting a backup can never change it;
`verify -mark`, `repair`, `key` and `unlock` are the only ones that write to
the backup location.

`repair` takes damaged parts from the backup's recovery records, and what
those cannot give back from another copy of the same backup (for a mirror,
any folder with the same files, the original one included):

```
arozbackup repair -from E:\Backup D:\Backup      a second disk, or a server, with the same backup
arozbackup repair -share 0.1 D:\Backup           read a tenth; the next call goes on from there
arozbackup repair -quick D:\Backup               only look for missing files
arozbackup repair -no-key D:\Backup              an encrypted backup without its passphrase
```

It never removes anything that is still good, lists what it could not
repair, and then exits with code 5.

Every command also takes a server as the location:

```
sftp://user@host:22/srv/backup      (/~/backup for the home folder)
smb://DOMAIN;user@host/share/folder
ftp://user@host/backup              ftps:// encrypts (port 990: implicit TLS)
webdav://user@host/path             webdavs:// for HTTPS
s3://ACCESSKEY@endpoint/bucket/prefix?region=eu-west-1   (s3+http:// without TLS)
```

Passwords never go in the location or on the command line: the command asks
for one, or reads `AROZBACKUP_TARGET_PASSWORD` (S3 also reads
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`); `AROZBACKUP_SSH_KEY` names
an SSH key file. A server key or self-signed certificate it has not seen is
shown for you to confirm on a terminal; without one, give it with
`?hostkey=SHA256:...` or `?certpin=...`, or `AROZBACKUP_HOST_KEY` /
`AROZBACKUP_CERT_PIN`. The location URL Backup Center shows for a server
already carries its key.

Exit codes: 0 success, 1 failure, 2 wrong usage, 3 no backup at the location,
4 location in use by a backup run, 5 done with some files not handled.

Build it from `src/`:

```
go build -o arozbackup ./mod/backup/cmd/arozbackup
make backuptools        every platform, into dist/
```

Releases carry it twice: as assets next to the `arozos` binaries, and in
`web.tar.gz` under `system/backup/tools/`. From there Backup Center copies
it into `.arozbackup/tools/` of a backup when the user asks (Locations,
"Put restore tool here"), so the disk carries its own way back.

## Packages

| Package | What it is |
|---|---|
| `backup` (this folder) | manifest, format and engine versions, run ids, options, progress events, shared errors |
| `backend` | the storage contracts: `Store` (immutable objects) and `Tree` (real directories), name rules, sorted walks, read-only wrappers |
| `backend/backendtest` | the conformance suite every backend runs, including ArozOS's own adapters |
| `backend/local` | a folder on a local or mounted disk, confined with `os.Root`, atomic writes |
| `backend/memory` | an in-memory `Tree`, optionally ignoring case or keeping coarse times, for tests |
| `backend/faulty` | wraps a backend and injects failures, cut uploads, delays and bit rot, for tests |
| `backend/remote` | what the server backends share: location URLs, secrets, TLS pinning and trust on first use, reconnecting sessions, and `Tree`, one `backend.Tree` over the small file interface of a protocol |
| `backend/sftp`, `backend/smb`, `backend/ftp`, `backend/webdav` | servers with folders: `backend.Tree`s, so they hold every kind of backup when they keep file times |
| `backend/s3` | an S3 bucket (AWS, MinIO, B2, ...) as a `backend.Store`: versioned backups only |
| `backend/connect` | opens any location URL with the right backend, and says whether it can hold mirrors |
| `source` | what a backup reads: the `Source` interface and a sorted walk |
| `source/localdir` | a local folder as a source; records symbolic links, never follows them |
| `scan` | path order, case folding and exclude patterns |
| `guard` | the safety guards: mass deletion, mass modification, scrambled files, bit rot |
| `lock` | one writer per location, safe on stores without atomic create |
| `recovery` | recovery records: Reed-Solomon parity over groups of files or packs, their catalog, second copies of small objects and the scrub state (FORMAT.md 7) |
| `mirror` | the mirror and sync engine, verification, the recycle area and repair |
| `repo` | the versioned repository: backup runs, the read API (list, walk, find, diff, open), restore, retention and prune, check and repair |
| `repo/chunker` | content-defined chunks (FastCDC) |
| `repo/crypto` | keys, the recovery kit and sealed boxes |
| `repo/pack`, `repo/index` | the binary pack and index structures, and the merged index in memory |
| `internal/runner` | events, log records and the write rate limit shared by the engines |
| `internal/names` | the path rules shared by backends and sources |
| `cmd/arozbackup` | the command |
| `manager` | the ArozOS side: jobs and run history in `system/backup/backup.db`, schedules, the run queue, guard decisions, notifications, backup servers and their sealed passwords |
| `manager/adapter` | ArozOS drives as a `source.Source` and a `backend.Tree`, with owner checks and quotas |

## Using the engine

ArozOS plugs in through interfaces: a `backend.Tree` or `backend.Store` for
where backups go, a `source.Source` for what they read. An adapter over the
ArozOS file system proves itself with the conformance suite:

```go
func TestAdapter(t *testing.T) {
    backendtest.RunTree(t, func(t *testing.T) backend.Tree {
        tree := newMyAdapter(t) // empty, cleaned up with t.Cleanup
        return tree
    })
}
```

The suite checks what backups depend on: a failed or cancelled write never
leaves a partial object and keeps the previous one, sizes are exact, ranges
are strict, listings hide objects still being written, and bad names
(absolute, `..`, NUL, backslash) are refused everywhere.

A mirror run:

```go
target, err := mirror.Open(ctx, tree) // or mirror.Create for a new one
res, err := target.Run(ctx, src, &backup.Options{
    Logger: logger.NewSlog("Backup"),
    Events: func(e backup.Event) { /* progress */ },
    Decide: func(ctx context.Context, r guard.Report) guard.Decision {
        return askTheUser(r) // nil Decide cancels a run a guard stopped
    },
}, mirror.RunOptions{Source: "user:/Photos"})
```

A run goes through scan, plan, guard, apply, verify and commit. It holds a
lock on the location, records what it copied in a journal on the target as
it goes (so an interrupted run is picked up without copying again), and
writes the new hash list only at the end. Before it removes or rewrites an
alarming share of the files, or files that suddenly look encrypted, it asks
`Decide`: apply, skip the flagged files, or cancel.

## Backup Center

The integration is three pieces:

- `manager/` runs the jobs. It knows nothing of HTTP or users beyond a
  name: the host resolves a job's paths through the `Host` interface, which
  checks the owner may read the source and write the target every time.
- `src/backup.go` is that host, plus the endpoints under `/system/backup/`
  (module router "Backup Center", CSRF on every change, `settings` for
  admins only). It refuses share drives, `tmp:/` and closed drives, and
  sends notifications that open the job.
- `src/web/Backup Center/` is the web app: Overview, Backups with the
  wizard, Restore, Locations, Activity and Settings. Its strings are in
  `locale/backup_center.json`. Running backups also show in the desktop's
  background task panel (`script/desktop/backgroundtasks.js`, `bk:` rows),
  and System Settings > Disk & Storage > Backups
  (`SystemAO/disk/backups/backups.html`) lists them, every user's for an
  administrator. Activity can be cleared (`runs/clear`); that removes
  history only, never backups or a job's health.

Versioned backups add:

- `manager/versioned.go` runs them through `repo`: a backup run, then
  retention and prune. A safety check never stops a versioned run to ask:
  the snapshot is taken and marked suspect, and the last good one is pinned
  with the reason, since older snapshots stay restorable either way.
- `manager/secrets.go` seals passphrases with AES-GCM under a key in
  `system/backup/`, so scheduled runs can open encrypted backups. The
  browser never receives them; the user gets a recovery kit once, when the
  backup is made or its keys change.
- `src/backup.snapshots.go` serves the read side under
  `/system/backup/snapshots/*` (list, tree, search, diff, versions,
  download, pin, forget, restore), `/system/backup/fileversions` for the
  File Manager's properties dialog, the key endpoints and
  `import/inspect`, which opens a backup found on a disk so it can be
  adopted as a paused job.
- `src/backup.drive.go` mounts `snapshots:/`, a read-only drive
  (`mod/filesystem/abstractions/snapshotfs`) with one folder per versioned
  backup and one per snapshot below it, named by the time it was taken. It
  is mounted only while the user has a versioned backup, so Photo, Movie,
  the PDF viewer and the File Manager can open a backed up file in place.

Backup servers add:

- `manager/remotes.go` keeps the servers users save (a name, a location
  without password, a speed limit, for admins sharing and a quota per user).
  A job on one has the target `remote:/<server id>/<folder>`, so `remote`
  is a reserved drive id. The password or SSH key is sealed like a
  passphrase (`remote/<id>` in the secrets table) and never sent back: the
  edit form leaves it empty and keeps the saved one. A server's key or
  certificate is trusted on first use, after the user confirms it in the
  test dialog, and a changed one stops every run with the reason.
- Non-admins connect through `netguard`, so they cannot reach the local
  network. A shared server connects as its owner (an admin), so users may
  back up to the admin's NAS without reaching the LAN themselves. On a
  shared server the owner's jobs sit at its root and everyone else's below
  `users/<name>/`; others see its name and kind, never its address.
  Their usage is counted (table `remoteusage`, recounted when a run starts)
  and a write past the quota fails the run.
- Servers that keep no file times (WebDAV, FTP without `MFMT` and `MLSD`,
  S3) hold versioned backups only; the wizard offers nothing else there.
- `src/backup.remotes.go` serves `/system/backup/remotes/{list,test,add,edit,remove}`.
- Drive jobs may run "when connected": the scheduler notices the target
  drive appearing with this backup on it (by the backup id in its
  manifest, not the drive name), runs the job, and optionally runs it again
  every few hours while it stays.

A drive whose layout is `backup` (Storage Pools) is a backup disk: one
folder per user, hidden from everything except Backup Center.

Self-repair adds:

- A job's `recovery` setting (percent of extra space; 0 is off) is 10 for
  new versioned backups and off for new mirrors, whose files can usually be
  copied again. Runs keep the records in step with the backup. A run that
  cannot write them still succeeds, with a warning.
- `manager/repair.go` runs the `repair` task for every kind of backup. A
  mirror repairs from the records first, then from the source folder where
  the file there is still the one that was copied. The result is kept with
  the run (`fix`), and sets or clears the job's "damaged" state.
- Nothing scrubs on a schedule yet; that is phase B4. The engine side is
  there: `Repair` with a `Share` below 1 goes on where the last one stopped.

What recovery records can and cannot do:

- They repair bad sectors, bit rot and a few lost files or packs. They are
  on the same disk as the backup, so they do not replace a second copy.
- The percentage is reached once a record is full (20 packs at 10 %, about
  320 MB); smaller backups take more. A changed percentage applies to new
  data.
- In a mirror, a file that takes up more than a tenth of its record (at
  10 %) can be repaired where it is damaged but not made again when it is
  gone completely.

## Design rules

- **The engine imports nothing else from ArozOS.** Only `manager/` may; the
  engine and the command never import the manager. No standard `log`: the
  host passes a `*slog.Logger` (`logger.NewSlog` in ArozOS).
- **Nothing dials a server directly.** Backends take `remote.Options`, whose
  dialer ArozOS points at `netguard` for non-admins.
- **Engine packages stay small.** Everything except backend implementations,
  the conformance suite, commands and the manager may import only the
  standard library, `klauspost/compress`, `klauspost/reedsolomon` and
  `golang.org/x/crypto`. `imports_test.go` enforces these rules.
- **Pure Go**, no cgo, builds for every platform ArozOS ships on.
- **Untrusted input.** Anything read back from a backup location is treated
  as possibly damaged or hostile: sizes and offsets are checked. Run the
  tests as 32-bit too (`GOARCH=386 go test ./mod/backup/...`).

## Testing

From `src/`:

```
go test ./mod/backup/...
GOARCH=386 go test ./mod/backup/...
go test -race ./mod/backup/...
```

Part of ArozOS, under its licence (GPLv3).
