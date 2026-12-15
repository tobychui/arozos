package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/repo"
)

// checkOutput is the JSON form of "arozbackup check -json".
type checkOutput struct {
	Repair *repo.RebuildResult `json:"repair,omitempty"`
	Check  *repo.CheckResult   `json:"check"`
}

func cmdCheck(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	fs.SetOutput(stderr)
	readData := fs.Float64("read-data", 0, "also read this `share` (0 to 1) of the stored data in full, picked at random")
	readAll := fs.Bool("read-all", false, "read all stored data in full (same as -read-data 1)")
	noKey := fs.Bool("no-key", false, "check an encrypted backup without its key: only that stored objects match their names")
	repair := fs.Bool("repair", false, "rebuild the index from the stored data first; this writes to the backup")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup check [options] <location>")
		fmt.Fprintln(stderr, "\nLooks for damage in a versioned backup: every snapshot and folder list is")
		fmt.Fprintln(stderr, "read, and with -read-data the stored files themselves. Nothing is changed")
		fmt.Fprintln(stderr, "unless -repair is given. Exits with 1 when damage is found.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if *readAll {
		*readData = 1
	}
	if len(pos) != 1 || *readData < 0 || *readData > 1 || (*noKey && *repair) {
		fs.Usage()
		return exitUsage
	}
	location := pos[0]
	keyFlags := sf
	if *noKey {
		keyFlags = nil
	}
	var out checkOutput
	var r *repo.Repository
	if *repair {
		tree, err := openWritable(ctx, location, stderr)
		if err != nil {
			return fail(stderr, err)
		}
		defer tree.Close()
		if r, err = openRepoIn(ctx, tree, location, keyFlags, stderr); err != nil {
			return fail(stderr, err)
		}
		opts := &backup.Options{}
		if !*asJSON {
			fmt.Fprintln(stderr, "Rebuilding the index...")
		}
		if out.Repair, err = r.RebuildIndex(ctx, opts); err != nil {
			return fail(stderr, err)
		}
	} else {
		tree, err := openLocation(ctx, location, stderr)
		if err != nil {
			return fail(stderr, err)
		}
		defer tree.Close()
		if r, err = openRepoIn(ctx, tree, location, keyFlags, stderr); err != nil {
			return fail(stderr, err)
		}
	}
	opts := &backup.Options{}
	if !*asJSON {
		fmt.Fprintln(stderr, "Checking...")
	}
	out.Check, err = r.Check(ctx, opts, repo.CheckOptions{ReadData: *readData})
	if err != nil {
		if errors.Is(err, repo.ErrLocked) {
			err = errors.New("this backup is encrypted: give its passphrase or recovery kit, or use -no-key")
		}
		return fail(stderr, err)
	}
	code := exitOK
	if !out.Check.Clean() {
		code = exitFailed
	}
	if *asJSON {
		if err := printJSON(stdout, out); err != nil {
			return fail(stderr, err)
		}
		return code
	}
	if rr := out.Repair; rr != nil {
		fmt.Fprintf(stdout, "Rebuilt the index: %s packs, %s blobs.\n", formatCount(int64(rr.Packs)), formatCount(int64(rr.Blobs)))
		for _, d := range rr.Damaged {
			fmt.Fprintf(stdout, "  damaged pack left as it is: %s\n", d)
		}
	}
	c := out.Check
	if c.Structural {
		fmt.Fprintf(stdout, "Checked %s snapshots, %s folders and %s blobs in %s packs.\n",
			formatCount(int64(c.Snapshots)), formatCount(int64(c.Trees)), formatCount(int64(c.Blobs)), formatCount(int64(c.Packs)))
	} else {
		fmt.Fprintf(stdout, "Checked the names of %s packs without the key.\n", formatCount(int64(c.Packs)))
	}
	if c.PacksRead > 0 {
		fmt.Fprintf(stdout, "Read %s packs (%s) in full.\n", formatCount(int64(c.PacksRead)), formatBytes(c.BytesRead))
	}
	list := func(title string, items []string) {
		if len(items) == 0 {
			return
		}
		fmt.Fprintf(stdout, "%s:\n", title)
		for _, it := range items {
			fmt.Fprintf(stdout, "  %s\n", it)
		}
	}
	list("Snapshots that cannot be read in full", c.DamagedSnapshots)
	list("Missing packs", c.MissingPacks)
	list("Damaged packs", c.DamagedPacks)
	list("Damaged files", c.DamagedObjects)
	list("Other problems", c.Errors)
	if c.MissingBlobs > 0 {
		fmt.Fprintf(stdout, "%s pieces of data named by folder lists are in no index.\n", formatCount(int64(c.MissingBlobs)))
	}
	if c.UnusedPacks > 0 {
		fmt.Fprintf(stdout, "%s packs are in no index: an interrupted run left them, and the next clean-up removes them.\n", formatCount(int64(c.UnusedPacks)))
	}
	if c.Clean() {
		fmt.Fprintln(stdout, "No damage found.")
	} else {
		fmt.Fprintln(stdout, "Damage found. Restore what you need from the snapshots that still read, and")
		fmt.Fprintln(stdout, "if an index file is damaged, run this check again with -repair.")
	}
	return code
}
