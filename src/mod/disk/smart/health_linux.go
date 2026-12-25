//go:build linux

package smart

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// runSmartctl asks one disk; smartctl sets bits of its exit status for
// warnings too, so its output decides.
func runSmartctl(bin, dev string) ([]byte, error) {
	return exec.Command(bin, "-H", "-A", "-i", "-j", dev).Output()
}

// devicesOf finds the disks under path: the mount that holds it, then the
// disk of that partition, through device mapper and software RAID layers.
func devicesOf(path string) ([]string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		abs = real
	}
	f, err := os.Open("/proc/self/mounts")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	best, dev := "", ""
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		mnt := unescapeMount(fields[1])
		if mnt != "/" && abs != mnt && !strings.HasPrefix(abs, mnt+"/") {
			continue
		}
		if len(mnt) >= len(best) {
			best, dev = mnt, fields[0]
		}
	}
	if !strings.HasPrefix(dev, "/dev/") {
		return nil, ErrNoDisk
	}
	if real, err := filepath.EvalSymlinks(dev); err == nil {
		dev = real
	}
	var out []string
	for _, d := range disksOf(filepath.Base(dev), 0) {
		out = append(out, "/dev/"+d)
	}
	if len(out) == 0 {
		return nil, ErrNoDisk
	}
	return out, nil
}

// disksOf turns a block device name into the names of the whole disks
// under it.
func disksOf(name string, depth int) []string {
	if depth > 4 {
		return nil
	}
	sys := filepath.Join("/sys/class/block", name)
	if slaves, _ := os.ReadDir(filepath.Join(sys, "slaves")); len(slaves) > 0 {
		var out []string
		for _, s := range slaves {
			out = append(out, disksOf(s.Name(), depth+1)...)
		}
		return out
	}
	if _, err := os.Stat(filepath.Join(sys, "partition")); err == nil {
		real, err := filepath.EvalSymlinks(sys)
		if err != nil {
			return nil
		}
		return disksOf(filepath.Base(filepath.Dir(real)), depth+1)
	}
	if _, err := os.Stat(sys); err != nil {
		return nil
	}
	return []string{name}
}

// unescapeMount undoes the octal escapes of spaces and tabs in
// /proc/self/mounts.
func unescapeMount(s string) string {
	r := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return r.Replace(s)
}

// DisksOf names the physical disks under path, so that two drives on one
// disk can be told from two disks.
func DisksOf(path string) ([]string, error) { return devicesOf(path) }
