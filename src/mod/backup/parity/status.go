package parity

import (
	"context"
	"fmt"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
)

// driveScan is what a data drive holds now.
type driveScan struct {
	files map[string]backend.Info
	prec  time.Duration
	// unread are the folders that could not be listed, with the reason.
	// What the set knows about the files in them still counts.
	unread map[string]error
}

// scanDrive lists the files of a data drive the set protects: everything
// but its .arozbackup folder and what the exclude patterns leave out. A
// folder that cannot be listed is noted and passed over.
func (s *Set) scanDrive(ctx context.Context, d *Drive) (*driveScan, error) {
	ds := &driveScan{files: map[string]backend.Info{}, prec: d.Tree.Capabilities().ModTimePrecision, unread: map[string]error{}}
	if err := s.scanDir(ctx, d.Tree, "", ds); err != nil {
		return nil, err
	}
	if len(ds.unread) > 0 {
		// Not when the drive itself is gone.
		if _, err := d.Tree.ReadDir(ctx, ""); err != nil {
			return nil, err
		}
	}
	return ds, nil
}

func (s *Set) scanDir(ctx context.Context, t backend.Tree, dir string, ds *driveScan) error {
	entries, err := t.ReadDir(ctx, dir)
	if cerr := ctx.Err(); cerr != nil {
		return cerr
	}
	if err != nil {
		if dir == "" {
			return err
		}
		ds.unread[dir] = err
		return nil
	}
	for _, e := range entries {
		// A name the content file cannot hold would make it unreadable.
		if inMeta(e.Name) || s.filter.Excluded(e.Name, e.IsDir) || backend.ValidName(e.Name) != nil {
			continue
		}
		if !e.IsDir {
			ds.files[e.Name] = e
			continue
		}
		if err := s.scanDir(ctx, t, e.Name, ds); err != nil {
			return err
		}
	}
	return nil
}

// unreadable returns the folder above p that could not be listed, so that
// nothing is known about p.
func (ds *driveScan) unreadable(p string) (string, bool) {
	if len(ds.unread) == 0 {
		return "", false
	}
	for i := strings.LastIndexByte(p, '/'); i > 0; i = strings.LastIndexByte(p[:i], '/') {
		if _, ok := ds.unread[p[:i]]; ok {
			return p[:i], true
		}
	}
	return "", false
}

// same reports whether a protected file is still there as the sync read
// it: same size and modification time.
func (ds *driveScan) same(f *File) bool {
	info, ok := ds.files[f.Path]
	return ok && info.Size == f.Size && sameTime(info.ModTime, f.ModTime, ds.prec)
}

// sameTime compares modification times with the drive's precision; on
// drives that keep a second or worse (FAT), exactly one hour off also
// counts, since FAT keeps local time.
func sameTime(a, b time.Time, prec time.Duration) bool {
	d := a.Sub(b).Abs()
	if d <= prec {
		return true
	}
	return prec >= time.Second && (d-time.Hour).Abs() <= prec
}

// changes compares a drive with the content file.
type changes struct {
	added, changed, removed []string
	bytes                   int64 // of added and changed files
}

func (s *Set) changesOf(d *Drive, ds *driveScan) changes {
	var ch changes
	for p, f := range s.content.byPath[d.Index] {
		info, ok := ds.files[p]
		_, hidden := ds.unreadable(p)
		switch {
		case hidden:
		case !ok:
			ch.removed = append(ch.removed, p)
		case f.Hash == "" || !ds.same(f):
			ch.changed = append(ch.changed, p)
			ch.bytes += info.Size
		}
	}
	for p, info := range ds.files {
		if s.content.file(d.Index, p) == nil {
			ch.added = append(ch.added, p)
			ch.bytes += info.Size
		}
	}
	return ch
}

// Status is the state of a set.
type Status struct {
	Set        string
	Generation int64
	// Synced is when the last sync finished; zero before the first.
	Synced    time.Time
	BlockSize int
	// Positions is the number of stripes the parity covers, and
	// ParityBytes the space it takes on each parity drive.
	Positions   int64
	ParityBytes int64
	// NextParityBytes is about the space the parity takes after a sync of
	// the files as they are now.
	NextParityBytes int64
	Drives          []DriveStatus
	// Files and Bytes are what the last sync protected.
	Files int64
	Bytes int64
	// Added, Changed and Removed count the files that differ from the last
	// sync on the drives at hand, and ChangedBytes the size of the added
	// and changed ones: none of it is protected until the next sync.
	Added, Changed, Removed int
	ChangedBytes            int64
	// Dirty counts the stripes whose parity is not to be trusted.
	Dirty int64
	// Bad counts the blocks a scrub found damaged and no fix repaired yet.
	Bad int64
	// Scrubbed is when the last full round of scrubs ended.
	Scrubbed time.Time
}

// DriveStatus is the state of one drive.
type DriveStatus struct {
	Role    Role
	Index   int
	Label   string
	Present bool
	ID      string
	// Files and Bytes are what the last sync protected on a data drive.
	Files int64
	Bytes int64
	// Added, Changed and Removed count the files of a data drive that
	// differ from the last sync, and ChangedBytes the size of the added and
	// changed ones.
	Added, Changed, Removed int
	ChangedBytes            int64
	// Unfinished: a rebuild of the drive was interrupted.
	Unfinished bool
	// OldContent: the drive's copy of the content file is older or
	// missing; the next sync writes it again.
	OldContent bool
	// Unreadable is why a present data drive could not be listed.
	Unreadable string
}

// Status scans the data drives at hand and compares them with the content
// file. It changes nothing.
func (s *Set) Status(ctx context.Context) (*Status, error) {
	c := s.content
	st := &Status{
		Set: c.Set, Generation: c.Generation, Synced: c.Synced, BlockSize: c.BlockSize,
		Positions: c.Positions, ParityBytes: s.parityBytes(), Dirty: c.dirty.clip(c.Positions).total(),
	}
	var next int64
	perDrive := map[int][2]int64{}
	for _, f := range c.files {
		st.Files++
		st.Bytes += f.Size
		v := perDrive[f.Drive]
		perDrive[f.Drive] = [2]int64{v[0] + 1, v[1] + f.Size}
	}
	for _, d := range s.Drives() {
		ds := DriveStatus{Role: d.Role, Index: d.Index, Label: d.Label, Present: d.Tree != nil, ID: d.ID, OldContent: d.Tree != nil && s.stale[d], Unfinished: s.unfinished[d]}
		if d.Role == RoleData {
			ds.Files, ds.Bytes = perDrive[d.Index][0], perDrive[d.Index][1]
			if d.Tree != nil {
				scan, err := s.scanDrive(ctx, d)
				if err != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					ds.Unreadable = err.Error()
				} else {
					ch := s.changesOf(d, scan)
					ds.Added, ds.Changed, ds.Removed, ds.ChangedBytes = len(ch.added), len(ch.changed), len(ch.removed), ch.bytes
					st.Added += ds.Added
					st.Changed += ds.Changed
					st.Removed += ds.Removed
					st.ChangedBytes += ds.ChangedBytes
					next = max(next, s.nextPositions(d, scan))
				}
			}
			if d.Tree == nil || ds.Unreadable != "" {
				next = max(next, c.end(d.Index))
			}
		}
		st.Drives = append(st.Drives, ds)
	}
	st.NextParityBytes = s.parityBytesOf(next)
	sc := s.loadScrub(ctx)
	st.Scrubbed = sc.Completed
	for _, b := range sc.Bad {
		st.Bad += normalize(b.X).total()
	}
	return st, nil
}

// end is one more than the highest position a data drive uses.
func (c *Content) end(d int) int64 {
	var n int64
	for _, p := range c.pieces[d] {
		n = max(n, p.End())
	}
	return n
}

// nextPositions is how many positions a data drive needs for the files it
// holds now: files that did not change keep theirs, the others fill the
// gaps first.
func (s *Set) nextPositions(d *Drive, ds *driveScan) int64 {
	var blocks, keptEnd int64
	for p, f := range s.content.byPath[d.Index] {
		if _, hidden := ds.unreadable(p); hidden {
			for _, e := range f.Extents {
				blocks += e.Count
				keptEnd = max(keptEnd, e.End())
			}
		}
	}
	for p, info := range ds.files {
		blocks += blocksOf(info.Size, s.block())
		if f := s.content.file(d.Index, p); f != nil && f.Hash != "" && ds.same(f) {
			for _, e := range f.Extents {
				keptEnd = max(keptEnd, e.End())
			}
		}
	}
	return max(blocks, keptEnd)
}

// parityBytes is the size of the parity on one parity drive.
func (s *Set) parityBytes() int64 { return s.parityBytesOf(s.content.Positions) }

// parityBytesOf is the size of the parity of so many positions.
func (s *Set) parityBytesOf(positions int64) int64 {
	c := s.content
	size := func(blocks int64) int64 {
		m := segMeta{blocks: int(blocks), lanes: c.lanes(), blockSize: c.BlockSize}
		return m.size()
	}
	full, rest := positions/int64(c.SegmentBlocks), positions%int64(c.SegmentBlocks)
	n := full * size(int64(c.SegmentBlocks))
	if rest > 0 {
		n += size(rest)
	}
	return n
}

// requireAll fails unless every drive of the set is at hand and whole.
func (s *Set) requireAll() error {
	if m := s.missing(); len(m) > 0 {
		return fmt.Errorf("%w: %s is not connected", ErrMissingDrive, m[0].Name())
	}
	for _, d := range s.Drives() {
		if s.unfinished[d] {
			return fmt.Errorf("%w: %s; run the rebuild again", ErrUnfinished, d.Name())
		}
	}
	return nil
}
