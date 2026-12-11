//go:build !windows

package agi

// processTable is nil: reading each process on its own is cheap here
func processTable() map[int32]procTableEntry {
	return nil
}
