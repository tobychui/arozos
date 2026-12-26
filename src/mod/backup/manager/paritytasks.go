package manager

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/parity"
)

// ParityRequest is what a task of a parity set was asked for.
type ParityRequest struct {
	// AcceptChanges: the sync goes on although the safety check trips.
	AcceptChanges bool
	// AcceptDamage: the sync protects damaged files as they are now.
	AcceptDamage bool
	// Files a fix brings back; none means a full check that repairs damage
	// and leaves deleted files deleted.
	Files []parity.FileRef
	// Share of the set a scrub reads; 0 is all of it.
	Share float64
	// Role, Index and To say which drive a rebuild makes again, and on
	// which drive.
	Role  parity.Role
	Index int
	To    string
}

// ParityFile is a file of a set, with the name of its drive.
type ParityFile struct {
	Drive string `json:"drive"`
	Path  string `json:"path"`
}

// ParityRun is what a run of a set did. Lists name up to
// maxRecordedErrors files; totals count all of them.
type ParityRun struct {
	// Files and Bytes are what is protected after a sync.
	Files   int64 `json:"files,omitempty"`
	Bytes   int64 `json:"bytes,omitempty"`
	Added   int   `json:"added,omitempty"`
	Changed int   `json:"changed,omitempty"`
	Removed int   `json:"removed,omitempty"`
	// Unprotected files could not be protected: they changed while they
	// were read, or could not be read.
	Unprotected      []ParityFile `json:"unprotected,omitempty"`
	UnprotectedTotal int          `json:"unprotectedTotal,omitempty"`
	// Read counts the bytes a check read, and RoundDone says that the last
	// part of the set was among them.
	Read      int64 `json:"read,omitempty"`
	RoundDone bool  `json:"roundDone,omitempty"`
	// Found counts the damaged blocks a check found.
	Found         int64        `json:"found,omitempty"`
	Repaired      []ParityFile `json:"repaired,omitempty"`
	RepairedTotal int          `json:"repairedTotal,omitempty"`
	// Lost files could not be repaired or brought back.
	Lost      []ParityFile `json:"lost,omitempty"`
	LostTotal int          `json:"lostTotal,omitempty"`
	// Skipped files changed since the last sync, so they were left alone.
	Skipped      []ParityFile `json:"skipped,omitempty"`
	SkippedTotal int          `json:"skippedTotal,omitempty"`
	// ParityRepaired and ParityLost count parity blocks written again and
	// those that could not be computed.
	ParityRepaired int64 `json:"parityRepaired,omitempty"`
	ParityLost     int64 `json:"parityLost,omitempty"`
	// Written counts the bytes of repaired files.
	Written int64 `json:"written,omitempty"`
	// Drive is the drive that was rebuilt, and Onto where.
	Drive string `json:"drive,omitempty"`
	Onto  string `json:"onto,omitempty"`
}

// maxSyncRepairs is how many damaged files a sync repairs by itself before
// it gives up and asks for a full repair.
const maxSyncRepairs = 20

// parityOptions are the engine's options for a task, or for a look at a set
// when t is nil.
func (m *Manager) parityOptions(t *task) *backup.Options {
	if t != nil {
		return m.engineOptions(t)
	}
	return &backup.Options{
		Logger:   m.log,
		CacheDir: m.opts.CacheDir,
		Host:     m.opts.HostName,
		Clock:    m.opts.Clock,
		LockWait: m.opts.LockWait,
	}
}

// openParity opens a set with the drives that are here. The caller closes
// the drives.
func (m *Manager) openParity(ctx context.Context, ps *ParitySet, write bool, opts *backup.Options) (*parity.Set, []foundDrive, error) {
	fs, err := m.findDrives(ctx, ps, write)
	if err != nil {
		return nil, nil, err
	}
	m.rememberDrives(ps.ID, fs)
	set, err := openFound(ctx, opts, fs)
	if err != nil {
		closeDrives(fs)
		return nil, nil, err
	}
	return set, fs, nil
}

func openFound(ctx context.Context, opts *backup.Options, fs []foundDrive) (*parity.Set, error) {
	var trees []backend.Tree
	for _, f := range fs {
		if f.tree != nil {
			trees = append(trees, f.tree)
		}
	}
	if len(trees) == 0 {
		if err := notReady(fs); err != nil {
			return nil, err
		}
	}
	return parity.Open(ctx, opts, trees...)
}

// --- starting tasks --------------------------------------------------------------

func (m *Manager) startParity(id, kind, trigger string, req ParityRequest) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.startParityLocked(id, kind, trigger, req)
}

func (m *Manager) startParityLocked(id, kind, trigger string, req ParityRequest) error {
	if m.closed {
		return ErrClosed
	}
	ps, ok := m.sets[id]
	if !ok {
		return ErrNoSet
	}
	return m.queueLocked(&task{job: ps.job(), set: &ps, kind: kind, trigger: trigger, parity: req})
}

// SyncParity queues a sync of a set. acceptChanges lets it go on when many
// files were deleted or changed, acceptDamage when damaged files cannot be
// repaired.
func (m *Manager) SyncParity(id string, acceptChanges, acceptDamage bool) error {
	return m.startParity(id, TaskSync, TriggerManual, ParityRequest{AcceptChanges: acceptChanges, AcceptDamage: acceptDamage})
}

// ScrubParity queues a check of everything a set protects.
func (m *Manager) ScrubParity(id string) error {
	return m.startParity(id, TaskScrub, TriggerManual, ParityRequest{Share: 1})
}

// FixParity queues a fix: with files it brings those back, without any it
// reads the whole set and repairs damage.
func (m *Manager) FixParity(id string, files []parity.FileRef) error {
	return m.startParity(id, TaskFix, TriggerManual, ParityRequest{Files: files})
}

// DissolveParity queues the removal of a set with its parity. The files on
// the data drives stay.
func (m *Manager) DissolveParity(id string) error {
	return m.startParity(id, TaskDissolve, TriggerManual, ParityRequest{})
}

// RebuildParity queues a rebuild of a drive of a set on the drive to, which
// may be the same one after its disk was swapped. It returns a
// *ConfirmError when the drive raises doubts and confirm is not set.
func (m *Manager) RebuildParity(ctx context.Context, id string, role parity.Role, index int, to string, confirm bool) error {
	ph, err := m.parityHost()
	if err != nil {
		return err
	}
	m.mu.Lock()
	ps, ok := m.sets[id]
	counts := m.st.parityState(id).Counts
	_, busy := m.tasks[id]
	m.mu.Unlock()
	if !ok {
		return ErrNoSet
	}
	if busy {
		return ErrBusy
	}
	slot := ps.member(role, index)
	if slot < 0 {
		return errors.New("the set has no such drive")
	}
	known := drivesByID(ph)
	d, ok := known[to]
	if !ok {
		return errors.New("the new drive is not connected, or is not on a disk of this server")
	}
	if set := m.parityDrivesInUse()[to]; set != "" && ps.Members[slot].Drive != to {
		return fmt.Errorf("%s already belongs to the parity set %q", d.Name, set)
	}
	fs, err := m.findDrives(ctx, &ps, false)
	if err != nil {
		return err
	}
	closeDrives(fs)
	m.rememberDrives(id, fs)
	if fs[slot].State == DriveOK && fs[slot].Drive == to {
		return fmt.Errorf("%s works; use Check to look for damage on it", d.Name)
	}
	for i, f := range fs {
		if i != slot && role == parity.RoleParity && ps.Members[i].Role == parity.RoleData && f.State != DriveOK {
			return fmt.Errorf("%s is needed to make parity again; rebuild it first", f.Name)
		}
	}
	tree, loc, err := openDrive(ph, to, false)
	if err != nil {
		return fmt.Errorf("%s cannot be used: %w", d.Name, err)
	}
	has, err := parity.Identify(ctx, tree)
	tree.Close()
	switch {
	case errors.Is(err, backup.ErrNotABackup):
	case err == nil && has.Set == id && has.Role == role && has.Index == index:
	case err == nil || errors.Is(err, parity.ErrNotParity):
		return fmt.Errorf("%s already holds a backup or part of a parity set; pick an empty drive", d.Name)
	default:
		return fmt.Errorf("%s cannot be used: %w", d.Name, err)
	}
	var data, par []string
	for i, mb := range ps.Members {
		drive := mb.Drive
		if i == slot {
			drive = to
		} else if other, err := ph.WholeDrive(drive); err == nil && realOverlap(other.Folder.Local, loc.Folder.Local) {
			return fmt.Errorf("%s and %s are the same folder, or one is inside the other", d.Name, fs[i].Name)
		}
		if _, here := known[drive]; !here {
			continue
		}
		if mb.Role == parity.RoleData {
			data = append(data, drive)
		} else {
			par = append(par, drive)
		}
	}
	if counts != nil && errors.Is(err, backup.ErrNotABackup) && d.Total > 0 {
		need := counts.ParityBytes
		if role == parity.RoleData {
			need = counts.Drives[slotKey(role, index)].Bytes
		}
		if d.Free < need {
			return fmt.Errorf("%s is too small: the rebuild needs %s, and %s is free", d.Name, sizeText(need), sizeText(d.Free))
		}
	}
	var doubts []ParityWarning
	for _, w := range parityDoubts(known, data, par) {
		if w.Code == "sameDisk" && slices.Contains(w.Drives, d.Name) {
			doubts = append(doubts, w)
		}
	}
	if was := ps.Members[slot]; role == parity.RoleData && was.Layout != "" && was.Layout != d.Layout {
		doubts = append(doubts, ParityWarning{Code: "layout", Drives: []string{d.Name, was.name()},
			Message: fmt.Sprintf("%s has another layout than %s had, so ArozOS may not show the files in the same folders; change it in Storage Pools", d.Name, was.name())})
	}
	if len(doubts) > 0 && !confirm {
		return &ConfirmError{doubts}
	}
	return m.startParity(id, TaskRebuild, TriggerManual, ParityRequest{Role: role, Index: index, To: to})
}

// sizeText writes a size for an English message.
func sizeText(n int64) string {
	units := []string{"bytes", "KB", "MB", "GB", "TB", "PB"}
	v, i := float64(n), 0
	for v >= 1000 && i < len(units)-1 {
		v, i = v/1000, i+1
	}
	if i == 0 {
		return fmt.Sprintf("%d bytes", n)
	}
	return fmt.Sprintf("%.1f %s", v, units[i])
}

// checkParity queues the sets whose sync or check is due. A set with a
// drive that is not ready waits for it, and the administrators hear of it
// once.
func (m *Manager) checkParity() {
	type due struct {
		ps   ParitySet
		kind string
	}
	var list []due
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	now := m.now()
	for id, ps := range m.sets {
		if ps.Paused {
			delete(m.waiting, id)
			continue
		}
		if _, busy := m.tasks[id]; busy {
			continue
		}
		st := m.st.parityState(id)
		kind := ""
		if next := ps.Schedule.Next(st.LastScheduled); !next.IsZero() && !now.Before(next) {
			kind = TaskSync
		} else {
			delete(m.waiting, id)
			if ps.ScrubDays > 0 && !st.LastSuccess.IsZero() && now.Sub(later(st.LastScrub, ps.Created, now)) >= 24*time.Hour {
				kind = TaskScrub
			}
		}
		if kind != "" && ps.Schedule.InWindow(now) {
			list = append(list, due{ps, kind})
		}
	}
	m.mu.Unlock()
	sort.Slice(list, func(a, b int) bool { return list[a].ps.ID < list[b].ps.ID })

	for _, d := range list {
		id := d.ps.ID
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		fs, err := m.findDrives(ctx, &d.ps, false)
		cancel()
		if err == nil {
			closeDrives(fs)
			m.rememberDrives(id, fs)
			err = notReady(fs)
		}
		var notice *Notice
		m.mu.Lock()
		ps, there := m.sets[id]
		if !there || ps.Paused {
			m.mu.Unlock()
			continue
		}
		st := m.st.parityState(id)
		if err != nil {
			if d.kind == TaskSync {
				m.waiting[id] = "drive"
			}
			if alert := err.Error(); st.DriveAlert != alert {
				st.DriveAlert = alert
				m.saveParityStateLocked(id, st)
				if ps.Notify != NotifyNever {
					notice = &Notice{JobID: id, Level: "error", Title: "A parity set is missing a drive",
						Message: fmt.Sprintf("%s: %s. Nothing new is protected until every drive is back or rebuilt.", ps.Name, trimDriveError(err))}
				}
			}
		} else {
			delete(m.waiting, id)
			st.DriveAlert = ""
			req := ParityRequest{}
			if d.kind == TaskSync {
				st.LastScheduled = now
			} else {
				st.LastScrub = now
				req.Share = 1 / float64(ps.ScrubDays)
			}
			if m.saveParityStateLocked(id, st) {
				if err := m.startParityLocked(id, d.kind, TriggerSchedule, req); err != nil && !errors.Is(err, ErrBusy) {
					m.log.Warn("could not queue a scheduled task of a parity set", "set", id, "task", d.kind, "error", err)
				}
			}
		}
		m.mu.Unlock()
		if notice != nil {
			m.notifyAdmins(*notice)
		}
	}
}

func (m *Manager) saveParityStateLocked(id string, st ParityState) bool {
	if err := m.st.putParityState(id, st); err != nil {
		m.log.Warn("could not save the state of a parity set", "set", id, "error", err)
		return false
	}
	return true
}

// trimDriveError drops the prefix notReady's errors share.
func trimDriveError(err error) string {
	s := err.Error()
	if p := errDriveBroken.Error() + ": "; errors.Is(err, errDriveBroken) && len(s) > len(p) {
		return s[len(p):]
	}
	return s
}

func (m *Manager) notifyAdmins(n Notice) {
	if ph, err := m.parityHost(); err == nil {
		ph.NotifyAdmins(n)
	}
}

// --- running tasks ---------------------------------------------------------------

// parityTask is a running task of a set with its results so far.
type parityTask struct {
	*task
	ps     *ParitySet
	rec    *RunRecord
	sum    *ParityRun
	counts *ParityCounts
	// names of the drives, by role and index
	names map[string]string
	moved string // the drive a rebuild finished on
	gone  bool   // the set was dissolved
}

// runParity runs one task of a parity set on its own goroutine.
func (m *Manager) runParity(t *task) {
	m.stopCounting(t.job.ID)
	m.mu.Lock()
	ps, there := m.sets[t.job.ID]
	m.mu.Unlock()
	if !there {
		ps = *t.set
		t.cancel()
	}
	rec := RunRecord{
		Key:     t.key,
		JobID:   ps.ID,
		JobName: ps.Name,
		Kind:    KindParity,
		Task:    t.kind,
		Trigger: t.trigger,
		Started: t.started,
		Source:  ps.labels(parity.RoleData),
		Target:  ps.labels(parity.RoleParity),
	}
	pt := &parityTask{task: t, ps: &ps, rec: &rec, sum: &ParityRun{}, names: map[string]string{}}
	for _, mb := range ps.Members {
		pt.names[mb.key()] = mb.name()
	}
	func() {
		defer func() {
			if r := recover(); r != nil {
				rec.Status = "failed"
				rec.Error = fmt.Sprintf("internal error: %v", r)
				m.log.Error("parity task panicked", "set", ps.ID, "panic", fmt.Sprint(r))
			}
		}()
		switch t.kind {
		case TaskSync:
			m.paritySync(pt)
		case TaskScrub:
			m.parityScrub(pt)
		case TaskFix:
			m.parityFix(pt)
		case TaskRebuild:
			m.parityRebuild(pt)
		case TaskDissolve:
			m.parityDissolve(pt)
		}
	}()
	rec.Finished = m.now()
	if t.kind != TaskDissolve {
		rec.Parity = pt.sum
	}

	m.mu.Lock()
	rec.Warnings = append(rec.Warnings, t.warnings...)
	cur, there := m.sets[ps.ID]
	was := ""
	switch {
	case !there:
	case pt.gone:
		delete(m.sets, ps.ID)
		delete(m.waiting, ps.ID)
		delete(m.setDrives, ps.ID)
		if err := m.st.deleteParity(ps.ID); err != nil {
			m.log.Warn("could not forget a removed parity set", "set", ps.ID, "error", err)
		}
		if err := m.st.deleteRuns(ps.ID); err != nil {
			m.log.Warn("could not delete the history of a removed parity set", "set", ps.ID, "error", err)
		}
	default:
		delete(m.setDrives, ps.ID) // look at them again
		if err := m.st.addRun(rec); err != nil {
			m.log.Warn("could not save a run record", "set", ps.ID, "error", err)
		}
		if pt.moved != "" {
			m.moveMemberLocked(cur, t.parity, pt.moved)
		}
		st := m.st.parityState(ps.ID)
		was = st.LastStatus
		noteParity(&st, rec, t.parity)
		if pt.counts != nil {
			st.Counts = pt.counts
		}
		if t.kind == TaskRebuild && pt.moved != "" {
			st.DriveAlert = ""
			delete(st.Disks, slotKey(t.parity.Role, t.parity.Index))
		}
		m.saveParityStateLocked(ps.ID, st)
	}
	delete(m.tasks, t.job.ID)
	m.busy--
	m.dispatchLocked()
	m.mu.Unlock()
	t.cancel()

	if there {
		m.notifyParity(&ps, rec, was)
	}
}

// moveMemberLocked records that a drive of a set is now on another drive.
func (m *Manager) moveMemberLocked(ps ParitySet, req ParityRequest, to string) {
	i := ps.member(req.Role, req.Index)
	if i < 0 {
		return
	}
	ps.Members = slices.Clone(ps.Members)
	mb := &ps.Members[i]
	mb.Drive = to
	if ph, err := m.parityHost(); err == nil {
		if d, ok := drivesByID(ph)[to]; ok {
			mb.Label, mb.Layout = d.Name, d.Layout
		}
	}
	if err := m.st.putParity(ps); err != nil {
		m.log.Warn("could not save the new drive of a parity set", "set", ps.ID, "error", err)
	}
	m.sets[ps.ID] = ps
}

// noteParity updates what a set's state says after a run.
func noteParity(st *ParityState, rec RunRecord, req ParityRequest) {
	damaged := func() {
		st.Damage = &Damage{Task: rec.Task, Run: rec.Key, Found: rec.Finished}
		st.DamagedFiles = nil
		for _, f := range rec.Parity.Lost {
			if len(st.DamagedFiles) < 10 {
				st.DamagedFiles = append(st.DamagedFiles, f.Path)
			}
		}
	}
	mended := func() { st.Damage, st.DamagedFiles = nil, nil }
	st.LastFinished = rec.Finished
	switch rec.Task {
	case TaskSync:
		st.LastRun, st.LastStatus = rec.Key, rec.Status
		switch rec.Status {
		case "ok", "errors":
			st.LastSuccess = rec.Finished
			st.Guard = nil
			// What a check found may lie in a part this sync did not read.
			if st.Damage != nil && (st.Damage.Task == TaskSync || req.AcceptDamage) {
				mended()
			}
		case "stopped":
			g := rec.Guard
			st.Guard = &g
		case StatusDamaged:
			damaged()
			st.LastStatus = "failed"
		}
	case TaskRebuild:
		// The syncs that failed for want of this drive are history.
		if st.LastStatus == "failed" && (rec.Status == "ok" || rec.Status == "errors") {
			st.LastStatus = ""
			if !st.LastSuccess.IsZero() {
				st.LastStatus = "ok"
			}
		}
	case TaskScrub, TaskFix:
		if rec.Parity.RoundDone {
			st.ScrubRound = rec.Finished
		}
		switch {
		case rec.Status == StatusDamaged:
			damaged()
		case rec.Status == StatusVerified && len(req.Files) == 0 && (rec.Task == TaskFix || req.Share >= 1):
			mended()
		}
		if rec.Trigger == TriggerManual && rec.Task == TaskScrub && rec.Started.After(st.LastScrub) {
			st.LastScrub = rec.Started
		}
	}
}

// failParity records why a task of a set did not finish.
func (m *Manager) failParity(pt *parityTask, err error) {
	m.failure(pt.task, pt.rec, err)
	if pt.ctx.Err() != nil {
		return
	}
	switch {
	case errors.Is(err, errDriveBroken):
		pt.rec.Error = sentence(trimDriveError(err))
	case errors.Is(err, lock.ErrLocked):
		pt.rec.Error = "Another program, such as arozbackup, is using a drive of this set; try again when it is done"
	case errors.Is(err, adapter.ErrAccess), errors.Is(err, ErrUnavailable):
		pt.rec.Error = "A drive of the set was disconnected or became read only during the run (" + err.Error() + ")"
	case errors.Is(err, parity.ErrNoContent):
		pt.rec.Error = "No drive of the set has a readable list of the protected files, so the set cannot be opened"
	case errors.Is(err, parity.ErrInTheWay):
		pt.rec.Error = "The new drive already has other files where the rebuild would write (" + err.Error() + "). Empty the drive, or move them away"
	}
}

func sentence(s string) string {
	if s == "" {
		return s
	}
	if c := s[0]; c >= 'a' && c <= 'z' {
		return string(c-'a'+'A') + s[1:]
	}
	return s
}

// list adds files to a list of a ParityRun, up to maxRecordedErrors.
func (pt *parityTask) list(to *[]ParityFile, total *int, refs []parity.FileRef) {
	*total += len(refs)
	for _, r := range refs {
		if len(*to) >= maxRecordedErrors {
			return
		}
		*to = append(*to, ParityFile{Drive: pt.names[slotKey(parity.RoleData, r.Drive)], Path: r.Path})
	}
}

// fixed adds what a fix or a rebuild did to the summary.
func (pt *parityTask) fixed(r *parity.FixResult) {
	s := pt.sum
	pt.list(&s.Repaired, &s.RepairedTotal, r.Repaired)
	var lost []parity.FileRef
	for _, l := range r.Unrecoverable {
		lost = append(lost, l.FileRef)
	}
	pt.list(&s.Lost, &s.LostTotal, lost)
	pt.list(&s.Skipped, &s.SkippedTotal, r.Changed)
	pt.list(&s.Unprotected, &s.UnprotectedTotal, r.Unprotected)
	s.ParityRepaired += r.ParityRepaired
	s.ParityLost += r.ParityLost
	s.Written += r.Bytes
}

// recount counts the set after a run, while it is open. The run is over, so
// a failure only costs the numbers.
func (m *Manager) recount(pt *parityTask, set *parity.Set) {
	c, err := m.countOpen(pt.ctx, set)
	if err != nil {
		m.log.Warn("could not count a parity set after a run", "set", pt.ps.ID, "error", err)
		return
	}
	pt.counts = c
}

func (m *Manager) paritySync(pt *parityTask) {
	ctx := pt.ctx
	set, fs, err := m.openParity(ctx, pt.ps, true, m.parityOptions(pt.task))
	if err == nil {
		defer closeDrives(fs)
		err = notReady(fs)
	}
	if err != nil {
		m.failParity(pt, err)
		return
	}
	exclude := slices.Clone(pt.ps.Exclude)
	so := parity.SyncOptions{
		AcceptDamage: pt.parity.AcceptDamage,
		Exclude:      &exclude,
		Check:        func(p *parity.SyncPlan) error { return m.checkSync(pt, fs, p) },
	}
	var res *parity.SyncResult
	for repairs := 0; ; repairs++ {
		res, err = set.SyncWith(ctx, so)
		var damage *parity.DamageError
		if !errors.As(err, &damage) || ctx.Err() != nil || repairs == maxSyncRepairs {
			break
		}
		// The file is damaged, not changed: the old parity still has it.
		fr, ferr := set.Fix(ctx, parity.FixOptions{Files: []parity.FileRef{damage.File}, KeepDeleted: true})
		if ferr != nil {
			err = ferr
			break
		}
		pt.fixed(fr)
		if !slices.Contains(fr.Repaired, damage.File) {
			if len(fr.Unrecoverable) == 0 {
				pt.list(&pt.sum.Lost, &pt.sum.LostTotal, []parity.FileRef{damage.File})
			}
			break
		}
	}
	if err == nil && pt.parity.AcceptDamage && len(res.Unstable) > 0 {
		// The files just accepted are protected by a second pass.
		first := *res
		so.AcceptDamage, so.Check = false, nil
		if res, err = set.SyncWith(ctx, so); err == nil {
			res.Added, res.Changed, res.Removed = first.Added, first.Changed, first.Removed
		}
	}
	switch {
	case err == nil:
	case errors.Is(err, backup.ErrStoppedByGuard):
		pt.rec.Status = string(mirror.StatusStopped)
		pt.rec.Error = "Many files were deleted or changed since the last sync. A sync would make them impossible to bring back, so nothing was changed"
		m.recount(pt, set)
		return
	case errors.Is(err, parity.ErrDamaged) && ctx.Err() == nil:
		pt.rec.Status = StatusDamaged
		pt.rec.Error = "A file is damaged: it changed although nobody wrote it, and it could not be repaired. The sync stopped so that the parity does not take over the damage"
		m.recount(pt, set)
		return
	default:
		m.failParity(pt, err)
		return
	}
	s := pt.sum
	s.Files, s.Bytes = res.Files, res.Bytes
	s.Added, s.Changed, s.Removed = res.Added, res.Changed, res.Removed
	pt.rec.Run = res.RunID
	pt.rec.Status = "ok"
	if len(res.Unstable) > 0 {
		pt.list(&s.Unprotected, &s.UnprotectedTotal, res.Unstable)
		pt.rec.Status = "errors"
	}
	m.recount(pt, set)
}

// checkSync is the safety check before a sync writes anything: an alarming
// number of deleted or changed files, and room on the parity drives.
func (m *Manager) checkSync(pt *parityTask, fs []foundDrive, p *parity.SyncPlan) error {
	if !pt.parity.AcceptChanges {
		paths := func(cs []parity.Change) []string {
			var out []string
			for _, c := range cs {
				if len(out) == guard.MaxSamples {
					break
				}
				out = append(out, c.Path)
			}
			return out
		}
		pt.rec.Guard = guard.Check(guard.Stats{
			Files: p.Files, Added: int64(len(p.Changes.Added)),
			Modified: int64(len(p.Changes.Changed)), Deleted: int64(len(p.Changes.Removed)),
		}, map[guard.Rule][]string{
			guard.RuleMassDelete: paths(p.Changes.Removed),
			guard.RuleMassModify: paths(p.Changes.Changed),
		}, pt.ps.Limits)
		if pt.rec.Guard.Tripped() {
			return backup.ErrStoppedByGuard
		}
	}
	need := p.NextParityBytes - p.ParityBytes
	ph, err := m.parityHost()
	if err != nil || need <= 0 {
		return err
	}
	known := drivesByID(ph)
	for i, f := range fs {
		if pt.ps.Members[i].Role != parity.RoleParity {
			continue
		}
		if d, ok := known[f.Drive]; ok && d.Total > 0 && d.Free < need {
			return fmt.Errorf("the parity drive %s is full: this sync needs %s more, and %s is free", f.Name, sizeText(need), sizeText(d.Free))
		}
	}
	return nil
}

func (m *Manager) parityScrub(pt *parityTask) {
	set, fs, err := m.openParity(pt.ctx, pt.ps, true, m.parityOptions(pt.task))
	if err == nil {
		defer closeDrives(fs)
		err = notReady(fs)
	}
	if err != nil {
		m.failParity(pt, err)
		return
	}
	res, err := set.Scrub(pt.ctx, parity.ScrubOptions{Share: pt.parity.Share, Repair: true})
	if err != nil {
		m.failParity(pt, err)
		return
	}
	pt.rec.Run = res.RunID
	pt.sum.Read, pt.sum.RoundDone = res.Bytes, res.RoundDone
	for _, d := range res.Damage {
		pt.sum.Found += d.Blocks
	}
	if res.Fixed != nil {
		pt.fixed(res.Fixed)
	}
	m.settleFix(pt, set)
}

// settleFix gives a check or a full fix its status: what the engine still
// lists as damaged could not be repaired.
func (m *Manager) settleFix(pt *parityTask, set *parity.Set) {
	m.recount(pt, set)
	pt.rec.Status = StatusVerified
	if pt.sum.LostTotal > 0 || pt.sum.ParityLost > 0 || (pt.counts != nil && pt.counts.Bad > 0) {
		pt.rec.Status = StatusDamaged
	}
}

func (m *Manager) parityFix(pt *parityTask) {
	set, fs, err := m.openParity(pt.ctx, pt.ps, true, m.parityOptions(pt.task))
	if err != nil {
		m.failParity(pt, err)
		return
	}
	defer closeDrives(fs)
	named := len(pt.parity.Files) > 0
	res, err := set.Fix(pt.ctx, parity.FixOptions{Files: pt.parity.Files, Full: !named, KeepDeleted: true})
	if err != nil {
		m.failParity(pt, err)
		return
	}
	pt.rec.Run = res.RunID
	pt.fixed(res)
	if !named {
		pt.sum.RoundDone = true
		m.settleFix(pt, set)
		return
	}
	m.recount(pt, set)
	pt.rec.Status = "ok"
	if pt.sum.LostTotal > 0 {
		pt.rec.Status = "errors"
	}
}

func (m *Manager) parityRebuild(pt *parityTask) {
	ctx, req := pt.ctx, pt.parity
	ph, err := m.parityHost()
	if err != nil {
		m.failParity(pt, err)
		return
	}
	slot := pt.ps.member(req.Role, req.Index)
	pt.sum.Drive = pt.names[slotKey(req.Role, req.Index)]
	if d, ok := drivesByID(ph)[req.To]; ok {
		pt.sum.Onto = d.Name
	}
	fs, err := m.findDrives(ctx, pt.ps, true)
	if err != nil {
		m.failParity(pt, err)
		return
	}
	defer func() { closeDrives(fs) }()
	if fs[slot].tree != nil {
		// Its old drive, or what an interrupted rebuild left: the engine
		// makes the drive again without it.
		closeDrives(fs[slot : slot+1])
	}
	set, err := openFound(ctx, m.parityOptions(pt.task), fs)
	if err != nil {
		m.failParity(pt, err)
		return
	}
	to, _, err := openDrive(ph, req.To, true)
	if err != nil {
		m.failParity(pt, fmt.Errorf("the new drive cannot be used: %w", err))
		return
	}
	defer to.Close()
	res, err := set.Rebuild(ctx, parity.RebuildOptions{Role: req.Role, Index: req.Index, To: to})
	if has, ierr := parity.Identify(context.WithoutCancel(ctx), to); ierr == nil && has.Set == pt.ps.ID {
		// Also after a failure: the next try goes on there.
		pt.moved = req.To
	}
	if err != nil {
		m.failParity(pt, err)
		return
	}
	pt.rec.Run = res.RunID
	pt.fixed(res)
	m.recount(pt, set)
	pt.rec.Status = "ok"
	if pt.sum.LostTotal > 0 || pt.sum.ParityLost > 0 {
		pt.rec.Status = "errors"
	}
}

func (m *Manager) parityDissolve(pt *parityTask) {
	fs, err := m.findDrives(pt.ctx, pt.ps, true)
	if err != nil {
		m.failParity(pt, err)
		return
	}
	defer closeDrives(fs)
	var trees []backend.Tree
	for _, f := range fs {
		if f.tree != nil {
			trees = append(trees, f.tree)
		}
	}
	if err := parity.Dissolve(pt.ctx, m.parityOptions(pt.task), pt.ps.ID, trees...); err != nil {
		m.failParity(pt, err)
		return
	}
	pt.rec.Status = "ok"
	pt.gone = true
}

// --- notifications -----------------------------------------------------------------

// notifyParity tells the administrators about a run, as the set's level
// asks for. was is the status of the sync before, so that a set whose syncs
// keep stopping for the same reason says so once.
func (m *Manager) notifyParity(ps *ParitySet, r RunRecord, was string) {
	if r.Status == "canceled" {
		return
	}
	n := Notice{JobID: ps.ID, Level: "info"}
	s := r.Parity
	if s == nil {
		s = &ParityRun{}
	}
	fail := ps.Notify != NotifyNever
	all := ps.Notify == NotifyAlways
	switch r.Task {
	case TaskSync:
		switch r.Status {
		case "ok":
			if s.RepairedTotal > 0 && fail {
				n.Level, n.Title = "warning", "A parity sync repaired damaged files"
				n.Message = fmt.Sprintf("%s: %d files were damaged on the disk and have been repaired. The disk may be failing; keep an eye on it.", ps.Name, s.RepairedTotal)
				break
			}
			if !all {
				return
			}
			n.Title = "Parity sync finished"
			n.Message = fmt.Sprintf("%s: %d files are protected.", ps.Name, s.Files)
		case "errors":
			if !all && ps.Notify != NotifyWarnings {
				return
			}
			n.Level, n.Title = "warning", "Parity sync finished with problems"
			n.Message = fmt.Sprintf("%s: %d files could not be protected, because they changed or could not be read.", ps.Name, s.UnprotectedTotal)
		default:
			if !fail || (r.Trigger == TriggerSchedule && was == r.Status) {
				return
			}
			n.Level, n.Title = "error", "Parity sync failed"
			n.Message = ps.Name + ": " + r.Error + "."
			if r.Status == "stopped" {
				n.Title = "Parity sync stopped by a safety check"
				n.Message += " Open Backup Center to look at them."
			} else if r.Status == StatusDamaged {
				n.Title = "A parity sync found a damaged file"
			}
		}
	case TaskScrub:
		switch {
		case r.Status == StatusDamaged:
			if !fail {
				return
			}
			n.Level, n.Title = "error", "A parity check found damage"
			n.Message = ps.Name + ": some files or parity are damaged and could not be repaired. Open Backup Center to see which."
		case r.Status == StatusVerified && (s.RepairedTotal > 0 || s.ParityRepaired > 0):
			if !fail {
				return
			}
			n.Level, n.Title = "warning", "A parity check repaired damage"
			n.Message = ps.Name + ": damage was found and repaired. A disk may be failing; keep an eye on it."
		case r.Status == StatusVerified:
			if !all || r.Trigger != TriggerManual {
				return
			}
			n.Title, n.Message = "Parity check finished", ps.Name+": everything that was read is in order."
		default:
			if !fail {
				return
			}
			n.Level, n.Title, n.Message = "warning", "A parity check did not finish", ps.Name+": "+r.Error
		}
	case TaskFix:
		switch r.Status {
		case "ok", StatusVerified:
			n.Title = "Repair finished"
			n.Message = fmt.Sprintf("%s: %d files were written again.", ps.Name, s.RepairedTotal)
		case "errors", StatusDamaged:
			n.Level, n.Title = "error", "Repair finished with problems"
			n.Message = fmt.Sprintf("%s: %d files were written again, %d could not be.", ps.Name, s.RepairedTotal, s.LostTotal)
		default:
			n.Level, n.Title, n.Message = "error", "Repair failed", ps.Name+": "+r.Error
		}
	case TaskRebuild:
		switch r.Status {
		case "ok":
			n.Title = "Drive rebuilt"
			n.Message = fmt.Sprintf("%s: %s was made again on %s.", ps.Name, s.Drive, s.Onto)
		case "errors":
			n.Level, n.Title = "error", "Drive rebuilt with losses"
			n.Message = fmt.Sprintf("%s: %s was made again on %s, but %d files could not be brought back.", ps.Name, s.Drive, s.Onto, s.LostTotal)
		default:
			n.Level, n.Title, n.Message = "error", "Rebuild failed", ps.Name+": "+r.Error
		}
	case TaskDissolve:
		if r.Status == "ok" {
			return
		}
		n.Level, n.Title, n.Message = "error", "A parity set could not be removed", ps.Name+": "+r.Error
	default:
		return
	}
	m.notifyAdmins(n)
}

// checkParityDisks asks the disks of every set how they are doing. Each
// warning is told once.
func (m *Manager) checkParityDisks() {
	ph, err := m.parityHost()
	if err != nil {
		return
	}
	m.mu.Lock()
	sets := slices.Collect(maps.Values(m.sets))
	m.mu.Unlock()
	sort.Slice(sets, func(a, b int) bool { return sets[a].ID < sets[b].ID })
	for _, ps := range sets {
		disks := map[string]DiskHealth{}
		for _, mb := range ps.Members {
			if mb.Drive == "" {
				continue
			}
			h, err := ph.DriveHealth(mb.Drive)
			if err != nil {
				continue
			}
			if h.Checked.IsZero() {
				h.Checked = m.now()
			}
			disks[mb.key()] = h
		}
		var notices []Notice
		m.mu.Lock()
		if _, there := m.sets[ps.ID]; !there || m.closed {
			m.mu.Unlock()
			continue
		}
		st := m.st.parityState(ps.ID)
		alerts := map[string]string{}
		for _, mb := range ps.Members {
			h, ok := disks[mb.key()]
			if !ok {
				continue
			}
			key := h.alertKey()
			if key == "" {
				continue
			}
			alerts[mb.key()] = key
			if st.DiskAlerts[mb.key()] == key {
				continue
			}
			level := "warning"
			if h.Status == DiskFailing {
				level = "error"
			}
			notices = append(notices, Notice{JobID: ps.ID, Level: level, Title: "A disk of a parity set reports a problem",
				Message: fmt.Sprintf("%s: the disk of %s reports a problem (%s). Sync the set, then replace the disk and rebuild it.", ps.Name, mb.name(), h.Detail)})
		}
		st.Disks, st.DiskAlerts = disks, alerts
		m.saveParityStateLocked(ps.ID, st)
		m.mu.Unlock()
		if ps.Notify == NotifyNever {
			continue
		}
		for _, n := range notices {
			m.log.Warn("disk warning", "set", ps.ID, "message", n.Message)
			m.notifyAdmins(n)
		}
	}
}
