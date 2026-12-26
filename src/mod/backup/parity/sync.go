package parity

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"slices"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/scan"
)

// FileRef names a file of a data drive.
type FileRef struct {
	Drive int    `json:"drive"`
	Path  string `json:"path"`
}

// DamageError is ErrDamaged with the file a sync found.
type DamageError struct {
	File     FileRef
	Position int64
}

func (e *DamageError) Error() string {
	return fmt.Sprintf("%v: %s on data drive %d no longer matches the last sync at block %d; run a fix first", ErrDamaged, e.File.Path, e.File.Drive+1, e.Position)
}

func (e *DamageError) Unwrap() error { return ErrDamaged }

// SyncResult is what a sync did.
type SyncResult struct {
	RunID      string
	Started    time.Time
	Finished   time.Time
	Generation int64
	// Files and Bytes are what is protected now.
	Files int64
	Bytes int64
	// Added, Changed and Removed count the files since the last sync.
	Added, Changed, Removed int
	// Stripes counts the stripes computed, Segments the segments written.
	Stripes  int64
	Segments int
	// Unstable lists files that changed while the sync read them; they are
	// protected by the next sync.
	Unstable []FileRef
	// Unreadable lists folders that could not be listed. The files in them
	// keep the protection they had; new ones are not protected.
	Unreadable []FileRef
	// NothingToDo: nothing changed since the last sync.
	NothingToDo bool
}

// fileHash is the running SHA-256 of a file the sync reads block by block.
type fileHash struct {
	h    hash.Hash
	next int64
}

// SyncOptions tune SyncWith.
type SyncOptions struct {
	// AcceptDamage goes on over a file that no longer matches the last sync
	// though its size and date did not change. The file is listed as
	// unstable, and the next sync protects it as it is then: for damage a
	// fix cannot repair.
	AcceptDamage bool
	// Exclude, when set, replaces the set's exclude patterns. Files they
	// leave out lose their protection with this sync.
	Exclude *[]string
	// Check sees what the sync is about to do before it writes anything;
	// an error stops the sync. After a sync the files it removed from the
	// set cannot be brought back, so a host looks here for an alarming
	// number of them.
	Check func(*SyncPlan) error
}

// SyncPlan is what a sync is about to do.
type SyncPlan struct {
	// Files is what the last sync protected.
	Files int64
	// Changes since then. Removed leaves out files that are still there
	// but excluded now.
	Changes *Changes
	// ParityBytes is the space the parity takes on each parity drive now,
	// NextParityBytes after this sync.
	ParityBytes     int64
	NextParityBytes int64
}

// Sync is SyncWith with the default options.
func (s *Set) Sync(ctx context.Context) (*SyncResult, error) {
	return s.SyncWith(ctx, SyncOptions{})
}

// SyncWith brings the parity up to date with the data drives. Every drive
// of the set must be at hand. Files that did not change keep their
// positions, so only the stripes of added, changed and removed files are
// computed again (FORMAT.md 6.3.5).
func (s *Set) SyncWith(ctx context.Context, so SyncOptions) (*SyncResult, error) {
	if err := s.requireAll(); err != nil {
		return nil, err
	}
	now := s.opts.Now().UTC()
	res := &SyncResult{RunID: backup.NewRunID(now), Started: now}
	rep := runner.New(s.opts, res.RunID)
	locks, err := s.lockAll(ctx, "parity-sync")
	if err != nil {
		return nil, err
	}
	defer unlockAll(locks)
	old := s.content
	newExclude := false
	if so.Exclude != nil && !slices.Equal(*so.Exclude, old.Exclude) {
		filter, err := scan.NewFilter(*so.Exclude)
		if err != nil {
			return nil, err
		}
		was := s.filter
		s.filter, newExclude = filter, true
		defer func() {
			if s.content == old {
				s.filter = was
			}
		}()
	}

	rep.Start(backup.PhaseScan, -1, -1)
	scans := map[int]*driveScan{}
	for _, d := range s.dataDrives() {
		ds, err := s.scanDrive(ctx, d)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", d.Name(), err)
		}
		scans[d.Index] = ds
		rep.Add(int64(len(ds.files)), 0, "")
		for dir, why := range ds.unread {
			res.Unreadable = append(res.Unreadable, FileRef{d.Index, dir})
			s.opts.Log().Warn("a folder could not be read", "run", res.RunID, "drive", d.Name(), "path", dir, "err", why)
		}
	}
	sortRefs(res.Unreadable)
	for _, r := range res.Unreadable {
		rep.Warning(r.Path, "this folder could not be read, so new and changed files in it are not protected: "+scans[r.Drive].unread[r.Path].Error())
	}
	rep.End()

	rep.Start(backup.PhasePlan, -1, -1)
	nh := old.header
	nh.Generation++
	nh.Dirty = nil
	if newExclude {
		nh.Exclude = slices.Clone(*so.Exclude)
		if err := nh.validate(); err != nil {
			return nil, err
		}
	}
	nc := newContent(nh)
	var recompute []Extent
	fresh := map[*File]bool{}
	for _, d := range s.dataDrives() {
		ds := scans[d.Index]
		var used []Extent
		var todo []*File
		for p, f := range old.byPath[d.Index] {
			info, there := ds.files[p]
			_, hidden := ds.unreadable(p)
			hidden = hidden && !s.filter.Covers(p)
			if hidden || f.Hash != "" && ds.same(f) {
				kept := *f
				if err := nc.add(&kept); err != nil {
					return nil, err
				}
				used = append(used, f.Extents...)
				continue
			}
			recompute = append(recompute, f.Extents...)
			if !there {
				res.Removed++
				continue
			}
			res.Changed++
			todo = append(todo, &File{Drive: d.Index, Path: p, Size: info.Size, ModTime: info.ModTime.UTC()})
		}
		for p, info := range ds.files {
			if old.file(d.Index, p) == nil {
				res.Added++
				todo = append(todo, &File{Drive: d.Index, Path: p, Size: info.Size, ModTime: info.ModTime.UTC()})
			}
		}
		sort.Slice(todo, func(i, j int) bool { return scan.Compare(todo[i].Path, todo[j].Path) < 0 })
		alloc := newAllocator(normalize(used))
		for _, f := range todo {
			ext, err := alloc.take(f.Blocks(nc.BlockSize))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", d.Name(), err)
			}
			f.Extents = ext
			recompute = append(recompute, ext...)
			if err := nc.add(f); err != nil {
				return nil, err
			}
			fresh[f] = true
		}
	}
	nc.Positions = 0
	for _, ps := range nc.pieces {
		for _, p := range ps {
			nc.Positions = max(nc.Positions, p.End())
		}
	}
	if err := nc.index(); err != nil {
		return nil, err
	}
	// Parity a scrub found damaged is written again, too.
	sc := s.loadScrub(ctx)
	_, badParity := sc.badSets()
	todo := normalize(recompute).union(old.dirty)
	for _, r := range badParity {
		todo = todo.union(r)
	}
	have, err := s.listSegments(ctx)
	if err != nil {
		return nil, err
	}
	for k := range nc.segments() {
		if !have[k] {
			first := k * int64(nc.SegmentBlocks)
			todo = todo.union(ranges{{first, min(int64(nc.SegmentBlocks), nc.Positions-first)}})
		}
	}
	todo = todo.clip(nc.Positions)
	if nc.Positions < old.Positions && nc.Positions%int64(nc.SegmentBlocks) != 0 {
		// The last segment gets shorter, so it is written again.
		todo = todo.union(ranges{{nc.Positions - 1, 1}})
	}
	if so.Check != nil {
		plan := &SyncPlan{
			Files:           int64(len(old.files)),
			Changes:         s.listChanges(scans),
			ParityBytes:     s.parityBytes(),
			NextParityBytes: s.parityBytesOf(nc.Positions),
		}
		if newExclude {
			plan.Changes.Removed = slices.DeleteFunc(plan.Changes.Removed, func(c Change) bool {
				return s.filter.Covers(c.Path)
			})
		}
		if err := so.Check(plan); err != nil {
			return nil, err
		}
	}
	var extra []int64
	for k := range have {
		if k >= nc.segments() {
			extra = append(extra, k)
		}
	}
	rep.End()
	if len(todo) == 0 && !newExclude && res.Added+res.Changed+res.Removed == 0 && len(extra) == 0 && len(s.stale) == 0 {
		res.NothingToDo = true
		res.Generation = old.Generation
		res.Files, res.Bytes = totals(old)
		res.Finished = s.opts.Now().UTC()
		return res, nil
	}

	for _, d := range s.Drives() {
		if err := putSmall(ctx, d.Tree, journalName, journal{Generation: nc.Generation, Started: now, Dirty: []Extent(todo)}); err != nil {
			return nil, fmt.Errorf("%s: %w", d.Name(), err)
		}
	}

	rep.Start(backup.PhaseApply, -1, todo.total()*int64(nc.BlockSize))
	w := &syncWork{
		s: s, old: old, nc: nc, todo: todo, fresh: fresh, rep: rep,
		hashes:   map[*File]*fileHash{},
		unstable: map[*File]bool{},
		checked:  map[*File]bool{},
		accept:   so.AcceptDamage,
		lim:      runner.NewLimiter(s.limit()),
	}
	var written []Extent
	for k := range nc.segments() {
		first := k * int64(nc.SegmentBlocks)
		end := min(first+int64(nc.SegmentBlocks), nc.Positions)
		if !todo.overlaps(first, end) {
			continue
		}
		if err := lostLock(locks); err != nil {
			return nil, err
		}
		n, err := w.segment(ctx, k)
		var damage *DamageError
		if err == nil || !errors.As(err, &damage) {
			written = append(written, Extent{first, end - first})
		}
		if err != nil {
			s.shortenJournal(context.WithoutCancel(ctx), nc.Generation, now, intersect(todo, normalize(written)).union(old.dirty), rep)
			return nil, err
		}
		res.Segments++
		res.Stripes += n
	}
	rep.End()

	rep.Start(backup.PhaseVerify, int64(len(fresh)), -1)
	var dirty []Extent
	for f := range fresh {
		fh := w.hashes[f]
		if f.Size == 0 {
			fh = &fileHash{h: sha256.New()}
		}
		ok := fh != nil && fh.next == f.Blocks(nc.BlockSize) && !w.unstable[f]
		if ok {
			info, err := s.data[f.Drive].Tree.Stat(ctx, f.Path)
			ok = err == nil && info.Size == f.Size && sameTime(info.ModTime, f.ModTime, scans[f.Drive].prec)
		}
		if ok {
			f.Hash = hex.EncodeToString(fh.h.Sum(nil))
		} else {
			w.unstable[f] = true
		}
		rep.Add(1, 0, f.Path)
	}
	for f := range w.unstable {
		f.Hash = ""
		dirty = append(dirty, f.Extents...)
		res.Unstable = append(res.Unstable, FileRef{f.Drive, f.Path})
	}
	sortRefs(res.Unstable)
	rep.End()

	rep.Start(backup.PhaseCommit, -1, -1)
	nc.dirty = normalize(dirty)
	nc.Synced = s.opts.Now().UTC()
	if err := lostLock(locks); err != nil {
		return nil, err
	}
	if err := s.saveContent(ctx, nc, s.Drives()); err != nil {
		return nil, err
	}
	s.content = nc
	if err := s.carryScrub(ctx, sc, fresh, normalize(written)); err != nil {
		rep.Warning(scrubName, "the scrub state could not be saved: "+err.Error())
	}
	for _, d := range s.Drives() {
		if err := d.Tree.Delete(ctx, journalName); err != nil {
			rep.Warning(journalName, d.Name()+": the sync journal could not be removed: "+err.Error())
		}
	}
	for _, k := range extra {
		for _, d := range s.parity {
			d.Tree.Delete(ctx, segmentName(k))
		}
	}
	rep.End()
	res.Generation = nc.Generation
	res.Files, res.Bytes = totals(nc)
	res.Finished = s.opts.Now().UTC()
	return res, nil
}

// shortenJournal limits the journal of a sync that stopped to the stripes
// it may have written and those that were dirty before: the others are
// still as the last sync left them, and can repair files.
func (s *Set) shortenJournal(ctx context.Context, generation int64, started time.Time, written ranges, rep *runner.Reporter) {
	for _, d := range s.Drives() {
		var err error
		if len(written) == 0 {
			err = d.Tree.Delete(ctx, journalName)
		} else {
			err = putSmall(ctx, d.Tree, journalName, journal{Generation: generation, Started: started, Dirty: []Extent(written)})
		}
		if err != nil {
			rep.Warning(journalName, d.Name()+": the sync journal could not be changed: "+err.Error())
		}
	}
}

func totals(c *Content) (n, b int64) {
	for _, f := range c.files {
		n++
		b += f.Size
	}
	return n, b
}

func (s *Set) limit() int64 {
	if s.opts == nil {
		return 0
	}
	return s.opts.Limit
}

// dataDrives lists the data drives by index.
func (s *Set) dataDrives() []*Drive {
	var out []*Drive
	for i := range MaxDataDrives {
		if d := s.data[i]; d != nil {
			out = append(out, d)
		}
	}
	return out
}

// listSegments returns the segments every parity drive has, as far as their
// sizes tell. One that is cut short counts as missing.
func (s *Set) listSegments(ctx context.Context) (map[int64]bool, error) {
	var all map[int64]bool
	for _, d := range s.parity {
		got := map[int64]bool{}
		err := d.Tree.List(ctx, segmentDir+"/", func(i backend.Info) error {
			var k int64
			var hi int64
			if _, err := fmt.Sscanf(i.Name, segmentDir+"/%04x/%08x.seg", &hi, &k); err == nil && segmentName(k) == i.Name {
				got[k] = k >= s.content.segments() || s.wholeSegment(k, i.Size)
			}
			return nil
		})
		if err != nil && !errors.Is(err, backend.ErrNotExist) {
			return nil, fmt.Errorf("%s: %w", d.Name(), err)
		}
		if all == nil {
			all = got
			continue
		}
		for k := range all {
			if !got[k] {
				all[k] = false
			}
		}
	}
	return all, nil
}

// wholeSegment reports whether segment k can have this size: tables for as
// many drives as the set had when it was written, and at least the blocks
// the content file expects.
func (s *Set) wholeSegment(k, size int64) bool {
	c := s.content
	need := min(int64(c.SegmentBlocks), c.Positions-k*int64(c.SegmentBlocks))
	for lanes := 1; lanes <= c.lanes(); lanes++ {
		one := int64(c.BlockSize) + sumSize*int64(1+lanes)
		n := (size - trailerSize) / one
		if (size-trailerSize)%one == 0 && n >= need && n <= int64(c.SegmentBlocks) {
			return true
		}
	}
	return false
}

// syncWork is the state of a sync while it writes segments.
type syncWork struct {
	s        *Set
	old, nc  *Content
	todo     ranges
	fresh    map[*File]bool
	hashes   map[*File]*fileHash
	unstable map[*File]bool
	checked  map[*File]bool // files whose whole hash was compared
	accept   bool
	rep      *runner.Reporter
	lim      *runner.Limiter
}

// intact compares a file the sync keeps with its SHA-256, for blocks whose
// own hash is not at hand or not to be trusted.
func (w *syncWork) intact(ctx context.Context, f *File) (bool, error) {
	if ok, seen := w.checked[f]; seen {
		return ok, nil
	}
	ok, err := matchesHash(ctx, w.s.data[f.Drive].Tree, f)
	if err != nil && (ctx.Err() != nil || !backend.IsDiskError(err)) {
		return false, err
	}
	w.checked[f] = ok
	return ok, nil
}

// segment writes segment k again and returns how many stripes it computed.
func (w *syncWork) segment(ctx context.Context, k int64) (int64, error) {
	s, nc := w.s, w.nc
	lanes, np, bs := nc.lanes(), len(s.parity), nc.BlockSize
	first := k * int64(nc.SegmentBlocks)
	n := int(min(int64(nc.SegmentBlocks), nc.Positions-first))
	olds := make([]*segMeta, np)
	whole := false
	for j, d := range s.parity {
		m, err := readSegMeta(ctx, d.Tree, w.old, j, k)
		if err != nil {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			if !errors.Is(err, backend.ErrNotExist) {
				w.rep.Warning(segmentName(k), d.Name()+": "+err.Error()+"; computing it again")
			}
			whole = true
			continue
		}
		olds[j] = m
	}
	oldHash := func(i, c int) (sum, bool) {
		p := first + int64(i)
		if w.old.dirty.has(p) {
			return sum{}, false
		}
		for _, m := range olds {
			if m != nil && i < m.blocks {
				h := m.hash(i, c)
				return h, !h.zero()
			}
		}
		return sum{}, false
	}
	enc, err := encoder(lanes, np)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	writers := make([]*segWriter, np)
	set, _ := hex.DecodeString(nc.Set)
	for j, d := range s.parity {
		m := &segMeta{parity: j, lanes: lanes, blockSize: bs, first: first, blocks: n, generation: nc.Generation}
		copy(m.set[:], set)
		writers[j] = newSegWriter(ctx, d.Tree, k, m, w.lim)
	}
	fail := func(err error) (int64, error) {
		for _, wr := range writers {
			wr.abort(err)
		}
		for _, wr := range writers {
			<-wr.done
		}
		return 0, err
	}
	shards := make([][]byte, lanes+np)
	for i := range shards {
		shards[i] = make([]byte, bs)
	}
	hashes := make([]sum, lanes)
	var computed int64
	for i := range n {
		if err := ctx.Err(); err != nil {
			return fail(err)
		}
		p := first + int64(i)
		if !whole && !w.todo.has(p) {
			ok := true
			for j, m := range olds {
				if i >= m.blocks || !readParityBlock(ctx, s.parity[j].Tree, m, k, i, shards[lanes+j]) {
					ok = false
					break
				}
			}
			if ok {
				for c := range lanes {
					hashes[c] = olds[0].hash(i, c)
				}
				for j, wr := range writers {
					if err := wr.write(shards[lanes+j], hashes); err != nil {
						return fail(err)
					}
				}
				continue
			}
			w.rep.Warning(segmentName(k), fmt.Sprintf("damaged parity at stripe %d; computing it again", p))
		}
		for c := range lanes {
			buf := shards[c]
			f, blk := nc.at(c, p)
			if f == nil {
				clear(buf)
				hashes[c] = sum{}
				continue
			}
			valid, err := readFileBlock(ctx, s.data[c].Tree, f, blk, buf)
			if err != nil {
				if ctx.Err() != nil {
					return fail(ctx.Err())
				}
				if backend.IsDiskError(err) && !w.fresh[f] && f.Hash != "" && !w.accept {
					// A bad sector in a file nobody changed: the parity as it
					// is now can still repair it.
					return fail(&DamageError{File: FileRef{c, f.Path}, Position: p})
				}
				w.unstable[f] = true
				w.rep.FileError(f.Path, "could not be read; it is protected by the next sync", err)
				hashes[c] = blockSum(buf)
				continue
			}
			hashes[c] = blockSum(buf)
			if w.fresh[f] {
				fh := w.hashes[f]
				if fh == nil {
					fh = &fileHash{h: sha256.New()}
					w.hashes[f] = fh
				}
				if fh.next != blk {
					w.unstable[f] = true
					continue
				}
				fh.h.Write(buf[:valid])
				fh.next++
			} else if !w.unstable[f] {
				want, ok := oldHash(i, c)
				if ok {
					ok = want == hashes[c]
				} else if ok, err = w.intact(ctx, f); err != nil {
					return fail(fmt.Errorf("%s: %w", f.Path, err))
				}
				if !ok {
					if !w.accept {
						return fail(&DamageError{File: FileRef{c, f.Path}, Position: p})
					}
					w.unstable[f] = true
					w.rep.Warning(f.Path, "no longer matches the last sync; the next sync protects it as it is then")
				}
			}
		}
		if err := enc.Encode(shards); err != nil {
			return fail(err)
		}
		for j, wr := range writers {
			if err := wr.write(shards[lanes+j], hashes); err != nil {
				return fail(err)
			}
		}
		computed++
		w.rep.Add(0, int64(bs), "")
	}
	var first0 error
	for _, wr := range writers {
		if err := wr.close(); err != nil && first0 == nil {
			first0 = err
		}
	}
	if first0 != nil {
		return 0, first0
	}
	return computed, nil
}

// readFileBlock reads block blk of a file into buf, padded with zeros, and
// returns how many bytes of it belong to the file.
func readFileBlock(ctx context.Context, t backend.Tree, f *File, blk int64, buf []byte) (int, error) {
	bs := int64(len(buf))
	off := blk * bs
	n := min(bs, f.Size-off)
	if n <= 0 {
		clear(buf)
		return 0, fmt.Errorf("block %d is past the end", blk)
	}
	rc, err := t.Get(ctx, f.Path, off, n)
	if err != nil {
		clear(buf)
		return 0, err
	}
	defer rc.Close()
	if _, err := io.ReadFull(rc, buf[:n]); err != nil {
		clear(buf)
		return 0, err
	}
	clear(buf[n:])
	return int(n), nil
}
