//go:build darwin

package smbios

import (
	"errors"

	"imuslab.com/arozos/mod/info/macinfo"
)

// Read asks the firmware of this computer
func Read() (*Info, error) {
	host, err := macinfo.Open()
	if err != nil {
		return nil, errors.Join(ErrUnavailable, err)
	}
	return readMac(host)
}
