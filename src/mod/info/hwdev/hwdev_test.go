package hwdev

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/info/smbios"
)

func detailsOf(d *Device) map[string]string {
	m := map[string]string{}
	for _, v := range d.Details {
		m[v.Key] = v.Value
	}
	return m
}

func TestFinishMakesATree(t *testing.T) {
	info := &smbios.Info{
		System: smbios.Product{Manufacturer: "Dell Inc.", Name: "PowerEdge T30"}, Board: smbios.Product{Manufacturer: "Dell", Name: "07T4MC"},
		BIOS: smbios.BIOS{Vendor: "Dell", Version: "1.2", Date: "2020-01-02"},
		Memory: []smbios.MemoryModule{{Slot: "DIMM1"}, {Slot: "DIMM2", Bank: "B", Size: 32 << 30, Type: "DDR4", FormFactor: "DIMM",
			Speed: 3200, Configured: 2667, Manufacturer: "Kingston", PartNumber: "KHX", Serial: "1"}},
	}
	list := finish("nas", info, []*Device{
		{ID: "a", Parent: "gone", Status: StatusDisabled}, {ID: "b", Parent: "a"},
		{ID: "x", Parent: "y"}, {ID: "y", Parent: "z"}, {ID: "z", Parent: "x"}, {ID: "own", Parent: "own"},
	})
	if len(list) != 8 || list[0].ID != RootID || list[0].Name != "nas" || list[0].Parent != "" {
		t.Fatalf("list = %+v", list)
	}
	if d := detailsOf(list[0]); d["model"] != "PowerEdge T30" || d["board"] != "Dell 07T4MC" || d["bios"] != "Dell 1.2" {
		t.Errorf("computer = %v", d)
	}
	mem := list[1]
	if d := detailsOf(mem); mem.Name != "Kingston KHX" || d["capacity"] != "34359738368" || d["currentSpeed"] != "2667 MT/s" || mem.Location != "DIMM2 B" {
		t.Errorf("module = %+v", mem)
	}
	parents := map[string]string{}
	for _, d := range list {
		parents[d.ID] = d.Parent
		if d.Status == "" {
			t.Errorf("%s has no status", d.ID)
		}
	}
	if parents["a"] != RootID || parents["b"] != "a" || parents["own"] != RootID {
		t.Errorf("parents = %v", parents)
	}
	for id := range parents {
		at, steps := id, 0
		for ; at != RootID && steps < 20; steps++ {
			at = parents[at]
		}
		if at != RootID {
			t.Errorf("%s does not lead to the computer", id)
		}
	}
}

// A Mac calls its firmware by that name, and its memory has no part number
func TestFinishOnAMac(t *testing.T) {
	info := &smbios.Info{BIOS: smbios.BIOS{Vendor: "Apple", Version: "iBoot-1"}, Memory: []smbios.MemoryModule{{Size: 16 << 30, Type: "LPDDR5", Manufacturer: "Micron"}, {Size: 1 << 30, Type: "LPDDR5"}}}
	list := finish("mac", info, nil)
	if d := detailsOf(list[0]); d["firmware"] != "iBoot-1" || d["bios"] != "" {
		t.Errorf("computer = %v", d)
	}
	if len(list) != 3 || list[1].Name != "Micron LPDDR5" || list[2].Name != "LPDDR5 memory" {
		t.Errorf("memory = %+v", list[1:])
	}
}

func TestEmptyPorts(t *testing.T) {
	hub := &Device{ID: "hub", USB: &USB{Ports: []Port{{Number: 3}, {Number: 1}, {Number: 2}}}}
	emptyPorts([]*Device{hub, {ID: "key", Parent: "hub", USB: &USB{Port: 2}}, {ID: "disk", Parent: "hub"}, {ID: "far", Parent: "other", USB: &USB{Port: 3}}})
	want := []Port{{Number: 1}, {Number: 2, Device: "key"}, {Number: 3}}
	if !reflect.DeepEqual(hub.USB.Ports, want) {
		t.Errorf("ports = %+v", hub.USB.Ports)
	}
}

func testEDID() []byte {
	b := make([]byte, 128)
	copy(b, []byte{0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0x10, 0xac}) //DEL
	b[17], b[21], b[22] = 30, 60, 34
	copy(b[54:], []byte{0x02, 0x3a, 0x80, 0x18, 0x71, 0x38, 0x2d, 0x40}) //1920 x 1080
	copy(b[72:], "\x00\x00\x00\xfc\x00DELL U2720Q\n ")
	copy(b[90:], "\x00\x00\x00\xff\x00ABC123\n")
	return b
}

func TestParseEDID(t *testing.T) {
	e, ok := parseEDID(testEDID())
	want := edid{vendor: "DEL", name: "DELL U2720Q", serial: "ABC123", width: 1920, height: 1080, cmWide: 60, cmTall: 34, year: 2020}
	if !ok || e != want {
		t.Errorf("got %+v, %v", e, ok)
	}
	d := &Device{}
	e.describe(d)
	if d.Name != "DELL U2720Q" || d.Manufacturer != "Dell" || detailsOf(d)["resolution"] != "1920 x 1080" || detailsOf(d)["screenSize"] != "60 x 34 cm" {
		t.Errorf("device = %+v", d)
	}
	d = &Device{Name: "Monitor"}
	edid{vendor: "GSM"}.describe(d)
	if d.Name != "Monitor" || d.Manufacturer != "LG" || len(d.Details) != 0 {
		t.Errorf("a monitor that says little = %+v", d)
	}
	for _, bad := range [][]byte{nil, make([]byte, 128), testEDID()[:127]} {
		if _, ok := parseEDID(bad); ok {
			t.Errorf("%d bytes were accepted", len(bad))
		}
	}
}

func TestParseIDs(t *testing.T) {
	file := `# comment
1022  Advanced Micro Devices, Inc. [AMD]
	43eb  500 Series Chipset USB
	1483  Starship/Matisse GPP Bridge
		1022 1483  a subsystem
8086  Intel Corporation
	1533  I210 Gigabit Network Connection
C 02  Network controller
	00  Ethernet controller
`
	want := map[idKey]bool{{vendor: "8086"}: true, {"8086", "1533"}: true, {vendor: "1022"}: true, {"8086", "1483"}: true, {"8086", "0000"}: true}
	got := parseIDs([]byte(file), want)
	if !reflect.DeepEqual(got, idNames{{vendor: "8086"}: "Intel Corporation", {"8086", "1533"}: "I210 Gigabit Network Connection", {vendor: "1022"}: "Advanced Micro Devices, Inc. [AMD]"}) {
		t.Errorf("got %v", got)
	}
}

func TestParseHwdb(t *testing.T) {
	pci := `pci:v00008086*
 ID_VENDOR_FROM_DATABASE=Intel Corporation

pci:v00008086d00001533*
 ID_MODEL_FROM_DATABASE=I210 Gigabit Network Connection

pci:v00008086d00001533sv0000103Csd00000003*
 ID_MODEL_FROM_DATABASE=a subsystem
`
	want := map[idKey]bool{{vendor: "8086"}: true, {"8086", "1533"}: true}
	if got := parseHwdb([]byte(pci), "pci", want); got[idKey{vendor: "8086"}] != "Intel Corporation" || got[idKey{"8086", "1533"}] != "I210 Gigabit Network Connection" {
		t.Errorf("pci: %v", got)
	}
	usb := "usb:v1D6Bp0002*\n ID_MODEL_FROM_DATABASE=2.0 root hub\n\nusb:v1D6B*\n ID_VENDOR_FROM_DATABASE=Linux Foundation\n\nusb:v1*\n ID_VENDOR_FROM_DATABASE=x\n"
	want = map[idKey]bool{{vendor: "1d6b"}: true, {"1d6b", "0002"}: true}
	if got := parseHwdb([]byte(usb), "usb", want); got[idKey{"1d6b", "0002"}] != "2.0 root hub" || got[idKey{vendor: "1d6b"}] != "Linux Foundation" {
		t.Errorf("usb: %v", got)
	}
}

func TestShortVendor(t *testing.T) {
	for in, want := range map[string]string{
		"Advanced Micro Devices, Inc. [AMD/ATI]": "AMD/ATI", "Intel Corporation": "Intel", "Realtek Semiconductor Co., Ltd.": "Realtek",
		"NVIDIA": "NVIDIA", "": "", "Inc": "Inc",
	} {
		if got := shortVendor(in); got != want {
			t.Errorf("shortVendor(%q) = %q, want %q", in, got, want)
		}
	}
}

type fakeScanner struct {
	rev   string
	scans int
}

func (f *fakeScanner) scan() ([]*Device, error) { f.scans++; return []*Device{{ID: "a"}}, nil }
func (f *fakeScanner) revision() string         { return f.rev }

func TestManagerScansWhenSomethingChanged(t *testing.T) {
	f := &fakeScanner{rev: "1"}
	m := &Manager{host: f, firmware: func() (*smbios.Info, error) { return nil, smbios.ErrUnavailable }, hostname: func() (string, error) { return "pc", nil }}
	for i := 0; i < 3; i++ {
		if list, rev, err := m.List(); err != nil || len(list) != 2 || rev != "1" {
			t.Fatalf("%v %q %v", list, rev, err)
		}
	}
	if f.scans != 1 {
		t.Errorf("%d scans for the same hardware", f.scans)
	}
	f.rev = "2"
	if _, rev, _ := m.List(); f.scans != 2 || rev != "2" || m.Revision() != "2" {
		t.Errorf("%d scans, revision %s", f.scans, rev)
	}
	m.at = m.at.Add(-maxAge - time.Second)
	m.List()
	if f.scans != 3 {
		t.Error("an old list was kept")
	}
}

// The real host gives a tree that can be sent
func TestHost(t *testing.T) {
	m := New()
	start := time.Now()
	list, rev, err := m.List()
	if err == ErrUnsupported {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	start = time.Now()
	if again := m.Revision(); again != rev {
		t.Log("something was plugged in during the test")
	}
	t.Logf("%d devices in %v, revision in %v", len(list), took, time.Since(start))
	ids, disks := map[string]bool{}, 0
	for _, d := range list {
		if ids[d.ID] {
			t.Errorf("%s is listed twice", d.ID)
		}
		ids[d.ID] = true
		if d.Name == "" || d.Class == "" || strings.ContainsRune(d.Name, 0) {
			t.Errorf("%s: name %q, class %q", d.ID, d.Name, d.Class)
		}
		if d.Disk != nil {
			disks++
		}
	}
	if len(list) < 5 {
		t.Errorf("only %d devices", len(list))
	}
	if _, err := json.Marshal(list); err != nil {
		t.Error(err)
	}
	t.Logf("%d disks", disks)
}

var noFirmware = &smbios.Info{}
