package repo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// Stats count what a snapshot holds and what its run did.
type Stats struct {
	Files       int64 `json:"files"`
	Dirs        int64 `json:"dirs"`
	Bytes       int64 `json:"bytes"`
	New         int64 `json:"new"`
	Changed     int64 `json:"changed"`
	Unchanged   int64 `json:"unchanged"`
	Removed     int64 `json:"removed"`
	AddedBlobs  int64 `json:"addedBlobs"`
	AddedBytes  int64 `json:"addedBytes"`
	StoredBytes int64 `json:"storedBytes"`
	Errors      int64 `json:"errors"`
	// Skipped counts entries that are neither files, folders nor links,
	// such as sockets and devices.
	Skipped int64 `json:"skipped,omitempty"`
}

// Snapshot is one snapshot (FORMAT.md 6.2.8).
type Snapshot struct {
	Version  int       `json:"version"`
	Time     time.Time `json:"time"`
	Tree     pack.ID   `json:"tree"`
	Parent   *pack.ID  `json:"parent,omitempty"`
	Host     string    `json:"host,omitempty"`
	Job      string    `json:"job,omitempty"`
	Label    string    `json:"label,omitempty"`
	Source   string    `json:"source,omitempty"`
	Program  string    `json:"program,omitempty"`
	Suspect  bool      `json:"suspect,omitempty"`
	Findings []string  `json:"findings,omitempty"`
	Stats    Stats     `json:"stats"`

	// ID is the object's name; not stored.
	ID pack.ID `json:"-"`
	// Pinned is set by Snapshots from pins/.
	Pinned bool `json:"-"`
	// Removed is the trash run holding a removed snapshot, "" otherwise.
	Removed string `json:"-"`
}

// MarshalView is the JSON hosts and the command show: the stored fields
// with the id, pin and trash state.
func (s *Snapshot) MarshalView() ([]byte, error) {
	type stored Snapshot
	return json.Marshal(struct {
		ID string `json:"id"`
		*stored
		Pinned  bool   `json:"pinned"`
		Removed string `json:"removed,omitempty"`
	}{s.ID.String(), (*stored)(s), s.Pinned, s.Removed})
}

func (s *Snapshot) check() error {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("%w: snapshot: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
	}
	switch {
	case s.Version > 1:
		return fmt.Errorf("%w: snapshot version %d", backup.ErrFormatTooNew, s.Version)
	case s.Version < 1:
		return bad("version %d", s.Version)
	case s.Time.IsZero():
		return bad("no time")
	case s.Tree.IsZero():
		return bad("no tree")
	}
	return nil
}

func (r *Repository) loadSnapshot(ctx context.Context, name string, id pack.ID) (*Snapshot, error) {
	c, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	box, err := r.getAll(ctx, name, maxSnapshot+64)
	if err != nil {
		return nil, err
	}
	if sum := sha256Of(box); sum != id {
		return nil, fmt.Errorf("%w: %s does not match its name", backup.ErrCorrupt, name)
	}
	data, err := c.Open(box, maxSnapshot)
	if err != nil {
		return nil, err
	}
	var s Snapshot
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("%w: snapshot %s is not JSON", backup.ErrCorrupt, id.Short())
	}
	if err := s.check(); err != nil {
		return nil, err
	}
	s.ID = id
	return &s, nil
}

// saveSnapshot stores a new snapshot and sets its ID.
func (r *Repository) saveSnapshot(ctx context.Context, s *Snapshot) error {
	s.Version = 1
	s.Time = s.Time.UTC()
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	id, err := r.putBox(ctx, snapshotDir, ".snap", data)
	if err != nil {
		return err
	}
	s.ID = id
	return nil
}

// Snapshots lists the snapshots, oldest first. Damaged ones are left out;
// Check reports them.
func (r *Repository) Snapshots(ctx context.Context) ([]*Snapshot, error) {
	var names []string
	var ids []pack.ID
	if err := r.listIDs(ctx, snapshotDir, ".snap", func(id pack.ID, i backend.Info) error {
		names = append(names, i.Name)
		ids = append(ids, id)
		return nil
	}); err != nil {
		return nil, err
	}
	pins, err := r.pins(ctx)
	if err != nil {
		return nil, err
	}
	var out []*Snapshot
	for i, id := range ids {
		s, err := r.loadSnapshot(ctx, names[i], id)
		if err != nil {
			if errors.Is(err, ErrLocked) || ctx.Err() != nil {
				return nil, err
			}
			continue
		}
		s.Pinned = pins[id]
		out = append(out, s)
	}
	sortSnapshots(out)
	return out, nil
}

func sortSnapshots(s []*Snapshot) {
	sort.Slice(s, func(i, j int) bool {
		if !s[i].Time.Equal(s[j].Time) {
			return s[i].Time.Before(s[j].Time)
		}
		return s[i].ID.String() < s[j].ID.String()
	})
}

// trashRun is one run's folder in the trash.
type trashRun struct {
	run       string
	snapshots map[pack.ID]string // id -> object name
	packsList string             // name of the packs list, "" if none
}

// trashRuns lists the trash.
func (r *Repository) trashRuns(ctx context.Context) (map[string]*trashRun, error) {
	runs := map[string]*trashRun{}
	err := r.store.List(ctx, trashDir, func(i backend.Info) error {
		rest := strings.TrimPrefix(i.Name, trashDir)
		run, rest, ok := strings.Cut(rest, "/")
		if !ok || !backup.ValidRunID(run) {
			return nil
		}
		tr := runs[run]
		if tr == nil {
			tr = &trashRun{run: run, snapshots: map[pack.ID]string{}}
			runs[run] = tr
		}
		switch {
		case rest == "packs":
			tr.packsList = i.Name
		case strings.HasPrefix(rest, "snapshots/"):
			if id, ok := idFromName(rest, ".snap"); ok {
				tr.snapshots[id] = i.Name
			}
		}
		return nil
	})
	return runs, err
}

// CountSnapshots counts the live snapshots without reading them, so it
// works before an encrypted repository is unlocked.
func (r *Repository) CountSnapshots(ctx context.Context) (int, error) {
	n := 0
	err := r.listIDs(ctx, snapshotDir, ".snap", func(pack.ID, backend.Info) error {
		n++
		return nil
	})
	return n, err
}

// RemovedSnapshots lists the snapshots in the trash, oldest first. They
// can still be read and restored until a prune deletes them.
func (r *Repository) RemovedSnapshots(ctx context.Context) ([]*Snapshot, error) {
	runs, err := r.trashRuns(ctx)
	if err != nil {
		return nil, err
	}
	var out []*Snapshot
	for run, tr := range runs {
		for id, name := range tr.snapshots {
			s, err := r.loadSnapshot(ctx, name, id)
			if err != nil {
				if errors.Is(err, ErrLocked) || ctx.Err() != nil {
					return nil, err
				}
				continue
			}
			s.Removed = run
			out = append(out, s)
		}
	}
	sortSnapshots(out)
	return out, nil
}

// FindSnapshot finds a snapshot by "latest", a full id, or the start of an
// id (at least 4 digits). Removed snapshots are found too when no live one
// matches.
func (r *Repository) FindSnapshot(ctx context.Context, ref string) (*Snapshot, error) {
	live, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	if ref == "latest" {
		if len(live) == 0 {
			return nil, ErrNoSnapshot
		}
		return live[len(live)-1], nil
	}
	ref = strings.ToLower(strings.TrimSpace(ref))
	if len(ref) < 4 {
		return nil, fmt.Errorf("%w: %q is too short to name a snapshot", ErrNoSnapshot, ref)
	}
	match := func(list []*Snapshot) (*Snapshot, error) {
		var found *Snapshot
		for _, s := range list {
			if strings.HasPrefix(s.ID.String(), ref) {
				if found != nil && found.ID != s.ID {
					return nil, ErrAmbiguous
				}
				found = s
			}
		}
		return found, nil
	}
	if s, err := match(live); s != nil || err != nil {
		return s, err
	}
	removed, err := r.RemovedSnapshots(ctx)
	if err != nil {
		return nil, err
	}
	if s, err := match(removed); s != nil || err != nil {
		return s, err
	}
	return nil, fmt.Errorf("%w: %s", ErrNoSnapshot, ref)
}

// --- pins ------------------------------------------------------------------------

// Pin is why and when a snapshot was pinned.
type Pin struct {
	Time   time.Time `json:"time"`
	Reason string    `json:"reason,omitempty"`
}

func (r *Repository) pins(ctx context.Context) (map[pack.ID]bool, error) {
	out := map[pack.ID]bool{}
	err := r.store.List(ctx, pinDir, func(i backend.Info) error {
		if id, err := pack.ParseID(strings.TrimPrefix(i.Name, pinDir)); err == nil {
			out[id] = true
		}
		return nil
	})
	return out, err
}

// PinInfo returns why a snapshot is pinned.
func (r *Repository) PinInfo(ctx context.Context, id pack.ID) (Pin, error) {
	var p Pin
	data, err := r.getNamedBox(ctx, pinDir+id.String())
	if err != nil {
		return p, err
	}
	err = json.Unmarshal(data, &p)
	return p, err
}

// Pin keeps a snapshot from ever being removed by retention or prune. It
// takes no lock: a pin is one small object and pinning twice is harmless.
func (r *Repository) Pin(ctx context.Context, id pack.ID, reason string, now time.Time) error {
	if _, err := r.store.Stat(ctx, objectName(snapshotDir, ".snap", id)); err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return ErrNoSnapshot
		}
		return err
	}
	data, err := json.Marshal(Pin{Time: now.UTC(), Reason: reason})
	if err != nil {
		return err
	}
	return r.putNamedBox(ctx, pinDir+id.String(), data)
}

// Unpin lets retention remove a snapshot again.
func (r *Repository) Unpin(ctx context.Context, id pack.ID) error {
	name := pinDir + id.String()
	if err := r.store.Delete(ctx, name); err != nil {
		return err
	}
	return r.store.Delete(ctx, recovery.CopyName(name))
}
