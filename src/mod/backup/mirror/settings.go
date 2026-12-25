package mirror

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/scan"
)

// Mode is how the target follows the source.
type Mode string

// The modes.
const (
	// ModeMirror: after a run the target holds exactly what the source
	// holds. Files that are not on the source leave the target, files on the
	// target that no run put there included.
	ModeMirror Mode = "mirror"
	// ModeSync: a one-way copy whose deletion and overwrite policies are
	// chosen per job. Files on the target that no run put there are left
	// alone.
	ModeSync Mode = "sync"
)

// Deletion is what a sync does with files that are gone from the source.
type Deletion string

// The deletion policies.
const (
	DeleteFollow   Deletion = "follow"   // remove them from the target too
	DeleteKeep     Deletion = "keep"     // keep them on the target for good
	DeleteKeepDays Deletion = "keepDays" // keep them for KeepDays, then remove them
)

// Overwrite is what a sync does with the old copy of a changed file.
type Overwrite string

// The overwrite policies.
const (
	// OverwriteReplace: the old copy goes to the recycle area (or is
	// deleted when the recycle area is off).
	OverwriteReplace Overwrite = "replace"
	// OverwriteKeepBoth: the old copy stays next to the new one, renamed
	// "name (YYYY-MM-DD).ext" after the date (UTC) it was last modified.
	OverwriteKeepBoth Overwrite = "keepBoth"
)

// MaxDays is the largest number of days any setting accepts (100 years).
const MaxDays = 36500

// Limits on the exclude list, which is read back from the target.
const (
	maxExcludes      = 1000
	maxExcludeLength = 1024
	maxSettingsSize  = 1 << 20
)

// Settings of a mirror target. They are stored on the target itself, so the
// arozbackup command repeats a job exactly as ArozOS ran it.
type Settings struct {
	Mode Mode `json:"mode"`
	// Deletion and KeepDays: sync only; a mirror always follows.
	Deletion Deletion `json:"deletion"`
	KeepDays int      `json:"keepDays,omitempty"`
	// Overwrite: sync only; a mirror always replaces.
	Overwrite Overwrite `json:"overwrite"`
	// RecycleDays: how long replaced and removed files stay in the recycle
	// area. 0 turns the recycle area off: they are deleted at once.
	RecycleDays int `json:"recycleDays"`
	// RehashDays: when above 0, files that did not change are read again
	// from the source once they were last checked this many days ago, to
	// catch silent corruption (guard.RuleBitRot). Every file is read once
	// per period.
	RehashDays int `json:"rehashDays,omitempty"`
	// ReadBack: after copying, read every new file back from the target
	// and compare its hash, instead of only checking its size.
	ReadBack bool `json:"readBack,omitempty"`
	// Recovery: keep recovery records worth about this percentage of the
	// data, so damage to the target can be repaired even when the source no
	// longer has the files (package recovery). 0 keeps none.
	Recovery int `json:"recovery,omitempty"`
	// Exclude patterns (see scan.Filter). Excluded files count as absent
	// from the source.
	Exclude []string `json:"exclude,omitempty"`
}

// DefaultSettings returns the settings a new target of the mode gets: a
// 30-day recycle area, and for sync, keeping deleted files and replacing
// changed ones.
func DefaultSettings(mode Mode) Settings {
	s := Settings{Mode: mode, Deletion: DeleteFollow, Overwrite: OverwriteReplace, RecycleDays: 30}
	if mode == ModeSync {
		s.Deletion = DeleteKeep
	}
	return s
}

// Validate checks the settings.
func (s Settings) Validate() error {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("mirror settings: "+format, args...)
	}
	switch s.Mode {
	case ModeMirror:
		if s.Deletion != DeleteFollow || s.Overwrite != OverwriteReplace {
			return bad("a mirror always removes deleted files and replaces changed ones; use sync for other policies")
		}
	case ModeSync:
	default:
		return bad("unknown mode %q", s.Mode)
	}
	switch s.Deletion {
	case DeleteFollow, DeleteKeep:
		if s.KeepDays != 0 {
			return bad("keepDays is only used with the keepDays deletion policy")
		}
	case DeleteKeepDays:
		if s.KeepDays < 1 || s.KeepDays > MaxDays {
			return bad("keepDays must be 1 to %d", MaxDays)
		}
	default:
		return bad("unknown deletion policy %q", s.Deletion)
	}
	switch s.Overwrite {
	case OverwriteReplace, OverwriteKeepBoth:
	default:
		return bad("unknown overwrite policy %q", s.Overwrite)
	}
	if s.RecycleDays < 0 || s.RecycleDays > MaxDays {
		return bad("recycleDays must be 0 to %d", MaxDays)
	}
	if s.RehashDays < 0 || s.RehashDays > MaxDays {
		return bad("rehashDays must be 0 to %d", MaxDays)
	}
	if !recovery.ValidPercent(s.Recovery) {
		return bad("recovery must be 0 or %d to %d", recovery.MinPercent, recovery.MaxPercent)
	}
	if len(s.Exclude) > maxExcludes {
		return bad("more than %d exclude patterns", maxExcludes)
	}
	for _, p := range s.Exclude {
		if len(p) > maxExcludeLength {
			return bad("an exclude pattern is longer than %d bytes", maxExcludeLength)
		}
	}
	if _, err := scan.NewFilter(s.Exclude); err != nil {
		return bad("%v", err)
	}
	return nil
}

// readSettings reads and checks settings.json.
func readSettings(ctx context.Context, s backend.Store) (Settings, error) {
	rc, err := s.Get(ctx, SettingsName, 0, -1)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return Settings{}, fmt.Errorf("%w: %s is missing", backup.ErrCorrupt, SettingsName)
		}
		return Settings{}, err
	}
	data, err := io.ReadAll(io.LimitReader(rc, maxSettingsSize+1))
	rc.Close()
	if err != nil {
		return Settings{}, err
	}
	return parseSettings(data)
}

// parseSettings checks the content of settings.json.
func parseSettings(data []byte) (Settings, error) {
	if len(data) > maxSettingsSize {
		return Settings{}, fmt.Errorf("%w: %s is too large", backup.ErrCorrupt, SettingsName)
	}
	var st Settings
	if err := json.Unmarshal(data, &st); err != nil {
		return Settings{}, fmt.Errorf("%w: %s: %v", backup.ErrCorrupt, SettingsName, err)
	}
	if err := st.Validate(); err != nil {
		return Settings{}, fmt.Errorf("%w: %v", backup.ErrCorrupt, err)
	}
	return st, nil
}

func writeSettings(ctx context.Context, s backend.Store, st Settings) error {
	if err := st.Validate(); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return s.Put(ctx, SettingsName, bytes.NewReader(data), int64(len(data)))
}
