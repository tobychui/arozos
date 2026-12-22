package qemu

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGuessOS(t *testing.T) {
	tests := []struct {
		label, file, os, arch string
	}{
		{"CCCOMA_X64FRE_EN-US_DV9", "Win11_24H2_English_x64.iso", "windows11", ArchX86},
		{"CCCOMA_X64FRE_EN-US_DV9", "Win10_22H2_English_x64v1.iso", "windows10", ArchX86},
		{"CCCOMA_X64FRE_EN-US_DV9", "windows.iso", "windows11", ArchX86},
		{"CCCOMA_A64FRE_EN-US_DV9", "Win11_arm.iso", "windows11", ArchARM64},
		{"Ubuntu 24.04.1 LTS amd64", "ubuntu-24.04.1-desktop-amd64.iso", "ubuntu", ArchX86},
		{"Ubuntu-Server 24.04 LTS arm64", "ubuntu-24.04-live-server-arm64.iso", "ubuntu", ArchARM64},
		{"Debian 12.5.0 amd64 n", "debian-12.5.0-amd64-netinst.iso", "debian", ArchX86},
		{"Fedora-WS-Live-40-1-14", "Fedora-Workstation-Live-x86_64-40.iso", "fedora", ArchX86},
		{"Linux Mint 21.3 Cinnamon 64-bit", "linuxmint-21.3-cinnamon-64bit.iso", "linux", ""},
		{"ARCH_202405", "archlinux-2024.05.01-x86_64.iso", "linux", ArchX86},
		{"FreeDOS", "FD13LIVE.iso", "other", ""},
		{"", "", "other", ""},
	}
	for _, tt := range tests {
		t.Run(tt.file, func(t *testing.T) {
			g := GuessOS(tt.label, tt.file)
			if g.OSType != tt.os || g.Arch != tt.arch {
				t.Errorf("GuessOS(%q, %q) = %s/%s, want %s/%s", tt.label, tt.file, g.OSType, g.Arch, tt.os, tt.arch)
			}
		})
	}
}

// writeISO writes a minimal ISO 9660 image with a primary volume descriptor.
func writeISO(t *testing.T, label string) string {
	t.Helper()
	buf := make([]byte, 17*2048)
	pvd := buf[16*2048:]
	pvd[0] = 1
	copy(pvd[1:6], "CD001")
	pvd[6] = 1
	for i := 40; i < 72; i++ {
		pvd[i] = ' '
	}
	copy(pvd[40:72], label)
	p := filepath.Join(t.TempDir(), "disc.iso")
	if err := os.WriteFile(p, buf, 0644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestReadISOLabel(t *testing.T) {
	got, err := ReadISOLabel(writeISO(t, "Debian 12.5.0 amd64 n"))
	if err != nil || got != "Debian 12.5.0 amd64 n" {
		t.Fatalf("got %q, %v", got, err)
	}
	notISO := filepath.Join(t.TempDir(), "x.iso")
	os.WriteFile(notISO, make([]byte, 40000), 0644)
	if _, err := ReadISOLabel(notISO); err == nil {
		t.Errorf("a file of zeros is not an ISO")
	}
	short := filepath.Join(t.TempDir(), "short.iso")
	os.WriteFile(short, []byte("tiny"), 0644)
	if _, err := ReadISOLabel(short); err == nil {
		t.Errorf("a short file is not an ISO")
	}
	if _, err := ReadISOLabel(filepath.Join(t.TempDir(), "missing.iso")); err == nil {
		t.Errorf("a missing file is not an ISO")
	}
}

func TestPresetsPerArch(t *testing.T) {
	for _, arch := range []string{ArchX86, ArchARM64} {
		list := Presets(arch)
		if len(list) == 0 {
			t.Fatalf("no presets for %s", arch)
		}
		for _, p := range list {
			if p.Arch != arch {
				t.Errorf("preset %s listed for %s has arch %s", p.ID, arch, p.Arch)
			}
			c := p.NewConfig()
			c.ID, c.UUID, c.Name, c.Network.MAC = "abcdef01", NewUUID(), p.Name, NewMAC()
			c.Disks = []DiskConfig{{File: "disk0.qcow2", Bus: p.DiskBus, Boot: 2}}
			c.CDROMs = []CDROMConfig{{Bus: p.CDBus, Boot: 1}}
			if err := c.Validate(Limits{Arch: arch}); err != nil {
				t.Errorf("preset %s/%s gives an invalid config: %v", p.ID, arch, err)
			}
			if p.MemoryMiB < p.MinMemoryMiB || p.Cores < p.MinCores || p.DiskGiB < p.MinDiskGiB {
				t.Errorf("preset %s/%s defaults are below its minimums", p.ID, arch)
			}
		}
	}
	if _, ok := FindPreset("windows11", ArchARM64); ok {
		t.Errorf("Windows 11 is not offered on ARM64 hosts")
	}
	w, _ := FindPreset("windows11", ArchX86)
	if !w.TPM || !w.SecureBoot || w.Firmware != FirmwareUEFI || w.MinMemoryMiB < 4096 {
		t.Errorf("Windows 11 preset must have UEFI, Secure Boot, TPM and 4 GB")
	}
}
