//go:build windows

package smart

import (
	"os/exec"
	"path/filepath"
	"syscall"
)

// runSmartctl asks one disk. CREATE_NO_WINDOW gives smartctl no console,
// so it cannot share or touch the one ArozOS runs in. smartctl sets bits of
// its exit status for warnings too, so its output decides.
func runSmartctl(bin, dev string) ([]byte, error) {
	cmd := exec.Command(bin, "-H", "-A", "-i", "-j", dev)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x08000000} // CREATE_NO_WINDOW
	return cmd.Output()
}

// devicesOf names the disk under path by its drive letter, which smartctl
// takes for the physical disk that holds it.
func devicesOf(path string) ([]string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	vol := filepath.VolumeName(abs)
	if len(vol) != 2 || vol[1] != ':' {
		return nil, ErrNoDisk // a network share
	}
	return []string{vol}, nil
}
