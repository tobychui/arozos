//go:build windows

package agi

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// processTable reads the parent, thread count and program name of every
// process from one Toolhelp snapshot; gopsutil would take a snapshot per
// process, and cannot open protected ones for their name
func processTable() map[int32]procTableEntry {
	h, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(h)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	out := map[int32]procTableEntry{}
	for err = windows.Process32First(h, &e); err == nil; err = windows.Process32Next(h, &e) {
		out[int32(e.ProcessID)] = procTableEntry{ppid: int32(e.ParentProcessID), threads: int32(e.Threads), name: windows.UTF16ToString(e.ExeFile[:])}
	}
	return out
}
