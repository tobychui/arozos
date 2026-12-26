// Command arozbackup inspects, verifies, repairs and restores backups made
// by the ArozOS Backup Center, on any machine and without a server. It does
// not make backups: ArozOS does.
//
// Every command that only reads opens the backup read-only, so pointing the
// tool at a backup cannot change it. The few that write to the backup
// location (repair, mirror verify -mark, parity scrub, fix and rebuild,
// unlock, key passwd and key recovery) say so in their help.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
)

// Exit codes.
const (
	exitOK        = 0 // success
	exitFailed    = 1 // the command failed
	exitUsage     = 2 // wrong command line
	exitNotBackup = 3 // the location holds no backup
	exitLocked    = 4 // another run holds the location
	exitPartial   = 5 // done, but some files could not be handled
)

// version is set at build time with -ldflags "-X main.version=..."; when
// empty, the library version is shown.
var version = ""

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// command is one subcommand.
type command struct {
	name    string
	summary string
	run     func(ctx context.Context, args []string, stdout, stderr io.Writer) int
}

func commands() []command {
	return []command{
		{"info", "Show what backup a location holds", cmdInfo},
		{"snapshots", "List the snapshots of a versioned backup", cmdSnapshots},
		{"ls", "List the files of a snapshot", cmdLs},
		{"find", "Find files by name in every snapshot", cmdFind},
		{"cat", "Write one file of a snapshot to standard output", cmdCat},
		{"diff", "Show what changed between two snapshots", cmdDiff},
		{"restore", "Restore a snapshot, or part of it, into a folder", cmdRestore},
		{"serve", "Browse the snapshots in a web browser or as a WebDAV drive", cmdServe},
		{"check", "Look for damage in a versioned backup", cmdCheck},
		{"repair", "Repair damage, from recovery records or a second copy", cmdRepair},
		{"key", "Change the passphrase or recovery kit of an encrypted backup", cmdKey},
		{"mirror", "Check a mirror or sync backup", cmdMirror},
		{"parity", "Check, fix and rebuild the drives of a parity set", cmdParity},
		{"recycle", "List and restore files a run replaced or removed", cmdRecycle},
		{"unlock", "Remove run locks a crashed run left behind", cmdUnlock},
		{"version", "Show the version of this tool", cmdVersion},
	}
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return exitUsage
	}
	switch args[0] {
	case "help", "-h", "-help", "--help":
		usage(stdout)
		return exitOK
	case "-version", "--version":
		return cmdVersion(ctx, nil, stdout, stderr)
	}
	for _, c := range commands() {
		if c.name == args[0] {
			return c.run(ctx, args[1:], stdout, stderr)
		}
	}
	fmt.Fprintf(stderr, "arozbackup: unknown command %q\n\n", args[0])
	usage(stderr)
	return exitUsage
}

func usage(w io.Writer) {
	fmt.Fprint(w, `arozbackup inspects, verifies, repairs and restores backups made by the
ArozOS Backup Center. It needs no server, and never makes backups itself.

Usage:
  arozbackup <command> [options] [arguments]

Commands:
`)
	for _, c := range commands() {
		fmt.Fprintf(w, "  %-10s %s\n", c.name, c.summary)
	}
	fmt.Fprint(w, `  help       Show this help

`+locationHelp+`
Run "arozbackup <command> -h" for the options of a command.

Exit codes: 0 success, 1 failure, 2 wrong usage, 3 no backup at the location,
4 location in use by a backup run, 5 done with some files not handled.
`)
}
