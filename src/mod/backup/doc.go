// Package backup is the backup engine of the ArozOS Backup Center: mirrors,
// scheduled syncs and (later) deduplicated, versioned snapshots, kept in a
// documented format on a local disk or a remote store, with parity and
// recovery records to repair damage.
//
// The engine imports nothing else from ArozOS, so the restore command
// cmd/arozbackup stays a small program that inspects, verifies, repairs and
// restores a backup on any machine with no server around. Hosts plug in
// through interfaces: a backend.Store or backend.Tree is where backups are
// kept; a source.Source is what they read. Logging goes to a *slog.Logger the
// host passes in, and progress to an Event callback. The ArozOS side (users,
// schedules, endpoints) lives in manager/, the only package here that may
// import the rest of ArozOS.
//
// The packages are layered so a program pays only for what it imports:
//
//	backup                manifest, versions, run ids, options, events, errors
//	backend               storage interfaces and their conformance suite
//	backend/local         a folder on a local or mounted disk
//	backend/memory        an in-memory tree for tests
//	backend/faulty        fault injection for tests
//	source                what a backup reads
//	source/localdir       a local folder as a source
//	scan                  path order, case folding, exclude patterns
//	guard                 the safety guards
//	lock                  one writer per backup location
//	mirror                the mirror and sync engine
//
// Engine packages never import a backend implementation, a command or the
// manager; imports_test.go enforces that.
//
// The on-disk format is specified in FORMAT.md.
package backup
