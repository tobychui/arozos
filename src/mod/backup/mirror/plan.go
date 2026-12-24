package mirror

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"path"
	"sort"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/backup/source"
)

// actKind is what an action does to the target. The zero value does nothing:
// it marks actions a guard decision dropped or a rename absorbed.
type actKind uint8

const (
	actNone      actKind = iota
	actCopy              // a file new on the source is copied
	actReplace           // a changed file is copied; the old copy goes to the recycle area or beside it
	actRepair            // a target copy found damaged is copied again
	actRemove            // a file leaves the target
	actRemoveDir         // a folder the source no longer has leaves the target, if empty
	actMkdir             // a folder new on the source is created
	actAdopt             // the target already holds the file: hash the source to record it
	actRehash            // an unchanged file that was checked against the source while planning
	actMove              // a file renamed on the source is moved on the target
	actCaseFix           // the target spells the name in another case: rename it
	actKeep              // nothing changes; keep the old hash list entry
	actMode              // the target's copy gets the source's permission bits
)

// ruleSet is a set of guard rules.
type ruleSet uint8

func ruleBit(r guard.Rule) ruleSet {
	for i, x := range guard.Rules {
		if x == r {
			return 1 << i
		}
	}
	return 0
}

func (s ruleSet) has(r guard.Rule) bool {
	return s&ruleBit(r) != 0
}

type action struct {
	kind   actKind
	path   string    // target path the action produces
	from   string    // the target file it starts from (replace, repair, move, case fix)
	src    string    // source path
	size   int64     // source size
	mtime  time.Time // source modification time
	osize  int64     // size of the file on the target before the run
	omtime time.Time // its modification time
	old    Entry     // its hash list entry, when hasOld
	hasOld bool
	rules  ruleSet     // guard rules that flag this action
	hash   string      // source hash computed while planning
	mode   fs.FileMode // permission bits for the target's copy; 0 leaves them
	// waiting is where the file of a move is while something else is still at
	// the place it moves to.
	waiting string
}

// planner walks the source and the target side by side and lists what the
// run has to do. Hash list entries of files that stay as they are go
// straight to the spool, in walk order.
type planner struct {
	ctx    context.Context
	tree   backend.Tree
	src    source.Source
	st     Settings
	filter *scan.Filter
	order  scan.Order
	prec   time.Duration
	now    time.Time
	ix     *index
	spool  *listWriter
	rep    *runner.Reporter
	log    *errorLog
	counts *Counts
	modes  *runner.Modes

	acts  []action
	files int64 // target files the run looks after, for the guard percentages
	// only limits a partial run to the folders a change touched; nil walks
	// everything.
	only *onlySet
}

func (p *planner) carry(e Entry) error {
	return p.spool.Add(e)
}

// mode returns the permission bits the target's copy of e should have; 0
// when the source or the target keeps none.
func (p *planner) mode(e source.Entry) fs.FileMode {
	if !p.modes.Active() {
		return 0
	}
	return perms.ForCopy(e.Mode, e.Kind == source.KindDir)
}

// matchMode plans a change of the permission bits alone, for a file or
// folder that otherwise stays as it is. The bits are compared with those on
// the target, not with a record, so this also puts right what earlier
// versions left out.
func (p *planner) matchMode(name string, s source.Entry, d backend.Info) {
	if m := p.mode(s); m != 0 && m != d.Mode {
		p.add(action{kind: actMode, path: name, mode: m})
	}
}

func (p *planner) add(a action) {
	p.acts = append(p.acts, a)
}

// lookup returns the hash list entry of a target file if it still
// describes the file. It must be called once per target file, in walk
// order.
func (p *planner) lookup(d backend.Info) (Entry, bool) {
	e, ok := p.ix.find(d.Name)
	if ok && (e.Size != d.Size || !sameTime(e.ModTime, d.ModTime, p.prec)) {
		ok = false // changed on the target since a run recorded it
	}
	if ok || p.st.Mode == ModeMirror {
		p.files++
	}
	if ok {
		e.Path = d.Name
	}
	return e, ok
}

// sameTime compares modification times with the target's precision. On
// targets that keep times to a second or worse (FAT), a difference of
// exactly one hour also counts as equal: FAT stores local time, which
// moves with daylight saving.
func sameTime(a, b time.Time, prec time.Duration) bool {
	d := a.Sub(b)
	if d < 0 {
		d = -d
	}
	if d <= prec {
		return true
	}
	if prec >= time.Second {
		dd := d - time.Hour
		if dd < 0 {
			dd = -dd
		}
		return dd <= prec
	}
	return false
}

func (p *planner) days(n int) time.Duration {
	return time.Duration(n) * 24 * time.Hour
}

// deletes reports whether the policies ever take files off the target.
func (p *planner) deletes() bool {
	return p.st.Mode == ModeMirror || p.st.Deletion != DeleteKeep
}

func (p *planner) rehashDue(e Entry) bool {
	return p.st.RehashDays > 0 && (e.Checked.IsZero() || p.now.Sub(e.Checked) >= p.days(p.st.RehashDays))
}

type item struct {
	key string
	s   *source.Entry
	d   *backend.Info
}

// items pairs the entries of one folder on both sides by name.
func (p *planner) items(sdir, tdir string, sEnts []source.Entry, tEnts []backend.Info) []item {
	type keyed struct {
		key, name string
		i         int
	}
	sortKeyed := func(k []keyed) {
		sort.Slice(k, func(a, b int) bool {
			if k[a].key != k[b].key {
				return k[a].key < k[b].key
			}
			return k[a].name < k[b].name
		})
	}

	ss := make([]keyed, 0, len(sEnts))
	for i, e := range sEnts {
		name := path.Base(e.Path)
		if sdir == "" && isMeta(name) {
			p.log.add(e.Path, "not copied: the target keeps its backup data in a folder of this name", nil)
			continue
		}
		if err := source.ValidPath(e.Path); err != nil {
			p.log.add(e.Path, "not copied: a backup cannot store this name", err)
			continue
		}
		ss = append(ss, keyed{p.order.Key(name), name, i})
	}
	sortKeyed(ss)
	ts := make([]keyed, 0, len(tEnts))
	for i, e := range tEnts {
		name := path.Base(e.Name)
		if tdir == "" && isMeta(name) {
			continue
		}
		ts = append(ts, keyed{p.order.Key(name), name, i})
	}
	sortKeyed(ts)

	var out []item
	i, j := 0, 0
	for i < len(ss) || j < len(ts) {
		var it item
		switch {
		case j >= len(ts) || (i < len(ss) && ss[i].key < ts[j].key):
			it = item{key: ss[i].key, s: &sEnts[ss[i].i]}
			i++
		case i >= len(ss) || ts[j].key < ss[i].key:
			it = item{key: ts[j].key, d: &tEnts[ts[j].i]}
			j++
		default:
			it = item{key: ss[i].key, s: &sEnts[ss[i].i], d: &tEnts[ts[j].i]}
			i++
			j++
		}
		// Names that differ only in case on a target that ignores case.
		for i < len(ss) && ss[i].key == it.key {
			p.log.add(sEnts[ss[i].i].Path, fmt.Sprintf("not copied: the target ignores case, and %q in the same folder takes this name", path.Base(it.sourcePath())), nil)
			i++
		}
		for j < len(ts) && ts[j].key == it.key {
			p.rep.Warning(tEnts[ts[j].i].Name, "left as it is: the target holds two names that differ only in case although it ignores case")
			j++
		}
		out = append(out, it)
	}
	return out
}

func (it item) sourcePath() string {
	if it.s != nil {
		return it.s.Path
	}
	return it.d.Name
}

// walkDir plans one folder: sdir on the source, tdir on the target.
// inSrc and inDst say whether the folder exists on each side. When unknown
// is set, the source side could not be read: everything on the target
// stays as it is.
func (p *planner) walkDir(sdir, tdir string, inSrc, inDst, unknown bool) error {
	if err := p.ctx.Err(); err != nil {
		return err
	}
	var sEnts []source.Entry
	if inSrc && !unknown {
		ents, err := p.src.ReadDir(p.ctx, sdir)
		if err != nil {
			if p.ctx.Err() != nil {
				return p.ctx.Err()
			}
			if sdir == "" {
				return fmt.Errorf("%w: %v", ErrSourceUnavailable, err)
			}
			p.log.add(sdir, "the folder could not be read; its copy on the target is left as it is", err)
			unknown = true
		}
		sEnts = ents
	}
	var tEnts []backend.Info
	if inDst {
		ents, err := p.tree.ReadDir(p.ctx, tdir)
		if err != nil {
			return fmt.Errorf("read target folder %q: %w", tdir, err)
		}
		tEnts = ents
	}
	for _, it := range p.items(sdir, tdir, sEnts, tEnts) {
		p.rep.Add(1, 0, it.sourcePath())
		if err := p.item(sdir, tdir, it, unknown); err != nil {
			return err
		}
	}
	return nil
}

func join(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

func (p *planner) item(sdir, tdir string, it item, unknown bool) error {
	s, d := it.s, it.d
	if unknown {
		if d != nil {
			return p.keepTarget(*d)
		}
		return nil
	}
	if s != nil && p.filter.Excluded(s.Path, s.Kind == source.KindDir) {
		s = nil
	}
	if s != nil && s.Kind != source.KindFile && s.Kind != source.KindDir {
		p.counts.Links++
		if p.counts.Links == 1 {
			p.rep.Warning(s.Path, "symbolic links and special files are not copied to a mirror")
		}
		s = nil
	}
	if s == nil {
		if d == nil {
			return nil
		}
		return p.targetOnly(*d)
	}
	name := path.Base(s.Path)
	tpath := join(tdir, name)
	if d != nil {
		tpath = d.Name
	}

	if s.Kind == source.KindFile {
		switch {
		case d == nil:
			p.add(action{kind: actCopy, path: tpath, src: s.Path, size: s.Size, mtime: s.ModTime, mode: p.mode(*s)})
		case d.IsDir:
			if !p.deletes() {
				p.log.add(s.Path, "not copied: the target has a folder of this name, which the deletion policy keeps", nil)
				return p.keepTarget(*d)
			}
			if err := p.targetOnly(*d); err != nil {
				return err
			}
			p.add(action{kind: actCopy, path: join(tdir, name), src: s.Path, size: s.Size, mtime: s.ModTime, mode: p.mode(*s)})
		default:
			p.compare(*s, *d)
		}
		return nil
	}

	// A folder on the source.
	switch {
	case d == nil:
		p.add(action{kind: actMkdir, path: tpath, mode: p.mode(*s)})
		return p.walkDir(s.Path, tpath, true, false, false)
	case d.IsDir:
		p.matchMode(d.Name, *s, *d)
		if !p.only.walk(s.Path) {
			return p.carryDir(d.Name)
		}
		return p.walkDir(s.Path, d.Name, true, true, false)
	}
	// The target has a file where the source now has a folder.
	e, hasE := p.lookup(*d)
	if p.st.Mode == ModeMirror || (hasE && !e.Kept && p.st.Deletion == DeleteFollow) {
		p.add(action{kind: actRemove, path: d.Name, osize: d.Size, omtime: d.ModTime, old: e, hasOld: hasE, rules: ruleBit(guard.RuleMassDelete)})
		newDir := join(tdir, name)
		p.add(action{kind: actMkdir, path: newDir, mode: p.mode(*s)})
		return p.walkDir(s.Path, newDir, true, false, false)
	}
	p.log.add(s.Path, "not copied: the target has a file of this name, which the deletion policy keeps", nil)
	if hasE {
		return p.carry(e)
	}
	return nil
}

// keepTarget leaves a target file or folder as it is, keeping its entries.
func (p *planner) keepTarget(d backend.Info) error {
	if d.IsDir {
		return p.walkDir("", d.Name, false, true, true)
	}
	if e, ok := p.lookup(d); ok {
		return p.carry(e)
	}
	return nil
}

// targetOnly handles a target file or folder that the source does not have.
func (p *planner) targetOnly(d backend.Info) error {
	if d.IsDir {
		if err := p.walkDir("", d.Name, false, true, false); err != nil {
			return err
		}
		if p.deletes() {
			p.add(action{kind: actRemoveDir, path: d.Name})
		}
		return nil
	}
	e, hasE := p.lookup(d)
	remove := func() {
		p.add(action{kind: actRemove, path: d.Name, osize: d.Size, omtime: d.ModTime, old: e, hasOld: hasE, rules: ruleBit(guard.RuleMassDelete)})
	}
	switch {
	case p.st.Mode == ModeMirror:
		remove()
	case !hasE:
		p.counts.Foreign++ // a sync leaves alone what it did not put there
	case e.Kept:
		return p.carry(e)
	case p.st.Deletion == DeleteFollow:
		remove()
	default: // keep, keepDays
		if e.Gone.IsZero() {
			e.Gone = p.now
		}
		if p.st.Deletion == DeleteKeepDays && p.now.Sub(e.Gone) >= p.days(p.st.KeepDays) {
			remove()
			return nil
		}
		p.counts.KeptDeleted++
		return p.carry(e)
	}
	return nil
}

// compare handles a file that exists on both sides.
func (p *planner) compare(s source.Entry, d backend.Info) {
	e, hasE := p.lookup(d)
	newPath := join(parentDir(d.Name), path.Base(s.Path)) // the source's spelling
	same := s.Size == d.Size && sameTime(s.ModTime, d.ModTime, p.prec)
	base := action{path: newPath, from: d.Name, src: s.Path, size: s.Size, mtime: s.ModTime,
		osize: d.Size, omtime: d.ModTime, old: e, hasOld: hasE, mode: p.mode(s)}
	switch {
	case hasE && e.Damaged:
		base.kind = actRepair
		p.add(base)
	case !same:
		base.kind = actReplace
		base.rules = ruleBit(guard.RuleMassModify)
		p.add(base)
	default:
		if newPath != d.Name {
			p.add(action{kind: actCaseFix, path: newPath, from: d.Name})
		}
		switch {
		case !hasE || e.Hash == "":
			base.kind = actAdopt
			p.add(base)
		case p.rehashDue(e):
			base.kind = actRehash
			base.old.Path = newPath
			p.add(base)
		default:
			e.Path = newPath
			p.counts.Unchanged++
			if err := p.carry(e); err != nil {
				p.log.add(newPath, "could not record the file", err)
			}
		}
		p.matchMode(newPath, s, d)
	}
}

func parentDir(p string) string {
	if d := path.Dir(p); d != "." {
		return d
	}
	return ""
}

// hashSource reads a whole source file. It fails when the file no longer
// has the size the scan saw.
func (p *planner) hashSource(name string, size int64) (string, error) {
	rc, err := p.src.Open(p.ctx, name)
	if err != nil {
		return "", err
	}
	defer rc.Close()
	h := sha256.New()
	n, err := io.Copy(h, backend.ContextReader(p.ctx, rc))
	if err != nil {
		return "", err
	}
	if n != size {
		return "", fmt.Errorf("it changed while it was being read")
	}
	p.rep.Add(0, n, name)
	return hex.EncodeToString(h.Sum(nil)), nil
}

// sampleEntropy measures the first guard.SampleSize bytes of a source file.
func (p *planner) sampleEntropy(name string) (float64, int, error) {
	rc, err := p.src.Open(p.ctx, name)
	if err != nil {
		return 0, 0, err
	}
	defer rc.Close()
	buf := make([]byte, guard.SampleSize)
	n, err := io.ReadFull(rc, buf)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return 0, 0, err
	}
	return guard.Entropy(buf[:n]), n, nil
}

// refine is the Plan phase: it checks due files for silent corruption,
// samples changed files for encryption and turns delete-and-copy pairs
// with the same content into moves.
func (p *planner) refine() {
	for i := range p.acts {
		if err := p.ctx.Err(); err != nil {
			return
		}
		a := &p.acts[i]
		switch a.kind {
		case actRehash:
			h, err := p.hashSource(a.src, a.size)
			switch {
			case err != nil:
				p.log.add(a.src, "could not check the file against its copy", err)
				a.kind = actKeep
			case h == a.old.Hash:
				a.hash = h
			default:
				a.kind = actReplace
				a.rules = ruleBit(guard.RuleBitRot)
				a.hash = h
			}
		case actReplace:
			if a.hasOld && a.old.Entropy >= 0 && a.old.Entropy < guard.PlainBelow {
				if ent, n, err := p.sampleEntropy(a.src); err == nil && guard.Scrambled(a.old.Entropy, ent, n) {
					a.rules |= ruleBit(guard.RuleScrambled)
				}
			}
		}
	}
	p.findMoves()
}

// findMoves pairs new files with removed files of the same content.
func (p *planner) findMoves() {
	bySize := map[int64][]int{}
	for i, a := range p.acts {
		if a.kind == actRemove && a.hasOld && a.old.Hash != "" && a.old.Size > 0 {
			bySize[a.old.Size] = append(bySize[a.old.Size], i)
		}
	}
	if len(bySize) == 0 {
		return
	}
	for i := range p.acts {
		a := &p.acts[i]
		cands := bySize[a.size]
		if a.kind != actCopy || len(cands) == 0 {
			continue
		}
		if p.ctx.Err() != nil {
			return
		}
		h, err := p.hashSource(a.src, a.size)
		if err != nil {
			continue // the copy reports it
		}
		for k, j := range cands {
			r := &p.acts[j]
			if r.old.Hash != h {
				continue
			}
			a.kind, a.from, a.hash = actMove, r.path, h
			a.old, a.hasOld = r.old, true
			a.osize, a.omtime = r.osize, r.omtime
			r.kind = actNone
			bySize[a.size] = append(cands[:k:k], cands[k+1:]...)
			break
		}
	}
}

// guardInput returns the plan's statistics and example paths per rule.
func (p *planner) guardInput() (guard.Stats, map[guard.Rule][]string) {
	s := guard.Stats{Files: p.files}
	samples := map[guard.Rule][]string{}
	sample := func(r guard.Rule, path string) {
		if len(samples[r]) < guard.MaxSamples {
			samples[r] = append(samples[r], path)
		}
	}
	for _, a := range p.acts {
		switch a.kind {
		case actCopy:
			s.Added++
		case actMove:
			s.Renamed++
		case actRemove:
			s.Deleted++
			sample(guard.RuleMassDelete, a.path)
		case actReplace:
			if a.rules.has(guard.RuleBitRot) {
				s.BitRot++
				sample(guard.RuleBitRot, a.src)
				continue
			}
			s.Modified++
			sample(guard.RuleMassModify, a.path)
			if a.rules.has(guard.RuleScrambled) {
				s.Scrambled++
				sample(guard.RuleScrambled, a.path)
			}
		}
	}
	return s, samples
}

// skip drops the actions flagged by the tripped rules: those files stay as
// they are on the target. It returns how many.
func (p *planner) skip(r guard.Report) int64 {
	var tripped ruleSet
	for _, f := range r.Findings {
		tripped |= ruleBit(f.Rule)
	}
	var n int64
	for i := range p.acts {
		a := &p.acts[i]
		if a.kind == actNone || a.rules&tripped == 0 {
			continue
		}
		n++
		if a.hasOld {
			a.kind = actKeep
			if a.from != "" {
				a.old.Path = a.from
			}
		} else {
			a.kind = actNone
		}
	}
	return n
}

// planned counts what the actions would do, for a dry run.
func (p *planner) planned() Counts {
	c := *p.counts
	for _, a := range p.acts {
		switch a.kind {
		case actCopy:
			c.Copied++
			c.BytesCopied += a.size
		case actReplace:
			c.Replaced++
			c.BytesCopied += a.size
		case actRepair:
			c.Repaired++
			c.BytesCopied += a.size
		case actRemove:
			c.Removed++
		case actMove:
			c.Moved++
		case actAdopt:
			c.Adopted++
		case actRehash, actKeep:
			c.Unchanged++
		case actMkdir:
			c.DirsCreated++
		case actMode:
			c.Permissions++
		}
	}
	return c
}

// errorLog collects the files a run could not handle.
type errorLog struct {
	rep   *runner.Reporter
	list  []FileError
	count *int64
}

// maxErrors is how many file errors a run record lists; Counts.Failed has
// the total.
const maxErrors = 200

func (l *errorLog) add(path, message string, err error) {
	*l.count++
	l.rep.FileError(path, message, err)
	if len(l.list) < maxErrors {
		fe := FileError{Path: path, Message: message}
		if err != nil {
			fe.Err = err.Error()
		}
		l.list = append(l.list, fe)
	}
}
