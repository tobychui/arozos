package qemu

/*
	platform.go

	Everything that touches the operating system goes through the platform
	interface: running QEMU, qemu-img and swtpm, reading /proc, signals,
	ownership. The Linux implementation is platform_linux.go; other systems
	get platform_other.go, which reports VMs as unsupported. Tests swap in a
	fake to run the whole manager without QEMU.
*/

import (
	"errors"
)

var errNotSupported = errors.New("virtual machines are only supported on Linux (x86_64 and ARM64)")

// DiskInfo describes a disk image.
type DiskInfo struct {
	Format      string          `json:"format"`
	VirtualSize int64           `json:"virtualSize"`
	ActualSize  int64           `json:"actualSize"`
	References  []string        `json:"-"` // files the image names: backing file, data file, extents
	Snapshots   []ImageSnapshot `json:"-"` // internal snapshots of a qcow2
}

// ImageSnapshot is one internal snapshot of a qcow2 image.
type ImageSnapshot struct {
	Tag         string
	VMStateSize int64 // bytes of saved memory, 0 for a disk-only snapshot
	Date        int64
}

// Image formats ConvertImage writes.
const (
	OutQcow2      = "qcow2"
	OutVMDKStream = "vmdk-stream" // streamOptimized VMDK, the disk format of OVA packages
)

// Snapshot operations on a powered off image.
const (
	SnapCreate = "create"
	SnapApply  = "apply"
	SnapDelete = "delete"
)

// QEMULaunch starts one VM's QEMU.
type QEMULaunch struct {
	ID      string
	Binary  string
	Args    []string
	LogPath string
	Scope   bool   // run in its own systemd scope so it outlives ArozOS
	Before  string // the ArozOS unit, so the scope is stopped after it on shutdown
}

// TPMLaunch starts one VM's swtpm.
type TPMLaunch struct {
	ID       string
	Binary   string
	StateDir string
	Socket   string
	PidFile  string
	LogPath  string
	RunAs    string
	Scope    bool
	Before   string
}

type platform interface {
	DetectHost() *HostInfo
	CreateDisk(qemuImg, path string, sizeGiB int) error
	ConvertToQcow2(qemuImg, src, dst string) error
	DiskInfo(qemuImg, path string) (DiskInfo, error)
	ResizeDisk(qemuImg, path, format string, size int64) error
	// ConvertImage writes src (of format) as a new dst in outFormat (OutQcow2
	// or OutVMDKStream), reporting progress in percent. Internal snapshots
	// are not copied.
	ConvertImage(qemuImg, src, format, dst, outFormat string, progress func(float64)) error
	// Snapshot creates, applies or deletes an internal snapshot of an image no VM holds open.
	Snapshot(qemuImg, path, op, tag string) error
	StartQEMU(l QEMULaunch) (pid int, err error)
	StartTPM(l TPMLaunch) (pid int, err error)
	// Alive reports whether pid runs and its command line contains marker.
	// An empty marker asks only whether it runs: a process that is starting
	// its next program shows an empty command line for a moment.
	Alive(pid int, marker string) bool
	CPUTicks(pid int) (uint64, error)
	RSS(pid int) (int64, error)
	Signal(pid int, kill bool) error
	FreeSpace(path string) (free, total uint64, ok bool)
	HostShuttingDown() bool
	OwnUnit() string
	Chown(path string, uid, gid int) error
	LookupAccount(name string) (uid, gid int, err error)
	// RuntimeBase is where root keeps VM sockets ("" to use the ArozOS folder).
	RuntimeBase() string
	// Reachable reports whether uid/gid may enter every folder above path.
	Reachable(path string, uid, gid int) bool
}

// clockTicks is USER_HZ, the unit of /proc CPU times; 100 on every Linux architecture ArozOS supports.
const clockTicks = 100
