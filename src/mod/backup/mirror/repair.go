package mirror

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/source"
)

// RepairOptions tune Repair.
type RepairOptions struct {
	// Share of the data to read in search of damage. 1 reads everything.
	// Less than 1 is a scrub: it goes on where the last one stopped, so
	// repeated runs read the whole target slice by slice. 0 only looks for
	// missing files.
	Share float64
	// From is another copy of the files, such as a second mirror of the
	// same source.
	From backend.Tree
	// Source is the folder that is backed up. A file is taken from it only
	// if it is still the one that was copied.
	Source source.Source
}

// RepairResult describes what a repair found and did. Lists stop at 1000
// entries; the counts do not.
type RepairResult struct {
	HashList  bool  `json:"hashList"` // false: no run has finished on this target yet
	Files     int64 `json:"files"`
	FilesRead int64 `json:"filesRead"`
	BytesRead int64 `json:"bytesRead"`
	// RoundDone is set when this run read the last part of the target.
	RoundDone bool `json:"roundDone"`

	Damaged int64 `json:"damaged"` // files found damaged or missing
	Rebuilt int64 `json:"rebuilt"` // of those, repaired from the recovery records
	Fetched int64 `json:"fetched"` // of those, copied from the other copy
	Copied  int64 `json:"copied"`  // of those, copied from the source
	// Lost files are still damaged or missing. The next run copies them
	// again if the source has them.
	Lost      []string `json:"lost,omitempty"`
	LostCount int64    `json:"lostCount"`
	// Changed files have another time than a run gave them, so something
	// else changed them. They are left alone.
	Changed      []string `json:"changed,omitempty"`
	ChangedCount int64    `json:"changedCount"`

	Objects        []string `json:"objects,omitempty"` // settings and hash list written again from their second copies
	RecordsRenewed int      `json:"recordsRenewed"`    // damaged recovery records made again
	Problems       []string `json:"problems,omitempty"`

	Recovery *RecoveryInfo `json:"recovery,omitempty"`
}

// Clean reports whether everything is in order now, damage that was
// repaired included.
func (r *RepairResult) Clean() bool { return r.LostCount == 0 && len(r.Problems) == 0 }

// Found reports whether something was damaged.
func (r *RepairResult) Found() bool {
	return r.Damaged > 0 || len(r.Objects) > 0 || r.RecordsRenewed > 0
}

func validSettings(data []byte) bool {
	_, err := parseSettings(data)
	return err == nil
}

// FixSettings writes the settings of a mirror again from their second copy
// when they are missing or damaged, which keeps Open from opening it. It
// reports whether it did.
func FixSettings(ctx context.Context, tree backend.Tree) (bool, error) {
	_, err := readSettings(ctx, tree)
	if !errors.Is(err, backup.ErrCorrupt) {
		return false, nil
	}
	return recovery.RestoreCopy(ctx, tree, SettingsName, validSettings)
}

// repairRun is one Repair.
type repairRun struct {
	t    *Target
	ro   RepairOptions
	opts *backup.Options
	lk   *lock.Lock
	rep  *runner.Reporter
	lim  *runner.Limiter
	mode *runner.Modes
	list *localList
	cat  *recovery.Catalog
	res  *RepairResult

	bad   []Entry         // damaged and missing files
	gone  map[string]bool // of those, the missing ones
	flags map[string]bool // changes to the Damaged flags of the hash list
	scrub recovery.Scrub
}

// Repair finds damage and repairs what it can: from the recovery records,
// then from ro.From, then from ro.Source. Files it cannot repair are marked,
// so the next run copies them again.
func (t *Target) Repair(ctx context.Context, opts *backup.Options, ro RepairOptions) (*RepairResult, error) {
	if opts == nil {
		opts = &backup.Options{}
	}
	lk, err := t.lock(ctx, opts, "repair")
	if err != nil {
		return nil, err
	}
	defer lk.Release(context.WithoutCancel(ctx))
	p := &repairRun{
		t: t, ro: ro, opts: opts, lk: lk, res: &RepairResult{}, gone: map[string]bool{}, flags: map[string]bool{},
		rep: runner.New(opts, backup.NewRunID(opts.Now())), lim: runner.NewLimiter(opts.Limit),
	}
	p.mode = runner.NewModes(t.tree, p.rep)
	if p.cat, err = recovery.Load(ctx, t.tree); err != nil {
		return nil, err
	}
	if err := p.hashList(ctx); err != nil || p.list == nil {
		return p.res, err
	}
	defer p.list.Close()
	for _, step := range []func(context.Context) error{p.find, p.repair, p.mark, p.renew} {
		if err := lk.Check(); err != nil {
			return nil, err
		}
		if err := step(ctx); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
	}
	return p.res, nil
}

// hashList opens the hash list, after repairing it if need be.
func (p *repairRun) hashList(ctx context.Context) error {
	var err error
	if p.list, err = p.t.fetchList(ctx, p.opts); err == nil {
		p.res.HashList = true
		return nil
	}
	missing := errors.Is(err, backend.ErrNotExist)
	if !missing && !errors.Is(err, backup.ErrCorrupt) {
		return err
	}
	// Try the copy before it takes the place of the damaged list.
	copyName := recovery.CopyName(HashListName)
	if cerr := p.copyIsGood(ctx, copyName); cerr != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !missing {
			p.res.HashList = true
			p.res.Problems = append(p.res.Problems,
				"the hash list is damaged and there is no second copy of it; the next run reads every file again and makes a new one")
		}
		return nil
	}
	if err := recovery.CopyObject(ctx, p.t.tree, copyName, HashListName); err != nil {
		return err
	}
	p.res.HashList = true
	p.res.Objects = append(p.res.Objects, HashListName)
	p.list, err = p.t.fetchList(ctx, p.opts)
	return err
}

func (p *repairRun) copyIsGood(ctx context.Context, name string) error {
	rc, err := p.t.tree.Get(ctx, name, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	lr, err := newListReader(backend.ContextReader(ctx, rc), listFormat)
	for err == nil {
		_, err = lr.Next()
	}
	if err == io.EOF {
		return nil
	}
	return err
}

// alive returns an error when the target does not answer any more, so that
// a lost connection is never taken for damage.
func (p *repairRun) alive(ctx context.Context) error {
	if _, err := backup.ReadManifest(ctx, p.t.tree); err != nil {
		return fmt.Errorf("the target cannot be read, so the repair stopped: %w", err)
	}
	return nil
}

func (p *repairRun) addBad(e Entry, gone bool) {
	p.bad = append(p.bad, e)
	p.gone[e.Path] = gone
	p.res.Damaged++
}

// find looks for damaged and missing files.
func (p *repairRun) find(ctx context.Context) error {
	var total int64
	if err := p.list.each(ctx, func(e Entry) error {
		total += e.Size
		p.res.Files++
		return nil
	}); err != nil {
		return err
	}
	p.scrub = recovery.LoadScrub(ctx, p.t.tree)
	order, from, quota := p.list.order, p.scrub.Next, max(1, int64(p.ro.Share*float64(total)))
	if p.ro.Share >= 1 {
		from, quota = "", total
	}
	if from == "" || p.scrub.Started.IsZero() {
		p.scrub.Started = p.opts.Now().UTC()
	}
	p.rep.Start(backup.PhaseVerify, p.res.Files, -1)
	defer p.rep.End()
	reading := p.ro.Share > 0
	last := from
	err := p.list.each(ctx, func(e Entry) error {
		if err := p.lk.Check(); err != nil {
			return err
		}
		defer p.rep.Add(1, 0, e.Path)
		info, err := p.t.tree.Stat(ctx, e.Path)
		switch {
		case errors.Is(err, backend.ErrNotExist):
			p.addBad(e, true)
			return nil
		case ctx.Err() != nil:
			return ctx.Err()
		case err != nil:
			if err := p.alive(ctx); err != nil {
				return err
			}
			p.addBad(e, false)
			return nil
		case info.IsDir || !sameTime(info.ModTime, e.ModTime, p.list.prec):
			listUpTo(&p.res.Changed, &p.res.ChangedCount, e.Path)
			return nil
		case info.Size != e.Size:
			// Whatever writes to a file sets its time, so this is a disk that
			// lost the end of it.
			p.addBad(e, false)
			return nil
		}
		if !reading || e.Hash == "" || (from != "" && order.Compare(e.Path, from) <= 0) {
			if e.Damaged {
				p.addBad(e, false) // found earlier, and not copied again since
			}
			return nil
		}
		if p.ro.Share < 1 && p.res.BytesRead >= quota {
			reading = false
			if e.Damaged {
				p.addBad(e, false)
			}
			return nil
		}
		last = e.Path
		h, err := hashTarget(ctx, p.t.tree, e.Path, p.rep)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		p.res.FilesRead++
		p.res.BytesRead += e.Size
		if err == nil && h == e.Hash {
			if e.Damaged {
				p.flags[order.Key(e.Path)] = false
			}
			return nil
		}
		if err != nil {
			if err := p.alive(ctx); err != nil {
				return err
			}
		}
		p.addBad(e, false)
		return nil
	})
	if err != nil {
		return err
	}
	p.res.RoundDone = p.ro.Share > 0 && reading
	p.scrub.Next = last
	return nil
}

// repair repairs the files that were found.
func (p *repairRun) repair(ctx context.Context) error {
	if len(p.bad) == 0 {
		return nil
	}
	p.rep.Start(backup.PhaseRepair, int64(len(p.bad)), -1)
	defer p.rep.End()
	fix := recovery.NewRepairer(p.t.tree, p.cat, p.lim)
	rebuild := func(ctx context.Context, e Entry) error { return fix.Repair(ctx, segments(e)) }
	// One repaired file can be what another one needs, so the records get
	// another try as long as anything was repaired.
	if err := p.pass(ctx, rebuild, &p.res.Rebuilt, true); err != nil {
		return err
	}
	before := len(p.bad)
	if p.ro.From != nil {
		if err := p.pass(ctx, p.fetch, &p.res.Fetched, false); err != nil {
			return err
		}
	}
	if p.ro.Source != nil {
		if err := p.pass(ctx, p.copy, &p.res.Copied, false); err != nil {
			return err
		}
	}
	if len(p.bad) < before {
		return p.pass(ctx, rebuild, &p.res.Rebuilt, true)
	}
	return nil
}

// pass tries to repair every file that is still damaged.
func (p *repairRun) pass(ctx context.Context, fix func(context.Context, Entry) error, count *int64, again bool) error {
	for progress := true; progress && len(p.bad) > 0; {
		progress = false
		var left []Entry
		for _, e := range p.bad {
			if err := p.lk.Check(); err != nil {
				return err
			}
			err := fix(ctx, e)
			if err == nil {
				err = p.t.tree.SetModTime(ctx, e.Path, e.ModTime)
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				p.rep.Info("a damaged file could not be repaired", "path", e.Path, "err", err)
				left = append(left, e)
				continue
			}
			*count++
			progress = again
			if e.Damaged {
				p.flags[p.list.order.Key(e.Path)] = false
			}
			p.rep.Add(1, e.Size, e.Path)
		}
		p.bad = left
	}
	return nil
}

func (e Entry) sum() (h [32]byte, err error) {
	b, err := hex.DecodeString(e.Hash)
	if err != nil || len(b) != len(h) {
		return h, errors.New("the hash list has no hash of this file")
	}
	return [32]byte(b), nil
}

// fetch takes a file from the other copy.
func (p *repairRun) fetch(ctx context.Context, e Entry) error {
	h, err := e.sum()
	if err != nil {
		return err
	}
	st, err := p.ro.From.Stat(ctx, e.Path)
	if err != nil {
		return err
	}
	if st.IsDir || st.Size != e.Size {
		return errBadFile
	}
	rc, err := p.ro.From.Get(ctx, e.Path, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	return p.store(ctx, e, h, rc, st.Mode)
}

// store puts a good copy in place. One that was missing has no permission
// bits to keep, so it gets those of the copy.
func (p *repairRun) store(ctx context.Context, e Entry, h [32]byte, r io.Reader, mode fs.FileMode) error {
	if err := recovery.CopyFrom(ctx, p.t.tree, e.Path, e.Size, h, r, p.lim); err != nil {
		return err
	}
	p.mode.Set(ctx, e.Path, perms.ForCopy(mode, false))
	return nil
}

// copy takes a file from the source.
func (p *repairRun) copy(ctx context.Context, e Entry) error {
	h, err := e.sum()
	if err != nil {
		return err
	}
	st, err := p.ro.Source.Stat(ctx, e.Path)
	if err != nil {
		return err
	}
	if st.Kind != source.KindFile || st.Size != e.Size {
		return errBadFile
	}
	rc, err := p.ro.Source.Open(ctx, e.Path)
	if err != nil {
		return err
	}
	defer rc.Close()
	return p.store(ctx, e, h, rc, st.Mode)
}

// mark notes in the hash list which files are still damaged. A missing one
// needs no mark: the next run sees that it is missing.
func (p *repairRun) mark(ctx context.Context) error {
	for _, e := range p.bad {
		listUpTo(&p.res.Lost, &p.res.LostCount, e.Path)
		if !p.gone[e.Path] && !e.Damaged {
			p.flags[p.list.order.Key(e.Path)] = true
		}
	}
	if len(p.flags) == 0 {
		return nil
	}
	if _, err := p.t.markDamaged(ctx, p.flags); err != nil {
		return fmt.Errorf("record the damaged files: %w", err)
	}
	return nil
}

// renew checks the recovery records themselves, makes damaged ones again
// and notes how far a scrub has come.
func (p *repairRun) renew(ctx context.Context) error {
	k := p.t.newKeeper(p.list, p.cat, p.lk, p.rep, p.lim)
	damaged := append([]recovery.ID(nil), p.cat.Damaged...)
	if p.ro.Share > 0 {
		worse, next, err := p.cat.VerifyShare(ctx, p.t.tree, p.ro.Share, p.scrub.NextRecord)
		if err != nil {
			return err
		}
		if len(worse) > 0 {
			if err := p.alive(ctx); err != nil {
				return err
			}
		}
		for _, id := range worse {
			k.drop(id)
		}
		damaged = append(damaged, worse...)
		p.scrub.NextRecord = next
	}
	if p.t.settings.Recovery > 0 {
		pr, err := k.run(ctx)
		if err != nil {
			return fmt.Errorf("the recovery records could not be brought up to date: %w", err)
		}
		p.res.RecordsRenewed = len(damaged)
		// A scrub that has not read them yet may hear of damaged files here.
		known := map[string]bool{}
		for _, e := range p.bad {
			known[e.Path] = true
		}
		for _, f := range pr.Damaged {
			if !known[f] {
				p.res.Damaged++
				listUpTo(&p.res.Lost, &p.res.LostCount, f)
			}
		}
		if p.res.Recovery, err = recoveryInfo(ctx, p.list, p.cat); err != nil {
			return err
		}
	} else if len(damaged) > 0 {
		p.res.Problems = append(p.res.Problems, fmt.Sprintf("%d recovery records are damaged, and the job makes no new ones", len(damaged)))
	}
	if p.ro.Share <= 0 {
		return nil
	}
	if p.res.RoundDone {
		p.scrub = recovery.Scrub{Completed: p.opts.Now().UTC(), NextRecord: p.scrub.NextRecord}
	}
	return p.scrub.Save(ctx, p.t.tree)
}
