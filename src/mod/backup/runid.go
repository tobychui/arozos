package backup

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"
)

// runIDTime is the time part of a run id: UTC, to the second, with no
// characters that a file system could refuse.
const runIDTime = "20060102T150405Z"

// NewRunID returns the id of a run started at t: its UTC time to the second
// and six random hex digits, such as "20261214T153000Z-3fa9c1". Ids sort in
// the order runs started, and are valid file names everywhere, so they name
// folders (a mirror's recycle area) and objects (run records, locks).
func NewRunID(t time.Time) string {
	var b [3]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err) // crypto/rand does not fail on supported platforms
	}
	return t.UTC().Format(runIDTime) + "-" + hex.EncodeToString(b[:])
}

// RunTime returns the start time recorded in a run id.
func RunTime(id string) (time.Time, error) {
	if !ValidRunID(id) {
		return time.Time{}, fmt.Errorf("%q is not a run id", id)
	}
	return time.Parse(runIDTime, id[:len(runIDTime)])
}

// ValidRunID reports whether id has the form NewRunID produces.
func ValidRunID(id string) bool {
	if len(id) != len(runIDTime)+7 || id[len(runIDTime)] != '-' {
		return false
	}
	if _, err := time.Parse(runIDTime, id[:len(runIDTime)]); err != nil {
		return false
	}
	for _, c := range []byte(id[len(runIDTime)+1:]) {
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
