package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/connect"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo"
)

// infoResult is the JSON form of "arozbackup info -json".
type infoResult struct {
	Location string           `json:"location"`
	Status   string           `json:"status"` // ok, notABackup, tooNew, damaged, error
	Error    string           `json:"error,omitempty"`
	Manifest *backup.Manifest `json:"manifest,omitempty"`
	Mirror   *mirrorInfo      `json:"mirror,omitempty"`
	Repo     *repoInfo        `json:"repository,omitempty"`
	Recovery *recoveryInfo    `json:"recovery,omitempty"`
	Parity   *parityInfo      `json:"parity,omitempty"`
	Reader   readerInfo       `json:"reader"`
}

// recoveryInfo says what a backup has to repair itself with.
type recoveryInfo struct {
	Records int   `json:"records"`
	Bytes   int64 `json:"bytes"`
	Damaged int   `json:"damaged,omitempty"`
}

func readRecoveryInfo(ctx context.Context, s backend.Store) *recoveryInfo {
	cat, err := recovery.Load(ctx, s)
	if err != nil || cat.Len()+len(cat.Damaged) == 0 {
		return nil
	}
	return &recoveryInfo{Records: cat.Len(), Bytes: cat.Bytes(), Damaged: len(cat.Damaged)}
}

// repoInfo is what info adds for versioned backups. Without the key of an
// encrypted backup only the count is known.
type repoInfo struct {
	Encrypted bool       `json:"encrypted"`
	Snapshots int        `json:"snapshots"`
	Latest    *time.Time `json:"latest,omitempty"`
	Error     string     `json:"error,omitempty"`
}

// mirrorInfo is what info adds for a mirror or sync target.
type mirrorInfo struct {
	Settings *mirror.Settings `json:"settings,omitempty"`
	Runs     []mirror.Result  `json:"runs,omitempty"` // newest first, at most 5
	Error    string           `json:"error,omitempty"`
}

// maxInfoRuns is how many recent runs info shows.
const maxInfoRuns = 5

type readerInfo struct {
	Version string `json:"version"`
	Format  int    `json:"format"`
}

var kindNames = map[backup.Kind]string{
	backup.KindMirror:     "mirror or sync (plain files)",
	backup.KindRepository: "versioned backups",
	backup.KindParity:     "parity set",
}

func cmdInfo(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("info", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup info [-json] <location>")
		fmt.Fprintln(stderr, "\nShows what backup a location holds and whether this version can read it.")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return exitOK
		}
		return exitUsage
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return exitUsage
	}
	location := fs.Arg(0)
	res := infoResult{
		Location: location,
		Reader:   readerInfo{Version: displayVersion(), Format: backup.FormatVersion},
	}

	code := exitOK
	tree, err := openLocation(ctx, location, stderr)
	if err == nil {
		res.Manifest, err = backup.ReadManifest(ctx, tree)
		if err == nil && res.Manifest.Kind == backup.KindMirror {
			res.Mirror = readMirrorInfo(ctx, tree)
		}
		if err == nil && res.Manifest.Kind == backup.KindRepository {
			res.Repo = readRepoInfo(ctx, tree)
		}
		if err == nil && res.Manifest.Kind == backup.KindParity {
			res.Parity = readParityInfo(ctx, tree, location)
		}
		if err == nil {
			res.Recovery = readRecoveryInfo(ctx, tree)
		}
		tree.Close()
	}
	switch {
	case err == nil:
		res.Status = "ok"
	case errors.Is(err, backup.ErrNotABackup):
		res.Status, code = "notABackup", exitNotBackup
	case errors.Is(err, backup.ErrFormatTooNew):
		res.Status, code = "tooNew", exitFailed
	case errors.Is(err, backup.ErrCorrupt):
		res.Status, code = "damaged", exitFailed
	default:
		res.Status, code = "error", exitFailed
	}
	if err != nil {
		res.Error = err.Error()
	}

	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(res); err != nil {
			fmt.Fprintf(stderr, "arozbackup: %v\n", err)
			return exitFailed
		}
		return code
	}

	switch res.Status {
	case "notABackup":
		fmt.Fprintf(stderr, "No backup found in %s: there is no .arozbackup/manifest.json.\n", location)
		fmt.Fprintln(stderr, "Give the folder that contains the .arozbackup folder.")
		return code
	case "damaged":
		fmt.Fprintf(stderr, "The backup in %s has a damaged manifest: %v\n", location, err)
		fmt.Fprintln(stderr, "Run arozbackup repair to write it again from its second copy.")
		return code
	case "error":
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return code
	}

	m := res.Manifest
	kind := kindNames[m.Kind]
	if kind == "" {
		kind = string(m.Kind)
	}
	fmt.Fprintf(stdout, "Location:   %s\n", location)
	fmt.Fprintf(stdout, "Kind:       %s\n", kind)
	if m.Label != "" {
		fmt.Fprintf(stdout, "Label:      %s\n", m.Label)
	}
	fmt.Fprintf(stdout, "Backup ID:  %s\n", m.ID)
	fmt.Fprintf(stdout, "Format:     version %d (needs a reader for format %d or newer)\n", m.Version, m.MinReader)
	if !m.Created.IsZero() {
		by := ""
		if m.CreatedBy != "" {
			by = " by " + m.CreatedBy
		}
		fmt.Fprintf(stdout, "Created:    %s%s\n", m.Created.UTC().Format("2006-01-02 15:04:05 MST"), by)
	}
	if mi := res.Mirror; mi != nil {
		if mi.Error != "" {
			fmt.Fprintf(stdout, "\nThe mirror settings cannot be read: %s\n", mi.Error)
		}
		if mi.Settings != nil {
			fmt.Fprintln(stdout)
			printSettings(stdout, *mi.Settings)
		}
		if len(mi.Runs) == 0 && mi.Error == "" {
			fmt.Fprintln(stdout, "\nNo backup run yet.")
		}
		if len(mi.Runs) > 0 {
			fmt.Fprintln(stdout, "\nRecent runs:")
			for _, r := range mi.Runs {
				fmt.Fprintf(stdout, "  %s  %-8s %s\n", r.Started.Local().Format("2006-01-02 15:04"), r.Status, runSummary(r))
			}
		}
	}
	if ri := res.Repo; ri != nil {
		fmt.Fprintln(stdout)
		if ri.Encrypted {
			fmt.Fprintln(stdout, "Encryption: AES-256, needs the passphrase or the recovery kit")
		} else {
			fmt.Fprintln(stdout, "Encryption: none")
		}
		fmt.Fprintf(stdout, "Snapshots:  %s\n", formatCount(int64(ri.Snapshots)))
		if ri.Latest != nil {
			fmt.Fprintf(stdout, "Latest:     %s\n", stamp(*ri.Latest))
		}
		if ri.Error != "" {
			fmt.Fprintf(stdout, "\nThe snapshots cannot be read: %s\n", ri.Error)
		}
		fmt.Fprintln(stdout, "\nSee arozbackup snapshots, ls, find and restore.")
	}
	if pi := res.Parity; pi != nil {
		fmt.Fprintln(stdout)
		printParityInfo(stdout, pi)
	}
	if ri := res.Recovery; ri != nil {
		fmt.Fprintf(stdout, "\nRecovery records: %s, %s. See arozbackup repair.\n", formatCount(int64(ri.Records)), formatBytes(ri.Bytes))
		if ri.Damaged > 0 {
			fmt.Fprintf(stdout, "Damaged records:  %s\n", formatCount(int64(ri.Damaged)))
		}
	}
	if res.Status == "tooNew" {
		fmt.Fprintf(stdout, "\nThis backup was made by a newer version. This tool (%s) reads format %d;\n", displayVersion(), backup.FormatVersion)
		fmt.Fprintf(stdout, "the backup needs format %d. Download a newer arozbackup to read it.\n", m.MinReader)
	}
	return code
}

func readMirrorInfo(ctx context.Context, s backend.Store) *mirrorInfo {
	mi := &mirrorInfo{}
	tree, err := connect.Tree(s)
	if err != nil {
		mi.Error = err.Error()
		return mi
	}
	tg, err := mirror.Open(ctx, tree)
	if err != nil {
		mi.Error = err.Error()
		return mi
	}
	st := tg.Settings()
	mi.Settings = &st
	runs, err := tg.Runs(ctx)
	if err != nil {
		mi.Error = err.Error()
	}
	if len(runs) > maxInfoRuns {
		runs = runs[:maxInfoRuns]
	}
	mi.Runs = runs
	return mi
}

func readRepoInfo(ctx context.Context, tree backend.Store) *repoInfo {
	ri := &repoInfo{}
	r, err := repo.Open(ctx, tree)
	if err != nil {
		ri.Error = err.Error()
		return ri
	}
	ri.Encrypted = r.Encrypted()
	if ri.Snapshots, err = r.CountSnapshots(ctx); err != nil {
		ri.Error = err.Error()
		return ri
	}
	if !ri.Encrypted {
		snaps, err := r.Snapshots(ctx)
		if err != nil {
			ri.Error = err.Error()
		} else if len(snaps) > 0 {
			t := snaps[len(snaps)-1].Time
			ri.Latest = &t
		}
	}
	return ri
}

// runSummary is one line about a run: what it changed, or why it stopped.
func runSummary(r mirror.Result) string {
	c := r.Counts
	var parts []string
	add := func(n int64, what string) {
		if n > 0 {
			parts = append(parts, formatCount(n)+" "+what)
		}
	}
	add(c.Copied, "copied")
	add(c.Replaced, "replaced")
	add(c.Repaired, "repaired")
	add(c.Moved, "moved")
	add(c.Removed, "removed")
	add(c.Failed, "failed")
	if len(parts) == 0 && r.Status == mirror.StatusOK {
		parts = append(parts, "no changes")
	}
	if r.Error != "" {
		parts = append(parts, r.Error)
	}
	return strings.Join(parts, ", ")
}
