//go:build windows

package smbios

import (
	"encoding/binary"
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetSystemFirmwareTable = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetSystemFirmwareTable")

const providerRSMB = 0x52534D42 //"RSMB", the raw SMBIOS tables

// readTable needs no administrator rights
func readTable() ([]byte, error) {
	if err := procGetSystemFirmwareTable.Find(); err != nil {
		return nil, errors.Join(ErrUnavailable, err)
	}
	size, _, err := procGetSystemFirmwareTable.Call(providerRSMB, 0, 0, 0)
	if size < 8 || size > 1<<22 {
		return nil, errors.Join(ErrUnavailable, err)
	}
	buf := make([]byte, size)
	n, _, err := procGetSystemFirmwareTable.Call(providerRSMB, 0, uintptr(unsafe.Pointer(&buf[0])), size)
	if n < 8 || int(n) > len(buf) {
		return nil, errors.Join(ErrUnavailable, err)
	}
	//RawSMBIOSData: four version bytes, the length, then the table
	table := buf[8:n]
	if length := int(binary.LittleEndian.Uint32(buf[4:])); length >= 0 && length < len(table) {
		table = table[:length]
	}
	return table, nil
}
