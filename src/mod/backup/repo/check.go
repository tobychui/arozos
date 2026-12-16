package repo

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"sort"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// CheckOptions tune Check.
type CheckOptions struct {
	// ReadData is the share of packs read in full, 0 to 1. Packs are picked
	// at random, so repeated checks cover the whole repository.
	ReadData float64
}

// maxProblems is how many problems of one kind a result lists.
const maxProblems = 100

// CheckResult describes the state of a repository.
type CheckResult struct {
	// Structural is false when the repository could not be unlocked: then
	// only object names were checked against their content.
	Structural bool `json:"structural"`

	Snapshots int   `json:"snapshots"`
	Trees     int   `json:"trees"`
	Blobs     int   `json:"blobs"`
	Packs     int   `json:"packs"`
	PacksRead int   `json:"packsRead"`
	BytesRead int64 `json:"bytesRead"`

	// Problems, each list capped at 100 entries.
	DamagedSnapshots []string `json:"damagedSnapshots,omitempty"` // cannot be read, or a tree below is unreadable
	MissingPacks     []string `json:"missingPacks,omitempty"`     // in the index, not in data/
	DamagedPacks     []string `json:"damagedPacks,omitempty"`     // wrong size, hash or content
	DamagedObjects   []string `json:"damagedObjects,omitempty"`   // keys, index files and snapshots that do not match their names
	MissingBlobs     int      `json:"missingBlobs"`               // named by a tree, in no index
	UnusedPacks      int      `json:"unusedPacks"`                // in data/, in no index: left by an interrupted run
	Errors           []string `json:"errors,omitempty"`           // other problems

	// Recovery is the state of the recovery records, nil without any. With
	// ReadData the same share of them is read too.
	Recovery *RecoveryInfo `json:"recovery,omitempty"`
}

// Clean reports whether no damage was found.
func (c *CheckResult) Clean() bool {
	return len(c.DamagedSnapshots) == 0 && len(c.MissingPacks) == 0 && len(c.DamagedPacks) == 0 &&
		len(c.DamagedObjects) == 0 && c.MissingBlobs == 0 && len(c.Errors) == 0 &&
		(c.Recovery == nil || len(c.Recovery.Damaged) == 0)
}

func addProblem(list *[]string, s string) {
	if len(*list) < maxProblems {
		*list = append(*list, s)
	}
}

// Check looks for damage. It takes no lock and changes nothing. An encrypted
// repository that is not unlocked is checked by object names only.
func (r *Repository) Check(ctx context.Context, opts *backup.Options, co CheckOptions) (*CheckResult, error) {
	rep := runner.New(opts, backup.NewRunID(opts.Now()))
	res := &CheckResult{}
	codec, _ := r.getCodec()
	res.Structural = codec != nil

	// Every content-addressed object outside data/ must match its name.
	rep.Start(backup.PhaseVerify, -1, -1)
	for _, dir := range []struct{ dir, ext string }{{keysDir, ".key"}, {indexDir, ".idx"}, {snapshotDir, ".snap"}} {
		var ids []pack.ID
		if err := r.listIDs(ctx, dir.dir, dir.ext, func(id pack.ID, _ backend.Info) error {
			ids = append(ids, id)
			return nil
		}); err != nil {
			return nil, err
		}
		for _, id := range ids {
			if err := r.hashObject(ctx, objectName(dir.dir, dir.ext, id), id); err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				addProblem(&res.DamagedObjects, objectName(dir.dir, dir.ext, id)+": "+err.Error())
			}
		}
	}
	inData := map[pack.ID]int64{}
	if err := r.listIDs(ctx, dataDir, ".pack", func(id pack.ID, i backend.Info) error {
		inData[id] = i.Size
		return nil
	}); err != nil {
		return nil, err
	}
	res.Packs = len(inData)

	var records map[pack.ID]pack.Record
	if res.Structural {
		if err := r.LoadIndex(ctx); err != nil {
			addProblem(&res.Errors, "the index cannot be read: "+err.Error())
		} else {
			for _, b := range r.IndexProblems() {
				addProblem(&res.Errors, b)
			}
			r.mu.Lock()
			idx := r.idx
			r.mu.Unlock()
			records = map[pack.ID]pack.Record{}
			for _, rec := range idx.Records() {
				records[rec.ID] = rec
				size, ok := inData[rec.ID]
				switch {
				case !ok:
					addProblem(&res.MissingPacks, rec.ID.String())
				case uint64(size) != rec.Size:
					addProblem(&res.DamagedPacks, fmt.Sprintf("%s: %d bytes, the index says %d", rec.ID, size, rec.Size))
				}
			}
			for id := range inData {
				if !idx.HasPack(id) {
					res.UnusedPacks++
				}
			}
			res.Blobs = idx.Len()
			if err := r.checkSnapshots(ctx, res); err != nil {
				return nil, err
			}
		}
	}

	// Read a share of the packs in full.
	var pick []pack.ID
	if co.ReadData > 0 {
		for id := range inData {
			if co.ReadData >= 1 || rand.Float64() < co.ReadData {
				pick = append(pick, id)
			}
		}
		sort.Slice(pick, func(i, j int) bool { return pick[i].String() < pick[j].String() })
	}
	var total int64
	for _, id := range pick {
		total += inData[id]
	}
	if err := r.checkRecovery(ctx, res, inData, co.ReadData); err != nil {
		return nil, err
	}
	rep.End()
	rep.Start(backup.PhaseVerify, int64(len(pick)), total)
	defer rep.End()
	for _, id := range pick {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var rec *pack.Record
		if records != nil {
			if found, ok := records[id]; ok {
				rec = &found
			}
		}
		if err := r.checkPack(ctx, codec, id, inData[id], rec); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			addProblem(&res.DamagedPacks, id.String()+": "+err.Error())
		}
		res.PacksRead++
		res.BytesRead += inData[id]
		rep.Add(1, inData[id], id.String())
	}
	return res, nil
}

// checkRecovery looks at the recovery records and reads a share of them.
func (r *Repository) checkRecovery(ctx context.Context, res *CheckResult, inData map[pack.ID]int64, share float64) error {
	if has, err := r.Protected(ctx); err != nil || !has {
		return err
	}
	cat, err := recovery.Load(ctx, r.store)
	if err != nil {
		return err
	}
	res.Recovery = recoveryInfo(cat, inData)
	if share <= 0 {
		return nil
	}
	// Anywhere, so that repeated checks read all of them in the end.
	bad, _, err := cat.VerifyShare(ctx, r.store, share, fmt.Sprintf("%02x", rand.IntN(256)))
	if err != nil {
		return err
	}
	for _, id := range bad {
		addProblem(&res.Recovery.Damaged, id.String())
	}
	return nil
}

// hashObject reads an object as a stream and checks it against its id.
func (r *Repository) hashObject(ctx context.Context, name string, id pack.ID) error {
	rc, err := r.store.Get(ctx, name, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	if _, err := io.Copy(h, backend.ContextReader(ctx, rc)); err != nil {
		return err
	}
	if pack.ID(h.Sum(nil)) != id {
		return fmt.Errorf("%w: its content does not match its name", backup.ErrCorrupt)
	}
	return nil
}

// checkSnapshots reads every snapshot and every tree below them, counting
// blobs a tree names that no index lists.
func (r *Repository) checkSnapshots(ctx context.Context, res *CheckResult) error {
	r.mu.Lock()
	idx := r.idx
	r.mu.Unlock()
	var names []string
	var ids []pack.ID
	if err := r.listIDs(ctx, snapshotDir, ".snap", func(id pack.ID, i backend.Info) error {
		names, ids = append(names, i.Name), append(ids, id)
		return nil
	}); err != nil {
		return err
	}
	seen := map[pack.ID]bool{}
	missing := map[pack.ID]bool{}
	var walk func(id pack.ID) error
	walk = func(id pack.ID) error {
		if seen[id] {
			return nil
		}
		seen[id] = true
		if err := ctx.Err(); err != nil {
			return err
		}
		t, err := r.LoadTree(ctx, id)
		if err != nil {
			return err
		}
		res.Trees++
		for i := range t.Nodes {
			n := &t.Nodes[i]
			switch n.Type {
			case TypeFile:
				for _, c := range n.Content {
					if !idx.Has(c) && !missing[c] {
						missing[c] = true
						res.MissingBlobs++
					}
				}
			case TypeDir:
				if err := walk(*n.Subtree); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for i, id := range ids {
		s, err := r.loadSnapshot(ctx, names[i], id)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			addProblem(&res.DamagedSnapshots, id.String()+": "+err.Error())
			continue
		}
		res.Snapshots++
		if err := walk(s.Tree); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			addProblem(&res.DamagedSnapshots, id.String()+": "+err.Error())
		}
	}
	return nil
}

// checkPack reads a pack in full: its hash must match its name and, when
// the key is known, every blob must open to its id and the header must
// match the index. The pack is streamed, so memory stays at one blob.
func (r *Repository) checkPack(ctx context.Context, codec *crypto.Codec, id pack.ID, size int64, rec *pack.Record) error {
	if size > pack.MaxPack || size < 4 {
		return errors.New("its size is not that of a pack")
	}
	name := objectName(dataDir, ".pack", id)
	var entries []pack.Entry
	if codec != nil {
		// The header first, by range, so the blobs can be checked in one pass.
		var err error
		if entries, err = r.packHeader(ctx, codec, id, size); err != nil {
			return err
		}
		if rec != nil {
			if len(rec.Entries) != len(entries) {
				return errors.New("its header does not match the index")
			}
			for i := range entries {
				if entries[i] != rec.Entries[i] {
					return errors.New("its header does not match the index")
				}
			}
		}
	}
	rc, err := r.store.Get(ctx, name, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	in := io.TeeReader(backend.ContextReader(ctx, rc), h)
	for _, e := range entries {
		box := make([]byte, e.Stored)
		if _, err := io.ReadFull(in, box); err != nil {
			return err
		}
		blob, err := codec.Open(box, r.maxBlob(e.Type))
		if err != nil {
			return fmt.Errorf("blob %s: %w", e.ID.Short(), err)
		}
		if len(blob) != int(e.Length) || pack.ID(codec.ID(blob)) != e.ID {
			return fmt.Errorf("blob %s does not match its id", e.ID.Short())
		}
	}
	n, err := io.Copy(io.Discard, io.LimitReader(in, size+1))
	if err != nil {
		return err
	}
	var read int64
	for _, e := range entries {
		read += int64(e.Stored)
	}
	if read+n != size {
		return fmt.Errorf("read %d bytes of %d", read+n, size)
	}
	if pack.ID(h.Sum(nil)) != id {
		return errors.New("its content does not match its name")
	}
	return nil
}

// getRange reads length bytes of an object from off.
func (r *Repository) getRange(ctx context.Context, name string, off, length int64) ([]byte, error) {
	rc, err := r.store.Get(ctx, name, off, length)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b := make([]byte, length)
	if _, err := io.ReadFull(rc, b); err != nil {
		return nil, err
	}
	return b, nil
}
