package qemu

import (
	"strings"
	"testing"
)

// validConfig is a definition that passes Validate, for tests to break one field at a time.
func validConfig() *VMConfig {
	p, _ := FindPreset("ubuntu", ArchX86)
	c := p.NewConfig()
	c.ID, c.UUID, c.Name, c.Machine = "0a1b2c3d", NewUUID(), "Test VM", "pc-q35-7.2"
	c.Network.MAC = "52:54:00:aa:bb:cc"
	c.Disks = []DiskConfig{{File: "disk0.qcow2", Bus: BusVirtio, Boot: 2}}
	c.CDROMs = []CDROMConfig{{VPath: "user:/ISO/ubuntu.iso", Owner: "admin", Bus: BusSATA, Boot: 1}}
	return c
}

func TestValidate(t *testing.T) {
	tests := []struct {
		name   string
		change func(c *VMConfig)
		limits Limits
		want   string // part of the error, "" for valid
	}{
		{"valid", func(c *VMConfig) {}, Limits{}, ""},
		{"bad id", func(c *VMConfig) { c.ID = "../x" }, Limits{}, "invalid VM id"},
		{"bad uuid", func(c *VMConfig) { c.UUID = "nope" }, Limits{}, "uuid"},
		{"empty name", func(c *VMConfig) { c.Name = "" }, Limits{}, "name"},
		{"padded name", func(c *VMConfig) { c.Name = " x" }, Limits{}, "name"},
		{"control char in name", func(c *VMConfig) { c.Name = "a\nb" }, Limits{}, "control"},
		{"long name", func(c *VMConfig) { c.Name = strings.Repeat("a", 65) }, Limits{}, "longer"},
		{"unicode name", func(c *VMConfig) { c.Name = "測試機, 第一台" }, Limits{}, ""},
		{"wrong host arch", func(c *VMConfig) {}, Limits{Arch: ArchARM64}, "host is"},
		{"unknown os", func(c *VMConfig) { c.OSType = "beos" }, Limits{}, "OS type"},
		{"machine with comma", func(c *VMConfig) { c.Machine = "q35,smm=off" }, Limits{}, "machine"},
		{"zero cores", func(c *VMConfig) { c.CPU.Cores = 0 }, Limits{}, "CPUs"},
		{"more cores than host", func(c *VMConfig) { c.CPU.Cores = 16 }, Limits{Cores: 8}, "threads"},
		{"cpu model injection", func(c *VMConfig) { c.CPU.Model = "host,-x" }, Limits{}, "CPU model"},
		{"too little memory", func(c *VMConfig) { c.MemoryMiB = 64 }, Limits{}, "memory"},
		{"more memory than host", func(c *VMConfig) { c.MemoryMiB = 32768 }, Limits{MemoryMiB: 16384}, "memory"},
		{"bad firmware", func(c *VMConfig) { c.Firmware = "coreboot" }, Limits{}, "firmware"},
		{"secure boot on bios", func(c *VMConfig) { c.Firmware, c.SecureBoot = FirmwareBIOS, true }, Limits{}, "Secure Boot"},
		{"bad display", func(c *VMConfig) { c.Display.Adapter = "ramfb" }, Limits{}, "graphics"},
		{"disk path escape", func(c *VMConfig) { c.Disks[0].File = "../../etc/passwd.img" }, Limits{}, "disk file"},
		{"disk absolute", func(c *VMConfig) { c.Disks[0].File = "sub/a.qcow2" }, Limits{}, "disk file"},
		{"disk is nvram", func(c *VMConfig) { c.Disks[0].File = nvramFile }, Limits{}, "disk file"},
		{"disk twice", func(c *VMConfig) { c.Disks = append(c.Disks, DiskConfig{File: "disk0.qcow2", Bus: BusSATA}) }, Limits{}, "twice"},
		{"virtio cd", func(c *VMConfig) { c.CDROMs[0].Bus = BusVirtio }, Limits{}, "CD drive bus"},
		{"same boot index", func(c *VMConfig) { c.Disks[0].Boot = 1 }, Limits{}, "boot order"},
		{"disc without owner", func(c *VMConfig) { c.CDROMs[0].Owner = "" }, Limits{}, "user"},
		{"disc not a vpath", func(c *VMConfig) { c.CDROMs[0].VPath = "ISO/x.iso" }, Limits{}, "disc path"},
		{"too many sata", func(c *VMConfig) {
			for i := 0; i < 6; i++ {
				c.CDROMs = append(c.CDROMs, CDROMConfig{Bus: BusSATA})
			}
		}, Limits{}, "CD drives"},
		{"bad nic", func(c *VMConfig) { c.Network.Model = "ne2k" }, Limits{}, "adapter"},
		{"bad mac", func(c *VMConfig) { c.Network.MAC = "00:11:22:33:44:55" }, Limits{}, "MAC"},
		{"network off skips checks", func(c *VMConfig) { c.Network.Enabled, c.Network.MAC = false, "" }, Limits{}, ""},
		{"forward bad bind", func(c *VMConfig) {
			c.Network.Forwards = []PortForward{{Proto: "tcp", Bind: "10.0.0.1", HostPort: 2222, GuestPort: 22}}
		}, Limits{}, "listens"},
		{"forward bad port", func(c *VMConfig) {
			c.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindAll, HostPort: 70000, GuestPort: 22}}
		}, Limits{}, "ports"},
		{"forward twice", func(c *VMConfig) {
			f := PortForward{Proto: "tcp", Bind: BindAll, HostPort: 2222, GuestPort: 22}
			c.Network.Forwards = []PortForward{f, f}
		}, Limits{}, "twice"},
		{"same port tcp and udp", func(c *VMConfig) {
			c.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindAll, HostPort: 53, GuestPort: 53}, {Proto: "udp", Bind: BindAll, HostPort: 53, GuestPort: 53}}
		}, Limits{}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := validConfig()
			tt.change(c)
			err := c.Validate(tt.limits)
			if tt.want == "" && err != nil {
				t.Fatalf("expected valid, got %v", err)
			}
			if tt.want != "" && (err == nil || !strings.Contains(err.Error(), tt.want)) {
				t.Fatalf("expected an error containing %q, got %v", tt.want, err)
			}
		})
	}
}

func TestValidateARM64(t *testing.T) {
	p, _ := FindPreset("debian", ArchARM64)
	c := p.NewConfig()
	c.ID, c.UUID, c.Name, c.Machine, c.Network.MAC = "11223344", NewUUID(), "Pi VM", "virt-7.2", NewMAC()
	c.CDROMs = []CDROMConfig{{Bus: BusSCSI}}
	if err := c.Validate(Limits{Arch: ArchARM64}); err != nil {
		t.Fatalf("ARM64 preset config invalid: %v", err)
	}
	c.Firmware = FirmwareBIOS
	if err := c.Validate(Limits{}); err == nil {
		t.Errorf("ARM64 with BIOS should be refused")
	}
	c.Firmware = FirmwareUEFI
	c.CDROMs[0].Bus = BusSATA
	if err := c.Validate(Limits{}); err == nil {
		t.Errorf("SATA on ARM64 should be refused")
	}
}

func TestIdentityGenerators(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 100; i++ {
		id, uuid, mac := NewID(), NewUUID(), NewMAC()
		if !idPattern.MatchString(id) || !uuidPattern.MatchString(uuid) || !macPattern.MatchString(mac) {
			t.Fatalf("bad identity %q %q %q", id, uuid, mac)
		}
		if uuid[14] != '4' {
			t.Fatalf("uuid %s is not version 4", uuid)
		}
		if seen[uuid] {
			t.Fatalf("duplicate uuid %s", uuid)
		}
		seen[uuid] = true
	}
}

func TestCloneIsDeep(t *testing.T) {
	c := validConfig()
	c.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindAll, HostPort: 1, GuestPort: 2}}
	d := c.Clone()
	d.Disks[0].File = "other.qcow2"
	d.CDROMs[0].VPath = ""
	d.Network.Forwards[0].HostPort = 9
	if c.Disks[0].File != "disk0.qcow2" || c.CDROMs[0].VPath == "" || c.Network.Forwards[0].HostPort != 1 {
		t.Fatalf("Clone shares slices with the original")
	}
}

func TestCloneKeepsEmptyLists(t *testing.T) {
	c := validConfig()
	c.Disks, c.CDROMs, c.Network.Forwards = nil, nil, nil
	a, _ := jsonString(c.Clone())
	c.Disks, c.CDROMs, c.Network.Forwards = []DiskConfig{}, []CDROMConfig{}, []PortForward{}
	b, _ := jsonString(c.Clone())
	if a != b || strings.Contains(a, "null") {
		t.Errorf("nil and empty lists must clone alike:\n%s\n%s", a, b)
	}
}
