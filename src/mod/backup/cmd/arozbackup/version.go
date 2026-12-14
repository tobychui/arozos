package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"runtime"
	"runtime/debug"

	"imuslab.com/arozos/mod/backup"
)

func displayVersion() string {
	if version != "" {
		return version
	}
	return backup.Version
}

func cmdVersion(_ context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return exitOK
		}
		return exitUsage
	}
	fmt.Fprintf(stdout, "arozbackup %s\n", displayVersion())
	fmt.Fprintf(stdout, "format     writes and reads version %d\n", backup.FormatVersion)
	fmt.Fprintf(stdout, "go         %s %s/%s\n", runtime.Version(), runtime.GOOS, runtime.GOARCH)
	if info, ok := debug.ReadBuildInfo(); ok {
		var rev, modified string
		for _, s := range info.Settings {
			switch s.Key {
			case "vcs.revision":
				rev = s.Value
			case "vcs.modified":
				if s.Value == "true" {
					modified = " (modified)"
				}
			}
		}
		if rev != "" {
			if len(rev) > 12 {
				rev = rev[:12]
			}
			fmt.Fprintf(stdout, "commit     %s%s\n", rev, modified)
		}
	}
	return exitOK
}
