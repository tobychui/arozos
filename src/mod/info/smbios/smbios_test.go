package smbios

import (
	"encoding/binary"
	"reflect"
	"testing"
)

// build makes a structure: a header, the formatted bytes after it and its
// strings
func build(kind byte, body []byte, strs ...string) []byte {
	out := append([]byte{kind, byte(4 + len(body)), 0, 0}, body...)
	if len(strs) == 0 {
		return append(out, 0, 0)
	}
	for _, s := range strs {
		out = append(append(out, s...), 0)
	}
	return append(out, 0)
}

// dimm is the formatted part of a Memory Device after its header
func dimm(size uint16, extMB uint32, kind, form byte, speed, configured uint16) []byte {
	b := make([]byte, 0x5C-4)
	put16 := func(at int, v uint16) { binary.LittleEndian.PutUint16(b[at-4:], v) }
	put16(0x0C, size)
	b[0x0E-4] = form
	b[0x10-4], b[0x11-4] = 1, 2
	b[0x12-4] = kind
	put16(0x15, speed)
	b[0x17-4], b[0x18-4], b[0x1A-4] = 3, 4, 5
	binary.LittleEndian.PutUint32(b[0x1C-4:], extMB)
	put16(0x20, configured)
	binary.LittleEndian.PutUint32(b[0x54-4:], 70000)
	return b
}

func TestParse(t *testing.T) {
	var table []byte
	table = append(table, build(typeBIOS, []byte{1, 2, 0, 0, 3}, "American Megatrends", "F13", "07/06/2021")...)
	table = append(table, build(typeSystem, []byte{1, 2, 3, 0}, "To Be Filled By O.E.M.", "B550  AORUS ", "x.x")...)
	table = append(table, build(typeBoard, []byte{1, 2, 0, 0}, "Gigabyte", "B550 AORUS ELITE")...)
	table = append(table, build(200, nil)...) //a structure with nothing to say
	names := []string{"DIMM 0", "P0 CHANNEL A", "Kingston", "1234", "KHX3200C16D4/16GX"}
	table = append(table, build(typeMemoryDevice, dimm(16384, 0, 0x1A, 0x09, 3200, 3200), names...)...)
	table = append(table, build(typeMemoryDevice, dimm(0, 0, 0x02, 0x09, 0, 0), "DIMM 1", "P0 CHANNEL B", "Unknown")...)
	table = append(table, build(typeMemoryDevice, dimm(0x7FFF, 65536, 0x22, 0x0D, 0xFFFF, 0), names...)...)
	table = append(table, build(typeMemoryDevice, dimm(0x8000|512, 0, 0x09, 0x09, 0, 0), names...)...) //flash chip
	table = append(table, build(typeEnd, nil)...)
	table = append(table, build(typeBoard, []byte{1, 1, 0, 0}, "after the end")...)

	got := Parse(table)
	if got.BIOS != (BIOS{"American Megatrends", "F13", "07/06/2021"}) {
		t.Errorf("bios = %+v", got.BIOS)
	}
	if got.System != (Product{Name: "B550 AORUS"}) {
		t.Errorf("system = %+v", got.System)
	}
	if got.Board != (Product{Manufacturer: "Gigabyte", Name: "B550 AORUS ELITE"}) {
		t.Errorf("board = %+v", got.Board)
	}
	want := []MemoryModule{
		{Slot: "DIMM 0", Bank: "P0 CHANNEL A", Size: 16 << 30, Type: "DDR4", FormFactor: "DIMM", Speed: 3200, Configured: 3200, Manufacturer: "Kingston", PartNumber: "KHX3200C16D4/16GX", Serial: "1234"},
		{Slot: "DIMM 1", Bank: "P0 CHANNEL B", FormFactor: "DIMM"},
		{Slot: "DIMM 0", Bank: "P0 CHANNEL A", Size: 64 << 30, Type: "DDR5", FormFactor: "SODIMM", Speed: 70000, Manufacturer: "Kingston", PartNumber: "KHX3200C16D4/16GX", Serial: "1234"},
	}
	if !reflect.DeepEqual(got.Memory, want) {
		t.Errorf("memory =\n%+v\nwant\n%+v", got.Memory, want)
	}
	if used, total := got.Slots(); used != 2 || total != 3 {
		t.Errorf("slots = %d of %d", used, total)
	}
}

// Firmware tables are not trusted: no cut or changed byte may panic
func TestParseDamaged(t *testing.T) {
	table := build(typeBIOS, []byte{1, 2, 0, 0, 9}, "a", "b")
	table = append(table, build(typeMemoryDevice, dimm(0x7FFF, 1, 0x1A, 0x09, 0xFFFF, 0xFFFF), "x")...)
	for n := 0; n <= len(table); n++ {
		Parse(table[:n])
	}
	for i := range table {
		for _, v := range []byte{0, 1, 3, 4, 0x7F, 0x80, 0xFF} {
			c := append([]byte(nil), table...)
			c[i] = v
			Parse(c)
		}
	}
	if got := Parse(nil); got.Memory == nil || len(got.Memory) != 0 {
		t.Errorf("empty table = %+v", got)
	}
}

func TestReadThisComputer(t *testing.T) {
	info, err := Read()
	if err != nil {
		t.Skip(err)
	}
	used, total := info.Slots()
	t.Logf("board %+v, bios %+v, %d of %d slots", info.Board, info.BIOS, used, total)
	for _, m := range info.Memory {
		t.Logf("%+v", m)
	}
}
