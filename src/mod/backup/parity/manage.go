package parity

import (
	"context"
	"errors"
	"fmt"
	"path"
	"slices"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/scan"
)

// Member is what a drive's manifest says about its place in a set.
type Member struct {
	Set   string // the set's id
	Label string // the set's name
	Role  Role
	Index int
	ID    string // the drive's own manifest id
	// Unfinished: a rebuild onto this drive was interrupted.
	Unfinished bool
}

// Identify reads which drive of which set a location is. It returns
// ErrNotParity for a location that holds another kind of backup and
// backup.ErrNotABackup for one that holds none.
func Identify(ctx context.Context, s backend.Tree) (*Member, error) {
	if _, err := s.Stat(ctx, backup.ManifestName); errors.Is(err, backend.ErrNotExist) {
		return nil, backup.ErrNotABackup
	}
	m, st, err := readSettings(ctx, s)
	if err != nil {
		return nil, err
	}
	out := &Member{Set: st.Set, Label: m.Label, Role: st.Role, Index: st.Index, ID: m.ID}
	if _, err := s.Stat(ctx, rebuildName); err == nil {
		out.Unfinished = true
	}
	return out, nil
}

// Change is a file that differs from the last sync.
type Change struct {
	FileRef
	Size    int64     `json:"size"` // now; for a removed file, at the last sync
	ModTime time.Time `json:"time"`
	// Lost: a removed or changed file the last sync has no good copy of, so
	// it cannot be brought back.
	Lost bool `json:"lost,omitempty"`
}

// Changes lists the files that differ from the last sync on the data
// drives at hand, sorted by drive and path.
type Changes struct {
	Added   []Change `json:"added"`
	Changed []Change `json:"changed"`
	Removed []Change `json:"removed"`
}

// Changes compares the data drives with the content file, as Status does,
// and names the files. It changes nothing.
func (s *Set) Changes(ctx context.Context) (*Changes, error) {
	scans, err := s.scanPresent(ctx)
	if err != nil {
		return nil, err
	}
	return s.listChanges(scans), nil
}

func (s *Set) listChanges(scans map[int]*driveScan) *Changes {
	out := &Changes{}
	for _, d := range s.dataDrives() {
		ds := scans[d.Index]
		if ds == nil {
			continue
		}
		ch := s.changesOf(d, ds)
		list := func(to *[]Change, paths []string) {
			first := len(*to)
			for _, p := range paths {
				c := Change{FileRef: FileRef{d.Index, p}}
				f := s.content.file(d.Index, p)
				if info, ok := ds.files[p]; ok {
					c.Size, c.ModTime = info.Size, info.ModTime
				} else if f != nil {
					c.Size, c.ModTime = f.Size, f.ModTime
				}
				c.Lost = f != nil && f.Hash == ""
				*to = append(*to, c)
			}
			sortChanges((*to)[first:])
		}
		list(&out.Added, ch.added)
		list(&out.Changed, ch.changed)
		list(&out.Removed, ch.removed)
	}
	return out
}

func sortChanges(cs []Change) {
	slices.SortFunc(cs, func(a, b Change) int { return scan.Compare(a.Path, b.Path) })
}

// Dissolve removes a set from the given drives: its parity, its content
// file and the manifests. The files on the data drives stay as they are,
// without protection. A drive that no longer holds the set is skipped, so a
// Dissolve that was interrupted can be run again.
func Dissolve(ctx context.Context, opts *backup.Options, set string, trees ...backend.Tree) error {
	rep := runner.New(opts, backup.NewRunID(opts.Now().UTC()))
	rep.Start(backup.PhaseCommit, int64(len(trees)), -1)
	defer rep.End()
	for _, t := range trees {
		m, err := Identify(ctx, t)
		if errors.Is(err, backup.ErrNotABackup) || errors.Is(err, ErrNotParity) {
			continue
		}
		if err != nil && !errors.Is(err, backup.ErrCorrupt) {
			return err
		}
		if err == nil && m.Set != set {
			continue
		}
		l, err := lock.Acquire(ctx, t, lock.Options{Op: "parity-remove", Host: opts.HostName(), Clock: opts.Now, Settle: opts.LockWait})
		if err != nil {
			return err
		}
		err = wipe(ctx, t)
		l.Release(context.WithoutCancel(ctx))
		if err != nil {
			return err
		}
		// Only if nothing else, such as the restore tool, is in there.
		_ = t.RemoveDir(ctx, lock.Dir)
		_ = t.RemoveDir(ctx, backup.MetaDir)
		rep.Add(1, 0, "")
	}
	return nil
}

// wipe deletes what a set keeps on a drive, the manifest last.
func wipe(ctx context.Context, t backend.Tree) error {
	var names []string
	err := t.List(ctx, parityDir+"/", func(i backend.Info) error {
		if !i.IsDir {
			names = append(names, i.Name)
		}
		return nil
	})
	if err != nil && !errors.Is(err, backend.ErrNotExist) {
		return err
	}
	names = append(names, backup.ReadmeName, backup.ManifestName)
	dirs := map[string]bool{}
	for _, n := range names {
		if err := t.Delete(ctx, n); err != nil && !errors.Is(err, backend.ErrNotExist) {
			return fmt.Errorf("delete %s: %w", n, err)
		}
		if d := path.Dir(n); d != parityDir && d != backup.MetaDir {
			dirs[d] = true
		}
	}
	for d := range dirs {
		_ = t.RemoveDir(ctx, d)
	}
	_ = t.RemoveDir(ctx, segmentDir)
	_ = t.RemoveDir(ctx, parityDir)
	return nil
}
