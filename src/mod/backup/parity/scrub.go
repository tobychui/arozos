package parity

import (
	"context"
	"math"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

// ScrubOptions tune Scrub.
type ScrubOptions struct {
	// Share is the part of the set to read, from where the last scrub
	// stopped: 0.1 reads a tenth. 0 or anything above 1 reads all of it.
	Share float64
	// Repair fixes the damage the scrub found, as Fix does. Files that are
	// gone stay gone.
	Repair bool
}

// BlockDamage counts the damaged blocks of a file or a parity drive.
type BlockDamage struct {
	// File is the damaged file; for parity, Path is empty and Drive is the
	// parity drive's index.
	File   FileRef `json:"file"`
	Parity bool    `json:"parity,omitempty"`
	Blocks int64   `json:"blocks"`
}

// ScrubResult is what a scrub found.
type ScrubResult struct {
	RunID    string
	Started  time.Time
	Finished time.Time
	// Segments and Stripes count what was read, Bytes the bytes.
	Segments int
	Stripes  int64
	Bytes    int64
	// Damage lists the files and parity drives with damaged blocks.
	Damage []BlockDamage
	// Skipped counts the stripes that could not be checked completely:
	// dirty ones, and those with a file changed since the last sync.
	Skipped int64
	// RoundDone: this scrub reached the end of the set, so every stripe
	// has been read since the round began.
	RoundDone bool
	// Fixed is what the repair did, with ScrubOptions.Repair.
	Fixed *FixResult
}

// scrubFound collects damage by drive: data lanes and parity drives.
type scrubFound struct {
	data    map[int]ranges
	parity  map[int]ranges
	files   map[FileRef]int64
	skipped int64
	stripes int64
	bytes   int64
}

func (f *scrubFound) addData(l int, p int64, file *File) {
	if f.data == nil {
		f.data, f.files = map[int]ranges{}, map[FileRef]int64{}
	}
	f.data[l] = ranges(appendExtent([]Extent(f.data[l]), Extent{p, 1}))
	f.files[FileRef{file.Drive, file.Path}]++
}

func (f *scrubFound) addParity(j int, p int64) {
	if f.parity == nil {
		f.parity = map[int]ranges{}
	}
	f.parity[j] = ranges(appendExtent([]Extent(f.parity[j]), Extent{p, 1}))
}

// Scrub reads a share of the set, every parity block and every data block
// of a file unchanged since the last sync, and checks each against its sum
// or hash and the parity against the data. What it finds is kept for Fix;
// with Repair it is fixed at once. Every drive must be at hand.
func (s *Set) Scrub(ctx context.Context, so ScrubOptions) (*ScrubResult, error) {
	if err := s.requireAll(); err != nil {
		return nil, err
	}
	share := so.Share
	if share <= 0 || share > 1 {
		share = 1
	}
	now := s.opts.Now().UTC()
	res := &ScrubResult{RunID: backup.NewRunID(now), Started: now}
	rep := runner.New(s.opts, res.RunID)
	locks, err := s.lockAll(ctx, "parity-scrub")
	if err != nil {
		return nil, err
	}
	defer unlockAll(locks)
	rep.Start(backup.PhaseScan, -1, -1)
	scans, err := s.scanPresent(ctx)
	if err != nil {
		return nil, err
	}
	rep.End()
	src, err := s.newStripeSource(scans)
	if err != nil {
		return nil, err
	}
	sc := s.loadScrub(ctx)
	total := s.content.segments()
	found := &scrubFound{}
	var scrubbed []Extent
	if total > 0 {
		count := min(total, int64(math.Ceil(float64(total)*share)))
		start := sc.Next
		if start >= total {
			start = 0
		}
		if start == 0 || sc.Started.IsZero() {
			sc.Started = now
		}
		rep.Start(backup.PhaseVerify, count, -1)
		for x := range count {
			if err := lostLock(locks); err != nil {
				return nil, err
			}
			k := (start + x) % total
			if err := s.scrubSegment(ctx, src, k, found, rep); err != nil {
				return nil, err
			}
			first := k * int64(s.segBlocks())
			scrubbed = append(scrubbed, Extent{first, min(int64(s.segBlocks()), s.content.Positions-first)})
			res.Segments++
			if k == total-1 {
				res.RoundDone = true
				sc.Completed = s.opts.Now().UTC()
				if x < count-1 {
					sc.Started = sc.Completed
				}
			}
			rep.Add(1, 0, segmentName(k))
		}
		rep.End()
		sc.Next = (start + count) % total
		if res.RoundDone && sc.Next == 0 {
			sc.Started = time.Time{}
		}
	}
	res.Stripes, res.Bytes, res.Skipped = found.stripes, found.bytes, found.skipped
	for ref, n := range found.files {
		res.Damage = append(res.Damage, BlockDamage{File: ref, Blocks: n})
	}
	for j, r := range found.parity {
		res.Damage = append(res.Damage, BlockDamage{File: FileRef{Drive: j}, Parity: true, Blocks: r.total()})
	}
	sort.Slice(res.Damage, func(a, b int) bool {
		x, y := res.Damage[a], res.Damage[b]
		if x.Parity != y.Parity {
			return !x.Parity
		}
		if x.File.Drive != y.File.Drive {
			return x.File.Drive < y.File.Drive
		}
		return x.File.Path < y.File.Path
	})
	// Damage found earlier in the segments read again is replaced by what
	// was found now.
	done := normalize(scrubbed)
	bd, bp := sc.badSets()
	for l, r := range bd {
		bd[l] = subtract(r, done)
	}
	for j, r := range bp {
		bp[j] = subtract(r, done)
	}
	for l, r := range found.data {
		bd[l] = bd[l].union(normalize(r))
	}
	for j, r := range found.parity {
		bp[j] = bp[j].union(normalize(r))
	}
	sc.setBad(&scrubFound{data: bd, parity: bp})
	if err := s.saveScrub(ctx, sc); err != nil {
		return nil, err
	}
	if so.Repair && len(sc.Bad) > 0 {
		fr := &FixResult{RunID: res.RunID, Started: s.opts.Now().UTC()}
		if err := s.fix(ctx, FixOptions{KeepDeleted: true}, locks, rep, fr, nil); err != nil {
			return nil, err
		}
		fr.Finished = s.opts.Now().UTC()
		res.Fixed = fr
	}
	res.Finished = s.opts.Now().UTC()
	return res, nil
}

// scrubSegment checks the stripes of segment k.
func (s *Set) scrubSegment(ctx context.Context, src *stripeSource, k int64, found *scrubFound, rep *runner.Reporter) error {
	c := s.content
	first := k * int64(c.SegmentBlocks)
	end := min(first+int64(c.SegmentBlocks), c.Positions)
	for p := first; p < end; p++ {
		st, err := src.read(ctx, p)
		if err != nil {
			return err
		}
		found.stripes++
		found.bytes += int64(src.lanes+src.np) * int64(c.BlockSize)
		if c.dirty.has(p) {
			found.skipped++
			continue
		}
		for _, l := range st.bad {
			found.addData(l, p, st.files[l])
		}
		for _, j := range st.badParity {
			found.addParity(j, p)
		}
		if len(st.changed) > 0 || !st.known {
			found.skipped++
			continue
		}
		if st.lost == 0 && !src.consistent(st) {
			// Data and parity each match their hashes, yet not each
			// other: the parity is stale.
			for j := range src.np {
				found.addParity(j, p)
			}
		}
	}
	return nil
}

// badSets returns the damage of the scrub state by drive.
func (sc *scrubState) badSets() (data, parity map[int]ranges) {
	data, parity = map[int]ranges{}, map[int]ranges{}
	for _, b := range sc.Bad {
		r := normalize(b.X)
		if b.Data != nil {
			data[*b.Data] = data[*b.Data].union(r)
		} else {
			parity[*b.Parity] = parity[*b.Parity].union(r)
		}
	}
	return data, parity
}

// setBad replaces the damage of the scrub state.
func (sc *scrubState) setBad(f *scrubFound) {
	sc.Bad = nil
	for l := range MaxDataDrives {
		if r := f.data[l]; len(r) > 0 {
			l := l
			sc.Bad = append(sc.Bad, badRange{Data: &l, X: []Extent(normalize(r))})
		}
	}
	for j := range MaxParityDrives {
		if r := f.parity[j]; len(r) > 0 {
			j := j
			sc.Bad = append(sc.Bad, badRange{Parity: &j, X: []Extent(normalize(r))})
		}
	}
}

// subtract returns the positions of a not in b.
func subtract(a, b ranges) ranges {
	var out []Extent
	for _, e := range a {
		start := e.Start
		for _, o := range b {
			if o.End() <= start || o.Start >= e.End() {
				continue
			}
			if o.Start > start {
				out = append(out, Extent{start, o.Start - start})
			}
			start = max(start, o.End())
		}
		if start < e.End() {
			out = append(out, Extent{start, e.End() - start})
		}
	}
	return normalize(out)
}
