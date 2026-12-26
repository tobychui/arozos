package hwdev

import (
	"encoding/binary"
	"reflect"
	"testing"
)

func TestParseNodeInformation(t *testing.T) {
	b := make([]byte, 76)
	b[6] = 22
	if got := parseNodeInformation(b); got != 22 {
		t.Errorf("%d ports", got)
	}
	b[0] = 1 //a multi function device
	if got := parseNodeInformation(b); got != 0 {
		t.Errorf("%d ports on something that is no hub", got)
	}
	if got := parseNodeInformation(b[:5]); got != 0 {
		t.Errorf("%d ports in a cut answer", got)
	}
}

func TestParseConnection(t *testing.T) {
	answer := func(port uint32, version uint16, speed byte, state uint32) []byte {
		b := make([]byte, 35)
		binary.LittleEndian.PutUint32(b, port)
		binary.LittleEndian.PutUint16(b[6:], version)
		b[23] = speed
		binary.LittleEndian.PutUint32(b[31:], state)
		return b
	}
	v2 := func(protocols, flags uint32) []byte {
		b := make([]byte, 16)
		binary.LittleEndian.PutUint32(b[8:], protocols)
		binary.LittleEndian.PutUint32(b[12:], flags)
		return b
	}
	cases := []struct {
		name     string
		ex, more []byte
		want     hubPort
	}{
		{"mouse", answer(3, 0x0200, 1, 1), v2(3, 0), hubPort{number: 3, connected: true, mbps: 12, version: "2.0"}},
		{"old driver", answer(3, 0x0110, 0, 1), nil, hubPort{number: 3, connected: true, mbps: 1.5, version: "1.1"}},
		{"USB 3 disk", answer(17, 0x0310, 2, 1), v2(4, 3), hubPort{number: 17, connected: true, superSpeed: true, mbps: 5000, version: "3.1"}},
		{"fast disk", answer(17, 0x0320, 2, 1), v2(4, 15), hubPort{number: 17, connected: true, superSpeed: true, mbps: 10000, version: "3.2"}},
		{"free port", answer(0, 0, 0, 0), v2(4, 0), hubPort{number: 18, superSpeed: true}},
	}
	for _, c := range cases {
		got, ok := parseConnection(c.want.number, c.ex)
		got.applyConnectionV2(c.more)
		if !ok || got != c.want {
			t.Errorf("%s: %+v, %v", c.name, got, ok)
		}
	}
	if _, ok := parseConnection(1, make([]byte, 34)); ok {
		t.Error("a cut answer was accepted")
	}
}

func TestBcdVersion(t *testing.T) {
	for in, want := range map[uint16]string{0x0110: "1.1", 0x0200: "2.0", 0x0201: "2.01", 0x0320: "3.2", 0: ""} {
		if got := bcdVersion(in); got != want {
			t.Errorf("bcdVersion(%#x) = %q, want %q", in, got, want)
		}
	}
}

func TestMaxPower(t *testing.T) {
	d := []byte{9, 2, 32, 0, 1, 1, 0, 0xa0, 50}
	if got := maxPower(d, false); got != 100 {
		t.Errorf("%d mA", got)
	}
	if got := maxPower(d, true); got != 400 {
		t.Errorf("%d mA at SuperSpeed", got)
	}
	if maxPower(d[:8], false) != 0 || maxPower([]byte{9, 1, 0, 0, 0, 0, 0, 0, 50}, false) != 0 {
		t.Error("something else was read as a configuration")
	}
}

func TestInstanceIDs(t *testing.T) {
	pci := map[string]*PCI{
		`PCI\VEN_10DE&DEV_1C82&SUBSYS_85D11043&REV_A1\4&2F2E3E2B&0&0019`: {VendorID: "10de", DeviceID: "1c82", Subsystem: "1043:85d1", Revision: "a1"},
		`PCI\VEN_8086&DEV_1533`: {VendorID: "8086", DeviceID: "1533"},
		`USB\VID_046D&PID_C31C`: nil, `PCI\X`: nil,
	}
	for id, want := range pci {
		if got := parsePCIID(id); !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v", id, got)
		}
	}
	usb := map[string]*USB{
		`USB\VID_0781&PID_5583\4C530001`:          {VendorID: "0781", ProductID: "5583", Serial: "4C530001"},
		`USB\VID_046D&PID_C31C&MI_00\7&1A2B&0&00`: {VendorID: "046d", ProductID: "c31c"},
		`USB\ROOT_HUB30\4&1`:                      nil,
	}
	for id, want := range usb {
		if got := parseUSBID(id); !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v", id, got)
		}
	}
	for id, want := range map[string]string{`PCI\X\1`: "PCI", `usbstor\Disk`: "USB", `{5d624f94}\x`: "Software", `ODD\1`: "ODD", "": ""} {
		if got := busOf(id); got != want {
			t.Errorf("busOf(%q) = %q, want %q", id, got, want)
		}
	}
}
