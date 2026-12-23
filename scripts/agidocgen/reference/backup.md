---
title: backup
section: backup
order: 287
---

The user's backups in the Backup Center (`src/mod/backup`): list
them, see how they are doing, read their runs and snapshots, start a backup
or a check, and pause or resume one. Making, changing and restoring backups
stays in the Backup Center app, which also asks for passphrases and shows
the safety checks' questions.

Every call acts as the user running the script: they see and start only
their own backups (`backup.jobs(true)` lists everyone's for an
administrator). A backup that does not exist or belongs to someone else
throws `BackupError: no such backup`, as does any other failure; scripts
without a user, such as `init.agi`, cannot use the library.

## `backup.jobs(all)` → array

The user's backups, as the Backup Center shows them: `id`, `name`, `kind`
(`mirror`, `sync` or `versioned`), `source`, `target`, `schedule`, `paused`,
`next` (the next run), `health` (`{level, code, reason}`, level `ok`,
`warning`, `error`, `paused` or `never`), `last` (the last run), `task` (what
runs now, or null), `copies` and more. `all` is `true` to list every user's
backups, for administrators only.

```javascript
requirelib("backup");
var late = backup.jobs().filter(function (j) { return j.health.level !== "ok"; });
sendJSONResp(late.map(function (j) { return j.name + ": " + j.health.reason; }));
```

## `backup.job(id)` → object

One backup, as in `backup.jobs()`.

## `backup.run(id)` → `true`

Starts the backup now, or queues it behind the runs already going. The run
goes on after the script ends; read its result with `backup.runs(id, 1)`.

## `backup.verify(id)` → `true`

Starts a check that reads the whole backup and compares it with its records.

## `backup.pause(id)` / `backup.resume(id)` → `true`

Pauses the backup's schedule, or resumes it.

## `backup.runs(id, limit)` → array

The latest runs of the backup, newest first, at most `limit` (default 20,
at most 200): `task` (`backup`, `verify`, `repair`, `copy`, ...), `trigger`,
`status` (`ok`, `warning`, `failed`, `verified`, ...), `started`, `finished`,
`counts` (files copied, replaced, removed, ...), `error` and `warnings`.

```javascript
requirelib("backup");
var last = backup.runs(jobId, 1)[0];
sendResp(last ? last.status + " at " + last.finished : "never ran");
```

## `backup.snapshots(id)` → array

The snapshots of a versioned backup, newest first: `id`, `time`, `label`,
`source`, `host`, `pinned`, `suspect` and `stats` (files, bytes, new,
changed, removed). Throws for mirror and sync backups, which keep no
snapshots.

## `backup.status()` → object

How the user's backups are doing, counted: `{jobs, ok, warning, failing,
paused, never, running, waiting}`; `waiting` counts runs that wait for the
user to answer a safety check in the Backup Center.

```javascript
requirelib("backup");
var s = backup.status();
if (s.failing + s.waiting > 0) {
    sendResp(s.failing + " backups failing, " + s.waiting + " waiting for you");
} else {
    sendResp("All " + s.jobs + " backups are fine");
}
```
