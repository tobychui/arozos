package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo"
)

// repairOutput is the JSON form of "arozbackup repair -json".
type repairOutput struct {
	// Objects are the files that had to be repaired before the backup could
	// be opened at all.
	Objects []string             `json:"objects,omitempty"`
	Mirror  *mirror.RepairResult `json:"mirror,omitempty"`
	Repo    *repo.RepairResult   `json:"repository,omitempty"`
}

func cmdRepair(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("repair", flag.ContinueOnError)
	fs.SetOutput(stderr)
	from := fs.String("from", "", "take what the backup cannot repair itself from this other `location`")
	quick := fs.Bool("quick", false, "look only for missing files and wrong sizes, without reading the data (same as -share 0)")
	share := fs.Float64("share", 1, "read this `share` (0 to 1) of the data, going on where the last repair stopped")
	noKey := fs.Bool("no-key", false, "repair an encrypted backup without its key, as far as its recovery records go")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup repair [options] <location>")
		fmt.Fprint(stderr, `
Reads a backup in full, repairs the damage it finds and lists what is lost.
This writes to the backup location.

Damaged files are rebuilt from the recovery records of the backup, if the job
that made it has self-repair turned on. With -from they are also taken from a
second location: a copy of the same backup, or, for a mirror, any folder with
the same files, the original one included. Only content that matches the
backup's own checksums is ever used.

Exits with 5 when something could not be repaired.
`)
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if *quick {
		*share = 0
	}
	if len(pos) != 1 || *share < 0 || *share > 1 {
		fs.Usage()
		return exitUsage
	}
	location := pos[0]
	if *from == location {
		fmt.Fprintln(stderr, "arozbackup: -from names the backup itself")
		return exitUsage
	}
	if *noKey {
		sf = nil
	}

	store, err := openWritable(ctx, location, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer store.Close()
	var second backend.Store
	if *from != "" {
		if second, err = openLocation(ctx, *from, stderr); err != nil {
			return fail(stderr, err)
		}
		defer second.Close()
	}
	opts := cliOptions()
	if !*asJSON {
		opts.Events = progressPrinter(stderr)
	}
	var out repairOutput
	// Without a manifest there is no telling what the location holds.
	fixed, err := recovery.FixManifest(ctx, store)
	if err != nil {
		return fail(stderr, err)
	}
	if fixed {
		out.Objects = append(out.Objects, backup.ManifestName)
	}
	m, err := backup.ReadManifest(ctx, store)
	if err != nil {
		return fail(stderr, err)
	}
	var clean bool
	switch m.Kind {
	case backup.KindMirror:
		clean, err = repairMirror(ctx, &out, store, second, location, *share, opts)
	case backup.KindRepository:
		clean, err = repairRepo(ctx, &out, store, second, location, *from, *share, sf, stderr, opts)
	default:
		err = fmt.Errorf("%s holds a %s, which this version cannot repair", location, m.Kind)
	}
	if err != nil {
		return fail(stderr, err)
	}
	code := exitOK
	if !clean {
		code = exitPartial
	}
	if *asJSON {
		if err := printJSON(stdout, out); err != nil {
			return fail(stderr, err)
		}
		return code
	}
	printRepair(stdout, &out)
	return code
}

func repairMirror(ctx context.Context, out *repairOutput, store, second backend.Store, location string, share float64, opts *backup.Options) (bool, error) {
	tree, err := treeOf(store, location)
	if err != nil {
		return false, err
	}
	fixed, err := mirror.FixSettings(ctx, tree)
	if err != nil {
		return false, err
	}
	if fixed {
		out.Objects = append(out.Objects, mirror.SettingsName)
	}
	tg, err := mirror.Open(ctx, tree)
	if err != nil {
		return false, err
	}
	ro := mirror.RepairOptions{Share: share}
	if second != nil {
		if ro.From, err = treeOf(second, "-from"); err != nil {
			return false, err
		}
	}
	out.Mirror, err = tg.Repair(ctx, opts, ro)
	return err == nil && out.Mirror.Clean(), err
}

func repairRepo(ctx context.Context, out *repairOutput, store, second backend.Store, location, from string, share float64, sf *secretFlags, stderr io.Writer, opts *backup.Options) (bool, error) {
	r, err := repo.Open(ctx, store)
	if err != nil {
		return false, err
	}
	ro := repo.RepairOptions{Share: share}
	if second != nil {
		if ro.From, err = openRepoIn(ctx, second, from, nil, stderr); err != nil {
			return false, err
		}
		if ro.From.ID() != r.ID() && (r.Encrypted() || ro.From.Encrypted()) {
			return false, fmt.Errorf("%s is another backup with a key of its own, so nothing in it fits this one", from)
		}
	}
	// A passphrase is of no use while the key file it opens is damaged.
	keys, err := r.FixKeys(ctx, ro.From)
	if err != nil {
		return false, err
	}
	out.Objects = append(out.Objects, keys...)
	if r.Encrypted() && sf != nil {
		sec, kit, err := readSecret(r, sf, stderr)
		if err != nil {
			return false, err
		}
		if err := sec.unlock(ctx, r, kit); err != nil {
			return false, err
		}
		if ro.From != nil {
			// Whole packs can be copied without it, as when the other copy
			// still has an older passphrase.
			if err := sec.unlock(ctx, ro.From, kit); err != nil && ctx.Err() == nil {
				fmt.Fprintf(stderr, "The second backup does not open with the same %s, so only whole packs are taken from it.\n", sec.what)
			}
		}
	}
	out.Repo, err = r.Repair(ctx, opts, ro)
	if errors.Is(err, repo.ErrLocked) {
		err = errors.New("this backup is encrypted: give its passphrase or recovery kit, or use -no-key")
	}
	return err == nil && out.Repo.Clean(), err
}

func printRepair(w io.Writer, out *repairOutput) {
	objects := out.Objects
	count := func(n int64, format string, args ...any) {
		if n > 0 {
			fmt.Fprintf(w, "  "+format+"\n", append([]any{formatCount(n)}, args...)...)
		}
	}
	list := func(title string, items []string, total int64) {
		if total == 0 {
			return
		}
		fmt.Fprintf(w, "\n%s (%s):\n", title, formatCount(total))
		for _, it := range items {
			fmt.Fprintf(w, "  %s\n", it)
		}
		if more := total - int64(len(items)); more > 0 {
			fmt.Fprintf(w, "  ... and %s more\n", formatCount(more))
		}
	}
	found, clean := len(objects) > 0, false
	if r := out.Mirror; r != nil {
		if !r.HashList {
			fmt.Fprintln(w, "No backup run has finished on this mirror yet, so there is nothing to repair.")
			return
		}
		objects = append(objects, r.Objects...)
		found, clean = found || r.Found(), r.Clean()
		fmt.Fprintf(w, "Looked at %s and read %s of them (%s).\n", files(r.Files), formatCount(r.FilesRead), formatBytes(r.BytesRead))
		if r.Damaged > 0 {
			fmt.Fprintf(w, "%s damaged or missing:\n", files(r.Damaged))
			count(r.Rebuilt, "%s rebuilt from the recovery records")
			count(r.Fetched, "%s copied from the second location")
			count(r.LostCount, "%s not repaired")
		}
		count(int64(r.RecordsRenewed), "%s damaged recovery records made again")
		list("Repaired files of the backup itself", objects, int64(len(objects)))
		list("Still damaged or missing; the next backup run copies them again if the source has them", r.Lost, r.LostCount)
		list("Changed by something other than a backup run, and left alone", r.Changed, r.ChangedCount)
		list("Other problems", r.Problems, int64(len(r.Problems)))
	}
	if r := out.Repo; r != nil {
		objects = append(objects, r.Objects...)
		found, clean = found || r.Found(), r.Clean()
		fmt.Fprintf(w, "Looked at %s packs and read %s of them (%s).\n", formatCount(int64(r.Packs)), formatCount(int64(r.PacksRead)), formatBytes(r.BytesRead))
		if r.Damaged > 0 {
			fmt.Fprintf(w, "%s packs damaged or missing:\n", formatCount(int64(r.Damaged)))
			count(int64(r.Rebuilt), "%s repaired")
			count(int64(r.Fetched), "%s copied from the second backup")
			count(int64(len(r.Dropped)), "%s past repair; %s pieces of data in them were saved", formatCount(int64(r.SavedBlobs)))
		}
		count(int64(r.Indexed), "%s packs were missing from the index")
		count(int64(r.RecordsRenewed), "%s damaged recovery records made again")
		list("Repaired files of the backup itself", objects, int64(len(objects)))
		var lost []string
		for _, f := range r.LostFiles {
			name := f.Path
			if f.Folder {
				name += "/ (the whole folder)"
			}
			lost = append(lost, f.Snapshot[:min(8, len(f.Snapshot))]+"  "+name)
		}
		list("Lost, with the newest snapshot that has them", lost, int64(r.LostCount))
		list("Snapshots past repair", r.LostSnapshots, int64(len(r.LostSnapshots)))
		list("Other problems", r.Problems, int64(len(r.Problems)))
	}
	fmt.Fprintln(w)
	switch {
	case clean && !found:
		fmt.Fprintln(w, "No damage found.")
	case clean:
		fmt.Fprintln(w, "Everything was repaired.")
	default:
		fmt.Fprintln(w, "Not everything could be repaired. If another copy of this backup exists, run")
		fmt.Fprintln(w, "this again with -from; otherwise the next backup run stores again what the")
		fmt.Fprintln(w, "source still has.")
	}
}
