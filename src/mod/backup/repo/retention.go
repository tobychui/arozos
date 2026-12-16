package repo

import (
	"context"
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

// Policy says which snapshots of a backup to keep. Counts are kept per
// group of snapshots (one backup job), newest first: Last keeps the newest
// N, Hourly the newest snapshot of each of the last N hours that have one,
// and so on. WithinDays keeps everything newer than that many days.
// Pinned snapshots are always kept. A policy with nothing set keeps
// everything.
type Policy struct {
	Last       int `json:"last,omitempty"`
	Hourly     int `json:"hourly,omitempty"`
	Daily      int `json:"daily,omitempty"`
	Weekly     int `json:"weekly,omitempty"`
	Monthly    int `json:"monthly,omitempty"`
	Yearly     int `json:"yearly,omitempty"`
	WithinDays int `json:"withinDays,omitempty"`
}

// DefaultPolicy keeps a week of daily snapshots, a month of weeklies and a
// year of monthlies, plus the 24 newest.
var DefaultPolicy = Policy{Last: 24, Daily: 7, Weekly: 4, Monthly: 12, Yearly: 3}

// maxKeep is the largest count a policy accepts.
const maxKeep = 100000

// Empty reports whether the policy keeps everything.
func (p Policy) Empty() bool { return p == Policy{} }

// Validate checks the counts.
func (p Policy) Validate() error {
	for _, n := range []int{p.Last, p.Hourly, p.Daily, p.Weekly, p.Monthly, p.Yearly, p.WithinDays} {
		if n < 0 || n > maxKeep {
			return fmt.Errorf("retention counts must be between 0 and %d", maxKeep)
		}
	}
	return nil
}

// Decision is the verdict on one snapshot.
type Decision struct {
	Snapshot *Snapshot
	Keep     bool
	Reasons  []string // why it is kept: "last", "daily", "pinned", ...
}

// GroupKey is how snapshots are grouped for retention: by job, or by host
// and source for snapshots taken outside a job.
func GroupKey(s *Snapshot) string {
	if s.Job != "" {
		return "job\x00" + s.Job
	}
	return "src\x00" + s.Host + "\x00" + s.Source
}

// Apply decides on every snapshot, using loc (nil: time.Local) for the
// hour, day, week, month and year buckets. Decisions come newest first.
func (p Policy) Apply(snaps []*Snapshot, now time.Time, loc *time.Location) []Decision {
	if loc == nil {
		loc = time.Local
	}
	sorted := append([]*Snapshot(nil), snaps...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Time.After(sorted[j].Time) })
	out := make([]Decision, len(sorted))
	for i, s := range sorted {
		out[i] = Decision{Snapshot: s}
	}
	groups := map[string][]int{}
	var order []string
	for i, s := range sorted {
		k := GroupKey(s)
		if _, ok := groups[k]; !ok {
			order = append(order, k)
		}
		groups[k] = append(groups[k], i)
	}
	type bucket struct {
		name  string
		count int
		key   func(t time.Time) string
	}
	buckets := []bucket{
		{"hourly", p.Hourly, func(t time.Time) string { return t.Format("2006-01-02 15") }},
		{"daily", p.Daily, func(t time.Time) string { return t.Format("2006-01-02") }},
		{"weekly", p.Weekly, func(t time.Time) string { y, w := t.ISOWeek(); return fmt.Sprintf("%d-%02d", y, w) }},
		{"monthly", p.Monthly, func(t time.Time) string { return t.Format("2006-01") }},
		{"yearly", p.Yearly, func(t time.Time) string { return t.Format("2006") }},
	}
	for _, k := range order {
		idx := groups[k]
		for n, i := range idx {
			d := &out[i]
			if p.Empty() {
				d.Reasons = append(d.Reasons, "no retention rules")
			}
			if d.Snapshot.Pinned {
				d.Reasons = append(d.Reasons, "pinned")
			}
			if n < p.Last {
				d.Reasons = append(d.Reasons, "last")
			}
			if p.WithinDays > 0 && now.Sub(d.Snapshot.Time) < time.Duration(p.WithinDays)*24*time.Hour {
				d.Reasons = append(d.Reasons, "within")
			}
		}
		for _, b := range buckets {
			if b.count <= 0 {
				continue
			}
			kept, last := 0, ""
			for _, i := range idx {
				key := b.key(out[i].Snapshot.Time.In(loc))
				if key == last {
					continue
				}
				last = key
				out[i].Reasons = append(out[i].Reasons, b.name)
				if kept++; kept >= b.count {
					break
				}
			}
		}
	}
	for i := range out {
		out[i].Keep = len(out[i].Reasons) > 0
	}
	return out
}

// Forget removes snapshots: each moves to the trash, where it stays
// readable until a prune deletes it after the deletion delay. Pinned
// snapshots are refused. It returns the trash run they went to.
func (r *Repository) Forget(ctx context.Context, opts *backup.Options, ids []pack.ID) (string, error) {
	if len(ids) == 0 {
		return "", nil
	}
	l, err := r.lock(ctx, opts, "forget")
	if err != nil {
		return "", err
	}
	defer l.Release(context.WithoutCancel(ctx))
	pins, err := r.pins(ctx)
	if err != nil {
		return "", err
	}
	for _, id := range ids {
		if pins[id] {
			return "", fmt.Errorf("%w: %s", ErrPinned, id.Short())
		}
	}
	run := backup.NewRunID(opts.Now())
	for _, id := range ids {
		if err := l.Check(); err != nil {
			return run, err
		}
		name := objectName(snapshotDir, ".snap", id)
		data, err := r.getAll(ctx, name, maxSnapshot+64)
		if errors.Is(err, backend.ErrNotExist) {
			continue
		}
		if err != nil {
			return run, err
		}
		if err := r.store.Put(ctx, trashDir+run+"/snapshots/"+id.String()+".snap", strings.NewReader(string(data)), int64(len(data))); err != nil {
			return run, err
		}
		if err := r.store.Delete(ctx, name); err != nil {
			return run, err
		}
		// Without this, a repair would take the snapshot for a lost one and
		// bring it back.
		if err := r.store.Delete(ctx, recovery.CopyName(name)); err != nil {
			return run, err
		}
	}
	return run, nil
}

// ApplyPolicy decides with p and forgets what it does not keep, among the
// snapshots that keep accepts (nil: all). It returns the decisions.
func (r *Repository) ApplyPolicy(ctx context.Context, opts *backup.Options, p Policy, loc *time.Location, keep func(*Snapshot) bool) ([]Decision, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	all, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	var snaps []*Snapshot
	for _, s := range all {
		if keep == nil || keep(s) {
			snaps = append(snaps, s)
		}
	}
	ds := p.Apply(snaps, opts.Now(), loc)
	var gone []pack.ID
	for _, d := range ds {
		if !d.Keep {
			gone = append(gone, d.Snapshot.ID)
		}
	}
	if _, err := r.Forget(ctx, opts, gone); err != nil {
		return ds, err
	}
	return ds, nil
}

// Unforget brings a removed snapshot back from the trash.
func (r *Repository) Unforget(ctx context.Context, opts *backup.Options, id pack.ID) error {
	l, err := r.lock(ctx, opts, "forget")
	if err != nil {
		return err
	}
	defer l.Release(context.WithoutCancel(ctx))
	runs, err := r.trashRuns(ctx)
	if err != nil {
		return err
	}
	for _, tr := range runs {
		name, ok := tr.snapshots[id]
		if !ok {
			continue
		}
		data, err := r.getAll(ctx, name, maxSnapshot+64)
		if err != nil {
			return err
		}
		if sha256Of(data) != id {
			return fmt.Errorf("%w: %s does not match its name", backup.ErrCorrupt, name)
		}
		if err := r.store.Put(ctx, objectName(snapshotDir, ".snap", id), strings.NewReader(string(data)), int64(len(data))); err != nil {
			return err
		}
		return r.store.Delete(ctx, name)
	}
	return ErrNoSnapshot
}
