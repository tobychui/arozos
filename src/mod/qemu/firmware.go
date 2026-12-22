package qemu

/*
	firmware.go

	UEFI firmware is found through QEMU's firmware descriptors (docs/interop/
	firmware.json in QEMU): JSON files that the OVMF, AAVMF and SeaBIOS
	packages install, naming the firmware image, its NVRAM template, the
	machines it fits and its features (secure-boot, enrolled-keys,
	requires-smm). Reading them instead of guessing file names works the same
	on every distribution.
*/

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Firmware is one usable firmware descriptor.
type Firmware struct {
	Descriptor    string   `json:"descriptor"`
	Description   string   `json:"description"`
	Interfaces    []string `json:"interfaces"`
	Executable    string   `json:"executable"`
	NVRAMTemplate string   `json:"nvramTemplate"`
	Archs         []string `json:"archs"`
	Machines      []string `json:"machines"`
	Features      []string `json:"features"`
}

type firmwareFile struct {
	Description    string   `json:"description"`
	InterfaceTypes []string `json:"interface-types"`
	Mapping        struct {
		Device     string `json:"device"`
		Mode       string `json:"mode"`
		Executable struct {
			Filename string `json:"filename"`
			Format   string `json:"format"`
		} `json:"executable"`
		NVRAMTemplate struct {
			Filename string `json:"filename"`
			Format   string `json:"format"`
		} `json:"nvram-template"`
	} `json:"mapping"`
	Targets []struct {
		Architecture string   `json:"architecture"`
		Machines     []string `json:"machines"`
	} `json:"targets"`
	Features []string `json:"features"`
}

// ParseFirmwareDescriptor reads one descriptor. Only split flash firmware
// with raw images is accepted: that is what the VM Manager can drive.
func ParseFirmwareDescriptor(data []byte, path string) (*Firmware, error) {
	var f firmwareFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, err
	}
	m := f.Mapping
	if m.Device != "flash" {
		return nil, errors.New("not flash firmware")
	}
	if m.Mode != "" && m.Mode != "split" {
		return nil, errors.New("not split flash firmware")
	}
	if m.Executable.Filename == "" || m.NVRAMTemplate.Filename == "" {
		return nil, errors.New("no executable or NVRAM template")
	}
	if (m.Executable.Format != "" && m.Executable.Format != "raw") ||
		(m.NVRAMTemplate.Format != "" && m.NVRAMTemplate.Format != "raw") {
		return nil, errors.New("not raw firmware images")
	}
	fw := &Firmware{
		Descriptor:    path,
		Description:   f.Description,
		Interfaces:    f.InterfaceTypes,
		Executable:    m.Executable.Filename,
		NVRAMTemplate: m.NVRAMTemplate.Filename,
		Features:      f.Features,
	}
	for _, t := range f.Targets {
		fw.Archs = append(fw.Archs, t.Architecture)
		fw.Machines = append(fw.Machines, t.Machines...)
	}
	return fw, nil
}

// Has reports whether the firmware has a feature.
func (f *Firmware) Has(feature string) bool {
	for _, x := range f.Features {
		if x == feature {
			return true
		}
	}
	return false
}

func (f *Firmware) uefi() bool {
	for _, i := range f.Interfaces {
		if i == "uefi" {
			return true
		}
	}
	return false
}

// Fits reports whether the firmware is for that architecture and machine type.
func (f *Firmware) Fits(arch, machine string) bool {
	archOK := false
	for _, a := range f.Archs {
		if a == arch {
			archOK = true
		}
	}
	if !archOK {
		return false
	}
	for _, pattern := range f.Machines {
		if ok, _ := filepath.Match(pattern, machine); ok {
			return true
		}
	}
	return false
}

// LoadFirmware reads the descriptors in dirs, highest priority first. A file
// in an earlier folder hides the one with the same name in a later folder,
// and an empty file hides it without replacing it, as the specification says.
// Descriptors whose images are missing are skipped.
func LoadFirmware(dirs []string) []*Firmware {
	chosen := map[string]string{}
	for _, d := range dirs {
		entries, err := os.ReadDir(d)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			if e.IsDir() || !strings.HasSuffix(name, ".json") {
				continue
			}
			if _, done := chosen[name]; !done {
				chosen[name] = filepath.Join(d, name)
			}
		}
	}
	names := make([]string, 0, len(chosen))
	for n := range chosen {
		names = append(names, n)
	}
	sort.Strings(names)
	out := []*Firmware{}
	for _, n := range names {
		data, err := os.ReadFile(chosen[n])
		if err != nil || len(data) == 0 {
			continue
		}
		fw, err := ParseFirmwareDescriptor(data, chosen[n])
		if err != nil || !fw.uefi() {
			continue
		}
		if !fileExists(fw.Executable) || !fileExists(fw.NVRAMTemplate) {
			continue
		}
		out = append(out, fw)
	}
	return out
}

// SelectFirmware picks UEFI firmware for a VM, in descriptor priority order.
// Secure Boot needs a descriptor with Microsoft keys enrolled. Without it a
// firmware without Secure Boot is preferred, then one where it is off by
// default (no enrolled keys).
func SelectFirmware(list []*Firmware, arch, machine string, secureBoot bool) (*Firmware, error) {
	var fallback *Firmware
	for _, f := range list {
		if !f.uefi() || !f.Fits(arch, machine) || f.Has("amd-sev-es") || f.Has("amd-sev-snp") || f.Has("intel-tdx") {
			continue
		}
		sb := f.Has("secure-boot")
		if secureBoot {
			if sb && f.Has("enrolled-keys") {
				return f, nil
			}
			continue
		}
		if !sb {
			return f, nil
		}
		if fallback == nil && !f.Has("enrolled-keys") {
			fallback = f
		}
	}
	if fallback != nil {
		return fallback, nil
	}
	if secureBoot {
		return nil, errors.New("no UEFI firmware with Secure Boot and Microsoft keys is installed (run installer/install-qemu.sh)")
	}
	return nil, errors.New("no UEFI firmware for " + arch + " is installed (run installer/install-qemu.sh)")
}

func fileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}
