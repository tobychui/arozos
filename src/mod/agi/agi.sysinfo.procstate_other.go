//go:build !linux

package agi

import "github.com/shirou/gopsutil/v4/process"

// processState is unknown here: on macOS and the BSDs gopsutil runs ps for
// it, and Windows has no such state
func processState(p *process.Process) string {
	return ""
}
