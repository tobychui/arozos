package qemu

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

// pairs returns every value given after flag.
func pairs(args []string, flag string) []string {
	out := []string{}
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			out = append(out, args[i+1])
		}
	}
	return out
}

func hasPair(args []string, flag, value string) bool {
	for _, v := range pairs(args, flag) {
		if v == value {
			return true
		}
	}
	return false
}

func hasPrefixPair(args []string, flag, prefix string) bool {
	for _, v := range pairs(args, flag) {
		if strings.HasPrefix(v, prefix) {
			return true
		}
	}
	return false
}

func windowsConfig() *VMConfig {
	p, _ := FindPreset("windows11", ArchX86)
	c := p.NewConfig()
	c.ID, c.UUID, c.Name, c.Machine = "3f9a1c02", "8d6c2e4a-1b2c-4d3e-8f90-123456789abc", "Win, 11", "pc-q35-7.2"
	c.Network.MAC = "52:54:00:3f:9a:1c"
	c.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindAll, HostPort: 3390, GuestPort: 3389}}
	c.Disks = []DiskConfig{{File: "disk0.qcow2", Bus: BusSATA, Boot: 2}}
	c.CDROMs = []CDROMConfig{{VPath: "user:/w.iso", Owner: "admin", Bus: BusSATA, Boot: 1}, {Bus: BusSATA}}
	return c
}

func testFirmware(features ...string) *Firmware {
	return &Firmware{Executable: "/fw/CODE.fd", NVRAMTemplate: "/fw/VARS.fd", Interfaces: []string{"uefi"},
		Archs: []string{ArchX86}, Machines: []string{"pc-q35-*"}, Features: features}
}

func TestBuildArgsWindows11(t *testing.T) {
	c := windowsConfig()
	vmdir, rd := filepath.Join("vms", "vm-3f9a1c02"), filepath.Join("run", "3f9a1c02")
	args, err := BuildArgs(c, LaunchSpec{Arch: ArchX86, KVM: true, VMDir: vmdir, RunDir: rd,
		Firmware: testFirmware("secure-boot", "enrolled-keys", "requires-smm"), CDROMPaths: []string{"/iso/Win, 11.iso", ""},
		RunAs: "arozos-vm", Sandbox: true})
	if err != nil {
		t.Fatal(err)
	}
	checks := []struct{ flag, value string }{
		{"-name", "guest=Win,, 11,process=arozos-vm-3f9a1c02,debug-threads=on"},
		{"-uuid", c.UUID},
		{"-machine", "pc-q35-7.2,pflash0=fw-code,pflash1=fw-vars,smm=on"},
		{"-accel", "kvm"},
		{"-global", "driver=cfi.pflash01,property=secure,value=on"},
		{"-smp", "4,sockets=1,cores=4,threads=1"},
		{"-m", "4096"},
		{"-rtc", "base=localtime"},
		{"-display", "none"},
		{"-qmp", "unix:" + filepath.Join(rd, "qmp.sock") + ",server=on,wait=off"},
		{"-vnc", "unix:" + filepath.Join(rd, "vnc.sock")},
		{"-pidfile", filepath.Join(rd, "qemu.pid")},
		{"-device", "VGA,id=video0"},
		{"-device", "usb-tablet,bus=xhci.0"},
		{"-device", "ide-hd,bus=ide.0,drive=disk0,id=disk0-dev,werror=stop,rerror=stop,bootindex=2"},
		{"-device", "ide-cd,bus=ide.1,id=cd0,drive=cd0-media,bootindex=1"},
		{"-device", "ide-cd,bus=ide.2,id=cd1"},
		{"-netdev", "user,id=net0,hostfwd=tcp:0.0.0.0:3390-:3389"},
		{"-device", "e1000e,netdev=net0,mac=52:54:00:3f:9a:1c"},
		{"-tpmdev", "emulator,id=tpm0,chardev=chrtpm"},
		{"-device", "tpm-tis,tpmdev=tpm0"},
		{"-sandbox", "on,obsolete=deny,spawn=deny,resourcecontrol=deny"},
		{"-runas", "arozos-vm"},
	}
	for _, ch := range checks {
		if !hasPair(args, ch.flag, ch.value) {
			t.Errorf("missing %s %s\nargs: %q", ch.flag, ch.value, args)
		}
	}
	if !hasPrefixPair(args, "-cpu", "host,hv_relaxed") {
		t.Errorf("Windows under KVM needs Hyper-V enlightenments: %q", pairs(args, "-cpu"))
	}
	// Every -blockdev is valid JSON, and file names arrive unchanged (no escaping needed).
	files := map[string]bool{}
	for _, b := range pairs(args, "-blockdev") {
		var v map[string]interface{}
		if err := json.Unmarshal([]byte(b), &v); err != nil {
			t.Fatalf("blockdev %s is not JSON: %v", b, err)
		}
		if fn, ok := v["filename"].(string); ok {
			files[fn] = true
		}
	}
	for _, f := range []string{"/fw/CODE.fd", filepath.Join(vmdir, "nvram.qcow2"), filepath.Join(vmdir, "disk0.qcow2"), "/iso/Win, 11.iso"} {
		if !files[f] {
			t.Errorf("no blockdev for %s (have %v)", f, files)
		}
	}
}

func TestBuildArgsVariants(t *testing.T) {
	linux := validConfig()
	linux.Network.Model = NICVirtio
	other, _ := FindPreset("other", ArchX86)
	bios := other.NewConfig()
	bios.ID, bios.UUID, bios.Name, bios.Machine, bios.Network.MAC = "aaaaaaaa", NewUUID(), "DOS", "pc-q35-7.2", NewMAC()
	bios.Disks = []DiskConfig{{File: "disk0.raw", Bus: BusSCSI}}
	bios.CDROMs = []CDROMConfig{{Bus: BusSCSI}}
	bios.Network.Enabled = false

	arm, _ := FindPreset("debian", ArchARM64)
	pi := arm.NewConfig()
	pi.ID, pi.UUID, pi.Name, pi.Machine, pi.Network.MAC = "bbbbbbbb", NewUUID(), "Pi", "virt-7.2", NewMAC()
	pi.Disks = []DiskConfig{{File: "disk0.qcow2", Bus: BusVirtio, Boot: 2}}
	pi.CDROMs = []CDROMConfig{{Bus: BusSCSI, Boot: 1}}
	armFW := &Firmware{Executable: "/fw/AAVMF_CODE.fd", NVRAMTemplate: "/fw/AAVMF_VARS.fd", Interfaces: []string{"uefi"},
		Archs: []string{ArchARM64}, Machines: []string{"virt-*"}}

	tests := []struct {
		name    string
		cfg     *VMConfig
		spec    LaunchSpec
		want    [][2]string
		notWant [][2]string
	}{
		{"linux uefi without kvm", linux, LaunchSpec{Arch: ArchX86, Firmware: testFirmware(), CDROMPaths: []string{"/i.iso"}, Sandbox: true},
			[][2]string{{"-accel", "tcg"}, {"-cpu", "max"}, {"-machine", "pc-q35-7.2,pflash0=fw-code,pflash1=fw-vars"},
				{"-device", "virtio-blk-pci,drive=disk0,id=disk0-dev,werror=stop,rerror=stop,bootindex=2"},
				{"-device", "virtio-net-pci,netdev=net0,mac=52:54:00:aa:bb:cc"}, {"-rtc", "base=utc"},
				{"-sandbox", "on,obsolete=deny,spawn=deny,resourcecontrol=deny,elevateprivileges=deny"}},
			[][2]string{{"-global", "driver=cfi.pflash01,property=secure,value=on"}, {"-tpmdev", "emulator,id=tpm0,chardev=chrtpm"}}},
		{"bios with scsi and no network", bios, LaunchSpec{Arch: ArchX86, KVM: true, CDROMPaths: []string{""}, RunAs: "arozos-vm", RunWith: true},
			[][2]string{{"-machine", "pc-q35-7.2"}, {"-cpu", "host"}, {"-device", "virtio-scsi-pci,id=scsi0"},
				{"-device", "scsi-hd,bus=scsi0.0,drive=disk0,id=disk0-dev,werror=stop,rerror=stop"},
				{"-device", "scsi-cd,bus=scsi0.0,id=cd0"}, {"-run-with", "user=arozos-vm"}},
			[][2]string{{"-netdev", "user,id=net0"}, {"-runas", "arozos-vm"}}},
		{"arm64 with kvm", pi, LaunchSpec{Arch: ArchARM64, KVM: true, Firmware: armFW, CDROMPaths: []string{""}},
			[][2]string{{"-machine", "virt-7.2,pflash0=fw-code,pflash1=fw-vars,gic-version=host"}, {"-cpu", "host"},
				{"-device", "virtio-gpu-pci,id=video0"}, {"-device", "usb-kbd,bus=xhci.0"}, {"-device", "scsi-cd,bus=scsi0.0,id=cd0,bootindex=1"}},
			[][2]string{{"-sandbox", "on,obsolete=deny,spawn=deny,resourcecontrol=deny,elevateprivileges=deny"}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			args, err := BuildArgs(tt.cfg, tt.spec)
			if err != nil {
				t.Fatal(err)
			}
			for _, w := range tt.want {
				if !hasPair(args, w[0], w[1]) {
					t.Errorf("missing %s %s\nargs: %q", w[0], w[1], args)
				}
			}
			for _, w := range tt.notWant {
				if hasPair(args, w[0], w[1]) {
					t.Errorf("unexpected %s %s", w[0], w[1])
				}
			}
			if tt.cfg.Firmware == FirmwareBIOS && len(pairs(args, "-blockdev")) != 2 {
				t.Errorf("a BIOS VM has only its disk blockdevs, got %q", pairs(args, "-blockdev"))
			}
		})
	}
}

func TestBuildArgsErrors(t *testing.T) {
	c := validConfig()
	if _, err := BuildArgs(c, LaunchSpec{Arch: ArchARM64, CDROMPaths: []string{""}}); err == nil {
		t.Errorf("architecture mismatch must fail")
	}
	if _, err := BuildArgs(c, LaunchSpec{Arch: ArchX86, CDROMPaths: []string{""}}); err == nil {
		t.Errorf("UEFI without firmware must fail")
	}
	if _, err := BuildArgs(c, LaunchSpec{Arch: ArchX86, Firmware: testFirmware()}); err == nil {
		t.Errorf("missing CD paths must fail")
	}
}

func TestOptEscapeAndFormat(t *testing.T) {
	if got := optEscape("a,b,,c"); got != "a,,b,,,,c" {
		t.Errorf("optEscape = %q", got)
	}
	for file, want := range map[string]string{"disk0.qcow2": "qcow2", "old.img": "raw", "x.raw": "raw"} {
		if got := DiskFormat(file); got != want {
			t.Errorf("DiskFormat(%s) = %s, want %s", file, got, want)
		}
	}
}

func TestCommandPreview(t *testing.T) {
	env := newTestEnv(t)
	cfg, err := env.m.Create(CreateRequest{Name: "Preview", OSType: "ubuntu", ISO: "user:/x.iso"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	args, err := env.m.Command(cfg.ID)
	if err != nil {
		t.Fatal(err)
	}
	if args[0] != env.fake.host.QemuPath || !hasPair(args, "-uuid", cfg.UUID) {
		t.Errorf("command preview: %q", args)
	}
	if len(env.fake.launches) != 0 {
		t.Errorf("a preview must not start anything")
	}
	if _, err := env.m.Command("nope"); err == nil {
		t.Errorf("unknown VM must fail")
	}
}
