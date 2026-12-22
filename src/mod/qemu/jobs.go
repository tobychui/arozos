package qemu

/*
	jobs.go

	Long operations on a VM (disk import, snapshots, clone, export, import of
	a whole VM) run in the background as a job. The job shows in the VM's
	status with its progress; while it runs the VM cannot start or change,
	except for Power off, which always works. A job can belong to two VMs at
	once (a clone shows on the source and on the new VM), so it carries its
	own lock instead of using the VM's.
*/

import (
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// Job kinds.
const (
	JobImportDisk     = "import"          // a disk image is converted into the VM
	JobSnapshot       = "snapshot"        // a snapshot is being taken
	JobRestore        = "restore"         // a snapshot is being restored
	JobDeleteSnapshot = "delete-snapshot" // a snapshot is being deleted
	JobClone          = "clone"           // this VM is being copied (Name: the copy)
	JobBuild          = "build"           // this VM is being written (a copy of Name, or an import)
	JobExport         = "export"          // this VM is being exported (Result: the file)
)

// JobInfo is a job as the VM status shows it.
type JobInfo struct {
	Kind     string  `json:"kind"`
	File     string  `json:"file,omitempty"`
	Name     string  `json:"name,omitempty"`
	Result   string  `json:"result,omitempty"`
	Progress float64 `json:"progress"` // 0..100
	Error    string  `json:"error,omitempty"`
	Done     bool    `json:"done"`
	Started  int64   `json:"started"`
}

// Job is one long operation.
type Job struct {
	mu   sync.Mutex
	info JobInfo
}

func newJob(kind, file, name string) *Job {
	return &Job{info: JobInfo{Kind: kind, File: file, Name: name, Started: time.Now().Unix()}}
}

// Info returns a copy of the job's state.
func (j *Job) Info() JobInfo {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.info
}

func (j *Job) progress(p float64) {
	j.mu.Lock()
	if p > j.info.Progress && p <= 100 {
		j.info.Progress = p
	}
	j.mu.Unlock()
}

func (j *Job) setResult(r string) {
	j.mu.Lock()
	j.info.Result = r
	j.mu.Unlock()
}

// finish marks the job done, failed when err is set.
func (j *Job) finish(err error) {
	j.mu.Lock()
	j.info.Done = true
	if err != nil {
		j.info.Error = err.Error()
	} else {
		j.info.Progress = 100
	}
	j.mu.Unlock()
}

// fail records an error after the job's work, which itself succeeded.
func (j *Job) fail(msg string) {
	j.mu.Lock()
	j.info.Error = msg
	j.mu.Unlock()
}

func (j *Job) running() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return !j.info.Done
}

// busyText says why a VM with a running job of this kind cannot change.
func busyText(kind string) string {
	switch kind {
	case JobImportDisk:
		return "a disk import of this VM is still running"
	case JobSnapshot:
		return "a snapshot of this VM is being taken"
	case JobRestore:
		return "a snapshot of this VM is being restored"
	case JobDeleteSnapshot:
		return "a snapshot of this VM is being deleted"
	case JobClone:
		return "this VM is being copied"
	case JobBuild:
		return "this VM is still being created"
	case JobExport:
		return "this VM is being exported"
	}
	return "this VM is busy"
}

var errBroken = errors.New("this VM could not be created; delete it from the list")

// noJob refuses changes while a job runs.
func (m *Manager) noJob(e *vmEntry) error {
	e.mu.Lock()
	j, broken := e.job, e.broken
	e.mu.Unlock()
	if broken {
		return errBroken
	}
	if j != nil && j.running() {
		return errors.New(busyText(j.Info().Kind))
	}
	return nil
}

// startJob shows job on every entry and runs work in the background. after,
// when set, runs once the job is marked done. Callers hold the VM's opMu
// and have checked noJob.
func (m *Manager) startJob(job *Job, entries []*vmEntry, work func(progress func(float64)) error, after func(error)) {
	for _, e := range entries {
		e.mu.Lock()
		e.job = job
		e.mu.Unlock()
	}
	go func() {
		err := work(job.progress)
		job.finish(err)
		if after != nil {
			after(err)
		}
	}()
}

// runQMPJob runs a job-based QMP command (snapshot-save, snapshot-load,
// snapshot-delete) and waits until QEMU concludes it.
func runQMPJob(c *QMPClient, command string, args map[string]interface{}, timeout time.Duration) error {
	id := "aroz-" + randomHex(4)
	args["job-id"] = id
	if _, err := c.Execute(command, args, 30*time.Second); err != nil {
		return err
	}
	deadline := time.Now().Add(timeout)
	for {
		time.Sleep(200 * time.Millisecond)
		ret, err := c.Execute("query-jobs", nil, 10*time.Second)
		if err != nil {
			return err
		}
		var jobs []struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Error  string `json:"error"`
		}
		if err := json.Unmarshal(ret, &jobs); err != nil {
			return err
		}
		found := false
		for _, j := range jobs {
			if j.ID != id {
				continue
			}
			found = true
			if j.Status == "concluded" {
				c.Execute("job-dismiss", map[string]string{"id": id}, 10*time.Second)
				if j.Error != "" {
					return errors.New(j.Error)
				}
				return nil
			}
		}
		if !found {
			return errors.New("QEMU lost the " + command + " job")
		}
		if time.Now().After(deadline) {
			c.Execute("job-cancel", map[string]string{"id": id}, 10*time.Second)
			return errors.New(command + " did not finish in time")
		}
	}
}
