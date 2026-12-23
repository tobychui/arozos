package sysfs

import (
	"path"
	"sort"
	"strconv"
	"strings"
)

// Mount is a file system on a block device
type Mount struct {
	Device string //kernel name, e.g. sda1 or dm-0
	Point  string //where it is mounted
	Type   string //e.g. ext4
}

// Mounts lists the mounted block devices, one entry per device with the
// shortest path it is mounted at. Bind mounts of a folder only count when the
// device is not mounted as a whole.
func Mounts(t Tree) []Mount {
	type found struct {
		Mount
		whole bool
	}
	best := map[string]found{}
	for _, line := range strings.Split(string(t.Bytes("proc/self/mountinfo")), "\n") {
		//36 35 98:0 /root /point rw,noatime master:1 - ext3 /dev/root rw
		left, right, ok := strings.Cut(line, " - ")
		a, b := strings.Fields(left), strings.Fields(right)
		if !ok || len(a) < 5 || len(b) < 2 {
			continue
		}
		device := ""
		if real := t.Real("sys/dev/block/" + a[2]); real != "" {
			device = path.Base(real)
		} else if source, ok := strings.CutPrefix(unescape(b[1]), "/dev/"); ok {
			//btrfs reports a number of its own; the source names the device
			if real := t.Real("dev/" + source); real != "" {
				source = path.Base(real)
			}
			device = source
		}
		if device == "" {
			continue
		}
		m := found{Mount{Device: device, Point: unescape(a[4]), Type: b[0]}, unescape(a[3]) == "/"}
		old, seen := best[device]
		if !seen || (m.whole && !old.whole) || (m.whole == old.whole && len(m.Point) < len(old.Point)) {
			best[device] = m
		}
	}
	out := make([]Mount, 0, len(best))
	for _, m := range best {
		out = append(out, m.Mount)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Device < out[j].Device })
	return out
}

// unescape turns the \040 the kernel writes for a space back into one
func unescape(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		out.WriteByte(s[i])
	}
	return out.String()
}

// DisksUnder lists the disks a block device is stored on: itself for a disk,
// the disk of a partition, and those below a RAID array or a mapped device
func DisksUnder(t Tree, device string) []string {
	seen, disks := map[string]bool{}, map[string]bool{}
	var walk func(name string)
	walk = func(name string) {
		if name == "" || name == "." || seen[name] {
			return
		}
		seen[name] = true
		real := t.Real("sys/class/block/" + name)
		if real == "" {
			return
		}
		if below := t.List(real + "/slaves"); len(below) > 0 {
			for _, b := range below {
				walk(b)
			}
			return
		}
		if Exists(t, real+"/partition") {
			walk(path.Base(path.Dir(real)))
			return
		}
		disks[name] = true
	}
	walk(device)
	out := make([]string, 0, len(disks))
	for d := range disks {
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}

// IsDisk tells if a name in /sys/block is a drive rather than something the
// kernel made up from others (loop, dm, md, zram) or a part of a memory card
func IsDisk(t Tree, name string) bool {
	for _, prefix := range []string{"loop", "ram", "zram", "dm-", "md", "nbd", "fd", "sr"} {
		if strings.HasPrefix(name, prefix) {
			return false
		}
	}
	if strings.HasPrefix(name, "mmcblk") && (strings.Contains(name, "boot") || strings.Contains(name, "rpmb")) {
		return false
	}
	return Exists(t, "sys/block/"+name+"/device")
}

// DiskModel is the product name of a disk, with its vendor when that says
// something
func DiskModel(t Tree, name string) string {
	dir := "sys/block/" + name + "/device/"
	model := Text(t, dir+"model")
	if model == "" {
		model = Text(t, dir+"name") //memory cards
	}
	vendor := Text(t, dir+"vendor")
	if vendor == "" || vendor == "ATA" || strings.HasPrefix(vendor, "0x") || strings.HasPrefix(model, vendor) {
		return strings.Join(strings.Fields(model), " ")
	}
	return strings.Join(strings.Fields(vendor+" "+model), " ")
}

// DiskKind is "ssd", "hdd" or "card"
func DiskKind(t Tree, name string) string {
	if strings.HasPrefix(name, "mmcblk") {
		return "card"
	}
	if Text(t, "sys/block/"+name+"/queue/rotational") == "1" {
		return "hdd"
	}
	return "ssd"
}

// DiskSize is the size of a disk or partition in bytes; the kernel counts in
// 512 byte sectors whatever the disk uses
func DiskSize(t Tree, name string) uint64 {
	n, _ := Uint(t, "sys/class/block/"+name+"/size")
	return n * 512
}
