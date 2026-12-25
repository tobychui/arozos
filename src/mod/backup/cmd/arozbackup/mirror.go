package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/mirror"
)

func cmdMirror(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	usage := func(w io.Writer) {
		fmt.Fprint(w, `Usage: arozbackup mirror <command> [options] <location>

Commands:
  verify    Check every file of a mirror against its hash list

A mirror or sync backup holds plain files next to the .arozbackup folder:
copy them back with any file manager. ArozOS creates and updates mirrors.
`)
	}
	if len(args) == 0 {
		usage(stderr)
		return exitUsage
	}
	switch args[0] {
	case "verify":
		return cmdMirrorVerify(ctx, args[1:], stdout, stderr)
	case "help", "-h", "-help", "--help":
		usage(stdout)
		return exitOK
	}
	fmt.Fprintf(stderr, "arozbackup: unknown mirror command %q\n\n", args[0])
	usage(stderr)
	return exitUsage
}

func printSettings(w io.Writer, st mirror.Settings) {
	fmt.Fprintf(w, "Mode:          %s\n", st.Mode)
	if st.Mode == mirror.ModeSync {
		del := string(st.Deletion)
		if st.Deletion == mirror.DeleteKeepDays {
			del = fmt.Sprintf("keep for %d days", st.KeepDays)
		}
		fmt.Fprintf(w, "Deleted files: %s\n", del)
		fmt.Fprintf(w, "Changed files: %s\n", st.Overwrite)
	}
	if st.RecycleDays > 0 {
		fmt.Fprintf(w, "Recycle area:  %d days\n", st.RecycleDays)
	} else {
		fmt.Fprintf(w, "Recycle area:  off\n")
	}
	if st.RehashDays > 0 {
		fmt.Fprintf(w, "Rehash:        every %d days\n", st.RehashDays)
	}
	if st.ReadBack {
		fmt.Fprintf(w, "Read back:     on\n")
	}
	if st.Recovery > 0 {
		fmt.Fprintf(w, "Self-repair:   %d%%\n", st.Recovery)
	}
	if len(st.Exclude) > 0 {
		fmt.Fprintf(w, "Exclude:       %s\n", strings.Join(st.Exclude, "  "))
	}
}

// openMirror opens a mirror target, read-only unless writable is set.
func openMirror(ctx context.Context, spec string, writable bool, stderr io.Writer) (*mirror.Target, func(), int) {
	var tg *mirror.Target
	var closeTree func()
	var err error
	open := openLocation
	if writable {
		open = openWritable
	}
	s, oerr := open(ctx, spec, stderr)
	if oerr == nil {
		closeTree = func() { s.Close() }
		var tree backend.Tree
		if tree, err = treeOf(s, spec); err == nil {
			tg, err = mirror.Open(ctx, tree)
		}
	}
	err = firstErr(oerr, err)
	if err != nil {
		if closeTree != nil {
			closeTree()
		}
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return nil, nil, exitCode(err)
	}
	return tg, closeTree, exitOK
}

func firstErr(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func cmdMirrorVerify(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("mirror verify", flag.ContinueOnError)
	fs.SetOutput(stderr)
	mark := fs.Bool("mark", false, "record damaged files so the next backup run copies them again (writes to the location)")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup mirror verify [-mark] [-json] <location>")
		fmt.Fprintln(stderr, "\nReads every file of a mirror and compares it with the hash list the backup runs")
		fmt.Fprintln(stderr, "recorded. Exit code 0 when everything matches, 1 when something does not.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 {
		fs.Usage()
		return exitUsage
	}
	tg, closeTree, code := openMirror(ctx, pos[0], *mark, stderr)
	if tg == nil {
		return code
	}
	defer closeTree()
	opts := cliOptions()
	if !*asJSON {
		opts.Events = progressPrinter(stderr)
	}
	res, err := tg.Verify(ctx, opts, mirror.VerifyOptions{Mark: *mark})
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	code = exitOK
	if !res.Clean() {
		code = exitFailed
	}
	if *asJSON {
		printJSON(stdout, res)
		return code
	}
	if !res.HashList {
		fmt.Fprintln(stdout, "No backup run has finished on this mirror yet, so there is nothing to verify.")
		return exitOK
	}
	fmt.Fprintf(stdout, "Checked %s (%s read): %s match.\n", files(res.Files), formatBytes(res.Bytes), formatCount(res.OK))
	list := func(title string, paths []string, count int64) {
		if count == 0 {
			return
		}
		fmt.Fprintf(stdout, "\n%s (%s):\n", title, formatCount(count))
		for _, p := range paths {
			fmt.Fprintf(stdout, "  %s\n", p)
		}
		if int64(len(paths)) < count {
			fmt.Fprintf(stdout, "  ... and %s more\n", formatCount(count-int64(len(paths))))
		}
	}
	list("Damaged: the content changed although size and time did not", res.Damaged, res.DamagedCount)
	list("Changed outside backup runs", res.Changed, res.ChangedCount)
	list("Missing", res.Missing, res.MissingCount)
	for _, e := range res.Errors {
		fmt.Fprintf(stdout, "  error: %s: %s: %s\n", e.Path, e.Message, e.Err)
	}
	if res.Unhashed > 0 {
		fmt.Fprintf(stdout, "\n%s had no recorded hash and were only checked by size and time.\n", files(res.Unhashed))
	}
	switch {
	case res.Marked > 0:
		fmt.Fprintf(stdout, "\nRecorded %s as damaged: the next backup run copies them again from the source.\n", files(res.Marked))
	case res.DamagedCount > 0:
		fmt.Fprintln(stdout, "\nRun arozbackup repair to repair them, or this again with -mark to have the next")
		fmt.Fprintln(stdout, "backup run copy them from the source.")
	}
	return code
}

// lockWait overrides how long runs wait for competing locks; tests
// shorten it. Zero keeps the library default.
var lockWait time.Duration

// cliOptions are the library options of every command.
func cliOptions() *backup.Options {
	return &backup.Options{LockWait: lockWait}
}
