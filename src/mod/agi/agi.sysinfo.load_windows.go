//go:build windows

package agi

// loadAverage is nil: Windows has no load average, and gopsutil's estimate
// keeps a goroutine sampling forever once asked
func loadAverage() []float64 {
	return nil
}
