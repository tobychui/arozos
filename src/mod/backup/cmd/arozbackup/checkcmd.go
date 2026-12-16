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

func cmdCheck(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	fs.SetOutput(stderr)
	readData := fs.Float64("read-data", 0, "also read this `share` (0 to 1) of the stored data in full, picked at random")
	readAll := fs.Bool("read-all", false, "read all stored data in full (same as -read-data 1)")
	noKey := fs.Bool("no-key", false, "check an encrypted backup without its key: only that stored objects match their names")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup check [options] <location>")
		fmt.Fprintln(stderr, "\nLooks for damage in a versioned backup: every snapshot and folder list is")
		fmt.Fprintln(stderr, "read, and with -read-data the stored files themselves. Nothing is changed:")
		fmt.Fprintln(stderr, "see arozbackup repair for that. Exits with 1 when damage is found.")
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
	if len(pos) != 1 || *readData < 0 || *readData > 1 {
		fs.Usage()
		return exitUsage
	}
	if *noKey {
		sf = nil
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	if !*asJSON {
		fmt.Fprintln(stderr, "Checking...")
	}
	c, err := r.Check(ctx, &backup.Options{}, repo.CheckOptions{ReadData: *readData})
	if err != nil {
		if errors.Is(err, repo.ErrLocked) {
			err = errors.New("this backup is encrypted: give its passphrase or recovery kit, or use -no-key")
		}
		return fail(stderr, err)
	}
	code := exitOK
	if !c.Clean() {
		code = exitFailed
	}
	if *asJSON {
		if err := printJSON(stdout, map[string]*repo.CheckResult{"check": c}); err != nil {
			return fail(stderr, err)
		}
		return code
	}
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
	if ri := c.Recovery; ri != nil {
		fmt.Fprintf(stdout, "Recovery records (%s) cover %s packs.\n", formatBytes(ri.Bytes), formatCount(int64(ri.Covered)))
		if ri.Uncovered > 0 {
			fmt.Fprintf(stdout, "%s packs are not covered.\n", formatCount(int64(ri.Uncovered)))
		}
		list("Damaged recovery records", ri.Damaged)
	}
	if c.MissingBlobs > 0 {
		fmt.Fprintf(stdout, "%s pieces of data named by folder lists are in no index.\n", formatCount(int64(c.MissingBlobs)))
	}
	if c.UnusedPacks > 0 {
		fmt.Fprintf(stdout, "%s packs are in no index: an interrupted run left them, and the next clean-up removes them.\n", formatCount(int64(c.UnusedPacks)))
	}
	if c.Clean() {
		fmt.Fprintln(stdout, "No damage found.")
	} else {
		fmt.Fprintln(stdout, "Damage found. Run arozbackup repair to repair what can be repaired and to see")
		fmt.Fprintln(stdout, "which files are affected. Everything else still restores.")
	}
	return code
}
