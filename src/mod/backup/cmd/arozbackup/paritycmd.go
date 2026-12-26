package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/parity"
)

func cmdParity(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	usage := func(w io.Writer) {
		fmt.Fprint(w, `Usage: arozbackup parity <command> [options] <drive>...

Commands:
  status    Show the drives of a parity set and what is not protected yet
  scrub     Read the set and look for damage (writes its findings to the set)
  fix       Bring back missing or damaged files and repair parity
  rebuild   Make a failed drive again on a new, empty drive

Give the folders of the set's drives, data and parity, in any order. A
drive that is not given counts as missing. Only ArozOS creates and syncs a
parity set; these commands never change which files it protects.
`)
	}
	if len(args) == 0 {
		usage(stderr)
		return exitUsage
	}
	switch args[0] {
	case "status":
		return cmdParityStatus(ctx, args[1:], stdout, stderr)
	case "scrub":
		return cmdParityScrub(ctx, args[1:], stdout, stderr)
	case "fix":
		return cmdParityFix(ctx, args[1:], stdout, stderr)
	case "rebuild":
		return cmdParityRebuild(ctx, args[1:], stdout, stderr)
	case "help", "-h", "-help", "--help":
		usage(stdout)
		return exitOK
	}
	fmt.Fprintf(stderr, "arozbackup: unknown parity command %q\n\n", args[0])
	usage(stderr)
	return exitUsage
}

// driveTree is a drive opened from the command line, with the location it
// was given as.
type driveTree struct {
	backend.Tree
	spec string
}

// specOf returns the location a drive of the set was given as.
func specOf(d *parity.Drive) string {
	if t, ok := d.Tree.(*driveTree); ok {
		return t.spec
	}
	return ""
}

// openDrive opens one location as a drive.
func openDrive(ctx context.Context, spec string, writable bool, stderr io.Writer) (*driveTree, func(), error) {
	open := openLocation
	if writable {
		open = openWritable
	}
	s, err := open(ctx, spec, stderr)
	if err != nil {
		return nil, nil, err
	}
	t, err := treeOf(s, spec)
	if err != nil {
		s.Close()
		return nil, nil, err
	}
	return &driveTree{Tree: t, spec: spec}, func() { s.Close() }, nil
}

// openParity opens the drives given and the set they belong to.
func openParity(ctx context.Context, specs []string, writable bool, opts *backup.Options, stderr io.Writer) (*parity.Set, func(), int) {
	var closers []func()
	closeAll := func() {
		for _, c := range closers {
			c()
		}
	}
	var trees []backend.Tree
	for _, spec := range specs {
		t, closeTree, err := openDrive(ctx, spec, writable, stderr)
		if err != nil {
			closeAll()
			fmt.Fprintf(stderr, "arozbackup: %v\n", err)
			return nil, nil, exitCode(err)
		}
		closers = append(closers, closeTree)
		trees = append(trees, t)
	}
	set, err := parity.Open(ctx, opts, trees...)
	if err != nil {
		closeAll()
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return nil, nil, parityExit(err)
	}
	return set, closeAll, exitOK
}

func parityExit(err error) int {
	if errors.Is(err, parity.ErrNotParity) {
		return exitNotBackup
	}
	return exitCode(err)
}

// parityInfo is what info shows of a drive of a parity set.
type parityInfo struct {
	Set          string      `json:"set"`
	Role         parity.Role `json:"role"`
	Number       int         `json:"number"`
	DataDrives   int         `json:"dataDrives"`
	ParityDrives int         `json:"parityDrives"`
	Synced       *time.Time  `json:"synced,omitempty"`
	Files        int64       `json:"files"`
	Bytes        int64       `json:"bytes"`
	Error        string      `json:"error,omitempty"`
}

func readParityInfo(ctx context.Context, s backend.Store, location string) *parityInfo {
	pi := &parityInfo{}
	t, err := treeOf(s, location)
	if err != nil {
		pi.Error = err.Error()
		return pi
	}
	set, err := parity.Open(ctx, cliOptions(), t)
	if err != nil {
		pi.Error = err.Error()
		return pi
	}
	c := set.Content()
	pi.Set = set.ID()
	for _, d := range set.Drives() {
		if d.Role == parity.RoleData {
			pi.DataDrives++
		} else {
			pi.ParityDrives++
		}
		if d.Tree != nil {
			pi.Role, pi.Number = d.Role, d.Index+1
		}
	}
	if st, err := set.Status(ctx); err == nil {
		pi.Files, pi.Bytes = st.Files, st.Bytes
	}
	if !c.Synced.IsZero() {
		synced := c.Synced
		pi.Synced = &synced
	}
	return pi
}

func printParityInfo(w io.Writer, pi *parityInfo) {
	if pi.Error != "" {
		fmt.Fprintf(w, "The parity set cannot be read: %s\n", pi.Error)
		return
	}
	fmt.Fprintf(w, "Drive:      %s drive %d of a set with %s and %s\n", pi.Role, pi.Number,
		plural(pi.DataDrives, "data drive", "data drives"), plural(pi.ParityDrives, "parity drive", "parity drives"))
	fmt.Fprintf(w, "Parity set: %s\n", pi.Set)
	if pi.Synced != nil {
		fmt.Fprintf(w, "Last sync:  %s, %s protected (%s)\n", stamp(*pi.Synced), files(pi.Files), formatBytes(pi.Bytes))
	} else {
		fmt.Fprintln(w, "Last sync:  never")
	}
	fmt.Fprintln(w, "\nSee arozbackup parity status, scrub, fix and rebuild, with every drive of the set.")
}

func cmdParityStatus(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("parity status", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup parity status [-json] <drive>...")
		fmt.Fprintln(stderr, "\nShows the drives of a parity set, the last sync, the files changed since then")
		fmt.Fprintln(stderr, "(not protected until ArozOS syncs again) and the damage the last scrub found.")
		fmt.Fprintln(stderr, "It only reads.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) == 0 {
		fs.Usage()
		return exitUsage
	}
	set, closeAll, code := openParity(ctx, pos, false, cliOptions(), stderr)
	if set == nil {
		return code
	}
	defer closeAll()
	st, err := set.Status(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	if *asJSON {
		printJSON(stdout, st)
		return exitOK
	}
	fmt.Fprintf(stdout, "Parity set:  %s\n", st.Set)
	if l := set.Label(); l != "" {
		fmt.Fprintf(stdout, "Label:       %s\n", l)
	}
	if st.Synced.IsZero() {
		fmt.Fprintln(stdout, "Last sync:   never")
	} else {
		fmt.Fprintf(stdout, "Last sync:   %s\n", stamp(st.Synced))
	}
	fmt.Fprintf(stdout, "Protected:   %s, %s\n", files(st.Files), formatBytes(st.Bytes))
	fmt.Fprintf(stdout, "Block size:  %s\n", formatBytes(int64(st.BlockSize)))
	if st.Scrubbed.IsZero() {
		fmt.Fprintln(stdout, "Last scrub:  no full round yet")
	} else {
		fmt.Fprintf(stdout, "Last scrub:  full round ended %s\n", stamp(st.Scrubbed))
	}
	fmt.Fprintln(stdout, "\nDrives:")
	missing := 0
	drives := set.Drives()
	for i, d := range st.Drives {
		state := "connected"
		switch {
		case !d.Present:
			state = "missing"
			missing++
		case d.Unfinished:
			state = "connected, its rebuild has not finished"
		case d.Unreadable != "":
			state = "cannot be read: " + d.Unreadable
		case d.OldContent:
			state = "connected, content file out of date"
		}
		n := fmt.Sprintf("%s %d", d.Role, d.Index+1)
		if d.Label != "" {
			n += fmt.Sprintf(" %q", d.Label)
		}
		extra := ""
		if d.Role == parity.RoleData {
			extra = fmt.Sprintf(", %s, %s", files(d.Files), formatBytes(d.Bytes))
		}
		if i < len(drives) && d.Present {
			extra += "  " + specOf(drives[i])
		}
		fmt.Fprintf(stdout, "  %-24s %s%s\n", n, state, extra)
	}
	if ch := st.Added + st.Changed + st.Removed; ch > 0 {
		fmt.Fprintf(stdout, "\nNot protected until the next sync: %d added, %d changed, %d removed (%s).\n",
			st.Added, st.Changed, st.Removed, formatBytes(st.ChangedBytes))
	}
	if st.Dirty > 0 {
		fmt.Fprintf(stdout, "Stripes without valid parity: %s; the next sync computes them.\n", formatCount(st.Dirty))
	}
	if st.Bad > 0 {
		fmt.Fprintf(stdout, "\nDamaged blocks found by a scrub: %s. Run arozbackup parity fix to repair them.\n", formatCount(st.Bad))
	}
	if missing > 0 {
		fmt.Fprintf(stdout, "\n%s missing: give every drive of the set, or run arozbackup parity rebuild\n", plural(missing, "drive is", "drives are"))
		fmt.Fprintln(stdout, "to make a failed one again on a new drive.")
	}
	return exitOK
}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + many
}

func cmdParityScrub(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("parity scrub", flag.ContinueOnError)
	fs.SetOutput(stderr)
	share := fs.Float64("share", 1, "part of the set to read, from where the last scrub stopped (0.1 is a tenth)")
	repair := fs.Bool("repair", false, "repair what the scrub finds")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup parity scrub [-share n] [-repair] [-json] <drive>...")
		fmt.Fprintln(stderr, "\nReads every parity block and every block of the protected files and checks them")
		fmt.Fprintln(stderr, "against their sums and against each other. Every drive of the set is needed.")
		fmt.Fprintln(stderr, "Writes its progress and findings to the parity drives, so a later fix knows")
		fmt.Fprintln(stderr, "what to repair. Exit code 1 when damage was found and not repaired.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) == 0 || *share <= 0 || *share > 1 {
		fs.Usage()
		return exitUsage
	}
	set, closeAll, code := openParity(ctx, pos, true, runOptions(*asJSON, stderr), stderr)
	if set == nil {
		return code
	}
	defer closeAll()
	res, err := set.Scrub(ctx, parity.ScrubOptions{Share: *share, Repair: *repair})
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	code = exitOK
	if len(res.Damage) > 0 {
		code = exitFailed
		if res.Fixed != nil {
			code = fixExit(res.Fixed)
		}
	}
	if *asJSON {
		printJSON(stdout, res)
		return code
	}
	fmt.Fprintf(stdout, "Read %s (%s).\n", stripes(res.Stripes), formatBytes(res.Bytes))
	if res.Skipped > 0 {
		fmt.Fprintf(stdout, "%s could not be checked completely: they hold files changed since the last sync.\n", stripes(res.Skipped))
	}
	if res.RoundDone {
		fmt.Fprintln(stdout, "This scrub reached the end of the set: every stripe has been read this round.")
	}
	if len(res.Damage) == 0 {
		fmt.Fprintln(stdout, "No damage found.")
		return code
	}
	fmt.Fprintln(stdout, "\nDamage found:")
	for _, d := range res.Damage {
		if d.Parity {
			fmt.Fprintf(stdout, "  parity drive %d: %s\n", d.File.Drive+1, blocks(d.Blocks))
		} else {
			fmt.Fprintf(stdout, "  data drive %d: %s: %s\n", d.File.Drive+1, d.File.Path, blocks(d.Blocks))
		}
	}
	if res.Fixed != nil {
		fmt.Fprintln(stdout)
		printFix(stdout, res.Fixed)
	} else {
		fmt.Fprintln(stdout, "\nRun arozbackup parity fix to repair it.")
	}
	return code
}

// runOptions are the options of a command that reports progress, unless
// it prints JSON.
func runOptions(asJSON bool, stderr io.Writer) *backup.Options {
	opts := cliOptions()
	if !asJSON {
		opts.Events = progressPrinter(stderr)
	}
	return opts
}

func stripes(n int64) string {
	if n == 1 {
		return "1 stripe"
	}
	return formatCount(n) + " stripes"
}

func blocks(n int64) string {
	if n == 1 {
		return "1 damaged block"
	}
	return formatCount(n) + " damaged blocks"
}

// fixExit is the exit code of a fix: 5 when some files could not be
// brought back.
func fixExit(r *parity.FixResult) int {
	if len(r.Unrecoverable) > 0 || r.ParityLost > 0 {
		return exitPartial
	}
	return exitOK
}

func printFix(w io.Writer, r *parity.FixResult) {
	list := func(title string, refs []parity.FileRef) {
		if len(refs) == 0 {
			return
		}
		fmt.Fprintf(w, "%s (%s):\n", title, formatCount(int64(len(refs))))
		for i, ref := range refs {
			if i == 20 {
				fmt.Fprintf(w, "  ... and %s more\n", formatCount(int64(len(refs)-i)))
				break
			}
			fmt.Fprintf(w, "  data drive %d: %s\n", ref.Drive+1, ref.Path)
		}
	}
	if r.Checked > 0 {
		fmt.Fprintf(w, "Checked %s.\n", files(int64(r.Checked)))
	}
	list("Repaired", r.Repaired)
	if len(r.Unrecoverable) > 0 {
		fmt.Fprintf(w, "Could not be repaired (%s):\n", formatCount(int64(len(r.Unrecoverable))))
		for _, l := range r.Unrecoverable {
			fmt.Fprintf(w, "  data drive %d: %s: %s\n", l.Drive+1, l.Path, l.Reason)
		}
	}
	list("Changed since the last sync, left as they are", r.Changed)
	list("Not protected: they changed since the last sync was read, or no longer match it", r.Unprotected)
	if r.ParityRepaired > 0 {
		fmt.Fprintf(w, "Parity blocks written: %s.\n", formatCount(r.ParityRepaired))
	}
	if r.ParityLost > 0 {
		fmt.Fprintf(w, "Parity blocks that could not be computed: %s; the next sync computes them.\n", formatCount(r.ParityLost))
	}
	if len(r.Repaired)+len(r.Unrecoverable)+len(r.Changed)+len(r.Unprotected) == 0 && r.ParityRepaired+r.ParityLost == 0 {
		fmt.Fprintln(w, "Nothing to repair.")
	}
}

// pathList is a flag that may be given more than once.
type pathList []string

func (p *pathList) String() string { return strings.Join(*p, ", ") }

func (p *pathList) Set(v string) error {
	*p = append(*p, strings.TrimPrefix(strings.ReplaceAll(v, "\\", "/"), "/"))
	return nil
}

func cmdParityFix(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("parity fix", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var paths pathList
	fs.Var(&paths, "path", "fix only this file, given from the root of its drive (repeatable)")
	full := fs.Bool("full", false, "read everything first and repair whatever does not match")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup parity fix [-full] [-path file]... [-json] <drive>...")
		fmt.Fprintln(stderr, "\nBrings back files that are missing from the data drives given, repairs the")
		fmt.Fprintln(stderr, "damage the last scrub found, and with -path checks and repairs those files.")
		fmt.Fprintln(stderr, "Files changed since the last sync are never touched. Writes to the drives.")
		fmt.Fprintln(stderr, "Exit code 5 when some files could not be brought back.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) == 0 {
		fs.Usage()
		return exitUsage
	}
	set, closeAll, code := openParity(ctx, pos, true, runOptions(*asJSON, stderr), stderr)
	if set == nil {
		return code
	}
	defer closeAll()
	res, err := set.Fix(ctx, parity.FixOptions{Paths: paths, Full: *full})
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	code = fixExit(res)
	if *asJSON {
		printJSON(stdout, res)
		return code
	}
	printFix(stdout, res)
	return code
}

func cmdParityRebuild(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("parity rebuild", flag.ContinueOnError)
	fs.SetOutput(stderr)
	data := fs.Int("data", 0, "number of the data drive to rebuild")
	par := fs.Int("parity", 0, "number of the parity drive to rebuild")
	to := fs.String("to", "", "the new drive: an empty folder, or one an interrupted rebuild left")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup parity rebuild (-data n | -parity n) -to <new drive> [-json] <drive>...")
		fmt.Fprintln(stderr, "\nMakes a failed drive of the set again on a new drive, from the drives given:")
		fmt.Fprintln(stderr, "a data drive's files from the other data drives and the parity, or a parity")
		fmt.Fprintln(stderr, "drive from every data drive. Drive numbers are those parity status shows.")
		fmt.Fprintln(stderr, "Writes to the new drive and the lock files of the others; run it again to")
		fmt.Fprintln(stderr, "go on after an interruption. Exit code 5 when some files could not be made again.")
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) == 0 || *to == "" || (*data > 0) == (*par > 0) || *data < 0 || *par < 0 {
		fs.Usage()
		return exitUsage
	}
	ro := parity.RebuildOptions{Role: parity.RoleData, Index: *data - 1}
	if *par > 0 {
		ro = parity.RebuildOptions{Role: parity.RoleParity, Index: *par - 1}
	}
	set, closeAll, code := openParity(ctx, pos, true, runOptions(*asJSON, stderr), stderr)
	if set == nil {
		return code
	}
	defer closeAll()
	dest, closeDest, err := openDrive(ctx, *to, true, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	defer closeDest()
	ro.To = dest
	res, err := set.Rebuild(ctx, ro)
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitCode(err)
	}
	code = fixExit(res)
	if *asJSON {
		printJSON(stdout, res)
		return code
	}
	printFix(stdout, res)
	if code == exitOK {
		fmt.Fprintf(stdout, "\n%s is now %s %d of the set.\n", *to, ro.Role, ro.Index+1)
	}
	return code
}
