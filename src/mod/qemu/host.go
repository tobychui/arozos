package qemu

/*
	host.go

	What this host can do for VMs, and the readiness checklist built from it.
	The probing itself is platform code (platform_linux.go); turning the facts
	into problems an admin can act on is here so it is tested everywhere.
*/

import (
	"runtime"
	"sort"
)

// MinQemuVersion is the oldest QEMU the VM Manager drives.
const MinQemuVersion = "6.2"

// InstallCommand prepares a host; the readiness page shows it.
const InstallCommand = "sudo bash installer/install-qemu.sh"

// HostInfo is the result of probing the host.
type HostInfo struct {
	Supported      bool            `json:"supported"`
	OS             string          `json:"os"`
	Arch           string          `json:"arch"`
	QemuPath       string          `json:"qemuPath"`
	QemuVersion    string          `json:"qemuVersion"`
	QemuImgPath    string          `json:"qemuImgPath"`
	QemuImgVersion string          `json:"qemuImgVersion"`
	Accelerators   []string        `json:"accelerators"`
	KVMDevice      bool            `json:"kvmDevice"`
	KVM            bool            `json:"kvm"`
	Sandbox        bool            `json:"sandbox"`
	Machine        string          `json:"machine"`
	Devices        map[string]bool `json:"-"`
	MissingDevices []string        `json:"missingDevices"`
	Firmware       []*Firmware     `json:"firmware"`
	UEFI           bool            `json:"uefi"`
	SecureBoot     bool            `json:"secureBoot"`
	SwtpmPath      string          `json:"swtpmPath"`
	SwtpmVersion   string          `json:"swtpmVersion"`
	Systemd        bool            `json:"systemd"`
	Root           bool            `json:"root"`
	RunAs          string          `json:"runAs"`
	CPUThreads     int             `json:"cpuThreads"`
	MemoryMiB      int             `json:"memoryMiB"`
	DriversDir     string          `json:"driversDir"`
	DriverDiscs    []string        `json:"driverDiscs"`
	Problems       []Problem       `json:"problems"`
	Ready          bool            `json:"ready"`
	InstallCommand string          `json:"installCommand"`
	CheckedAt      int64           `json:"checkedAt"`
}

// Problem is one line of the readiness checklist.
type Problem struct {
	Level   string `json:"level"` // error: VMs cannot run; warning: some features are missing
	Code    string `json:"code"`
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
}

// VMUser is the unprivileged account install-qemu.sh creates for QEMU.
const VMUser = "arozos-vm"

// hostArch maps Go's architecture name to QEMU's, empty when unsupported.
func hostArch() string {
	switch runtime.GOARCH {
	case "amd64":
		return ArchX86
	case "arm64":
		return ArchARM64
	}
	return ""
}

// PlatformSupported reports whether VMs can run here at all (Linux on x86_64 or ARM64).
func PlatformSupported() bool {
	return runtime.GOOS == "linux" && hostArch() != ""
}

// requiredDevices are the QEMU devices the presets use.
func requiredDevices(arch string) []string {
	if arch == ArchARM64 {
		return []string{"qemu-xhci", "usb-tablet", "usb-kbd", "virtio-net-pci", "virtio-blk-pci", "virtio-scsi-pci", "scsi-cd", "virtio-gpu-pci", "virtio-serial-pci"}
	}
	return []string{"qemu-xhci", "usb-tablet", "virtio-net-pci", "e1000e", "virtio-blk-pci", "ide-hd", "ide-cd", "VGA", "virtio-serial-pci"}
}

func (h *HostInfo) hasAccel(name string) bool {
	for _, a := range h.Accelerators {
		if a == name {
			return true
		}
	}
	return false
}

// finish derives the firmware flags and the problem list from the probed facts.
func (h *HostInfo) finish() {
	h.InstallCommand = InstallCommand
	h.Problems = []Problem{}
	add := func(level, code, msg, hint string) {
		h.Problems = append(h.Problems, Problem{Level: level, Code: code, Message: msg, Hint: hint})
	}
	if !h.Supported {
		add("error", "unsupported", "Virtual machines need Linux on x86_64 or ARM64; this server is "+h.OS+"/"+runtime.GOARCH+".", "")
		h.Ready = false
		return
	}

	machine := h.Machine
	if machine == "" {
		machine = map[string]string{ArchX86: "pc-q35-", ArchARM64: "virt-"}[h.Arch] + "0"
	}
	_, err := SelectFirmware(h.Firmware, h.Arch, machine, false)
	h.UEFI = err == nil
	_, err = SelectFirmware(h.Firmware, h.Arch, machine, true)
	h.SecureBoot = err == nil && h.Arch == ArchX86

	h.MissingDevices = []string{}
	if h.QemuPath == "" {
		add("error", "qemu-missing", "QEMU is not installed.", "Run on the server: "+InstallCommand)
	} else {
		if !versionAtLeast(h.QemuVersion, MinQemuVersion) {
			add("error", "qemu-old", "QEMU "+h.QemuVersion+" is too old; version "+MinQemuVersion+" or newer is needed.", "Upgrade the operating system or install a newer QEMU.")
		}
		for _, d := range requiredDevices(h.Arch) {
			if !h.Devices[d] {
				h.MissingDevices = append(h.MissingDevices, d)
			}
		}
		sort.Strings(h.MissingDevices)
		if len(h.MissingDevices) > 0 {
			add("error", "devices-missing", "QEMU lacks devices the VM presets need.", "Install the matching QEMU module packages, or run: "+InstallCommand)
		}
		switch {
		case h.KVM:
		case !h.hasAccel("kvm"):
			add("warning", "kvm-not-built", "This QEMU has no KVM support, so VMs run in slow software emulation.", "Install your distribution's standard QEMU package.")
		case !h.KVMDevice:
			add("warning", "kvm-missing", "Hardware virtualization (KVM) is not available, so VMs run in slow software emulation.", "Turn on Intel VT-x or AMD-V in the BIOS / UEFI setup, or enable nested virtualization if this server is itself a VM.")
		default:
			add("warning", "kvm-denied", "ArozOS may not use /dev/kvm, so VMs run in slow software emulation.", "Run "+InstallCommand+" and restart ArozOS.")
		}
		if !h.Sandbox {
			add("warning", "no-sandbox", "QEMU was built without seccomp, so VMs run without the system call sandbox.", "")
		}
	}
	if h.QemuImgPath == "" {
		add("error", "qemu-img-missing", "qemu-img is not installed, so virtual disks cannot be created.", "Run on the server: "+InstallCommand)
	}
	if !h.UEFI {
		if h.Arch == ArchARM64 {
			add("error", "no-uefi", "No UEFI firmware for ARM64 is installed; ARM64 VMs need it.", "Run on the server: "+InstallCommand)
		} else {
			add("warning", "no-uefi", "No UEFI firmware is installed; only BIOS VMs can be created.", "Run on the server: "+InstallCommand)
		}
	}
	if h.Arch == ArchX86 {
		if h.UEFI && !h.SecureBoot {
			add("warning", "no-secure-boot", "No Secure Boot firmware with Microsoft keys: Windows 11 cannot be installed.", "Install the OVMF package with Secure Boot (ovmf on Debian and Ubuntu).")
		}
		if h.SwtpmPath == "" {
			add("warning", "no-swtpm", "swtpm is not installed: VMs cannot have a TPM, which Windows 11 needs.", "Run on the server: "+InstallCommand)
		}
	}
	if h.Root && h.RunAs == "" {
		add("warning", "runs-as-root", "ArozOS runs as root and the "+VMUser+" account is missing, so QEMU would keep running as root.", "Run "+InstallCommand+" to create the account.")
	}

	h.Ready = true
	for _, p := range h.Problems {
		if p.Level == "error" {
			h.Ready = false
		}
	}
}

// firstError returns the first error-level problem, for refusing to start.
func (h *HostInfo) firstError() *Problem {
	for i := range h.Problems {
		if h.Problems[i].Level == "error" {
			return &h.Problems[i]
		}
	}
	return nil
}
