# arozbackup on-disk format

Status: **draft of format version 1, not frozen.** Until the library is tagged
`v1.0.0`, anything here may still change without a migration. Sections marked
*to be specified* are filled in by the milestone named next to them.

This document is meant to be enough to read a backup without this library:
everything a backup holds is described here, in plain files.

## 1. Principles

- **Self-describing.** Every backup location has a `.arozbackup/` folder whose
  `manifest.json` says what the location holds and which format version wrote
  it. Nothing about a backup is kept only on the machine that made it.
- **Readable without ArozOS.** The format is open, and the `arozbackup`
  command, which ships with every ArozOS release, reads it on any machine.
- **Never half-written.** Objects are written under a temporary name and
  become visible only when complete (section 3.4).
- **Old backups stay readable.** Every later version of the library reads
  every earlier format version (section 5).

## 2. Conventions

| Item | Rule |
|---|---|
| Names | Relative, `/`-separated paths. No empty, `.` or `..` elements, no NUL, no `\`, valid UTF-8 (2.2 says how other names are written). Compared byte for byte (backends on case-insensitive systems are flagged as such, see `backend.Capabilities`). |
| Text | UTF-8. JSON files have no byte order mark. |
| Times | RFC 3339 in UTC, with fractional seconds where known, such as `2026-12-14T10:00:00.123456789Z`. Modification times before 1678 or after 2261 are written as the nearest time in that range. |
| Hashes | SHA-256, written as 64 lowercase hex characters, unless a section says otherwise. |
| Sizes | Bytes, as JSON numbers. |
| Identifiers | Random, written as lowercase hex. |
| Run ids | The UTC start time to the second, `-`, and 6 random lowercase hex digits: `20261214T153000Z-3fa9c1`. They sort in the order runs started and are valid file names everywhere. |

### 2.1 Path order

Lists sorted by path (a mirror's hash list, 6.1) use *path order*: the order
of a depth-first walk that visits the entries of each folder sorted by name.
Two paths are compared element by element (split at `/`), each pair of
elements byte by byte; a path comes right before everything inside it. So
`a`, `a/b`, `a.txt` is in path order, although plain string order would put
`a.txt` before `a/b` because `.` sorts before `/`.

*Folded* path order compares the case-folded form of each element instead:
every character mapped to upper case and then to lower case (Unicode simple
case mapping), except U+0130 and U+0131, the dotted capital and the dotless
small i of Turkish, which stay as they are. It is used for targets that ignore
case, where `Photo.JPG` and `photo.jpg` are the same file.

### 2.2 Names that are not text

On Linux a file name may hold a `\` or bytes that are not UTF-8. Such a byte
is written as the private use character U+F000 plus its value, as WSL does on
Windows disks: `\` is U+F05C, the byte E9 is U+F0E9. The characters U+F05C and
U+F080 to U+F0FF of a name on disk are themselves written this way, byte by
byte, so every name has exactly one written form. On Unix, a program that
restores turns the characters back into bytes, and refuses a name whose
written form would then be another one. On Windows only half surrogate pairs
are treated like this (the three bytes ED A0..BF 80..BF); all other names are
kept, and the characters stay in the name.

## 3. The `.arozbackup` folder

Every backup location, whatever its kind, has this folder at its root:

```
.arozbackup/
  manifest.json      what this location is (section 4); always present
  README.txt         plain-text help for a person who finds the folder (3.2)
  locks/             run locks (3.3)
  runs/              a record of each run (3.5)
  tools/             copies of the arozbackup command, optional (3.6)
  recovery/          data to repair the backup with, optional (section 7)
  ...                kind-specific content (section 6)
```

### 3.1 Where the folder is

The *location* is the folder that contains `.arozbackup/`. For a mirror, the
mirrored files sit next to it; for a repository, everything is inside it.

### 3.2 README.txt

Written when the location is created, for someone who finds the disk years
later. In plain English, at most 80 characters a line, it says:

- what the folder is, and that the location must not be edited by hand;
- that the format is open and documented in this file
  (`src/mod/backup/FORMAT.md` in the ArozOS source);
- where to download the `arozbackup` command (with every ArozOS release,
  <https://github.com/tobychui/arozos/releases>);
- the commands that show, check and restore the backup.

Readers ignore it. Its wording is not part of the format and may change in
any version; the current text is `ReadmeText` in `readme.go`.

### 3.3 Locks

One run at a time writes to a location. A run that writes holds a lock: an
object `locks/<16 hex>.json`, its name random:

```json
{
  "id": "9c41d0e2a7b35f18",
  "op": "mirror",
  "host": "nas",
  "pid": 4242,
  "started": "2026-12-14T15:30:00.5Z",
  "expires": "2026-12-14T15:40:00.5Z"
}
```

| Field | Meaning |
|---|---|
| `id` | The 16 hex digits of the object name. |
| `op` | What the holder does: `mirror`, `settings`, `verify` and so on. For people only. |
| `host`, `pid` | The machine and process that hold it. For people only. |
| `started` | When the lock was taken. |
| `expires` | After this time the lock is ignored. |

Objects are not atomic on every store (a network folder or an object store
may let two writers create objects at the same moment), so a lock is taken
in three steps:

1. List `locks/`. If an unexpired lock is there, stop: the location is in
   use.
2. Write a lock object with `expires` 10 minutes ahead.
3. Wait 2 seconds (the *settle* time), then list `locks/` again. Of the
   unexpired locks, the one with the earliest `started` wins, and between
   equal times the smallest `id`. If it is not ours, delete ours and stop.

Two runs that start within the settle time of each other both see both
locks and agree on the winner. A run that needs several locations at once
(the drives of a parity set) does each step on all of them before the next,
so it waits the settle time once, and writes the same `id` and `started` to
each, so two such runs pick the same winner everywhere; it holds all of them
or none. The holder rewrites its lock with a new
`expires` every 3 minutes 20 seconds (a third of the lifetime), so a crashed
run blocks the location for at most 10 minutes. A holder that finds its
lock object gone was unlocked on purpose: it stops writing at once and does
not write the object back. A holder that cannot rewrite its lock before it
expires stops as well, since another run may have started.

Readers ignore lock objects that are larger than 64 KiB, are not valid JSON,
or lack `started` or `expires`; writers treat them as absent. A run that only
reads takes no lock. The holder deletes its lock when it ends.
`arozbackup unlock` deletes expired locks, and with `-all` every lock.

### 3.4 Temporary objects

An object being written is stored as `.arozbackup-tmp-<16 hex>` in the same
folder as its final name and renamed (or, on object stores, uploaded in one
request) when complete. The final name is not part of it, since it may be as
long as the disk allows. Readers ignore every name containing
`.arozbackup-tmp-`. Writers may delete such leftovers when they are more than
a day old.

### 3.5 Run records

Every run that held the lock leaves `runs/<run id>.json`: what it did, when,
from where and with what result. A location keeps the newest 100; a writer
deletes older ones. A record larger than 4 MiB is damaged. Records are for
people and hosts; nothing needs them to read a backup. The fields of a
mirror run are listed in 6.1.

### 3.6 tools/

Optional. ArozOS puts copies of the `arozbackup` command here when asked
to, one file per system, named `arozbackup_<os>_<arch>` (`.exe` on
Windows), so someone who finds the disk without ArozOS has the tool at
hand. Runs never read or change this folder, and readers ignore it.

## 4. manifest.json

```json
{
  "format": "arozbackup",
  "version": 1,
  "minReader": 1,
  "kind": "repository",
  "id": "3f2a9c0d8e7b6a5f4e3d2c1b0a998877",
  "created": "2026-12-14T10:00:00.123456789Z",
  "createdBy": "arozbackup 0.1.0",
  "label": "Nightly photos",
  "settings": {}
}
```

| Field | Type | Meaning |
|---|---|---|
| `format` | string | Always `arozbackup`. Anything else is not this format. |
| `version` | integer | The format version that created the location (1 or more). |
| `minReader` | integer | The oldest format version that can read the location correctly; 1 or more and not above `version`. |
| `kind` | string | `mirror`, `repository` or `parity` (section 6). |
| `id` | string | 32 lowercase hex characters, random, never changes. Hosts use it to recognise a disk wherever it is mounted. |
| `created` | time | When the location was created. |
| `createdBy` | string | The program that created it; printable text, at most 200 bytes. |
| `label` | string | Optional human name; printable text, at most 200 bytes. |
| `settings` | object | Optional, kind-specific (section 6). |

Rules for readers:

1. A manifest larger than 1 MiB is damaged.
2. Read `format`, `version` and `minReader` first. If `minReader` is greater
   than the newest version the reader knows, stop and report that a newer
   reader is needed. Do not try to read the rest.
3. Otherwise check every field as in the table. A violation means the
   manifest is damaged.
4. Ignore fields you do not know, in the manifest and in `settings`.

The manifest is written once when the location is created. Only a format
upgrade rewrites it, atomically as in 3.4.

## 5. Compatibility rules

- Adding an optional field that old readers can safely ignore does not change
  `version`.
- A change that an old reader would misread raises `version`, and also raises
  `minReader` to the new version.
- A new `kind` always comes with a `minReader` that excludes every reader that
  does not know it. That is why a reader treats an unknown kind as damage when
  `minReader` says it should know every kind.
- Every library release reads every earlier format version. A small backup of
  each released version is kept in the library's `testdata/`, and the tests
  check that each release still reads all of them.

## 6. Kinds

### 6.1 `mirror` (A2)

The backed up files are plain files next to `.arozbackup/`, under their
source paths, with the source modification times. Any program can read them;
nothing else is needed to restore. Where both disks keep Unix permission bits,
the files and folders also have those of the source, with the exceptions of
6.2.7. A run compares them with the target itself, so the hash list does not
hold them. The folder holds:

```
.arozbackup/
  manifest.json                 kind "mirror"; its settings field is unused
  mirror/settings.json          the job's settings (6.1.1)
  mirror/hashlist.jsonl.gz      one entry per file a run put there (6.1.2)
  mirror/journal/<run>-<n>.jsonl.gz   entries of a run not finished yet (6.1.3)
  mirror/scratch/               short-lived objects of a running run (6.1.4)
  recycle/<run id>/<path>       files a run replaced or removed (6.1.5)
  recovery/                     recovery records, when the settings ask for them (7.5)
  runs/<run id>.json            run records (3.5, 6.1.6)
```

Files that no run put there are *foreign*. A `mirror` run moves them to the
recycle area; a `sync` run leaves them alone.

#### 6.1.1 settings.json

```json
{
  "mode": "sync",
  "deletion": "keepDays",
  "keepDays": 30,
  "overwrite": "keepBoth",
  "recycleDays": 30,
  "rehashDays": 90,
  "readBack": true,
  "recovery": 10,
  "exclude": ["*.tmp", "node_modules/"]
}
```

| Field | Values | Meaning |
|---|---|---|
| `mode` | `mirror`, `sync` | `mirror` makes the target an exact copy. `sync` copies new and changed files and follows the two policies below. |
| `deletion` | `follow`, `keep`, `keepDays` | What happens to a file deleted on the source: removed, kept forever, or removed `keepDays` days after a run first saw it gone. A mirror always uses `follow`. |
| `keepDays` | 1 to 36500 | Only with `keepDays`. |
| `overwrite` | `replace`, `keepBoth` | What happens to the old copy of a changed file: replaced (into the recycle area), or kept next to the new one (6.1.7). A mirror always uses `replace`. |
| `recycleDays` | 0 to 36500 | How long the recycle area keeps a run's files. 0 deletes replaced and removed files at once. |
| `rehashDays` | 0 to 36500 | Read unchanged files again after this many days and compare their hash, to catch files whose content changed without a new size or time. 0 is off. |
| `readBack` | boolean | Read every copied file back from the target and compare its hash. |
| `recovery` | 0, or 5 to 50 | Keep recovery records (section 7) worth about this many percent of the data. Absent or 0 keeps none. |
| `exclude` | up to 1000 patterns, 1024 bytes each | Files and folders to leave out, as in `.gitignore`: `*` and `?` within one element, `**` across elements (at most 4), a trailing `/` matches folders only, a leading `/` or an inner `/` anchors the pattern at the root, and a pattern with no `/` matches the name at any depth. There is no `!` negation. Excluded files count as absent from the source. |

A file larger than 1 MiB or with an unknown `mode`, `deletion` or
`overwrite` value is damaged. Unknown fields are ignored. The settings
change only under the lock (3.3), and are rewritten whole (3.4).

#### 6.1.2 The hash list

`mirror/hashlist.jsonl.gz` is a gzip stream of JSON lines, each at most
64 KiB. The first line is the header, then one line per file in path order
(2.1), exact or folded as the header says, then a trailer:

```
{"format":"arozbackup-hashlist","version":1,"order":"exact","precision":1000,"run":"20261214T153000Z-3fa9c1","created":"2026-12-14T15:31:02Z"}
{"p":"docs/a.txt","s":5120,"m":1765726200123456789,"h":"9f86d0...0a08","e":412,"c":1765726262}
{"p":"docs/old.txt","s":10,"m":1765000000000000000,"h":"2c26b4...e7ae","g":1765726262}
{"end":true,"n":2}
```

Header fields: `format` (always `arozbackup-hashlist`), `version` (1; a
reader stops on a newer one), `order` (`exact` or `folded`: how the target
compares names, found by the first run), `precision` (how finely the target
keeps modification times, in nanoseconds; 0 means exactly), `run` (the run
that wrote the list) and `created`.

| Entry field | Meaning |
|---|---|
| `p` | Path, as in section 2. Never inside `.arozbackup/`. |
| `s` | Size in bytes. |
| `m` | Modification time of the copy, nanoseconds since 1970 UTC. |
| `h` | SHA-256 of the content, when known. |
| `e` | Shannon entropy of the first 64 KiB in bits per byte, times 100, rounded (0 to 800). Absent when unknown or when the file is under 4 KiB. |
| `c` | When the content was last read and hashed, seconds since 1970 UTC. |
| `g` | When a run first saw the file gone from the source, seconds since 1970 UTC. Absent while it is on the source. |
| `k` | `true` for an old copy kept by `keepBoth` (6.1.7). Never removed by a run. |
| `d` | `true` when a check found the copy damaged; the next run copies the file again. |

The trailer's `n` is the number of entries. A list without a trailer, with
entries out of order, with a path twice or with data after the trailer is
damaged. A run treats a damaged list as absent and reads every file again.

A file matches its entry when the size is equal and the times differ by no
more than `precision`, or by exactly one hour when `precision` is a second
or more (FAT keeps local time, which moves with daylight saving time).

#### 6.1.3 Journal

While a run copies, it writes the entries of finished files to
`mirror/journal/<run id>-<n>.jsonl.gz`, `n` counting up from `000001` in six
digits, every 1000 files or 30 seconds, and when it fails. Each part is a
gzip stream of JSON lines: a header with `format` `arozbackup-journal`,
`version` 1, `run` and `created`, entries as in 6.1.2 in any order, and the
trailer. A later entry for the same path wins. The next run reads all parts,
so files copied before an interruption are not copied again; the run that
writes a new hash list deletes them.

#### 6.1.4 Scratch

`mirror/scratch/` holds objects a run needs for a moment: `probe-<hex>`, which
the first run writes and reads under another case and with other times to
learn the `order` and `precision` of the target, `case-<run id>`, the step
between two names that differ only in case, `move-<run id>-<n>`, a moved file
whose new place is still taken by a folder or file that has to go first, and
`write-test`, written to learn whether the target takes any file at all.
Writers delete them, and a run that finishes deletes what interrupted ones
left; readers ignore the folder.

#### 6.1.5 Recycle area

A run never deletes or overwrites a copy directly. It renames it to
`recycle/<run id>/<its path>` first, so a mistake can be undone by copying
it back. A run deletes `recycle/<run id>/` folders whose run started more
than `recycleDays` days ago. With `recycleDays` 0, a run deletes the files
instead.

#### 6.1.6 Mirror run records

```json
{
  "run": "20261214T153000Z-3fa9c1",
  "status": "ok",
  "started": "2026-12-14T15:30:00Z",
  "finished": "2026-12-14T15:31:02Z",
  "host": "nas",
  "source": "/home/alice/Photos",
  "mode": "mirror",
  "order": "exact",
  "precision": 1000,
  "counts": {"copied": 12, "replaced": 1, "removed": 2, "unchanged": 4021},
  "guard": {"stats": {"files": 4035, "deleted": 2}},
  "decision": "",
  "errors": [{"path": "docs/locked.xlsx", "message": "cannot read the source file", "err": "permission denied"}],
  "error": ""
}
```

`status` is `ok`, `errors` (finished, with file errors), `stopped` (a safety
guard asked and the answer was to cancel), `failed` or `canceled`. `guard`
lists what the safety guards found (`findings` with `rule`, `count`,
`message` and up to 20 `samples`) and `decision` what was done about it:
`apply`, `skip` or `cancel`. `errors` holds the first 200 file errors. In
`counts`, `permissions` is the number of files and folders that only got the
source's permission bits; such files also count as `unchanged`.

`partial` is `true` when the run looked only at some paths of the source
(the paths a host saw change, with everything inside them) and carried the
rest of the hash list over unchanged. Files that changed outside those paths
are missed until a run without it, so hosts follow partial runs with full
ones. The files carried over count as unchanged, so the safety guards take
their percentages of the whole backup.

#### 6.1.7 Kept versions

With `overwrite` `keepBoth`, the old copy of a changed file is renamed to
`<stem> (<date>)<ext>` in the same folder, `<date>` being its modification
date in UTC as `YYYY-MM-DD`, and its entry gets `k`. When that name is taken
on the target or on the source, ` 2`, ` 3` and so on are added to the date:
`report (2026-12-14 2).docx`. A name with no stem, such as `.bashrc`, keeps
the whole name as its stem: `.bashrc (2026-12-14)`. A stem is cut where the
name would be longer than 255 bytes.

### 6.2 `repository` (A3)

A deduplicated store of snapshots. Files are cut into chunks; each distinct
chunk is stored once, compressed and, when the repository is encrypted,
sealed. A snapshot names the tree of one folder at one moment.

```
.arozbackup/
  manifest.json            kind "repository", settings in 6.2.1
  keys/<id>.key            the master key, wrapped; encrypted repositories only (6.2.3)
  data/<xx>/<id>.pack      packs of blobs; <xx> is the first two characters of <id> (6.2.5)
  index/<id>.idx           which pack holds each blob (6.2.6)
  snapshots/<id>.snap      one snapshot each (6.2.8)
  pins/<snapshot id>       snapshots that are never removed (6.2.9)
  trash/<run id>/...       removed snapshots and unused packs, kept for a while (6.2.10)
  recovery/                recovery records, when the job asks for them (7.4)
  locks/  README.txt  tools/
```

The `<id>` of every object in `keys/`, `data/`, `index/` and `snapshots/`
is the SHA-256 of the object's bytes as stored. A reader can therefore
check any of them for damage without knowing the passphrase. Repositories
keep no run records (3.5): each snapshot records its own run.

#### 6.2.1 Settings

```json
{
  "encryption": "aes-256-gcm",
  "compression": "zstd",
  "chunker": {"algorithm": "fastcdc", "min": 262144, "avg": 1048576, "max": 4194304},
  "packSize": 16777216
}
```

| Field | Meaning |
|---|---|
| `encryption` | `none` or `aes-256-gcm`. |
| `compression` | `zstd`: blobs may be compressed (6.2.2). |
| `chunker` | FastCDC sizes in bytes: `min` at least 64 KiB, `avg` a power of two, `min` ≤ `avg` ≤ `max` ≤ 8 MiB. |
| `packSize` | The size a writer aims for, 1 MiB to 256 MiB. Packs may be smaller, and larger by up to one blob. |

Readers need only `encryption`; the rest tells a writer how to add to the
repository so that it deduplicates against what is there.

#### 6.2.2 Boxes

Every blob, pack header, index file, snapshot, pin and trash list is stored
as a *box*:

```
plain  = codec (1 byte) || payload
box    = plain                                         encryption "none"
box    = nonce (12 bytes) || AES-256-GCM(key, nonce, plain)   encryption "aes-256-gcm"
```

`codec` 0 means the payload is the data itself, 1 that it is one zstd frame
of the data, written as a single segment so that its header gives the
data's size. Other values are reserved: a reader that meets one stops and
reports that a newer reader is needed. The GCM output carries its 16-byte
tag at the end, there is no additional data, and the key is the master
key's `encrypt` key (6.2.3). Writers compress when that makes the data
smaller, and use a new random nonce for every box.

A reader always knows how large the data may be before it decompresses it
(the blob's length from the index, or the limits below) and refuses a box
that holds more: a damaged or hostile repository must not exhaust memory.

| Object | Largest data |
|---|---|
| data blob | the chunker's `max` |
| tree blob | 256 MiB |
| pack header | 16 MiB |
| index file | 1 GiB |
| snapshot, pin, trash list | 16 MiB |

#### 6.2.3 Keys

Only encrypted repositories have keys. The *master key* is a JSON object of
three random 32-byte values in standard base64:

```json
{"encrypt": "…", "mac": "…", "chunker": "…"}
```

`encrypt` seals boxes, `mac` names blobs (6.2.4) and `chunker` seeds the
chunker (6.2.4.1). It never changes for the life of the repository. Each
file in `keys/` holds the master key wrapped by one secret:

```json
{
  "version": 1,
  "kind": "passphrase",
  "created": "2026-12-14T10:00:00Z",
  "kdf": {"algorithm": "argon2id", "time": 3, "memory": 65536, "threads": 4, "salt": "…"},
  "data": "…"
}
```

- `kind` is `passphrase` or `recovery`.
- `kdf` turns the secret into a 32-byte key-encryption key. For a
  passphrase it is Argon2id over the passphrase's UTF-8 bytes, with `memory`
  in KiB. For a recovery key it is `{"algorithm": "hkdf-sha256", "salt": "…"}`:
  HKDF-SHA-256 of the 32-byte recovery key with the salt and the info string
  `arozbackup recovery key`.
- `data` is base64 of a 12-byte nonce and the AES-256-GCM sealing of the
  master key JSON with the key-encryption key.
- Readers refuse a salt outside 16 to 64 bytes, and Argon2id settings outside
  `time` 1 to 16, `memory` 8192 to 1048576 and `threads` 1 to 64, before
  running the function: a planted key file must not make it take hours.

To unlock, try the secret against every key file of its kind; GCM tells
whether it fits. Changing the passphrase writes a new key file and deletes
the old one.

The **recovery kit** is a text file the owner keeps somewhere safe:

```
ArozOS Backup Center recovery kit

Repository:   3f2a9c0d8e7b6a5f4e3d2c1b0a998877
Recovery key: ABCD-EFGH-…
```

The recovery key is 32 random bytes in base32 (RFC 4648, no padding),
upper case, in groups of four letters joined by `-`. Readers take the line
starting `Recovery key:`, drop spaces and dashes, and ignore case. The
`Repository:` line must match the manifest's `id`.

#### 6.2.4 Blobs

A blob is a *data* blob, a chunk of a file, or a *tree* blob, the listing of
one folder (6.2.7). Its id is the SHA-256 of its data, or, in an encrypted
repository, the HMAC-SHA-256 of its data with the `mac` key, so that ids
reveal nothing about the content. A reader checks the id of every blob it
reads.

##### 6.2.4.1 Chunker

Files are cut with FastCDC over a gear table of 256 values:
`gear[i]` is the first 8 bytes, big-endian, of SHA-256(`seed` || the byte
`i`). `seed` is 32 zero bytes in an unencrypted repository and the master
key's `chunker` value in an encrypted one, so that chunk sizes do not
reveal which files are stored.

With `bitsS` = log2(`avg`) + 2, `bitsL` = log2(`avg`) − 2, and masks
`maskS` and `maskL` that have the top `bitsS` and `bitsL` bits of a 64-bit
value set, one chunk is cut from the start of the remaining data `d` like
this:

```
n = len(d); if n <= min: return n
if n > max: n = max
normal = min(avg, n); fp = 0
for i = min; i < normal; i++: fp = (fp << 1) + gear[d[i]]; if fp & maskS == 0: return i + 1
for ; i < n; i++:            fp = (fp << 1) + gear[d[i]]; if fp & maskL == 0: return i + 1
return n
```

Arithmetic is on unsigned 64-bit values and wraps. Readers do not need the
chunker; it is specified so that other writers deduplicate the same way.

#### 6.2.5 Packs

```
pack   = blob box … || header box || header length (uint32, little-endian)
header = "ABPK" || 0x01 || entry …
entry  = type (1 byte: 1 data, 2 tree) || stored length (uint32 LE) || length (uint32 LE) || id (32 bytes)
```

Blobs follow each other with no gaps, in the order of the entries: the first
starts at 0, each next one where the last ended. `stored length` is the size
of the blob's box and `length` the size of its data. The stored lengths, the
header box and the 4 length bytes add up to the size of the pack. A pack has
at least one entry.

#### 6.2.6 Index files

```
index  = "ABIX" || 0x01 || record …
record = pack id (32 bytes) || pack size (uint64 LE) || count (uint32 LE) || entry × count
```

Each record repeats the header of one pack (same entries, same order), so
offsets are found the same way. Read every index file and merge them. A blob
listed in several packs may be read from any of them. A pack in `data/` that
no index lists is left over from an interrupted run; it is not part of the
repository, and a prune removes it.

A reader that cannot read an index file goes on without it: blobs listed
only there cannot be found until the index is rebuilt (6.2.13). A prune
refuses to run while any index file is unreadable, since it could not tell
which packs are still needed.

#### 6.2.7 Trees

A tree blob is JSON:

```json
{"nodes": [
  {"name": "a.txt", "type": "file", "size": 1234, "mtime": "2026-12-14T09:00:00.5Z",
   "mode": 420, "content": ["<blob id>", "…"], "entropy": 4.71},
  {"name": "Photos", "type": "dir", "mtime": "…", "mode": 493, "subtree": "<tree id>"},
  {"name": "latest", "type": "symlink", "mtime": "…", "target": "Photos/2026"}
]}
```

| Field | Meaning |
|---|---|
| `name` | One path element. Not empty, not `.` or `..`, no `/`, no `\`, no NUL, valid UTF-8 (2.2), at most 1024 bytes. |
| `type` | `file`, `dir` or `symlink`. |
| `size` | Files: the size in bytes, equal to the sum of the lengths of `content`. |
| `mtime` | The modification time. |
| `mode` | Unix permission bits (0 to 0o7777), where the source had them. Missing for a source that has none or makes them up: Windows, FAT, exFAT, NTFS, and SMB, WebDAV, FTP and S3 drives. |
| `content` | Files: the data blobs, in order. Empty for an empty file. |
| `subtree` | Folders: the tree blob of the folder. |
| `target` | Symbolic links: the link as stored, not resolved. |
| `entropy` | Files, optional: bits per byte of the first 64 KiB, which the ransomware guard compares between runs. |
| `checked` | Files, optional: when the content was last read in full (RFC 3339, UTC). A run reads a file again when this is older than the job's rehash days, even if size and time are unchanged, to find bit rot. Content that changed under the same size and time goes into the new snapshot, which is marked suspect; the last good snapshot is pinned. |

A restore gives files and folders their `mode` where the destination keeps
permission bits, except that it never sets setuid, setgid or sticky, never
gives others write access (0o002), and always lets the owner read a file
(0o400) and use a folder (0o700). Without a `mode` it uses its own default.
Snapshots of older versions may hold bits a drive made up, such as 0o666 for
every file of an SMB share.

Nodes are sorted by name, byte by byte, and names are unique. A reader
refuses a tree that breaks a rule of the `name` row: restoring such a name
could write outside the destination folder.

#### 6.2.8 Snapshots

```json
{
  "version": 1,
  "time": "2026-12-14T10:00:00.123Z",
  "tree": "<tree id>",
  "parent": "<snapshot id>",
  "host": "nas",
  "job": "a1b2c3",
  "label": "Nightly photos",
  "source": "user:/Photo",
  "program": "ArozOS Backup Center 2.0",
  "suspect": false,
  "findings": ["…"],
  "stats": {"files": 1200, "dirs": 40, "bytes": 5368709120,
            "new": 12, "changed": 3, "unchanged": 1185, "removed": 2,
            "addedBlobs": 30, "addedBytes": 31457280, "storedBytes": 20971520,
            "errors": 0}
}
```

`tree` is the root folder. `parent` is the snapshot the run compared with,
if any. `job`, `label`, `source`, `host` and `program` say where the
snapshot came from; `job` groups the snapshots of one backup for retention.
`suspect` is set when a safety check tripped (PROPOSAL.md 5.4), with the
reasons in `findings`. In `stats`, `bytes` counts the files of the snapshot,
`addedBytes` the data of the blobs this run added and `storedBytes` the same
blobs as stored.

#### 6.2.9 Pins

`pins/<snapshot id>` marks a snapshot that retention and prune never
remove. It is a box of `{"time": "…", "reason": "…"}`; removing it unpins
the snapshot. A run that trips a safety check pins the snapshot it compared
with, the last one taken before the alarming change.

#### 6.2.10 Trash and the deletion delay

Nothing leaves a repository at once:

- Removing a snapshot moves it to `trash/<run id>/snapshots/<id>.snap`
  (the same bytes) and deletes it from `snapshots/`.
- A prune lists the packs that no snapshot needs in `trash/<run id>/packs`,
  a box of `{"packs": ["<pack id>", …]}`, and leaves the packs in place.

The time in the run id starts the *deletion delay* (7 days by default). A
later prune deletes, once that time has passed, the listed packs that are
still unused and the run's removed snapshots. Until then readers may list
removed snapshots and restore from them, and new runs may use the blobs of
listed packs again, which keeps those packs.

#### 6.2.11 Writing order

Every step leaves a readable repository:

- **A run** writes packs, then the index files that list them, then the
  snapshot. It writes an index file at least every 64 packs, so that an
  interrupted run's work is reused by the next run. Recovery records are
  written after the packs they cover, and replaced ones deleted last.
- **A prune** writes new packs (blobs copied out of packs that are mostly
  unused) and an index file listing every pack it keeps, then deletes the
  old index files, then the packs whose delay has passed, then the trash
  entries it has finished with.

All writes hold the location's lock (3.3). Readers take no lock: a prune
deletes only packs that no snapshot, removed snapshots in the trash
included, has needed for the whole deletion delay.

#### 6.2.12 Checking

A *structural* check reads every key, index file and snapshot, decodes every
tree the snapshots reach, and confirms that every blob they name is in the
index and that every indexed pack exists with its recorded size. A *data*
check also reads packs in full: the pack's SHA-256 must match its name, its
header must match the index, and every blob must decode to data with the
right id. It reads the same share of the recovery records.

#### 6.2.13 Repairing

A repair works on one kind of object after the other. Everything but the
blobs is checked by its name, which is its SHA-256, so packs, keys and
snapshots are repaired without the passphrase.

1. A damaged or missing manifest, key, snapshot or pin is written again from
   its second copy (7.6) or from another copy of the same repository.
2. A damaged or missing pack is rebuilt from the recovery records (7.4), or
   else copied from the other copy of the repository. Which packs there
   should be follows from the index, `data/` and the records together.
3. The index, when a file of it is missing or damaged, is made again from
   the headers of all packs.
4. What is past repair is given up: the blobs of a damaged pack that can
   still be read move to new packs, and the pack leaves the index and then
   `data/`. The next run stores the missing blobs again if the source still
   has the files. Snapshots that need them stay, and the repair lists the
   files in them that can no longer be restored.

#### 6.2.14 Copies

A copy of a repository is the same repository in another location: the same
`manifest.json` id, keys and objects, so the same passphrase or recovery kit
opens it and each can repair the other (6.2.13). Two locations may therefore
hold one id; a host tells them apart by where they are, never by the id.

A copy is brought up to date object by object, in the order a reader needs
them: `keys/`, `data/`, `recovery/`, `index/`, `snapshots/`, `pins/`.
Objects the original no longer has are removed in the opposite order, so a
copy is readable at every moment. An object of the original that does not
match its name, or that cannot be read, is not copied, and a good one in the
copy stays; the other objects are copied all the same. A copier
should not remove a large share of the copy's snapshots in one run (Backup
Center keeps them all when more than a fifth and more than three would go),
since an original emptied by mistake leaves the copy as the last good one.

Locks, trash and temporary objects are not copied. A folder without a
repository must be empty to become a copy, and a folder holding another
repository id is refused.

A copy of a `mirror` is a mirror whose source is the backed up files of the
original (`.arozbackup/` left out), with the same paths and times. Its run
records name the original as `source`.

### 6.3 `parity` (A6)

A *parity set* protects a group of ordinary drives, the *data drives*, with
one or two *parity drives* (PROPOSAL.md 4.1). The files on a data drive
stay where they are, readable by anything; the set only adds a
`.arozbackup/` folder at the root of each drive. Parity is a snapshot: it
matches the files as they were at the last *sync*, so files changed since
then are not protected until the next one.

```
.arozbackup/
  manifest.json        kind "parity"; settings name the set and the drive (6.3.1)
  locks/               as in 3.3, on every drive
  parity/
    content.gz         the content file: what is protected and where (6.3.3); every drive
    sync.json          present while a sync rewrites parity (6.3.5); every drive
    scrub.json         scrub state and damage found (6.3.6); parity drives
    rebuild.json       present on a replacement until its rebuild ends (6.3.7)
    segments/          the parity itself (6.3.4); parity drives only
```

#### 6.3.1 Drives

The manifest of every drive of a set has the kind `parity` and these
settings:

```json
{"set": "0d4c…e1", "role": "data", "index": 0}
```

| Field | Meaning |
|---|---|
| `set` | 32 lowercase hex characters, the same on every drive of the set. |
| `role` | `data` or `parity`. |
| `index` | The drive's place: 0 to 63 for data drives, 0 or 1 for parity drives. |

A drive belongs to one set. A replacement for a failed drive gets a manifest
with the same `set`, `role` and `index` and a new `id`. Drives are found by
these settings, never by where they are mounted.

#### 6.3.2 Blocks and positions

Every data drive has its own row of *positions*, numbered from 0. Each
protected file is given as many positions as it has blocks of the set's
block size (the last one padded with zeros), in one or more *extents*, runs
of consecutive positions, which follow the file's bytes in order: a file's
first extent starts at its first byte, and every extent starts at a higher
position than the one before. Empty files have no positions. A position
no file has is *free* and counts as a block of zeros.

Position p of every data drive forms the *stripe* p. Parity drive 0 holds
for each stripe the XOR of its data blocks; parity drive 1 holds, byte by
byte over GF(2^8) with the polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D),

```
q = sum over data drives c of  2^c * d(c)
```

(addition is XOR, 2^c the power of the generator 2). This is the code of
RAID 6: any two blocks of a stripe, data or parity, can be computed from
the others. The coefficients depend only on a drive's index, never on how
many drives there are, so a drive can join a set without the parity of the
others changing.

The block size is a power of two from 4 KiB to 1 MiB, 256 KiB by default.

#### 6.3.3 The content file

`content.gz` is gzip-compressed text, one JSON object per line. It is
written whole by every sync, to every drive of the set, as in 3.4. A reader
takes the copy with the highest `generation` that is complete.

The first line describes the set:

```json
{"set": "0d4c…e1", "generation": 12, "synced": "2026-12-19T03:00:00Z",
 "blockSize": 262144, "segmentBlocks": 256, "code": "raid6",
 "data": [{"index": 0, "label": "Disk 1"}, {"index": 1, "label": "Disk 2"}],
 "parity": [{"index": 0, "label": "Parity"}],
 "positions": 1953125, "exclude": [".metadata/.cache/"], "dirty": [[1024, 4]]}
```

| Field | Meaning |
|---|---|
| `set` | As in the manifests. |
| `generation` | Counts the syncs, from 1 for a new set. |
| `synced` | When the last sync finished; absent before the first. |
| `blockSize` | Bytes per block (6.3.2). |
| `segmentBlocks` | Positions per parity segment (6.3.4), 1 to 4096; 256 by default. |
| `code` | Always `raid6` (6.3.2). |
| `data`, `parity` | The drives of the set, each with its `index` and an optional `label` for people. |
| `positions` | The stripes the parity covers: exactly one more than the highest position in use, 0 when no file has one. A copy that says otherwise is damaged. |
| `exclude` | Patterns of files the set leaves out, as a mirror's (6.1.1). |
| `dirty` | Ranges `[first, count]` of stripes whose parity is not to be trusted, such as those of files that changed while a sync read them. |

Then one line per protected file, in any order:

```json
{"d": 0, "p": "Photos/2026/a.jpg", "s": 734003, "t": "2026-06-01T10:00:00.5Z",
 "h": "9b1c…", "x": [[0, 2], [17, 1]]}
```

| Field | Meaning |
|---|---|
| `d` | The data drive's index. |
| `p` | The file's path from the root of that drive (section 2). |
| `s`, `t` | Size and modification time when the sync read it. |
| `h` | SHA-256 of the file; empty when the sync could not read the file in one consistent state, in which case its positions are dirty. |
| `x` | Its extents, `[first position, count]`, as described in 6.3.2. The counts add up to the number of blocks. |

The last line closes the file:

```json
{"end": true, "files": 12345, "sum": "5e88…"}
```

`files` is the number of file lines and `sum` the SHA-256 of every byte of
the uncompressed text before this line. A copy without this line, or with a
wrong count or sum, is incomplete. No path appears twice for one drive, and
no two extents of one drive overlap. Readers ignore fields they do not
know.

#### 6.3.4 Parity segments

The parity of stripes `k × segmentBlocks` to `(k + 1) × segmentBlocks - 1`
is the object `parity/segments/<k / 1024 as 4 hex digits>/<k as 8 hex
digits>.seg` on each parity drive. The last segment ends at `positions`.

```
segment = block … || sum … || hash … || trailer
trailer = "ABPS" || 0x01 || parity index (uint8) || data lanes (uint16)
          || block size (uint32) || first position (uint64)
          || blocks (uint32) || set (16 bytes) || generation (uint64)
          || SHA-256 of the sums, the hashes and the trailer before it
```

Numbers are little-endian, and the trailer is 80 bytes. `blocks` is the
number of stripes the segment covers, and `data lanes` one more than the
highest data drive index when it was written: never more than the set has
now, and fewer only for a segment written before a drive joined, whose
missing lanes count as free. `generation` is that of the sync or rebuild
that wrote the segment. A sync rewrites only the segments it has to, so the
others keep an older one and readers do not compare it with the content
file.

- The *blocks* are the parity of each stripe in order.
- The *sums* are the first 16 bytes of the SHA-256 of each parity block.
- The *hashes* are, for each stripe in order and within it for each data
  lane, the first 16 bytes of the SHA-256 of that drive's block (padding
  included), or 16 zero bytes for a free position. They let a scrub or a
  repair tell a good data block from a damaged one. Every parity drive
  holds the same hashes.

A segment is written whole, as in 3.4, so it is either the old one or the
new one, never a mix. A parity block that could not be computed when the
segment was written is stored as zeros with a zero sum, so that every
reader takes it as damaged. A zero hash for a position that is in use means
that the hash is not known: the block is only trusted once the whole file
matches its SHA-256. A segment that is missing, has the wrong size or whose
trailer does not match counts as damaged parity, and a sync, scrub or repair
writes it again.

#### 6.3.5 Syncs

A sync compares the data drives with the content file, keeps the positions
of unchanged files, frees those of removed and changed files and gives new
and changed files the lowest free positions. It then writes every segment
that contains a stripe whose blocks changed or whose parity is known to be
damaged, and last the new content file. The files of a folder it cannot read
are neither changed nor removed ones: they keep their positions.

Before it writes the first segment, it writes `sync.json` to every drive:

```json
{"generation": 13, "started": "2026-12-19T03:00:00Z", "dirty": [[0, 512]]}
```

The stripes in `dirty` may have parity that matches neither the old content
file nor the new one. A reader whose best content file has a lower
`generation` than `sync.json` treats them as dirty too; the next sync
computes them again. The sync deletes `sync.json` once every drive has the
new content file, and then the segments past the new `positions`.

Before it computes a stripe again, a sync checks the blocks of unchanged
files against their hashes and stops if one does not match: parity
computed over a damaged block would make the damage permanent. A dirty
stripe has no hashes to trust, so there it checks the whole file against
its SHA-256. A block of an unchanged file that the disk cannot read counts
as one that does not match. A sync that stops shortens the `dirty` ranges of `sync.json`
to the segments it wrote (and those dirty before), because the others
still match the old content file and can repair files; it deletes
`sync.json` when there are none.

#### 6.3.6 Scrub state

```json
{"generation": 12, "next": 341, "started": "2026-12-01T03:00:00Z",
 "completed": "2026-11-30T03:00:00Z",
 "bad": [{"data": 1, "x": [[73, 1]]}, {"parity": 0, "x": [[80, 2]]}]}
```

A scrub reads a share of the segments at a time: all their parity and
every data block of a file unchanged since the sync, checking each against
its sum or hash and the parity against the data. `next` is the segment the
next scrub starts with, and `bad` the blocks found damaged and not yet
repaired, as ranges of positions per drive. The state belongs to the
content file of its `generation`; with any other it is ignored. A sync writes
it again for the new generation, without the blocks it freed or computed, so
that scrubs of a share go on where they were.

#### 6.3.7 Repairing

To compute a block, read the stripe: every data block whose hash matches,
the free positions as zeros, and every parity block whose sum matches, of
a stripe that is not dirty. If at most as many blocks are missing as the
set has parity drives, solve the stripe. Accept a computed data block only
if its hash matches, and a repaired file only if its SHA-256 does. A file
that is present with another size or modification time than the content
file says was changed by someone and is not protected: a repair leaves it as
it is, and looks once more right before it replaces a file. When a file
cannot be written, a repair writes and deletes `.arozbackup/parity/write-test`
to learn whether the drive takes any file, and goes on with the others if it
does.

A failed drive is made again on a replacement with a manifest of the same
`set`, `role` and `index`; the replacement then gets the content file.
Until that is done it holds `parity/rebuild.json`
(`{"started": "2026-12-19T03:00:00Z"}`), written before the manifest: the
files it does not have yet are not deleted ones, so no sync or scrub may
run on the set before the rebuild has finished. A
data drive gets every file that can be computed. A parity drive gets every
segment again, computed from all data drives, with each file checked
against its SHA-256 as its blocks go by (the other parity drive's hashes
are not needed). A file that does not match, and a stripe that cannot be
computed, would put damage under protection: the file's `h` is emptied and
its positions, like those stripes, become dirty, in a new content file
generation written to every drive at hand. The next sync protects them as
they are then.

## 7. Recovery records

Optional, for both kinds. A *recovery record* holds Reed-Solomon parity over
a group of objects, so that damaged or missing parts of them can be computed
again from the rest, without the source.

```
.arozbackup/recovery/
  <id>.rec       one record; <id> is the SHA-256 of its header (7.1)
  catalog        what each record covers, so that not every header is read (7.2)
  copies/...     second copies of small objects (7.6)
  scrub.json     how far checking slice by slice has come (7.7)
```

Nothing in this folder is needed to read a backup, and a reader that does
not know it can ignore it. Records are never sealed: they hold sums of
stored bytes, which in an encrypted repository are sealed already.

### 7.1 Records

```
record = header || parity || header || tail
header = "ABRR" || 0x01 || header length (uint32) || block size (uint32)
         || data lanes (uint16) || parity blocks (uint16) || stripes (uint32)
         || member count (uint32) || member … || checksum …
member = first cell (uint32) || object size (uint64) || offset (uint64)
         || length (uint64) || SHA-256 of the whole object (32 bytes)
         || name length (uint16) || name
tail   = header length (uint32) || "ABRE"
```

All numbers are little-endian. The header is stored twice so that damage to
one of them does not cost the record: a reader that finds the first one
damaged (its SHA-256 is not the record's name) finds the second through the
tail.

A record is a table of blocks with *data lanes* D columns and *stripes* S
rows. The block size is a power of two from 4 KiB to 1 MiB, S is at most
2^20, and D and the parity blocks P add up to at most 255. Cell `c` is lane
`c / S` at stripe `c % S`, so consecutive cells run down a lane and continue
at the top of the next one.

A *member* is an object, or a part of a large one: `length` bytes from
`offset`. It fills consecutive cells from its first one, the last block
padded with zeros. Members never share a cell; cells no member fills count
as zeros. `name` is the object's path from the location's root, as in
section 2.

The checksums are the first 16 bytes of the SHA-256 of each block, padding
included: for every member in the order of the header, its blocks in order;
then for each of the P parity lanes its S blocks in order. The parity itself
is stored the same way, lane after lane.

### 7.2 The catalog

```
catalog = "ABRC" || 0x01 || record count (uint32) || entry … || SHA-256 of all before it
entry   = record id (32 bytes) || record size (uint64) || block size (uint32)
          || data lanes (uint16) || parity blocks (uint16) || stripes (uint32)
          || member count (uint32) || ref …
ref     = key (16 bytes) || first cell (uint32) || blocks (uint32)
```

A key is the first 16 bytes of the SHA-256 of the member's name, a zero
byte, the object size, offset and length (uint64 each) and the object's
SHA-256. The catalog only saves reading: records it does not list are read,
ones that are gone are ignored, and a damaged catalog is made again.

### 7.3 The code

Each stripe is coded by itself, byte by byte, over GF(2^8) with the
polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D). With d(c) a byte of the block
in lane c, the same byte of parity block j (from 0) is

```
p(j) = sum over c of  inverse((D + j) XOR c) * d(c)
```

with addition being XOR. This is a Cauchy matrix, so any D good blocks of a
stripe, data or parity, give back all the others: each stripe survives the
loss of any P blocks.

To repair an object, read the blocks of the stripes it is in, take every
block whose checksum does not match as lost, solve each stripe, and accept
the result only if the SHA-256 of the whole object is right.

### 7.4 Records of a repository

Records cover packs. Blocks are 64 KiB and P is 2; the percentage the job
asks for sets D to `200 / percent`, rounded, so 20 packs share two parity
blocks per stripe at 10 %. A pack sits inside one lane, so a record can give
back any two whole packs. Packs of up to 4 MiB share records of their own,
several in a lane. Packs larger than 32 MiB are covered in slices of that
size.

A run adds its packs to a record that still has room, which writes the
record again under a new id and then deletes the old one. Until a record is
full its parity is as large as its longest lane times P, so a small
repository pays more than the percentage. When a prune deletes a pack, its
data is first taken out of the parity. A changed percentage applies to new
records.

### 7.5 Records of a mirror

Records cover the files of the hash list that have a hash and at least one
byte, under their paths next to `.arozbackup/`. P is 4 and D is
`400 / percent`, rounded, 40 at 10 %.

- Files under 8 MiB share records with 4 KiB blocks, up to 64 MiB or 4096
  files in one.
- Larger files share records with 64 KiB blocks, up to 320 MiB in one.
  Files larger than that are covered in slices of 320 MiB.

Members follow each other without gaps, so a file may run over several
lanes: one that fills more than four of them can be repaired where it is
damaged, but not made again from nothing.

A file that is replaced or removed leaves a hole in its record, which
counts as a lost block. A run replaces a record once the holes use more
than half the parity of any stripe or make up 30 % of its data, and puts the
files of many nearly empty records together.

### 7.6 Second copies

Parity is not worth it for objects of a few kilobytes that everything else
depends on. They are stored twice: the copy of `.arozbackup/<name>` is
`.arozbackup/recovery/copies/<name>`. A repository keeps copies of
`manifest.json`, `keys/`, `snapshots/` and `pins/`; a mirror of
`manifest.json`, `mirror/settings.json` and `mirror/hashlist.jsonl.gz`.

A copy goes when its object goes: removing a snapshot or changing a
passphrase removes the copy at the same time.

### 7.7 Scrub state

```json
{"next": "docs/a.txt", "started": "2026-12-14T10:00:00Z", "completed": "2026-12-01T03:00:00Z", "nextRecord": "3fa9…"}
```

A *scrub* reads a share of a backup at a time. `next` is where the next one
goes on (the path of a file, or the id of a pack), absent at the beginning;
`started` is when the current round began and `completed` when the last full
round ended; `nextRecord` is the same as `next` for the records of a mirror.
A missing or damaged file starts a new round.

## 8. The vault protocol

Not an on-disk format: how one ArozOS server (the *peer*) keeps repositories
on another (the *vault*). It is described here because what the vault stores
is plain repositories (6.2), which the command restores once the folder is
copied off the vault.

**Layout.** The vault's folder holds a folder per paired peer, named by its
id (lower case hex, at most 64 characters), and in it the objects the peer
put, by name: `<vault folder>/<peer id>/<job folder>/.arozbackup/...`.
`<vault folder>/.uploads/` holds objects still arriving in pieces; peer ids
are hex, so it never clashes with one.

**Invite.** `arozvault1:` followed by unpadded base64url JSON:

```json
{"url": "https://nas.example.com", "vault": "<vault id>", "key": "<vault public key>", "secret": "<one-time secret>", "name": "Office vault", "exp": 1798000000}
```

The vault keeps only the SHA-256 of the secret, and the invite works once,
until `exp` (Unix time). Whitespace in a pasted line is ignored.

**Pairing.** `POST <url>/backup/peer/pair` with
`{"secret", "name", "key", "host"}` (the peer's name, its Ed25519 public key
and host name), not signed. The answer is
`{"peer": "<peer id>", "vault": "<vault id>", "name", "quota"}`.

**Signed requests.** Every other request is signed with the peer's key as
cluster requests are (`mod/cluster/acn`): headers `X-Aroz-Cluster` (the
vault id), `X-Aroz-Node` (the peer id), `X-Aroz-Timestamp`, `X-Aroz-Nonce`
and `X-Aroz-Signature`, an Ed25519 signature over the method, target,
vault id, peer id, timestamp, nonce and SHA-256 of the body, one per line.
The vault checks the key against its list of paired peers, a clock skew of
at most 5 minutes and replayed nonces. A request carries at most 4 MiB.

| Call | Parameters | Answer |
|---|---|---|
| `GET space` | | `{"used", "quota"}` in bytes, quota 0 for none |
| `GET stat` | `name` | `{"name", "size", "mtime"}` |
| `GET list` | `prefix`, `after` | `{"items": [...], "next"}`, 1000 per page in name order; pass `next` as `after` |
| `GET get` | `name`, `off`, `len` (1 to 4 MiB) | the bytes, with `X-Aroz-Sha256` of them and `X-Aroz-Size` of the object |
| `POST put` | `name`, `upload`, `off`, `size`, and `sum` on the last piece | `{}`; the body is one piece |
| `POST delete` | `name` | `{}` |

A put sends an object in pieces of at most 4 MiB, in order, under an upload
id the peer picks (hex). The last piece (`off` plus its length equals
`size`) carries the SHA-256 of the whole object; the vault checks it and
then stores the object atomically. A put that would pass the peer's quota
fails. Errors answer `{"error", "code"}`, code one of `notExist`,
`invalidName`, `range`, `quota`, `notPaired`, `off`, `expired`, `bad`,
`isDir` and `unavailable` (the vault's disk is not there now).

## 9. Version history

| Version | Status | Changes |
|---|---|---|
| 1 | draft | first version: manifest, locks, run records, mirror (A2), repository (A3), recovery records (A5), parity sets (A6); partial mirror runs, copies and the vault protocol (B6) |
