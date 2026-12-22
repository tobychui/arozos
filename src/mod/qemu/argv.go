package qemu

/*
	argv.go

	BuildArgs turns a VM definition into a QEMU argument list. It is a pure
	function: everything it needs about the host comes in LaunchSpec, so the
	exact command line of every preset is covered by tests.

	Strings inside QEMU's "key=value,key=value" options have their commas
	doubled. Block devices use -blockdev JSON instead, which needs no escaping
	at all, so file names can never inject options.
*/

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
)

// LaunchSpec is what BuildArgs needs besides the definition.
type LaunchSpec struct {
	Arch       string    // host architecture
	KVM        bool      // KVM is usable
	VMDir      string    // the VM folder (disks, nvram)
	RunDir     string    // sockets and pid file
	Firmware   *Firmware // UEFI firmware, nil for BIOS
	CDROMPaths []string  // resolved disc per cfg.CDROMs entry, "" for an empty drive
	RunAs      string    // drop to this account after start-up (ArozOS runs as root)
	RunWith    bool      // QEMU 9.1+ spells it -run-with user=
	Sandbox    bool      // QEMU has seccomp
	Paused     bool      // start paused (-S): ArozOS loads a snapshot before the guest runs
}

// Runtime file names inside the run folder.
const (
	qmpSocketName = "qmp.sock"
	vncSocketName = "vnc.sock"
	qgaSocketName = "qga.sock"
	tpmSocketName = "swtpm.sock"
	pidFileName   = "qemu.pid"
	tpmPidName    = "swtpm.pid"
	startedName   = "started"
)

// ProcessMarker is the process name of a VM's QEMU, used to find it again.
func ProcessMarker(id string) string { return "arozos-vm-" + id }

// optEscape doubles the commas of a value placed inside a QEMU option.
func optEscape(s string) string { return strings.ReplaceAll(s, ",", ",,") }

func blockdev(v map[string]interface{}) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// DiskFormat is the image format QEMU should use for a disk file name.
func DiskFormat(file string) string {
	if strings.HasSuffix(file, ".qcow2") {
		return "qcow2"
	}
	return "raw"
}

// BuildArgs returns the QEMU arguments (without the program name).
func BuildArgs(cfg *VMConfig, s LaunchSpec) ([]string, error) {
	if cfg.Arch != s.Arch {
		return nil, fmt.Errorf("this VM is for %s but the host is %s", cfg.Arch, s.Arch)
	}
	if cfg.Firmware == FirmwareUEFI && s.Firmware == nil {
		return nil, errors.New("no UEFI firmware selected")
	}
	if len(s.CDROMPaths) != len(cfg.CDROMs) {
		return nil, errors.New("internal error: CD paths do not match the CD drives")
	}
	x86 := cfg.Arch == ArchX86
	accel := "tcg"
	if s.KVM {
		accel = "kvm"
	}

	args := []string{
		"-name", "guest=" + optEscape(cfg.Name) + ",process=" + ProcessMarker(cfg.ID) + ",debug-threads=on",
		"-uuid", cfg.UUID,
		"-no-user-config", "-nodefaults",
		"-display", "none",
	}

	// Machine, accelerator and firmware.
	machine := []string{cfg.Machine}
	var pre []string
	if s.Firmware != nil && cfg.Firmware == FirmwareUEFI {
		machine = append(machine, "pflash0=fw-code", "pflash1=fw-vars")
		pre = append(pre,
			"-blockdev", blockdev(map[string]interface{}{"driver": "file", "filename": s.Firmware.Executable, "node-name": "fw-code-file", "read-only": true}),
			"-blockdev", blockdev(map[string]interface{}{"driver": "raw", "file": "fw-code-file", "node-name": "fw-code", "read-only": true}),
			"-blockdev", blockdev(map[string]interface{}{"driver": "file", "filename": filepath.Join(s.VMDir, nvramFile), "node-name": "fw-vars-file"}),
			"-blockdev", blockdev(map[string]interface{}{"driver": "qcow2", "file": "fw-vars-file", "node-name": "fw-vars"}),
		)
		if s.Firmware.Has("requires-smm") && x86 {
			machine = append(machine, "smm=on")
			pre = append(pre, "-global", "driver=cfi.pflash01,property=secure,value=on")
		}
	}
	if !x86 {
		if s.KVM {
			machine = append(machine, "gic-version=host")
		} else {
			machine = append(machine, "gic-version=max")
		}
	}
	args = append(args, "-machine", strings.Join(machine, ","), "-accel", accel)
	args = append(args, pre...)

	// Processor, memory, clock.
	model := cfg.CPU.Model
	if model == "" || model == "host" {
		model = "host"
		if !s.KVM {
			model = "max"
		}
	}
	if cfg.HyperV && s.KVM && x86 {
		model += ",hv_relaxed,hv_vapic,hv_spinlocks=0x1fff,hv_vpindex,hv_runtime,hv_synic,hv_stimer,hv_time,hv_frequencies"
	}
	n := strconv.Itoa(cfg.CPU.Cores)
	args = append(args,
		"-cpu", model,
		"-smp", n+",sockets=1,cores="+n+",threads=1",
		"-m", strconv.Itoa(cfg.MemoryMiB),
	)
	if cfg.LocalTime {
		args = append(args, "-rtc", "base=localtime")
	} else {
		args = append(args, "-rtc", "base=utc")
	}

	// Control and display sockets; the guest agent channel.
	args = append(args,
		"-qmp", "unix:"+optEscape(filepath.Join(s.RunDir, qmpSocketName))+",server=on,wait=off",
		"-vnc", "unix:"+optEscape(filepath.Join(s.RunDir, vncSocketName)),
		"-pidfile", filepath.Join(s.RunDir, pidFileName),
		"-chardev", "socket,id=qga0,path="+optEscape(filepath.Join(s.RunDir, qgaSocketName))+",server=on,wait=off",
		"-device", "virtio-serial-pci,id=vser0",
		"-device", "virtserialport,bus=vser0.0,chardev=qga0,name=org.qemu.guest_agent.0",
	)

	// USB tablet keeps the guest pointer under the browser pointer.
	args = append(args, "-device", "qemu-xhci,id=xhci", "-device", "usb-tablet,bus=xhci.0")
	if !x86 {
		args = append(args, "-device", "usb-kbd,bus=xhci.0")
	}

	switch cfg.Display.Adapter {
	case DisplayStd:
		args = append(args, "-device", "VGA,id=video0")
	case DisplayVirtio:
		if x86 {
			args = append(args, "-device", "virtio-vga,id=video0")
		} else {
			args = append(args, "-device", "virtio-gpu-pci,id=video0")
		}
	case DisplayRamfb:
		args = append(args, "-device", "ramfb,id=video0")
	}

	// Storage.
	sataPort, scsi := 0, false
	busFor := func(bus string) (string, error) {
		switch bus {
		case BusSATA:
			if sataPort >= maxSATAPorts {
				return "", errors.New("too many SATA devices")
			}
			sataPort++
			return "ide." + strconv.Itoa(sataPort-1), nil
		case BusSCSI:
			if !scsi {
				scsi = true
				args = append(args, "-device", "virtio-scsi-pci,id=scsi0")
			}
			return "scsi0.0", nil
		}
		return "", nil
	}
	boot := func(n int) string {
		if n > 0 {
			return ",bootindex=" + strconv.Itoa(n)
		}
		return ""
	}
	for i, d := range cfg.Disks {
		node := "disk" + strconv.Itoa(i)
		args = append(args,
			"-blockdev", blockdev(map[string]interface{}{"driver": "file", "filename": filepath.Join(s.VMDir, d.File), "node-name": node + "-file", "discard": "unmap"}),
			"-blockdev", blockdev(map[string]interface{}{"driver": DiskFormat(d.File), "file": node + "-file", "node-name": node, "discard": "unmap", "detect-zeroes": "unmap"}),
		)
		bus, err := busFor(d.Bus)
		if err != nil {
			return nil, err
		}
		props := "drive=" + node + ",id=" + node + "-dev,werror=stop,rerror=stop" + boot(d.Boot)
		switch d.Bus {
		case BusSATA:
			args = append(args, "-device", "ide-hd,bus="+bus+","+props)
		case BusSCSI:
			args = append(args, "-device", "scsi-hd,bus="+bus+","+props)
		case BusVirtio:
			args = append(args, "-device", "virtio-blk-pci,"+props)
		default:
			return nil, errors.New("unknown disk bus " + d.Bus)
		}
	}
	for i, cd := range cfg.CDROMs {
		id := "cd" + strconv.Itoa(i)
		drive := ""
		if p := s.CDROMPaths[i]; p != "" {
			node := id + "-media"
			args = append(args,
				"-blockdev", blockdev(map[string]interface{}{"driver": "file", "filename": p, "node-name": node + "-file", "read-only": true}),
				"-blockdev", blockdev(map[string]interface{}{"driver": "raw", "file": node + "-file", "node-name": node, "read-only": true}),
			)
			drive = ",drive=" + node
		}
		bus, err := busFor(cd.Bus)
		if err != nil {
			return nil, err
		}
		switch cd.Bus {
		case BusSATA:
			args = append(args, "-device", "ide-cd,bus="+bus+",id="+id+drive+boot(cd.Boot))
		case BusSCSI:
			args = append(args, "-device", "scsi-cd,bus="+bus+",id="+id+drive+boot(cd.Boot))
		default:
			return nil, errors.New("unknown CD drive bus " + cd.Bus)
		}
	}

	// Network: QEMU's built-in NAT.
	if cfg.Network.Enabled {
		netdev := "user,id=net0"
		for _, f := range cfg.Network.Forwards {
			netdev += fmt.Sprintf(",hostfwd=%s:%s:%d-:%d", f.Proto, f.Bind, f.HostPort, f.GuestPort)
		}
		dev := map[string]string{NICE1000e: "e1000e", NICVirtio: "virtio-net-pci", NICRTL8139: "rtl8139"}[cfg.Network.Model]
		if dev == "" {
			return nil, errors.New("unknown network adapter " + cfg.Network.Model)
		}
		args = append(args, "-netdev", netdev, "-device", dev+",netdev=net0,mac="+cfg.Network.MAC)
	}

	// TPM 2.0 through swtpm.
	if cfg.TPM {
		dev := "tpm-tis"
		if !x86 {
			dev = "tpm-tis-device"
		}
		args = append(args,
			"-chardev", "socket,id=chrtpm,path="+optEscape(filepath.Join(s.RunDir, tpmSocketName)),
			"-tpmdev", "emulator,id=tpm0,chardev=chrtpm",
			"-device", dev+",tpmdev=tpm0",
		)
	}

	// Least privilege: seccomp, and no root once the guest runs.
	if s.Sandbox {
		sb := "on,obsolete=deny,spawn=deny,resourcecontrol=deny"
		if s.RunAs == "" {
			// Dropping to RunAs needs setuid, so only block it when QEMU stays as it is.
			sb += ",elevateprivileges=deny"
		}
		args = append(args, "-sandbox", sb)
	}
	if s.RunAs != "" {
		if s.RunWith {
			args = append(args, "-run-with", "user="+optEscape(s.RunAs))
		} else {
			args = append(args, "-runas", s.RunAs)
		}
	}
	if s.Paused {
		// Not -loadvm: it looks for the memory in the first image (the UEFI
		// variables), while snapshot-save put it into the first disk.
		args = append(args, "-S")
	}
	return args, nil
}
