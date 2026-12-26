package appstore

import (
	"context"
	"errors"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

/*
	jobs.go

	Installing and uninstalling run in the background, with a log that a page
	can come back to after it was closed. Jobs are kept in memory only: what is
	installed is written down in the stack folders.
*/

const (
	maxJobLines  = 1000
	maxLineBytes = 2000
	maxJobs      = 30 //Kept, running or not
)

// States of a job
const (
	jobRunning  = "running"
	jobDone     = "done"
	jobFailed   = "failed"
	jobCanceled = "canceled"
)

// JobInfo is a job as the page shows it
type JobInfo struct {
	ID         string
	Kind       string //install or uninstall
	Name       string //Stack name
	Title      string
	Source     string
	App        string
	State      string
	Stage      string //folders, pull, start, check, publish; stop, delete
	Layers     int    //Parts of the images, as far as known
	LayersDone int
	Error      string
	Warning    string //Code: restarting, exited, publish, data
	Detail     string //Of the warning
	StartedAt  int64
	EndedAt    int64
}

// JobLog is a job with a part of its log
type JobLog struct {
	JobInfo
	Lines []string
	Next  int //Where to go on reading
}

type job struct {
	mu      sync.Mutex
	info    JobInfo
	lines   []string
	dropped int             //Lines removed from the start
	layers  map[string]bool //True when done
	cancel  context.CancelFunc
}

// layerLine matches the progress of one part of an image, which compose
// prints over and over
var layerLine = regexp.MustCompile(`^([0-9a-f]{12}) (.+)$`)

// output takes a line that Docker printed
func (j *job) output(line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if match := layerLine.FindStringSubmatch(line); match != nil {
		done := strings.HasPrefix(match[2], "Pull complete") || strings.HasPrefix(match[2], "Already exists")
		j.layers[match[1]] = j.layers[match[1]] || done
		j.info.Layers, j.info.LayersDone = len(j.layers), 0
		for _, done := range j.layers {
			if done {
				j.info.LayersDone++
			}
		}
		return
	}
	j.lines = append(j.lines, strings.ToValidUTF8(clip(line, maxLineBytes), ""))
	if extra := len(j.lines) - maxJobLines; extra > 0 {
		j.lines = append([]string{}, j.lines[extra:]...)
		j.dropped += extra
	}
}

func (j *job) stage(name string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.info.Stage = name
}

func (j *job) warn(code string, detail string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.info.Warning, j.info.Detail = code, detail
}

// finish ends the job
func (j *job) finish(err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.info.EndedAt = time.Now().Unix()
	switch {
	case err == nil:
		j.info.State = jobDone
	case errors.Is(err, context.Canceled):
		j.info.State = jobCanceled
	default:
		j.info.State = jobFailed
		j.info.Error = clip(err.Error(), 2000)
	}
}

func (j *job) snapshot() JobInfo {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.info
}

// read returns the job with its log from line number from on
func (j *job) read(from int) JobLog {
	j.mu.Lock()
	defer j.mu.Unlock()
	start := from - j.dropped
	if start < 0 {
		start = 0
	}
	if start > len(j.lines) {
		start = len(j.lines)
	}
	return JobLog{JobInfo: j.info, Lines: append([]string{}, j.lines[start:]...), Next: j.dropped + len(j.lines)}
}

// startJob registers a job and runs it. Only one may work on a stack at a time
func (m *Manager) startJob(info JobInfo, run func(ctx context.Context, j *job) error) (string, error) {
	m.jobMu.Lock()
	defer m.jobMu.Unlock()
	if m.busy(info.Name) {
		return "", errors.New("This app is already being installed or uninstalled")
	}
	m.jobCount++
	info.ID = strconv.FormatInt(time.Now().Unix(), 36) + "-" + strconv.Itoa(m.jobCount)
	info.State, info.StartedAt = jobRunning, time.Now().Unix()
	ctx, cancel := context.WithCancel(context.Background())
	j := &job{info: info, layers: map[string]bool{}, cancel: cancel}
	m.jobs = append(m.jobs, j)
	//Drop the oldest ones that ended
	for i := 0; i < len(m.jobs) && len(m.jobs) > maxJobs; {
		if m.jobs[i].snapshot().State == jobRunning {
			i++
			continue
		}
		m.jobs = append(m.jobs[:i:i], m.jobs[i+1:]...)
	}
	go func() {
		defer cancel()
		err := run(ctx, j)
		if err != nil && ctx.Err() != nil {
			err = context.Canceled
		}
		j.finish(err)
		if err != nil && !errors.Is(err, context.Canceled) {
			m.opts.Log("Unable to "+info.Kind+" the store app "+info.Name, err)
		}
	}()
	return info.ID, nil
}

// busy reports whether a job works on a stack. The caller holds jobMu
func (m *Manager) busy(name string) bool {
	for _, j := range m.jobs {
		if info := j.snapshot(); info.Name == name && info.State == jobRunning {
			return true
		}
	}
	return false
}

func (m *Manager) working(name string) bool {
	m.jobMu.Lock()
	defer m.jobMu.Unlock()
	return m.busy(name)
}

func (m *Manager) findJob(id string) *job {
	m.jobMu.Lock()
	defer m.jobMu.Unlock()
	for _, j := range m.jobs {
		if j.snapshot().ID == id {
			return j
		}
	}
	return nil
}

// Jobs lists the jobs, the newest first
func (m *Manager) Jobs() []JobInfo {
	m.jobMu.Lock()
	defer m.jobMu.Unlock()
	results := []JobInfo{}
	for _, j := range m.jobs {
		results = append(results, j.snapshot())
	}
	sort.SliceStable(results, func(a, b int) bool { return results[a].StartedAt > results[b].StartedAt })
	return results
}

// Job returns a job and its log from a line on
func (m *Manager) Job(id string, from int) (JobLog, error) {
	j := m.findJob(id)
	if j == nil {
		return JobLog{}, errors.New("This task is not known any more")
	}
	return j.read(from), nil
}

// CancelJob stops an install. What it did so far is undone
func (m *Manager) CancelJob(id string) error {
	j := m.findJob(id)
	if j == nil {
		return errors.New("This task is not known any more")
	}
	if info := j.snapshot(); info.Kind != "install" || info.State != jobRunning {
		return errors.New("This task cannot be canceled")
	}
	j.cancel()
	return nil
}

// DismissJob drops a job that ended from the list
func (m *Manager) DismissJob(id string) error {
	m.jobMu.Lock()
	defer m.jobMu.Unlock()
	for i, j := range m.jobs {
		if info := j.snapshot(); info.ID == id {
			if info.State == jobRunning {
				return errors.New("This task is still running")
			}
			m.jobs = append(m.jobs[:i:i], m.jobs[i+1:]...)
			return nil
		}
	}
	return nil
}
