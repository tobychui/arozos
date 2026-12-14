package repo

import (
	"context"
	"fmt"
	"sort"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// rebuildBatch is how many packs one rebuilt index file lists.
const rebuildBatch = 10000

// RebuildResult counts what RebuildIndex did.
type RebuildResult struct {
	Packs        int      `json:"packs"`        // packs indexed
	Blobs        int      `json:"blobs"`        //
	Damaged      []string `json:"damaged"`      // packs whose header cannot be read; left as they are
	IndexWritten int      `json:"indexWritten"` // new index files
	IndexRemoved int      `json:"indexRemoved"` // old index files removed
}

// RebuildIndex reads the header of every pack and replaces the index files
// with what they say. It repairs a damaged or lost index; packs whose own
// header is damaged are reported and left alone, so a later repair of the
// disk can still recover them.
func (r *Repository) RebuildIndex(ctx context.Context, opts *backup.Options) (*RebuildResult, error) {
	codec, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	rep := runner.New(opts, backup.NewRunID(opts.Now()))
	l, err := r.lock(ctx, opts, "rebuild index")
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))

	var old []pack.ID
	if err := r.listIDs(ctx, indexDir, ".idx", func(id pack.ID, _ backend.Info) error {
		old = append(old, id)
		return nil
	}); err != nil {
		return nil, err
	}
	sizes := map[pack.ID]int64{}
	var ids []pack.ID
	var total int64
	if err := r.listIDs(ctx, dataDir, ".pack", func(id pack.ID, i backend.Info) error {
		sizes[id] = i.Size
		ids = append(ids, id)
		total += i.Size
		return nil
	}); err != nil {
		return nil, err
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })

	res := &RebuildResult{}
	rep.Start(backup.PhaseVerify, int64(len(ids)), total)
	var recs []pack.Record
	written := map[pack.ID]bool{}
	flush := func() error {
		if len(recs) == 0 {
			return nil
		}
		id, err := r.writeIndex(ctx, recs)
		if err != nil {
			return err
		}
		written[id] = true
		res.IndexWritten++
		recs = recs[:0]
		return nil
	}
	for _, id := range ids {
		if err := l.Check(); err != nil {
			return nil, err
		}
		entries, err := r.packHeader(ctx, codec, id, sizes[id])
		rep.Add(1, sizes[id], id.String())
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			res.Damaged = append(res.Damaged, fmt.Sprintf("%s: %v", id, err))
			continue
		}
		recs = append(recs, pack.Record{ID: id, Size: uint64(sizes[id]), Entries: entries})
		res.Packs++
		res.Blobs += len(entries)
		if len(recs) >= rebuildBatch {
			if err := flush(); err != nil {
				return nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, err
	}
	rep.End()
	for _, id := range old {
		if written[id] {
			continue
		}
		if err := r.store.Delete(ctx, objectName(indexDir, ".idx", id)); err != nil {
			return nil, err
		}
		res.IndexRemoved++
	}
	if err := r.LoadIndex(ctx); err != nil {
		return nil, err
	}
	return res, nil
}

// packHeader reads and checks the header of a pack.
func (r *Repository) packHeader(ctx context.Context, codec *crypto.Codec, id pack.ID, size int64) ([]pack.Entry, error) {
	if size > pack.MaxPack || size < 4 {
		return nil, fmt.Errorf("%w: its size is not that of a pack", backup.ErrCorrupt)
	}
	name := objectName(dataDir, ".pack", id)
	tb, err := r.getRange(ctx, name, size-4, 4)
	if err != nil {
		return nil, err
	}
	hl, err := pack.HeaderLength(tb, size)
	if err != nil {
		return nil, err
	}
	hb, err := r.getRange(ctx, name, size-4-hl, hl)
	if err != nil {
		return nil, err
	}
	hdata, err := codec.Open(hb, pack.MaxHeader)
	if err != nil {
		return nil, fmt.Errorf("header: %w", err)
	}
	entries, err := pack.DecodeHeader(hdata)
	if err != nil {
		return nil, err
	}
	if err := pack.Check(entries, hl, size); err != nil {
		return nil, err
	}
	return entries, nil
}
