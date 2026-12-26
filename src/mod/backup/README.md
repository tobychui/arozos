# mod/backup

The backup engine of the ArozOS Backup Center, and `arozbackup`, a command
that inspects, verifies, repairs and restores its backups on any machine,
without ArozOS.

Backups are kept in a documented format ([FORMAT.md](FORMAT.md)) on a local
disk or on an SFTP, SMB, FTP, WebDAV or S3 server, so a backup stays readable
when the server that made it is gone. The plan, the
milestones and the owner's decisions are in [PROPOSAL.md](PROPOSAL.md).

**Status: milestones A1 to A6, and phases B1 to B5 of the integration.**
Mirror and sync backups to any ArozOS drive work, with safety guards, a
recycle area, verification and resumable runs. Versioned backups keep
deduplicated, optionally encrypted snapshots with retention rules, and can
be browsed and restored from the Backup Center web app
(`src/web/Backup Center/`), the `snapshots:/` drive and the File Manager.
Both kinds also go to backup servers (SFTP, SMB, FTP, WebDAV, S3), which
the restore command reads directly. A backup can keep recovery records
(called self-repair in the web app), so damage to it can be repaired without
the source. Jobs check themselves on a schedule (health checks that read
the backup, restore tests), watch the disks under them (SMART, free space)
and an administrator can back up the server's own settings and accounts.
Administrators can also keep parity sets: one or two parity drives that let
a group of ordinary drives survive the loss of one or two of them
(`parity`, the Parity page). The format is not frozen.

| Milestone | Delivers | State |
|---|---|---|
| A1 | storage contracts and conformance suite, local backend, fault injection, local source, manifest, `info` and `version` | done |
| A2 | mirror and sync engine, safety guards, locks, resumable runs; `mirror verify`, `recycle` and `unlock` | done |
| A3 | versioned repository: chunking, packs, encryption, snapshots, retention, restore; scan cache, job runner | done |
| A4 | SFTP, S3, WebDAV, SMB and FTP backends | done |
| A5 | Reed-Solomon recovery records, scrub and self-repair, repair from a second copy; `repair` | done |
| A6 | parity sets across several drives: sync, scrub, fix, rebuild; `parity` | done |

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
`verify -mark`, `repair`, `parity scrub`, `fix` and `rebuild`, `key` and
`unlock` are the only ones that write to the backup location.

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

A parity set spreads over several drives. Give the folders of all of them,
data and parity, in any order; one left out counts as missing:

```
arozbackup parity status D:\ E:\ F:\ P:\                  the drives, the last sync, what is not protected yet
arozbackup parity scrub D:\ E:\ F:\ P:\                   read the set and look for damage (-share, -repair)
arozbackup parity fix D:\ E:\ F:\ P:\                     bring back missing files, repair what a scrub found
arozbackup parity fix -path Photos/a.jpg D:\ E:\ F:\ P:\  check and repair one file
arozbackup parity rebuild -data 2 -to G:\ D:\ F:\ P:\     make drive 2 again on an empty drive G:
```

Files changed since the last sync are not protected, and `fix` never
touches them. `status` only reads; `scrub`, `fix` and `rebuild` write. Only
ArozOS creates and syncs a set.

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
| `backend/smb/interim` | lets the SMB client wait for slow servers that insist on signing |
| `backend/s3` | an S3 bucket (AWS, MinIO, B2, ...) as a `backend.Store`: versioned backups only |
| `backend/connect` | opens any location URL with the right backend, and says whether it can hold mirrors |
| `source` | what a backup reads: the `Source` interface and a sorted walk |
| `source/localdir` | a local folder as a source; records symbolic links, never follows them |
| `scan` | path order, case folding and exclude patterns |
| `guard` | the safety guards: mass deletion, mass modification, scrambled files, bit rot |
| `lock` | one writer per location, safe on stores without atomic create |
| `recovery` | recovery records: Reed-Solomon parity over groups of files or packs, their catalog, second copies of small objects and the scrub state (FORMAT.md 7) |
| `mirror` | the mirror and sync engine, verification, the recycle area and repair; runs limited to changed paths (`RunOptions.Only`) and a mirror read back as a source (`Target.Source`), for copies |
| `parity` | parity sets (FORMAT.md 6.3): the content file, RAID 6 parity segments with the hashes of the data blocks, sync with a journal, scrub, fix, and rebuild of a data or parity drive |
| `repo` | the versioned repository: backup runs, the read API (list, walk, find, diff, open), restore, retention and prune, check and repair, and `Copy`, which keeps the same repository in a second place |
| `repo/chunker` | content-defined chunks (FastCDC) |
| `repo/crypto` | keys, the recovery kit and sealed boxes |
| `repo/pack`, `repo/index` | the binary pack and index structures, and the merged index in memory |
| `internal/runner` | events, log records and the write rate limit shared by the engines |
| `internal/names` | the path rules shared by backends and sources |
| `internal/perms` | which permission bits a copy gets, and which file systems have real ones |
| `cmd/arozbackup` | the command |
| `manager` | the ArozOS side: jobs and run history in `system/backup/backup.db`, schedules, the run queue, guard decisions, notifications, backup servers and their sealed passwords |
| `manager/adapter` | ArozOS drives as a `source.Source` and a `backend.Tree`, with owner checks and quotas |
| `manager/peer` | the vault protocol: one ArozOS server keeps encrypted backups for another, with invites, signed requests (`mod/cluster/acn`) and a `backend.Store` client |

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
(absolute, `..`, NUL, backslash, not UTF-8) are refused everywhere. Files on
a Unix disk may have such names all the same: `source.FromOS` and `ToOS`
write them with placeholder characters and turn them back (FORMAT.md 2.2).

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

A parity set:

```go
set, err := parity.Create(ctx, opts, dataDrives, parityDrives, parity.CreateOptions{Label: "Media"})
set, err = parity.Open(ctx, opts, trees...) // any order; missing drives are allowed
res, err := set.Sync(ctx)                   // every drive must be there
st, err := set.Status(ctx)                  // what changed since the sync, damage found
sr, err := set.Scrub(ctx, parity.ScrubOptions{Share: 0.05})
fr, err := set.Fix(ctx, parity.FixOptions{})
fr, err = set.Rebuild(ctx, parity.RebuildOptions{Role: parity.RoleData, Index: 1, To: newTree})
```

A sync stops with `parity.ErrDamaged` (a `*parity.DamageError` naming the
file) when a file that did not change no longer matches its hashes, rather
than compute parity over the damage: run `Fix` first.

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
- Scheduled health checks (below) call `Repair` with a `Share` below 1,
  which goes on where the last one stopped.

Health checks and disks add (phase B4):

- `manager/checks.go`: a job's `checks` say how often it reads all of its
  backup (`scrubDays`) and tests a restore (`drillDays`), 7 to 365 days or
  never. A health check (`scrub` task) reads one slice a day, so a round
  takes `scrubDays`, and repairs from the recovery records what it can; a
  versioned one holds the repository lock instead of taking it, so backups
  still run. Checks start after the first good backup, only when no backup
  is due and inside the run window, and a "when connected" job checks only
  while its drive is there. New jobs get 30 and 30; the wizard sets the
  health check of a job on a backup server to never, since servers may
  charge for reads.
- `manager/drill.go`: a restore test (`drill` task) restores up to 12
  files (256 MiB) of the newest snapshot into a temporary folder, or reads
  them from a mirror, and compares each with its hash and the original:
  `match`, `intact` (the original changed since), `differs` (same size and
  date, other content, so the backup or the source is wrong) or `failed`.
  The first runs a day after the job is made; one started by hand (the
  Check dialog) resets the clock.
- Damage that a check, verify or restore test finds is kept in the job's
  state (`damage`) until a full repair settles it; the job shows red and
  offers Repair.
- A job whose drive is unplugged no longer fails: `Host.Resolve` wraps
  `ErrUnavailable` (`driveMissing` in `src/backup.health.go`), the run is
  parked and the job shows "waiting for the drive" until it comes back.
- `manager/disks.go`: every `HealthEvery` (6 h, first at the first tick)
  the manager asks the host (`DiskChecker`) for the SMART state of the
  disks under each job's folders. A warning on the disk with the files
  starts a backup at once (trigger `disk`); one on the backup disk tells
  its owner. Each warning is acted on once. The host reads SMART through
  `mod/disk/smart/health*.go` (`smartctl -j`, per platform, cached an hour)
  and only when ArozOS may manage hardware.
- `manager/space.go`: at the same pace it records the free space of each
  backup drive (`SpaceChecker`) and fits a line through the last 30 days
  (3 at least) to say when it fills up; under 3 % free or full within two
  weeks is a warning.
- `manager/system.go` and `src/backup.system.go`: the source `system:/`
  backs up the server's `system/` folder (settings, accounts, databases),
  for administrators only, checked every time it is opened. Caches, logs
  and the restore tools are left out, and databases in use are exported
  to a temporary copy first (`database.Opened`, `Export`). Since it holds
  password hashes and secret keys, it is only ever an encrypted versioned
  backup; it restores to another folder, never over a running server.
- The overview lists the backup disks with their space and SMART state,
  warns about local drives no backup reads or writes, and a safety check
  waiting for an answer can be reviewed in full (every finding, its
  samples, open the folder) before deciding.

Parity sets add (phase B5, administrators only):

- `manager/parity.go` keeps the sets of the server (`ParitySet`, its state
  and counts) and asks the host through `ParityHost`: the local drives
  that may join (`ParityDrives`, with free space and the physical disks
  under each), a whole drive with no user's folder layout in between
  (`WholeDrive`, which still refuses closed and read-only drives), the SMART state of a drive and a notice to every
  administrator. Drives are whole drives, never folders: network, `tmp:/`,
  share and snapshot drives are refused, as are drives inside another
  drive, drives of another set and drives with a backup in their top
  folder. Creating a set lists doubts that need a tick (`ConfirmError`):
  drives on one physical disk, a parity drive with less free space than a
  data drive uses or smaller than the largest. Sizes are of volumes, so
  drives that are folders of one volume are not compared.
- `manager/paritytasks.go` runs `sync`, `scrub`, `fix`, `rebuild` and
  `dissolve` on the run queue. A sync first applies the safety checks
  (delete and modify percent, 20 and 30 by default) to the changes since
  the last sync and stops with the set still protected as it was; it
  repairs from parity a file whose blocks no longer match while its size
  and time did not change, and lists what it cannot repair. The check
  (`scrub` with repair, a slice a day over `scrubDays`) never brings back
  deleted files; only `fix` with the files picked in the changes dialog
  does. Results land in the run history with a `parity` part, and a
  failure, a stop, a missing drive or a disk warning notifies every
  administrator (`#parity=<id>`).
- What is not protected yet is counted in the background (`CountParity`,
  at most every 10 minutes unless asked), per drive, when the Parity page
  or the Overview opens; `ParityChanges` lists up to 500 new, changed and
  deleted files each.
- A rebuild makes a missing data or parity drive again on the same drive id
  (a new disk mounted under the old id) or on another drive, and the set
  then records that drive. Removing a set either forgets it, leaving the
  parity on the drives so it can be imported again (sets found on drives
  are offered on the page), or deletes the parity too.
- `src/backup.parity.go` is the host side and serves
  `/system/backup/parity/{list,drives,check,changes,create,edit,import,rebuild}`
  and the actions `sync`, `scrub`, `fix`, `count`, `pause`, `resume`,
  `cancel` and `remove`, all on the admin router. The web app's page is
  `js/parity.js`; the desktop task panel shows the tasks as protecting,
  checking, repairing, rebuilding or removing.
- Parity tasks take the locks of all the set's drives at once
  (`lock.AcquireAll`), so the lock's settle time is waited once, not once
  per drive.

Copies, live jobs, vaults and the AGI library add (phase B6):

- `manager/copies.go`: a job may keep up to three copies of its backup in
  other places (a USB disk next to the server, a backup server or a vault
  off site), each with its own schedule, which may be `after` (after each
  backup that did not fail), speed limit and pause. A copy is the same
  backup, not a new one: a versioned backup is copied object for object
  (`repo.Copy`, same id and keys, so the same passphrase and recovery kit
  open it), a mirror or sync backup is mirrored from its backed up files
  (`mirror.Target.Source`), so the command restores from a copy on its
  own. A copy runs as a task of its job (`copy`), behind the job's safety
  checks: a versioned copy removes no more than a fifth of its snapshots
  in one run, so a backup emptied by mistake or malware does not empty its
  copies. The Check button reads the whole copy and writes again what
  differs. Repairs of the backup take what the records cannot rebuild from
  a copy. Copy health folds into the job's (`copy*` codes).
- `manager/live.go`: mirror and sync jobs may run "as files change"
  (`live`). The manager watches the source folder (`watch_notify.go`,
  `github.com/syncthing/notify`, MIT: inotify, ReadDirectoryChangesW,
  FSEvents with cgo; elsewhere `ErrLiveUnsupported`), waits until changes
  settle for a minute (at most 10 minutes while they keep coming) and runs
  only the changed paths (`mirror.RunOptions.Only`, `partial` in the run
  record). More than 2000 changed paths, or an overflow, make the next run
  compare everything, as the daily full comparison at the schedule's `at`
  does to catch what the notifications missed. Quiet partial runs of one
  day fold into one history line (`merged`). A folder that cannot be
  watched is tried again every minute and the job shows `liveOff`.
- Vaults (`manager/vault.go`, `manager/peer`): an administrator may let
  other ArozOS servers keep backups on this one, in a folder per paired
  server with a quota each. Pairing uses an invite (`arozvault1:` and
  base64url JSON: address, vault id, public key, a one-time secret, expiry
  of 1 hour to 7 days); the vault keeps only the secret's hash. From then
  on the other server signs every request with its own Ed25519 key
  (`<DataDir>/peer.key`) using the cluster's request signing, checked
  against the vault's list of paired servers. The protocol is a small
  object store at `/backup/peer/*`, outside the session router (`backup`
  is a reserved subservice path), carrying at most 4 MiB per request so it
  passes Cloudflare. Only encrypted versioned backups and copies may go to
  a vault (`checkVaultTarget`), so its administrator can read nothing; a
  self-signed vault is trusted on first use like other servers. On the
  sending side a vault is a backup server of kind `vault`
  (`Remote.Vault`). A vault folder may not overlap a backup, backups may
  not be written inside it, and unpairing a server may delete its data.
  `src/backup.vault.go` serves `/system/backup/vault*` (admin) and
  `remotes/pair`; `src/main.router.go` hands `/backup/peer/` to the vault.
- `src/backup.agi.go` is the host of the AGI `backup` library
  (`requirelib("backup")`, `mod/agi/agi.backup.go`, AGI 4.4): the
  calling user's backups, their health, runs and snapshots, start a backup
  or a check, pause and resume, and `status()`. Every call acts as that
  user, as the web app does.

What recovery records can and cannot do:

- They repair bad sectors, bit rot and a few lost files or packs. They are
  on the same disk as the backup, so they do not replace a second copy.
- The percentage is reached once a record is full (20 packs at 10 %, about
  320 MB); smaller backups take more. A changed percentage applies to new
  data.
- In a mirror, a file that takes up more than a tenth of its record (at
  10 %) can be repaired where it is damaged but not made again when it is
  gone completely.

## What a backup keeps of a file

Its content, name, modification time and, between disks that have them, its
Unix permission bits, so a script or a program inside a macOS `.app` still
runs when it comes back. The rules are in `internal/perms`:

- setuid, setgid and sticky bits are never set, others never get write
  access, and the owner can always read what was restored.
- Windows, FAT, exFAT, NTFS and most network drives have no such bits, or
  report made up ones, so nothing is taken from them; SFTP drives report real
  ones. They are set only on local disks that keep them, and left out
  everywhere else without a warning.
- A mirror sets changed bits without copying the file again, so one made
  before bits were kept catches up on its next run. A restore changes the
  bits of files and folders that were already there only with "overwrite".
- When a disk refuses, the files are still backed up or restored, with one
  warning for the run.

Not kept: the owner and group, access control lists, extended attributes
(Finder tags, resource forks, the quarantine mark), hidden and other flags,
and creation dates. Symbolic links are listed in a snapshot but not restored,
and a mirror leaves them out. A folder downloaded as ZIP has no permission
bits.

## When something goes wrong

What the engine and the manager do so that one bad file, name, disk block or
clock does not cost more than itself:

- **A refused file does not stop a run.** Ten failed writes in a row make a
  mirror run write a small test file (`backend.CheckWritable`): it goes on
  when that works, and stops when the target is gone or full.
- **A slow SMB server is waited for.** Its unsigned "still working" answers
  are not taken for forged ones (`backend/smb/interim`; the SMB drives of
  ArozOS use it too).
- **The old copy goes last.** A moved file whose new copy fails keeps the old
  one and its entry in the hash list.
- **Restores compare content.** A file at the destination with the same size
  and date is read and compared; damaged ones are what people restore for.
  Damaged files and folders of the backup are listed and the rest is
  restored. On a disk that ignores case, the second of two names that differ
  only in case gets a new name.
- **Content that changed under the same size and date** is stored in the new
  snapshot; the run is marked once and the last good snapshot pinned. In a
  mirror it stays a question for the guard.
- **Damaged index files** make a backup store data again and keep every
  recovery record until the repository is repaired.
- **A download of a folder as ZIP** checks each file before it goes in and
  lists damaged ones in `Missing files.txt` (`src/backup.zip.go`). When it
  has to stop halfway, it cuts the connection.
- **Two backups never share a folder**, whichever drive or link leads there
  (`manager/places.go`). On drives with a folder per user, the same path is
  a different folder for each of them.
- **A clock that was ahead** does not hold schedules and checks back until
  the time it showed (`fixClock`); one that is behind for the first minutes
  after a start changes nothing.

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
