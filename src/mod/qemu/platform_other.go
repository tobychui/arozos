//go:build !linux

package qemu

/*
	platform_other.go

	Virtual machines are Linux-only for now (see PROPOSAL.md). On other
	systems the package still builds and reports itself as unsupported.
*/

import (
	"runtime"
	"time"
)

type otherPlatform struct{}

func newPlatform() platform { return otherPlatform{} }

func (otherPlatform) DetectHost() *HostInfo {
	h := &HostInfo{OS: runtime.GOOS, Arch: hostArch(), CPUThreads: runtime.NumCPU(), CheckedAt: time.Now().Unix()}
	h.finish()
	return h
}

func (otherPlatform) CreateDisk(string, string, int) error           { return errNotSupported }
func (otherPlatform) ConvertToQcow2(string, string, string) error    { return errNotSupported }
func (otherPlatform) DiskInfo(string, string) (DiskInfo, error)      { return DiskInfo{}, errNotSupported }
func (otherPlatform) ResizeDisk(string, string, string, int64) error { return errNotSupported }
func (otherPlatform) Snapshot(string, string, string, string) error  { return errNotSupported }
func (otherPlatform) ConvertImage(string, string, string, string, string, func(float64)) error {
	return errNotSupported
}
func (otherPlatform) StartQEMU(QEMULaunch) (int, error)       { return 0, errNotSupported }
func (otherPlatform) StartTPM(TPMLaunch) (int, error)         { return 0, errNotSupported }
func (otherPlatform) Alive(int, string) bool                  { return false }
func (otherPlatform) CPUTicks(int) (uint64, error)            { return 0, errNotSupported }
func (otherPlatform) RSS(int) (int64, error)                  { return 0, errNotSupported }
func (otherPlatform) Signal(int, bool) error                  { return errNotSupported }
func (otherPlatform) FreeSpace(string) (uint64, uint64, bool) { return 0, 0, false }
func (otherPlatform) HostShuttingDown() bool                  { return false }
func (otherPlatform) OwnUnit() string                         { return "" }
func (otherPlatform) Chown(string, int, int) error            { return errNotSupported }
func (otherPlatform) LookupAccount(string) (int, int, error)  { return 0, 0, errNotSupported }
func (otherPlatform) RuntimeBase() string                     { return "" }
func (otherPlatform) Reachable(string, int, int) bool         { return false }
