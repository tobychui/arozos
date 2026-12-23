package smbios

import (
	"encoding/binary"
	"errors"
	"strings"
)

/*
	SMBIOS

	Reads the tables the firmware leaves for the operating system: who made
	the computer and its main board, the firmware version, and every memory
	slot with the module in it. Windows hands them out through
	GetSystemFirmwareTable; Linux shows them in /sys/firmware/dmi/tables, to
	root only. Boards without them (most ARM ones) return ErrUnavailable.

	Parse takes whatever the firmware wrote, so it checks every length.
*/

// ErrUnavailable is returned when the firmware tables cannot be read
var ErrUnavailable = errors.New("smbios: tables not available")

// Info is what the tables say about the computer
type Info struct {
	BIOS   BIOS           `json:"bios"`
	System Product        `json:"system"`
	Board  Product        `json:"board"`
	Memory []MemoryModule `json:"memory"` //every slot, empty ones included
}

// BIOS is the firmware of the main board
type BIOS struct {
	Vendor  string `json:"vendor"`
	Version string `json:"version"`
	Date    string `json:"date"`
}

// Product is a computer or main board
type Product struct {
	Manufacturer string `json:"manufacturer"`
	Name         string `json:"name"`
	Version      string `json:"version"`
}

// MemoryModule is one memory slot. Size is 0 for an empty slot.
type MemoryModule struct {
	Slot         string `json:"slot"` //e.g. DIMM 0
	Bank         string `json:"bank"` //e.g. P0 CHANNEL A
	Size         uint64 `json:"size"` //bytes
	Type         string `json:"type"` //e.g. DDR4
	FormFactor   string `json:"formFactor"`
	Speed        uint32 `json:"speed"`      //rated speed in MT/s
	Configured   uint32 `json:"configured"` //speed it runs at in MT/s, 0 when unknown
	Manufacturer string `json:"manufacturer"`
	PartNumber   string `json:"partNumber"`
	Serial       string `json:"serial"`
}

// Read asks the firmware of this computer
func Read() (*Info, error) {
	table, err := readTable()
	if err != nil {
		return nil, err
	}
	return Parse(table), nil
}

const (
	typeBIOS         = 0
	typeSystem       = 1
	typeBoard        = 2
	typeMemoryDevice = 17
	typeEnd          = 127
)

// structure is one SMBIOS structure: its formatted part, header included,
// and its strings
type structure struct {
	kind    byte
	data    []byte
	strings []string
}

func (s structure) byteAt(at int) byte {
	if at >= len(s.data) {
		return 0
	}
	return s.data[at]
}

func (s structure) wordAt(at int) uint16 {
	if at+2 > len(s.data) {
		return 0
	}
	return binary.LittleEndian.Uint16(s.data[at:])
}

func (s structure) dwordAt(at int) uint32 {
	if at+4 > len(s.data) {
		return 0
	}
	return binary.LittleEndian.Uint32(s.data[at:])
}

// stringAt is the string whose number is kept at an offset, "" when there is
// none or the maker left a placeholder
func (s structure) stringAt(at int) string {
	n := int(s.byteAt(at))
	if n < 1 || n > len(s.strings) {
		return ""
	}
	return tidy(s.strings[n-1])
}

// tidy drops the padding and the usual placeholders of unset strings
func tidy(v string) string {
	v = strings.Join(strings.Fields(v), " ")
	switch strings.ToLower(v) {
	case "to be filled by o.e.m.", "default string", "not specified", "none", "unknown", "system manufacturer",
		"system product name", "system version", "o.e.m.", "n/a", "empty", "no dimm", "not provided", "x.x":
		return ""
	}
	return v
}

// split cuts a table into its structures, stopping at the first that does
// not fit
func split(table []byte) []structure {
	var out []structure
	for len(table) >= 4 {
		length := int(table[1])
		if length < 4 || length > len(table) {
			break
		}
		s := structure{kind: table[0], data: table[:length]}
		rest := table[length:]
		//Strings follow, each ended by a zero, the list by one more. No
		//strings at all is two zeros.
		for {
			end := indexZero(rest)
			if end < 0 {
				rest = nil
				break
			}
			if end == 0 {
				rest = rest[1:]
				if len(s.strings) == 0 && len(rest) > 0 && rest[0] == 0 {
					rest = rest[1:]
				}
				break
			}
			s.strings = append(s.strings, string(rest[:end]))
			rest = rest[end+1:]
		}
		out = append(out, s)
		if s.kind == typeEnd {
			break
		}
		table = rest
	}
	return out
}

func indexZero(b []byte) int {
	for i, c := range b {
		if c == 0 {
			return i
		}
	}
	return -1
}

// Parse reads a raw structure table. Parts that are missing or damaged stay
// empty.
func Parse(table []byte) *Info {
	info := &Info{Memory: []MemoryModule{}}
	product := func(s structure) Product {
		return Product{Manufacturer: s.stringAt(4), Name: s.stringAt(5), Version: s.stringAt(6)}
	}
	seenSystem, seenBoard, seenBIOS := false, false, false
	for _, s := range split(table) {
		switch s.kind {
		case typeBIOS:
			if !seenBIOS {
				info.BIOS, seenBIOS = BIOS{Vendor: s.stringAt(4), Version: s.stringAt(5), Date: s.stringAt(8)}, true
			}
		case typeSystem:
			if !seenSystem {
				info.System, seenSystem = product(s), true
			}
		case typeBoard:
			if !seenBoard {
				info.Board, seenBoard = product(s), true
			}
		case typeMemoryDevice:
			if m, ok := memoryModule(s); ok {
				info.Memory = append(info.Memory, m)
			}
		}
	}
	return info
}

// memoryModule reads a Memory Device structure. Flash and ROM chips are left
// out: they are not system memory.
func memoryModule(s structure) (MemoryModule, bool) {
	kind := s.byteAt(0x12)
	switch kind {
	case 0x08, 0x09, 0x0A, 0x0B, 0x0C: //ROM, FLASH, EEPROM, FEPROM, EPROM
		return MemoryModule{}, false
	}
	m := MemoryModule{
		Slot: s.stringAt(0x10), Bank: s.stringAt(0x11),
		Type: memoryTypes[kind], FormFactor: formFactors[s.byteAt(0x0E)],
	}
	switch size := s.wordAt(0x0C); size {
	case 0, 0xFFFF: //empty slot, unknown size
	case 0x7FFF: //too large for this field: megabytes further down
		m.Size = uint64(s.dwordAt(0x1C)&0x7FFFFFFF) << 20
	default:
		if size&0x8000 != 0 {
			m.Size = uint64(size&0x7FFF) << 10
		} else {
			m.Size = uint64(size) << 20
		}
	}
	if m.Size == 0 {
		m.Type = ""
		return m, true
	}
	speed := func(at, extended int) uint32 {
		v := uint32(s.wordAt(at))
		if v == 0xFFFF {
			v = s.dwordAt(extended) & 0x7FFFFFFF
		}
		return v
	}
	m.Speed, m.Configured = speed(0x15, 0x54), speed(0x20, 0x58)
	m.Manufacturer, m.Serial, m.PartNumber = s.stringAt(0x17), s.stringAt(0x18), s.stringAt(0x1A)
	return m, true
}

var formFactors = map[byte]string{
	0x03: "SIMM", 0x09: "DIMM", 0x0B: "Row of chips", 0x0C: "RIMM", 0x0D: "SODIMM", 0x0F: "FB-DIMM", 0x10: "Die", 0x11: "CAMM",
}

var memoryTypes = map[byte]string{
	0x03: "DRAM", 0x0F: "SDRAM", 0x12: "DDR", 0x13: "DDR2", 0x14: "DDR2 FB-DIMM", 0x18: "DDR3", 0x1A: "DDR4",
	0x1B: "LPDDR", 0x1C: "LPDDR2", 0x1D: "LPDDR3", 0x1E: "LPDDR4", 0x1F: "Logical non-volatile", 0x20: "HBM", 0x21: "HBM2",
	0x22: "DDR5", 0x23: "LPDDR5", 0x24: "HBM3",
}

// Slots counts the memory slots and how many hold a module
func (i *Info) Slots() (used, total int) {
	for _, m := range i.Memory {
		if m.Size > 0 {
			used++
		}
	}
	return used, len(i.Memory)
}
