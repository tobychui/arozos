//go:build !windows

package agi

import "github.com/shirou/gopsutil/v4/load"

// loadAverage is the 1, 5 and 15 minute load average, nil when unknown
func loadAverage() []float64 {
	a, err := load.Avg()
	if err != nil || a == nil {
		return nil
	}
	return []float64{a.Load1, a.Load5, a.Load15}
}
