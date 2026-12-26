package recovery

import (
	"context"
	"errors"
	"fmt"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

// Reasons an object could not be repaired. Compare with errors.Is.
var (
	// ErrNotCovered: no record covers the object.
	ErrNotCovered = errors.New("no recovery record covers it")
	// ErrBeyondRepair: too many blocks that belong together are damaged.
	ErrBeyondRepair = errors.New("more is damaged than the recovery records can rebuild")
)

// Repairer repairs objects from the records of a location.
type Repairer struct {
	s    backend.Store
	cat  *Catalog
	lim  *runner.Limiter
	last *Record // objects of one record are often repaired together
}

// NewRepairer returns a Repairer that writes at most at lim's rate.
func NewRepairer(s backend.Store, cat *Catalog, lim *runner.Limiter) *Repairer {
	return &Repairer{s: s, cat: cat, lim: lim}
}

func (p *Repairer) record(ctx context.Context, id ID) (*Record, error) {
	if p.last != nil && p.last.ID == id {
		return p.last, nil
	}
	r, err := Read(ctx, p.s, id)
	if err == nil {
		p.last = r
	}
	return r, err
}

// Repair rebuilds an object, given the segments it was covered by in order.
// It reads the object itself to find the damaged blocks, so it also works
// for an object that turns out to be whole. The object is replaced only by
// one with the right SHA-256.
func (p *Repairer) Repair(ctx context.Context, segs []Segment) error {
	if len(segs) == 0 {
		return ErrNotCovered
	}
	for _, s := range segs {
		if !p.cat.Covers(s.Key()) {
			return ErrNotCovered
		}
	}
	first := segs[0]
	err := Rewrite(ctx, p.s, first.Name, first.Size, first.Hash, func(ctx context.Context, off int64) ([]Patch, int64, error) {
		for _, s := range segs {
			if s.Offset == off {
				patches, err := p.segment(ctx, s)
				return patches, off + s.Length, err
			}
		}
		return nil, 0, ErrNotCovered
	}, p.lim)
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// segment rebuilds the damaged blocks of one segment.
func (p *Repairer) segment(ctx context.Context, s Segment) ([]Patch, error) {
	err := error(ErrNotCovered)
	for _, id := range p.cat.Find(s.Key()) {
		r, rerr := p.record(ctx, id)
		if rerr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			err = fmt.Errorf("recovery record %s: %w", id.Short(), rerr)
			continue
		}
		i := r.Find(s)
		if i < 0 {
			continue
		}
		patches, lost, rerr := r.Rebuild(ctx, p.s, i)
		if rerr != nil {
			return nil, rerr
		}
		if lost == 0 {
			return patches, nil
		}
		err = fmt.Errorf("%w (%d blocks of %s)", ErrBeyondRepair, lost, s.Name)
	}
	return nil, err
}

// FixManifest writes a missing or damaged manifest again from its second
// copy. It reports whether it did; without a good copy nothing happens.
func FixManifest(ctx context.Context, s backend.Store) (bool, error) {
	_, err := backup.ReadManifest(ctx, s)
	if !errors.Is(err, backup.ErrCorrupt) && !errors.Is(err, backup.ErrNotABackup) {
		return false, nil // it is fine, or it cannot be read for another reason
	}
	return RestoreCopy(ctx, s, backup.ManifestName, ValidManifest)
}

// ValidManifest reports whether data is a manifest this version reads.
func ValidManifest(data []byte) bool {
	_, err := backup.ParseManifest(data)
	return err == nil
}
