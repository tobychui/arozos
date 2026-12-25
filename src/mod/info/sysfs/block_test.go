package sysfs

import (
	"reflect"
	"testing"
)

// A server with a disk holding LVM, two disks in a RAID, a card and a loop
var blockTree = Map{
	"proc/self/mountinfo": `25 1 253:0 / / rw,relatime shared:1 - ext4 /dev/mapper/vg-root rw
26 25 8:1 / /boot rw - ext4 /dev/sda1 rw
27 25 8:1 /grub /mnt/grub rw - ext4 /dev/sda1 rw
28 25 9:0 / /srv/my\040data rw - xfs /dev/md0 rw
29 25 9:0 / /srv/a/longer/way rw - xfs /dev/md0 rw
30 25 0:45 /@home /home rw - btrfs /dev/sdd1 rw
31 25 0:5 / /proc rw - proc proc rw
broken line
`,
	"sys/dev/block/253:0":                             "-> ../../devices/virtual/block/dm-0",
	"sys/dev/block/8:1":                               "-> ../../devices/pci/ata1/block/sda/sda1",
	"sys/dev/block/9:0":                               "-> ../../devices/virtual/block/md0",
	"dev/sdd1":                                        "",
	"sys/devices/pci/ata1/model":                      "Samsung SSD 860 EVO 500GB\n",
	"sys/devices/pci/ata1/vendor":                     "ATA     \n",
	"sys/devices/pci/ata1/block/sda/size":             "1000\n",
	"sys/devices/pci/ata1/block/sda/device":           "-> ../../../ata1",
	"sys/devices/pci/ata1/block/sda/queue/rotational": "0\n",
	"sys/devices/pci/ata1/block/sda/sda1/partition":   "1\n",
	"sys/devices/pci/ata1/block/sda/sda2/partition":   "2\n",
	"sys/devices/pci/ata1/block/sda/sda2/size":        "8\n",
	"sys/devices/pci/ata2/model":                      "Ultra   Fit\n",
	"sys/devices/pci/ata2/vendor":                     "SanDisk\n",
	"sys/devices/pci/ata2/block/sdb/device":           "-> ../../../ata2",
	"sys/devices/pci/ata2/block/sdb/queue/rotational": "1\n",
	"sys/devices/pci/ata3/block/sdc/device":           "-> ../../../ata3",
	"sys/devices/pci/mmc/name":                        "SD32G\n",
	"sys/devices/pci/mmc/block/mmcblk0/device":        "-> ../../../mmc",
	"sys/devices/virtual/block/dm-0/slaves/sda2":      "-> ../../../../pci/ata1/block/sda/sda2",
	"sys/devices/virtual/block/md0/slaves/sdb":        "-> ../../../../pci/ata2/block/sdb",
	"sys/devices/virtual/block/md0/slaves/sdc":        "-> ../../../../pci/ata3/block/sdc",
	"sys/devices/virtual/block/loop0/size":            "8\n",
	"sys/block/sda":                                   "-> ../devices/pci/ata1/block/sda",
	"sys/block/sdb":                                   "-> ../devices/pci/ata2/block/sdb",
	"sys/block/mmcblk0":                               "-> ../devices/pci/mmc/block/mmcblk0",
	"sys/block/loop0":                                 "-> ../devices/virtual/block/loop0",
	"sys/class/block/sda":                             "-> ../../devices/pci/ata1/block/sda",
	"sys/class/block/sda1":                            "-> ../../devices/pci/ata1/block/sda/sda1",
	"sys/class/block/sda2":                            "-> ../../devices/pci/ata1/block/sda/sda2",
	"sys/class/block/sdb":                             "-> ../../devices/pci/ata2/block/sdb",
	"sys/class/block/sdc":                             "-> ../../devices/pci/ata3/block/sdc",
	"sys/class/block/dm-0":                            "-> ../../devices/virtual/block/dm-0",
	"sys/class/block/md0":                             "-> ../../devices/virtual/block/md0",
}

func TestMounts(t *testing.T) {
	want := []Mount{{"dm-0", "/", "ext4"}, {"md0", "/srv/my data", "xfs"}, {"sda1", "/boot", "ext4"}, {"sdd1", "/home", "btrfs"}}
	if got := Mounts(blockTree); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestDisksUnder(t *testing.T) {
	cases := map[string][]string{
		"sda": {"sda"}, "sda1": {"sda"}, "dm-0": {"sda"}, "md0": {"sdb", "sdc"}, "nothing": {}, "": {},
	}
	for in, want := range cases {
		if got := DisksUnder(blockTree, in); !reflect.DeepEqual(got, want) {
			t.Errorf("DisksUnder(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestDiskFacts(t *testing.T) {
	cases := []struct {
		name        string
		disk        bool
		model, kind string
	}{
		{"sda", true, "Samsung SSD 860 EVO 500GB", "ssd"},
		{"sdb", true, "SanDisk Ultra Fit", "hdd"},
		{"mmcblk0", true, "SD32G", "card"},
		{"mmcblk0boot0", false, "", "card"},
		{"loop0", false, "", "ssd"},
		{"sdz", false, "", "ssd"},
	}
	for _, c := range cases {
		if got := IsDisk(blockTree, c.name); got != c.disk {
			t.Errorf("IsDisk(%s) = %v", c.name, got)
		}
		if got := DiskModel(blockTree, c.name); got != c.model {
			t.Errorf("DiskModel(%s) = %q", c.name, got)
		}
		if got := DiskKind(blockTree, c.name); got != c.kind {
			t.Errorf("DiskKind(%s) = %q", c.name, got)
		}
	}
	if got := DiskSize(blockTree, "sda"); got != 512000 {
		t.Errorf("DiskSize = %d", got)
	}
}

func TestUnescape(t *testing.T) {
	for in, want := range map[string]string{`a\040b`: "a b", `a\134b`: `a\b`, `end\04`: `end\04`, `\999`: `\999`, "plain": "plain"} {
		if got := unescape(in); got != want {
			t.Errorf("unescape(%q) = %q, want %q", in, got, want)
		}
	}
}
