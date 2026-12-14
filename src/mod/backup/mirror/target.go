// Package mirror is the mirror and sync engine: it keeps a target folder a
// plain-file copy of a source folder.
//
// A target is any backend.Tree. Its .arozbackup folder holds the manifest,
// the job's settings, a hash list of every file the runs put there, a
// recycle area for files a run replaced or removed, a journal that lets an
// interrupted run resume, and a record of each run (FORMAT.md 6.1). Every
// other file on the target is an ordinary copy that any file manager can
// open.
//
// A run goes through the phases of backup.Phase. Scan walks the source
// and the target side by side, one folder at a time, so memory grows with
// the number of changes, not with the size of the tree. Plan finds renames,
// checks unchanged files for silent corruption and samples changed files
// for encryption. Guard asks the host before an alarming plan touches
// anything. Apply copies, Verify checks what was written, and Commit writes
// the new hash list and run record.
package mirror

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"sort"
	"strings"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/lock"
)

// Names of the mirror's objects (FORMAT.md 6.1).
const (
	mirrorDir = backup.MetaDir + "/mirror"
	// SettingsName holds the job's Settings.
	SettingsName = mirrorDir + "/settings.json"
	// HashListName holds an Entry for every file the runs put on the target.
	HashListName = mirrorDir + "/hashlist.jsonl.gz"
	// JournalDir holds the entries of a run that has not committed yet.
	JournalDir = mirrorDir + "/journal"
	// ScratchDir holds short-lived objects of a running run.
	ScratchDir = mirrorDir + "/scratch"
	// RecycleDir holds one folder per run with the files it replaced or removed.
	RecycleDir = backup.MetaDir + "/recycle"
	// RunsDir holds a record of each run.
	RunsDir = backup.MetaDir + "/runs"
)

// keepRuns is how many run records a target keeps.
const keepRuns = 100

// maxRunRecord is the largest run record a reader accepts.
const maxRunRecord = 4 << 20

// Errors of this package. Compare with errors.Is.
var (
	// ErrNotMirror: the location holds another kind of backup.
	ErrNotMirror = errors.New("this backup location is not a mirror")
	// ErrExists: Create on a location that already holds a backup.
	ErrExists = errors.New("this location already holds a backup")
	// ErrNotEmpty: Create on a folder with files in it, without AllowNonEmpty.
	ErrNotEmpty = errors.New("the target folder is not empty")
	// ErrSourceUnavailable: the source's top folder could not be read, so
	// nothing on the target is touched.
	ErrSourceUnavailable = errors.New("the source cannot be read")
)

// Target is an opened mirror target.
type Target struct {
	tree     backend.Tree
	manifest *backup.Manifest
	settings Settings
}

// CreateOptions tune Create.
type CreateOptions struct {
	// Label is a human name stored in the manifest, such as the job name.
	Label string
	// CreatedBy names the program; default "arozbackup <version>".
	CreatedBy string
	// AllowNonEmpty lets a target start in a folder that already has files.
	// In mirror mode the first run removes (to the recycle area) whatever the
	// source does not have, so the default refuses such folders.
	AllowNonEmpty bool
}

// Create makes tree a new mirror target.
func Create(ctx context.Context, tree backend.Tree, s Settings, opts CreateOptions) (*Target, error) {
	if err := s.Validate(); err != nil {
		return nil, err
	}
	if _, err := backup.ReadManifest(ctx, tree); !errors.Is(err, backup.ErrNotABackup) {
		if err == nil || errors.Is(err, backup.ErrFormatTooNew) || errors.Is(err, backup.ErrCorrupt) {
			return nil, ErrExists
		}
		return nil, err
	}
	entries, err := tree.ReadDir(ctx, "")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if !isMeta(e.Name) && !opts.AllowNonEmpty {
			return nil, fmt.Errorf("%w: it holds %q", ErrNotEmpty, e.Name)
		}
	}
	if opts.CreatedBy == "" {
		opts.CreatedBy = "arozbackup " + backup.Version
	}
	m, err := backup.NewManifest(backup.KindMirror, opts.CreatedBy)
	if err != nil {
		return nil, err
	}
	m.Label = opts.Label
	if err := m.Validate(); err != nil {
		return nil, err
	}
	if err := writeSettings(ctx, tree, s); err != nil {
		return nil, err
	}
	if err := backup.WriteReadme(ctx, tree); err != nil {
		return nil, err
	}
	// The manifest goes last: a location counts as created once it is there.
	if err := backup.WriteManifest(ctx, tree, m); err != nil {
		return nil, err
	}
	return &Target{tree: tree, manifest: m, settings: s}, nil
}

// Open opens an existing mirror target.
func Open(ctx context.Context, tree backend.Tree) (*Target, error) {
	m, err := backup.ReadManifest(ctx, tree)
	if err != nil {
		return nil, err
	}
	if m.Kind != backup.KindMirror {
		return nil, fmt.Errorf("%w: it is a %s", ErrNotMirror, m.Kind)
	}
	s, err := readSettings(ctx, tree)
	if err != nil {
		return nil, err
	}
	return &Target{tree: tree, manifest: m, settings: s}, nil
}

// Manifest returns the target's manifest.
func (t *Target) Manifest() *backup.Manifest {
	m := *t.manifest
	return &m
}

// Settings returns the target's settings.
func (t *Target) Settings() Settings {
	s := t.settings
	s.Exclude = append([]string(nil), s.Exclude...)
	return s
}

// Tree returns the backend the target was opened on.
func (t *Target) Tree() backend.Tree {
	return t.tree
}

// UpdateSettings changes the settings, under the target's lock. Switching
// to mirror mode makes the next run remove every file the source lacks.
func (t *Target) UpdateSettings(ctx context.Context, s Settings, opts *backup.Options) error {
	if err := s.Validate(); err != nil {
		return err
	}
	l, err := t.lock(ctx, opts, "settings")
	if err != nil {
		return err
	}
	defer l.Release(context.WithoutCancel(ctx))
	if err := writeSettings(ctx, t.tree, s); err != nil {
		return err
	}
	t.settings = s
	return nil
}

func (t *Target) lock(ctx context.Context, opts *backup.Options, op string) (*lock.Lock, error) {
	lo := lock.Options{Op: op, Host: opts.HostName(), Clock: opts.Now}
	if opts != nil {
		lo.Settle = opts.LockWait
	}
	return lock.Acquire(ctx, t.tree, lo)
}

// Runs returns the records of past runs, newest first. Records that cannot
// be read are skipped.
func (t *Target) Runs(ctx context.Context) ([]Result, error) {
	entries, err := t.tree.ReadDir(ctx, RunsDir)
	if errors.Is(err, backend.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		id := strings.TrimSuffix(path.Base(e.Name), ".json")
		if !e.IsDir && backup.ValidRunID(id) && path.Base(e.Name) == id+".json" {
			names = append(names, id)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	var out []Result
	for _, id := range names {
		r, err := t.readRun(ctx, id)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		out = append(out, r)
	}
	return out, nil
}

func (t *Target) readRun(ctx context.Context, id string) (Result, error) {
	rc, err := t.tree.Get(ctx, RunsDir+"/"+id+".json", 0, -1)
	if err != nil {
		return Result{}, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxRunRecord+1))
	if err != nil {
		return Result{}, err
	}
	var r Result
	if len(data) > maxRunRecord || json.Unmarshal(data, &r) != nil || r.Run != id {
		return Result{}, fmt.Errorf("%w: run record %s", backup.ErrCorrupt, id)
	}
	return r, nil
}

func (t *Target) writeRun(ctx context.Context, r *Result) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return t.tree.Put(ctx, RunsDir+"/"+r.Run+".json", bytes.NewReader(data), int64(len(data)))
}

// pruneRuns keeps the newest keepRuns records.
func (t *Target) pruneRuns(ctx context.Context) error {
	entries, err := t.tree.ReadDir(ctx, RunsDir)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil
		}
		return err
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir && backup.ValidRunID(strings.TrimSuffix(path.Base(e.Name), ".json")) {
			names = append(names, e.Name)
		}
	}
	sort.Strings(names)
	for len(names) > keepRuns {
		if err := t.tree.Delete(ctx, names[0]); err != nil {
			return err
		}
		names = names[1:]
	}
	return nil
}

// removeTree deletes a folder and everything in it.
func removeTree(ctx context.Context, tree backend.Tree, dir string) error {
	entries, err := tree.ReadDir(ctx, dir)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, e := range entries {
		if e.IsDir {
			if err := removeTree(ctx, tree, e.Name); err != nil {
				return err
			}
			continue
		}
		if err := tree.Delete(ctx, e.Name); err != nil {
			return err
		}
	}
	return tree.RemoveDir(ctx, dir)
}
