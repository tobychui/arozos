package manager

import (
	"errors"
	"io"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/source"
)

// A live mirror or sync job follows its folder as it changes: the system
// tells the manager which files changed, and once they settle a run looks
// at those paths only (mirror.RunOptions.Only). Once a day, at the time of
// its schedule, the job compares the whole folder as a daily job does, and
// so catches what the notifications missed. Live jobs need a folder on a
// local disk of a system with change notifications (watch_notify.go).

// ScheduleLive follows changes as they happen; At is the time of the daily
// full run.
const ScheduleLive = "live"

// TriggerLive starts a run for changes in the folder.
const TriggerLive = "live"

const (
	// liveQuiet is how long changes must settle before a run.
	liveQuiet = time.Minute
	// liveMaxWait is the longest changes wait while more keep coming.
	liveMaxWait = 10 * time.Minute
	// liveMaxPaths changed paths at most are remembered; more make the
	// next live run compare everything.
	liveMaxPaths = 2000
)

// ErrLiveUnsupported is returned on systems the manager cannot watch
// folders on.
var ErrLiveUnsupported = errors.New("this server cannot follow folders as they change; pick a schedule instead")

// WatchFunc starts following the changes below a local folder: changed is
// called with the absolute path of what changed, lost when changes were
// dropped. Close stops it.
type WatchFunc func(dir string, changed func(path string), lost func()) (io.Closer, error)

// LiveView is the state of a live job's watch, as part of a JobView.
type LiveView struct {
	Watching bool      `json:"watching"`
	Pending  int       `json:"pending"`         // changed paths not backed up yet
	Since    time.Time `json:"since,omitempty"` // of the first of them
	Error    string    `json:"error,omitempty"` // why the folder is not watched
}

// liveWatch follows one job's folder.
type liveWatch struct {
	m      *Manager
	jobID  string
	root   string // the local folder watched
	real   string // where it really is, when it is reached through a link
	source string // the job's source when the watch started
	closer io.Closer

	mu       sync.Mutex
	paths    map[string]bool // relative to the source
	full     bool            // the next live run compares everything
	first    time.Time
	last     time.Time
	timer    *time.Timer
	stopped  bool
	watching bool
}

// relTo is the path of p from a folder, when it is in it.
func relTo(dir, p string) (string, bool) {
	rel, err := filepath.Rel(dir, p)
	return rel, err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (lw *liveWatch) changed(p string) {
	rel, ok := relTo(lw.root, p)
	if !ok {
		if rel, ok = relTo(lw.real, p); !ok {
			return
		}
	}
	rel = source.FromOS(filepath.ToSlash(rel))
	lw.mu.Lock()
	defer lw.mu.Unlock()
	if lw.stopped {
		return
	}
	switch {
	case rel == "." || rel == "":
		lw.full = true
	case len(lw.paths) >= liveMaxPaths:
		lw.full = true
	default:
		if lw.paths == nil {
			lw.paths = map[string]bool{}
		}
		lw.paths[rel] = true
	}
	lw.noteLocked()
}

func (lw *liveWatch) lost() {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	if !lw.stopped {
		lw.full = true
		lw.noteLocked()
	}
}

// noteLocked notes the time of a change and arms the timer that runs the
// job once changes settle.
func (lw *liveWatch) noteLocked() {
	now := lw.m.now()
	if lw.first.IsZero() {
		lw.first = now
	}
	lw.last = now
	wait := liveQuiet
	if left := lw.first.Add(liveMaxWait).Sub(now); left < wait {
		wait = left
	}
	if wait < time.Second {
		wait = time.Second
	}
	if lw.timer == nil {
		lw.timer = time.AfterFunc(wait, lw.m.checkLive)
	} else {
		lw.timer.Reset(wait)
	}
}

// due reports whether the changes have settled, or waited long enough.
func (lw *liveWatch) due(now time.Time) bool {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	return !lw.first.IsZero() && (now.Sub(lw.last) >= liveQuiet || now.Sub(lw.first) >= liveMaxWait)
}

// take returns the changed paths and forgets them; nil means everything.
func (lw *liveWatch) take() []string {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	var out []string
	if !lw.full {
		out = make([]string, 0, len(lw.paths))
		for p := range lw.paths {
			out = append(out, p)
		}
		sort.Strings(out)
	}
	lw.paths, lw.full, lw.first, lw.last = nil, false, time.Time{}, time.Time{}
	return out
}

// again makes the next live run compare everything, after one that did
// not finish.
func (lw *liveWatch) again() {
	lw.mu.Lock()
	lw.full = true
	lw.mu.Unlock()
}

func (lw *liveWatch) view() *LiveView {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	v := &LiveView{Watching: lw.watching, Pending: len(lw.paths), Since: lw.first}
	if lw.full && !lw.first.IsZero() {
		v.Pending = -1 // unknown: everything is compared
	}
	return v
}

func (lw *liveWatch) close() {
	lw.mu.Lock()
	lw.stopped = true
	if lw.timer != nil {
		lw.timer.Stop()
	}
	c := lw.closer
	lw.mu.Unlock()
	if c != nil {
		c.Close()
	}
}

// liveJob reports whether a job follows changes and could watch now.
func liveJob(j Job) bool {
	return j.Schedule.Type == ScheduleLive && !j.Paused && j.Kind != KindVersioned && j.Source != SystemSource
}

// checkLiveSource tells whether a job's folder can be followed.
func (m *Manager) checkLiveSource(j Job) error {
	if m.opts.Watch == nil {
		return ErrLiveUnsupported
	}
	loc, err := m.host.Resolve(j.Owner, j.Source)
	if err != nil {
		return err
	}
	if loc.Folder.Local == "" {
		return errors.New("only a folder on a disk of this server can be followed as it changes; pick a schedule for a network drive")
	}
	return nil
}

// syncLive starts the watches of live jobs and stops the others. It runs
// at every schedule check, so a watch that could not start is tried again.
func (m *Manager) syncLive() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	var stop []*liveWatch
	for id, lw := range m.live {
		if j, ok := m.jobs[id]; !ok || !liveJob(j) || j.Source != lw.source {
			stop = append(stop, lw)
			delete(m.live, id)
		}
	}
	for id := range m.liveErr {
		if j, ok := m.jobs[id]; !ok || !liveJob(j) {
			delete(m.liveErr, id)
		}
	}
	var start []Job
	for id, j := range m.jobs {
		if _, ok := m.live[id]; !ok && liveJob(j) {
			start = append(start, j)
		}
	}
	m.mu.Unlock()
	for _, lw := range stop {
		lw.close()
	}
	sort.Slice(start, func(a, b int) bool { return start[a].ID < start[b].ID })
	for _, j := range start {
		lw, err := m.startWatch(j)
		m.mu.Lock()
		cur, ok := m.jobs[j.ID]
		switch {
		case err != nil:
			if !errors.Is(err, ErrUnavailable) {
				m.liveErr[j.ID] = err.Error()
			}
		case m.closed || !ok || !liveJob(cur) || cur.Source != j.Source || m.live[j.ID] != nil:
			m.mu.Unlock()
			lw.close()
			continue
		default:
			delete(m.liveErr, j.ID)
			m.live[j.ID] = lw
		}
		m.mu.Unlock()
	}
}

func (m *Manager) startWatch(j Job) (*liveWatch, error) {
	if m.opts.Watch == nil {
		return nil, ErrLiveUnsupported
	}
	loc, err := m.host.Resolve(j.Owner, j.Source)
	if err != nil {
		return nil, err
	}
	if loc.Folder.Local == "" {
		return nil, errors.New("only a folder on a disk of this server can be followed as it changes")
	}
	lw := &liveWatch{m: m, jobID: j.ID, root: loc.Folder.Local, real: realFolder(loc.Folder.Local), source: j.Source}
	// Systems report changes under the real path, and some cannot watch a
	// link at all.
	c, err := m.opts.Watch(lw.real, lw.changed, lw.lost)
	if err != nil && lw.real != lw.root {
		c, err = m.opts.Watch(lw.root, lw.changed, lw.lost)
	}
	if err != nil {
		return nil, err
	}
	lw.closer, lw.watching = c, true
	return lw, nil
}

// checkLive starts a run for each live job whose changes settled.
func (m *Manager) checkLive() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.checkLiveLocked()
}

func (m *Manager) checkLiveLocked() {
	if m.closed {
		return
	}
	now := m.now()
	ids := make([]string, 0, len(m.live))
	for id := range m.live {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		lw := m.live[id]
		j, ok := m.jobs[id]
		if !ok || j.Paused || !lw.due(now) {
			continue
		}
		if _, busy := m.tasks[id]; busy {
			continue // tried again when the task ends
		}
		if why := m.unavailable(j); why != "" {
			m.waiting[id] = why
			continue
		}
		only := lw.take()
		if err := m.queueLocked(&task{job: j, kind: TaskBackup, trigger: TriggerLive, only: only, live: true}); err != nil {
			lw.again()
			m.log.Warn("could not queue a live backup", "job", id, "error", err)
		}
	}
}

// liveRunEnded follows up on a finished run of a live job: a live run that
// did not finish makes the next one compare everything, and a full run
// that did leaves only the changes made while it ran.
func (m *Manager) liveRunEndedLocked(t *task, rec RunRecord) {
	lw, ok := m.live[t.job.ID]
	if !ok {
		return
	}
	finished := rec.Status == "ok" || rec.Status == "errors"
	if t.live && !finished && rec.Status != "" {
		lw.again()
	}
}

// afterLiveChange starts or stops the watch of a job that was added or
// changed, and returns its view with the watch's state.
func (m *Manager) afterLiveChange(v JobView) JobView {
	m.syncLive()
	if fresh, ok := m.Job(v.ID); ok {
		fresh.RecoveryKit = v.RecoveryKit
		return fresh
	}
	return v
}

// liveView is the watch state of a job, or nil for other jobs.
func (m *Manager) liveViewLocked(j Job) *LiveView {
	if j.Schedule.Type != ScheduleLive {
		return nil
	}
	if lw, ok := m.live[j.ID]; ok {
		return lw.view()
	}
	return &LiveView{Error: m.liveErr[j.ID]}
}

// addCounts adds the counts of a run to those of another.
func addCounts(a *mirror.Counts, b mirror.Counts) {
	a.Copied += b.Copied
	a.Replaced += b.Replaced
	a.Repaired += b.Repaired
	a.Removed += b.Removed
	a.Moved += b.Moved
	a.Adopted += b.Adopted
	a.KeptDeleted = b.KeptDeleted
	a.KeptVersions += b.KeptVersions
	a.Foreign = b.Foreign
	a.Skipped += b.Skipped
	a.Failed += b.Failed
	a.Links = b.Links
	a.DirsCreated += b.DirsCreated
	a.DirsRemoved += b.DirsRemoved
	a.Permissions += b.Permissions
	a.BytesCopied += b.BytesCopied
	a.Unchanged = b.Unchanged
}

// mergeLive folds a quiet live run into the record of the live run before
// it, the same day, so changes made through a day fill one line of the
// history instead of a hundred.
func (m *Manager) mergeLiveLocked(rec RunRecord, st JobState) RunRecord {
	if rec.Trigger != TriggerLive || !rec.Partial || rec.Status != "ok" || len(rec.Warnings) > 0 || rec.Guard.Tripped() || st.LastRun == "" {
		return rec
	}
	prev, ok := m.st.run(rec.JobID, st.LastRun)
	if !ok || prev.Trigger != TriggerLive || !prev.Partial || prev.Status != "ok" || len(prev.Warnings) > 0 || prev.Task != TaskBackup {
		return rec
	}
	y1, m1, d1 := prev.Started.Date()
	y2, m2, d2 := rec.Started.Date()
	if y1 != y2 || m1 != m2 || d1 != d2 {
		return rec
	}
	if prev.Merged == 0 {
		prev.Merged = 1
	}
	prev.Merged++
	addCounts(&prev.Counts, rec.Counts)
	prev.Finished = rec.Finished
	prev.Run = rec.Run
	return prev
}
