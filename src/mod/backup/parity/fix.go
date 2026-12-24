package parity

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
)

// FixOptions tune Fix.
type FixOptions struct {
	// Paths limits the fix to these files, given from the root of their
	// data drive; a path on several drives means each of them.
	Paths []string
	// Files limits it like Paths, each on its own drive.
	Files []FileRef
	// Full reads every protected file and all parity and repairs whatever
	// does not match. Without it a fix brings back missing files and
	// repairs the damage a scrub found.
	Full bool
	// KeepDeleted leaves files that are gone as they are and repairs
	// damage only: someone may have deleted them on purpose. A file of
	// Paths or Files is brought back either way.
	KeepDeleted bool
}

// FileLoss is a file a fix could not bring back.
type FileLoss struct {
	FileRef
	// Blocks counts the blocks that could not be computed; 0 when the file
	// could not be written, for the Reason given. The file was left as it
	// was.
	Blocks int64  `json:"blocks"`
	Reason string `json:"reason"`
}

// FixResult is what a fix or a rebuild did.
type FixResult struct {
	RunID    string
	Started  time.Time
	Finished time.Time
	// Repaired lists the files written again, Unrecoverable those that
	// could not be.
	Repaired      []FileRef
	Unrecoverable []FileLoss
	// Changed lists files that changed since the last sync: they are not
	// protected, so they were not touched. A fix lists only those it was
	// asked for by name.
	Changed []FileRef
	// Unprotected lists files a rebuild found that no longer match the
	// last sync, or that it never protected: the next sync protects them as
	// they are then.
	Unprotected []FileRef
	// Checked counts the files read to look for damage.
	Checked int
	// ParityRepaired counts the parity blocks written again, and
	// ParityLost those that could not be computed.
	ParityRepaired int64
	ParityLost     int64
	// Bytes counts what was written.
	Bytes int64
}

// fileWork is a file a fix looks at: lost when it is gone or on a drive
// being rebuilt, else checked block by block.
type fileWork struct {
	f    *File
	tree backend.Tree
	lost bool
	// bad are the file's blocks known to be damaged; check reads the
	// others too.
	bad   map[int64]bool
	check bool
	named bool // asked for by name
}

// errTouched: somebody wrote, renamed or deleted the file since the scan.
var errTouched = errors.New("it changed while the repair was running")

// mayWrite looks at the place of a repaired file again. A fix can run for
// hours, and what somebody saved there meanwhile is newer than what the last
// sync knew; the same goes for a file whose name was only changed to other
// letter case, which a drive that ignores case finds under the old name.
func (w *fileWork) mayWrite(ctx context.Context, src *stripeSource) error {
	info, err := w.tree.Stat(ctx, w.f.Path)
	if !w.lost {
		if errors.Is(err, backend.ErrNotExist) ||
			err == nil && (info.IsDir || info.Size != w.f.Size || !sameTime(info.ModTime, w.f.ModTime, w.tree.Capabilities().ModTimePrecision)) {
			return errTouched
		}
		return nil // an entry that cannot be read is damage, too
	}
	switch {
	case errors.Is(err, backend.ErrNotExist), errors.Is(err, backend.ErrNotDir):
		return nil
	case err != nil:
		return err
	case info.IsDir:
		return errors.New("a folder has its name now")
	case src.rebuild == w.f.Drive:
		return errors.New("another file on the drive has its name")
	}
	return errTouched
}

// Fix brings back files that are missing or damaged, on the data drives at
// hand, and repairs damaged parity. Files changed since the last sync are
// never touched.
func (s *Set) Fix(ctx context.Context, fo FixOptions) (*FixResult, error) {
	now := s.opts.Now().UTC()
	res := &FixResult{RunID: backup.NewRunID(now), Started: now}
	locks, err := s.lockAll(ctx, "parity-fix")
	if err != nil {
		return nil, err
	}
	defer unlockAll(locks)
	rep := runner.New(s.opts, res.RunID)
	if err := s.fix(ctx, fo, locks, rep, res, nil); err != nil {
		return nil, err
	}
	res.Finished = s.opts.Now().UTC()
	return res, nil
}

// fix is Fix with the locks held. found is the damage a scrub just found;
// nil reads it from the scrub state.
func (s *Set) fix(ctx context.Context, fo FixOptions, locks []*lock.Lock, rep *runner.Reporter, res *FixResult, found *scrubFound) error {
	rep.Start(backup.PhaseScan, -1, -1)
	scans, err := s.scanPresent(ctx)
	if err != nil {
		return err
	}
	rep.End()
	sc := s.loadScrub(ctx)
	if found == nil && fo.Full {
		src, err := s.newStripeSource(scans)
		if err != nil {
			return err
		}
		found = &scrubFound{}
		rep.Start(backup.PhaseVerify, -1, s.content.Positions*int64(s.block()))
		for k := range s.content.segments() {
			if err := s.scrubSegment(ctx, src, k, found, rep); err != nil {
				return err
			}
		}
		rep.End()
	}
	badData, badParity := sc.badSets()
	if found != nil {
		badData, badParity = found.data, found.parity
	}
	want := map[string]bool{}
	for _, p := range fo.Paths {
		want[p] = true
	}
	wantRef := map[FileRef]bool{}
	for _, r := range fo.Files {
		wantRef[r] = true
	}
	var work []*fileWork
	for _, f := range s.content.Files() {
		d := s.data[f.Drive]
		named := want[f.Path] || wantRef[FileRef{f.Drive, f.Path}]
		if len(want)+len(wantRef) > 0 && !named {
			continue
		}
		scan := scans[f.Drive]
		if d == nil || d.Tree == nil || scan == nil || f.Hash == "" {
			continue
		}
		w := &fileWork{f: f, tree: d.Tree, named: named}
		if dir, hidden := scan.unreadable(f.Path); hidden {
			// It is most likely still there.
			if named {
				res.Unrecoverable = append(res.Unrecoverable, FileLoss{FileRef: FileRef{f.Drive, f.Path}, Reason: fmt.Sprintf("the folder %s cannot be read: %v", dir, scan.unread[dir])})
				rep.Warning(f.Path, "could not be checked, because its folder cannot be read: "+scan.unread[dir].Error())
			}
			continue
		}
		if _, there := scan.files[f.Path]; !there {
			if fo.KeepDeleted && !named {
				continue
			}
			w.lost = true
		} else if !scan.same(f) {
			if named {
				res.Changed = append(res.Changed, FileRef{f.Drive, f.Path})
			}
			continue
		} else {
			w.bad = blocksIn(f, badData[f.Drive])
			// A scrub cannot judge the blocks of a dirty stripe; the
			// file's own hash can.
			w.check = named || fo.Full && len(blocksIn(f, s.content.dirty)) > 0
			if len(w.bad) == 0 && !w.check {
				continue
			}
		}
		work = append(work, w)
	}
	src, err := s.newStripeSource(scans)
	if err != nil {
		return err
	}
	if err := s.repairFiles(ctx, src, work, locks, rep, res); err != nil {
		return err
	}
	if len(badParity) > 0 {
		if err := s.repairParity(ctx, src, badParity, locks, rep, res); err != nil {
			return err
		}
	}
	// What was repaired leaves the scrub state; the rest stays.
	left := &scrubFound{data: map[int]ranges{}, parity: map[int]ranges{}}
	for l, r := range badData {
		left.data[l] = r
	}
	for _, ref := range res.Repaired {
		if f := s.content.file(ref.Drive, ref.Path); f != nil {
			left.data[f.Drive] = subtract(left.data[f.Drive], normalize(f.Extents))
		}
	}
	for j, r := range badParity {
		if src.parityLeft != nil && j < len(s.parity) && s.parity[j].Tree != nil {
			r = src.parityLeft[j]
		}
		left.parity[j] = r
	}
	sc.setBad(left)
	if err := s.saveScrub(ctx, sc); err != nil {
		rep.Warning(scrubName, "the scrub state could not be saved: "+err.Error())
	}
	return nil
}

// scanPresent lists the data drives at hand.
func (s *Set) scanPresent(ctx context.Context) (map[int]*driveScan, error) {
	scans := map[int]*driveScan{}
	for _, d := range s.dataDrives() {
		if d.Tree == nil {
			continue
		}
		ds, err := s.scanDrive(ctx, d)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", d.Name(), err)
		}
		scans[d.Index] = ds
	}
	return scans, nil
}

// blocksIn returns the blocks of a file that lie in a set of positions.
func blocksIn(f *File, r ranges) map[int64]bool {
	if len(r) == 0 {
		return nil
	}
	var out map[int64]bool
	var b int64
	for _, e := range f.Extents {
		if r.overlaps(e.Start, e.End()) {
			for p := e.Start; p < e.End(); p++ {
				if r.has(p) {
					if out == nil {
						out = map[int64]bool{}
					}
					out[b+p-e.Start] = true
				}
			}
		}
		b += e.Count
	}
	return out
}

// intersect returns the positions in both sets.
func intersect(a, b ranges) ranges {
	var out []Extent
	for _, e := range a {
		for _, o := range b {
			s, end := max(e.Start, o.Start), min(e.End(), o.End())
			if s < end {
				out = append(out, Extent{s, end - s})
			}
		}
	}
	return normalize(out)
}

// repairFiles checks and writes the files of a fix or a rebuild.
func (s *Set) repairFiles(ctx context.Context, src *stripeSource, work []*fileWork, locks []*lock.Lock, rep *runner.Reporter, res *FixResult) error {
	var total int64
	for _, w := range work {
		total += w.f.Size
	}
	rep.Start(backup.PhaseRepair, int64(len(work)), total)
	lim := runner.NewLimiter(s.limit())
	for _, w := range work {
		if err := lostLock(locks); err != nil {
			return err
		}
		f := w.f
		ref := FileRef{f.Drive, f.Path}
		if !w.lost && w.check {
			res.Checked++
			bad, err := s.checkFile(ctx, src, w)
			if err != nil {
				return err
			}
			for b := range bad {
				if w.bad == nil {
					w.bad = map[int64]bool{}
				}
				w.bad[b] = true
			}
		}
		if !w.lost && len(w.bad) == 0 {
			rep.Add(1, f.Size, f.Path)
			continue
		}
		rr := &repairReader{ctx: ctx, src: src, w: w, h: sha256.New()}
		err := w.mayWrite(ctx, src)
		if err != nil {
			rr.refused = err
		} else {
			err = w.tree.Put(ctx, f.Path, lim.Reader(ctx, rr), f.Size)
		}
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			loss := FileLoss{FileRef: ref}
			switch {
			case errors.Is(rr.refused, errTouched):
				if w.named || src.rebuild == f.Drive {
					res.Changed = append(res.Changed, ref)
				}
				rep.Add(1, f.Size, f.Path)
				continue
			case rr.refused != nil:
				err = rr.refused
			case rr.failed != nil:
				err = rr.failed
				loss.Blocks = rr.countLost()
			case backend.IsNoSpace(err) || backend.CheckWritable(ctx, w.tree, writeTestName) != nil:
				return fmt.Errorf("%s: %w", f.Path, err)
			}
			loss.Reason = err.Error()
			res.Unrecoverable = append(res.Unrecoverable, loss)
			rep.FileError(f.Path, "could not be repaired", err)
			if loss.Blocks == 0 {
				rep.Warning(f.Path, "could not be written: "+err.Error())
			}
			rep.Add(1, f.Size, f.Path)
			continue
		}
		if err := w.tree.SetModTime(ctx, f.Path, f.ModTime); err != nil {
			rep.Warning(f.Path, "repaired, but its date could not be set: "+err.Error())
		}
		if scan := src.scans[f.Drive]; scan != nil {
			// Its blocks count again for what is repaired after it.
			if info, err := w.tree.Stat(ctx, f.Path); err == nil {
				scan.files[f.Path] = info
			}
		}
		res.Repaired = append(res.Repaired, ref)
		res.Bytes += f.Size
		rep.Add(1, f.Size, f.Path)
	}
	rep.End()
	return nil
}

// checkFile reads a file and returns its blocks that do not match. When
// the file does not match its hash although every block that has one does,
// those that have none are the suspects.
func (s *Set) checkFile(ctx context.Context, src *stripeSource, w *fileWork) (map[int64]bool, error) {
	f := w.f
	buf := make([]byte, s.block())
	bad := map[int64]bool{}
	var unsure []int64
	h := sha256.New()
	var b int64
	for _, e := range f.Extents {
		for p := e.Start; p < e.End(); p, b = p+1, b+1 {
			k, i := p/int64(s.segBlocks()), int(p%int64(s.segBlocks()))
			var want sum
			known := false
			for _, m := range src.metas(ctx, k) {
				if m != nil && i < m.blocks && !s.content.dirty.has(p) {
					want = m.hash(i, f.Drive)
					known = !want.zero()
					break
				}
			}
			valid, err := readFileBlock(ctx, w.tree, f, b, buf)
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				bad[b] = true
				continue
			}
			h.Write(buf[:valid])
			if !known {
				unsure = append(unsure, b)
			} else if blockSum(buf) != want {
				bad[b] = true
			}
		}
	}
	if len(bad) == 0 && hex.EncodeToString(h.Sum(nil)) != f.Hash {
		for _, b := range unsure {
			bad[b] = true
		}
	}
	return bad, nil
}

// repairReader yields a repaired file: good blocks as they are, the others
// computed from their stripes. It holds back the last block until the whole
// file's SHA-256 matches, so a wrong result is never stored.
type repairReader struct {
	ctx context.Context
	src *stripeSource
	w   *fileWork
	h   hash.Hash

	ext    int   // current extent
	pos    int64 // position of the next block
	blk    int64 // the next block
	out    []byte
	failed error
	// refused is why the file must not be written although it could be
	// computed.
	refused error
	buf     []byte
}

func (r *repairReader) Read(p []byte) (int, error) {
	for len(r.out) == 0 {
		if r.failed != nil {
			return 0, r.failed
		}
		if r.refused != nil {
			return 0, r.refused
		}
		if r.blk == r.w.f.Blocks(r.src.c.BlockSize) {
			return 0, io.EOF
		}
		if err := r.next(); err != nil {
			if r.refused == nil {
				r.failed = err
			}
			return 0, err
		}
	}
	n := copy(p, r.out)
	r.out = r.out[n:]
	return n, nil
}

// position returns the position of the next block.
func (r *repairReader) position() int64 {
	f := r.w.f
	if r.blk == 0 {
		r.ext, r.pos = 0, f.Extents[0].Start
	} else if r.pos == f.Extents[r.ext].End() {
		r.ext++
		r.pos = f.Extents[r.ext].Start
	}
	return r.pos
}

func (r *repairReader) next() error {
	f, bs := r.w.f, r.src.c.BlockSize
	p := r.position()
	if r.buf == nil {
		r.buf = make([]byte, bs)
	}
	data := r.buf
	good := false
	if !r.w.lost && !r.w.bad[r.blk] {
		if _, err := readFileBlock(r.ctx, r.w.tree, f, r.blk, data); err == nil {
			good = true
		}
	}
	if !good {
		st, err := r.src.read(r.ctx, p)
		if err != nil {
			return err
		}
		if st.shards[f.Drive] != nil {
			// Read as good after all, such as a block a scrub flagged
			// that reads well now.
			data = st.shards[f.Drive]
		} else {
			if err := r.src.solve(st); err != nil {
				return fmt.Errorf("block %d: %w", r.blk, err)
			}
			data = st.shards[f.Drive]
		}
	}
	valid := min(int64(bs), f.Size-r.blk*int64(bs))
	r.h.Write(data[:valid])
	r.blk++
	r.pos++
	if r.blk == f.Blocks(bs) && hex.EncodeToString(r.h.Sum(nil)) != f.Hash {
		return errors.New("the computed file does not match its hash")
	}
	if r.blk == f.Blocks(bs) {
		if r.refused = r.w.mayWrite(r.ctx, r.src); r.refused != nil {
			return r.refused
		}
	}
	r.out = data[:valid]
	return nil
}

// countLost tries the rest of the blocks of a file that failed, to say how
// many cannot be computed.
func (r *repairReader) countLost() int64 {
	lost := int64(1)
	f := r.w.f
	r.blk++
	r.pos++
	for r.blk < f.Blocks(r.src.c.BlockSize) {
		p := r.position()
		if r.w.lost || r.w.bad[r.blk] {
			st, err := r.src.read(r.ctx, p)
			if err != nil {
				break
			}
			if st.shards[f.Drive] == nil && r.src.solve(st) != nil {
				lost++
			}
		}
		r.blk++
		r.pos++
	}
	return lost
}

// repairParity writes again the parity blocks found damaged.
func (s *Set) repairParity(ctx context.Context, src *stripeSource, bad map[int]ranges, locks []*lock.Lock, rep *runner.Reporter, res *FixResult) error {
	src.parityLeft = map[int]ranges{}
	segs := map[int64]map[int]bool{}
	for j, r := range bad {
		if j >= len(s.parity) || s.parity[j].Tree == nil {
			continue
		}
		for _, e := range r.clip(s.content.Positions) {
			for k := e.Start / int64(s.segBlocks()); k*int64(s.segBlocks()) < e.End(); k++ {
				if segs[k] == nil {
					segs[k] = map[int]bool{}
				}
				segs[k][j] = true
			}
		}
	}
	ks := make([]int64, 0, len(segs))
	for k := range segs {
		ks = append(ks, k)
	}
	sort.Slice(ks, func(a, b int) bool { return ks[a] < ks[b] })
	rep.Start(backup.PhaseRepair, int64(len(ks)), -1)
	for _, k := range ks {
		if err := lostLock(locks); err != nil {
			return err
		}
		for j := range segs[k] {
			repaired, lostN, err := s.writeParitySegment(ctx, src, k, j, s.parity[j].Tree, bad[j])
			if err != nil {
				return err
			}
			res.ParityRepaired += repaired
			res.ParityLost += lostN
		}
		rep.Add(1, 0, segmentName(k))
	}
	rep.End()
	return nil
}

// writeParitySegment writes segment k of parity drive j to t: the blocks
// in redo, or all when the old segment cannot be read, computed from their
// stripes; the others copied. A block that cannot be computed is written as
// zeros with a zero sum, so it stays damaged.
func (s *Set) writeParitySegment(ctx context.Context, src *stripeSource, k int64, j int, t backend.Tree, redo ranges) (repaired, lostN int64, err error) {
	c := s.content
	first := k * int64(c.SegmentBlocks)
	n := int(min(int64(c.SegmentBlocks), c.Positions-first))
	if n <= 0 {
		return 0, 0, nil
	}
	ms := src.metas(ctx, k)
	old := ms[j]
	if old != nil && old.blocks != n {
		old = nil
	}
	lanes, bs := src.lanes, c.BlockSize
	set, _ := hex.DecodeString(c.Set)
	meta := &segMeta{parity: j, lanes: lanes, blockSize: bs, first: first, blocks: n, generation: c.Generation}
	copy(meta.set[:], set)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	wr := newSegWriter(ctx, t, k, meta, runner.NewLimiter(s.limit()))
	fail := func(err error) (int64, int64, error) {
		wr.abort(err)
		<-wr.done
		return 0, 0, err
	}
	buf := make([]byte, bs)
	hashes := make([]sum, lanes)
	var badLeft []Extent
	for i := range n {
		p := first + int64(i)
		if old != nil && !redo.has(p) && readParityBlock(ctx, t, old, k, i, buf) {
			for l := range lanes {
				hashes[l] = old.hash(i, l)
			}
			if err := wr.write(buf, hashes); err != nil {
				return fail(err)
			}
			continue
		}
		if src.track == nil && c.dirty.has(p) {
			// Not damage: the next sync computes it.
			clear(buf)
			if err := wr.writeBad(buf, make([]sum, lanes)); err != nil {
				return fail(err)
			}
			continue
		}
		st, err := src.read(ctx, p)
		if err != nil {
			return fail(err)
		}
		// The block being written is lost by definition.
		if st.shards[lanes+j] != nil {
			st.shards[lanes+j] = nil
			st.lost++
		}
		if !st.known {
			// No other segment has the hashes: take them from the data,
			// when all of it is there and matches the files' own hashes.
			complete := true
			for l := range lanes {
				f := st.files[l]
				if st.shards[l] == nil {
					complete = false
				} else if f != nil {
					if src.track == nil {
						ok, err := src.intact(ctx, f)
						if err != nil {
							return fail(err)
						}
						if !ok {
							complete = false
							continue
						}
					}
					st.hashes[l] = blockSum(st.shards[l])
				}
			}
			st.known = complete && !c.dirty.has(p)
		}
		err = src.solve(st)
		if src.track != nil {
			src.track.stripe(st, bs)
			if err != nil {
				src.track.dirty = append(src.track.dirty, Extent{p, 1})
			}
		}
		if err != nil {
			clear(buf)
			if err := wr.writeBad(buf, st.hashes); err != nil {
				return fail(err)
			}
			lostN++
			badLeft = append(badLeft, Extent{p, 1})
			continue
		}
		if err := wr.write(st.shards[lanes+j], st.hashes); err != nil {
			return fail(err)
		}
		repaired++
	}
	if err := wr.close(); err != nil {
		return 0, 0, err
	}
	src.forget(k)
	if src.parityLeft != nil && len(badLeft) > 0 {
		src.parityLeft[j] = src.parityLeft[j].union(normalize(badLeft))
	}
	return repaired, lostN, nil
}

// RebuildOptions say which drive Rebuild makes again, and where.
type RebuildOptions struct {
	Role  Role
	Index int
	// To is the replacement: a new location, or one an interrupted rebuild
	// of the same drive left. A new one may hold files, for example some
	// saved from the failed drive, but none that differs from a file the
	// rebuild would write (ErrInTheWay).
	To backend.Tree
}

// Rebuild makes a missing drive again on a replacement: a data drive's
// files from the other drives and the parity, or a parity drive's parity
// from the data. The drive must not be at hand. Afterwards the set uses the
// replacement.
func (s *Set) Rebuild(ctx context.Context, ro RebuildOptions) (*FixResult, error) {
	d := s.drive(ro.Role, ro.Index)
	switch {
	case d == nil:
		return nil, fmt.Errorf("parity: the set has no %s drive %d", ro.Role, ro.Index+1)
	case d.Tree != nil:
		return nil, fmt.Errorf("parity: %s is connected; fix it instead of rebuilding it", d.Name())
	case ro.To == nil:
		return nil, errors.New("parity: no replacement drive given")
	}
	if ro.Role == RoleParity {
		for _, dd := range s.dataDrives() {
			if dd.Tree == nil {
				return nil, fmt.Errorf("%w: %s is needed to rebuild parity", ErrMissingDrive, dd.Name())
			}
		}
	}
	m, err := backup.ReadManifest(ctx, ro.To)
	resume := false
	switch {
	case err == nil:
		var st settings
		if m.Kind != backup.KindParity || json.Unmarshal(m.Settings, &st) != nil || st.Set != s.ID() || st.Role != ro.Role || st.Index != ro.Index {
			return nil, fmt.Errorf("%w: the replacement", ErrExists)
		}
		resume = true
	case !errors.Is(err, backup.ErrNotABackup):
		return nil, err
	}
	now := s.opts.Now().UTC()
	res := &FixResult{RunID: backup.NewRunID(now), Started: now}
	rep := runner.New(s.opts, res.RunID)
	locks, err := s.lockAll(ctx, "parity-rebuild", ro.To)
	if err != nil {
		return nil, err
	}
	defer unlockAll(locks)
	if !resume && ro.Role == RoleData {
		probe := *d
		probe.Tree = ro.To
		ds, err := s.scanDrive(ctx, &probe)
		if err != nil {
			return nil, err
		}
		for _, f := range s.content.Files() {
			if _, there := ds.files[f.Path]; there && f.Drive == ro.Index && f.Hash != "" && !ds.same(f) {
				return nil, fmt.Errorf("%w: %s", ErrInTheWay, f.Path)
			}
		}
	}
	if !resume {
		// The marker goes first: a drive that has the manifest but not all
		// of its files must never pass for a healthy one.
		if err := putSmall(ctx, ro.To, rebuildName, rebuildMark{Started: now}); err != nil {
			return nil, err
		}
		d.Tree = ro.To
		if err := s.writeManifest(ctx, d, s.label); err != nil {
			d.Tree = nil
			return nil, err
		}
	} else {
		d.Tree, d.ID = ro.To, m.ID
	}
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
	if ro.Role == RoleData {
		src.rebuild = ro.Index
		var work []*fileWork
		scan := scans[ro.Index]
		for _, f := range s.content.Files() {
			if f.Drive != ro.Index {
				continue
			}
			if f.Hash == "" {
				res.Unprotected = append(res.Unprotected, FileRef{f.Drive, f.Path})
				continue
			}
			w := &fileWork{f: f, tree: ro.To, lost: true}
			if scan.same(f) {
				// Written by an interrupted rebuild, or saved from the
				// failed drive: check it instead.
				w.lost, w.check = false, true
			} else if _, there := scan.files[f.Path]; there {
				// Someone changed it since the interrupted rebuild wrote it.
				res.Changed = append(res.Changed, FileRef{f.Drive, f.Path})
				continue
			}
			work = append(work, w)
		}
		if err := s.repairFiles(ctx, src, work, locks, rep, res); err != nil {
			return nil, err
		}
	} else {
		if err := s.rebuildParity(ctx, src, d, locks, rep, res); err != nil {
			return nil, err
		}
	}
	if ro.Role == RoleData {
		if err := s.saveContent(ctx, s.content, []*Drive{d}); err != nil {
			return nil, err
		}
	}
	if err := ro.To.Delete(ctx, rebuildName); err != nil {
		return nil, err
	}
	delete(s.unfinished, d)
	res.Finished = s.opts.Now().UTC()
	return res, nil
}

// rebuildParity computes every segment of parity drive d again. Every data
// block is read and each file checked against its hash as its blocks go
// by, so that the new parity never protects damage: a file that does not
// match, and a stripe that cannot be computed, become dirty until the next
// sync. Data blocks found damaged are kept in the scrub state for Fix.
func (s *Set) rebuildParity(ctx context.Context, src *stripeSource, d *Drive, locks []*lock.Lock, rep *runner.Reporter, res *FixResult) error {
	c := s.content
	sc := s.loadScrub(ctx)
	src.track = newTracker()
	all := ranges{{0, c.Positions}}
	rep.Start(backup.PhaseRepair, c.segments(), -1)
	for k := range c.segments() {
		if err := lostLock(locks); err != nil {
			return err
		}
		repaired, lostN, err := s.writeParitySegment(ctx, src, k, d.Index, d.Tree, all)
		if err != nil {
			return err
		}
		res.ParityRepaired += repaired
		res.ParityLost += lostN
		rep.Add(1, 0, segmentName(k))
	}
	rep.End()
	tr := src.track
	for f := range tr.hashes {
		tr.damaged[f] = true
	}
	dirty := tr.dirty
	for f := range tr.damaged {
		res.Unprotected = append(res.Unprotected, FileRef{f.Drive, f.Path})
		dirty = append(dirty, f.Extents...)
		f.Hash = ""
		rep.Warning(f.Path, "no longer matches the last sync; the next sync protects it as it is then")
	}
	for f := range tr.changed {
		res.Changed = append(res.Changed, FileRef{f.Drive, f.Path})
	}
	sortRefs(res.Unprotected)
	sortRefs(res.Changed)
	to := []*Drive{d}
	if len(dirty) > 0 {
		c.dirty = c.dirty.union(normalize(dirty))
		c.Generation++
		to = s.Drives()
	}
	if err := s.saveContent(ctx, c, to); err != nil {
		return err
	}
	bd, bp := sc.badSets()
	delete(bp, d.Index)
	for l, r := range tr.badData {
		bd[l] = bd[l].union(normalize(r))
	}
	sc.Generation = c.Generation
	sc.setBad(&scrubFound{data: bd, parity: bp})
	if err := s.saveScrub(ctx, sc); err != nil {
		rep.Warning(scrubName, "the scrub state could not be saved: "+err.Error())
	}
	return nil
}

// tracker follows the files of a parity rebuild block by block.
type tracker struct {
	hashes  map[*File]*fileHash
	damaged map[*File]bool
	changed map[*File]bool
	dirty   []Extent
	badData map[int][]Extent
}

func newTracker() *tracker {
	return &tracker{hashes: map[*File]*fileHash{}, damaged: map[*File]bool{}, changed: map[*File]bool{}, badData: map[int][]Extent{}}
}

// stripe adds the data blocks of a stripe, as solve left them, to the
// running hashes of their files.
func (t *tracker) stripe(st *stripe, bs int) {
	for _, l := range st.bad {
		t.badData[l] = appendExtent(t.badData[l], Extent{st.p, 1})
	}
	for _, l := range st.changed {
		t.changed[st.files[l]] = true
	}
	for l, f := range st.files {
		if f == nil || f.Hash == "" || t.damaged[f] || t.changed[f] {
			continue
		}
		fh := t.hashes[f]
		if fh == nil {
			fh = &fileHash{h: sha256.New()}
			t.hashes[f] = fh
		}
		data := st.shards[l]
		if data == nil || fh.next != st.blocks[l] {
			t.damaged[f] = true
			delete(t.hashes, f)
			continue
		}
		valid := min(int64(bs), f.Size-st.blocks[l]*int64(bs))
		fh.h.Write(data[:valid])
		fh.next++
		if fh.next == f.Blocks(bs) {
			if hex.EncodeToString(fh.h.Sum(nil)) != f.Hash {
				t.damaged[f] = true
			}
			delete(t.hashes, f)
		}
	}
}

func sortRefs(refs []FileRef) {
	sort.Slice(refs, func(i, j int) bool {
		a, b := refs[i], refs[j]
		return a.Drive < b.Drive || a.Drive == b.Drive && a.Path < b.Path
	})
}
