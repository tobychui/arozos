package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/mirror"
)

func cmdRecycle(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	usage := func(w io.Writer) {
		fmt.Fprint(w, `Usage: arozbackup recycle <command> [options] <location> ...

Commands:
  list     List the runs whose replaced or removed files are kept, or the files of one run
  restore  Copy files of one run out of the recycle area into a folder
`)
	}
	if len(args) == 0 {
		usage(stderr)
		return exitUsage
	}
	switch args[0] {
	case "list", "ls":
		return cmdRecycleList(ctx, args[1:], stdout, stderr)
	case "restore":
		return cmdRecycleRestore(ctx, args[1:], stdout, stderr)
	case "help", "-h", "-help", "--help":
		usage(stdout)
		return exitOK
	}
	fmt.Fprintf(stderr, "arozbackup: unknown recycle command %q\n\n", args[0])
	usage(stderr)
	return exitUsage
}

func cmdRecycleList(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("recycle list", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the list as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup recycle list [-json] <location> [run]")
		fmt.Fprintln(stderr, "\nWithout a run, lists the runs that replaced or removed files. With a run id,")
		fmt.Fprintln(stderr, "lists the files that run set aside, under their original paths.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) < 1 || len(pos) > 2 {
		fs.Usage()
		return exitUsage
	}
	tg, closeTree, code := openMirror(ctx, pos[0], false, stderr)
	if tg == nil {
		return code
	}
	defer closeTree()

	if len(pos) == 1 {
		runs, err := tg.RecycleRuns(ctx)
		if err != nil {
			fmt.Fprintf(stderr, "arozbackup: %v\n", err)
			return exitFailed
		}
		if *asJSON {
			if runs == nil {
				runs = []mirror.RecycleRun{}
			}
			printJSON(stdout, runs)
			return exitOK
		}
		if len(runs) == 0 {
			fmt.Fprintln(stdout, "The recycle area is empty.")
			return exitOK
		}
		fmt.Fprintf(stdout, "%-24s  %-19s  %9s  %10s  %s\n", "RUN", "TIME", "FILES", "SIZE", "EMPTIED AFTER")
		for _, r := range runs {
			fmt.Fprintf(stdout, "%-24s  %-19s  %9s  %10s  %s\n", r.Run, r.Time.Local().Format("2006-01-02 15:04:05"),
				formatCount(r.Files), formatBytes(r.Bytes), r.Expires.Local().Format("2006-01-02 15:04"))
		}
		return exitOK
	}

	type file struct {
		Path    string    `json:"path"`
		Size    int64     `json:"size"`
		ModTime time.Time `json:"modTime"`
	}
	files := []file{}
	err = tg.RecycleFiles(ctx, pos[1], func(info backend.Info) error {
		files = append(files, file{Path: info.Name, Size: info.Size, ModTime: info.ModTime})
		return nil
	})
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	if *asJSON {
		printJSON(stdout, files)
		return exitOK
	}
	for _, f := range files {
		fmt.Fprintf(stdout, "%10s  %s  %s\n", formatBytes(f.Size), f.ModTime.Local().Format("2006-01-02 15:04"), f.Path)
	}
	return exitOK
}

func cmdRecycleRestore(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("recycle restore", flag.ContinueOnError)
	fs.SetOutput(stderr)
	to := fs.String("to", "", "the folder to restore into (created if missing); required")
	overwrite := fs.Bool("overwrite", false, "replace files that already exist in the folder")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup recycle restore -to <folder> [-overwrite] [-json] <location> <run> [path...]")
		fmt.Fprintln(stderr, "\nCopies the files a run replaced or removed into a folder, under their original paths.")
		fmt.Fprintln(stderr, "Give paths to restore only those files or folders. The recycle area is not changed.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) < 2 || *to == "" {
		fs.Usage()
		return exitUsage
	}
	tg, closeTree, code := openMirror(ctx, pos[0], false, stderr)
	if tg == nil {
		return code
	}
	defer closeTree()
	if err := os.MkdirAll(*to, 0o755); err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	dst, err := local.OpenWith(*to, local.Options{FileMode: 0o644, DirMode: 0o755})
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	defer dst.Close()
	opts := cliOptions()
	if !*asJSON {
		opts.Events = progressPrinter(stderr)
	}
	res, err := tg.RecycleRestore(ctx, pos[1], dst, mirror.RestoreOptions{Paths: pos[2:], Overwrite: *overwrite}, opts)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	code = exitOK
	if len(res.Errors) > 0 {
		code = exitPartial
	}
	if *asJSON {
		printJSON(stdout, res)
		return code
	}
	fmt.Fprintf(stdout, "Restored %s (%s) into %s.\n", files(res.Restored), formatBytes(res.Bytes), *to)
	if res.Skipped > 0 {
		fmt.Fprintf(stdout, "Skipped %s that already existed there (use -overwrite to replace them).\n", files(res.Skipped))
	}
	for _, e := range res.Errors {
		fmt.Fprintf(stdout, "  error: %s: %s: %s\n", e.Path, e.Message, e.Err)
	}
	return code
}

func cmdUnlock(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("unlock", flag.ContinueOnError)
	fs.SetOutput(stderr)
	all := fs.Bool("all", false, "also remove locks that have not expired (only when you are sure no run is using the location)")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup unlock [-all] <location>")
		fmt.Fprintln(stderr, "\nRemoves expired run locks, which a crashed run can leave behind for up to 10 minutes.")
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
	tree, err := openWritable(ctx, pos[0], stderr)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	defer tree.Close()
	locks, err := lock.List(ctx, tree)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	now := time.Now()
	for _, l := range locks {
		state := "expired"
		if now.Before(l.Expires) {
			state = "active"
		}
		fmt.Fprintf(stdout, "%s lock: %s on %s (process %d) since %s\n", state, l.Op, l.Host, l.PID, l.Started.Local().Format("2006-01-02 15:04:05"))
	}
	n, err := lock.Break(ctx, tree, now, *all)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitFailed
	}
	fmt.Fprintf(stdout, "Removed %d of %d locks.\n", n, len(locks))
	if n < len(locks) {
		fmt.Fprintln(stdout, "Active locks were kept; use -all only if no run is using the location.")
	}
	return exitOK
}
