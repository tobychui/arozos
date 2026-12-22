package qemu

/*
	presets.go

	OS presets: the sensible defaults behind "Type: Windows 11" in the new VM
	wizard, and the guess of the OS from an installation disc.
*/

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Preset is a starting point for a new VM of one OS family.
type Preset struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Family       string `json:"family"` // windows, linux, other
	Arch         string `json:"arch"`
	Firmware     string `json:"firmware"`
	SecureBoot   bool   `json:"secureBoot"`
	TPM          bool   `json:"tpm"`
	LocalTime    bool   `json:"localTime"`
	HyperV       bool   `json:"hyperV"`
	Cores        int    `json:"cores"`
	MemoryMiB    int    `json:"memoryMiB"`
	DiskGiB      int    `json:"diskGiB"`
	MinCores     int    `json:"minCores"`
	MinMemoryMiB int    `json:"minMemoryMiB"`
	MinDiskGiB   int    `json:"minDiskGiB"`
	DiskBus      string `json:"diskBus"`
	CDBus        string `json:"cdBus"`
	NetModel     string `json:"netModel"`
	Display      string `json:"display"`
	Machine      string `json:"machine"` // alias, pinned to a versioned type at creation
}

func linuxPreset(id, name, arch string, memMiB, diskGiB int) Preset {
	p := Preset{ID: id, Name: name, Family: "linux", Arch: arch, Firmware: FirmwareUEFI,
		Cores: 2, MemoryMiB: memMiB, DiskGiB: diskGiB, MinCores: 1, MinMemoryMiB: 1024, MinDiskGiB: 10,
		DiskBus: BusVirtio, NetModel: NICVirtio}
	if arch == ArchX86 {
		p.CDBus, p.Display, p.Machine = BusSATA, DisplayStd, "q35"
	} else {
		p.CDBus, p.Display, p.Machine = BusSCSI, DisplayVirtio, "virt"
	}
	return p
}

var presets = []Preset{
	{ID: "windows11", Name: "Windows 11", Family: "windows", Arch: ArchX86, Firmware: FirmwareUEFI,
		SecureBoot: true, TPM: true, LocalTime: true, HyperV: true,
		Cores: 4, MemoryMiB: 4096, DiskGiB: 64, MinCores: 2, MinMemoryMiB: 4096, MinDiskGiB: 64,
		DiskBus: BusSATA, CDBus: BusSATA, NetModel: NICE1000e, Display: DisplayStd, Machine: "q35"},
	{ID: "windows10", Name: "Windows 10", Family: "windows", Arch: ArchX86, Firmware: FirmwareUEFI,
		LocalTime: true, HyperV: true,
		Cores: 2, MemoryMiB: 4096, DiskGiB: 50, MinCores: 1, MinMemoryMiB: 2048, MinDiskGiB: 32,
		DiskBus: BusSATA, CDBus: BusSATA, NetModel: NICE1000e, Display: DisplayStd, Machine: "q35"},
	linuxPreset("ubuntu", "Ubuntu", ArchX86, 4096, 25),
	linuxPreset("debian", "Debian", ArchX86, 2048, 20),
	linuxPreset("fedora", "Fedora", ArchX86, 4096, 25),
	linuxPreset("linux", "Other Linux", ArchX86, 2048, 20),
	{ID: "other", Name: "Other / unknown", Family: "other", Arch: ArchX86, Firmware: FirmwareBIOS,
		Cores: 1, MemoryMiB: 2048, DiskGiB: 20, MinCores: 1, MinMemoryMiB: 256, MinDiskGiB: 1,
		DiskBus: BusSATA, CDBus: BusSATA, NetModel: NICE1000e, Display: DisplayStd, Machine: "q35"},
	linuxPreset("ubuntu", "Ubuntu", ArchARM64, 2048, 20),
	linuxPreset("debian", "Debian", ArchARM64, 2048, 20),
	linuxPreset("fedora", "Fedora", ArchARM64, 2048, 20),
	linuxPreset("linux", "Other Linux", ArchARM64, 2048, 20),
	{ID: "other", Name: "Other / unknown", Family: "other", Arch: ArchARM64, Firmware: FirmwareUEFI,
		Cores: 1, MemoryMiB: 1024, DiskGiB: 20, MinCores: 1, MinMemoryMiB: 256, MinDiskGiB: 1,
		DiskBus: BusVirtio, CDBus: BusSCSI, NetModel: NICVirtio, Display: DisplayVirtio, Machine: "virt"},
}

// Presets lists the presets for a host architecture.
func Presets(arch string) []Preset {
	out := []Preset{}
	for _, p := range presets {
		if p.Arch == arch {
			out = append(out, p)
		}
	}
	return out
}

// FindPreset returns the preset with that id for that architecture.
func FindPreset(id, arch string) (Preset, bool) {
	for _, p := range presets {
		if p.ID == id && p.Arch == arch {
			return p, true
		}
	}
	return Preset{}, false
}

// NewConfig returns a definition filled from the preset, without identity
// (id, uuid, MAC) or disks; the caller adds those.
func (p Preset) NewConfig() *VMConfig {
	return &VMConfig{
		OSType:     p.ID,
		Arch:       p.Arch,
		Machine:    p.Machine,
		CPU:        CPUConfig{Cores: p.Cores, Model: "host"},
		MemoryMiB:  p.MemoryMiB,
		Firmware:   p.Firmware,
		SecureBoot: p.SecureBoot,
		TPM:        p.TPM,
		LocalTime:  p.LocalTime,
		HyperV:     p.HyperV,
		Display:    DisplayConfig{Adapter: p.Display},
		Network:    NetworkConfig{Enabled: true, Mode: NetNAT, Model: p.NetModel, Forwards: []PortForward{}},
	}
}

// ISOGuess is what an installation disc looks like.
type ISOGuess struct {
	Label  string `json:"label"`
	OSType string `json:"osType"`
	Arch   string `json:"arch"` // empty when the disc does not say
}

// GuessOS guesses the preset from a disc's volume label and file name.
func GuessOS(label, filename string) ISOGuess {
	g := ISOGuess{Label: label, OSType: "other"}
	s := strings.ToLower(label + " " + filepath.Base(filename))
	has := func(words ...string) bool {
		for _, w := range words {
			if strings.Contains(s, w) {
				return true
			}
		}
		return false
	}
	switch {
	case has("win11", "windows 11", "windows_11", "windows-11"):
		g.OSType = "windows11"
	case has("win10", "windows 10", "windows_10", "windows-10"):
		g.OSType = "windows10"
	case has("cccoma_", "cpba_", "ccsa_", "x64fre", "a64fre", "windows"):
		// Windows 10 and 11 discs share a label; 11 is the one still supported.
		g.OSType = "windows11"
	case has("ubuntu", "kubuntu", "xubuntu", "lubuntu"):
		g.OSType = "ubuntu"
	case has("debian"):
		g.OSType = "debian"
	case has("fedora"):
		g.OSType = "fedora"
	case has("linux", "mint", "arch", "manjaro", "opensuse", "rocky", "alma", "centos", "kali",
		"pop_os", "pop-os", "elementary", "zorin", "endeavour", "alpine", "rhel"):
		g.OSType = "linux"
	}
	switch {
	case has("arm64", "aarch64", "a64fre"):
		g.Arch = ArchARM64
	case has("amd64", "x86_64", "x86-64", "x64"):
		g.Arch = ArchX86
	}
	return g
}

// ReadISOLabel returns the volume label of an ISO 9660 image.
func ReadISOLabel(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	// The primary volume descriptor sits in sector 16: type 1, "CD001",
	// version 1, then the system id and the 32 byte volume id.
	buf := make([]byte, 2048)
	if _, err := f.ReadAt(buf, 16*2048); err != nil {
		return "", errors.New("not an ISO image")
	}
	if buf[0] != 1 || !bytes.Equal(buf[1:6], []byte("CD001")) {
		return "", errors.New("not an ISO image")
	}
	return strings.TrimRight(string(bytes.TrimRight(buf[40:72], "\x00")), " "), nil
}
