package parity

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/scan"
)

// Role is what a drive does in a set.
type Role string

// The roles of a drive.
const (
	RoleData   Role = "data"
	RoleParity Role = "parity"
)

// Errors of this package. Compare with errors.Is.
var (
	// ErrNotParity: a location holds another kind of backup, or none.
	ErrNotParity = errors.New("this location is not a drive of a parity set")
	// ErrExists: Create or Rebuild on a location that holds a backup already.
	ErrExists = errors.New("this location already holds a backup")
	// ErrOtherSet: drives of different sets were given together.
	ErrOtherSet = errors.New("these drives belong to different parity sets")
	// ErrMissingDrive: the operation needs a drive that was not given.
	ErrMissingDrive = errors.New("a drive of the parity set is missing")
	// ErrNoContent: no drive has a readable content file.
	ErrNoContent = errors.New("no drive of the parity set has a readable content file")
	// ErrDamaged: a sync found a file that no longer matches what the last
	// sync read, though its size and date did not change. Parity built on
	// it would keep the damage, so the sync stops; run Fix first.
	ErrDamaged = errors.New("a protected file is damaged")
	// ErrUnfinished: a rebuild of a drive was interrupted. Until it has
	// finished, files missing from the drive are not deleted ones, so
	// nothing else may treat them as such.
	ErrUnfinished = errors.New("the rebuild of a drive has not finished")
	// ErrInTheWay: a replacement drive holds another file where the rebuild
	// would write one.
	ErrInTheWay = errors.New("a different file of the same name is already on the replacement drive")
)

// settings are the manifest settings of a drive (FORMAT.md 6.3.1).
type settings struct {
	Set   string `json:"set"`
	Role  Role   `json:"role"`
	Index int    `json:"index"`
}

func (s settings) valid() bool {
	if !validHex(s.Set, 32) {
		return false
	}
	switch s.Role {
	case RoleData:
		return s.Index >= 0 && s.Index < MaxDataDrives
	case RoleParity:
		return s.Index >= 0 && s.Index < MaxParityDrives
	}
	return false
}

// Drive is one drive of a set.
type Drive struct {
	Role  Role
	Index int
	Label string
	// Tree is nil when the drive was not given to Open.
	Tree backend.Tree
	// ID is the drive's manifest id, "" when missing.
	ID string
}

// Name names the drive in messages: its label, or its role and number.
func (d *Drive) Name() string {
	if d.Label != "" {
		return d.Label
	}
	if d.Role == RoleData {
		return fmt.Sprintf("data drive %d", d.Index+1)
	}
	return fmt.Sprintf("parity drive %d", d.Index+1)
}

// Set is an opened parity set.
type Set struct {
	opts    *backup.Options
	content *Content
	data    map[int]*Drive
	parity  []*Drive
	filter  *scan.Filter
	// stale lists drives whose content file is older or missing.
	stale map[*Drive]bool
	// unfinished lists drives whose rebuild was interrupted.
	unfinished map[*Drive]bool
	label      string
}

// ID is the set's id.
func (s *Set) ID() string { return s.content.Set }

// Label is the name of the set its manifests carry.
func (s *Set) Label() string { return s.label }

// Content is the content file in use.
func (s *Set) Content() *Content { return s.content }

// Drives lists the drives of the set: data drives by index, then parity.
func (s *Set) Drives() []*Drive {
	var out []*Drive
	for i := range MaxDataDrives {
		if d := s.data[i]; d != nil {
			out = append(out, d)
		}
	}
	return append(out, s.parity...)
}

func (s *Set) present() []*Drive {
	var out []*Drive
	for _, d := range s.Drives() {
		if d.Tree != nil {
			out = append(out, d)
		}
	}
	return out
}

func (s *Set) missing() []*Drive {
	var out []*Drive
	for _, d := range s.Drives() {
		if d.Tree == nil {
			out = append(out, d)
		}
	}
	return out
}

func (s *Set) lanes() int     { return s.content.lanes() }
func (s *Set) block() int     { return s.content.BlockSize }
func (s *Set) segBlocks() int { return s.content.SegmentBlocks }

// NewDrive is a drive given to Create.
type NewDrive struct {
	Tree  backend.Tree
	Label string
}

// CreateOptions tune Create. Zero fields take the defaults.
type CreateOptions struct {
	// Label names the set in its manifests.
	Label string
	// BlockSize is a power of two from MinBlockSize to MaxBlockSize.
	BlockSize int
	// SegmentBlocks is the number of stripes per parity segment.
	SegmentBlocks int
	// Exclude lists patterns of files left out, as a mirror's.
	Exclude []string
}

// Create makes a new set of the given drives and writes its manifests and
// an empty content file to every one. Nothing is protected until the first
// Sync. Data drives may hold files; no drive may hold a backup already.
func Create(ctx context.Context, opts *backup.Options, data, parity []NewDrive, co CreateOptions) (*Set, error) {
	switch {
	case len(data) < 1 || len(data) > MaxDataDrives:
		return nil, fmt.Errorf("parity: a set has 1 to %d data drives", MaxDataDrives)
	case len(parity) < 1 || len(parity) > MaxParityDrives:
		return nil, fmt.Errorf("parity: a set has 1 or %d parity drives", MaxParityDrives)
	case !validLabel(co.Label):
		return nil, errors.New("parity: the label is too long or has control characters")
	}
	if co.BlockSize == 0 {
		co.BlockSize = DefaultBlockSize
	}
	if co.SegmentBlocks == 0 {
		co.SegmentBlocks = DefaultSegmentBlocks
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, err
	}
	h := header{
		Set:           hex.EncodeToString(id[:]),
		Generation:    1,
		BlockSize:     co.BlockSize,
		SegmentBlocks: co.SegmentBlocks,
		Code:          codeRAID6,
		Exclude:       co.Exclude,
	}
	s := &Set{opts: opts, data: map[int]*Drive{}, stale: map[*Drive]bool{}, unfinished: map[*Drive]bool{}, label: co.Label}
	for i, nd := range data {
		h.Data = append(h.Data, DriveInfo{Index: i, Label: nd.Label})
		s.data[i] = &Drive{Role: RoleData, Index: i, Label: nd.Label, Tree: nd.Tree}
	}
	for i, nd := range parity {
		h.Parity = append(h.Parity, DriveInfo{Index: i, Label: nd.Label})
		s.parity = append(s.parity, &Drive{Role: RoleParity, Index: i, Label: nd.Label, Tree: nd.Tree})
	}
	if err := h.validate(); err != nil {
		return nil, fmt.Errorf("parity: %w", err)
	}
	s.content = newContent(h)
	var err error
	if s.filter, err = scan.NewFilter(h.Exclude); err != nil {
		return nil, err
	}
	seen := map[backend.Tree]bool{}
	for _, d := range s.Drives() {
		if d.Tree == nil || seen[d.Tree] {
			return nil, errors.New("parity: every drive of a set must be a different location")
		}
		seen[d.Tree] = true
		if _, err := backup.ReadManifest(ctx, d.Tree); err == nil {
			return nil, fmt.Errorf("%w: %s", ErrExists, d.Name())
		} else if !errors.Is(err, backup.ErrNotABackup) {
			return nil, err
		}
	}
	locks, err := s.lockAll(ctx, "parity-create")
	if err != nil {
		return nil, err
	}
	defer unlockAll(locks)
	for _, d := range s.Drives() {
		if err = s.writeManifest(ctx, d, co.Label); err != nil {
			break
		}
	}
	if err == nil {
		err = s.saveContent(ctx, s.content, s.Drives())
	}
	if err != nil {
		// Half a set would keep the drives from being used again.
		for _, d := range s.Drives() {
			wipe(context.WithoutCancel(ctx), d.Tree)
		}
		return nil, err
	}
	return s, nil
}

func (s *Set) writeManifest(ctx context.Context, d *Drive, label string) error {
	m, err := backup.NewManifest(backup.KindParity, "arozbackup "+backup.Version)
	if err != nil {
		return err
	}
	m.Label = label
	m.Settings, err = json.Marshal(settings{Set: s.content.Set, Role: d.Role, Index: d.Index})
	if err != nil {
		return err
	}
	if err := backup.WriteReadme(ctx, d.Tree); err != nil {
		return err
	}
	if err := backup.WriteManifest(ctx, d.Tree, m); err != nil {
		return err
	}
	d.ID = m.ID
	return nil
}

// readSettings reads the manifest of a location that should be a drive of
// a parity set.
func readSettings(ctx context.Context, t backend.Tree) (*backup.Manifest, settings, error) {
	m, err := backup.ReadManifest(ctx, t)
	if err != nil {
		if errors.Is(err, backup.ErrNotABackup) {
			return nil, settings{}, ErrNotParity
		}
		return nil, settings{}, err
	}
	if m.Kind != backup.KindParity {
		return nil, settings{}, ErrNotParity
	}
	var st settings
	if err := json.Unmarshal(m.Settings, &st); err != nil || !st.valid() {
		return nil, settings{}, fmt.Errorf("%w: manifest settings of a parity drive", backup.ErrCorrupt)
	}
	return m, st, nil
}

// Open opens the set the given drives belong to, in any order. Drives of
// the set that are not given are missing: Status shows them, Fix works
// around them and Rebuild makes them again.
func Open(ctx context.Context, opts *backup.Options, trees ...backend.Tree) (*Set, error) {
	if len(trees) == 0 {
		return nil, errors.New("parity: no drives given")
	}
	type given struct {
		tree backend.Tree
		m    *backup.Manifest
		st   settings
	}
	var gs []given
	for _, t := range trees {
		m, st, err := readSettings(ctx, t)
		if err != nil {
			return nil, err
		}
		if len(gs) > 0 && gs[0].st.Set != st.Set {
			return nil, ErrOtherSet
		}
		for _, g := range gs {
			if g.st.Role == st.Role && g.st.Index == st.Index {
				return nil, fmt.Errorf("parity: two locations claim to be %s drive %d", st.Role, st.Index+1)
			}
		}
		gs = append(gs, given{t, m, st})
	}
	var best *Content
	var failed []error
	contents := make([]*Content, len(gs))
	for i, g := range gs {
		c, err := loadContent(ctx, g.tree)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			failed = append(failed, err)
			continue
		}
		if c.Set != g.st.Set {
			failed = append(failed, contentErr("of another set"))
			continue
		}
		contents[i] = c
		if best == nil || c.Generation > best.Generation {
			best = c
		}
	}
	if best == nil {
		return nil, fmt.Errorf("%w: %v", ErrNoContent, errors.Join(failed...))
	}
	s := &Set{opts: opts, content: best, data: map[int]*Drive{}, stale: map[*Drive]bool{}, unfinished: map[*Drive]bool{}}
	for _, g := range gs {
		if g.m.Label != "" {
			s.label = g.m.Label
			break
		}
	}
	var err error
	if s.filter, err = scan.NewFilter(best.Exclude); err != nil {
		return nil, err
	}
	for _, d := range best.Data {
		s.data[d.Index] = &Drive{Role: RoleData, Index: d.Index, Label: d.Label}
	}
	for _, d := range best.Parity {
		s.parity = append(s.parity, &Drive{Role: RoleParity, Index: d.Index, Label: d.Label})
	}
	for i, g := range gs {
		d := s.drive(g.st.Role, g.st.Index)
		if d == nil {
			return nil, fmt.Errorf("parity: %s drive %d is not part of the set's content file", g.st.Role, g.st.Index+1)
		}
		d.Tree, d.ID = g.tree, g.m.ID
		if contents[i] == nil || contents[i].Generation < best.Generation {
			s.stale[d] = true
		}
	}
	// A sync that did not finish leaves its journal: the stripes it was
	// rewriting are not to be trusted.
	for _, d := range s.present() {
		j, err := readJournal(ctx, d.Tree)
		if err == nil && j.Generation > best.Generation {
			best.dirty = best.dirty.union(normalize(j.Dirty))
		}
		if _, err := d.Tree.Stat(ctx, rebuildName); err == nil {
			s.unfinished[d] = true
		} else if !errors.Is(err, backend.ErrNotExist) {
			return nil, fmt.Errorf("%s: %w", d.Name(), err)
		}
	}
	return s, nil
}

func (s *Set) drive(role Role, index int) *Drive {
	if role == RoleData {
		return s.data[index]
	}
	if index >= 0 && index < len(s.parity) {
		return s.parity[index]
	}
	return nil
}

// Close closes nothing: the trees belong to the caller.
func (s *Set) Close() error { return nil }

// lockAll takes the lock of every drive at hand.
func (s *Set) lockAll(ctx context.Context, op string, extra ...backend.Tree) ([]*lock.Lock, error) {
	lo := lock.Options{Op: op, Host: s.opts.HostName(), Clock: s.opts.Now}
	if s.opts != nil {
		lo.Settle = s.opts.LockWait
	}
	var stores []backend.Store
	for _, d := range s.present() {
		stores = append(stores, d.Tree)
	}
	for _, t := range extra {
		stores = append(stores, t)
	}
	// One wait for all the drives, rather than a couple of seconds each
	return lock.AcquireAll(ctx, stores, lo)
}

func unlockAll(ls []*lock.Lock) {
	for _, l := range ls {
		l.Release(context.Background())
	}
}

// lost returns the first lock that was lost, as an error.
func lostLock(ls []*lock.Lock) error {
	for _, l := range ls {
		if err := l.Check(); err != nil {
			return err
		}
	}
	return nil
}

// rebuildMark is rebuild.json (FORMAT.md 6.3.7).
type rebuildMark struct {
	Started time.Time `json:"started"`
}

// saveContent writes a content file to the given drives.
func (s *Set) saveContent(ctx context.Context, c *Content, to []*Drive) error {
	f, size, done, err := c.spool(s.opts.TempDir())
	if err != nil {
		return err
	}
	defer done()
	for _, d := range to {
		if d.Tree == nil {
			continue
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		if err := d.Tree.Put(ctx, ContentName, f, size); err != nil {
			return fmt.Errorf("%s: %w", d.Name(), err)
		}
		delete(s.stale, d)
	}
	return nil
}

// journal is sync.json (FORMAT.md 6.3.5).
type journal struct {
	Generation int64     `json:"generation"`
	Started    time.Time `json:"started"`
	Dirty      []Extent  `json:"dirty"`
}

func readJournal(ctx context.Context, s backend.Store) (*journal, error) {
	var j journal
	if err := readSmall(ctx, s, journalName, &j); err != nil {
		return nil, err
	}
	for _, e := range j.Dirty {
		if !e.valid() {
			return nil, contentErr("sync.json")
		}
	}
	return &j, nil
}

// scrubState is scrub.json (FORMAT.md 6.3.6).
type scrubState struct {
	Generation int64      `json:"generation"`
	Next       int64      `json:"next"`
	Started    time.Time  `json:"started,omitzero"`
	Completed  time.Time  `json:"completed,omitzero"`
	Bad        []badRange `json:"bad,omitempty"`
}

type badRange struct {
	Data   *int     `json:"data,omitempty"`
	Parity *int     `json:"parity,omitempty"`
	X      []Extent `json:"x"`
}

// loadScrub reads the scrub state of the content file in use from the
// parity drives; a missing, damaged or older one is a new round.
func (s *Set) loadScrub(ctx context.Context) scrubState {
	best := scrubState{Generation: s.content.Generation}
	for _, d := range s.parity {
		if d.Tree == nil {
			continue
		}
		var st scrubState
		if readSmall(ctx, d.Tree, scrubName, &st) != nil || st.Generation != s.content.Generation ||
			st.Next < 0 || !validBad(st.Bad) {
			continue
		}
		if st.Started.After(best.Started) || best.Started.IsZero() {
			best = st
		}
	}
	return best
}

// carryScrub takes the scrub state over to the content a sync just wrote, so
// that the round goes on where it was. Damage of files the sync kept stays;
// what it wrote again is good.
func (s *Set) carryScrub(ctx context.Context, sc scrubState, fresh map[*File]bool, written ranges) error {
	c := s.content
	kept := map[int][]Extent{}
	for _, f := range c.files {
		if !fresh[f] && f.Hash != "" {
			kept[f.Drive] = append(kept[f.Drive], f.Extents...)
		}
	}
	data, parity := sc.badSets()
	for l, r := range data {
		data[l] = intersect(r, normalize(kept[l]))
	}
	for j, r := range parity {
		parity[j] = subtract(r, written).clip(c.Positions)
	}
	sc.setBad(&scrubFound{data: data, parity: parity})
	sc.Generation = c.Generation
	if sc.Next >= c.segments() {
		sc.Next = 0
	}
	return s.saveScrub(ctx, sc)
}

func validBad(bs []badRange) bool {
	for _, b := range bs {
		if (b.Data == nil) == (b.Parity == nil) {
			return false
		}
		if b.Data != nil && (*b.Data < 0 || *b.Data >= MaxDataDrives) || b.Parity != nil && (*b.Parity < 0 || *b.Parity >= MaxParityDrives) {
			return false
		}
		for _, e := range b.X {
			if !e.valid() {
				return false
			}
		}
	}
	return true
}

func (s *Set) saveScrub(ctx context.Context, st scrubState) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	var first error
	for _, d := range s.parity {
		if d.Tree == nil {
			continue
		}
		if err := d.Tree.Put(ctx, scrubName, bytes.NewReader(b), int64(len(b))); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// readSmall reads a small JSON object.
func readSmall(ctx context.Context, s backend.Store, name string, v any) error {
	info, err := s.Stat(ctx, name)
	if err != nil {
		return err
	}
	if info.Size > maxSmallObj {
		return contentErr("%s is too large", name)
	}
	rc, err := s.Get(ctx, name, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	b, err := io.ReadAll(io.LimitReader(rc, maxSmallObj+1))
	if err != nil {
		return err
	}
	return strictJSON(b, v)
}

func putSmall(ctx context.Context, t backend.Store, name string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return t.Put(ctx, name, bytes.NewReader(b), int64(len(b)))
}
