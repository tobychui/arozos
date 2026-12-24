package manager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/parity"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/database"
)

// Parity sets protect a group of whole drives with one or two parity drives
// (mod/backup/parity). They belong to the server, not to a user: only
// administrators manage them, and they run with the system's rights, as a
// RAID array does. They share the jobs' queue, run history and settings.

// KindParity marks the run records of parity sets.
const KindParity = "parity"

// Task kinds of a parity set, besides TaskScrub.
const (
	// TaskSync brings the parity up to date with the files.
	TaskSync = "sync"
	// TaskFix repairs damage or brings deleted files back.
	TaskFix = "fix"
	// TaskRebuild makes a failed drive again on another one.
	TaskRebuild = "rebuild"
	// TaskDissolve removes a set and its parity from the drives.
	TaskDissolve = "dissolve"
)

// Tables of backup.db.
const (
	tableParity      = "parity"
	tableParityState = "paritystate"
)

// ParityHost is a Host whose drives can form parity sets.
type ParityHost interface {
	// ParityDrives lists the drives a set may use: local, mounted and
	// writable.
	ParityDrives() []ParityDrive
	// WholeDrive returns the top folder of such a drive, with the system's
	// rights. Its error wraps ErrUnavailable when the drive is not mounted.
	WholeDrive(id string) (Location, error)
	// DriveHealth asks the disk under a drive how it is doing.
	DriveHealth(id string) (DiskHealth, error)
	// NotifyAdmins tells every administrator something.
	NotifyAdmins(n Notice)
}

// ParityDrive is a drive as the host sees it.
type ParityDrive struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Layout string `json:"layout"` // "user", "public" or "backup"
	Free   int64  `json:"free"`
	Total  int64  `json:"total"` // 0 when not known
	// Disks names the physical disks under the drive, as far as known.
	Disks []string `json:"disks,omitempty"`
}

// ParityMember is a drive's place in a set.
type ParityMember struct {
	Role  parity.Role `json:"role"`
	Index int         `json:"index"`
	Drive string      `json:"drive"` // id of the drive, "" when not known (an imported set)
	Label string      `json:"label"` // its name when it joined
	// Layout the drive had when it joined: a data drive's replacement needs
	// the same one for ArozOS to find the files.
	Layout string `json:"layout,omitempty"`
}

// ParitySet is a set as an administrator configured it.
type ParitySet struct {
	ID       string         `json:"id"` // the set's id on its drives
	Name     string         `json:"name"`
	Members  []ParityMember `json:"members"`
	Schedule Schedule       `json:"schedule"`
	// ScrubDays reads the whole set over this many days, a slice a day, and
	// repairs what it can; 0 never does.
	ScrubDays int `json:"scrubDays"`
	// Exclude lists patterns of files the set leaves out. A change takes
	// effect with the next sync.
	Exclude []string `json:"exclude,omitempty"`
	// Limits of the safety check a sync makes; zero fields take the
	// defaults.
	Limits  guard.Limits `json:"limits"`
	Notify  string       `json:"notify"`
	Paused  bool         `json:"paused"`
	Created time.Time    `json:"created"`
	Updated time.Time    `json:"updated"`
}

// ParityExclude are the patterns a new set starts with: what ArozOS makes
// again by itself, and system folders that change all the time.
var ParityExclude = []string{
	".metadata/.cache/",
	".metadata/.upload/",
	"/System Volume Information/",
	"/$RECYCLE.BIN/",
	"/lost+found/",
}

// ParityState is what the manager remembers about a set between runs.
type ParityState struct {
	LastScheduled time.Time `json:"lastScheduled"`
	LastRun       string    `json:"lastRun,omitempty"` // key of the last sync's record
	LastStatus    string    `json:"lastStatus,omitempty"`
	LastFinished  time.Time `json:"lastFinished"`
	LastSuccess   time.Time `json:"lastSuccess"` // the last sync that finished
	LastScrub     time.Time `json:"lastScrub"`
	ScrubRound    time.Time `json:"scrubRound"`
	// Guard is why the last sync stopped, until one goes through.
	Guard *guard.Report `json:"guard,omitempty"`
	// Damage is set while damage is not repaired, and DamagedFiles names
	// some of the files.
	Damage       *Damage  `json:"damage,omitempty"`
	DamagedFiles []string `json:"damagedFiles,omitempty"`
	// DriveAlert names the drive trouble the admins were told about, and
	// DiskAlerts the disk warnings, by role and index.
	DriveAlert string            `json:"driveAlert,omitempty"`
	DiskAlerts map[string]string `json:"diskAlerts,omitempty"`
	// Disks are the disks' last answers, by role and index.
	Disks  map[string]DiskHealth `json:"disks,omitempty"`
	Counts *ParityCounts         `json:"counts,omitempty"`
}

// ParityCounts is how a set compares with its last sync.
type ParityCounts struct {
	At     time.Time `json:"at"`
	Synced time.Time `json:"synced"`
	Files  int64     `json:"files"` // protected by the last sync
	Bytes  int64     `json:"bytes"`
	// Added, Changed and Removed count the files that are not protected as
	// they are now, ChangedBytes the size of the added and changed ones.
	Added        int   `json:"added"`
	Changed      int   `json:"changed"`
	Removed      int   `json:"removed"`
	ChangedBytes int64 `json:"changedBytes"`
	// ParityBytes is the space the parity takes on each parity drive, and
	// NextParityBytes what it needs after the next sync.
	ParityBytes     int64 `json:"parityBytes"`
	NextParityBytes int64 `json:"nextParityBytes"`
	Bad             int64 `json:"bad"`   // blocks known to be damaged
	Dirty           int64 `json:"dirty"` // stripes whose parity is not valid
	// Partial: a drive was away or could not be read, so its changes are
	// not counted.
	Partial bool                         `json:"partial,omitempty"`
	Drives  map[string]ParityDriveCounts `json:"drives"` // by role and index
}

// ParityDriveCounts are the counts of one drive.
type ParityDriveCounts struct {
	Files        int64 `json:"files"`
	Bytes        int64 `json:"bytes"`
	Added        int   `json:"added"`
	Changed      int   `json:"changed"`
	Removed      int   `json:"removed"`
	ChangedBytes int64 `json:"changedBytes"`
}

// States of a set's drive.
const (
	DriveOK         = "ok"
	DriveMissing    = "missing"    // not mounted
	DriveNew        = "new"        // mounted, but nothing of the set is on it: a new or emptied disk
	DriveOther      = "other"      // holds another backup or set
	DriveUnfinished = "unfinished" // its rebuild was interrupted
	DriveError      = "error"
)

// foundDrive is how a member of a set was found.
type foundDrive struct {
	State  string
	Detail string // an error, in English
	Drive  string // id of the drive it is on
	Name   string
	Free   int64 // filled in for the web app, 0 when not known
	Total  int64
	tree   backend.Tree // open, for DriveOK and DriveUnfinished
}

// foundDrives caches what the drives looked like for the web app.
type foundDrives struct {
	at     time.Time
	drives []foundDrive // in the order of Members
}

// foundFor is how long the web app may see cached drive states.
const foundFor = 10 * time.Second

// counter is a running count of unprotected changes.
type counter struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// Errors of parity sets.
var (
	ErrNoSet       = errors.New("no such parity set")
	ErrNoParity    = errors.New("parity sets are not available on this server")
	errSetDrives   = fmt.Errorf("a parity set has 1 to %d data drives and 1 or %d parity drives", parity.MaxDataDrives, parity.MaxParityDrives)
	errDriveBroken = errors.New("a drive of the set is not ready")
)

// ParityWarning is a doubt about the drives picked for a set. Code is for
// the web app to translate; Message is the same in English.
type ParityWarning struct {
	Code    string   `json:"code"`
	Drives  []string `json:"drives"` // names
	Message string   `json:"message"`
}

// ConfirmError is returned for a set whose drives raise doubts, until the
// administrator confirms them.
type ConfirmError struct{ Warnings []ParityWarning }

func (e *ConfirmError) Error() string {
	msgs := make([]string, len(e.Warnings))
	for i, w := range e.Warnings {
		msgs[i] = w.Message
	}
	return strings.Join(msgs, "; ")
}

func slotKey(r parity.Role, index int) string { return fmt.Sprintf("%s%d", r, index) }

func (p ParityMember) key() string { return slotKey(p.Role, p.Index) }

// name is what to call the drive when it is not there to say its own name.
func (p ParityMember) name() string {
	if p.Label != "" {
		return p.Label
	}
	if p.Role == parity.RoleParity {
		return fmt.Sprintf("parity drive %d", p.Index+1)
	}
	return fmt.Sprintf("data drive %d", p.Index+1)
}

// labels joins the names of the members of a role.
func (s *ParitySet) labels(r parity.Role) string {
	var out []string
	for _, mb := range s.Members {
		if mb.Role == r {
			out = append(out, mb.name())
		}
	}
	return strings.Join(out, ", ")
}

func (s *ParitySet) member(r parity.Role, index int) int {
	return slices.IndexFunc(s.Members, func(mb ParityMember) bool { return mb.Role == r && mb.Index == index })
}

// job is the stand-in a set's tasks carry, so queue, progress and history
// treat them like a job's.
func (s *ParitySet) job() Job {
	return Job{ID: s.ID, Name: s.Name, Kind: KindParity, Source: s.labels(parity.RoleData), Target: s.labels(parity.RoleParity), Notify: s.Notify}
}

func (s *ParitySet) normalize() {
	s.Name = strings.TrimSpace(s.Name)
	if s.Notify == "" {
		s.Notify = NotifyFailures
	}
	var ex []string
	for _, e := range s.Exclude {
		if e = strings.TrimSpace(e); e != "" {
			ex = append(ex, e)
		}
	}
	s.Exclude = ex
}

// Validate checks the fields an administrator can change.
func (s *ParitySet) Validate() error {
	if s.Name == "" {
		return errors.New("give the parity set a name")
	}
	if utf8.RuneCountInString(s.Name) > maxNameLength {
		return fmt.Errorf("the name is longer than %d characters", maxNameLength)
	}
	if strings.ContainsFunc(s.Name, func(r rune) bool { return r < 32 || r == 0x7f }) {
		return errors.New("the name has characters that cannot be shown")
	}
	if s.Schedule.Type == ScheduleConnected {
		return errors.New("a parity set cannot wait for a drive: it needs all of them")
	}
	if err := s.Schedule.Validate(); err != nil {
		return err
	}
	if err := (Checks{ScrubDays: s.ScrubDays}).Validate(); err != nil {
		return err
	}
	if _, err := scan.NewFilter(s.Exclude); err != nil {
		return err
	}
	switch s.Notify {
	case NotifyFailures, NotifyWarnings, NotifyAlways, NotifyNever:
	default:
		return fmt.Errorf("unknown notification level %q", s.Notify)
	}
	return nil
}

// --- store -------------------------------------------------------------------

func (s *store) paritySets() ([]ParitySet, error) {
	rows, err := s.db.ListTable(tableParity)
	if err != nil {
		return nil, err
	}
	var out []ParitySet
	for _, kv := range rows {
		var p ParitySet
		if json.Unmarshal(kv[1], &p) == nil && p.ID != "" {
			out = append(out, p)
		}
	}
	return out, nil
}

func (s *store) putParity(p ParitySet) error { return s.db.Write(tableParity, p.ID, p) }

func (s *store) deleteParity(id string) error {
	return s.db.WriteBatch([]database.BatchOp{
		{Table: tableParity, Key: id, Delete: true},
		{Table: tableParityState, Key: id, Delete: true},
	})
}

func (s *store) parityState(id string) ParityState {
	var st ParityState
	if s.db.KeyExists(tableParityState, id) {
		_ = s.db.Read(tableParityState, id, &st)
	}
	return st
}

func (s *store) putParityState(id string, st ParityState) error {
	return s.db.Write(tableParityState, id, st)
}

// --- drives --------------------------------------------------------------------

func (m *Manager) parityHost() (ParityHost, error) {
	if ph, ok := m.host.(ParityHost); ok {
		return ph, nil
	}
	return nil, ErrNoParity
}

// openDrive opens the top folder of a drive.
func openDrive(ph ParityHost, id string, write bool) (backend.Tree, Location, error) {
	loc, err := ph.WholeDrive(id)
	if err != nil {
		return nil, loc, err
	}
	var t backend.Tree
	if write {
		t, err = adapter.OpenTarget(loc.Folder, loc.Access, loc.Quota)
	} else {
		t, err = adapter.OpenTargetReadOnly(loc.Folder, loc.Access)
	}
	return t, loc, err
}

// findDrives opens the drives of a set. A drive is known by what its
// manifest says, so drives that traded ids are still found. The caller
// closes them with closeDrives.
func (m *Manager) findDrives(ctx context.Context, ps *ParitySet, write bool) ([]foundDrive, error) {
	ph, err := m.parityHost()
	if err != nil {
		return nil, err
	}
	out := make([]foundDrive, len(ps.Members))
	own := make([]foundDrive, len(ps.Members)) // what is on each member's own drive
	for i, mb := range ps.Members {
		f := foundDrive{Drive: mb.Drive, Name: mb.name()}
		if mb.Drive == "" {
			f.State = DriveMissing
			own[i] = f
			continue
		}
		tree, loc, err := openDrive(ph, mb.Drive, write)
		if loc.Drive != "" {
			f.Name = loc.Drive
		}
		if err != nil {
			f.State = DriveError
			if errors.Is(err, ErrUnavailable) {
				f.State = DriveMissing
			}
			f.Detail = err.Error()
			own[i] = f
			continue
		}
		id, err := parity.Identify(ctx, tree)
		slot := -1
		if err == nil && id.Set == ps.ID {
			slot = ps.member(id.Role, id.Index)
		}
		switch {
		case slot >= 0 && out[slot].State == "":
			f.State, f.tree = DriveOK, tree
			if id.Unfinished {
				f.State = DriveUnfinished
			}
			out[slot] = f
			own[i] = foundDrive{State: DriveMissing, Name: mb.name()} // used when it is another member's
			continue
		case errors.Is(err, backup.ErrNotABackup):
			f.State = DriveNew
		case err == nil || errors.Is(err, parity.ErrNotParity):
			f.State = DriveOther
		default:
			f.State, f.Detail = DriveError, err.Error()
		}
		tree.Close()
		own[i] = f
	}
	for i := range out {
		if out[i].State == "" {
			out[i] = own[i]
		}
	}
	if err := ctx.Err(); err != nil {
		closeDrives(out)
		return nil, err
	}
	return out, nil
}

func closeDrives(fs []foundDrive) {
	for i := range fs {
		if fs[i].tree != nil {
			fs[i].tree.Close()
			fs[i].tree = nil
		}
	}
}

// notReady describes the first drive of a set that keeps a sync or a scrub
// from running, or returns nil.
func notReady(fs []foundDrive) error {
	for _, f := range fs {
		switch f.State {
		case DriveOK:
		case DriveMissing:
			return fmt.Errorf("%w: %s is not connected", errDriveBroken, f.Name)
		case DriveNew:
			return fmt.Errorf("%w: %s no longer holds its part of the set; rebuild it", errDriveBroken, f.Name)
		case DriveOther:
			return fmt.Errorf("%w: %s holds another backup", errDriveBroken, f.Name)
		case DriveUnfinished:
			return fmt.Errorf("%w: the rebuild of %s has not finished; run it again", errDriveBroken, f.Name)
		default:
			return fmt.Errorf("%w: %s cannot be read (%s)", errDriveBroken, f.Name, f.Detail)
		}
	}
	return nil
}

// rememberDrives keeps the drives' states for the web app and follows
// drives whose ids changed.
func (m *Manager) rememberDrives(id string, fs []foundDrive) {
	if ph, err := m.parityHost(); err == nil {
		known := drivesByID(ph)
		for i := range fs {
			if d, ok := known[fs[i].Drive]; ok && fs[i].State != DriveMissing {
				fs[i].Free, fs[i].Total = d.Free, d.Total
			}
		}
	}
	keep := slices.Clone(fs)
	for i := range keep {
		keep[i].tree = nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ps, ok := m.sets[id]
	if !ok || len(ps.Members) != len(fs) {
		return
	}
	m.setDrives[id] = &foundDrives{at: m.now(), drives: keep}
	members := slices.Clone(ps.Members)
	for i, f := range fs {
		if (f.State == DriveOK || f.State == DriveUnfinished) && f.Drive != "" {
			members[i].Drive = f.Drive
		}
	}
	if slices.Equal(members, ps.Members) {
		return
	}
	ps.Members = members
	if err := m.st.putParity(ps); err != nil {
		m.log.Warn("could not save where the drives of a parity set are", "set", id, "error", err)
		return
	}
	m.sets[id] = ps
}

// --- making sets ---------------------------------------------------------------

// CheckParityDrives looks at the drives picked for a new set. It fails for
// drives that cannot be used and returns doubts the administrator has to
// confirm.
func (m *Manager) CheckParityDrives(ctx context.Context, data, par []string) ([]ParityWarning, error) {
	ph, err := m.parityHost()
	if err != nil {
		return nil, err
	}
	if len(data) < 1 || len(data) > parity.MaxDataDrives || len(par) < 1 || len(par) > parity.MaxParityDrives {
		return nil, errSetDrives
	}
	known := drivesByID(ph)
	used := m.parityDrivesInUse()
	seen := map[string]bool{}
	roots := map[string]string{}
	for _, id := range append(slices.Clone(data), par...) {
		d, ok := known[id]
		if !ok {
			return nil, fmt.Errorf("the drive %q cannot be part of a parity set: only connected drives on this server's own disks can", id)
		}
		if seen[id] {
			return nil, fmt.Errorf("%s is picked twice", d.Name)
		}
		seen[id] = true
		if set := used[id]; set != "" {
			return nil, fmt.Errorf("%s already belongs to the parity set %q", d.Name, set)
		}
		tree, loc, err := openDrive(ph, id, false)
		if err != nil {
			return nil, fmt.Errorf("%s cannot be used: %w", d.Name, err)
		}
		_, err = parity.Identify(ctx, tree)
		tree.Close()
		switch {
		case errors.Is(err, backup.ErrNotABackup):
		case err == nil:
			return nil, fmt.Errorf("%s already holds part of a parity set; import that set, or remove it first", d.Name)
		case errors.Is(err, parity.ErrNotParity):
			return nil, fmt.Errorf("%s holds a backup in its top folder, so it cannot be part of a parity set", d.Name)
		default:
			return nil, fmt.Errorf("%s cannot be used: %w", d.Name, err)
		}
		for other, root := range roots {
			if realOverlap(root, loc.Folder.Local) {
				return nil, fmt.Errorf("%s and %s are the same folder, or one is inside the other", other, d.Name)
			}
		}
		roots[d.Name] = loc.Folder.Local
	}
	return parityDoubts(known, data, par), nil
}

func drivesByID(ph ParityHost) map[string]ParityDrive {
	known := map[string]ParityDrive{}
	for _, d := range ph.ParityDrives() {
		known[d.ID] = d
	}
	return known
}

func parityDoubts(known map[string]ParityDrive, data, par []string) []ParityWarning {
	var out []ParityWarning
	byDisk := map[string][]string{}
	var disks []string
	for _, id := range append(slices.Clone(data), par...) {
		for _, disk := range known[id].Disks {
			if byDisk[disk] == nil {
				disks = append(disks, disk)
			}
			byDisk[disk] = append(byDisk[disk], known[id].Name)
		}
	}
	told := map[string]bool{}
	for _, disk := range disks {
		names := byDisk[disk]
		if key := strings.Join(names, "|"); len(names) > 1 && !told[key] {
			told[key] = true
			out = append(out, ParityWarning{Code: "sameDisk", Drives: names,
				Message: strings.Join(names, " and ") + " are on the same physical disk: when it fails, they are lost together and parity cannot bring them back"})
		}
	}
	for _, id := range par {
		p := known[id]
		if p.Total <= 0 {
			continue
		}
		// The space a drive reports is its volume's. A data drive on the
		// parity drive's volume shares its numbers, so comparing them says
		// nothing (and the same disk warning above already covers it).
		var largest, fullest ParityDrive
		for _, id := range data {
			d := known[id]
			if sameVolume(d, p) {
				continue
			}
			if d.Total > largest.Total {
				largest = d
			}
			if d.Total-d.Free > fullest.Total-fullest.Free {
				fullest = d
			}
		}
		switch {
		case fullest.Total > 0 && p.Free < fullest.Total-fullest.Free:
			out = append(out, ParityWarning{Code: "parityFull", Drives: []string{p.Name, fullest.Name},
				Message: fmt.Sprintf("%s has less free space than the files on %s take, so the first sync may not fit", p.Name, fullest.Name)})
		case p.Total < largest.Total:
			out = append(out, ParityWarning{Code: "paritySmall", Drives: []string{p.Name, largest.Name},
				Message: fmt.Sprintf("%s is smaller than %s: syncs will fail once that drive holds more than the parity drive can", p.Name, largest.Name)})
		}
	}
	return out
}

// sameVolume tells whether two drives are folders of one volume: they
// share a physical disk, or report the very same space.
func sameVolume(a, b ParityDrive) bool {
	if a.Total > 0 && a.Total == b.Total && a.Free == b.Free {
		return true
	}
	for _, d := range a.Disks {
		if slices.Contains(b.Disks, d) {
			return true
		}
	}
	return false
}

// parityDrivesInUse maps the drives of every set to the set's name.
func (m *Manager) parityDrivesInUse() map[string]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]string{}
	for _, s := range m.sets {
		for _, mb := range s.Members {
			if mb.Drive != "" {
				out[mb.Drive] = s.Name
			}
		}
	}
	return out
}

// ParityDrives lists the drives new sets and rebuilds may use, and the name
// of the set each one in use belongs to.
func (m *Manager) ParityDrives() ([]ParityDrive, map[string]string, error) {
	ph, err := m.parityHost()
	if err != nil {
		return nil, nil, err
	}
	return ph.ParityDrives(), m.parityDrivesInUse(), nil
}

// AddParity makes a set of the given drives. It returns a *ConfirmError
// when the drives raise doubts and confirm is not set. Nothing is protected
// before the first sync.
func (m *Manager) AddParity(ctx context.Context, ps ParitySet, data, par []string, confirm bool) (ParityView, error) {
	ps.normalize()
	if err := ps.Validate(); err != nil {
		return ParityView{}, err
	}
	doubts, err := m.CheckParityDrives(ctx, data, par)
	if err != nil {
		return ParityView{}, err
	}
	if len(doubts) > 0 && !confirm {
		return ParityView{}, &ConfirmError{doubts}
	}
	ph, err := m.parityHost()
	if err != nil {
		return ParityView{}, err
	}
	known := drivesByID(ph)
	ps.Members = nil
	var open []foundDrive
	defer func() { closeDrives(open) }()
	var dataDrives, parityDrives []parity.NewDrive
	for i, id := range append(slices.Clone(data), par...) {
		tree, _, err := openDrive(ph, id, true)
		if err != nil {
			return ParityView{}, fmt.Errorf("%s cannot be used: %w", known[id].Name, err)
		}
		open = append(open, foundDrive{tree: tree})
		mb := ParityMember{Role: parity.RoleData, Index: i, Drive: id, Label: known[id].Name, Layout: known[id].Layout}
		if i >= len(data) {
			mb.Role, mb.Index = parity.RoleParity, i-len(data)
			parityDrives = append(parityDrives, parity.NewDrive{Tree: tree, Label: mb.Label})
		} else {
			dataDrives = append(dataDrives, parity.NewDrive{Tree: tree, Label: mb.Label})
		}
		ps.Members = append(ps.Members, mb)
	}
	set, err := parity.Create(ctx, m.parityOptions(nil), dataDrives, parityDrives, parity.CreateOptions{Label: ps.Name, Exclude: ps.Exclude})
	if err != nil {
		return ParityView{}, err
	}
	ps.ID = set.ID()
	if err := m.saveNewParity(&ps, ParityState{LastScheduled: m.now(), LastScrub: m.now()}); err != nil {
		return ParityView{}, err
	}
	m.log.Info("parity set created", "set", ps.ID, "data", len(data), "parity", len(par))
	v, _ := m.ParitySet(ctx, ps.ID)
	return v, nil
}

func (m *Manager) saveNewParity(ps *ParitySet, st ParityState) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrClosed
	}
	if _, there := m.sets[ps.ID]; there {
		return errors.New("this parity set is already here")
	}
	ps.Created, ps.Updated = m.now(), m.now()
	if err := m.st.putParityState(ps.ID, st); err != nil {
		return err
	}
	if err := m.st.putParity(*ps); err != nil {
		return err
	}
	m.sets[ps.ID] = *ps
	return nil
}

// UpdateParity changes the name, schedule, checks, excludes, limits and
// notifications of a set. Its drives stay.
func (m *Manager) UpdateParity(ps ParitySet) error {
	ps.normalize()
	if err := ps.Validate(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	old, ok := m.sets[ps.ID]
	if !ok {
		return ErrNoSet
	}
	ps.Members, ps.Created, ps.Paused, ps.Updated = old.Members, old.Created, old.Paused, m.now()
	if scheduleChanged(old.Schedule, ps.Schedule) {
		st := m.st.parityState(ps.ID)
		st.LastScheduled = m.now()
		if err := m.st.putParityState(ps.ID, st); err != nil {
			return err
		}
	}
	if err := m.st.putParity(ps); err != nil {
		return err
	}
	m.sets[ps.ID] = ps
	return nil
}

// SetParityPaused stops or resumes a set's scheduled syncs and checks.
func (m *Manager) SetParityPaused(id string, paused bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	ps, ok := m.sets[id]
	if !ok {
		return ErrNoSet
	}
	ps.Paused, ps.Updated = paused, m.now()
	if err := m.st.putParity(ps); err != nil {
		return err
	}
	if !paused {
		st := m.st.parityState(id)
		st.LastScheduled = m.now()
		if err := m.st.putParityState(id, st); err != nil {
			return err
		}
	}
	m.sets[id] = ps
	return nil
}

// RemoveParity forgets a set. The parity stays on the drives, so the set
// can be imported again; a TaskDissolve deletes it.
func (m *Manager) RemoveParity(id string) error {
	m.mu.Lock()
	if _, ok := m.sets[id]; !ok {
		m.mu.Unlock()
		return ErrNoSet
	}
	if t, busy := m.tasks[id]; busy {
		m.cancelLocked(t)
	}
	if c := m.counting[id]; c != nil {
		c.cancel()
	}
	delete(m.sets, id)
	delete(m.waiting, id)
	delete(m.setDrives, id)
	err := m.st.deleteParity(id)
	m.mu.Unlock()
	if err != nil {
		return err
	}
	m.log.Info("parity set removed", "set", id)
	return m.st.deleteRuns(id)
}

// FoundParity is a set on this server's drives that the manager does not
// know, such as after a new installation.
type FoundParity struct {
	ID     string   `json:"id"`
	Label  string   `json:"label"`
	Drives []string `json:"drives"` // names of the drives it was found on
}

// FindParity looks for sets on drives that belong to none here.
func (m *Manager) FindParity(ctx context.Context) ([]FoundParity, error) {
	byID, _, err := m.strayParity(ctx)
	if err != nil {
		return nil, err
	}
	out := []FoundParity{}
	for _, f := range byID {
		out = append(out, *f)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ID < out[b].ID })
	return out, nil
}

func (m *Manager) strayParity(ctx context.Context) (map[string]*FoundParity, map[string][]ParityMember, error) {
	ph, err := m.parityHost()
	if err != nil {
		return nil, nil, err
	}
	used := m.parityDrivesInUse()
	m.mu.Lock()
	known := map[string]bool{}
	for id := range m.sets {
		known[id] = true
	}
	m.mu.Unlock()
	sets, members := map[string]*FoundParity{}, map[string][]ParityMember{}
	for _, d := range ph.ParityDrives() {
		if used[d.ID] != "" {
			continue
		}
		tree, _, err := openDrive(ph, d.ID, false)
		if err != nil {
			continue
		}
		id, err := parity.Identify(ctx, tree)
		tree.Close()
		if err != nil || known[id.Set] {
			continue
		}
		f := sets[id.Set]
		if f == nil {
			f = &FoundParity{ID: id.Set, Label: id.Label}
			sets[id.Set] = f
		}
		f.Drives = append(f.Drives, d.Name)
		members[id.Set] = append(members[id.Set], ParityMember{Role: id.Role, Index: id.Index, Drive: d.ID, Label: d.Name, Layout: d.Layout})
	}
	return sets, members, ctx.Err()
}

// ImportParity takes over a set found on the drives. Drives of the set that
// are not here show as missing and can be rebuilt. Syncs run only when
// someone starts them, until a schedule is set.
func (m *Manager) ImportParity(ctx context.Context, id string) (ParityView, error) {
	_, stray, err := m.strayParity(ctx)
	if err != nil {
		return ParityView{}, err
	}
	if len(stray[id]) == 0 {
		return ParityView{}, ErrNoSet
	}
	ps := ParitySet{ID: id, Members: stray[id], Schedule: Schedule{Type: ScheduleManual}, ScrubDays: DefaultChecks().ScrubDays}
	set, fs, err := m.openParity(ctx, &ps, false, m.parityOptions(nil))
	if err != nil {
		return ParityView{}, fmt.Errorf("the parity set cannot be opened: %w", err)
	}
	defer closeDrives(fs)
	var members []ParityMember
	for _, d := range set.Drives() {
		mb := ParityMember{Role: d.Role, Index: d.Index, Label: d.Label}
		if i := ps.member(d.Role, d.Index); i >= 0 {
			mb = ps.Members[i]
		}
		members = append(members, mb)
	}
	ps.Members = members
	ps.Exclude = slices.Clone(set.Content().Exclude)
	ps.Name = set.Label()
	ps.normalize()
	if ps.Validate() != nil {
		ps.Name = "Parity set"
	}
	if err := ps.Validate(); err != nil {
		return ParityView{}, err
	}
	st := ParityState{LastScheduled: m.now(), LastScrub: m.now()}
	if c := set.Content(); !c.Synced.IsZero() {
		st.LastSuccess, st.LastFinished, st.LastStatus = c.Synced, c.Synced, "ok"
	}
	if err := m.saveNewParity(&ps, st); err != nil {
		return ParityView{}, err
	}
	m.log.Info("parity set imported", "set", id)
	v, _ := m.ParitySet(ctx, id)
	return v, nil
}

// --- views -----------------------------------------------------------------------

// ParityView is a set with what the manager knows about it.
type ParityView struct {
	ParitySet
	State  ParityState       `json:"state"`
	Next   time.Time         `json:"next"`
	Health Health            `json:"health"`
	Task   *TaskView         `json:"task,omitempty"`
	Drives []ParityDriveView `json:"drives"` // in the order of Members
	// Waiting: a sync is due and starts when every drive is ready.
	Waiting  bool `json:"waiting,omitempty"`
	Counting bool `json:"counting,omitempty"`
}

// ParityDriveView is how a drive of a set is doing.
type ParityDriveView struct {
	ParityMember
	State  string      `json:"state"`
	Detail string      `json:"detail,omitempty"`
	Name   string      `json:"name"` // the drive's name now, or its label
	Free   int64       `json:"free"`
	Total  int64       `json:"total"` // 0 when not known
	Disk   *DiskHealth `json:"disk,omitempty"`
}

// ParitySets lists the sets by name.
func (m *Manager) ParitySets(ctx context.Context) []ParityView {
	m.mu.Lock()
	ids := make([]string, 0, len(m.sets))
	for id := range m.sets {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	out := []ParityView{}
	for _, id := range ids {
		if v, ok := m.ParitySet(ctx, id); ok {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Name != out[b].Name {
			return out[a].Name < out[b].Name
		}
		return out[a].ID < out[b].ID
	})
	return out
}

// HasParitySet says whether id is a parity set.
func (m *Manager) HasParitySet(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.sets[id]
	return ok
}

// ParityDriveIDs names the drives that hold the parity of a set.
func (m *Manager) ParityDriveIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for _, ps := range m.sets {
		for _, mb := range ps.Members {
			if mb.Role == parity.RoleParity && mb.Drive != "" {
				out = append(out, mb.Drive)
			}
		}
	}
	return out
}

// ParitySet returns one set.
func (m *Manager) ParitySet(ctx context.Context, id string) (ParityView, bool) {
	m.mu.Lock()
	ps, ok := m.sets[id]
	cached := m.setDrives[id]
	_, busy := m.tasks[id]
	m.mu.Unlock()
	if !ok {
		return ParityView{}, false
	}
	var drives []foundDrive
	if cached != nil && (busy || m.now().Sub(cached.at).Abs() < foundFor) {
		drives = cached.drives
	} else if fs, err := m.findDrives(ctx, &ps, false); err == nil {
		closeDrives(fs)
		m.rememberDrives(id, fs)
		drives = fs
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if ps, ok = m.sets[id]; !ok {
		return ParityView{}, false
	}
	now := m.now()
	st := m.st.parityState(id)
	v := ParityView{ParitySet: ps, State: st, Waiting: m.waiting[id] != "", Counting: m.counting[id] != nil}
	for i, mb := range ps.Members {
		d := ParityDriveView{ParityMember: mb, State: DriveError, Name: mb.name()}
		if i < len(drives) {
			d.State, d.Detail = drives[i].State, drives[i].Detail
			d.Free, d.Total = drives[i].Free, drives[i].Total
			if drives[i].Name != "" {
				d.Name = drives[i].Name
			}
		}
		if h, ok := st.Disks[mb.key()]; ok {
			d.Disk = &h
		}
		v.Drives = append(v.Drives, d)
	}
	if !ps.Paused {
		v.Next = ps.Schedule.Next(st.LastScheduled)
	}
	if t, ok := m.tasks[id]; ok {
		tv := m.taskViewLocked(t)
		v.Task = &tv
	}
	v.Health = parityHealth(&v, now)
	return v, true
}

// parityHealth says how a set is doing, worst news first.
func parityHealth(v *ParityView, now time.Time) Health {
	st := &v.State
	var age time.Duration
	if !st.LastSuccess.IsZero() {
		age = since(now, st.LastSuccess)
	}
	is := func(level, code, reason string) Health {
		return Health{Level: level, Code: code, Reason: reason, Age: age}
	}
	for _, d := range v.Drives {
		switch d.State {
		case DriveOK:
		case DriveUnfinished:
			return is("error", "rebuildUnfinished", "The rebuild of a drive has not finished")
		default:
			return is("error", "driveMissing", "A drive is missing: until it is back or rebuilt, nothing new is protected")
		}
	}
	for _, d := range v.Drives {
		if d.Disk != nil && d.Disk.Status == DiskFailing {
			return is("error", "diskFailing", "A disk of the set says it is failing")
		}
	}
	if st.Damage != nil {
		return is("error", "parityDamaged", "Damaged files were found that could not be repaired")
	}
	switch st.LastStatus {
	case "stopped":
		return is("error", "syncStopped", "A safety check stopped the last sync")
	case "failed":
		return is("error", "syncFailed", "The last sync failed")
	}
	if v.Paused {
		return is("paused", "paused", "Paused")
	}
	if st.LastSuccess.IsZero() {
		return is("never", "neverSynced", "Nothing is protected before the first sync")
	}
	if period := v.Schedule.Period(now); period > 0 {
		if age > 4*period+time.Hour {
			return is("error", "syncOverdue", "No sync for a long time")
		}
		if age > 2*period+time.Hour {
			return is("warning", "syncLate", "The sync is late")
		}
	}
	for _, d := range v.Drives {
		if d.Disk != nil && d.Disk.Status == DiskWarning {
			return is("warning", "diskWorn", "A disk of the set shows signs of wear")
		}
	}
	switch st.LastStatus {
	case "errors":
		return is("warning", "unprotectedFiles", "Some files could not be protected")
	case "canceled":
		return is("warning", "syncCanceled", "The last sync was canceled")
	}
	return is("ok", "synced", "Up to date")
}

// --- counting unprotected changes ----------------------------------------------

// countsFor is how old the counts of a set may get while someone looks.
const countsFor = 10 * time.Minute

// CountParity counts a set's unprotected changes in the background, unless
// a task of the set is running. Without force it only does so when the last
// count is old.
func (m *Manager) CountParity(id string, force bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	ps, ok := m.sets[id]
	if !ok {
		return ErrNoSet
	}
	if m.closed || m.tasks[id] != nil || m.counting[id] != nil {
		return nil
	}
	if c := m.st.parityState(id).Counts; !force && c != nil && m.now().Sub(c.At).Abs() < countsFor {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := &counter{cancel: cancel, done: make(chan struct{})}
	m.counting[id] = c
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer close(c.done)
		defer cancel()
		counts, err := m.countParity(ctx, &ps)
		if err != nil && ctx.Err() == nil {
			m.log.Warn("could not count the unprotected changes of a parity set", "set", id, "error", err)
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		delete(m.counting, id)
		if _, there := m.sets[id]; !there || ctx.Err() != nil {
			return
		}
		st := m.st.parityState(id)
		if counts == nil {
			// The old numbers stay, marked, so it is not tried at every look.
			counts = &ParityCounts{}
			if st.Counts != nil {
				*counts = *st.Counts
			}
			counts.At, counts.Partial = m.now(), true
		}
		st.Counts = counts
		if err := m.st.putParityState(id, st); err != nil {
			m.log.Warn("could not save the counts of a parity set", "set", id, "error", err)
		}
	}()
	return nil
}

// stopCounting ends a running count before a task of the set starts.
func (m *Manager) stopCounting(id string) {
	m.mu.Lock()
	c := m.counting[id]
	m.mu.Unlock()
	if c != nil {
		c.cancel()
		<-c.done
	}
}

func (m *Manager) countParity(ctx context.Context, ps *ParitySet) (*ParityCounts, error) {
	set, fs, err := m.openParity(ctx, ps, false, m.parityOptions(nil))
	if err != nil {
		return nil, err
	}
	defer closeDrives(fs)
	return m.countOpen(ctx, set)
}

func (m *Manager) countOpen(ctx context.Context, set *parity.Set) (*ParityCounts, error) {
	st, err := set.Status(ctx)
	if err != nil {
		return nil, err
	}
	c := &ParityCounts{
		At: m.now(), Synced: st.Synced, Files: st.Files, Bytes: st.Bytes,
		Added: st.Added, Changed: st.Changed, Removed: st.Removed, ChangedBytes: st.ChangedBytes,
		ParityBytes: st.ParityBytes, NextParityBytes: st.NextParityBytes, Bad: st.Bad, Dirty: st.Dirty,
		Drives: map[string]ParityDriveCounts{},
	}
	for _, d := range st.Drives {
		if d.Role != parity.RoleData {
			continue
		}
		if !d.Present || d.Unreadable != "" || d.Unfinished {
			c.Partial = true
		}
		c.Drives[slotKey(d.Role, d.Index)] = ParityDriveCounts{Files: d.Files, Bytes: d.Bytes, Added: d.Added, Changed: d.Changed, Removed: d.Removed, ChangedBytes: d.ChangedBytes}
	}
	return c, nil
}

// maxListedChanges is how many files ParityChanges names of each kind.
const maxListedChanges = 500

// ParityChangeList names the files that differ from the last sync. The
// totals count all of them, also those not listed.
type ParityChangeList struct {
	parity.Changes
	AddedTotal   int `json:"addedTotal"`
	ChangedTotal int `json:"changedTotal"`
	RemovedTotal int `json:"removedTotal"`
	// Partial: a drive was away, so its changes are not listed.
	Partial bool `json:"partial,omitempty"`
}

// ParityChanges lists a set's unprotected changes.
func (m *Manager) ParityChanges(ctx context.Context, id string) (*ParityChangeList, error) {
	m.mu.Lock()
	ps, ok := m.sets[id]
	_, busy := m.tasks[id]
	m.mu.Unlock()
	if !ok {
		return nil, ErrNoSet
	}
	if busy {
		return nil, ErrBusy
	}
	set, fs, err := m.openParity(ctx, &ps, false, m.parityOptions(nil))
	if err != nil {
		return nil, err
	}
	defer closeDrives(fs)
	ch, err := set.Changes(ctx)
	if err != nil {
		return nil, err
	}
	out := &ParityChangeList{Changes: *ch, AddedTotal: len(ch.Added), ChangedTotal: len(ch.Changed), RemovedTotal: len(ch.Removed)}
	for i, f := range fs {
		if ps.Members[i].Role == parity.RoleData && f.State != DriveOK {
			out.Partial = true
		}
	}
	for _, l := range []*[]parity.Change{&out.Added, &out.Changed, &out.Removed} {
		if *l == nil {
			*l = []parity.Change{}
		}
		if len(*l) > maxListedChanges {
			*l = (*l)[:maxListedChanges]
		}
	}
	return out, nil
}
