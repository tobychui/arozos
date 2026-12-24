package manager

import (
	"encoding/json"
	"math"
	"sort"
	"strings"
	"time"

	"imuslab.com/arozos/mod/database"
)

// SpaceChecker is a Host that knows the free space under a folder.
type SpaceChecker interface {
	Space(owner, vpath string) (free, total int64, err error)
}

// SpaceForecast is the free space of a job's backup drive and where it is
// heading.
type SpaceForecast struct {
	Free    int64     `json:"free"`
	Total   int64     `json:"total"`
	Checked time.Time `json:"checked"`
	// PerDay is how much the free space changed a day lately; negative
	// while the drive fills up.
	PerDay int64 `json:"perDay"`
	// FullIn is the days until the drive is full at that pace; 0 when it
	// is not filling up, or too little is known yet.
	FullIn float64 `json:"fullIn,omitempty"`
	// Days is how many days of samples the forecast rests on.
	Days float64 `json:"days"`
}

// spaceSample is one reading of a drive's free space.
type spaceSample struct {
	T     time.Time `json:"t"`
	Free  int64     `json:"free"`
	Total int64     `json:"total"`
}

const (
	tableSpace = "space"
	// spaceKeep is how long samples stay; a forecast uses spaceWindow of
	// them, and needs spaceMinSpan.
	spaceKeep    = 60 * 24 * time.Hour
	spaceWindow  = 30 * 24 * time.Hour
	spaceMinSpan = 3 * 24 * time.Hour
	// spaceSoon is how many days ahead a full drive is worth a warning,
	// and spaceLow the share of a drive that counts as almost full.
	spaceSoon = 14
	spaceLow  = 0.03
)

func spaceKey(jobID string, t time.Time) string {
	return jobID + "/" + t.UTC().Format("20060102T150405Z")
}

// CheckSpace reads the free space of every job's backup drive, keeps the
// reading and updates the forecast. The manager calls it every few hours;
// tests call it directly.
func (m *Manager) CheckSpace() {
	sc, ok := m.host.(SpaceChecker)
	if !ok {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	var jobs []Job
	for _, j := range m.jobs {
		if !IsRemoteTarget(j.Target) {
			jobs = append(jobs, j)
		}
	}
	m.mu.Unlock()
	for _, j := range jobs {
		free, total, err := sc.Space(j.Owner, j.Target)
		now := m.now()
		m.mu.Lock()
		if _, there := m.jobs[j.ID]; !there || m.closed {
			m.mu.Unlock()
			continue
		}
		if err != nil || total <= 0 {
			delete(m.space, j.ID)
			m.mu.Unlock()
			continue
		}
		f, err := m.st.addSpace(j.ID, spaceSample{T: now, Free: free, Total: total}, now)
		if err != nil {
			m.log.Warn("could not keep a free space reading", "job", j.ID, "error", err)
		}
		m.space[j.ID] = f
		m.mu.Unlock()
	}
}

// addSpace keeps a reading, drops old ones and returns the forecast.
func (s *store) addSpace(jobID string, x spaceSample, now time.Time) (SpaceForecast, error) {
	err := s.db.Write(tableSpace, spaceKey(jobID, x.T), x)
	rows, lerr := s.db.ListTableWithPrefix(tableSpace, jobID+"/")
	if lerr != nil {
		return forecast([]spaceSample{x}, now), err
	}
	var keep []spaceSample
	var drop []database.BatchOp
	for _, kv := range rows {
		var y spaceSample
		if json.Unmarshal(kv[1], &y) != nil || now.Sub(y.T) > spaceKeep {
			drop = append(drop, database.BatchOp{Table: tableSpace, Key: string(kv[0]), Delete: true})
			continue
		}
		keep = append(keep, y)
	}
	if len(drop) > 0 {
		if derr := s.db.WriteBatch(drop); err == nil {
			err = derr
		}
	}
	return forecast(keep, now), err
}

// deleteSpace forgets a job's readings.
func (s *store) deleteSpace(jobID string) error {
	rows, err := s.db.ListTableWithPrefix(tableSpace, jobID+"/")
	if err != nil {
		return err
	}
	var ops []database.BatchOp
	for _, kv := range rows {
		if strings.HasPrefix(string(kv[0]), jobID+"/") {
			ops = append(ops, database.BatchOp{Table: tableSpace, Key: string(kv[0]), Delete: true})
		}
	}
	return s.db.WriteBatch(ops)
}

// forecast fits a straight line through the free space of the last
// spaceWindow and says when it reaches zero. A percent of the drive counts
// as full already, since nothing works well on a drive that full.
func forecast(samples []spaceSample, now time.Time) SpaceForecast {
	sort.Slice(samples, func(a, b int) bool { return samples[a].T.Before(samples[b].T) })
	var use []spaceSample
	for _, x := range samples {
		if now.Sub(x.T).Abs() <= spaceWindow && !x.T.After(now) {
			use = append(use, x)
		}
	}
	if len(use) == 0 {
		return SpaceForecast{}
	}
	last := use[len(use)-1]
	f := SpaceForecast{Free: last.Free, Total: last.Total, Checked: last.T}
	span := last.T.Sub(use[0].T)
	f.Days = span.Hours() / 24
	if len(use) < 3 || span < spaceMinSpan {
		return f
	}
	// Least squares, with days since the first sample against bytes free.
	var sx, sy, sxx, sxy float64
	n := float64(len(use))
	for _, x := range use {
		d := x.T.Sub(use[0].T).Hours() / 24
		y := float64(x.Free)
		sx += d
		sy += y
		sxx += d * d
		sxy += d * y
	}
	den := n*sxx - sx*sx
	if den == 0 {
		return f
	}
	slope := (n*sxy - sx*sy) / den
	f.PerDay = int64(math.Round(slope))
	if slope >= 0 {
		return f
	}
	usable := float64(last.Free) - float64(last.Total)/100
	f.FullIn = math.Max(usable/-slope, 0.1)
	return f
}

// spaceHealth says whether a forecast is worth a warning.
func spaceHealth(f SpaceForecast) *Health {
	switch {
	case f.Total <= 0:
		return nil
	case float64(f.Free) < spaceLow*float64(f.Total):
		return &Health{Level: "warning", Code: "diskFull", Reason: "The backup drive is almost full"}
	case f.FullIn > 0 && f.FullIn <= spaceSoon:
		return &Health{Level: "warning", Code: "fillsSoon", Reason: "The backup drive will be full within two weeks"}
	}
	return nil
}
