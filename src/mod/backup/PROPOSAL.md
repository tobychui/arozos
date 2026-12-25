# Backup Center - proposal

Status: **engine milestones A1 to A6 and integration phases B1 to B6
built** (see [README.md](README.md) for what exists, and the "as built" notes
under section 8 for where they differ from this plan). Written
2026-12-14 and revised the same day: the engine and its restore command are
built first, kept apart from the rest of ArozOS, and ArozOS integrates them
afterwards. All decisions in section 11 were answered by the owner on
2026-12-14.

Backup Center is a new system app in which a user picks what to protect
(folders or whole drives), where to put the copy (another local disk, a USB
disk, a network share, cloud storage or another ArozOS server), and how: a
browsable mirror, a scheduled one-way sync, or a versioned, deduplicated
backup with history. Optional parity adds the ability to repair data on top
of copying it, and a set of "smart recovery" guards stop a backup from
quietly copying damage (bit rot, ransomware, a dying disk) over the last good
copy.

The work is split in two parts:

- **Part A, the engine** (`src/mod/backup/` and its subpackages, part of the
  ArozOS module and licence): the backup engine, the on-disk format, every
  storage backend, and `cmd/arozbackup`, a command-line tool that can
  inspect, verify, repair and restore any backup **without ArozOS**. The
  engine imports nothing else from ArozOS (D7: no separate repository).
- **Part B, the integration** (`src/mod/backup/manager/` and
  `src/web/Backup Center/`): users, permissions, schedules, the web app,
  notifications, SMART, the File Manager and the `snapshots:/` drive. It
  drives the engine through interfaces.

The open decisions are collected in [section 11](#11-decisions-for-the-owner).

---

## 1. What exists today

### 1.1 The old Hybrid Backup (removed)

`mod/disk/hybridBackup` existed up to v1.x and was deleted in the v2.0 release
(`b3cbca2f`). It worked on a drive whose storage pool entry had
`Hierarchy: "backup"` and a `Parentuid`, and had three modes:

| Old mode | Behaviour |
|---|---|
| `basic` | new files copied within 1 min, changed files within 30 min, deleted files removed from the backup after 24 h |
| `nightly` | the whole parent drive copied every night |
| `version` | daily snapshot folders plus a link map pointing unchanged files at older snapshots |

What it left behind, all dead today:

- `web/SystemAO/disk/backup/backups.html`, `web/SystemAO/disk/disk_restore.html`
  and `web/SystemAO/disk/disk_snapshot.html` still call `/system/backup/*`
  endpoints that no longer exist.
- `//HyperBackupManager` in `mod/storage/storage.go` and
  `//StorageDaemonInit()` in `startup.go`.
- `Hierarchy == "backup"` checks that hide such drives from users
  (`mod/user/directoryHandler.go`, `file_system.go` trash roots,
  `syncthing.go`). These are worth keeping: Backup Center reuses the flag to
  hide a target drive from the File Manager.

Why it was weak, and what the new design must not repeat: one ticker loop ran
every task in turn, nothing was verified after copying, corruption on the
source was copied straight over the good copy, targets were local only, a
panic simply disabled the task, and the backup could only be read by the
ArozOS instance that wrote it.

### 1.2 Pieces the integration can reuse

| Need | Existing piece |
|---|---|
| Any ArozOS drive as source or target | `FileSystemAbstraction` (`localfs`, `smbfs`, `sftpfs`, `ftpfs`, `webdavfs`, `s3fs`, `clusterfs`) |
| Who may read / write a drive | `User.CanRead` / `CanWrite`, drive access lists (`mod/storage/access`) |
| No LAN for non-admins | `mod/netguard` dialer |
| Disk health | `mod/disk/smart` (smartctl), `mod/disk/diskmg` |
| Scheduling | `mod/time/nightly` (incl. `MasterNodeOnly` for cluster drives) |
| Alerts | `mod/notification` agents: desktop, SMTP, Telegram, webhook |
| Progress on the desktop | the tray background task panel (`web/script/desktop/backgroundtasks.js`), which already merges file operations and downloader rows |
| Per-file history | `mod/filesystem/localversion` (`.metadata/.localver`), the trash |
| Signed server-to-server calls | `mod/cluster/acn` (Ed25519 keys, replay protection, 4 MiB chunked transfers) |
| Logging a library through the system log | `logger.NewSlog("Title")`, as done for smbsrv |

### 1.3 How it differs from what is already there

| Feature | What it does | Why it is not a backup |
|---|---|---|
| RAID (mdadm) | block-level redundancy | a deleted or encrypted file is deleted or encrypted on every member at once; Linux only, needs blank disks of the same size |
| Syncthing integration | continuous sync between devices | two-way, so damage travels; history is limited |
| Cluster replication | keeps N copies of `cluster:/` files | same file on every node, no history, cluster only |
| Local versions and trash | history on the same disk | dies with the disk |

Backup Center is the only piece that keeps an **independent, verifiable copy
somewhere else**, with history.

---

## 2. Goals and non-goals

**Goals**

- One place to protect data: pick a source, pick a target, pick a mode.
- Targets: local drives, USB disks, SMB, SFTP, FTP, WebDAV, S3 compatible
  storage, and another ArozOS server.
- Modes: mirror, scheduled sync, versioned snapshots (section 3), plus optional
  parity (section 4).
- Every copy can be verified, and damaged copies repaired where redundancy
  exists.
- **A backup outlives ArozOS:** the format is documented, and a restore
  command that ships with every ArozOS release reads it on any machine.
- **Isolated dependencies:** the engine imports nothing else from ArozOS (a
  test enforces it). Its core packages have no network dependencies, and each
  storage backend is a separate package, so a program pays only for what it
  imports.
- Pure Go, no CGO, no external binaries, builds for every ArozOS `Makefile`
  target.
- Usable by normal users for their own files, not only by admins.

**Non-goals**

- Block-level disk images or OS images (ArozOS's own configuration is covered,
  see 5.8).
- Replacing mdadm RAID. The RAID page stays.
- Continuous two-way multi-device sync. Syncthing already does that (see
  decision D4).
- Application-consistent snapshots of databases written by other programs in
  the first release. Filesystem snapshots (btrfs, ZFS, VSS) are a later,
  build-tagged addition on the ArozOS side.

---

## 3. Backup modes

Every job is **source(s) + target + mode + trigger + options**. All three
modes are implemented in the library; ArozOS only configures and runs them.

| Mode | On the target | Deleted files | History | Best for |
|---|---|---|---|---|
| **Mirror** | plain files, an exact copy | follow the source after a grace period | overwritten or deleted files kept in a recycle area for N days | second disk next to the server, quick browsing |
| **Sync** | plain files | per job: follow the source / keep forever / keep N days | as mirror | photo archives, a USB disk you rotate, a NAS share |
| **Versioned** | a deduplicated repository (`.arozbackup/`) | live on in older snapshots | full point-in-time snapshots with a retention policy | real backups, offsite, cloud, ransomware protection |

### 3.1 Mirror

- One way, source to target. After a run the target equals the source.
- Files that are overwritten or deleted on the target are not destroyed:
  they move into `.arozbackup/recycle/<run id>/` and expire after a grace
  period (default 30 days). That gives the old "basic" mode's safety
  without its 24-hour cliff.
- A hash list of the mirrored files is kept in `.arozbackup/mirror/`, so the
  CLI can verify a mirror with no ArozOS around.
- Triggers come from the host: on a schedule, or **near-real-time** (ArozOS
  phase B6), where a change feed from ArozOS's own write paths is debounced to
  about a minute, plus a full reconcile scan on a schedule for changes made
  outside ArozOS.

### 3.2 Sync (scheduled)

- One-way periodic copy with a **deletion policy** chosen per job:
  - *Follow source*: the same as mirror, with the same recycle area.
  - *Keep deleted*: an archive. Files deleted from the source stay on the target.
  - *Keep deleted for N days*.
- *Overwrite policy*: overwrite, or keep the old copy as `name (YYYY-MM-DD).ext`.
- Typical use: weekly copy of `Photo/` to a USB disk that is plugged in only
  on Sundays (trigger "when the target is connected", see 5.5).

Two-way sync is decision D4. The recommendation is to leave it to Syncthing.

### 3.3 Versioned (snapshot repository)

A deduplicating repository, close to restic or Kopia in idea, but with its own
documented format (`FORMAT.md` in the library) so the library can store it on
any backend.

```
<target root>/.arozbackup/
  README.txt             what this folder is, where to get the CLI, the three restore commands
  manifest.json          format version, minimum reader version, repo id, chunker and cipher parameters
  keys/                  master key wrapped by passphrase (Argon2id) and by the recovery key
  data/<2 hex>/<id>.pack packs of 16-64 MiB holding compressed, optionally encrypted chunks
  index/<id>.idx         chunk id -> pack, offset, length
  snapshots/<id>.json    time, job, host, source, root tree id, stats, flags (pinned, suspect)
  recovery/<id>.rec      Reed-Solomon recovery records for a group of packs (4.2)
  locks/                 run locks with host and expiry
```

- **Chunking:** FastCDC content-defined chunks, average 1 MiB (256 KiB to
  4 MiB). The 4 MiB ceiling matches the cluster transfer limit, so the peer
  target (7.5) can send one chunk per request through Cloudflare. A small
  in-house implementation (about 200 lines, fixed gear table, test vectors).
- **Identity:** SHA-256 of the plaintext chunk. When the repository is
  encrypted, HMAC-SHA-256 with a repository key, so the ids reveal nothing.
- **Compression:** zstd (`klauspost/compress`), skipped for chunks that do not
  shrink, such as JPEG or video.
- **Encryption (optional, per repository):** AES-256-GCM, key from passphrase
  through Argon2id. A one-time **recovery kit** (key + repository id) is created
  with the repository; the CLI accepts it in place of the passphrase.
- **Immutability:** packs, indexes and snapshots are written once and become
  visible only when complete (temporary name and rename, or one S3 PUT), so an
  interrupted run never leaves a half-written object. A crashed run is simply
  run again, and chunks already uploaded are reused.
- **Retention:** keep last N, plus hourly / daily / weekly / monthly / yearly
  (grandfather-father-son). Pinned snapshots are never pruned.
- **Prune with a deletion delay:** pruning marks packs unused and deletes them
  only after 7 days. A mistaken retention change, or a compromised admin
  account, cannot erase history at once.
- **Check:** structural check (every snapshot resolves, every index entry
  points inside a pack) and data check (re-hash N % of packs per run, rotating).
- **Compatibility promise:** every ArozOS release reads every older format
  version. `manifest.json` carries a minimum reader version, so an older CLI
  refuses a newer repository with a clear message instead of misreading it.

---

## 4. Parity protection (optional)

Parity is not a copy mode. It is a **protection layer** that adds the ability
to repair. There are two kinds, for two problems. Both are in the library, so
the CLI can repair and rebuild without ArozOS.

### 4.1 Parity sets: protect a group of data drives (admin)

A SnapRAID-style **snapshot parity** across ordinary drives:

- Pick 2 to N **data drives** (existing local drives, any size, any filesystem,
  data already on them, no reformatting) and **1 or 2 parity drives**, each at
  least as large as the largest data drive.
- Each file on each data drive gets a range of blocks (256 KiB) in a shared
  "parity space". For every block position, parity is computed across the data
  drives: one parity drive = XOR, two = Reed-Solomon
  (`klauspost/reedsolomon`, MIT).
- The **content file** (block map plus a hash per block) is written to every
  drive of the set, so losing any one drive never loses the map.
- Operations, on a schedule or by hand:
  - **sync**: update parity for files that changed since the last sync;
  - **scrub**: verify N % of blocks per run against the hashes;
  - **fix**: rebuild a failed drive onto a replacement, or repair single files
    (bit rot found by a scrub, or a file deleted by mistake since the last sync).
- Survives: one (or two) whole drive failures, bit rot, accidental deletion
  since the last sync.
- Does not protect: files changed after the last sync. The UI shows "unprotected
  changes: 312 files, 4.1 GB" until the next sync. If a file is deleted after a
  sync, its blocks stay reserved until the next sync, so the rest of the stripe
  can still be rebuilt.
- Compared with the RAID page: works on Windows and macOS, mixed disk sizes,
  existing data, and each data drive stays a normal, readable filesystem. The
  cost is that it is not real-time.

### 4.2 Recovery records: protect the backup itself

For versioned repositories (and optionally for mirror targets), every group of
*k* packs gets *m* Reed-Solomon parity shards in `recovery/` (default about
10 %, set per job). A backup on a single USB disk then survives bad sectors and
bit rot: a scrub that finds a bad pack rebuilds it from the group's parity.

### 4.3 More than one target (3-2-1)

A job may name a **second target**, or a **copy job** may replicate one
repository to another (for example nightly local USB, weekly S3). Repair can
then fetch a damaged pack from the other copy (`arozbackup repair --from`).

---

## 5. Smart recovery and safety guards

The detection logic is in the library, as functions that return a verdict.
What to do about a verdict (pause, ask someone, notify) is decided by the host:
ArozOS shows a decision in the web app, and the CLI asks on the terminal or
follows a flag.

### 5.1 End-to-end integrity (library)

- Hashes are taken while reading the source, once, and travel with the data.
- Optional **read-back verification** after writing (default on for USB and
  remote targets).
- Mirror and sync targets keep a hash list, so they can be scrubbed like
  repositories.

### 5.2 Scheduled scrub and self-healing (library, scheduled by ArozOS)

A scrub re-reads a rotating slice of a target. Damage is repaired from the
first source that works: recovery records, then a parity set, then the second
target, then the live source if its hash still matches. Anything left
unrepaired is reported with the exact files affected.

### 5.3 Bit-rot guard on the source (library)

If a file's content hash changed but its size and modification time did not,
it is almost certainly corruption, not an edit. The run **does not overwrite
the good copy**: the change is quarantined and reported, and the host offers
"restore this file from backup". (Built differently for versioned backups:
some programs edit in place and put the date back, such as encrypted
containers, and their files would never have been backed up again. The new
content goes into the new snapshot, the run is marked suspect once and the
last good snapshot is pinned, so neither version can be lost.)

### 5.4 Mass-change (ransomware) guard (library verdict, host decision)

Before applying deletions and overwrites, the plan is compared with
thresholds: more than X % of files (default 20 %) or more than N files changed
or deleted, many renames to unknown extensions, or high-entropy content in a
sample of changed files that used to be compressible text or documents.

- Mirror and sync: the run **pauses before touching the target** and calls the
  host's `Decide` callback. ArozOS asks the job owner and admins (apply, skip
  these files, cancel); the CLI asks on the terminal.
- Versioned: the snapshot is still taken (it costs little thanks to
  deduplication), but it is flagged *suspect*, and the last good snapshot is
  **pinned** so retention cannot push it out.

### 5.5 Disk-aware triggers (ArozOS)

- **SMART warning on a source disk** (pre-fail, reallocated or pending sectors
  rising): notify, and start an **emergency run** of every job that reads from
  that disk.
- **SMART warning on a target disk**: warn that the backup lives on a failing
  disk, and suggest a second target.
- **Target missing** (USB unplugged, NAS off): the job waits in a "waiting for
  target" state instead of failing every hour. Its "when connected" trigger
  recognises the disk by the repository id in `.arozbackup/manifest.json`, not
  by mount path. Detection of removable disks is build-tagged per OS, with a
  "poll the path every minute" fallback.

### 5.6 Health dashboard and alerts (ArozOS)

- Age of the last successful run per job ("no successful backup for 3 days"
  becomes a warning, then an error).
- Free space forecast per target from the growth of recent runs ("full in about
  40 days").
- **Unprotected data**: drives and user folders that no job covers.
- Alerts through `mod/notification` (desktop, email, Telegram, webhook), with
  the level per job: failures only / warnings / every run.

### 5.7 Crash-safe, resumable runs (library)

Every run goes through **Scan, Plan, Guard, Apply, Verify, Commit**. A mirror
run records what it has copied in a journal on the target itself (every 1000
files or 30 seconds), not in a host cache folder, so a run started from
another machine or after a reinstall resumes too. Mirror writes go to
`name.arozbackup-tmp-<hex>` and are then renamed, and an old copy is moved to
the recycle area before its replacement lands, so a target never holds a
half-overwritten file. One run per target at a time, using a lock object with
an expiry that is safe on stores without atomic create (FORMAT.md 3.3). Every
run takes a `context.Context`, so the host can cancel it.

### 5.8 Disaster recovery

- **Standalone CLI (library):** `arozbackup` restores, verifies and repairs any
  backup on any machine, from a local folder or straight from SFTP, S3, WebDAV,
  SMB or FTP (section 7.3). Every target holds `.arozbackup/README.txt` saying
  what the folder is, where to download the CLI, and how to restore.
- **Import backup (ArozOS):** on a fresh ArozOS, point Backup Center at a drive
  or remote. It reads the manifest, lists snapshots and restores.
- **System state source (ArozOS):** an optional source holding ArozOS's own
  configuration: storage pool files, drive access rules, permission groups and
  a consistent copy of `ao.db` (bbolt `tx.WriteTo` inside a read transaction).
  A reinstall then comes back with its accounts and drives. Restoring system
  state needs an admin and a restart, done from the Setup wizard's "restore
  from backup" path. The CLI can extract these files too; it does not need to
  understand them.
- **Restore drills (ArozOS):** monthly, a random sample of files from each job
  is restored into `tmp:/`, compared by hash and deleted. Failing drills are
  reported. A backup that has never been restored is untested.

### 5.9 Browsing and restoring (ArozOS, through the library's read API)

- A **timeline** of snapshots, a file tree per snapshot, search by name across
  all snapshots, and diff between two snapshots.
- Restore to the original place (never silently overwriting: keep both /
  overwrite / skip), to another folder, or download as a zip.
- **File Manager integration:** a "Backups" tab in the properties dialog lists
  the versions of the selected file in every snapshot and recycle area, with
  Restore. It sits next to the existing local version history.
- **`snapshots:/` drive:** a read-only drive abstraction that mounts a snapshot
  the way `share:/` mounts shares, so Photo, Movie or PDF Viewer can open a
  backed-up file directly before restoring it.

---

## 6. Who can use what (ArozOS)

Permissions are entirely ArozOS's concern: the library has no idea of users.
Backup Center registers in group **System Tools**, so every user sees it
(`modules.IsUniversalGroup`). What each user can do is decided per action:

| | Normal user | Admin |
|---|---|---|
| Sources | folders they can read | anything, including whole drives, other users' folders and system state |
| Local targets | drives they can **write** | any local drive |
| Remote targets | internet hosts they enter themselves (dialled through `netguard`, so no LAN); admin-published **shared targets** | anything, LAN included |
| Shared targets | each user gets `users/<name>/` with an admin-set quota | publish them |
| Parity sets, peer vault, system state | - | yes |

Rules the integration must follow:

- **Checks live in the adapters.** The ArozOS `Source` and target adapters ask
  `CanRead` / `CanWrite` as the job's owner on every call, so the library can
  never reach past what the owner may touch, and a job whose owner lost access
  stops with a clear reason instead of running with system rights.
- Restores check `CanWrite` on the destination.
- Remote credentials and remembered encryption passphrases are **sealed** with
  AES-GCM using a key in `system/backup/`, the same approach as the git and mail
  credentials, and handed to the library only when a run starts. They are
  never sent back to the browser.
- Jobs whose source is `cluster:/` run on the metadata leader only, the same
  pattern as `nightly.TaskOption{MasterNodeOnly: true}`.

---

## 7. Architecture

### 7.1 The split

```
 +---------------------------- ArozOS (GPLv3, this repo) ----------------------------+
 |  src/web/Backup Center/      web app                                               |
 |  src/backup.go               wiring, endpoints, registration                       |
 |  src/mod/backup/manager/     jobs, owners, triggers, queue, store,                 |
 |                              notifications, SMART, desktop tasks                   |
 |  src/mod/backup/manager/adapter/  Source + Target over FileSystemAbstraction,      |
 |                              CanRead / CanWrite of the job owner on every call     |
 |  src/mod/backup/manager/peer/     vault + peer transport over mod/cluster/acn      |
 |  src/mod/filesystem/abstractions/snapshotfs/   snapshots:/ drive                        |
 +-------------------------------------|---------------------------------------------+
                                       | imports, never the other way
 +-------------------------------------v-------- src/mod/backup (the engine) ----------+
 |  core:     job  mirror  repo  scan  guard  recovery  parity  backend (interfaces)   |
 |  backends: backend/local  backend/sftp  backend/s3  backend/webdav  backend/smb     |
 |            backend/ftp    backend/faulty (tests)                                    |
 |  cmd/arozbackup             the restore command (imports everything but manager)   |
 +------------------------------------------------------------------------------------+
```

The rule that keeps the split honest: **the engine imports no ArozOS package
outside `mod/backup`, and never `manager/`**, and its core packages never
import a backend. `imports_test.go` checks both on every `go test`.

### 7.2 Engine layout (`src/mod/backup`)

```
mod/backup/                     package backup, part of imuslab.com/arozos
  README.md                     overview, CLI usage, how to use the engine
  FORMAT.md                     on-disk format specification, versioned
  doc.go errors.go events.go    shared types: Entry, Event (progress), named errors
  backend/                      interfaces Store and Tree, Capabilities, conformance test suite
  backend/local/                local folder: temp + rename, fsync
  backend/memory/               in-memory tree (case-insensitive and coarse-time modes) for tests
  backend/sftp/ backend/s3/ backend/webdav/ backend/smb/ backend/ftp/
                                one package per remote; each accepts an optional DialContext
  backend/faulty/               fault-injection wrapper: fail the n-th write, rename, list; slow and partial writes
  source/                       Source interface; source/localdir reads a local folder
  scan/                         path order, case folding, exclude patterns (scan cache: A3)
  lock/                         one writer per location (FORMAT.md 3.3)
  mirror/                       mirror and sync engine: plan, apply, recycle area, hash list, verify
  repo/                         create / open / unlock, snapshots, retention, prune, check, restore,
                                read API (tree, stat, open) for browsing and the snapshots:/ drive
  repo/chunker/                 FastCDC
  repo/crypto/                  Argon2id key wrap, AES-GCM, HMAC ids, recovery kit
  repo/pack/ repo/index/        on-disk structures (parsers of untrusted input)
  recovery/                     Reed-Solomon recovery records, scrub and repair
  parity/                       parity sets: content file, sync, scrub, fix
  guard/                        bit-rot and mass-change verdicts (pure functions)
  job/                          (A3) runs one job of either kind; in A2 mirror.Target.Run
                                does this itself, with internal/runner for events and rate limit
  cmd/arozbackup/               the restore command
  manager/                      (B1) the ArozOS side; the only package that imports ArozOS
```

No scheduler, no users, no database server, no web UI: the library runs one job
or one operation when asked and returns. Scheduling is the host's job (ArozOS,
or cron / Task Scheduler for the CLI).

### 7.3 Library interfaces (sketch)

```go
// backend: what a repository needs (immutable objects)
type Store interface {
    Stat(ctx context.Context, name string) (ObjectInfo, error)
    Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) // length -1: to the end
    Put(ctx context.Context, name string, r io.Reader, size int64) error          // visible only when complete
    Delete(ctx context.Context, name string) error
    List(ctx context.Context, prefix string, fn func(ObjectInfo) error) error
    Capabilities() Capabilities // range reads, atomic rename, ...
}

// backend: what a mirror or sync target needs (a browsable tree)
type Tree interface {
    Store
    MkdirAll(ctx context.Context, dir string) error
    Rename(ctx context.Context, from, to string) error
    SetModTime(ctx context.Context, name string, t time.Time) error
    ReadDir(ctx context.Context, dir string) ([]Info, error) // backend.Walk sorts and recurses
}

// source: what is backed up
type Source interface {
    ReadDir(ctx context.Context, dir string) ([]Entry, error) // source.Walk sorts and recurses
    Open(ctx context.Context, path string) (io.ReadCloser, error)
    Stat(ctx context.Context, path string) (Entry, error)
}

// job options the host fills in
type Options struct {
    Logger   *slog.Logger                                          // ArozOS passes logger.NewSlog("Backup")
    Events   func(Event)                                           // progress, phase changes, warnings
    Decide   func(context.Context, guard.Report) guard.Decision    // mass-change pause; nil = cancel
    CacheDir string                                                // scan cache (A3); temp files
    Limit    int64                                                 // bytes per second
    Host     string                                                // shown in locks and run records
    Clock    func() time.Time                                      // tests
    LockWait time.Duration                                         // lock settle time; tests
}
```

A `backend` conformance test suite is exported, so ArozOS runs the same tests
against its adapter that the library runs against its own backends.

### 7.4 The CLI (`cmd/arozbackup`)

The command inspects, verifies, repairs and restores; it never makes or
prunes backups (D8). Every read command opens the target **read-only**, so
pointing the tool at a backup cannot harm it.

```
arozbackup info      <target>                          what is here: mirror, repository or parity set; format version
arozbackup snapshots <target>                          list snapshots (time, job, host, size, flags)
arozbackup ls        <target> <snapshot> [path]        browse a snapshot
arozbackup find      <target> <pattern>                search every snapshot by name
arozbackup cat       <target> <snapshot> <file>        write one file to stdout
arozbackup diff      <target> <snapshot A> <snapshot B>
arozbackup restore   <target> <snapshot> [path...] --to <dir> [--keep-both|--overwrite|--skip]
arozbackup serve     <target> [--addr 127.0.0.1:8080] [--webdav]
                                                       read-only browser page, or a WebDAV share the OS
                                                       file manager can open (no FUSE needed)
arozbackup check     <target> [--data 10%]             verify; exit code for scripts
arozbackup repair    <target> [--from <second target>] repair from recovery records or another copy
arozbackup recycle   list|restore <target> ...         mirror / sync recycle area (built in A2)
arozbackup mirror    verify [-mark] <target>           check a mirror, record damage for the next run (built in A2)
arozbackup unlock    <target> [-all]                   remove locks a crashed run left (built in A2)
arozbackup parity    status|scrub|fix|rebuild <content file>
arozbackup key       passwd|add|recovery <target>      manage passphrases with the recovery kit
arozbackup version
```

- **Targets** are a path or a URL: `D:\Backup`, `/mnt/usb`, `sftp://user@host:22/path`,
  `s3://endpoint/bucket/prefix`, `webdavs://host/path`, `smb://user@host/share/path`,
  `ftps://user@host/path`.
- **Secrets** never go on the command line: an interactive prompt (`x/term`),
  environment variables (`AROZBACKUP_PASSWORD`, `AROZBACKUP_TARGET_PASSWORD`,
  the standard AWS ones), or `--recovery-kit <file>`.
- Argument parsing with the standard `flag` package and subcommands, no CLI
  framework.
- Binaries for every ArozOS target platform ship with each ArozOS release,
  and Backup Center offers to copy the matching ones onto a target disk
  (D9, from B1).

### 7.5 What stays in ArozOS

| Concern | Where | Notes |
|---|---|---|
| Jobs, owners, targets, run history | `mod/backup/manager/store` | own `system/backup/backup.db` (bbolt), never `ao.db`, so a system state backup does not snapshot itself while it is written |
| Triggers and queue | `mod/backup/manager` | interval, daily / weekly, cron expression (small in-house parser), when connected, after another job, manual, emergency (SMART), near-real-time; worker pool (default 2 runs), one heavy run per physical disk, run window, throttles |
| ArozOS drives as source and target | `mod/backup/manager/adapter` | `Source` and `Tree` over `FileSystemAbstraction`, with owner checks |
| New remote targets | library backends | built with sealed credentials and, for non-admins, `netguard.Dialer` as `DialContext` |
| Guard decisions | `mod/backup/manager` + web app | the `Decide` callback parks the run until someone answers |
| SMART, notifications, desktop panel | `mod/backup/manager` | `/system/backup/tasks` feeds the tray panel like the downloader does |
| Peer vault | `mod/backup/manager/peer` | ACN signing is ArozOS code, so the peer transport stays here. A vault is a plain repository folder, so the CLI can restore from it too |
| `snapshots:/` drive | `mod/filesystem/abstractions/snapshotfs` | read-only, through the library's `repo` read API |
| System state source | `mod/backup/manager` | a `Source` that yields config files and a bbolt copy of `ao.db` |
| Logging | `logger.NewSlog("Backup")` | satisfies rule 1 without the library knowing ArozOS |

Endpoints (draft), all through `prout.NewModuleRouter` with module name
"Backup Center", admin-only routers for the admin parts, CSRF on every change:

```
/system/backup/health                              dashboard summary
/system/backup/targets/{list,add,edit,remove,test,browse,space}
/system/backup/jobs/{list,get,add,edit,remove,run,pause,resume,cancel}
/system/backup/runs/{list,log}
/system/backup/snapshots/{list,tree,search,diff,pin,forget,restore,download}
/system/backup/guard/{pending,decide}              mass-change decisions
/system/backup/import                              disaster recovery
/system/backup/tasks                               desktop background task panel
/system/backup/parity/{list,create,sync,scrub,fix,status}   admin
/system/backup/vault/{settings,pair,peers,revoke}            admin
/backup/peer/*                                     signed peer protocol
```

**ArozOS peer target.** The receiving admin enables a vault (a folder plus a
quota per peer) and creates a pairing token, which the sending admin pastes,
like a cluster join token. Requests are signed with the `acn` primitives
against a **separate trust list** (a backup peer is not a cluster member),
mounted at `/backup/peer/*` outside the session check, with every request
verified. Transfers are at most 4 MiB, hash-verified chunks. The vault holds
the repository encrypted with the **sender's** key, so the receiving admin
cannot read it.

### 7.6 Front end: `src/web/Backup Center/`

| Page | Content |
|---|---|
| Overview | job health (ok / warning / error), last success, next run, target space and forecast, unprotected data, pending guard decisions |
| Jobs | list, and a **New backup** wizard: 1. What (file selector, drives); 2. Where (pick or add a target, connection test); 3. How (mode cards: Mirror / Sync / Versioned, schedule); 4. Options (retention, encryption + recovery kit download, excludes, guards, verification, parity / recovery records); 5. Review |
| Targets | local, USB, remote, shared, peer; free space; test |
| Restore | snapshot timeline, tree, search, diff, restore / download |
| Parity (admin) | sets, drive states, unprotected changes, sync / scrub / fix, rebuild wizard |
| Activity | run history, logs, bytes and duration chart |
| Settings | concurrency, bandwidth, run window, notifications, vault (admin), link to the CLI download |

Rules from the repo: Semantic UI icons or local SVGs, no emoji; own
`locale/` folder with the File Manager's six languages; in-page dialogs from
`web/script/ssdialog.js`, never `alert` / `confirm`; no files loaded from
other web apps.

### 7.7 Development workflow

- The engine lives in `src/mod/backup` and is tested with the rest of ArozOS
  (`go test ./mod/backup/...`, also with `GOARCH=386` and `-race`). It was
  first written as a separate module in `apps/arozbackup` and moved here by
  decision D7; there is no separate repository.
- `imports_test.go` keeps the engine free of the rest of ArozOS, so the
  restore command builds on its own:
  `go build ./mod/backup/cmd/arozbackup`.
- When the integration lands, CLAUDE.md gets a "What Backup Center is"
  section, the release tooling builds `arozbackup` for every platform (D9),
  and `scripts/licensegen` lists any new modules.

### 7.8 Dependencies

| Module | Licence | Needed by | New to ArozOS? |
|---|---|---|---|
| `github.com/klauspost/reedsolomon` | MIT | `recovery`, `parity` | **yes** |
| `github.com/klauspost/compress` (zstd) | BSD-3 / Apache-2.0 / MIT | `repo` | no |
| `golang.org/x/crypto` (Argon2id, ssh) | BSD-3 | `repo/crypto`, `backend/sftp` | no |
| `github.com/pkg/sftp` | BSD-2 | `backend/sftp` | no |
| `github.com/aws/aws-sdk-go-v2` (s3) | Apache-2.0 | `backend/s3` | no |
| `golang.org/x/net/webdav` | BSD-3 | `backend/webdav` tests (the backend has its own client) | no |
| `github.com/hirochachacha/go-smb2` | BSD-2 | `backend/smb` | no |
| `github.com/jlaffaye/ftp` | ISC | `backend/ftp` | no |
| `github.com/tobychui/smbsrv` | MIT | `backend/smb` and manager tests only | no |
| `golang.org/x/term`, `golang.org/x/net/webdav` | BSD-3 | restore command only | `x/net` no, `x/term` yes (passphrase prompts, A3) |

Because the core packages import none of the backends, ArozOS compiles only the
backends it chooses to offer for new remote targets, and a third-party program
that only needs local backups pulls in three small modules.

---

## 8. Roadmap

The engine is built first; the integration follows.

### Part A: the engine (`src/mod/backup`)

| Milestone | Delivers |
|---|---|
| **A1. Skeleton and contracts** | README, `FORMAT.md` draft; `backend` interfaces plus the conformance suite; `backend/local`, `backend/faulty`, `source/localdir`; events, errors, slog; the import boundary test; CLI skeleton with `info` and `version` |
| **A2. Mirror and sync** | `scan` with cache, `mirror` engine (plans, deletion and overwrite policies, recycle area, hash list), checkpoints and resume, `guard` verdicts, `job` runner; CLI `mirror verify`, `recycle` |
| **A3. Versioned repository** | chunker, packs, index, crypto and recovery kit, snapshots, retention, prune with delay, check, restore, read API, scan cache, `job` runner; CLI `snapshots`, `ls`, `find`, `cat`, `diff`, `restore`, `check`, `key`, `serve`; compatibility fixtures |
| **A4. Remote backends** | `sftp`, `s3`, `webdav`, `smb`, `ftp`, each passing the conformance suite against an in-process server; CLI target URLs and secret handling |
| **A5. Recovery** | Reed-Solomon recovery records, scrub and self-repair, repair from a second target; CLI `repair` |
| **A6. Parity sets** | content file, sync, scrub, fix, rebuild; CLI `parity` |

A2 as built differs from the row above in these places:

- **Checkpoints are a journal on the target**, not files in `CacheDir`
  (section 5.7), so resuming does not depend on the machine.
- **The scan cache moves to A3.** A mirror run reads the source tree and the
  target's hash list folder by folder, so memory grows with the number of
  changes, not the number of files, and nothing has needed a cache yet. A3
  adds it where repositories need it.
- **No `job` package yet.** `mirror.Target.Run` runs the phases itself; the
  common runner is written with A3, when a second kind of job exists.
- **Additions:** `backend/memory` (an in-memory tree that can ignore case or
  keep coarse times, for engine tests), `lock`, CLI `unlock` and
  `mirror verify -mark`. `Tree.Walk` and `Source.Walk` became `ReadDir`, with
  sorted walks as helpers.
- **Moved into ArozOS (D7).** The engine was written as a separate module in
  `apps/arozbackup` and now lives here; `backup`, `mirror init` and
  `mirror settings` were removed from the command again (D8).

A3 as built differs from the row above and from section 3.3 in these
places:

- **Snapshots are sealed boxes** (`snapshots/<id>.snap`), named by the
  SHA-256 of their bytes like every other object, so a reader can find
  damage without the passphrase. Because a snapshot can never change,
  **pins are objects of their own** (`pins/<snapshot id>`, with a time and
  a reason) instead of a flag in the snapshot.
- **No run records in a repository.** Each snapshot records its own run
  (job, source, host, stats, findings); ArozOS keeps run history in its
  own database.
- **The parent snapshot is the scan cache.** A run compares every file with
  the snapshot before it by size and time and reuses its chunks, so no
  separate cache file exists. A file whose content changed although size
  and time did not is reported as possible disk damage.
- **Read errors keep the previous version.** A file or folder that cannot
  be read is carried over from the parent snapshot with an error, rather
  than dropped from the new one.
- **No `job` package.** What the engines share (events, log records, the
  write rate limit) is `internal/runner`; each engine runs its own phases.
- **Damaged index files.** Readers skip an index file they cannot read;
  prune refuses to run until the index is whole. `check -repair` rebuilt
  the index from the pack headers until A5's `repair` took its place.
- **Dependency:** `golang.org/x/term` (BSD-3) reads a passphrase without
  echoing it.

A4 as built differs from the row above and from section 7.8 in these
places:

- **One shared layer, four thin protocols.** `backend/remote` holds what
  every server needs: location URLs (`ParseURL`, passwords in the URL are
  refused), secrets, TLS with certificate pinning, trust on first use
  (`HostKeyError`, `CertificateError` carry the fingerprint to confirm),
  sessions that dial again after a NAS restart, an exact-length upload
  reader, and `remote.Tree`, which makes a `backend.Tree` out of a small
  per-protocol file interface. SFTP, SMB, FTP and WebDAV are only that
  interface; S3 is a `backend.Store` of its own.
- **Atomic writes without atomic rename.** Uploads go to a temporary name
  and are renamed into place. SMB (go-smb2) and SFTP servers without the
  `posix-rename` extension cannot replace a file that way, so the old one
  is moved aside under a fixed name first and put back after a crash.
- **Not every server keeps times.** SFTP keeps seconds, SMB two seconds,
  FTP seconds only with both `MFMT` and `MLSD`, WebDAV and S3 none.
  `connect.KeepsTimes` tells; locations without times hold versioned
  backups only, since a mirror finds changes by size and time.
- **WebDAV uses its own small client** over `net/http` (PROPFIND, MKCOL,
  MOVE, ranged GET), not `gowebdav`: it needs exact errors, no redirects
  and the caller's dialer. `x/net/webdav` serves the tests only.
- **Every backend takes the caller's dialer** (`remote.Options.Dial`), so
  ArozOS can put `netguard` under it; nothing in the engine dials on its
  own.
- **Conformance against in-process servers.** SFTP (`pkg/sftp` request
  server), SMB (`tobychui/smbsrv`), FTP (`fclairamb/ftpserverlib` over
  `afero`), WebDAV (`x/net/webdav`) and an S3 fake with multipart uploads
  and paged listings, all from `_test.go` files, so the engine pulls in no
  server code.
- **The command takes server locations** with passwords from the terminal
  or `AROZBACKUP_TARGET_PASSWORD`, SSH keys from `AROZBACKUP_SSH_KEY`, and
  asks before trusting a new key or certificate (or reads it from the URL
  or `AROZBACKUP_HOST_KEY` / `AROZBACKUP_CERT_PIN`). It still never makes
  backups (D8).
- **An engine fix found by SMB:** servers that lock open files refuse to
  rename them, so a mirror run now closes the old hash list before it
  commits the new one, and `verify -mark` does the same.

A5 as built differs from the row above and from sections 4.2 and 5.2 in
these places:

- **Records for mirrors too.** Section 4.2 had them as an option; they work
  the same way, with more and smaller blocks (FORMAT.md 7.5). In Backup
  Center they are on (10 %) for new versioned backups and off for new
  mirrors, under the name *Self-repair*.
- **Damage is found block by block**, not pack by pack. Every record holds a
  checksum of each 64 KiB (or 4 KiB) block, so a record repairs many damaged
  packs as long as no stripe has lost more than its parity.
- **Records are filled up, not made once per group.** A run continues the
  last record that has room and writes it again under a new name, so daily
  small runs do not pile up parity for half empty groups. A small backup
  still pays more than the percentage until its first record is full.
- **Small vital objects are stored twice** (`recovery/copies/`) instead of
  being covered by parity: manifest, keys, snapshots and pins of a
  repository, and manifest, settings and hash list of a mirror.
- **Order of sources:** records, then another copy of the backup, then the
  live source, as planned; a parity set joins them in A6. The source is used
  for mirrors only. A versioned backup stores missing data again with its
  next run instead.
- **Repair without the passphrase.** Packs, keys and snapshots are named by
  their hash, so `repair -no-key` works on an encrypted backup; only the
  index needs the key. A damaged key file is put back before unlocking.
- **What is past repair leaves the index**, with every blob that can still
  be read moved to a new pack, so the next run stores the rest again. The
  files this costs are listed by snapshot.
- **Scrubbing is an option of repair** (`Share`, `repair -share`): it reads a
  slice and keeps its place on the backup itself. B4 schedules it.
- **Repair from a second copy is in the engine and the command** (`-from`).
  Backup Center offers it once a job can have a second target (B6).
- **`check -repair` is gone.** `check` only reads; `repair` writes.
- **Dependency:** `klauspost/reedsolomon` (MIT), as planned.

A6 as built differs from the row above and from section 4.1 in these
places:

- **The block hashes are kept with the parity, not in the content file.**
  Each parity segment holds the parity of up to 256 stripes, a checksum of
  each parity block and the hash of every data block of its stripes
  (FORMAT.md 6.3.4). The content file only maps files to positions, with a
  SHA-256 per file, so it stays small enough to write to every drive on
  each sync. Both parity drives carry the hashes, so either one can check
  the data.
- **The code is RAID 6 with fixed coefficients:** XOR on the first parity
  drive, the sum of 2^c times drive c over GF(2^8) on the second (through
  `klauspost/reedsolomon` with a custom matrix). A coefficient depends only
  on the drive's index, so a drive could join a set without the others'
  parity changing; joining is not built yet.
- **One data drive is allowed** (a set of one data and one parity drive is
  a mirror with hashes). The parity drives' size cannot be checked by the
  engine, which sees only folders: the B5 page compares free space with
  the largest data drive (see B5 as built).
- **A sync refuses to compute parity over damage.** Before it computes a
  stripe again it checks the unchanged files' blocks against their hashes,
  and stops with `ErrDamaged` naming the file. A file that changes while a
  sync reads it is recorded without a hash, its stripes dirty, and
  protected by the next sync. An interrupted sync leaves a journal whose
  stripes count as dirty until a sync finishes.
- **Fix never overwrites a changed file** (other size or time than at the
  sync): it lists it. A repaired file is streamed to the drive with its
  last block held back until the whole file's SHA-256 matches, so a wrong
  result is never stored.
- **Rebuild checks what it protects.** A parity drive is rebuilt from all
  data drives with every file checked against its SHA-256 on the way; a
  file that no longer matches is taken out of protection (its stripes
  dirty) instead of having its damage protected. A data drive rebuild picks
  up where an interrupted one stopped.
- **Scrub state lives on the parity drives** (`scrub.json`): where the next
  scrub starts and the blocks found damaged, which `Fix` then repairs. A
  scrub needs every drive of the set; fix and rebuild work with drives
  missing.
- **The command has no `sync`** (D8: ArozOS makes and updates backups):
  `arozbackup parity status|scrub|fix|rebuild`, with the drives given in
  any order.
- **A parity set is not a repair source for other backups yet.** A5 meant
  it to join recovery records and second copies; a mirror kept on a data
  drive of a set is repaired through the set's own `fix` instead.

Format `v1` is frozen and the library tagged `v1.0.0` after A3 has been used
on real data for a while; until then the format may still change without
migration.

### Part B: the ArozOS integration

| Phase | Needs | Delivers |
|---|---|---|
| **B1. Foundation + local mirror / sync** | A2 | `mod/backup/manager`, store, adapters with owner checks, triggers and queue, run history, notifications, desktop task rows; web app (Overview, Jobs wizard, Targets, Activity); removal of the old backup pages and commented code; `Hierarchy: "backup"` option; `arozbackup` binaries in every release and "put the restore tool on this disk" (D9); CLAUDE.md section; licensegen |
| **B2. Remote targets** | A4 | new remote targets through the library backends with sealed credentials, `netguard` for non-admins, shared targets with quotas, throttling, "when connected" trigger for USB disks |
| **B3. Versioned backups** | A3 | versioned jobs, Restore page, import (disaster recovery), `snapshots:/` drive, File Manager "Backups" tab, recovery kit download |
| **B4. Smart recovery** | A5 | scheduled scrubs, guard decision UI, SMART triggers, restore drills, space forecast, system state source |
| **B5. Parity sets** | A6 | Parity page, rebuild wizard, unprotected change counter |
| **B6. Extras** | - | peer vault, near-real-time mirror, copy jobs and second target, AGI `backup` library (new `AgiVersion`, `api.json`, README) |

Existing ArozOS drives, network drives included, work as targets from B1
onwards, because the adapter wraps any `FileSystemAbstraction`. B2 only adds
remotes that are not mounted as drives. If you want something visible in
ArozOS sooner, B1 needs only A2.

B1 as built differs from the row above and from sections 7.5 and 7.6 in
these places:

- **The store is part of the manager package** (`manager/store.go`), not a
  `manager/store` package of its own. It is still `system/backup/backup.db`.
- **Mirror targets must keep modification times.** A mirror tells what
  changed by size and time, so FTP, WebDAV and S3 drives are shown greyed
  out in the wizard with the reason; B2's own backends take those over.
- **What `Hierarchy: "backup"` means.** A backup disk keeps one folder per
  user (`users/<name>/`) like a user drive, and is left out of
  `GetAllFileSystemHandler`, so File Manager, the file servers and AGI never
  see it. Backup Center alone reaches it, through `GetBackupDrives` and
  `GetBackupDriveFromVirtualPath`, so nothing else can change or encrypt the
  copies on it.
- **Endpoints as built:** `/system/backup/{overview,drives,tasks}`,
  `jobs/{list,get,add,edit,remove,pause,resume,run,verify,cancel}`,
  `runs/{list,get}`, `guard/{pending,decide}`, `targets/{list,tool}` and the
  admin-only `settings` (workers and a total speed limit). `overview` takes
  the place of `health`; adding targets waits for B2.
- **A first guard decision UI.** A run the guard stops waits on a card
  (Stop, Skip these files, Apply) on the Overview and the job page, with up
  to five sample paths; without an answer within a day the job's unattended
  choice applies. B4 still brings the full review.
- **Scheduling details.** The first schedule check runs one tick (30 s)
  after start, not during boot. A slot missed while the server was off runs
  once at that check, not once per missed slot. Run keys are the start time
  to the nanosecond plus a sequence number, so history sorts in the order
  runs were queued. Editing a job keeps it paused or running; only pause and
  resume change that.
- **Pages.** Overview, Backups, Locations (the Targets page), Activity and an
  admin Settings page. The wizard has five steps (What, Where, How, When,
  Review), with the safety checks and notifications on Review; editing opens
  it at Review.
- **Shipping the restore tool.** `make backuptools` in `src/` builds
  `arozbackup` for every platform into `dist/` as release assets, and
  `web.tar.gz` carries the same files in `system/backup/tools/`. "Put the
  restore tool on this disk" copies them into `.arozbackup/tools/` of a
  job's backup.

B3 as built differs from the row above and from sections 5.8 and 5.9 in
these places:

- **A versioned run never waits for an answer.** When a safety check trips,
  the snapshot is still taken but marked suspect, and the last good one is
  pinned with the reason ("kept because the next run found: ..."). Nothing
  is lost by going on, since older snapshots stay restorable, so the guard
  decision card is only for mirror and sync jobs. The Restore page explains
  the flag from the run's recorded findings, in the user's language.
- **Restores and repairs are tasks of the job.** They queue in the job's
  slot like runs, so a restore never overlaps a backup of the same job,
  and they show in run history and the desktop task panel.
- **Import adopts a backup as a paused job.** Import inspects a backup on a
  disk (asking for the passphrase or kit if it is encrypted) and adds it as
  a versioned job that is paused until the user picks its source. It takes
  the job id recorded in the newest snapshot, so retention treats the old
  snapshots as its own.
- **`snapshots:/`** (D6) is mounted only while the user has a versioned
  backup, with one folder per backup and one per snapshot, named by the
  time it was taken. The File Manager treats it as a read-only drive view
  (`js/explorer/snapshots.js`): write operations are greyed out.
- **The Backups tab** lists versions from versioned backups only. Mirror
  and sync backups hold one copy that can be opened directly, and their
  recycle areas stay on the job's page.
- **The recovery kit** is shown once, when an encrypted backup is made or
  its keys change, as text to download or copy; Done stays disabled until
  the user confirms they saved it.

B2 as built differs from the row above and from section 5.5 in these
places:

- **Servers are saved once and used by many jobs.** A server (a "remote")
  has a name, a location without password, a speed limit and, for admins,
  sharing with a quota per user. A job on one has the target
  `remote:/<server id>/<folder>`; `remote` became a reserved drive id.
  Endpoints: `/system/backup/remotes/{list,test,add,edit,remove}`
  (`src/backup.remotes.go`).
- **Credentials** are sealed with the passphrase key (`remote/<id>`, bound
  as additional data) and never sent back; editing with an empty password
  keeps the saved one. Saving a server tests it first and records whether
  it keeps file times.
- **Trust on first use.** The test dialog shows an unknown SSH host key or
  untrusted certificate with its fingerprint and a Trust button, which
  stores it in the server's location. A key that changes later fails every
  run with the reason until someone confirms the new one.
- **`netguard` for non-admins; shared servers dial as their owner.** Only
  admins may share a server, and runs on a shared server connect with the
  admin's dialer, so users can back up to the admin's NAS without being
  able to reach the local network themselves. Non-owners never see the
  address; their jobs go below `users/<name>/` while the owner's stay at
  the root, so sharing or unsharing never moves a backup.
- **Quotas are counted, not asked of the server.** Usage per user and
  server lives in the `remoteusage` table, is recounted from the server
  when a run starts and updated as it writes; a write past the quota fails
  the run with a message saying the space is used up.
- **Throttling** is the lowest of the job's, the server's and the global
  limit. Restores are not limited.
- **"When connected" is a schedule type** (`connected`) for drive targets,
  not servers. Each scheduler tick (30 s) checks whether the target holds
  this backup's manifest (by backup id, not by drive name); when it appears
  the job runs, and optionally again every few hours while it stays.
  Detection is this poll on every platform: no OS removable-disk events
  are needed, and the "waiting for target" state is left to B4's health
  work.
- **The wizard** lists servers next to drives on the Where step, adds a
  server in place, forces versioned backups on locations that keep no
  times (also drives such as FTP or WebDAV mounts, which B1 refused), and
  offers "When connected" only for drives. Buckets get no restore tool
  copy, since a bucket has no folder to put it in.

B4 as built differs from the row above and from sections 5.5, 5.6 and 5.8
in these places:

- **Checks are per job settings, not fixed schedules.** `checks.scrubDays`
  (a health check reads the whole backup over that many days, a slice a
  day, and repairs from the recovery records) and `checks.drillDays`
  (restore tests), each 7 to 365 days or never, default 30 and 30. The
  wizard sets the health check of a job on a backup server to never, since
  servers may charge for reads; restore tests stay on. Checks run only
  after a good backup, when no backup is due, inside the run window, and
  for "when connected" jobs only while the drive is there. A versioned
  health check holds the repository lock instead of taking it, so backups
  are not blocked for its length.
- **Restore tests restore into the manager's cache folder, not `tmp:/`**,
  so they never count against a user's quota or show up in their files.
  Mirrors and syncs read the copies instead (that is all their restore
  does). Up to 12 files and 256 MiB, compared with the stored hash and with
  the original when that has the same size and date; a file whose original
  differs at the same size and date is reported as such, since the backup
  or the source is then wrong. The Check dialog offers a restore test next
  to the reads, and one run by hand resets the schedule.
- **Damage is part of the job's state** (`damage`) until a full repair
  settles it, whatever found it (verify, health check, repair or restore
  test).
- **"Waiting for the drive"** comes from the host: `Resolve` wraps
  `ErrUnavailable` for an unmounted drive, and a due run is parked instead
  of failing. Detection stays the 30 s poll of B2.
- **SMART** is read by `mod/disk/smart/health*.go` with `smartctl -j` (Linux
  maps a folder to its disks through `/proc/self/mounts` and
  `/sys/class/block`, Windows by drive letter, other systems report
  nothing), cached an hour, and only when ArozOS may manage hardware. The
  manager asks every 6 hours. A warning on a source disk starts a backup of
  every job reading from it at once (trigger `disk`), as planned; one on a
  backup disk notifies the owner but does not yet suggest a second target,
  which needs B6. Each warning is acted on once.
- **The space forecast uses free space readings**, every 6 hours, not the
  growth of runs, so other data on the drive counts too: a straight line
  through the last 30 days (3 at least) gives the day it fills. Under 3 %
  free, or full within 14 days, is a warning.
- **Unprotected data** lists local writable drives that no job of the user
  reads or writes, with a button that opens the wizard on that drive. User
  folders are not listed; alert levels per job and other notification
  channels are not built.
- **System state is the whole `system/` folder**, not a list of files:
  everything but caches, logs, the bundled restore tools and the SMART
  tools, with every database in use (`database.Opened`) exported through a
  read transaction first, not just `ao.db`. Because it holds password
  hashes, sealed secrets and their keys, it is accepted only as an
  encrypted versioned backup, on any target, and only an administrator can
  make or run it. It restores to another folder only; the Setup wizard's
  "restore from backup" path is not built, so putting it back means
  stopping ArozOS and copying the folder over.
- **The guard decision UI** is the card on the overview plus a full review
  dialog: the counts, every finding with its sample files and a button to
  open their folder, the deadline, and the three answers.
- **Overview disk panel:** each backup drive with its space bar, forecast
  and SMART state, and warnings about the disks under backed up folders.

B5 as built differs from the row above and from section 4.1 in these
places:

- **Sets belong to the server.** Only administrators see the Parity page;
  every administrator sees every set and gets its notices. Their runs show
  in Activity and the Overview for administrators only.
- **Drives are whole drives**, picked from the server's local drives by id.
  Network, `tmp:/`, share and snapshot drives cannot join, nor can a drive
  inside another, a drive of another set or a drive with a backup in its
  top folder. A set remembers each data drive's layout, so a replacement
  with another layout gets a warning (its files would show in other
  folders).
- **The size check of A6 is done here, per volume.** Creating a set warns,
  and needs a tick, when drives share a physical disk (Linux through
  `/sys/class/block`, Windows through the volume's disk extents,
  `wininfo.VolumeDisks`), when a parity drive has less free space than a
  data drive uses, or is smaller than the largest. Drives that are folders
  of one volume are not compared, since they report the same space.
- **The unprotected change counter is counted, not tracked.** A background
  count walks the data drives when the page or the Overview opens, at most
  every 10 minutes unless asked, and gives new, changed and deleted files
  and their size per drive. The changes dialog lists up to 500 of each; the
  deleted ones can be ticked and brought back (`Fix` with those files).
  A check (scrub with repair) and a plain repair leave deleted files
  deleted, so nothing comes back that was deleted on purpose.
- **Syncs have the safety checks of mirrors** (more than 20 % of the
  protected files deleted, or 30 % changed, by default): a stopped sync
  leaves the set protected as it was, and the page offers "See the
  changes" and "Sync anyway". A file whose blocks stopped matching while
  its size and time stayed the same is repaired from parity during the
  sync; what cannot be repaired stops the set until it is repaired or
  accepted as it is.
- **Schedules are the job schedules** (the wizard's form is shared), daily
  at 04:00 by default, and the check reads the whole set over `scrubDays`
  (30 by default), a slice a day, counted from the set's creation.
- **The rebuild wizard** offers the set's drives (the missing or failing
  one first), then a place: the same drive id when it is empty or missing,
  or any drive outside a set with room for it. The same id is how a new
  disk takes the old one's place, so files show where they were.
- **Removing a set** forgets it, leaving the parity on its drives so it can
  be imported again (the page offers sets it finds on drives), or deletes
  the parity as a task.
- **Locks are taken together.** A set's drives are locked with one settle
  wait (`lock.AcquireAll`) instead of two seconds per drive, which made a
  set of four drives wait eight seconds before each task.
- **Not built:** adding a drive to an existing set, and using a set as the
  repair source of other backups (A6).

B6 as built differs from the row above and from sections 3.1, 4.3, 5.5 and
7.5 in these places:

- **Copies instead of copy jobs or a second target.** A job keeps up to
  three copies of its own backup, each with its own place, schedule
  (`after` each good backup, or any job schedule), speed limit and pause.
  A run never writes two targets at once: the copy is brought up to date
  from the finished backup, as a task of the job, so it never reads a
  backup being written. A versioned backup is copied object for object
  (`repo.Copy`, the same repository id and keys); a mirror or sync backup
  is mirrored from its backed up files (`mirror.Target.Source`), so copies
  exist for every kind, not only repositories. A copy is the same backup,
  so the restore command, the passphrase and the recovery kit work on it
  alone.
- **Copies have their own safety check.** A versioned copy that would lose
  more than a fifth of its snapshots in one run, and more than three, keeps
  them all, so a backup emptied by mistake or malware leaves its copies as
  they were; a mirror copy has the mirror checks of its job.
- **Repair uses the copies.** What the recovery records cannot rebuild is
  fetched from a copy (the engine's `From`), the result names the copy, and
  a copy's Check reads all of it and writes again what differs. A SMART
  warning on a backup disk now suggests adding a copy when the job has
  none (5.5).
- **Near-real-time mirrors watch the folder, not ArozOS's write paths**
  (3.1). The system's change notifications (`github.com/syncthing/notify`,
  MIT) see changes made by any program, SMB and SFTP included, which a
  feed from ArozOS's handlers would miss. Changes settle for a minute (at
  most 10 while they keep coming) and the run looks at the changed paths
  only; more than 2000 paths, or lost notifications, make it compare
  everything, as the daily full comparison does. The folder must be on a
  local disk of Linux, Windows or macOS built with cgo; elsewhere the
  schedule is not offered. A day of quiet partial runs folds into one line
  of the history.
- **The peer vault is an object store, not a folder** (7.5). The vault
  keeps each paired server's backups in a folder of its own, with a quota,
  as plain repositories the command can restore from once the folder is
  copied off; but the protocol carries the methods of `backend.Store`
  (stat, list, get, put, delete) in pieces of at most 4 MiB, each checked
  by SHA-256, so the sending side is just another backup server (kind
  `vault`). The invite is one line (`arozvault1:`), valid 1 hour to 7 days
  and once. Only encrypted versioned backups and copies may go to a vault.
  Endpoints are `/system/backup/vault`, `vault/{invite,cancelInvites,peer,revoke}`
  and `remotes/pair` rather than the planned four, and unpairing may delete
  the server's data.
- **The AGI library reads and starts, it does not make.** `backup.jobs`,
  `job`, `runs`, `snapshots` and `status` read; `run`, `verify`, `pause`
  and `resume` act. Creating jobs, restoring and answering safety checks
  stay in the app, which also holds the passphrases. AGI 4.4.

---

## 9. Testing

**Library**

- Table-driven tests per package with `t.TempDir()`.
- **Chunker:** fixed test vectors, so chunk boundaries never change silently
  between versions (that would break deduplication).
- **Repository files are untrusted input** when read back from a target:
  bounds checks on every length and offset, `p+n` overflow, `int(uint32)`
  conversions, fuzz tests on the pack, index and snapshot parsers, mutation
  tests (flip, truncate, swap bytes) that must be detected and repaired from
  recovery records, and tests under `GOARCH=386`.
- **Compatibility fixtures:** a small repository of every released format
  version is committed under `testdata/`, and every release must still list,
  check and restore all of them.
- **Reed-Solomon and parity:** drop any *m* shards, or delete a whole temporary
  "drive", and rebuild byte for byte.
- **Fault injection** through `backend/faulty`: a run must resume, and the
  target must stay consistent.
- **Remote backends in-process:** pkg/sftp server, `x/net/webdav`, a fake S3,
  an FTP test server, smbsrv for SMB. CI needs no network.
- **Guards:** synthetic ransomware (encrypt 30 % of a tree) must pause a mirror
  and pin a snapshot.
- **CLI:** golden tests that create a backup with the library and restore it
  through the CLI binary.

**ArozOS**

- The library's backend conformance suite run against the ArozOS adapter.
- Permission tests: a job whose owner lost `CanRead` on the source or
  `CanWrite` on the target stops; a non-admin remote cannot reach a LAN address.
- End to end on a scratch server: create a job in the web app, run it, delete
  the source, restore, compare; then restore the same target with the CLI.
- Cross-compile: `GOOS=windows`, `darwin`, `linux/arm`, `linux/mipsle`.

---

## 10. Risks

- **Scale:** millions of small files. The scan keeps its state in the cache
  folder, not in memory, and plans are streamed.
- **Remote listing cost** (S3, WebDAV): repository objects are found through
  index files, never by listing the whole remote tree, apart from a monthly
  check.
- **Clock skew and mtime precision** on FAT, SMB and FTP targets: compare mtimes
  with a per-target tolerance (2 s on FAT), and rely on the recorded hash
  rather than the target's mtime.
- **Open files** being written during a scan: detect size or mtime changing
  during the read, retry once, then record the file as "changed during backup".
- **Parity complexity:** the block map is the critical file. It is written to
  every drive, and verified on load.
- **The engine growing into ArozOS:** with no repository boundary, only
  `imports_test.go` keeps the engine free of the rest of ArozOS. Keep that
  test, and keep the restore command building on its own, or the command
  stops being a small binary that runs without a server.

---

## 11. Decisions for the owner

All answered by the owner on 2026-12-14.

| # | Question | Decision |
|---|---|---|
| D1 | Repository format | Our own documented format, in an engine with a restore command. Kopia is not used |
| D2 | Who sees Backup Center | **Every user**, scoped as in section 6 (System Tools); admins also manage drives, parity and server-wide jobs |
| D3 | SnapRAID-style parity sets (A6 / B5) | **Build them.** The only redundancy option for Windows, macOS and mixed-size disks |
| D4 | Two-way sync | **No, leave it to Syncthing.** Two-way sync copies damage both ways |
| D5 | Remember encryption passphrases on the server | **Yes, sealed**, plus a mandatory recovery kit download |
| D6 | Restore drive name | **`snapshots:/`** (reserved storage id `snapshots`) |
| D7 | Library name, repository and licence | **No separate repository.** Everything stays in `src/mod/backup`, part of the ArozOS module and licence; the engine is kept apart by `imports_test.go` instead |
| D8 | CLI scope | **Restore, verify and repair only.** ArozOS is the only program that makes or prunes backups |
| D9 | Copy the CLI onto USB targets | **Yes, from B1.** ArozOS releases ship `arozbackup` for every platform, and Backup Center offers to copy the matching binaries onto a target disk |
