package main

import (
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/lock"
)

// exitCode maps library errors to exit codes.
func exitCode(err error) int {
	switch {
	case err == nil:
		return exitOK
	case errors.Is(err, backup.ErrNotABackup):
		return exitNotBackup
	case errors.Is(err, lock.ErrLocked):
		return exitLocked
	}
	return exitFailed
}

// progressPrinter prints phase changes, warnings and file errors.
func progressPrinter(w io.Writer) func(backup.Event) {
	var mu sync.Mutex
	var phase backup.Phase
	return func(e backup.Event) {
		mu.Lock()
		defer mu.Unlock()
		if e.Kind == backup.EventPhaseStart {
			phase = e.Phase
		}
		if e.Kind == backup.EventWarning && phase == backup.PhaseGuard {
			return
		}
		switch e.Kind {
		case backup.EventPhaseStart:
			fmt.Fprintf(w, "%s...\n", strings.ToUpper(string(e.Phase[:1]))+string(e.Phase[1:]))
		case backup.EventWarning:
			if e.Path != "" {
				fmt.Fprintf(w, "  warning: %s: %s\n", e.Path, e.Message)
			} else {
				fmt.Fprintf(w, "  warning: %s\n", e.Message)
			}
		case backup.EventFileError:
			if e.Err != nil {
				fmt.Fprintf(w, "  error: %s: %s: %v\n", e.Path, e.Message, e.Err)
			} else {
				fmt.Fprintf(w, "  error: %s: %s\n", e.Path, e.Message)
			}
		}
	}
}
