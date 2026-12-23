//go:build !darwin

package smbios

// Read asks the firmware of this computer
func Read() (*Info, error) {
	table, err := readTable()
	if err != nil {
		return nil, err
	}
	return Parse(table), nil
}
