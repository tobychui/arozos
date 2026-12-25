package mirror

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/scan"
)

// The shape of a mirror's recovery records (FORMAT.md 7.5). Every stripe
// has four parity blocks, so a record is still of use after some of its
// files were replaced.
const (
	recoveryParity = 4
	// Files below largeFile share records with small blocks, so a file of a
	// few bytes does not cost a large block.
	largeFile  = 8 << 20
	smallBlock = 4 << 10
	smallGroup = 64 << 20 // data in one record
	smallCount = 4096     // files in one record
	largeBlock = 64 << 10
	// looseRecords is how many records with little in them may pile up
	// before their files are put together.
	looseRecords = 8
)

// largeGroup is the data in one record of large files. Larger files are
// covered in slices of this size. It is part of the format; only tests
// change it.
var largeGroup int64 = 320 << 20

// segments are the segments that cover a file, none if nothing can.
func segments(e Entry) []recovery.Segment {
	h, err := hex.DecodeString(e.Hash)
	if err != nil || len(h) != sha256.Size || e.Size < 1 {
		return nil
	}
	return recovery.Slice(e.Path, e.Size, [sha256.Size]byte(h), largeGroup)
}

func covered(cat *recovery.Catalog, segs []recovery.Segment) bool {
	for _, s := range segs {
		if !cat.Covers(s.Key()) {
			return false
		}
	}
	return len(segs) > 0
}

// ProtectResult says what bringing the recovery records up to date did.
type ProtectResult struct {
	Files int64 `json:"files"` // files covered that were not before
	Bytes int64 `json:"bytes"` //
	// Damaged files turned out to be damaged on the target. They are marked,
	// so the next run copies them again.
	Damaged      []string `json:"damaged,omitempty"`
	DamagedCount int64    `json:"damagedCount,omitempty"`
	Records      int      `json:"records"`     // records there are now
	RecordBytes  int64    `json:"recordBytes"` // the space they take
}

// keeper keeps the recovery records in step with the hash list.
type keeper struct {
	t     *Target
	list  *localList
	lk    *lock.Lock
	rep   *runner.Reporter
	lim   *runner.Limiter
	lanes int
	cat   *recovery.Catalog
	stale []recovery.ID

	changed bool
	bad     map[string]bool // damaged files, by key
	res     ProtectResult
}

// newKeeper needs the list that is on the target now. The caller closes it.
func (t *Target) newKeeper(list *localList, cat *recovery.Catalog, lk *lock.Lock, rep *runner.Reporter, lim *runner.Limiter) *keeper {
	return &keeper{
		t: t, list: list, lk: lk, rep: rep, lim: lim, cat: cat, bad: map[string]bool{},
		lanes: recovery.Lanes(recoveryParity, t.settings.Recovery),
	}
}

// localList is a copy of the hash list on this machine. Making recovery
// records and repairing read it several times, with hours in between, which
// is nothing to keep a connection open for.
type localList struct {
	f     *os.File
	order scan.Order
	prec  time.Duration
}

// fetchList copies the hash list here and checks all of it. Damage gives
// backup.ErrCorrupt.
func (t *Target) fetchList(ctx context.Context, opts *backup.Options) (*localList, error) {
	rc, err := t.tree.Get(ctx, HashListName, 0, -1)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	f, err := os.CreateTemp(opts.TempDir(), "arozbackup-*.list")
	if err != nil {
		return nil, fmt.Errorf("local temporary file: %w", err)
	}
	l := &localList{f: f}
	if _, err := io.Copy(f, backend.ContextReader(ctx, rc)); err != nil {
		l.Close()
		return nil, err
	}
	if err := l.each(ctx, func(Entry) error { return nil }); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// Close deletes the local copy.
func (l *localList) Close() {
	l.f.Close()
	os.Remove(l.f.Name())
}

// each calls fn for every entry. It can be called again, but not from fn.
func (l *localList) each(ctx context.Context, fn func(Entry) error) error {
	if _, err := l.f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	lr, err := newListReader(l.f, listFormat)
	if err != nil {
		return err
	}
	l.order, l.prec = lr.order, time.Duration(lr.header.Precision)
	for {
		e, err := lr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := fn(e); err != nil {
			return err
		}
	}
}

func (k *keeper) drop(id recovery.ID) {
	k.cat.Remove(id)
	k.stale = append(k.stale, id)
	k.changed = true
}

// tidy drops the records that are of no use or too little.
func (k *keeper) tidy(ctx context.Context) error {
	live := map[recovery.Key]bool{}
	if err := k.list.each(ctx, func(e Entry) error {
		for _, s := range segments(e) {
			live[s.Key()] = true
		}
		return nil
	}); err != nil {
		return err
	}
	for _, id := range append([]recovery.ID(nil), k.cat.Damaged...) {
		k.drop(id)
	}
	isLive := func(key recovery.Key) bool { return live[key] }
	loose := map[int][]recovery.ID{}
	for _, i := range k.cat.Records() {
		if worn(i, isLive) || k.cat.Redundant(i, isLive) {
			k.drop(i.ID)
			continue
		}
		full := int64(smallGroup)
		if i.Block == largeBlock {
			full = largeGroup
		}
		if int64(i.Used())*int64(i.Block) < full/4 && len(i.Refs) < smallCount/4 {
			loose[i.Block] = append(loose[i.Block], i.ID)
		}
	}
	for _, ids := range loose {
		if len(ids) > looseRecords {
			for _, id := range ids {
				k.drop(id)
			}
		}
	}
	return nil
}

// worn reports whether so many files of a record were replaced or removed
// that the rest is better covered by a new one. Their blocks count as lost,
// and half of the parity is to be left for real damage.
func worn(i *recovery.Info, live func(recovery.Key) bool) bool {
	dead := 0
	stripes := map[int]int{}
	for _, r := range i.Refs {
		if live(r.Key) {
			continue
		}
		dead += int(r.Blocks)
		for c := int(r.Start); c < int(r.Start)+int(r.Blocks); c++ {
			if stripes[c%i.Stripes]++; stripes[c%i.Stripes] > i.Parity/2 {
				return true
			}
		}
	}
	return dead*10 >= i.Used()*3 && dead > 0
}

// cover makes records for every file that has none.
func (k *keeper) cover(ctx context.Context) error {
	var files, size int64
	want := func(e Entry) []recovery.Segment {
		if segs := segments(e); !covered(k.cat, segs) {
			return segs
		}
		return nil
	}
	if err := k.list.each(ctx, func(e Entry) error {
		if want(e) != nil {
			files++
			size += e.Size
		}
		return nil
	}); err != nil {
		return err
	}
	if files == 0 {
		return nil
	}
	k.rep.Start(backup.PhaseProtect, files, size)
	defer k.rep.End()
	var small, large []Entry
	var smallBytes, largeBytes int64
	flushSmall := func() error {
		err := k.group(ctx, small, smallBlock)
		small, smallBytes = nil, 0
		return err
	}
	flushLarge := func() error {
		err := k.group(ctx, large, largeBlock)
		large, largeBytes = nil, 0
		return err
	}
	if err := k.list.each(ctx, func(e Entry) error {
		if want(e) == nil {
			return nil
		}
		switch {
		case e.Size > largeGroup:
			return k.sliced(ctx, e)
		case e.Size >= largeFile:
			if largeBytes+e.Size > largeGroup {
				if err := flushLarge(); err != nil {
					return err
				}
			}
			large, largeBytes = append(large, e), largeBytes+e.Size
		default:
			if smallBytes+e.Size > smallGroup || len(small) >= smallCount {
				if err := flushSmall(); err != nil {
					return err
				}
			}
			small, smallBytes = append(small, e), smallBytes+e.Size
		}
		return nil
	}); err != nil {
		return err
	}
	if err := flushSmall(); err != nil {
		return err
	}
	return flushLarge()
}

// errBadFile means a file is not what the hash list says.
var errBadFile = errors.New("the file is not what the hash list says")

// check tells damage from a file that something else changed, which the
// next run deals with by itself.
func (k *keeper) check(ctx context.Context, e Entry) error {
	info, err := k.t.tree.Stat(ctx, e.Path)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil && !info.IsDir && info.Size == e.Size && sameTime(info.ModTime, e.ModTime, k.list.prec) {
		k.bad[k.list.order.Key(e.Path)] = true
		listUpTo(&k.res.Damaged, &k.res.DamagedCount, e.Path)
		k.rep.Warning(e.Path, "the copy is damaged; the next run copies it again")
	}
	return nil
}

func (k *keeper) done(e Entry) {
	k.res.Files++
	k.res.Bytes += e.Size
}

// group makes one record of some files.
func (k *keeper) group(ctx context.Context, files []Entry, block int) error {
	for len(files) > 0 {
		if err := k.lk.Check(); err != nil {
			return err
		}
		bad, info, err := k.try(ctx, files, block)
		if err != nil {
			return err
		}
		if bad >= 0 {
			// Its data is in the parity already: start over without it.
			if err := k.check(ctx, files[bad]); err != nil {
				return err
			}
			files = append(files[:bad:bad], files[bad+1:]...)
			continue
		}
		if info != nil {
			k.add(info)
		}
		return nil
	}
	return nil
}

func (k *keeper) add(i *recovery.Info) {
	k.cat.Add(i)
	k.changed = true
}

// try makes the record, unless a large file turns out to be bad; then it
// returns which. Small ones are read before they are added, so bad ones are
// just left out.
func (k *keeper) try(ctx context.Context, files []Entry, block int) (bad int, info *recovery.Info, err error) {
	var cells int64
	for _, e := range files {
		cells += recovery.Blocks(e.Size, block)
	}
	b, err := recovery.NewBuilder(k.geometry(cells, block))
	if err != nil {
		return -1, nil, err
	}
	start := 0
	var added []Entry
	for i, e := range files {
		seg := segments(e)[0]
		at := start
		start += int(recovery.Blocks(e.Size, block))
		if block == smallBlock {
			data, err := k.read(ctx, e)
			if ctx.Err() != nil {
				return -1, nil, ctx.Err()
			}
			k.rep.Add(1, e.Size, e.Path)
			if err != nil {
				if err := k.check(ctx, e); err != nil {
					return -1, nil, err
				}
				continue
			}
			if err := b.Add(ctx, seg, at, bytes.NewReader(data)); err != nil {
				return -1, nil, err
			}
			added = append(added, e)
			continue
		}
		in, err := k.open(ctx, e)
		if err == nil {
			err = b.Add(ctx, seg, at, in)
			if cerr := in.finish(); err == nil {
				err = cerr
			}
		}
		if ctx.Err() != nil {
			return -1, nil, ctx.Err()
		}
		if err != nil {
			return i, nil, nil
		}
		k.rep.Add(1, e.Size, e.Path)
		added = append(added, e)
	}
	if b.Len() == 0 {
		return -1, nil, nil
	}
	info, err = b.Put(ctx, k.t.tree, k.lim)
	if err != nil {
		return -1, nil, fmt.Errorf("a recovery record could not be written: %w", err)
	}
	for _, e := range added {
		k.done(e)
	}
	return -1, info, nil
}

func (k *keeper) geometry(cells int64, block int) recovery.Geometry {
	return recovery.Geometry{
		Block: block, Data: k.lanes, Parity: recoveryParity,
		Stripes: int((cells + int64(k.lanes) - 1) / int64(k.lanes)),
	}
}

// sliced makes the records of a file that is too large for one.
func (k *keeper) sliced(ctx context.Context, e Entry) error {
	var infos []*recovery.Info
	in, err := k.open(ctx, e)
	if err == nil {
		for _, seg := range segments(e) {
			if err := k.lk.Check(); err != nil {
				in.finish()
				return err
			}
			var b *recovery.Builder
			if b, err = recovery.NewBuilder(k.geometry(recovery.Blocks(seg.Length, largeBlock), largeBlock)); err != nil {
				break
			}
			if err = b.Add(ctx, seg, 0, io.LimitReader(in, seg.Length)); err != nil {
				break
			}
			info, perr := b.Put(ctx, k.t.tree, k.lim)
			if perr != nil {
				in.finish()
				return fmt.Errorf("a recovery record could not be written: %w", perr)
			}
			infos = append(infos, info)
			k.rep.Add(0, seg.Length, e.Path)
		}
		if cerr := in.finish(); err == nil {
			err = cerr
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	k.rep.Add(1, 0, e.Path)
	if err != nil {
		for _, i := range infos {
			if !k.cat.Has(i.ID) {
				k.stale = append(k.stale, i.ID)
			}
		}
		return k.check(ctx, e)
	}
	for _, i := range infos {
		k.add(i)
	}
	k.done(e)
	return nil
}

// read reads a small file and checks it.
func (k *keeper) read(ctx context.Context, e Entry) ([]byte, error) {
	in, err := k.open(ctx, e)
	if err != nil {
		return nil, err
	}
	data := make([]byte, e.Size)
	_, err = io.ReadFull(in, data)
	if cerr := in.finish(); err == nil {
		err = cerr
	}
	return data, err
}

// fileReader reads a file of the target and compares its size and hash at
// the end.
type fileReader struct {
	rc   io.ReadCloser
	r    io.Reader
	e    Entry
	sum  interface{ Sum([]byte) []byte }
	read int64
}

func (k *keeper) open(ctx context.Context, e Entry) (*fileReader, error) {
	rc, err := k.t.tree.Get(ctx, e.Path, 0, -1)
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	return &fileReader{rc: rc, r: io.TeeReader(backend.ContextReader(ctx, rc), h), e: e, sum: h}, nil
}

func (f *fileReader) Read(b []byte) (int, error) {
	n, err := f.r.Read(b)
	f.read += int64(n)
	return n, err
}

// finish closes the file. Anything but exactly the right content is an
// error.
func (f *fileReader) finish() error {
	defer f.rc.Close()
	if f.read != f.e.Size || hex.EncodeToString(f.sum.Sum(nil)) != f.e.Hash {
		return errBadFile
	}
	if n, _ := io.CopyN(io.Discard, f.r, 1); n != 0 {
		return errBadFile
	}
	return nil
}

// finish deletes what was replaced, writes the catalog and the second
// copies, and marks the files that were found damaged.
func (k *keeper) finish(ctx context.Context) error {
	for _, id := range k.stale {
		if k.cat.Has(id) {
			continue
		}
		if err := k.t.tree.Delete(ctx, id.Name()); err != nil {
			return err
		}
	}
	k.stale = nil
	if k.changed {
		if err := k.cat.Save(ctx, k.t.tree); err != nil {
			return err
		}
		k.changed = false
	}
	if len(k.bad) > 0 {
		if _, err := k.t.markDamaged(ctx, k.bad); err != nil {
			return fmt.Errorf("record the damaged files: %w", err)
		}
	}
	for _, name := range []string{backup.ManifestName, SettingsName} {
		if err := recovery.SaveCopy(ctx, k.t.tree, name, nil); err != nil {
			return err
		}
	}
	if err := recovery.CopyObject(ctx, k.t.tree, HashListName, recovery.CopyName(HashListName)); err != nil {
		return err
	}
	k.res.Records, k.res.RecordBytes = k.cat.Len(), k.cat.Bytes()
	return nil
}

// protect brings the recovery records up to date after a run, or removes
// them when the settings ask for none.
func (t *Target) protect(ctx context.Context, opts *backup.Options, lk *lock.Lock, rep *runner.Reporter, lim *runner.Limiter) (*ProtectResult, error) {
	if t.settings.Recovery == 0 {
		has, err := recovery.Exists(ctx, t.tree)
		if err != nil || !has {
			return nil, err
		}
		return nil, recovery.Clear(ctx, t.tree)
	}
	cat, err := recovery.Load(ctx, t.tree)
	if err != nil {
		return nil, fmt.Errorf("the recovery records cannot be listed: %w", err)
	}
	list, err := t.fetchList(ctx, opts)
	if err != nil {
		return nil, err
	}
	defer list.Close()
	return t.newKeeper(list, cat, lk, rep, lim).run(ctx)
}

func (k *keeper) run(ctx context.Context) (*ProtectResult, error) {
	for _, step := range []func(context.Context) error{k.tidy, k.cover, k.finish} {
		if err := k.lk.Check(); err != nil {
			return nil, err
		}
		if err := step(ctx); err != nil {
			return nil, err
		}
	}
	return &k.res, nil
}

// RecoveryInfo says how much of a mirror its recovery records cover.
type RecoveryInfo struct {
	Records   int   `json:"records"`
	Bytes     int64 `json:"bytes"`     // the space they take
	Covered   int64 `json:"covered"`   // files whose damage can be repaired
	Uncovered int64 `json:"uncovered"` // files no record covers yet
	Damaged   int   `json:"damaged"`   // records that are damaged themselves
}

// Recovery returns the state of the recovery records, nil when there are
// none.
func (t *Target) Recovery(ctx context.Context, opts *backup.Options) (*RecoveryInfo, error) {
	cat, err := recovery.Load(ctx, t.tree)
	if err != nil || cat.Len()+len(cat.Damaged) == 0 {
		return nil, err
	}
	list, err := t.fetchList(ctx, opts)
	if err != nil {
		return nil, err
	}
	defer list.Close()
	return recoveryInfo(ctx, list, cat)
}

func recoveryInfo(ctx context.Context, list *localList, cat *recovery.Catalog) (*RecoveryInfo, error) {
	ri := &RecoveryInfo{Records: cat.Len() + len(cat.Damaged), Bytes: cat.Bytes(), Damaged: len(cat.Damaged)}
	err := list.each(ctx, func(e Entry) error {
		if segs := segments(e); covered(cat, segs) {
			ri.Covered++
		} else if len(segs) > 0 {
			ri.Uncovered++
		}
		return nil
	})
	return ri, err
}
