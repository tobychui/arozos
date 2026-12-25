package backup

import "errors"

// Errors shared by the packages of this module. They are wrapped with
// details, so compare with errors.Is.
var (
	// ErrNotABackup: the location has no .arozbackup/manifest.json.
	ErrNotABackup = errors.New("no backup found here")

	// ErrFormatTooNew: the backup was written by a newer version that this
	// version cannot read safely. Upgrade the library or the command.
	ErrFormatTooNew = errors.New("backup format is newer than this version can read")

	// ErrCorrupt: backup metadata is damaged or not what this format allows.
	ErrCorrupt = errors.New("backup metadata is damaged")
)
