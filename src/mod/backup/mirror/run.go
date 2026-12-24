package mirror

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/backup/source"
)

// Status is how a run ended.
type Status string

// The statuses.
const (
	StatusOK       Status = "ok"       // everything was copied
	StatusErrors   Status = "errors"   // finished, but some files failed (see Errors)
	StatusStopped  Status = "stopped"  // a guard tripped and the decision was to cancel
	StatusFailed   Status = "failed"   // the run could not finish (see Error)
	StatusCanceled Status = "canceled" // the host canceled the context
	StatusDryRun   Status = "dryRun"   // nothing was changed; Counts are what a run would do
)

// Counts are what a run did.
type Counts struct {
	Copied       int64 `json:"copied"`       // new files copied
	Replaced     int64 `json:"replaced"`     // changed files copied again
	Repaired     int64 `json:"repaired"`     // damaged target copies copied again
	Removed      int64 `json:"removed"`      // files taken off the target
	Moved        int64 `json:"moved"`        // files moved on the target to follow a rename
	Adopted      int64 `json:"adopted"`      // files already on the target, now recorded
	Unchanged    int64 `json:"unchanged"`    // files that needed nothing
	KeptDeleted  int64 `json:"keptDeleted"`  // files gone from the source that the deletion policy keeps
	KeptVersions int64 `json:"keptVersions"` // old copies set aside next to the new ones
	Foreign      int64 `json:"foreign"`      // files no run put on a sync target, left alone
	Skipped      int64 `json:"skipped"`      // changes left out by a guard decision
	Failed       int64 `json:"failed"`       // files that could not be handled
	Links        int64 `json:"links"`        // symbolic links and special files, not copied
	DirsCreated  int64 `json:"dirsCreated"`
	DirsRemoved  int64 `json:"dirsRemoved"`
	Permissions  int64 `json:"permissions"` // files and folders that only got the source's permission bits
	BytesCopied  int64 `json:"bytesCopied"`
}

// FileError is one file a run could not handle.
type FileError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
	Err     string `json:"err,omitempty"`
}

// Result describes one run. It is also the run record stored on the target.
type Result struct {
	Run       string        `json:"run"`
	Status    Status        `json:"status"`
	Started   time.Time     `json:"started"`
	Finished  time.Time     `json:"finished"`
	Host      string        `json:"host"`
	Source    string        `json:"source,omitempty"`
	Mode      Mode          `json:"mode"`
	Order     string        `json:"order,omitempty"`     // how the target compares names: exact or folded
	Precision time.Duration `json:"precision,omitempty"` // how precisely the target keeps times
	Counts    Counts        `json:"counts"`
	Guard     guard.Report  `json:"guard"`
	Decision  string        `json:"decision,omitempty"`
	Errors    []FileError   `json:"errors,omitempty"` // the first 200 file errors
	Error     string        `json:"error,omitempty"`  // why the run failed
	// Protect is what bringing the recovery records up to date did.
	Protect *ProtectResult `json:"protect,omitempty"`
	// Partial is set when the run looked only at the paths of
	// RunOptions.Only.
	Partial bool `json:"partial,omitempty"`
}

// RunOptions tune one run.
type RunOptions struct {
	// DryRun plans the run and checks the guards without writing anything.
	DryRun bool
	// Source describes the source in the run record, such as its path.
	Source string
	// Limits for the safety guards; zero fields take the defaults.
	Limits guard.Limits
	// Only limits the run to these source paths and what is inside them,
	// for a mirror that follows changes as they happen. Every folder the
	// run passes still has its own files compared, but a folder that
	// both sides hold and no path is in or under keeps its hash list
	// entries without being read. Changes the caller did not name are
	// then missed until a run without Only, which must therefore follow
	// regularly. The run reads everything when the hash list is in
	// another order or an interrupted run left a journal, and Result
	// tells by Partial. Empty runs everything.
	Only []string
}

// probeTime is set on the probe object to learn the target's time precision.
var probeTime = time.Date(2001, 2, 3, 4, 5, 7, 123456789, time.UTC)

// probe learns, by writing a scratch object, whether the target ignores
// case and how precisely it keeps modification times. Backends can only
// guess these (a Linux machine cannot tell an exFAT USB disk from ext4 by
// its path), and a wrong guess about case could remove a file the run has
// just written.
func probe(ctx context.Context, tree backend.Tree) (scan.Order, time.Duration, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return false, 0, err
	}
	id := hex.EncodeToString(b[:])
	name := ScratchDir + "/probe-" + id
	if err := tree.Put(ctx, name, strings.NewReader("probe"), 5); err != nil {
		return false, 0, fmt.Errorf("the target cannot be written: %w", err)
	}
	defer tree.Delete(context.WithoutCancel(ctx), name)

	order := scan.Order(tree.Capabilities().CaseInsensitive)
	_, err := tree.Stat(ctx, ScratchDir+"/PROBE-"+strings.ToUpper(id))
	switch {
	case err == nil:
		order = scan.Folded
	case errors.Is(err, backend.ErrNotExist):
		order = scan.Exact
	}

	prec := tree.Capabilities().ModTimePrecision
	if err := tree.SetModTime(ctx, name, probeTime); err != nil {
		return order, 0, fmt.Errorf("the target cannot keep modification times: %w", err)
	}
	info, err := tree.Stat(ctx, name)
	if err != nil {
		return order, 0, err
	}
	d := info.ModTime.Sub(probeTime)
	if d < 0 {
		d = -d
	}
	for _, step := range []time.Duration{0, time.Microsecond, time.Millisecond, 10 * time.Millisecond, time.Second, 2 * time.Second} {
		if d <= step {
			return order, step, nil
		}
	}
	if d < time.Minute {
		return order, d.Round(time.Second) + time.Second, nil
	}
	if prec < 2*time.Second {
		prec = 2 * time.Second
	}
	return order, prec, nil
}

// openIndex reads the journal of an interrupted run and opens the hash
// list. With probed unset (a dry run, which may not write a probe) the
// order and precision come from the hash list, or else from the backend.
func (t *Target) openIndex(ctx context.Context, rep *runner.Reporter, order scan.Order, prec time.Duration, probed bool) (*index, scan.Order, time.Duration, io.Closer, error) {
	nop := io.NopCloser(nil)
	damaged := func(err error) {
		rep.Warning(HashListName, "the hash list is damaged, so files are hashed again: "+err.Error())
	}
	var lr *listReader
	var closer io.Closer = nop
	rc, err := t.tree.Get(ctx, HashListName, 0, -1)
	switch {
	case err == nil:
		lr, err = newListReader(rc, listFormat)
		if err != nil {
			rc.Close()
			damaged(err)
			lr = nil
		} else {
			closer = rc
		}
	case !errors.Is(err, backend.ErrNotExist):
		return nil, false, 0, nil, err
	}
	if !probed {
		caps := t.tree.Capabilities()
		order, prec = scan.Order(caps.CaseInsensitive), caps.ModTimePrecision
		if lr != nil {
			order, prec = lr.order, time.Duration(lr.header.Precision)
		}
	}
	ix := &index{order: order, warn: damaged}
	ix.journal = t.loadJournal(ctx, order, rep)
	if lr != nil {
		if lr.order == order {
			ix.cur = &cursor{r: lr, order: order}
		} else {
			// The target now compares names differently (it moved to
			// another file system): look entries up by key instead.
			ix.all = map[string]Entry{}
			for {
				e, err := lr.Next()
				if err != nil {
					if err != io.EOF {
						damaged(err)
					}
					break
				}
				ix.all[order.Key(e.Path)] = e
			}
			closer.Close()
			closer = nop
		}
	}
	return ix, order, prec, closer, nil
}

// loadJournal reads the entries interrupted runs saved. Damaged parts are
// skipped: the journal only saves work.
func (t *Target) loadJournal(ctx context.Context, order scan.Order, rep *runner.Reporter) map[string]Entry {
	var names []string
	_ = t.tree.List(ctx, JournalDir+"/", func(info backend.Info) error {
		names = append(names, info.Name)
		return nil
	})
	if len(names) == 0 {
		return nil
	}
	sort.Strings(names)
	out := map[string]Entry{}
	for _, name := range names {
		rc, err := t.tree.Get(ctx, name, 0, -1)
		if err != nil {
			continue
		}
		lr, err := newListReader(rc, journalFormat)
		for err == nil {
			var e Entry
			e, err = lr.Next()
			if err == nil {
				out[order.Key(e.Path)] = e
			}
		}
		rc.Close()
		if err != io.EOF {
			rep.Warning(name, "skipped a damaged journal part: "+err.Error())
		}
	}
	return out
}

// Run makes the target follow the source. It returns the run's result,
// also on error: ErrStoppedByGuard (nothing changed), lock.ErrLocked,
// ErrSourceUnavailable, ErrTargetFailing, a context error, or another
// error from the target.
func (t *Target) Run(ctx context.Context, src source.Source, opts *backup.Options, ro RunOptions) (*Result, error) {
	if opts == nil {
		opts = &backup.Options{}
	}
	start := opts.Now()
	res := &Result{
		Run:     backup.NewRunID(start),
		Started: start.UTC(),
		Host:    opts.HostName(),
		Source:  ro.Source,
		Mode:    t.settings.Mode,
		Guard:   guard.Report{},
	}
	rep := runner.New(opts, res.Run)
	rep.Info("mirror run started", "source", ro.Source, "mode", string(t.settings.Mode), "dryRun", ro.DryRun)
	elog := &errorLog{rep: rep, count: &res.Counts.Failed}
	recorded := false // a run record is only written while holding the lock

	end := func(status Status, err error) (*Result, error) {
		res.Finished = opts.Now().UTC()
		res.Status = status
		res.Errors = elog.list
		if err != nil {
			res.Error = err.Error()
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				res.Status = StatusCanceled
			}
		}
		if recorded {
			if werr := t.writeRun(context.WithoutCancel(ctx), res); werr != nil {
				rep.Warning(RunsDir, "could not write the run record: "+werr.Error())
			}
		}
		rep.Info("mirror run ended", "status", string(res.Status), "copied", res.Counts.Copied,
			"replaced", res.Counts.Replaced, "removed", res.Counts.Removed, "failed", res.Counts.Failed)
		return res, err
	}

	filter, err := scan.NewFilter(t.settings.Exclude)
	if err != nil {
		return end(StatusFailed, err)
	}

	var lk *lock.Lock
	order, prec := scan.Exact, time.Duration(0)
	if !ro.DryRun {
		lk, err = t.lock(ctx, opts, "mirror")
		if err != nil {
			return end(StatusFailed, err)
		}
		defer lk.Release(context.WithoutCancel(ctx))
		recorded = true
		if c, ok := t.tree.(backend.TempCleaner); ok {
			if _, err := c.CleanTemp(ctx, 24*time.Hour); err != nil && ctx.Err() == nil {
				rep.Warning("", "could not clean up after an earlier interrupted run: "+err.Error())
			}
		}
		order, prec, err = probe(ctx, t.tree)
		if err != nil {
			return end(StatusFailed, err)
		}
	}

	ix, order, prec, closer, err := t.openIndex(ctx, rep, order, prec, !ro.DryRun)
	if err != nil {
		return end(StatusFailed, err)
	}
	defer func() { closer.Close() }()
	res.Order, res.Precision = order.String(), prec

	// Entries of unchanged files go to a sorted spool on the local disk, so
	// a large tree never sits in memory.
	var spoolFile *os.File
	var spool *listWriter
	if ro.DryRun {
		spool, err = newListWriter(io.Discard, listHeader{Format: listFormat, Run: res.Run, Created: res.Started}, true, order)
	} else {
		spoolFile, err = os.CreateTemp(opts.TempDir(), "arozbackup-*.spool")
		if err == nil {
			defer func() {
				spoolFile.Close()
				os.Remove(spoolFile.Name())
			}()
			spool, err = newListWriter(spoolFile, listHeader{Format: listFormat, Run: res.Run, Created: res.Started}, true, order)
		}
	}
	if err != nil {
		return end(StatusFailed, fmt.Errorf("local temporary file: %w", err))
	}

	now := opts.Now()
	p := &planner{
		ctx: ctx, tree: t.tree, src: src, st: t.settings, filter: filter,
		order: order, prec: prec, now: now, ix: ix, spool: spool,
		rep: rep, log: elog, counts: &res.Counts,
		modes: runner.NewModes(t.tree, rep),
	}
	if len(ro.Only) > 0 && ix.cur != nil && len(ix.journal) == 0 {
		p.only = newOnlySet(ro.Only)
		res.Partial = p.only != nil
	}

	// Scan
	rep.Start(backup.PhaseScan, -1, -1)
	err = p.walkDir("", "", true, true, false)
	rep.End()
	if err != nil {
		return end(StatusFailed, err)
	}

	// Plan
	rep.Start(backup.PhasePlan, int64(len(p.acts)), -1)
	p.refine()
	rep.End()
	if err := ctx.Err(); err != nil {
		return end(StatusCanceled, err)
	}

	// Guard
	stats, samples := p.guardInput()
	res.Guard = guard.Check(stats, samples, ro.Limits)
	if ro.DryRun {
		res.Counts = p.planned()
		return end(StatusDryRun, nil)
	}
	if res.Guard.Tripped() {
		rep.Start(backup.PhaseGuard, -1, -1)
		for _, f := range res.Guard.Findings {
			rep.Warning("", f.Message)
		}
		d := opts.Ask(ctx, res.Guard)
		rep.End()
		res.Decision = d.String()
		switch d {
		case guard.Apply:
		case guard.Skip:
			res.Counts.Skipped += p.skip(res.Guard)
		default:
			if err := ctx.Err(); err != nil {
				return end(StatusCanceled, err)
			}
			return end(StatusStopped, backup.ErrStoppedByGuard)
		}
	}

	// Apply
	if err := spool.Close(); err != nil {
		return end(StatusFailed, fmt.Errorf("local temporary file: %w", err))
	}
	a := &applier{
		ctx: ctx, tree: t.tree, src: src, st: t.settings, runID: res.Run, now: now,
		order: order, prec: prec, limiter: runner.NewLimiter(opts.Limit), rep: rep,
		log: elog, counts: &res.Counts, lk: lk, modes: p.modes,
		journal: &journal{ctx: ctx, tree: t.tree, runID: res.Run, order: order},
	}
	if err := a.run(p.acts); err != nil {
		if jerr := a.journal.flush(); jerr != nil {
			rep.Warning(JournalDir, "could not save the journal: "+jerr.Error())
		}
		return end(StatusFailed, err)
	}

	// Verify
	a.verify()
	if err := ctx.Err(); err != nil {
		_ = a.journal.flush()
		return end(StatusCanceled, err)
	}

	// Commit. The old hash list is not read any more: close it first,
	// since servers that lock open files (SMB) refuse to replace it.
	closer.Close()
	closer = io.NopCloser(nil)
	rep.Start(backup.PhaseCommit, -1, -1)
	err = t.commit(ctx, a, spoolFile, res, now)
	rep.End()
	if err != nil {
		return end(StatusFailed, err)
	}
	// The copies are safe by now, so nothing that goes wrong with the
	// recovery records fails the run.
	if res.Protect, err = t.protect(ctx, opts, lk, rep, a.limiter); err != nil {
		rep.Warning("", "the recovery records could not be brought up to date: "+err.Error())
	}
	status := StatusOK
	if res.Counts.Failed > 0 {
		status = StatusErrors
	}
	return end(status, nil)
}

// commit writes the new hash list, then tidies up: the journal, expired
// recycle folders, old run records.
func (t *Target) commit(ctx context.Context, a *applier, spoolFile *os.File, res *Result, now time.Time) error {
	if err := a.lk.Check(); err != nil {
		return err
	}
	if _, err := spoolFile.Seek(0, io.SeekStart); err != nil {
		return err
	}
	spool, err := newListReader(spoolFile, listFormat)
	if err != nil {
		return fmt.Errorf("local temporary file: %w", err)
	}
	var results []Entry
	for _, e := range a.results {
		if e.Path != "" {
			results = append(results, e)
		}
	}
	order := a.order
	sort.SliceStable(results, func(i, j int) bool { return order.Compare(results[i].Path, results[j].Path) < 0 })

	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := writeMerged(pw, spool, results, order, a.prec, res.Run, now)
		pw.CloseWithError(err)
		done <- err
	}()
	err = t.tree.Put(ctx, HashListName, pr, -1)
	pr.CloseWithError(errors.New("hash list upload ended"))
	if werr := <-done; err == nil && werr != nil {
		err = werr
	}
	if err != nil {
		return fmt.Errorf("write the hash list: %w", err)
	}

	// The hash list now holds everything the journal saved.
	var journal []string
	_ = t.tree.List(ctx, JournalDir+"/", func(info backend.Info) error {
		journal = append(journal, info.Name)
		return nil
	})
	for _, name := range journal {
		if err := t.tree.Delete(ctx, name); err != nil {
			a.rep.Warning(name, "could not remove a journal part: "+err.Error())
		}
	}
	t.cleanScratch(ctx, res.Run)
	if err := t.purgeRecycle(ctx, now, res.Run); err != nil {
		a.rep.Warning(RecycleDir, "could not empty expired recycle folders: "+err.Error())
	}
	if err := t.pruneRuns(ctx); err != nil {
		a.rep.Warning(RunsDir, "could not remove old run records: "+err.Error())
	}
	return nil
}

// writeMerged writes the hash list: the spooled entries of unchanged files
// merged with this run's results, both sorted.
func writeMerged(w io.Writer, spool *listReader, results []Entry, order scan.Order, prec time.Duration, run string, now time.Time) error {
	lw, err := newListWriter(w, listHeader{Format: listFormat, Run: run, Created: now.UTC(), Precision: int64(prec)}, true, order)
	if err != nil {
		return err
	}
	next, err := spool.Next()
	more := err == nil
	if err != nil && err != io.EOF {
		return err
	}
	i := 0
	for more || i < len(results) {
		var e Entry
		switch {
		case !more:
			e = results[i]
			i++
		case i >= len(results):
			e = next
			next, err = spool.Next()
		default:
			switch c := order.Compare(next.Path, results[i].Path); {
			case c < 0:
				e = next
				next, err = spool.Next()
			case c > 0:
				e = results[i]
				i++
			default: // a result replaces what was carried
				e = results[i]
				i++
				next, err = spool.Next()
			}
		}
		if more && err != nil {
			if err != io.EOF {
				return err
			}
			more, err = false, nil
		}
		// Two results for one path keep the last.
		for i < len(results) && order.Compare(results[i].Path, e.Path) == 0 {
			e = results[i]
			i++
		}
		if err := lw.Add(e); err != nil {
			return err
		}
	}
	return lw.Close()
}

// cleanScratch removes what interrupted runs left in the scratch folder.
// Their files have been copied again by now.
func (t *Target) cleanScratch(ctx context.Context, current string) {
	entries, err := t.tree.ReadDir(ctx, ScratchDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir && !strings.Contains(e.Name, current) {
			_ = t.tree.Delete(ctx, e.Name)
		}
	}
}

// purgeRecycle removes recycle folders older than the settings allow.
func (t *Target) purgeRecycle(ctx context.Context, now time.Time, current string) error {
	entries, err := t.tree.ReadDir(ctx, RecycleDir)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil
		}
		return err
	}
	keep := time.Duration(t.settings.RecycleDays) * 24 * time.Hour
	for _, e := range entries {
		id := e.Name[len(RecycleDir)+1:]
		if !e.IsDir || id == current {
			continue
		}
		when, err := backup.RunTime(id)
		if err != nil || now.Sub(when) < keep {
			continue
		}
		if err := removeTree(ctx, t.tree, e.Name); err != nil {
			return err
		}
	}
	return nil
}
