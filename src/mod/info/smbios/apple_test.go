package smbios

import (
	"encoding/binary"
	"errors"
	"reflect"
	"testing"

	"imuslab.com/arozos/mod/info/macinfo"
)

func treeEntry(path string, props map[string]any) macinfo.FakeEntry {
	return macinfo.FakeEntry{Entry: macinfo.Entry{Path: path, Class: "IOPlatformDevice", Props: props}}
}

func TestReadMacWithAppleSilicon(t *testing.T) {
	host := &macinfo.Fake{Entries: []macinfo.FakeEntry{
		treeEntry("IODeviceTree:/", map[string]any{"manufacturer": []byte("Apple Inc.\x00"), "model": []byte("Mac16,10\x00")}),
		treeEntry("IODeviceTree:/product", map[string]any{"product-name": []byte("Mac mini (2024)\x00")}),
		treeEntry("IODeviceTree:/chosen", map[string]any{"firmware-version": []byte("iBoot-11881.1.1\x00\x00\x00"), "dram-size": binary.LittleEndian.AppendUint64(nil, 16<<30),
			"dram-type": []byte("LPDDR5\x00"), "dram-vendor": []byte("Micron\x00\x00")}),
	}}
	got, err := readMac(host)
	want := &Info{System: Product{Manufacturer: "Apple Inc.", Name: "Mac mini (2024)", Version: "Mac16,10"}, BIOS: BIOS{Vendor: "Apple", Version: "iBoot-11881.1.1"},
		Memory: []MemoryModule{{Size: 16 << 30, Type: "LPDDR5", Manufacturer: "Micron"}}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, %v", got, err)
	}
}

// A virtual machine has a device tree that says little
func TestReadMacThatSaysLittle(t *testing.T) {
	host := &macinfo.Fake{Entries: []macinfo.FakeEntry{treeEntry("IODeviceTree:/", map[string]any{"model": []byte("VirtualMac2,1\x00")})}}
	got, err := readMac(host)
	if err != nil || got.System.Name != "VirtualMac2,1" || got.BIOS != (BIOS{}) || len(got.Memory) != 0 {
		t.Errorf("got %+v, %v", got, err)
	}
	if _, err := readMac(&macinfo.Fake{}); !errors.Is(err, ErrUnavailable) {
		t.Errorf("nothing at all: %v", err)
	}
}

func TestReadMacWithIntel(t *testing.T) {
	table := build(typeSystem, []byte{1, 2, 3, 0}, "Apple Inc.", "MacBookPro16,1", "1.0")
	table = append(table, build(typeMemoryDevice, dimm(16384, 0, 0x1A, 0x0D, 2667, 2667), "ChannelA-DIMM0", "BANK 0", "Micron", "1", "8ATF2G64HZ")...)
	host := &macinfo.Fake{Entries: []macinfo.FakeEntry{
		{Entry: macinfo.Entry{Path: "IOService:/x/AppleSMBIOS", Class: "AppleSMBIOS", Props: map[string]any{"SMBIOS": append(table, build(typeEnd, nil)...)}}},
		treeEntry("IODeviceTree:/", map[string]any{"model": []byte("not asked\x00")}),
	}}
	got, err := readMac(host)
	if err != nil || got.System.Name != "MacBookPro16,1" || len(got.Memory) != 1 || got.Memory[0].PartNumber != "8ATF2G64HZ" {
		t.Errorf("got %+v, %v", got, err)
	}
}
