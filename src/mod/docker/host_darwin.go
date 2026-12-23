//go:build darwin

package docker

import (
	"encoding/binary"

	"golang.org/x/sys/unix"
)

// hostLoadAvg reads the 1/5/15-minute load averages from the kernel
func hostLoadAvg() (float64, float64, float64, bool) {
	raw, err := unix.SysctlRaw("vm.loadavg")
	if err != nil {
		return 0, 0, 0, false
	}
	return parseLoadAvg(raw)
}

// parseLoadAvg reads a struct loadavg: three 32 bit fixed point numbers, then
// their scale as a long, aligned to 8 bytes. Every Mac is little endian.
func parseLoadAvg(raw []byte) (float64, float64, float64, bool) {
	if len(raw) < 24 {
		return 0, 0, 0, false
	}
	scale := float64(binary.LittleEndian.Uint64(raw[16:]))
	if scale == 0 {
		return 0, 0, 0, false
	}
	load := func(i int) float64 {
		return float64(binary.LittleEndian.Uint32(raw[i*4:])) / scale
	}
	return load(0), load(1), load(2), true
}
