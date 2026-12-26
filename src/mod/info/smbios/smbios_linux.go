//go:build linux

package smbios

import (
	"errors"
	"os"
)

// readTable needs root: the kernel keeps serial numbers from other users
func readTable() ([]byte, error) {
	b, err := os.ReadFile("/sys/firmware/dmi/tables/DMI")
	if err != nil {
		return nil, errors.Join(ErrUnavailable, err)
	}
	return b, nil
}
