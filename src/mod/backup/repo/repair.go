package repo

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/index"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// RepairOptions tune Repair.
type RepairOptions struct {
	// Share of the packs to read in search of damage. 1 reads everything.
	// Less than 1 is a scrub: it goes on where the last one stopped, so
	// repeated runs read the whole repository slice by slice. 0 only looks
	// at names and sizes.
	Share float64
	// From is another backup to take lost data from: a copy of this
	// repository, or another one that holds the same files (unlocked, and
	// not encrypted with a key of its own).
	From *Repository
	// Hold leaves packs that are past repair where they are and reports
	// them as problems, instead of saving what is left of them and giving
	// them up. Unattended scrubs hold, since a read error may pass.
	Hold bool
}

// LostFile is a file or folder of a snapshot that cannot be restored in
// full.
type LostFile struct {
	Snapshot string `json:"snapshot"` // the newest snapshot that has it
	Path     string `json:"path"`
	Folder   bool   `json:"folder,omitempty"` // the folder itself cannot be read
}

// RepairResult describes what a repair found and did. Lists are capped, at
// 100 entries or at MaxErrors for lost files.
type RepairResult struct {
	Packs     int   `json:"packs"`
	PacksRead int   `json:"packsRead"`
	BytesRead int64 `json:"bytesRead"`
	// RoundDone is set when this run read the last part of the repository.
	RoundDone bool `json:"roundDone"`

	Damaged        int      `json:"damaged"`              // packs found damaged or missing
	Rebuilt        int      `json:"rebuilt"`              // of those, repaired here
	Fetched        int      `json:"fetched"`              // of those, copied from the other backup
	Dropped        []string `json:"dropped,omitempty"`    // of those, past repair; what was still good in them is kept
	SavedBlobs     int      `json:"savedBlobs,omitempty"` // pieces of data saved from dropped packs
	Objects        []string `json:"objects,omitempty"`    // keys, snapshots and the like written again from their second copies
	Indexed        int      `json:"indexed"`              // packs that were missing from the index
	RecordsRenewed int      `json:"recordsRenewed"`       // damaged recovery records made again

	LostFiles     []LostFile `json:"lostFiles,omitempty"`
	LostCount     int        `json:"lostCount"`
	LostSnapshots []string   `json:"lostSnapshots,omitempty"` // snapshots whose own data is past repair
	Problems      []string   `json:"problems,omitempty"`      // anything else that is still wrong

	Recovery *RecoveryInfo `json:"recovery,omitempty"`
}

// Clean reports whether everything is in order now, damage that was
// repaired included.
func (r *RepairResult) Clean() bool {
	return r.LostCount == 0 && len(r.LostSnapshots) == 0 && len(r.Problems) == 0
}

// Found reports whether something was damaged.
func (r *RepairResult) Found() bool {
	return r.Damaged > 0 || len(r.Objects) > 0 || r.Indexed > 0 || r.RecordsRenewed > 0
}

// repairRun is one Repair.
type repairRun struct {
	r     *Repository
	ro    RepairOptions
	opts  *backup.Options
	rep   *runner.Reporter
	l     *lock.Lock
	lim   *runner.Limiter
	codec *crypto.Codec // nil without the key
	idx   *index.Index  // nil without the key
	cat   *recovery.Catalog
	prot  *protector
	res   *RepairResult

	inData  map[pack.ID]int64 // the packs that are there
	sizes   map[pack.ID]int64 // the packs that should be, with their right size
	bad     map[pack.ID]bool
	scrub   recovery.Scrub
	from    string // the part this run reads: ids above from and up to to
	to      string
	reindex bool // the index files have to be written again
}

// Repair finds damage and repairs what it can: from the recovery records,
// from second copies, and from ro.From. What is past repair is taken out of
// the index, so the next backup run stores it again if the source still has
// it, and the files in snapshots that this costs are listed.
//
// Without the key of an encrypted repository it still repairs packs, keys
// and snapshots, which are checked by their hashes.
func (r *Repository) Repair(ctx context.Context, opts *backup.Options, ro RepairOptions) (*RepairResult, error) {
	l, err := r.lock(ctx, opts, "repair")
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))
	p := &repairRun{
		r: r, ro: ro, opts: opts, l: l, res: &RepairResult{}, bad: map[pack.ID]bool{},
		rep: runner.New(opts, backup.NewRunID(opts.Now())), lim: runner.NewLimiter(opts.Limit),
	}
	p.codec, _ = r.getCodec()
	for _, step := range []func(context.Context) error{
		p.objects, p.load, p.find, p.repair, p.fixIndex, p.lost, p.renew,
	} {
		if err := l.Check(); err != nil {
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

// objects repairs the keys, snapshots and pins from their second copies.
func (p *repairRun) objects(ctx context.Context) error {
	copies, err := recovery.Copies(ctx, p.r.store)
	if err != nil {
		return err
	}
	for _, d := range copiedDirs {
		if err := p.objectsIn(ctx, d.dir, d.ext, copies); err != nil {
			return err
		}
	}
	return p.keysFrom(ctx)
}

// FixKeys writes damaged and missing keys again, from their second copies
// or from a copy of this repository (from, which may be nil). Repair does
// the same, but an encrypted repository cannot be unlocked for it while the
// key is damaged. It returns the names of the keys it wrote.
func (r *Repository) FixKeys(ctx context.Context, from *Repository) ([]string, error) {
	if !r.Encrypted() {
		return nil, nil
	}
	copies, err := recovery.Copies(ctx, r.store)
	if err != nil {
		return nil, err
	}
	p := &repairRun{r: r, ro: RepairOptions{From: from}, res: &RepairResult{}}
	if err := p.objectsIn(ctx, keysDir, ".key", copies); err != nil {
		return p.res.Objects, err
	}
	return p.res.Objects, p.keysFrom(ctx)
}

// objectsIn repairs the objects of one folder.
func (p *repairRun) objectsIn(ctx context.Context, dir, ext string, copies map[string]int64) error {
	names := map[string]bool{} // whether it is there
	if err := p.r.listIDs(ctx, dir, ext, func(_ pack.ID, i backend.Info) error {
		names[i.Name] = true
		return nil
	}); err != nil {
		return err
	}
	for name := range copies {
		if _, ok := idFromName(name, ext); ok && strings.HasPrefix(name, dir) {
			names[name] = names[name]
		}
	}
	sorted := make([]string, 0, len(names))
	for name := range names {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	for _, name := range sorted {
		if err := p.object(ctx, dir, ext, name, names[name]); err != nil {
			return err
		}
	}
	return nil
}

// object repairs one small object.
func (p *repairRun) object(ctx context.Context, dir, ext, name string, there bool) error {
	valid := validCopy(name, ext)
	var rerr error
	if there {
		data, err := p.r.getAll(ctx, name, recovery.MaxCopy)
		if err == nil && valid(data) {
			return nil
		}
		if rerr = err; err != nil {
			if err := p.alive(ctx); err != nil {
				return err
			}
		}
	}
	ok, err := recovery.RestoreCopy(ctx, p.r.store, name, valid)
	if err != nil {
		return err
	}
	if !ok && p.ro.From != nil {
		if data, err := p.ro.From.getAll(ctx, name, recovery.MaxCopy); err == nil && valid(data) {
			if err := p.r.store.Put(ctx, name, bytes.NewReader(data), int64(len(data))); err != nil {
				return err
			}
			ok = true
		}
	}
	if ok {
		addProblem(&p.res.Objects, name)
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if dir != snapshotDir {
		if there {
			addProblem(&p.res.Problems, name+" is damaged and there is no second copy of it")
		}
		return nil
	}
	id, _ := idFromName(name, ext)
	addProblem(&p.res.LostSnapshots, id.String())
	// It is of no use any more, and it would keep a prune from running. One
	// that only cannot be read now stays.
	if there && rerr == nil {
		return p.r.store.Delete(ctx, name)
	}
	return nil
}

// keysFrom takes the keys of a copy of this repository when none is left
// here, without which nothing of it could be read.
func (p *repairRun) keysFrom(ctx context.Context) error {
	if p.ro.From == nil || !p.r.Encrypted() || p.ro.From.ID() != p.r.ID() {
		return nil
	}
	if _, err := p.r.keyFiles(ctx); !errors.Is(err, backup.ErrCorrupt) {
		return nil
	}
	keys, err := p.ro.From.keyFiles(ctx)
	if err != nil {
		return nil
	}
	for _, k := range keys {
		name := objectName(keysDir, ".key", k.id)
		data, err := p.ro.From.getObject(ctx, keysDir, ".key", k.id, crypto.MaxKeyFile)
		if err != nil {
			continue
		}
		if err := p.r.store.Put(ctx, name, bytes.NewReader(data), int64(len(data))); err != nil {
			return err
		}
		addProblem(&p.res.Objects, name)
	}
	return nil
}

// alive returns an error when the location does not answer any more, so
// that a lost connection is never taken for damage.
func (p *repairRun) alive(ctx context.Context) error {
	if _, err := backup.ReadManifest(ctx, p.r.store); err != nil {
		return fmt.Errorf("the backup location cannot be read, so the repair stopped: %w", err)
	}
	return nil
}

// load finds out which packs there should be.
func (p *repairRun) load(ctx context.Context) error {
	var err error
	if p.cat, err = recovery.Load(ctx, p.r.store); err != nil {
		return err
	}
	p.prot = p.protector()
	p.inData, p.sizes = map[pack.ID]int64{}, map[pack.ID]int64{}
	if err := p.r.listIDs(ctx, dataDir, ".pack", func(id pack.ID, i backend.Info) error {
		p.inData[id] = i.Size
		return nil
	}); err != nil {
		return err
	}
	complete := false // whether the index knows every pack
	if p.codec != nil {
		if err := p.r.LoadIndex(ctx); err != nil {
			return err
		}
		if p.idx, err = p.r.index(ctx); err != nil {
			return err
		}
		complete = len(p.r.IndexProblems()) == 0
		p.reindex = !complete
		for id := range p.inData {
			complete = complete && p.idx.HasPack(id)
		}
	}
	for id, size := range p.inData {
		p.sizes[id] = size
	}
	if !complete {
		// The recovery records know packs too.
		for _, i := range p.cat.Records() {
			rec, err := recovery.Read(ctx, p.r.store, i.ID)
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				continue
			}
			for _, m := range rec.Members {
				if id, ok := idFromName(m.Name, ".pack"); ok && m.Name == objectName(dataDir, ".pack", id) {
					p.sizes[id] = m.Size
				}
			}
		}
	}
	if p.idx != nil {
		for _, rec := range p.idx.Records() {
			p.sizes[rec.ID] = int64(rec.Size)
		}
	}
	p.res.Packs = len(p.sizes)
	return nil
}

// find looks for damaged packs.
func (p *repairRun) find(ctx context.Context) error {
	ids := make([]pack.ID, 0, len(p.sizes))
	var total int64
	for id, size := range p.sizes {
		ids = append(ids, id)
		total += size
		have, ok := p.inData[id]
		switch {
		case !ok || have != size:
			p.bad[id] = true
		case p.idx != nil && !p.idx.HasPack(id):
			if _, err := p.r.packHeader(ctx, p.codec, id, size); err != nil {
				if err := p.alive(ctx); err != nil {
					return err
				}
				p.bad[id] = true
			}
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })

	// Objects are named by hashes, so a part of the repository is a range
	// of ids, for packs and recovery records alike.
	p.scrub = recovery.LoadScrub(ctx, p.r.store)
	quota := total
	if p.ro.Share < 1 {
		p.from = p.scrub.Next
		quota = max(1, int64(p.ro.Share*float64(total)))
	}
	if p.ro.Share <= 0 {
		return nil
	}
	var pick []pack.ID
	var bytes int64
	p.to = "~" // above every id
	for _, id := range ids {
		if id.String() <= p.from {
			continue
		}
		if bytes >= quota {
			p.to = pick[len(pick)-1].String()
			break
		}
		pick = append(pick, id)
		bytes += p.sizes[id]
	}
	p.rep.Start(backup.PhaseVerify, int64(len(pick)), bytes)
	defer p.rep.End()
	for _, id := range pick {
		if err := p.l.Check(); err != nil {
			return err
		}
		if !p.bad[id] {
			if err := p.r.hashObject(ctx, objectName(dataDir, ".pack", id), id); err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if !errors.Is(err, backup.ErrCorrupt) {
					if err := p.alive(ctx); err != nil {
						return err
					}
				}
				p.bad[id] = true
			}
			p.res.PacksRead++
			p.res.BytesRead += p.sizes[id]
		}
		p.rep.Add(1, p.sizes[id], id.String())
	}
	return nil
}

func (p *repairRun) badIDs() []pack.ID {
	ids := make([]pack.ID, 0, len(p.bad))
	for id := range p.bad {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i].String() < ids[j].String() })
	return ids
}

// repair rebuilds damaged packs, or fetches them from the other backup.
func (p *repairRun) repair(ctx context.Context) error {
	p.res.Damaged = len(p.bad)
	if len(p.bad) == 0 {
		return nil
	}
	p.rep.Start(backup.PhaseRepair, int64(len(p.bad)), -1)
	defer p.rep.End()
	fixed := func(id pack.ID) {
		delete(p.bad, id)
		p.inData[id] = p.sizes[id]
		p.rep.Add(1, p.sizes[id], id.String())
	}
	fix := recovery.NewRepairer(p.r.store, p.cat, p.lim)
	rebuild := func() error {
		// One repaired pack can be what another one needs.
		for again := true; again; {
			again = false
			for _, id := range p.badIDs() {
				if err := p.l.Check(); err != nil {
					return err
				}
				err := fix.Repair(ctx, packSegments(id, p.sizes[id]))
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if err != nil {
					p.rep.Info("a damaged pack could not be rebuilt", "pack", id.String(), "err", err)
					continue
				}
				p.res.Rebuilt++
				again = true
				fixed(id)
			}
		}
		return nil
	}
	if err := rebuild(); err != nil || p.ro.From == nil || len(p.bad) == 0 {
		return err
	}
	before := p.res.Fetched
	for _, id := range p.badIDs() {
		if err := p.l.Check(); err != nil {
			return err
		}
		size, err := p.fetch(ctx, id)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			continue
		}
		p.sizes[id] = size
		p.res.Fetched++
		fixed(id)
	}
	if p.res.Fetched > before {
		return rebuild()
	}
	return nil
}

// fetch copies a whole pack from the other backup.
func (p *repairRun) fetch(ctx context.Context, id pack.ID) (int64, error) {
	name := objectName(dataDir, ".pack", id)
	st, err := p.ro.From.store.Stat(ctx, name)
	if err != nil {
		return 0, err
	}
	rc, err := p.ro.From.store.Get(ctx, name, 0, -1)
	if err != nil {
		return 0, err
	}
	defer rc.Close()
	return st.Size, recovery.CopyFrom(ctx, p.r.store, name, st.Size, id, rc, p.lim)
}

// fixIndex gives up what is past repair: the packs' good blobs go into new
// packs, then the damaged ones leave the index and the disk. It also brings
// back packs the index does not list.
func (p *repairRun) fixIndex(ctx context.Context) error {
	if p.idx == nil {
		for _, id := range p.badIDs() {
			addProblem(&p.res.Problems, fmt.Sprintf("pack %s is past repair; unlock the backup to save what is left of it", id))
		}
		return nil
	}
	// Look again before anything is given up.
	gone := map[pack.ID]bool{}
	for _, id := range p.badIDs() {
		err := p.r.hashObject(ctx, objectName(dataDir, ".pack", id), id)
		if err == nil {
			delete(p.bad, id)
			continue
		}
		if err := p.alive(ctx); err != nil {
			return err
		}
		gone[id] = true
	}
	if p.ro.Hold {
		for id := range gone {
			addProblem(&p.res.Problems, fmt.Sprintf("pack %s is damaged and could not be rebuilt; a repair saves what is left of it", id))
			delete(gone, id)
		}
	}
	for id, size := range p.inData {
		if gone[id] || p.idx.HasPack(id) {
			continue
		}
		entries, err := p.r.packHeader(ctx, p.codec, id, size)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			addProblem(&p.res.Problems, fmt.Sprintf("pack %s has an unreadable header: %v", id, err))
			continue
		}
		p.idx.Add(pack.Record{ID: id, Size: uint64(size), Entries: entries})
		p.res.Indexed++
		p.reindex = true
	}
	if len(gone) > 0 {
		p.reindex = true
		if err := p.salvage(ctx, gone); err != nil {
			return err
		}
	}
	if !p.reindex {
		return nil
	}
	if err := p.l.Check(); err != nil {
		return err
	}
	if _, err := p.r.compactIndex(ctx, p.idx); err != nil {
		return err
	}
	for id := range gone {
		if p.idx.HasPack(id) {
			p.res.Rebuilt++ // every blob was saved, which gave the same pack
			continue
		}
		addProblem(&p.res.Dropped, id.String())
		if err := p.r.store.Delete(ctx, objectName(dataDir, ".pack", id)); err != nil {
			return err
		}
	}
	sort.Strings(p.res.Dropped)
	return nil
}

// salvage takes packs out of the index and stores the blobs that are only
// in them again, as far as they can be read here or in the other backup.
func (p *repairRun) salvage(ctx context.Context, gone map[pack.ID]bool) error {
	var recs []pack.Record
	for id := range gone {
		if rec, ok := p.idx.Pack(id); ok {
			recs = append(recs, rec)
		}
	}
	p.idx.Remove(gone)
	out := newPacker(ctx, p.r, p.codec, p.idx, p.lim, 1)
	if p.cat.Len() > 0 {
		out.protect = p.prot
	}
	for _, rec := range recs {
		offsets := pack.Offsets(rec.Entries)
		for i, e := range rec.Entries {
			if !out.reserve(e.ID) {
				continue
			}
			box, err := p.blob(ctx, rec.ID, e, int64(offsets[i]))
			if ctx.Err() != nil {
				out.finish(false)
				return ctx.Err()
			}
			if err != nil {
				out.release(e.ID)
				continue
			}
			out.addBox(e.Type, e.ID, int(e.Length), box)
			p.res.SavedBlobs++
		}
	}
	return out.finish(true)
}

// blob reads the box of a blob from a damaged pack, or makes it again from
// the other backup.
func (p *repairRun) blob(ctx context.Context, id pack.ID, e pack.Entry, off int64) ([]byte, error) {
	matches := func(data []byte) bool {
		return len(data) == int(e.Length) && pack.ID(p.codec.ID(data)) == e.ID
	}
	box, err := p.r.getRange(ctx, objectName(dataDir, ".pack", id), off, int64(e.Stored))
	if err == nil {
		var data []byte
		if data, err = p.codec.Open(box, p.r.maxBlob(e.Type)); err == nil && matches(data) {
			return box, nil
		}
	}
	if p.ro.From != nil && p.ro.From.Unlocked() {
		if data, ferr := p.ro.From.readBlob(ctx, e.Type, e.ID); ferr == nil && matches(data) {
			return p.codec.Seal(data, true)
		}
	}
	if err == nil {
		err = backup.ErrCorrupt
	}
	return nil, err
}

// lost lists the files in snapshots that cannot be restored any more.
func (p *repairRun) lost(ctx context.Context) error {
	if p.idx == nil || (p.ro.Share < 1 && len(p.res.Dropped) == 0) {
		return nil
	}
	snaps, err := p.r.Snapshots(ctx)
	if err != nil {
		return err
	}
	seen := map[pack.ID]bool{}
	for i := len(snaps) - 1; i >= 0; i-- {
		if err := p.lostIn(ctx, snaps[i], snaps[i].Tree, "", seen); err != nil {
			return err
		}
	}
	return nil
}

func (p *repairRun) lostIn(ctx context.Context, s *Snapshot, id pack.ID, dir string, seen map[pack.ID]bool) error {
	if seen[id] {
		return nil
	}
	seen[id] = true
	if err := ctx.Err(); err != nil {
		return err
	}
	lose := func(path string, folder bool) {
		p.res.LostCount++
		if len(p.res.LostFiles) < MaxErrors {
			p.res.LostFiles = append(p.res.LostFiles, LostFile{Snapshot: s.ID.String(), Path: path, Folder: folder})
		}
	}
	// Not from the cache: the tree may be gone since it was read.
	if !p.idx.Has(id) {
		lose(dir, true)
		return nil
	}
	t, err := p.r.LoadTree(ctx, id)
	if err != nil {
		lose(dir, true)
		return ctx.Err()
	}
	for i := range t.Nodes {
		n := &t.Nodes[i]
		name := n.Name
		if dir != "" {
			name = dir + "/" + n.Name
		}
		switch n.Type {
		case TypeDir:
			if err := p.lostIn(ctx, s, *n.Subtree, name, seen); err != nil {
				return err
			}
		case TypeFile:
			for _, c := range n.Content {
				if !p.idx.Has(c) {
					lose(name, false)
					break
				}
			}
		}
	}
	return nil
}

// protector continues the records that are there.
func (p *repairRun) protector() *protector {
	out := &protector{r: p.r, lim: p.lim, cat: p.cat, lanes: recovery.Lanes(recoveryParity, recovery.DefaultPercent)}
	if recs := p.cat.Records(); len(recs) > 0 {
		out.lanes = recs[0].Data
	}
	return out
}

// renew checks the recovery records themselves, makes damaged ones again
// and notes how far a scrub has come.
func (p *repairRun) renew(ctx context.Context) error {
	damaged := append([]recovery.ID(nil), p.cat.Damaged...)
	if p.ro.Share > 0 {
		for _, i := range p.cat.Records() {
			if s := i.ID.String(); s <= p.from || s > p.to {
				continue
			}
			rec, err := recovery.Read(ctx, p.r.store, i.ID)
			if err == nil {
				err = rec.Verify(ctx, p.r.store)
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err == nil {
				continue
			}
			if err := p.alive(ctx); err != nil {
				return err
			}
			damaged = append(damaged, i.ID)
			if p.idx != nil {
				p.prot.drop(i.ID)
			}
		}
	}
	has := p.cat.Len()+len(damaged) > 0
	switch {
	case has && p.idx != nil:
		pr, err := p.r.protectRest(ctx, p.prot, p.l, p.rep)
		if err != nil {
			return fmt.Errorf("the recovery records could not be brought up to date: %w", err)
		}
		p.res.RecordsRenewed = len(damaged)
		for _, id := range pr.Damaged {
			addProblem(&p.res.Problems, "pack "+id+" is damaged")
		}
	case has:
		for _, id := range damaged {
			addProblem(&p.res.Problems, fmt.Sprintf("recovery record %s is damaged; unlock the backup to make it again", id))
		}
	}
	if has {
		sizes := map[pack.ID]int64{}
		if p.idx != nil {
			for _, rec := range p.idx.Records() {
				sizes[rec.ID] = int64(rec.Size)
			}
		} else {
			for id, size := range p.inData {
				if !p.bad[id] {
					sizes[id] = size
				}
			}
		}
		p.res.Recovery = recoveryInfo(p.cat, sizes)
	}
	if p.ro.Share <= 0 {
		return nil
	}
	now := p.opts.Now().UTC()
	if p.from == "" || p.scrub.Started.IsZero() {
		p.scrub.Started = now
	}
	p.scrub.Next = p.to
	if p.to == "~" {
		p.scrub = recovery.Scrub{Completed: now}
		p.res.RoundDone = true
	}
	return p.scrub.Save(ctx, p.r.store)
}
