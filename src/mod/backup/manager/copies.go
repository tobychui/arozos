package manager

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/repo"
)

// A copy keeps a job's backup in a second place (the 3-2-1 rule: a USB
// disk next to the NAS, a server off site). It is the same backup, not a
// new one: a copy of a versioned backup is the same repository object for
// object (repo.Copy), so the same passphrase opens it; a copy of a mirror
// or sync backup is a mirror of its files (mirror.Target.Source), with the
// same paths and times. Either way the command restores from a copy on
// its own, a repair of the backup takes what it lost from a copy, and a
// copy checks itself against the backup.
//
// A copy runs as a task of its job, so it never reads a backup that is
// being written.

// TaskCopy brings a copy up to date; with mark it also reads all of the
// copy and writes again what is damaged.
const TaskCopy = "copy"

// ScheduleAfter runs a copy after each backup of its job that did not fail.
// Jobs cannot use it.
const ScheduleAfter = "after"

// maxCopies is how many copies a job may keep.
const maxCopies = 3

// Copy is a second place for a job's backup.
type Copy struct {
	ID       string   `json:"id"`
	Target   string   `json:"target"`
	Schedule Schedule `json:"schedule"`
	// Limit caps the bytes per second written to the copy; 0 is none.
	Limit  int64 `json:"limit,omitempty"`
	Paused bool  `json:"paused,omitempty"`
	// BackupID is the id of the backup in the copy's folder, learnt when
	// the copy was made. Runs refuse a folder that holds another backup.
	BackupID string    `json:"backupId,omitempty"`
	Created  time.Time `json:"created"`
}

// CopyState is what the manager remembers about a copy between runs.
type CopyState struct {
	LastScheduled time.Time `json:"lastScheduled"`
	// Due is set when a backup finished that an "after" copy has not
	// taken yet.
	Due          bool      `json:"due,omitempty"`
	LastRun      string    `json:"lastRun,omitempty"`
	LastStatus   string    `json:"lastStatus,omitempty"`
	LastFinished time.Time `json:"lastFinished"`
	LastSuccess  time.Time `json:"lastSuccess"`
}

// CopyView is a copy with its state, as part of a JobView.
type CopyView struct {
	Copy
	State   CopyState `json:"state"`
	Next    time.Time `json:"next"`
	Waiting bool      `json:"waiting,omitempty"` // its drive is missing
	Health  Health    `json:"health"`
}

// Errors of copies.
var (
	ErrNoCopy     = errors.New("no such copy of this backup")
	errCopyTarget = errors.New("the folder for the copy must not be inside the folder that is backed up, its backup or another copy, nor the other way round")
)

func copyKey(jobID, copyID string) string { return jobID + "/" + copyID }

// copyOf finds a copy of a job.
func (j *Job) copyOf(id string) (Copy, int, bool) {
	for i, c := range j.Copies {
		if c.ID == id {
			return c, i, true
		}
	}
	return Copy{}, -1, false
}

// validateCopy checks a copy against its job.
func validateCopy(j Job, c Copy) error {
	if c.Target == "" {
		return errors.New("pick the folder for the copy")
	}
	if len(c.Target) > maxPathLength || !strings.Contains(c.Target, ":/") || strings.ContainsRune(c.Target, 0) {
		return fmt.Errorf("%q is not a path on a drive", c.Target)
	}
	if IsRemoteTarget(c.Target) {
		_, folder, ok := splitRemoteTarget(c.Target)
		if !ok {
			return fmt.Errorf("%q is not a folder on a backup server", c.Target)
		}
		if err := checkRemoteFolder(folder); err != nil {
			return err
		}
		if c.Schedule.Type == ScheduleConnected {
			return errors.New("\"when the drive is connected\" works with drives of this server, not with backup servers")
		}
	}
	if overlaps(c.Target, j.Target) || (j.Source != SystemSource && overlaps(c.Target, j.Source)) {
		return errCopyTarget
	}
	for _, o := range j.Copies {
		if o.ID != c.ID && overlaps(o.Target, c.Target) {
			return errCopyTarget
		}
	}
	if err := c.Schedule.Validate(); err != nil {
		return err
	}
	if c.Limit < 0 {
		return errors.New("the speed limit must not be negative")
	}
	return nil
}

// copyTargetsLocked lists every backup folder in use, of jobs and their
// copies, but the one named by skipJob and skipCopy.
func (m *Manager) placesLocked(skipJob, skipCopy string) []struct{ place, name string } {
	var out []struct{ place, name string }
	for _, j := range m.jobs {
		if j.ID != skipJob || skipCopy != "" {
			out = append(out, struct{ place, name string }{m.placeOfLocked(j.Owner, j.Target), j.Name})
		}
		for _, c := range j.Copies {
			if j.ID == skipJob && c.ID == skipCopy {
				continue
			}
			out = append(out, struct{ place, name string }{m.placeOfLocked(j.Owner, c.Target), j.Name})
		}
	}
	return out
}

// AddCopy adds a copy to a job and makes it in its folder: an empty
// folder, or one that holds a copy of this backup already.
func (m *Manager) AddCopy(ctx context.Context, jobID string, c Copy) (JobView, error) {
	m.mu.Lock()
	j, ok := m.jobs[jobID]
	m.mu.Unlock()
	if !ok {
		return JobView{}, ErrNoJob
	}
	if len(j.Copies) >= maxCopies {
		return JobView{}, fmt.Errorf("a backup keeps at most %d copies", maxCopies)
	}
	c.ID = newID()
	c.Target = cleanVPath(c.Target)
	c.BackupID = ""
	if err := validateCopy(j, c); err != nil {
		return JobView{}, err
	}
	id, err := m.prepareCopy(ctx, j, c)
	if err != nil {
		return JobView{}, err
	}
	c.BackupID = id
	now := m.now()
	c.Created = now
	return m.saveCopy(jobID, c, true, now)
}

// UpdateCopy changes a copy's folder, schedule, limit or paused state. A
// copy cannot change while its job runs.
func (m *Manager) UpdateCopy(ctx context.Context, jobID string, c Copy) (JobView, error) {
	m.mu.Lock()
	j, ok := m.jobs[jobID]
	_, busy := m.tasks[jobID]
	m.mu.Unlock()
	if !ok {
		return JobView{}, ErrNoJob
	}
	old, _, ok := j.copyOf(c.ID)
	if !ok {
		return JobView{}, ErrNoCopy
	}
	if busy {
		return JobView{}, ErrBusy
	}
	c.Target = cleanVPath(c.Target)
	c.Created, c.BackupID = old.Created, old.BackupID
	if err := validateCopy(j, c); err != nil {
		return JobView{}, err
	}
	if c.Target != old.Target {
		id, err := m.prepareCopy(ctx, j, c)
		if err != nil {
			return JobView{}, err
		}
		c.BackupID = id
	}
	return m.saveCopy(jobID, c, scheduleChanged(old.Schedule, c.Schedule) || c.Target != old.Target, m.now())
}

func (m *Manager) saveCopy(jobID string, c Copy, restart bool, now time.Time) (JobView, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[jobID]
	if !ok {
		return JobView{}, ErrNoJob
	}
	if _, busy := m.tasks[jobID]; busy {
		return JobView{}, ErrBusy
	}
	place := m.placeOfLocked(j.Owner, c.Target)
	for _, p := range m.placesLocked(jobID, c.ID) {
		if overlaps(p.place, place) {
			return JobView{}, fmt.Errorf("the folder is already used by the backup %q", p.name)
		}
	}
	_, i, exists := j.copyOf(c.ID)
	copies := append([]Copy(nil), j.Copies...)
	if exists {
		copies[i] = c
	} else {
		copies = append(copies, c)
	}
	j.Copies = copies
	j.Updated = now
	if err := m.st.putJob(j); err != nil {
		return JobView{}, err
	}
	if restart {
		st := m.st.state(jobID)
		cs := st.Copies[c.ID]
		cs.LastScheduled = now
		st.setCopy(c.ID, cs)
		if err := m.st.putState(jobID, st); err != nil {
			return JobView{}, err
		}
	}
	m.jobs[jobID] = j
	return m.viewLocked(j, now), nil
}

// RemoveCopy takes a copy off a job. Its files stay where they are.
func (m *Manager) RemoveCopy(jobID, copyID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[jobID]
	if !ok {
		return ErrNoJob
	}
	_, i, ok := j.copyOf(copyID)
	if !ok {
		return ErrNoCopy
	}
	if t, busy := m.tasks[jobID]; busy && t.copy != nil && t.copy.ID == copyID {
		m.cancelLocked(t)
	}
	j.Copies = append(append([]Copy(nil), j.Copies[:i]...), j.Copies[i+1:]...)
	j.Updated = m.now()
	if err := m.st.putJob(j); err != nil {
		return err
	}
	st := m.st.state(jobID)
	delete(st.Copies, copyID)
	if err := m.st.putState(jobID, st); err != nil {
		return err
	}
	delete(m.present, copyKey(jobID, copyID))
	delete(m.waiting, copyKey(jobID, copyID))
	m.jobs[jobID] = j
	return nil
}

// RunCopy queues a run of a copy; with check it reads all of the copy too.
func (m *Manager) RunCopy(jobID, copyID string, check bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrClosed
	}
	j, ok := m.jobs[jobID]
	if !ok {
		return ErrNoJob
	}
	c, _, ok := j.copyOf(copyID)
	if !ok {
		return ErrNoCopy
	}
	return m.queueLocked(&task{job: j, kind: TaskCopy, trigger: TriggerManual, mark: check, copy: &c})
}

// setCopy stores the state of one copy.
func (st *JobState) setCopy(id string, cs CopyState) {
	if st.Copies == nil {
		st.Copies = map[string]CopyState{}
	}
	st.Copies[id] = cs
}

// prepareCopy checks a copy's folder as the job's owner and starts the copy
// there, returning the id of the backup the folder then holds.
func (m *Manager) prepareCopy(ctx context.Context, j Job, c Copy) (string, error) {
	if IsRemoteTarget(c.Target) {
		if err := m.checkVaultTarget(j.Owner, c.Target, j.Kind == KindVersioned && j.Versioned.Encrypted); err != nil {
			return "", err
		}
		if err := m.recountUsage(ctx, j.Owner, c.Target); err != nil {
			return "", err
		}
	} else {
		dst, err := m.host.Resolve(j.Owner, c.Target)
		if err != nil {
			return "", fmt.Errorf("the folder for the copy cannot be used: %w", err)
		}
		if j.Source != SystemSource {
			if src, err := m.host.Resolve(j.Owner, j.Source); err == nil && realOverlap(src.Folder.Local, dst.Folder.Local) {
				return "", errCopyTarget
			}
		}
	}
	if j.Kind == KindVersioned {
		from, err := m.openTarget(ctx, j.Owner, j.Target, false)
		if err != nil {
			return "", fmt.Errorf("the backup must be reachable to make a copy of it: %w", err)
		}
		defer from.Close()
		orig, err := repo.Open(ctx, from)
		if err != nil {
			return "", fmt.Errorf("the backup must have run once before it can be copied: %w", explainOpen(err))
		}
		to, err := m.openTarget(ctx, j.Owner, c.Target, true)
		if err != nil {
			return "", err
		}
		defer to.Close()
		if mf, err := backup.ReadManifest(ctx, to); err == nil {
			if mf.ID != orig.ID() {
				return "", errors.New("the folder holds another backup; pick an empty folder, or one with a copy of this backup")
			}
			return mf.ID, nil
		}
		if name, err := firstName(ctx, to); err != nil {
			return "", err
		} else if name != "" {
			return "", errors.New("the folder for the copy already has files in it; pick an empty folder")
		}
		return orig.ID(), nil
	}
	tree, err := m.openTargetTree(ctx, j.Owner, c.Target, true)
	if err != nil {
		return "", err
	}
	defer tree.Close()
	t, err := m.openOrCreateCopy(ctx, tree, j, c)
	if err != nil {
		return "", err
	}
	return t.Manifest().ID, nil
}

// firstName returns the first object of a store, "" when it is empty.
func firstName(ctx context.Context, s backend.Store) (string, error) {
	stop := errors.New("found")
	var name string
	err := s.List(ctx, "", func(i backend.Info) error {
		name = i.Name
		return stop
	})
	if err != nil && !errors.Is(err, stop) && !errors.Is(err, backend.ErrNotExist) {
		return "", err
	}
	return name, nil
}

// copySettings are the settings of the mirror a copy of a mirror or sync
// backup is: it holds exactly what the backup holds.
func copySettings(j Job) mirror.Settings {
	s := mirror.DefaultSettings(mirror.ModeMirror)
	s.RecycleDays = j.Settings.RecycleDays
	s.RehashDays = j.Settings.RehashDays
	s.ReadBack = j.Settings.ReadBack
	s.Recovery = j.Settings.Recovery
	return s
}

// openOrCreateCopy opens the mirror of a copy, or makes it in an empty
// folder.
func (m *Manager) openOrCreateCopy(ctx context.Context, tree backend.Tree, j Job, c Copy) (*mirror.Target, error) {
	t, err := mirror.Open(ctx, tree)
	switch {
	case err == nil:
		if c.BackupID != "" && t.Manifest().ID != c.BackupID {
			return nil, errors.New("the folder of the copy now holds another backup; the copy does not write over it")
		}
		if t.Settings().Mode != mirror.ModeMirror {
			return nil, errors.New("the folder holds another backup; pick an empty folder")
		}
		return t, nil
	case errors.Is(err, backup.ErrNotABackup):
	case errors.Is(err, mirror.ErrNotMirror):
		return nil, errors.New("the folder holds versioned backups or another kind of backup; pick an empty folder")
	default:
		return nil, fmt.Errorf("the backup in the folder cannot be read: %w", err)
	}
	if c.BackupID != "" {
		return nil, errors.New("the folder no longer holds the copy; remove the copy and add it again to start over")
	}
	t, err = mirror.Create(ctx, tree, copySettings(j), mirror.CreateOptions{
		Label:     j.Name + " (copy)",
		CreatedBy: "ArozOS Backup Center " + m.opts.Version,
	})
	if errors.Is(err, mirror.ErrNotEmpty) {
		return nil, errors.New("the folder for the copy already has files in it; pick an empty folder")
	}
	return t, err
}

// copyBackup runs one copy task.
func (m *Manager) copyBackup(t *task, rec *RunRecord) {
	ctx, j, c := t.ctx, t.job, *t.copy
	rec.CopyID = c.ID
	rec.Target = c.Target
	rec.Source = j.Target
	opts := m.engineOptions(t)
	if c.Limit > 0 && (opts.Limit == 0 || c.Limit < opts.Limit) {
		opts.Limit = c.Limit
	}
	if j.Kind == KindVersioned {
		m.copyVersioned(t, rec, c, opts)
		return
	}
	from, err := m.openTargetTree(ctx, j.Owner, j.Target, false)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the backup cannot be read: %w", err))
		return
	}
	defer from.Close()
	orig, err := mirror.Open(ctx, from)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the backup cannot be opened: %w", err))
		return
	}
	to, err := m.openTargetTree(ctx, j.Owner, c.Target, true)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer to.Close()
	m.healFor(ctx, to, rec)
	target, err := m.openOrCreateCopy(ctx, to, j, c)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	if want := copySettings(j); !sameSettings(target.Settings(), want) {
		if err := target.UpdateSettings(ctx, want, opts); err != nil {
			m.failure(t, rec, fmt.Errorf("the settings of the copy could not be saved: %w", err))
			return
		}
	}
	if t.mark {
		// Damaged files are marked, so the run below copies them again.
		if vr, err := target.Verify(ctx, opts, mirror.VerifyOptions{Mark: true}); err != nil {
			m.failure(t, rec, err)
			return
		} else if vr.Marked > 0 {
			rec.Warnings = append(rec.Warnings, fmt.Sprintf("%d damaged files of the copy were copied again", vr.Marked))
		}
	}
	// A safety check the owner already answered for this backup is not
	// asked again for its copy.
	if m.backupApproved(j.ID, c.ID) {
		opts.Decide = func(context.Context, guard.Report) guard.Decision { return guard.Apply }
	}
	res, err := target.Run(ctx, orig.Source(), opts, mirror.RunOptions{Source: j.Target, Limits: j.Limits})
	if res == nil {
		m.failure(t, rec, err)
		return
	}
	rec.Run = res.Run
	rec.Status = string(res.Status)
	rec.Counts = res.Counts
	rec.Guard = res.Guard
	rec.Decision = res.Decision
	rec.Errors = res.Errors
	if len(rec.Errors) > maxRecordedErrors {
		rec.Errors = rec.Errors[:maxRecordedErrors]
	}
	if err != nil {
		rec.Error = m.explain(t, err)
	}
}

// backupApproved reports whether the owner let the last backup of a job go
// on past a safety check after its copy last finished.
func (m *Manager) backupApproved(jobID, copyID string) bool {
	m.mu.Lock()
	st := m.st.state(jobID)
	m.mu.Unlock()
	if st.LastRun == "" {
		return false
	}
	r, ok := m.Run(jobID, st.LastRun)
	return ok && r.Task == TaskBackup && r.Decision == guard.Apply.String() && r.Finished.After(st.Copies[copyID].LastSuccess)
}

func (m *Manager) copyVersioned(t *task, rec *RunRecord, c Copy, opts *backup.Options) {
	ctx, j := t.ctx, t.job
	from, err := m.openTarget(ctx, j.Owner, j.Target, false)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the backup cannot be read: %w", err))
		return
	}
	defer from.Close()
	to, err := m.openTarget(ctx, j.Owner, c.Target, true)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer to.Close()
	if mf, err := backup.ReadManifest(ctx, to); err == nil {
		m.healFor(ctx, to, rec)
		if c.BackupID != "" && mf.ID != c.BackupID {
			m.failure(t, rec, errors.New("the folder of the copy now holds another backup; the copy does not write over it"))
			return
		}
	}
	res, err := repo.Copy(ctx, from, to, opts, repo.CopyOptions{Check: t.mark, DeletePercent: j.Limits.DeletePercent})
	rec.Replica = res
	if err != nil {
		if errors.Is(err, repo.ErrOtherBackup) || errors.Is(err, repo.ErrNotEmpty) {
			err = errors.New("the folder of the copy holds other files or another backup; the copy does not write over them")
		}
		m.failure(t, rec, err)
		return
	}
	rec.Status = string(mirror.StatusOK)
	if len(res.Damaged) > 0 || res.Held > 0 {
		rec.Status = string(mirror.StatusErrors)
	}
	if len(res.Damaged) > 0 {
		rec.Warnings = append(rec.Warnings, fmt.Sprintf("%d damaged files of the backup were not copied; repair the backup, which can take them from the copy where it still has them", len(res.Damaged)))
	}
	if res.Held > 0 {
		rec.Warnings = append(rec.Warnings, fmt.Sprintf("The backup no longer has %d snapshots the copy has; the copy keeps them until the backup is checked", res.Held))
	}
	if res.Fixed > 0 {
		rec.Warnings = append(rec.Warnings, fmt.Sprintf("%d damaged files of the copy were copied again", res.Fixed))
	}
}

// --- scheduling ------------------------------------------------------------------

// copyDueLocked returns the first copy of an idle job whose turn came, and
// notes copies that wait for their drive.
func (m *Manager) copyDueLocked(j Job, st JobState, now time.Time) *Copy {
	for i := range j.Copies {
		c := j.Copies[i]
		key := copyKey(j.ID, c.ID)
		cs := st.Copies[c.ID]
		due := false
		switch c.Schedule.Type {
		case ScheduleAfter:
			due = cs.Due
		case ScheduleConnected, ScheduleManual:
		default:
			next := c.Schedule.Next(cs.LastScheduled)
			due = !next.IsZero() && !now.Before(next)
		}
		if c.Paused || !due || !c.Schedule.InWindow(now) {
			if !due {
				delete(m.waiting, key)
			}
			continue
		}
		if !IsRemoteTarget(c.Target) {
			if _, err := m.host.Resolve(j.Owner, c.Target); errors.Is(err, ErrUnavailable) {
				m.waiting[key] = "target"
				continue
			}
		}
		delete(m.waiting, key)
		return &c
	}
	return nil
}

// startCopyLocked queues a copy and notes it in its state.
func (m *Manager) startCopyLocked(j Job, c Copy, trigger string, now time.Time) {
	st := m.st.state(j.ID)
	cs := st.Copies[c.ID]
	cs.LastScheduled, cs.Due = now, false
	st.setCopy(c.ID, cs)
	if err := m.st.putState(j.ID, st); err != nil {
		m.log.Warn("could not save a copy's schedule state", "job", j.ID, "copy", c.ID, "error", err)
		return
	}
	if err := m.queueLocked(&task{job: j, kind: TaskCopy, trigger: trigger, copy: &c}); err != nil {
		m.log.Warn("could not queue a copy", "job", j.ID, "copy", c.ID, "error", err)
	}
}

// copiesAfterBackup marks the "after" copies of a job due once a backup
// finished well enough to copy.
func copiesAfterBackup(j Job, st *JobState) {
	for _, c := range j.Copies {
		if c.Schedule.Type == ScheduleAfter && !c.Paused {
			cs := st.Copies[c.ID]
			cs.Due = true
			st.setCopy(c.ID, cs)
		}
	}
}

// noteCopyRun records a finished copy task in the job's state.
func noteCopyRun(st *JobState, rec RunRecord) {
	cs := st.Copies[rec.CopyID]
	cs.LastRun, cs.LastStatus, cs.LastFinished = rec.Key, rec.Status, rec.Finished
	if rec.Status == "ok" || rec.Status == "errors" {
		cs.LastSuccess = rec.Finished
	}
	st.setCopy(rec.CopyID, cs)
}

// checkConnectedCopies queues copies on drives that were just plugged in.
func (m *Manager) checkConnectedCopies() {
	type item struct {
		j Job
		c Copy
	}
	m.mu.Lock()
	var items []item
	live := map[string]bool{}
	for _, j := range m.jobs {
		for _, c := range j.Copies {
			if c.Schedule.Type == ScheduleConnected {
				items = append(items, item{j, c})
				live[copyKey(j.ID, c.ID)] = true
			}
		}
	}
	for key := range m.present {
		if strings.Contains(key, "/") && !live[key] {
			delete(m.present, key)
		}
	}
	m.mu.Unlock()
	sort.Slice(items, func(a, b int) bool {
		return copyKey(items[a].j.ID, items[a].c.ID) < copyKey(items[b].j.ID, items[b].c.ID)
	})
	for _, it := range items {
		here := m.copyPresent(it.j, it.c)
		m.mu.Lock()
		key := copyKey(it.j.ID, it.c.ID)
		was := m.present[key]
		m.present[key] = here
		j, ok := m.jobs[it.j.ID]
		_, busy := m.tasks[it.j.ID]
		if !here || !ok || j.Paused || it.c.Paused || m.closed {
			m.mu.Unlock()
			continue
		}
		now := m.now()
		cs := m.st.state(j.ID).Copies[it.c.ID]
		every := time.Duration(it.c.Schedule.Every) * time.Minute
		due := !was || (every > 0 && !now.Before(cs.LastScheduled.Add(every)))
		switch {
		case !due:
		case busy || !it.c.Schedule.InWindow(now):
			m.present[key] = was // try again at the next check
		default:
			m.startCopyLocked(j, it.c, TriggerConnected, now)
		}
		m.mu.Unlock()
	}
}

// copyPresent reports whether a copy's drive is there and holds the copy.
func (m *Manager) copyPresent(j Job, c Copy) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s, err := m.openTarget(ctx, j.Owner, c.Target, false)
	if err != nil {
		return false
	}
	defer s.Close()
	mf, err := backup.ReadManifest(ctx, s)
	if err != nil {
		// A copy of a versioned backup is made by its first run.
		name, ferr := firstName(ctx, s)
		return ferr == nil && name == "" && j.Kind == KindVersioned
	}
	return c.BackupID == "" || mf.ID == c.BackupID
}

// notifyCopy sends the notification a copy run calls for.
func (m *Manager) notifyCopy(j Job, r RunRecord) {
	n := Notice{JobID: j.ID, Level: "info"}
	switch r.Status {
	case "ok":
		if j.Notify != NotifyAlways {
			return
		}
		n.Title = "Copy brought up to date"
		n.Message = fmt.Sprintf("%s: the copy in %s is up to date.", j.Name, r.Target)
	case "errors":
		if j.Notify != NotifyAlways && j.Notify != NotifyWarnings {
			return
		}
		n.Level = "warning"
		n.Title = "Copy finished with problems"
		n.Message = fmt.Sprintf("%s: the copy in %s finished, but not everything could be copied.", j.Name, r.Target)
	case "canceled":
		return
	default:
		if j.Notify == NotifyNever {
			return
		}
		n.Level = "error"
		n.Title = "Copy of a backup failed"
		if r.Status == "stopped" {
			n.Title = "Copy stopped by a safety check"
		}
		n.Message = fmt.Sprintf("%s: the copy in %s: %s", j.Name, r.Target, r.Error)
	}
	m.host.Notify(j.Owner, n)
}

// --- views and repairs ---------------------------------------------------------

func (m *Manager) copyViewsLocked(j Job, st JobState, now time.Time) []CopyView {
	out := make([]CopyView, 0, len(j.Copies))
	for _, c := range j.Copies {
		cs := st.Copies[c.ID]
		v := CopyView{Copy: c, State: cs, Waiting: m.waiting[copyKey(j.ID, c.ID)] != ""}
		if !c.Paused && !j.Paused && c.Schedule.Type != ScheduleAfter {
			v.Next = c.Schedule.Next(cs.LastScheduled)
		}
		v.Health = copyHealth(j, c, cs, now, v.Waiting)
		out = append(out, v)
	}
	return out
}

func copyHealth(j Job, c Copy, cs CopyState, now time.Time, waiting bool) Health {
	if c.Paused || j.Paused {
		return Health{Level: "paused", Code: "paused", Reason: "Paused"}
	}
	var age time.Duration
	if !cs.LastSuccess.IsZero() {
		age = now.Sub(cs.LastSuccess)
	}
	switch cs.LastStatus {
	case "":
		if waiting {
			return Health{Level: "warning", Code: "waitTarget", Reason: "Waiting for the drive of the copy to be connected"}
		}
		return Health{Level: "never", Code: "never", Reason: "Has not run yet"}
	case "failed":
		return Health{Level: "error", Code: "copyFailed", Reason: "The last copy failed", Age: age}
	case "stopped":
		return Health{Level: "error", Code: "stopped", Reason: "A safety check stopped the last copy", Age: age}
	case "errors":
		return Health{Level: "warning", Code: "copyErrors", Reason: "Some files could not be copied", Age: age}
	}
	period := c.Schedule.Period(now)
	if c.Schedule.Type == ScheduleAfter {
		period = j.Schedule.Period(now)
	}
	if period > 0 && age > 4*period+time.Hour {
		return Health{Level: "warning", Code: "copyLate", Reason: "The copy has not been brought up to date for a long time", Age: age}
	}
	if waiting {
		return Health{Level: "warning", Code: "waitTarget", Reason: "Waiting for the drive of the copy to be connected", Age: age}
	}
	return Health{Level: "ok", Code: "ok", Reason: "Up to date", Age: age}
}

// copiesHealth is the worst health of a job's copies, as the job shows it.
func copiesHealth(cv []CopyView) *Health {
	var worst *Health
	for i := range cv {
		h := cv[i].Health
		if h.Level != "warning" && h.Level != "error" {
			continue
		}
		if worst == nil || healthRank[h.Level] > healthRank[worst.Level] {
			// The job shows it under its own code: copyWaitTarget,
			// copyStopped, copyFailed, copyErrors or copyLate.
			if !strings.HasPrefix(h.Code, "copy") {
				h.Code = "copy" + strings.ToUpper(h.Code[:1]) + h.Code[1:]
			}
			h.Reason = "A copy of the backup needs a look: " + strings.ToLower(h.Reason[:1]) + h.Reason[1:]
			worst = &h
		}
	}
	return worst
}

// copyTrees opens the copies of a mirror job that can be read, for a repair
// to take lost files from. The caller closes them.
func (m *Manager) copyTrees(ctx context.Context, j Job) ([]backend.Tree, []string) {
	var trees []backend.Tree
	var names []string
	for _, c := range j.Copies {
		t, err := m.openTargetTree(ctx, j.Owner, c.Target, false)
		if err != nil {
			continue
		}
		if mf, err := backup.ReadManifest(ctx, t); err != nil || (c.BackupID != "" && mf.ID != c.BackupID) {
			t.Close()
			continue
		}
		trees = append(trees, t)
		names = append(names, c.Target)
	}
	return trees, names
}

// copyRepo opens the first copy of a versioned job that holds the same
// repository, unlocked when the job's passphrase is saved. The caller
// closes the store.
func (m *Manager) copyRepo(ctx context.Context, j Job, id string) (*repo.Repository, backend.Store, string) {
	for _, c := range j.Copies {
		s, err := m.openTarget(ctx, j.Owner, c.Target, false)
		if err != nil {
			continue
		}
		r, err := repo.Open(ctx, s)
		if err != nil || r.ID() != id {
			s.Close()
			continue
		}
		_ = m.unlockSaved(ctx, r, j) // packs need no key
		return r, s, c.Target
	}
	return nil, nil, ""
}
