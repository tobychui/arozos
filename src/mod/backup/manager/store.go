package manager

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/database"
)

// Tables of backup.db.
const (
	tableJobs     = "jobs"
	tableState    = "state"
	tableRuns     = "runs"
	tableSettings = "settings"
)

// keptRuns is how many run records the history keeps per job.
const keptRuns = 100

// Task kinds.
const (
	TaskBackup = "backup"
	TaskVerify = "verify"
)

// RunRecord is one run in the history.
type RunRecord struct {
	Key      string    `json:"key"`   // unique, sorts by start time
	JobID    string    `json:"jobId"` // or the id of a parity set
	JobName  string    `json:"jobName"`
	Owner    string    `json:"owner"`
	Kind     string    `json:"kind,omitempty"` // KindParity for a parity set, whose Owner is empty
	Task     string    `json:"task"`           // TaskBackup, TaskVerify, TaskRepair, TaskRestore, TaskScrub or TaskDrill; of a set, ParityTasks
	Trigger  string    `json:"trigger"`        // TriggerManual, TriggerSchedule, TriggerConnected or TriggerDisk
	Run      string    `json:"run,omitempty"`
	Status   string    `json:"status"`
	Started  time.Time `json:"started"`
	Finished time.Time `json:"finished"`
	Source   string    `json:"source"`
	Target   string    `json:"target"`

	Counts   mirror.Counts      `json:"counts"`
	Guard    guard.Report       `json:"guard"`
	Decision string             `json:"decision,omitempty"`
	Errors   []mirror.FileError `json:"errors,omitempty"` // up to maxRecordedErrors
	Error    string             `json:"error,omitempty"`
	Verify   *VerifySummary     `json:"verify,omitempty"`
	Fix      *RepairSummary     `json:"fix,omitempty"`   // of a repair or a health check
	Drill    *DrillSummary      `json:"drill,omitempty"` // of a restore test
	Parity   *ParityRun         `json:"parity,omitempty"`
	Warnings []string           `json:"warnings,omitempty"`

	// Copies: CopyID names the copy, whose folder is then Target, and
	// Replica is what a copy of a versioned backup did.
	CopyID  string           `json:"copy,omitempty"`
	Replica *repo.CopyResult `json:"replica,omitempty"`

	// Partial is set on a live run that looked at the changed paths
	// only; Merged counts the live runs of one day folded into it.
	Partial bool `json:"partial,omitempty"`
	Merged  int  `json:"merged,omitempty"`

	// Versioned jobs.
	Snapshot  string              `json:"snapshot,omitempty"`  // made by a backup, read by a restore
	Stats     *repo.Stats         `json:"stats,omitempty"`     // of the snapshot made
	Forgotten int                 `json:"forgotten,omitempty"` // snapshots retention removed
	Prune     *repo.PruneResult   `json:"prune,omitempty"`
	Check     *repo.CheckResult   `json:"check,omitempty"`
	Restore   *repo.RestoreResult `json:"restore,omitempty"`
	RestoreTo string              `json:"restoreTo,omitempty"`
}

// VerifySummary is what a verify task found.
type VerifySummary struct {
	Files    int64    `json:"files"`
	Bytes    int64    `json:"bytes"`
	OK       int64    `json:"ok"`
	Damaged  int64    `json:"damaged"`
	Changed  int64    `json:"changed"`
	Missing  int64    `json:"missing"`
	Marked   int64    `json:"marked"`
	Errors   int      `json:"errors"`
	Examples []string `json:"examples,omitempty"`
}

// Run statuses besides the engine's (mirror.Status).
const (
	StatusVerified = "verified" // a verify found nothing wrong
	StatusDamaged  = "damaged"  // a verify found damaged, changed or missing files
)

// maxRecordedErrors is how many file errors a run record keeps.
const maxRecordedErrors = 50

// Settings are the administrator's settings of the Backup Center.
type Settings struct {
	// Workers is how many backups may run at once (1 to 8).
	Workers int `json:"workers"`
	// Limit caps the bytes per second of every run that has no lower limit
	// of its own; 0 is none.
	Limit int64 `json:"limit"`
}

func defaultSettings() Settings {
	return Settings{Workers: 2}
}

// store keeps jobs, their state and the run history in system/backup/backup.db.
type store struct {
	db *database.Database
}

func openStore(dir string) (*store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	db, err := database.NewDatabase(filepath.Join(dir, "backup.db"), false)
	if err != nil {
		return nil, err
	}
	for _, t := range []string{tableJobs, tableState, tableRuns, tableSettings, tableSecrets, tableRemotes, tableUsage, tableSpace, tableParity, tableParityState} {
		if !db.TableExists(t) {
			if err := db.NewTable(t); err != nil {
				db.Close()
				return nil, err
			}
		}
	}
	return &store{db: db}, nil
}

func (s *store) close() { s.db.Close() }

func (s *store) jobs() ([]Job, error) {
	rows, err := s.db.ListTable(tableJobs)
	if err != nil {
		return nil, err
	}
	out := make([]Job, 0, len(rows))
	for _, kv := range rows {
		var j Job
		if json.Unmarshal(kv[1], &j) == nil && j.ID != "" {
			out = append(out, j)
		}
	}
	return out, nil
}

func (s *store) putJob(j Job) error { return s.db.Write(tableJobs, j.ID, j) }

func (s *store) deleteJob(id string) error {
	ops := []database.BatchOp{
		{Table: tableJobs, Key: id, Delete: true},
		{Table: tableState, Key: id, Delete: true},
	}
	return s.db.WriteBatch(ops)
}

func (s *store) state(id string) JobState {
	var st JobState
	if s.db.KeyExists(tableState, id) {
		_ = s.db.Read(tableState, id, &st)
	}
	return st
}

func (s *store) putState(id string, st JobState) error { return s.db.Write(tableState, id, st) }

// addRun stores a run record and drops the oldest beyond keptRuns.
func (s *store) addRun(r RunRecord) error {
	if err := s.db.Write(tableRuns, r.JobID+"/"+r.Key, r); err != nil {
		return err
	}
	rows, err := s.db.ListTableWithPrefix(tableRuns, r.JobID+"/")
	if err != nil || len(rows) <= keptRuns {
		return err
	}
	keys := make([]string, 0, len(rows))
	for _, kv := range rows {
		keys = append(keys, string(kv[0]))
	}
	sort.Strings(keys)
	var ops []database.BatchOp
	for _, k := range keys[:len(keys)-keptRuns] {
		ops = append(ops, database.BatchOp{Table: tableRuns, Key: k, Delete: true})
	}
	return s.db.WriteBatch(ops)
}

// runs lists run records, newest first: of one job when jobID is set.
func (s *store) runs(jobID string) ([]RunRecord, error) {
	var rows [][][]byte
	var err error
	if jobID != "" {
		rows, err = s.db.ListTableWithPrefix(tableRuns, jobID+"/")
	} else {
		rows, err = s.db.ListTable(tableRuns)
	}
	if err != nil {
		return nil, err
	}
	out := make([]RunRecord, 0, len(rows))
	for _, kv := range rows {
		var r RunRecord
		if json.Unmarshal(kv[1], &r) == nil {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(a, b int) bool {
		if !out[a].Started.Equal(out[b].Started) {
			return out[a].Started.After(out[b].Started)
		}
		return out[a].Key > out[b].Key
	})
	return out, nil
}

func (s *store) run(jobID, key string) (RunRecord, bool) {
	var r RunRecord
	k := jobID + "/" + key
	if strings.Contains(key, "/") || !s.db.KeyExists(tableRuns, k) {
		return r, false
	}
	if s.db.Read(tableRuns, k, &r) != nil {
		return r, false
	}
	return r, true
}

func (s *store) deleteRuns(jobID string) error {
	rows, err := s.db.ListTableWithPrefix(tableRuns, jobID+"/")
	if err != nil {
		return err
	}
	var ops []database.BatchOp
	for _, kv := range rows {
		ops = append(ops, database.BatchOp{Table: tableRuns, Key: string(kv[0]), Delete: true})
	}
	return s.db.WriteBatch(ops)
}

// deleteRunsWhere deletes the run records drop matches and counts them.
func (s *store) deleteRunsWhere(drop func(RunRecord) bool) (int, error) {
	all, err := s.runs("")
	if err != nil {
		return 0, err
	}
	var ops []database.BatchOp
	for _, r := range all {
		if drop == nil || drop(r) {
			ops = append(ops, database.BatchOp{Table: tableRuns, Key: r.JobID + "/" + r.Key, Delete: true})
		}
	}
	if len(ops) == 0 {
		return 0, nil
	}
	return len(ops), s.db.WriteBatch(ops)
}

func (s *store) settings() Settings {
	st := defaultSettings()
	if s.db.KeyExists(tableSettings, "settings") {
		_ = s.db.Read(tableSettings, "settings", &st)
	}
	if st.Workers < 1 || st.Workers > 8 {
		st.Workers = defaultSettings().Workers
	}
	return st
}

func (s *store) putSettings(st Settings) error { return s.db.Write(tableSettings, "settings", st) }
