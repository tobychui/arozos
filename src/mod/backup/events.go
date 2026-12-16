package backup

import "time"

// Phase is a step of a run. Every run goes through them in this order:
// Scan, Plan, Guard, Apply, Verify, Commit.
type Phase string

// The phases of a run.
const (
	PhaseScan   Phase = "scan"   // walk the source and find what changed
	PhasePlan   Phase = "plan"   // decide what to copy, replace and remove
	PhaseGuard  Phase = "guard"  // check the plan against the safety guards
	PhaseApply  Phase = "apply"  // write to the target
	PhaseVerify Phase = "verify" // read back and check what was written
	PhaseCommit Phase = "commit" // record the result (snapshot, hash list)

	// Two phases are not part of every run: a repair rebuilds damaged data,
	// and a run with recovery records brings those up to date at its end.
	PhaseRepair  Phase = "repair"
	PhaseProtect Phase = "protect"
)

// EventKind says what an Event reports.
type EventKind string

// The kinds of events.
const (
	EventPhaseStart EventKind = "phaseStart" // a phase begins
	EventPhaseEnd   EventKind = "phaseEnd"   // a phase ends
	EventProgress   EventKind = "progress"   // counters moved
	EventWarning    EventKind = "warning"    // something the user should know; the run goes on
	EventFileError  EventKind = "fileError"  // one file failed; the run goes on without it
)

// Progress counts work within a phase. A total of -1 means not known yet.
type Progress struct {
	FilesDone  int64 `json:"filesDone"`
	FilesTotal int64 `json:"filesTotal"`
	BytesDone  int64 `json:"bytesDone"`
	BytesTotal int64 `json:"bytesTotal"`
}

// Event reports what a run is doing. Hosts receive events through a callback
// and turn them into progress bars, logs and notifications. Events are sent
// from the goroutine doing the work, so a callback must return quickly.
type Event struct {
	Time     time.Time `json:"time"`
	Kind     EventKind `json:"kind"`
	Phase    Phase     `json:"phase,omitempty"`
	Path     string    `json:"path,omitempty"`    // the file concerned, if any
	Message  string    `json:"message,omitempty"` // human-readable, English
	Err      error     `json:"-"`                 // the error behind a warning or file error
	Progress Progress  `json:"progress"`
}
