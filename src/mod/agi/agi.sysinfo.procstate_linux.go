//go:build linux

package agi

import "github.com/shirou/gopsutil/v4/process"

// processState is the one letter state ps shows (R S D Z T I L)
func processState(p *process.Process) string {
	st, err := p.Status()
	if err != nil || len(st) == 0 {
		return ""
	}
	return stateLetter(st[0])
}
