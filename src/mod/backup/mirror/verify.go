package mirror

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

// VerifyOptions tune Verify.
type VerifyOptions struct {
	// Mark records damaged copies in the hash list, so the next run copies
	// them again from the source. It takes the target's lock, so the target
	// must be writable.
	Mark bool
}

// maxListed is how many paths a VerifyResult lists per problem.
const maxListed = 1000

// VerifyResult is what Verify found.
type VerifyResult struct {
	HashList bool  `json:"hashList"` // false: no run has finished on this target yet
	Files    int64 `json:"files"`    // files the hash list names
	Bytes    int64 `json:"bytes"`    // bytes read and hashed
	OK       int64 `json:"ok"`       // files whose content matched

	// Damaged files have the recorded size and time but other content: the
	// disk corrupted them. DamagedCount is the total; the list stops at 1000.
	Damaged      []string `json:"damaged,omitempty"`
	DamagedCount int64    `json:"damagedCount"`
	// Changed files differ in size or time: something other than a backup
	// run changed them.
	Changed      []string `json:"changed,omitempty"`
	ChangedCount int64    `json:"changedCount"`
	// Missing files are gone from the target.
	Missing      []string `json:"missing,omitempty"`
	MissingCount int64    `json:"missingCount"`
	// Unhashed files have no recorded hash to compare with.
	Unhashed int64 `json:"unhashed"`
	// Marked is how many damaged files Mark recorded.
	Marked int64 `json:"marked"`
	// Errors are files that could not be read at all.
	Errors []FileError `json:"errors,omitempty"`
}

// Clean reports whether every file checked out.
func (v *VerifyResult) Clean() bool {
	return v.DamagedCount == 0 && v.ChangedCount == 0 && v.MissingCount == 0 && len(v.Errors) == 0
}

func listUpTo(list *[]string, count *int64, p string) {
	*count++
	if len(*list) < maxListed {
		*list = append(*list, p)
	}
}

// Verify reads every file the hash list names and compares it with the
// recorded size, time and hash. It needs nothing but the target, so it works
// long after the source is gone.
func (t *Target) Verify(ctx context.Context, opts *backup.Options, vo VerifyOptions) (*VerifyResult, error) {
	if opts == nil {
		opts = &backup.Options{}
	}
	if vo.Mark {
		l, err := t.lock(ctx, opts, "verify")
		if err != nil {
			return nil, err
		}
		defer l.Release(context.WithoutCancel(ctx))
	}
	rep := runner.New(opts, "verify")
	res := &VerifyResult{}
	rc, err := t.tree.Get(ctx, HashListName, 0, -1)
	if errors.Is(err, backend.ErrNotExist) {
		return res, nil
	}
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	lr, err := newListReader(rc, listFormat)
	if err != nil {
		return nil, err
	}
	res.HashList = true
	prec := time.Duration(lr.header.Precision)
	damaged := map[string]bool{}

	rep.Start(backup.PhaseVerify, -1, -1)
	defer rep.End()
	for {
		e, err := lr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return res, err
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}
		res.Files++
		info, err := t.tree.Stat(ctx, e.Path)
		switch {
		case errors.Is(err, backend.ErrNotExist):
			listUpTo(&res.Missing, &res.MissingCount, e.Path)
			continue
		case err != nil:
			res.Errors = append(res.Errors, FileError{Path: e.Path, Message: "could not be checked", Err: err.Error()})
			continue
		case info.IsDir || info.Size != e.Size || !sameTime(info.ModTime, e.ModTime, prec):
			listUpTo(&res.Changed, &res.ChangedCount, e.Path)
			continue
		case e.Hash == "":
			res.Unhashed++
			continue
		}
		h, err := hashTarget(ctx, t.tree, e.Path, rep)
		res.Bytes += e.Size
		if err != nil && ctx.Err() != nil {
			return res, ctx.Err()
		}
		if err != nil || h != e.Hash {
			// A read error on a file that exists is a damaged sector.
			listUpTo(&res.Damaged, &res.DamagedCount, e.Path)
			damaged[lr.order.Key(e.Path)] = true
			if err != nil {
				res.Errors = append(res.Errors, FileError{Path: e.Path, Message: "could not be read", Err: err.Error()})
			}
			continue
		}
		res.OK++
		rep.Add(1, 0, e.Path)
	}

	if vo.Mark && len(damaged) > 0 {
		rc.Close() // a server that locks open files refuses to replace it
		n, err := t.markDamaged(ctx, damaged)
		res.Marked = n
		if err != nil {
			return res, fmt.Errorf("record the damaged files: %w", err)
		}
	}
	return res, nil
}

// markDamaged rewrites the hash list with the Damaged flag set on the files
// whose key maps to true, and taken off those whose key maps to false. It
// returns how many files it set it on.
func (t *Target) markDamaged(ctx context.Context, keys map[string]bool) (int64, error) {
	rc, err := t.tree.Get(ctx, HashListName, 0, -1)
	if err != nil {
		return 0, err
	}
	// The old list is closed as soon as it is read, before the new one
	// replaces it: servers that lock open files (SMB) refuse otherwise.
	var once sync.Once
	closeOld := func() { once.Do(func() { rc.Close() }) }
	defer closeOld()
	lr, err := newListReader(rc, listFormat)
	if err != nil {
		return 0, err
	}
	var marked int64
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		h := lr.header
		lw, err := newListWriter(pw, listHeader{Format: listFormat, Run: h.Run, Created: h.Created, Precision: h.Precision}, true, lr.order)
		for err == nil {
			var e Entry
			e, err = lr.Next()
			if err != nil {
				break
			}
			if flag, ok := keys[lr.order.Key(e.Path)]; ok {
				e.Damaged = flag
				if flag {
					marked++
				}
			}
			err = lw.Add(e)
		}
		if err == io.EOF {
			err = lw.Close()
		}
		closeOld()
		pw.CloseWithError(err)
		done <- err
	}()
	err = t.tree.Put(ctx, HashListName, pr, -1)
	pr.CloseWithError(errors.New("hash list upload ended"))
	if werr := <-done; err == nil {
		err = werr
	}
	return marked, err
}

// RecycleRun is one folder of the recycle area.
type RecycleRun struct {
	Run     string    `json:"run"`
	Time    time.Time `json:"time"`    // when that run started
	Expires time.Time `json:"expires"` // when a later run empties it
	Files   int64     `json:"files"`
	Bytes   int64     `json:"bytes"`
}

// RecycleRuns lists the recycle area, newest first.
func (t *Target) RecycleRuns(ctx context.Context) ([]RecycleRun, error) {
	entries, err := t.tree.ReadDir(ctx, RecycleDir)
	if errors.Is(err, backend.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	backend.SortInfos(entries)
	var out []RecycleRun
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		id := strings.TrimPrefix(e.Name, RecycleDir+"/")
		when, err := backup.RunTime(id)
		if !e.IsDir || err != nil {
			continue
		}
		r := RecycleRun{Run: id, Time: when, Expires: when.Add(time.Duration(t.settings.RecycleDays) * 24 * time.Hour)}
		err = backend.Walk(ctx, t.tree, e.Name, func(info backend.Info) error {
			if !info.IsDir {
				r.Files++
				r.Bytes += info.Size
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// RecycleFiles calls fn for every file in one run's recycle folder, with
// its original path as the Name.
func (t *Target) RecycleFiles(ctx context.Context, run string, fn func(backend.Info) error) error {
	if !backup.ValidRunID(run) {
		return fmt.Errorf("%q is not a run id", run)
	}
	dir := RecycleDir + "/" + run
	return backend.Walk(ctx, t.tree, dir, func(info backend.Info) error {
		if info.IsDir {
			return nil
		}
		info.Name = strings.TrimPrefix(info.Name, dir+"/")
		return fn(info)
	})
}

// RestoreOptions tune RecycleRestore.
type RestoreOptions struct {
	// Paths limits the restore to these files and folders (original paths).
	// Empty restores the whole run.
	Paths []string
	// Overwrite replaces files that already exist in the destination;
	// otherwise they are skipped.
	Overwrite bool
}

// RestoreResult is what a restore did.
type RestoreResult struct {
	Restored int64       `json:"restored"`
	Skipped  int64       `json:"skipped"` // already in the destination
	Bytes    int64       `json:"bytes"`
	Errors   []FileError `json:"errors,omitempty"`
}

// RecycleRestore copies files out of one run's recycle folder into dst,
// under their original paths. The recycle area is left as it was.
func (t *Target) RecycleRestore(ctx context.Context, run string, dst backend.Tree, ro RestoreOptions, opts *backup.Options) (*RestoreResult, error) {
	rep := runner.New(opts, "restore")
	res := &RestoreResult{}
	wanted := func(p string) bool {
		if len(ro.Paths) == 0 {
			return true
		}
		for _, w := range ro.Paths {
			w = strings.Trim(w, "/")
			if p == w || strings.HasPrefix(p, w+"/") || w == "" {
				return true
			}
		}
		return false
	}
	var files []backend.Info
	err := t.RecycleFiles(ctx, run, func(info backend.Info) error {
		if wanted(info.Name) {
			files = append(files, info)
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil, fmt.Errorf("the recycle area has no run %s", run)
		}
		return nil, err
	}
	var bytes int64
	for _, f := range files {
		bytes += f.Size
	}
	rep.Start(backup.PhaseApply, int64(len(files)), bytes)
	defer rep.End()
	modes := runner.NewModes(dst, rep)
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		if !ro.Overwrite {
			if _, err := dst.Stat(ctx, f.Name); !errors.Is(err, backend.ErrNotExist) {
				res.Skipped++
				continue
			}
		}
		if err := copyBetween(ctx, t.tree, RecycleDir+"/"+run+"/"+f.Name, dst, f.Name, f.Size, f.ModTime); err != nil {
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			res.Errors = append(res.Errors, FileError{Path: f.Name, Message: "could not be restored", Err: err.Error()})
			rep.FileError(f.Name, "could not be restored", err)
			continue
		}
		modes.Set(ctx, f.Name, perms.ForCopy(f.Mode, false))
		res.Restored++
		res.Bytes += f.Size
		rep.Add(1, f.Size, f.Name)
	}
	return res, nil
}

func copyBetween(ctx context.Context, from backend.Tree, name string, to backend.Tree, dst string, size int64, mtime time.Time) error {
	rc, err := from.Get(ctx, name, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	if err := to.Put(ctx, dst, rc, size); err != nil {
		return err
	}
	return to.SetModTime(ctx, dst, mtime)
}
