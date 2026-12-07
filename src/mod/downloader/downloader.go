// Package downloader is the download manager behind the Web Downloader
// WebApp and the AGI "downloader" library.
//
// Downloads run on the server, so they keep going after the browser window
// closes and continue after a restart. Every task belongs to one ArozOS user
// and saves into a folder of that user's drives, which the host (the ArozOS
// core) resolves and permission checks through the Host interface: this
// package never imports the user system and is tested with a fake host.
//
// Supported sources:
//
//   - http / https: several connections over range requests, with work
//     stealing (a connection that finishes takes half of the largest range
//     left), resume after pause or restart (validated with If-Range), retry
//     with back off and an optional checksum check.
//   - ftp / ftps and sftp: one connection that resumes at the last byte. SSH
//     host keys are trusted on first use (known_hosts.json).
//   - magnet links and .torrent files through github.com/anacrolix/torrent,
//     with file selection, seeding to a ratio or time limit and one shared
//     client (one listening port) for the whole server.
//
// Non-admin users cannot reach the local network: their connections are
// dialled through a guard that refuses loopback, private, link local and
// other internal addresses after DNS resolution, so redirects and DNS
// rebinding cannot get around it.
//
// Files are written next to their final name as "<name>.part" when the
// folder is on a local disk, and in the manager's staging folder otherwise
// (network drives), then moved into place when complete.
//
// State lives in DataDir (normally ./system/downloader): settings.json,
// tasks/<id>.json, staging/<id>/, torrent/<id>/ (piece completion database
// and the .torrent file) and known_hosts.json.
package downloader

import (
	"errors"

	"imuslab.com/arozos/mod/netguard"
)

// Host connects the manager to the ArozOS core.
type Host interface {
	// OpenFolder resolves a folder of a user's drives that downloads are
	// saved into. It must fail when the user cannot write to it.
	OpenFolder(username string, vpath string) (Folder, error)
	// IsAdmin reports whether the user is an administrator, who may download
	// from the local network.
	IsAdmin(username string) bool
	// Notify sends a notification to the user.
	Notify(username string, title string, message string)
}

// Folder is a destination folder of one user. Names are relative to the
// folder, use "/" as separator and never contain "..".
type Folder interface {
	// LocalPath is the folder's absolute path on this machine when files can
	// be written into it directly, "" when finished files must be copied in
	// with Place (network drives).
	LocalPath() string
	// Exists reports whether a file or folder with this name exists.
	Exists(name string) bool
	// Place moves (or copies) a finished local file into the folder under
	// name, replacing what is there, and counts it to the user's quota.
	Place(name string, localFile string) error
	// Adopt counts a file that was written in place (under LocalPath) to the
	// user's quota.
	Adopt(name string)
	// Remove deletes a file or folder and gives its space back.
	Remove(name string) error
	// HaveSpace reports whether the user may store size more bytes.
	HaveSpace(size int64) bool
}

// Kinds of tasks
const (
	KindHTTP    = "http"
	KindFTP     = "ftp"
	KindSFTP    = "sftp"
	KindTorrent = "torrent"
)

// States of a task
const (
	StateQueued    = "queued"    //Waiting for a free slot (or for its retry time)
	StateRunning   = "running"   //Downloading
	StatePaused    = "paused"    //Stopped by the user
	StateSeeding   = "seeding"   //Torrent downloaded, still uploading
	StateCompleted = "completed" //Done
	StateFailed    = "failed"    //Stopped by an error that retrying did not fix
)

// Phases of a running task, shown next to its state
const (
	PhaseConnecting  = "connecting"
	PhaseMetadata    = "metadata" //Magnet link waiting for the torrent's info
	PhaseDownloading = "downloading"
	PhaseVerifying   = "verifying"
	PhaseMoving      = "moving"
	PhaseSeeding     = "seeding"
)

// Conflict policies for a file name that already exists
const (
	ConflictRename    = "rename"
	ConflictOverwrite = "overwrite"
)

var (
	ErrNotFound        = errors.New("This download does not exist")
	ErrTorrentDisabled = errors.New("BitTorrent downloads are turned off on this server")
	ErrClosed          = errors.New("The download manager is shutting down")
)

// userError is an error whose text is meant for the user and that retrying
// will not fix.
type userError struct{ msg string }

func (e *userError) Error() string { return e.msg }

func permanent(msg string) error { return &userError{msg: msg} }

// isPermanent reports whether retrying cannot fix err.
func isPermanent(err error) bool {
	var ue *userError
	if errors.As(err, &ue) {
		return true
	}
	var se *httpStatusError
	if errors.As(err, &se) {
		return !se.retryable()
	}
	var be *netguard.BlockedAddressError
	return errors.As(err, &be)
}
