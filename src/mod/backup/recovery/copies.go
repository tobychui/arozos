package recovery

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
)

// copiesDir holds second copies of small objects a backup cannot do
// without, such as its manifest and keys: for a few kilobytes a plain copy
// is simpler than a record.
const copiesDir = Dir + "copies/"

// CopyName returns where the second copy of an object is kept. The object
// must be inside the .arozbackup folder.
func CopyName(name string) string {
	return copiesDir + strings.TrimPrefix(name, backup.MetaDir+"/")
}

// Copies lists the objects that have a second copy, by their own names.
func Copies(ctx context.Context, s backend.Store) (map[string]int64, error) {
	out := map[string]int64{}
	err := s.List(ctx, copiesDir, func(i backend.Info) error {
		out[backup.MetaDir+"/"+strings.TrimPrefix(i.Name, copiesDir)] = i.Size
		return nil
	})
	return out, err
}

// MaxCopy is the largest object SaveCopy and RestoreCopy handle.
const MaxCopy = 64 << 20

// SaveCopy makes the second copy of an object. valid, when set, must accept
// its content, so a damaged object never replaces a good copy. A copy that
// is already the same is left alone.
func SaveCopy(ctx context.Context, s backend.Store, name string, valid func([]byte) bool) error {
	data, err := readAll(ctx, s, name, MaxCopy)
	if err != nil {
		return err
	}
	if valid != nil && !valid(data) {
		return errors.New(name + " is damaged, so it was not copied")
	}
	if have, err := readAll(ctx, s, CopyName(name), MaxCopy); err == nil && bytes.Equal(have, data) {
		return nil
	}
	return s.Put(ctx, CopyName(name), bytes.NewReader(data), int64(len(data)))
}

// RestoreCopy writes an object again from its second copy, if valid accepts
// that. It reports whether it did.
func RestoreCopy(ctx context.Context, s backend.Store, name string, valid func([]byte) bool) (bool, error) {
	data, err := readAll(ctx, s, CopyName(name), MaxCopy)
	if err != nil {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		return false, nil
	}
	if !valid(data) {
		return false, nil
	}
	return true, s.Put(ctx, name, bytes.NewReader(data), int64(len(data)))
}

// CopyObject copies an object of any size to another name in the same
// location.
func CopyObject(ctx context.Context, s backend.Store, from, to string) error {
	st, err := s.Stat(ctx, from)
	if err != nil {
		return err
	}
	rc, err := s.Get(ctx, from, 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	return s.Put(ctx, to, backend.ContextReader(ctx, rc), st.Size)
}

// scrubName holds the Scrub state of a location.
const scrubName = Dir + "scrub.json"

// Scrub is how far checking a location slice by slice has come. It is kept
// on the location, so any machine goes on where the last one stopped.
type Scrub struct {
	// Next is where the next slice starts; "" is the beginning.
	Next string `json:"next,omitempty"`
	// Started is when the current round began, Completed when the last one
	// that read everything ended.
	Started   time.Time `json:"started,omitzero"`
	Completed time.Time `json:"completed,omitzero"`
	// NextRecord is the same as Next for the recovery records of a mirror.
	NextRecord string `json:"nextRecord,omitempty"`
}

// LoadScrub reads the state. A missing or damaged one starts a new round.
func LoadScrub(ctx context.Context, s backend.Store) Scrub {
	var st Scrub
	b, err := readAll(ctx, s, scrubName, 64<<10)
	if err != nil || json.Unmarshal(b, &st) != nil {
		return Scrub{}
	}
	return st
}

// Save writes the state.
func (st Scrub) Save(ctx context.Context, s backend.Store) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return s.Put(ctx, scrubName, bytes.NewReader(b), int64(len(b)))
}
