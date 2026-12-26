package manager

import (
	"errors"
	"fmt"
	"time"
)

// Task kinds of the health checks.
const (
	// TaskScrub reads a slice of the backup and repairs what it can; a
	// round of them reads all of it.
	TaskScrub = "scrub"
	// TaskDrill restores a sample of files and compares them with the
	// originals.
	TaskDrill = "drill"
)

// TriggerDisk: the disk holding the folder that is backed up reported a
// problem, so a backup was started at once.
const TriggerDisk = "disk"

// Limits of the health checks, in days.
const (
	MinCheckDays = 7
	MaxCheckDays = 365
)

// Checks are the health checks a job runs by itself, when no backup is due
// and inside the job's run window.
type Checks struct {
	// ScrubDays reads the whole backup over this many days, a slice a day,
	// and repairs what the recovery records allow; 0 never does.
	ScrubDays int `json:"scrubDays"`
	// DrillDays restores a few files this often and compares them with
	// the originals; 0 never does.
	DrillDays int `json:"drillDays"`
}

// DefaultChecks are the checks of a new job on a drive. A backup server
// may charge for every read, so jobs there start with none.
func DefaultChecks() Checks { return Checks{ScrubDays: 30, DrillDays: 30} }

// Validate checks the numbers of days.
func (c Checks) Validate() error {
	for _, d := range []int{c.ScrubDays, c.DrillDays} {
		if d != 0 && (d < MinCheckDays || d > MaxCheckDays) {
			return fmt.Errorf("health checks run every %d to %d days, or never", MinCheckDays, MaxCheckDays)
		}
	}
	return nil
}

// Damage is damage found in a backup that is not repaired yet.
type Damage struct {
	Task  string    `json:"task"` // what found it: TaskVerify, TaskScrub, TaskRepair or TaskDrill
	Run   string    `json:"run"`  // key of that run
	Found time.Time `json:"found"`
}

// scrubShare is the part of a backup one scheduled health check reads.
func scrubShare(j Job) float64 {
	days := j.Checks.ScrubDays
	if days < 1 {
		days = 30
	}
	return 1 / float64(days)
}

func later(a, b, now time.Time) time.Time {
	if a.After(b) || b.After(now) {
		return a
	}
	return b
}

// dueCheckLocked returns the health check a job should run now, or "".
// Checks start once a backup has finished. A scrub runs once a day; the
// first restore test a day after the job was made, then every DrillDays.
// A job that backs up when its drive is connected checks only while it is.
func (m *Manager) dueCheckLocked(j Job, st JobState, now time.Time) string {
	if st.LastSuccess.IsZero() {
		return ""
	}
	if j.Schedule.Type == ScheduleConnected && !m.present[j.ID] {
		return ""
	}
	if j.Checks.ScrubDays > 0 && now.Sub(later(st.LastScrub, j.Created, now)) >= 24*time.Hour {
		return TaskScrub
	}
	if j.Checks.DrillDays > 0 {
		every := time.Duration(j.Checks.DrillDays) * 24 * time.Hour
		if st.LastDrill.IsZero() {
			every = 24 * time.Hour
		}
		if now.Sub(later(st.LastDrill, j.Created, now)) >= every {
			return TaskDrill
		}
	}
	return ""
}

// DrillNow queues a restore test of a job's backup.
func (m *Manager) DrillNow(id string) error {
	return m.enqueue(id, TaskDrill, TriggerManual, false)
}

// ErrUnavailable is wrapped by Host.Resolve errors for a drive that is not
// there now, such as an unplugged disk, so scheduled runs wait for it
// instead of failing.
var ErrUnavailable = errors.New("the drive is not connected")

// unavailable says which folder of a job is on a drive that is not there
// now: "source", "target" or "".
func (m *Manager) unavailable(j Job) string {
	if j.Source != SystemSource {
		if _, err := m.host.Resolve(j.Owner, j.Source); errors.Is(err, ErrUnavailable) {
			return "source"
		}
	}
	if !IsRemoteTarget(j.Target) {
		if _, err := m.host.Resolve(j.Owner, j.Target); errors.Is(err, ErrUnavailable) {
			return "target"
		}
	}
	return ""
}

// noteDamage updates what a finished run says about damage in the backup.
func noteDamage(st *JobState, rec RunRecord, full bool) {
	found := &Damage{Task: rec.Task, Run: rec.Key, Found: rec.Finished}
	switch rec.Task {
	case TaskVerify:
		switch {
		case rec.Status == StatusDamaged:
			st.Damage = found
		case rec.Status == StatusVerified && full:
			st.Damage = nil
		}
	case TaskRepair:
		if rec.Fix == nil {
			return
		}
		if !rec.Fix.Clean() {
			st.Damage = found
		} else {
			st.Damage = nil
		}
	case TaskScrub:
		// A slice that is in order says nothing about the rest.
		if rec.Fix != nil && !rec.Fix.Clean() {
			st.Damage = found
		}
	case TaskDrill:
		switch {
		case rec.Drill != nil && rec.Drill.Failed > 0:
			st.Damage = found
		case rec.Status == "ok" && st.Damage != nil && st.Damage.Task == TaskDrill:
			st.Damage = nil
		}
	}
}

// notifyCheck reports what a health check found. Checks that found nothing
// stay quiet unless the job wants to hear of every run.
func (m *Manager) notifyCheck(j Job, r RunRecord) {
	if j.Notify == NotifyNever || r.Status == "canceled" {
		return
	}
	n := Notice{JobID: j.ID, Level: "info"}
	switch {
	case r.Task == TaskDrill && r.Drill != nil && r.Drill.Failed > 0:
		n.Level = "error"
		n.Title = "A restore test failed"
		n.Message = fmt.Sprintf("%s: %d of %d files could not be restored as they were backed up. Open Backup Center and press Repair.", j.Name, r.Drill.Failed, r.Drill.Files)
	case r.Task == TaskScrub && r.Fix != nil && !r.Fix.Clean():
		n.Level = "error"
		n.Title = "A health check found damage"
		n.Message = j.Name + ": part of the backup is damaged and could not be repaired by itself. Open Backup Center and press Repair."
	case r.Task == TaskScrub && r.Fix != nil && r.Fix.Found():
		n.Level = "warning"
		n.Title = "A health check repaired damage"
		n.Message = j.Name + ": damaged parts of the backup were found and repaired. The disk may be failing; keep an eye on it."
	case r.Fix == nil && r.Drill == nil && r.Error != "":
		n.Level = "warning"
		n.Title = "A health check did not finish"
		n.Message = j.Name + ": " + r.Error
	case j.Notify == NotifyAlways && r.Task == TaskDrill && r.Drill != nil:
		n.Title = "Restore test passed"
		n.Message = fmt.Sprintf("%s: %d files were restored and matched.", j.Name, r.Drill.Files)
	default:
		return
	}
	m.host.Notify(j.Owner, n)
}
