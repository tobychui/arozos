package repo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sort"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// The shape of a repository's recovery records (FORMAT.md 7.4). Every
// stripe has two parity blocks; the share of space a job asks for sets how
// many packs share them.
const (
	recoveryBlock  = 64 << 10
	recoveryParity = 2
	// Packs of up to smallLane blocks (4 MiB), such as the last pack of
	// every run, share records of their own, so that adding one does not
	// rewrite the parity of packs four times its size.
	smallLane = 64
	// largeLane (32 MiB) is the longest lane. Larger packs are covered in
	// slices: damage to them is repaired, but a whole lost one is not.
	largeLane = 512
)

// packSegments are the segments that cover a pack.
func packSegments(id pack.ID, size int64) []recovery.Segment {
	return recovery.Slice(objectName(dataDir, ".pack", id), size, id, largeLane*recoveryBlock)
}

// protector keeps the recovery records in step with the packs. The packer
// hands it every pack it stores, so parity is computed from memory and
// nothing is read back.
type protector struct {
	r     *Repository
	lim   *runner.Limiter
	lanes int
	cat   *recovery.Catalog
	open  [2]*openRecord // the records of small and of large packs being filled
	stale []recovery.ID  // records to delete once their packs are covered elsewhere

	packs   int // packs covered by this run
	changed bool
}

// openRecord is a record being filled.
type openRecord struct {
	b *recovery.Builder
	// from is the record it continues, deleted when the new one is stored.
	from  *recovery.ID
	dirty bool
}

// newProtector loads the catalog. With percent 0 new records get the shape
// of the ones that are there.
func (r *Repository) newProtector(ctx context.Context, percent int, lim *runner.Limiter) (*protector, error) {
	cat, err := recovery.Load(ctx, r.store)
	if err != nil {
		return nil, fmt.Errorf("the recovery records cannot be listed: %w", err)
	}
	p := &protector{r: r, lim: lim, cat: cat}
	if percent > 0 {
		p.lanes = recovery.Lanes(recoveryParity, percent)
	} else if recs := cat.Records(); len(recs) > 0 {
		p.lanes = recs[0].Data
	} else {
		p.lanes = recovery.Lanes(recoveryParity, recovery.DefaultPercent)
	}
	return p, nil
}

// covered reports whether records cover all of a pack.
func covered(cat *recovery.Catalog, id pack.ID, size int64) bool {
	segs := packSegments(id, size)
	for _, s := range segs {
		if !cat.Covers(s.Key()) {
			return false
		}
	}
	return len(segs) > 0
}

// add covers a pack whose data is in memory.
func (p *protector) add(ctx context.Context, id pack.ID, data []byte) error {
	for _, s := range packSegments(id, int64(len(data))) {
		if p.cat.Covers(s.Key()) {
			continue
		}
		if err := p.addSegment(ctx, s, data[s.Offset:s.Offset+s.Length]); err != nil {
			return err
		}
	}
	p.packs++
	return nil
}

func (p *protector) addSegment(ctx context.Context, s recovery.Segment, data []byte) error {
	class, longest, stack := 1, largeLane, false
	if recovery.Blocks(s.Length, recoveryBlock) <= smallLane {
		class, longest, stack = 0, smallLane, true
	}
	if p.open[class] == nil {
		if err := p.reopen(ctx, class, s.Length, longest, stack); err != nil {
			return err
		}
	}
	o := p.open[class]
	start, ok := 0, false
	if o != nil {
		if start, ok = o.b.Place(s.Length, longest, stack); !ok {
			if err := p.flush(ctx, class); err != nil {
				return err
			}
		}
	}
	if !ok {
		b, err := recovery.NewBuilder(recovery.Geometry{
			Block: recoveryBlock, Data: p.lanes, Parity: recoveryParity,
			Stripes: int(recovery.Blocks(s.Length, recoveryBlock)),
		})
		if err != nil {
			return err
		}
		o = &openRecord{b: b}
		p.open[class] = o
		if start, ok = b.Place(s.Length, longest, stack); !ok {
			return errors.New("a pack does not fit into an empty recovery record")
		}
	}
	if err := o.b.Add(ctx, s, start, bytes.NewReader(data)); err != nil {
		p.open[class] = nil
		return err
	}
	o.dirty = true
	return nil
}

// reopen continues the emptiest record that has room for a segment, if
// there is one.
func (p *protector) reopen(ctx context.Context, class int, length int64, longest int, stack bool) error {
	var best *recovery.Info
	for _, i := range p.cat.Records() {
		if i.Block != recoveryBlock || i.Data != p.lanes || i.Parity != recoveryParity ||
			i.Stripes > longest || (class == 1) != (i.Stripes > smallLane) || !i.Room(length, longest, stack) {
			continue
		}
		if best == nil || i.Used() < best.Used() {
			best = i
		}
	}
	if best == nil {
		return nil
	}
	b, err := recovery.LoadBuilder(ctx, p.r.store, best.ID)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// The record is damaged. Its packs count as uncovered from now on.
		p.drop(best.ID)
		return nil
	}
	id := best.ID
	p.open[class] = &openRecord{b: b, from: &id}
	return nil
}

// drop forgets a record and deletes it at the end of the run.
func (p *protector) drop(id recovery.ID) {
	p.cat.Remove(id)
	p.stale = append(p.stale, id)
	p.changed = true
}

// flush stores a record that was filled.
func (p *protector) flush(ctx context.Context, class int) error {
	o := p.open[class]
	p.open[class] = nil
	if o == nil || !o.dirty {
		return nil
	}
	return p.replace(ctx, o.b, o.from)
}

// replace stores a record, then deletes the one it takes the place of.
func (p *protector) replace(ctx context.Context, b *recovery.Builder, old *recovery.ID) error {
	info, err := b.Put(ctx, p.r.store, p.lim)
	if err != nil {
		return fmt.Errorf("a recovery record could not be written: %w", err)
	}
	p.changed = true
	p.cat.Add(info)
	if old == nil || *old == info.ID {
		return nil
	}
	p.cat.Remove(*old)
	return p.r.store.Delete(ctx, old.Name())
}

// flushAll stores both records being filled.
func (p *protector) flushAll(ctx context.Context) error {
	for class := range p.open {
		if err := p.flush(ctx, class); err != nil {
			return err
		}
	}
	return nil
}

// forget takes packs that are about to be deleted out of their records.
// The packs must still be there: their data is taken out of the parity
// again, so the packs that stay need not be read.
func (p *protector) forget(ctx context.Context, gone []pack.ID, sizes map[pack.ID]int64) error {
	if err := p.flushAll(ctx); err != nil {
		return err
	}
	leaving := map[recovery.ID]map[recovery.Segment]bool{}
	for _, id := range gone {
		for _, s := range packSegments(id, sizes[id]) {
			for _, rec := range p.cat.Find(s.Key()) {
				if leaving[rec] == nil {
					leaving[rec] = map[recovery.Segment]bool{}
				}
				leaving[rec][s] = true
			}
		}
	}
	ids := make([]recovery.ID, 0, len(leaving))
	for id := range leaving {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return bytes.Compare(ids[i][:], ids[j][:]) < 0 })
	for _, id := range ids {
		if err := p.forgetIn(ctx, id, leaving[id]); err != nil {
			return err
		}
	}
	return nil
}

func (p *protector) forgetIn(ctx context.Context, id recovery.ID, gone map[recovery.Segment]bool) error {
	for _, i := range p.cat.Records() {
		if i.ID == id && len(i.Refs) == len(gone) {
			p.drop(id)
			return nil
		}
	}
	b, err := recovery.LoadBuilder(ctx, p.r.store, id)
	if err == nil {
		for i := b.Len() - 1; i >= 0 && err == nil; i-- {
			s := b.Members()[i].Segment
			if !gone[s] {
				continue
			}
			var data []byte
			if data, err = p.r.getRange(ctx, s.Name, s.Offset, s.Length); err == nil {
				err = b.Remove(ctx, i, bytes.NewReader(data))
			}
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		// The record or the pack is damaged: the next run covers the packs
		// that stay anew.
		p.drop(id)
		return nil
	}
	return p.replace(ctx, b, &id)
}

// rest covers every indexed pack that no record covers: those of runs
// before recovery records were turned on, of an interrupted run, and those
// whose record is damaged or lists packs that are gone. Packs that are
// damaged themselves are returned; they are left to a repair.
func (p *protector) rest(ctx context.Context, l *lock.Lock, rep *runner.Reporter) (damaged []pack.ID, err error) {
	idx, err := p.r.index(ctx)
	if err != nil {
		return nil, err
	}
	recs := idx.Records()
	live := map[recovery.Key]bool{}
	for _, rec := range recs {
		for _, s := range packSegments(rec.ID, int64(rec.Size)) {
			live[s.Key()] = true
		}
	}
	if err := p.flushAll(ctx); err != nil {
		return nil, err
	}
	// With a damaged index file the packs it listed are not known, but they
	// are there, and may be all that some snapshots have. A repair brings the
	// index back; until then no record goes.
	complete := len(p.r.IndexProblems()) == 0
	for _, i := range p.cat.Records() {
		if !complete {
			break
		}
		all := true
		for _, ref := range i.Refs {
			all = all && live[ref.Key]
		}
		if !all || p.cat.Redundant(i, func(recovery.Key) bool { return true }) {
			p.drop(i.ID)
		}
	}
	for _, id := range append([]recovery.ID(nil), p.cat.Damaged...) {
		p.drop(id)
	}
	var todo []pack.Record
	var total int64
	for _, rec := range recs {
		if !covered(p.cat, rec.ID, int64(rec.Size)) {
			todo = append(todo, rec)
			total += int64(rec.Size)
		}
	}
	if len(todo) == 0 {
		return nil, nil
	}
	rep.Start(backup.PhaseProtect, int64(len(todo)), total)
	defer rep.End()
	for _, rec := range todo {
		if err := l.Check(); err != nil {
			return damaged, err
		}
		ok, err := p.read(ctx, rec)
		if err != nil {
			return damaged, err
		}
		if !ok {
			damaged = append(damaged, rec.ID)
		}
		rep.Add(1, int64(rec.Size), rec.ID.String())
	}
	return damaged, nil
}

// read covers a pack that is in the store. It reports false when the pack
// is damaged or missing.
func (p *protector) read(ctx context.Context, rec pack.Record) (bool, error) {
	segs := packSegments(rec.ID, int64(rec.Size))
	if len(segs) == 1 {
		data, err := p.r.getObject(ctx, dataDir, ".pack", rec.ID, int64(rec.Size))
		if err != nil || uint64(len(data)) != rec.Size {
			return false, ctx.Err()
		}
		return true, p.add(ctx, rec.ID, data)
	}
	// Too large to hold: check it first, then read it slice by slice.
	name := objectName(dataDir, ".pack", rec.ID)
	if err := p.r.hashObject(ctx, name, rec.ID); err != nil {
		return false, ctx.Err()
	}
	for _, s := range segs {
		if p.cat.Covers(s.Key()) {
			continue
		}
		data, err := p.r.getRange(ctx, name, s.Offset, s.Length)
		if err != nil {
			return false, ctx.Err()
		}
		if err := p.addSegment(ctx, s, data); err != nil {
			return false, err
		}
	}
	p.packs++
	return true, nil
}

// finish stores the records being filled, deletes those that were replaced
// and writes the catalog.
func (p *protector) finish(ctx context.Context) error {
	if err := p.flushAll(ctx); err != nil {
		return err
	}
	for _, id := range p.stale {
		if p.cat.Has(id) {
			continue // made again with the same content, so with the same name
		}
		if err := p.r.store.Delete(ctx, id.Name()); err != nil {
			return err
		}
	}
	p.stale = nil
	if !p.changed {
		return nil
	}
	p.changed = false
	return p.cat.Save(ctx, p.r.store)
}

// --- second copies -----------------------------------------------------------------

// copiedDirs are the folders whose objects get a second copy: they are
// small, and a repository is of little use without them.
var copiedDirs = []struct{ dir, ext string }{{keysDir, ".key"}, {snapshotDir, ".snap"}, {pinDir, ""}}

// validCopy accepts the content of an object in copiedDirs. The content of
// keys and snapshots must match their names.
func validCopy(name, ext string) func([]byte) bool {
	return func(data []byte) bool {
		id, ok := idFromName(name, ext)
		return ok && (ext == "" || sha256Of(data) == id)
	}
}

// syncCopies keeps a second copy of the manifest, the keys, the snapshots
// and the pins next to the records. Copies of objects that are gone are
// deleted, so a repair never brings back what was removed on purpose.
func (r *Repository) syncCopies(ctx context.Context) error {
	have, err := recovery.Copies(ctx, r.store)
	if err != nil {
		return err
	}
	if err := recovery.SaveCopy(ctx, r.store, backup.ManifestName, recovery.ValidManifest); err != nil {
		return err
	}
	delete(have, backup.ManifestName)
	for _, d := range copiedDirs {
		if err := r.syncCopiesOf(ctx, d.dir, d.ext, have); err != nil {
			return err
		}
	}
	for name := range have {
		if err := r.store.Delete(ctx, recovery.CopyName(name)); err != nil {
			return err
		}
	}
	return nil
}

// syncCopiesOf copies the objects of one folder that have no copy yet and
// takes every object that is there out of have.
func (r *Repository) syncCopiesOf(ctx context.Context, dir, ext string, have map[string]int64) error {
	var todo []string
	if err := r.listIDs(ctx, dir, ext, func(_ pack.ID, i backend.Info) error {
		if size, ok := have[i.Name]; !ok || size != i.Size {
			todo = append(todo, i.Name)
		}
		delete(have, i.Name)
		return nil
	}); err != nil {
		return err
	}
	for _, name := range todo {
		// An object that is damaged keeps the copy it has; a check or a
		// repair says so.
		if err := recovery.SaveCopy(ctx, r.store, name, validCopy(name, ext)); err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return nil
}

// syncKeyCopies makes the second copies of the key files follow them at
// once, so that a replaced passphrase does not go on working through its
// copy. A repository without recovery records has no copies and gets none.
func (r *Repository) syncKeyCopies(ctx context.Context) error {
	have, err := recovery.Copies(ctx, r.store)
	if err != nil || len(have) == 0 {
		return err
	}
	for name := range have {
		if _, isKey := idFromName(name, ".key"); !isKey {
			delete(have, name)
		}
	}
	if err := r.syncCopiesOf(ctx, keysDir, ".key", have); err != nil {
		return err
	}
	for name := range have {
		if err := r.store.Delete(ctx, recovery.CopyName(name)); err != nil {
			return err
		}
	}
	return nil
}

// --- the public side ---------------------------------------------------------------

// RecoveryInfo says how much of a repository its recovery records cover.
type RecoveryInfo struct {
	Records   int      `json:"records"`
	Bytes     int64    `json:"bytes"`             // the space they take
	Covered   int      `json:"covered"`           // packs that can be repaired
	Uncovered int      `json:"uncovered"`         // packs no record covers yet
	Damaged   []string `json:"damaged,omitempty"` // records that are damaged themselves
}

// recoveryInfo counts what a catalog covers of the given packs.
func recoveryInfo(cat *recovery.Catalog, sizes map[pack.ID]int64) *RecoveryInfo {
	ri := &RecoveryInfo{Records: cat.Len() + len(cat.Damaged), Bytes: cat.Bytes()}
	for id, size := range sizes {
		if covered(cat, id, size) {
			ri.Covered++
		} else {
			ri.Uncovered++
		}
	}
	for _, id := range cat.Damaged {
		addProblem(&ri.Damaged, id.String())
	}
	return ri
}

// Recovery returns the state of the recovery records, nil when there are
// none. It needs no key.
func (r *Repository) Recovery(ctx context.Context) (*RecoveryInfo, error) {
	if has, err := r.Protected(ctx); err != nil || !has {
		return nil, err
	}
	cat, err := recovery.Load(ctx, r.store)
	if err != nil {
		return nil, err
	}
	sizes := map[pack.ID]int64{}
	if err := r.listIDs(ctx, dataDir, ".pack", func(id pack.ID, i backend.Info) error {
		sizes[id] = i.Size
		return nil
	}); err != nil {
		return nil, err
	}
	return recoveryInfo(cat, sizes), nil
}

// ProtectResult counts what Protect did.
type ProtectResult struct {
	Packs   int      `json:"packs"`             // packs covered that were not before
	Damaged []string `json:"damaged,omitempty"` // packs that are damaged, so nothing covers them
}

func checkPercent(p int) error {
	if !recovery.ValidPercent(p) {
		return fmt.Errorf("recovery records take %d to %d percent of space", recovery.MinPercent, recovery.MaxPercent)
	}
	return nil
}

// Protect brings the recovery records up to date: it covers every pack
// that is not covered yet, with parity of about percent of the data. A
// backup run with BackupOptions.Recovery does the same at its end. 0 takes
// recovery.DefaultPercent.
func (r *Repository) Protect(ctx context.Context, opts *backup.Options, percent int) (*ProtectResult, error) {
	if percent == 0 {
		percent = recovery.DefaultPercent
	}
	if err := checkPercent(percent); err != nil {
		return nil, err
	}
	if _, err := r.getCodec(); err != nil {
		return nil, err
	}
	rep := runner.New(opts, backup.NewRunID(opts.Now()))
	l, err := r.lock(ctx, opts, "protect")
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))
	if err := r.LoadIndex(ctx); err != nil {
		return nil, err
	}
	p, err := r.newProtector(ctx, percent, runner.NewLimiter(opts.Limit))
	if err != nil {
		return nil, err
	}
	return r.protectRest(ctx, p, l, rep)
}

// protectRest covers what p does not cover yet and stores everything.
func (r *Repository) protectRest(ctx context.Context, p *protector, l *lock.Lock, rep *runner.Reporter) (*ProtectResult, error) {
	damaged, err := p.rest(ctx, l, rep)
	if err != nil {
		return nil, err
	}
	if err := l.Check(); err != nil {
		return nil, err
	}
	if err := p.finish(ctx); err != nil {
		return nil, err
	}
	if err := r.syncCopies(ctx); err != nil {
		return nil, fmt.Errorf("the second copies of the backup's keys and snapshots could not be written: %w", err)
	}
	res := &ProtectResult{Packs: p.packs}
	for _, id := range damaged {
		addProblem(&res.Damaged, id.String())
	}
	return res, nil
}

// Unprotect deletes the recovery records and second copies and frees their
// space.
func (r *Repository) Unprotect(ctx context.Context, opts *backup.Options) error {
	l, err := r.lock(ctx, opts, "protect")
	if err != nil {
		return err
	}
	defer l.Release(context.WithoutCancel(ctx))
	return recovery.Clear(ctx, r.store)
}

// Protected reports whether the repository has recovery records.
func (r *Repository) Protected(ctx context.Context) (bool, error) {
	return recovery.Exists(ctx, r.store)
}
