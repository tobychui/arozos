package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo"
)

var conflictPolicies = map[string]repo.Conflict{
	"keep-both": repo.KeepBoth,
	"overwrite": repo.Overwrite,
	"skip":      repo.Skip,
}

func cmdRestore(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	fs.SetOutput(stderr)
	to := fs.String("to", "", "restore into this `folder` (created when missing)")
	var paths stringList
	fs.Var(&paths, "path", "restore only this file or `folder` of the snapshot; give it more than once for several")
	base := fs.String("base", "", "drop this `folder` of the snapshot from the front of restored paths")
	conflict := fs.String("conflict", "keep-both", "when a different file is already there: keep-both (restore it as \"name (date).ext\"), overwrite or skip")
	quiet := fs.Bool("q", false, "print only errors and the summary")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup restore [options] <location> <snapshot> -to <folder>")
		fmt.Fprintln(stderr, "\nCopies the files of a snapshot into a folder. Files already there with the")
		fmt.Fprintln(stderr, "same size and time are left alone, so an interrupted restore can be run again.")
		fmt.Fprintln(stderr, "<snapshot> is an id from \"arozbackup snapshots\" or latest.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	policy, ok := conflictPolicies[*conflict]
	if len(pos) != 2 || *to == "" || !ok {
		fs.Usage()
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	s, err := findSnapshot(ctx, r, pos[1])
	if err != nil {
		return fail(stderr, err)
	}
	if _, err := os.Stat(filepath.Join(*to, backup.MetaDir)); err == nil {
		return fail(stderr, fmt.Errorf("%s holds a backup: restore into another folder", *to))
	}
	if err := os.MkdirAll(*to, 0o755); err != nil {
		return fail(stderr, err)
	}
	dst, err := local.Open(*to)
	if err != nil {
		return fail(stderr, err)
	}
	defer dst.Close()
	opts := &backup.Options{}
	if !*quiet && !*asJSON {
		opts.Events = progressPrinter(stderr)
	}
	res, err := r.Restore(ctx, s, dst, opts, repo.RestoreOptions{Paths: paths, Base: *base, Conflict: policy})
	if err != nil {
		if errors.Is(err, repo.ErrNotFound) {
			return fail(stderr, fmt.Errorf("%w in snapshot %s", err, s.ID.Short()))
		}
		return fail(stderr, err)
	}
	code := exitOK
	if len(res.Errors) > 0 {
		code = exitPartial
	}
	if *asJSON {
		if err := printJSON(stdout, res); err != nil {
			return fail(stderr, err)
		}
		return code
	}
	fmt.Fprintf(stdout, "Restored %s (%s) from snapshot %s of %s to %s.\n", files(res.Files), formatBytes(res.Bytes), s.ID.Short(), stamp(s.Time), *to)
	if res.Unchanged > 0 {
		fmt.Fprintf(stdout, "%s already there unchanged.\n", files(res.Unchanged))
	}
	if res.Renamed > 0 {
		fmt.Fprintf(stdout, "%s restored under a new name, because a different file was there.\n", files(res.Renamed))
	}
	if res.Skipped > 0 {
		fmt.Fprintf(stdout, "%s skipped, because a different file was there.\n", files(res.Skipped))
	}
	if res.Links > 0 {
		fmt.Fprintf(stdout, "%s not restored: symbolic links cannot be created here.\n", formatCount(res.Links)+" links")
	}
	if len(res.Errors) > 0 {
		fmt.Fprintf(stdout, "%s could not be restored:\n", files(int64(len(res.Errors))))
		for _, e := range res.Errors {
			fmt.Fprintf(stdout, "  %s: %s\n", e.Path, e.Message)
		}
	}
	return code
}
