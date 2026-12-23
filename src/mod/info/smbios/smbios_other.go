//go:build !linux && !windows

package smbios

func readTable() ([]byte, error) { return nil, ErrUnavailable }
