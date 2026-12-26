//go:build !linux && !windows && !darwin

package smbios

func readTable() ([]byte, error) { return nil, ErrUnavailable }
