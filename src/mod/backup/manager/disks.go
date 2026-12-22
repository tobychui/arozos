package manager

import (
	"errors"
	"fmt"
	"sort"
	"time"
)

// Disk states SMART reports.
const (
	DiskOK      = "ok"
	DiskWarning = "warning" // signs of wear that often come before a failure
	DiskFailing = "failing" // the disk says it is failing
)

// DiskHealth is how the disk under a folder is doing.
type DiskHealth struct {
	Disk    string    `json:"disk"` // model or device name
	Serial  string    `json:"serial,omitempty"`
	Status  string    `json:"status"`
	Detail  string    `json:"detail,omitempty"` // what is wrong, in English
	Checked time.Time `json:"checked"`
}

// ErrNoDiskHealth is what a DiskChecker returns for a folder whose disk it
// cannot ask, such as a network drive.
var ErrNoDiskHealth = errors.New("the health of this disk is not known")

// DiskChecker is a Host that can ask a disk how it is doing.
type DiskChecker interface {
	DiskHealth(owner, vpath string) (DiskHealth, error)
}

// DiskReport is the health of the disks of a job's folders, as far as it
// is known.
type DiskReport struct {
	Source *DiskHealth `json:"source,omitempty"`
	Target *DiskHealth `json:"target,omitempty"`
}

// alertKey names a disk warning, so each is acted on once.
func (d *DiskHealth) alertKey() string {
	if d == nil || d.Status == DiskOK {
		return ""
	}
	id := d.Serial
	if id == "" {
		id = d.Disk
	}
	return d.Status + "/" + id
}

// diskOf asks the host about the disk under a folder, or returns nil.
func (m *Manager) diskOf(dc DiskChecker, owner, vpath string) *DiskHealth {
	h, err := dc.DiskHealth(owner, vpath)
	if err != nil {
		return nil
	}
	if h.Checked.IsZero() {
		h.Checked = m.now()
	}
	return &h
}

// CheckDisks asks the disks of every job how they are doing. When the disk
// of a folder that is backed up warns, a backup of it starts at once; when
// a backup disk does, its owner hears of it. Each warning is acted on once.
// The manager calls it every few hours; tests call it directly.
func (m *Manager) CheckDisks() {
	m.checkParityDisks()
	dc, ok := m.host.(DiskChecker)
	if !ok {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	jobs := make([]Job, 0, len(m.jobs))
	for _, j := range m.jobs {
		jobs = append(jobs, j)
	}
	m.mu.Unlock()
	sort.Slice(jobs, func(a, b int) bool { return jobs[a].ID < jobs[b].ID })

	type notice struct {
		owner string
		n     Notice
	}
	var out []notice
	for _, j := range jobs {
		var rep DiskReport
		if !j.IsSystemSource() {
			rep.Source = m.diskOf(dc, j.Owner, j.Source)
		}
		if !IsRemoteTarget(j.Target) {
			rep.Target = m.diskOf(dc, j.Owner, j.Target)
		}
		m.mu.Lock()
		if _, there := m.jobs[j.ID]; !there || m.closed {
			m.mu.Unlock()
			continue
		}
		m.disks[j.ID] = rep
		st := m.st.state(j.ID)
		changed := false
		if key := rep.Source.alertKey(); key != st.SourceAlert && (key != "" || rep.Source != nil) {
			st.SourceAlert, changed = key, true
			if key != "" {
				msg := fmt.Sprintf("%s: the disk holding %s reports a problem (%s).", j.Name, j.Source, rep.Source.Detail)
				if j.Paused {
					msg += " The backup is paused; resume it or run it now."
				} else if err := m.enqueueLocked(j.ID, TaskBackup, TriggerDisk, false, nil); err == nil {
					msg += " A backup was started now."
				}
				out = append(out, notice{j.Owner, Notice{JobID: j.ID, Level: "warning", Title: "A disk with your files reports a problem", Message: msg}})
			}
		}
		if key := rep.Target.alertKey(); key != st.TargetAlert && (key != "" || rep.Target != nil) {
			st.TargetAlert, changed = key, true
			if key != "" {
				level := "warning"
				if rep.Target.Status == DiskFailing {
					level = "error"
				}
				out = append(out, notice{j.Owner, Notice{JobID: j.ID, Level: level, Title: "A backup disk reports a problem",
					Message: fmt.Sprintf("%s: the backup disk reports a problem (%s). Replace it soon, or back up to another disk as well.", j.Name, rep.Target.Detail)}})
			}
		}
		if changed {
			if err := m.st.putState(j.ID, st); err != nil {
				m.log.Warn("could not save a job's disk warnings", "job", j.ID, "error", err)
			}
		}
		m.mu.Unlock()
	}
	for _, o := range out {
		m.log.Warn("disk warning", "job", o.n.JobID, "message", o.n.Message)
		m.mu.Lock()
		quiet := m.jobs[o.n.JobID].Notify == NotifyNever
		m.mu.Unlock()
		if !quiet {
			m.host.Notify(o.owner, o.n)
		}
	}
}
