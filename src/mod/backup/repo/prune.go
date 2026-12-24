package repo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// DefaultDelay is how long removed snapshots and unused packs stay before a
// prune deletes them.
const DefaultDelay = 7 * 24 * time.Hour

// PruneOptions tune Prune.
type PruneOptions struct {
	// Delay before removed snapshots and unused packs are deleted; 0 takes
	// DefaultDelay. Tests use a negative value for "at once".
	Delay time.Duration
	// Repack copies the used blobs out of packs with at least this share
	// of unused bytes, so the rest can go; 0 takes 0.5, above 1 turns it
	// off.
	Repack float64
	// DryRun reports what would happen and changes nothing.
	DryRun bool
}

// PruneResult counts what a prune did.
type PruneResult struct {
	Snapshots        int   `json:"snapshots"`        // snapshots kept
	Blobs            int   `json:"blobs"`            // blobs those need
	PacksMarked      int   `json:"packsMarked"`      // packs found unused this time
	BytesMarked      int64 `json:"bytesMarked"`      //
	PacksRepacked    int   `json:"packsRepacked"`    // mostly unused packs whose used blobs were copied
	PacksDeleted     int   `json:"packsDeleted"`     // packs deleted after the delay
	BytesDeleted     int64 `json:"bytesDeleted"`     //
	SnapshotsDeleted int   `json:"snapshotsDeleted"` // removed snapshots deleted after the delay
	IndexFiles       int   `json:"indexFiles"`       // index files replaced
}

type packList struct {
	Packs []pack.ID `json:"packs"`
}

// Prune frees the space of snapshots removed more than the delay ago. It
// never deletes a pack that a snapshot needs, removed snapshots still in
// the trash included, and stops before deleting anything when a snapshot
// cannot be read in full.
func (r *Repository) Prune(ctx context.Context, opts *backup.Options, po PruneOptions) (*PruneResult, error) {
	codec, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	if po.Delay == 0 {
		po.Delay = DefaultDelay
	}
	if po.Repack == 0 {
		po.Repack = 0.5
	}
	now := opts.Now()
	run := backup.NewRunID(now)
	rep := runner.New(opts, run)
	l, err := r.lock(ctx, opts, "prune")
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))
	if err := r.LoadIndex(ctx); err != nil {
		return nil, fmt.Errorf("the backup's index cannot be read: %w", err)
	}
	if bad := r.IndexProblems(); len(bad) > 0 {
		return nil, fmt.Errorf("%w: %s; repair the backup before freeing space", backup.ErrCorrupt, bad[0])
	}
	r.mu.Lock()
	idx := r.idx
	r.mu.Unlock()

	rep.Start(backup.PhaseScan, -1, -1)
	live, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	// Snapshots leaves out damaged ones. Their data must not go: a repair
	// may bring them back.
	if n, err := r.CountSnapshots(ctx); err != nil {
		return nil, err
	} else if n != len(live) {
		return nil, fmt.Errorf("%w: %d snapshots cannot be read; repair the backup before freeing space", backup.ErrCorrupt, n-len(live))
	}
	runs, err := r.trashRuns(ctx)
	if err != nil {
		return nil, err
	}
	expired := map[string]bool{}
	marked := map[pack.ID]string{} // pack -> trash run that listed it
	keepSnaps := map[pack.ID]string{}
	for _, s := range live {
		keepSnaps[s.ID] = ""
	}
	for name, tr := range runs {
		t, err := backup.RunTime(name)
		if err != nil {
			continue
		}
		if po.Delay < 0 || !t.Add(po.Delay).After(now) {
			expired[name] = true
		}
		if tr.packsList != "" {
			var pl packList
			data, err := r.getNamedBox(ctx, tr.packsList)
			if err == nil {
				err = json.Unmarshal(data, &pl)
			}
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				// The packs it named are found unused again below and wait
				// for the delay once more.
				rep.Warning("", "a list of unused data is damaged, so the space is freed later: "+err.Error())
				pl.Packs = nil
			}
			for _, id := range pl.Packs {
				if prev, ok := marked[id]; !ok || prev > name {
					marked[id] = name
				}
			}
		}
		if !expired[name] {
			for id, sname := range tr.snapshots {
				keepSnaps[id] = sname
			}
		}
	}
	// Every blob a kept snapshot needs. Any snapshot that cannot be read in
	// full stops the prune: deleting on partial knowledge loses data.
	used := map[pack.ID]bool{}
	for id, trashName := range keepSnaps {
		name := objectName(snapshotDir, ".snap", id)
		if trashName != "" {
			name = trashName
		}
		s, err := r.loadSnapshot(ctx, name, id)
		if err != nil {
			return nil, fmt.Errorf("snapshot %s cannot be read, so nothing was deleted: %w", id.Short(), err)
		}
		if err := r.markUsed(ctx, s.Tree, used); err != nil {
			return nil, fmt.Errorf("snapshot %s cannot be read in full, so nothing was deleted: %w", id.Short(), err)
		}
	}
	res := &PruneResult{Snapshots: len(keepSnaps), Blobs: len(used)}
	inData := map[pack.ID]int64{}
	if err := r.listIDs(ctx, dataDir, ".pack", func(id pack.ID, i backend.Info) error {
		inData[id] = i.Size
		return nil
	}); err != nil {
		return nil, err
	}
	rep.End()

	// How many packs hold each needed blob: a pack may go while every needed
	// blob in it has another copy, such as a pack whose blobs were copied
	// out by an earlier prune.
	copies := map[pack.ID]int{}
	ids := make([]pack.ID, 0, len(inData))
	for id := range inData {
		ids = append(ids, id)
		if rec, ok := idx.Pack(id); ok {
			for _, e := range rec.Entries {
				if used[e.ID] {
					copies[e.ID]++
				}
			}
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })
	var toDelete []pack.ID
	deleting := map[pack.ID]bool{}
	for _, id := range ids {
		listedBy, isMarked := marked[id]
		if !isMarked || !expired[listedBy] {
			continue
		}
		rec, _ := idx.Pack(id)
		ok := true
		for _, e := range rec.Entries {
			if used[e.ID] && copies[e.ID] <= 1 {
				ok = false
				break
			}
		}
		if !ok {
			continue
		}
		for _, e := range rec.Entries {
			if used[e.ID] {
				copies[e.ID]--
			}
		}
		toDelete = append(toDelete, id)
		deleting[id] = true
		res.BytesDeleted += inData[id]
	}
	// The packs that stay: unused ones are listed for a later prune, mostly
	// unused ones are repacked.
	var newlyUnused []pack.ID
	var repack []pack.Record
	for _, id := range ids {
		if deleting[id] {
			continue
		}
		if _, isMarked := marked[id]; isMarked {
			continue
		}
		rec, indexed := idx.Pack(id)
		usedBytes, totalBytes := int64(0), int64(0)
		for _, e := range rec.Entries {
			totalBytes += int64(e.Stored)
			if used[e.ID] {
				usedBytes += int64(e.Stored)
			}
		}
		switch {
		case !indexed || usedBytes == 0:
			newlyUnused = append(newlyUnused, id)
			res.BytesMarked += inData[id]
		case float64(totalBytes-usedBytes) >= po.Repack*float64(totalBytes):
			repack = append(repack, rec)
		}
	}
	sort.Slice(toDelete, func(i, j int) bool { return toDelete[i].String() < toDelete[j].String() })
	res.PacksDeleted, res.PacksMarked, res.PacksRepacked = len(toDelete), len(newlyUnused), len(repack)
	for _, tr := range runs {
		if expired[tr.run] {
			res.SnapshotsDeleted += len(tr.snapshots)
		}
	}
	if po.DryRun {
		return res, nil
	}

	// Recovery records follow the packs: new ones are covered, and those
	// about to go are taken out. Nothing that goes wrong with them fails the
	// prune; the next run mends records that were left behind.
	var protect *protector
	has, protectErr := r.Protected(ctx)
	if has {
		protect, protectErr = r.newProtector(ctx, 0, runner.NewLimiter(opts.Limit))
	}

	rep.Start(backup.PhaseApply, -1, -1)
	// Copy the used blobs out of mostly unused packs. The old packs then
	// count as newly unused.
	if len(repack) > 0 {
		p := newPacker(ctx, r, codec, idx, runner.NewLimiter(opts.Limit), 1)
		p.protect = protect
		for _, rec := range repack {
			if err := r.repackOne(ctx, p, rec, used); err != nil {
				p.finish(false)
				return nil, fmt.Errorf("pack %s could not be copied: %w", rec.ID.Short(), err)
			}
			newlyUnused = append(newlyUnused, rec.ID)
			res.BytesMarked += int64(rec.Size)
		}
		if err := p.finish(true); err != nil {
			return nil, err
		}
		if p.protectErr != nil {
			protectErr = p.protectErr
		}
	}
	if len(newlyUnused) > 0 {
		sort.Slice(newlyUnused, func(i, j int) bool { return newlyUnused[i].String() < newlyUnused[j].String() })
		data, err := json.Marshal(packList{Packs: newlyUnused})
		if err != nil {
			return nil, err
		}
		if err := r.putNamedBox(ctx, trashDir+run+"/packs", data); err != nil {
			return nil, err
		}
	}
	if err := l.Check(); err != nil {
		return nil, err
	}

	// One index file for every pack that stays, then the old ones go.
	gone := map[pack.ID]bool{}
	for _, id := range toDelete {
		gone[id] = true
	}
	r.mu.Lock()
	files := len(r.idxFiles)
	r.mu.Unlock()
	if len(gone) > 0 || files > 8 || len(repack) > 0 {
		idx.Remove(gone)
		if res.IndexFiles, err = r.compactIndex(ctx, idx); err != nil {
			return nil, err
		}
	}
	if protect != nil && protectErr == nil {
		if protectErr = protect.forget(ctx, toDelete, inData); protectErr == nil {
			protectErr = protect.finish(ctx)
		}
	}
	if protectErr != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		rep.Warning("", "the recovery records could not be brought up to date: "+protectErr.Error())
	}
	// Removed snapshots go before their packs, so a crash in between never
	// leaves a snapshot in the trash whose data is gone.
	for _, tr := range runs {
		if !expired[tr.run] {
			continue
		}
		for _, name := range tr.snapshots {
			if err := r.store.Delete(ctx, name); err != nil {
				return nil, err
			}
		}
	}
	for _, id := range toDelete {
		if err := l.Check(); err != nil {
			return nil, err
		}
		if err := r.store.Delete(ctx, objectName(dataDir, ".pack", id)); err != nil {
			return nil, err
		}
	}
	for _, tr := range runs {
		if expired[tr.run] && tr.packsList != "" {
			if err := r.store.Delete(ctx, tr.packsList); err != nil {
				return nil, err
			}
		}
	}
	rep.End()
	return res, nil
}

// markUsed adds a tree and everything below it to used.
func (r *Repository) markUsed(ctx context.Context, id pack.ID, used map[pack.ID]bool) error {
	if used[id] {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	t, err := r.LoadTree(ctx, id)
	if err != nil {
		return err
	}
	used[id] = true
	for i := range t.Nodes {
		n := &t.Nodes[i]
		switch n.Type {
		case TypeFile:
			for _, c := range n.Content {
				used[c] = true
			}
		case TypeDir:
			if err := r.markUsed(ctx, *n.Subtree, used); err != nil {
				return err
			}
		}
	}
	return nil
}

// repackOne copies the used blobs of a pack into new packs. The boxes are
// copied as they are, after checking that each opens to its id.
func (r *Repository) repackOne(ctx context.Context, p *packer, rec pack.Record, used map[pack.ID]bool) error {
	rc, err := r.store.Get(ctx, objectName(dataDir, ".pack", rec.ID), 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	for _, e := range rec.Entries {
		box := make([]byte, e.Stored)
		if _, err := io.ReadFull(rc, box); err != nil {
			return err
		}
		if !used[e.ID] {
			continue
		}
		p.mu.Lock()
		dup := p.reserved[e.ID]
		p.reserved[e.ID] = true
		p.mu.Unlock()
		if dup {
			continue
		}
		data, err := p.codec.Open(box, r.maxBlob(e.Type))
		if err != nil {
			return err
		}
		if pack.ID(p.codec.ID(data)) != e.ID || len(data) != int(e.Length) {
			return errors.New("a blob does not match its id")
		}
		p.addBox(e.Type, e.ID, int(e.Length), box)
		if err := p.failed(); err != nil {
			return err
		}
	}
	return nil
}
