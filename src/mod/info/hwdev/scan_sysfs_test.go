package hwdev

import (
	"reflect"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/info/sysfs"
)

// folder adds the files of a device to a tree
func folder(t sysfs.Map, at string, files map[string]string) {
	for name, content := range files {
		if !strings.HasPrefix(content, "-> ") {
			content += "\n"
		}
		t[at+"/"+name] = content
	}
}

// homeServer has two SATA disks (one with LVM, one in a RAID array with a USB
// disk), an NVMe disk, network, graphics, sound, a hub with a keyboard and a
// camera, a serial port and a laptop battery
func homeServer() sysfs.Map {
	t := sysfs.Map{}
	pci := "sys/devices/pci0000:00/"
	bus := func(kind, name, at string) { t["sys/bus/"+kind+"/devices/"+name] = "-> /" + at }
	class := func(kind, name, at string) { t["sys/class/"+kind+"/"+name] = "-> /" + at }

	sata := pci + "0000:00:17.0"
	bus("pci", "0000:00:17.0", sata)
	folder(t, sata, map[string]string{"vendor": "0x8086", "device": "0xa102", "class": "0x010601", "revision": "0x31", "driver": "-> /sys/bus/pci/drivers/ahci"})
	t["sys/bus/pci/drivers/ahci/module/version"] = "3.0\n"
	bridge := pci + "0000:00:1d.0"
	bus("pci", "0000:00:1d.0", bridge)
	folder(t, bridge, map[string]string{"vendor": "0x8086", "device": "0xa118", "class": "0x060400"})
	nvme := bridge + "/0000:03:00.0"
	bus("pci", "0000:03:00.0", nvme)
	folder(t, nvme, map[string]string{"vendor": "0x144d", "device": "0xa808", "class": "0x010802", "current_link_speed": "8.0 GT/s PCIe",
		"max_link_speed": "16.0 GT/s PCIe", "current_link_width": "4", "max_link_width": "4", "subsystem_vendor": "0x144d", "subsystem_device": "0xa801", "driver": "-> /sys/bus/pci/drivers/nvme"})
	t["sys/bus/pci/drivers/nvme/bind"] = ""
	lan := pci + "0000:00:1f.6"
	bus("pci", "0000:00:1f.6", lan)
	folder(t, lan, map[string]string{"vendor": "0x8086", "device": "0x15b8", "class": "0x020000", "current_link_width": "63"})
	folder(t, lan+"/net/eno1", map[string]string{"address": "00:11:22:33:44:55", "operstate": "up", "speed": "1000", "device": "-> ../../../0000:00:1f.6"})
	class("net", "eno1", lan+"/net/eno1")
	folder(t, "sys/devices/virtual/net/docker0", map[string]string{"operstate": "up"})
	class("net", "docker0", "sys/devices/virtual/net/docker0")
	gpu := pci + "0000:00:02.0"
	bus("pci", "0000:00:02.0", gpu)
	folder(t, gpu, map[string]string{"vendor": "0x8086", "device": "0x5912", "class": "0x030000"})
	t[gpu+"/drm/card0/dev"] = "226:0\n"
	class("drm", "card0", gpu+"/drm/card0")
	t[gpu+"/drm/card0/card0-HDMI-A-1/status"] = "connected\n"
	t[gpu+"/drm/card0/card0-HDMI-A-1/edid"] = string(testEDID())
	class("drm", "card0-HDMI-A-1", gpu+"/drm/card0/card0-HDMI-A-1")
	t[gpu+"/drm/card0/card0-DP-1/status"] = "disconnected\n"
	class("drm", "card0-DP-1", gpu+"/drm/card0/card0-DP-1")
	hda := pci + "0000:00:1f.3"
	bus("pci", "0000:00:1f.3", hda)
	folder(t, hda, map[string]string{"vendor": "0x8086", "device": "0xa170", "class": "0x040300"})
	t[hda+"/sound/card0/id"] = "PCH\n"
	class("sound", "card0", hda+"/sound/card0")
	t["sys/class/sound/timer"] = ""
	t["proc/asound/cards"] = " 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n                      HDA Intel PCH at 0xdf240000 irq 131\n"

	disk := func(at, name, model, rotational, size string, parts map[string]string) {
		dir := at + "/block/" + name
		folder(t, at, map[string]string{"model": model, "vendor": "ATA     ", "rev": "0A82"})
		folder(t, dir, map[string]string{"size": size, "removable": "0", "device": "-> /" + at, "queue/rotational": rotational})
		t["sys/block/"+name] = "-> /" + dir
		class("block", name, dir)
		for part, size := range parts {
			folder(t, dir+"/"+part, map[string]string{"partition": part[len(name):], "size": size})
			class("block", part, dir+"/"+part)
		}
	}
	sda := sata + "/ata1/host0/target0:0:0/0:0:0:0"
	disk(sda, "sda", "WDC WD40EFRX-68N32N0", "1", "7814037168", map[string]string{"sda1": "2048", "sda2": "7814035120"})
	t[sda+"/vpd_pg80"] = "\x00\x80\x00\x08WD-ABC12"
	disk(sata+"/ata2/host1/target1:0:0/1:0:0:0", "sdb", "ST4000", "1", "7814037168", nil)
	t["sys/class/ata_link/link1/sata_spd"] = "6.0 Gbps\n"
	t["sys/class/ata_link/link2/sata_spd"] = "<unknown>\n"
	ssd := nvme + "/nvme/nvme0/nvme0n1"
	folder(t, nvme+"/nvme/nvme0", map[string]string{"model": "Samsung SSD 970 EVO 500GB", "serial": "S5H7", "firmware_rev": "2B2QEXE7"})
	folder(t, ssd, map[string]string{"size": "976773168", "removable": "0", "device": "-> /" + nvme + "/nvme/nvme0", "queue/rotational": "0"})
	folder(t, ssd+"/nvme0n1p1", map[string]string{"partition": "1", "size": "1000"})
	t["sys/block/nvme0n1"] = "-> /" + ssd
	class("block", "nvme0n1", ssd)
	class("block", "nvme0n1p1", ssd+"/nvme0n1p1")
	t["sys/block/loop0/size"] = "8\n"
	optical := sata + "/ata3/host2/target2:0:0/2:0:0:0"
	folder(t, optical, map[string]string{"model": "DVDRAM GH24", "vendor": "HL-DT-ST"})
	t[optical+"/block/sr0/device"] = "-> /" + optical
	t["sys/block/sr0"] = "-> /" + optical + "/block/sr0"

	dm := "sys/devices/virtual/block/dm-0"
	folder(t, dm, map[string]string{"size": "7000", "dm/name": "vg-data", "slaves/sda2": "-> /" + sda + "/block/sda/sda2"})
	class("block", "dm-0", dm)
	t[sda+"/block/sda/sda2/holders/dm-0"] = "-> /" + dm
	md := "sys/devices/virtual/block/md0"
	folder(t, md, map[string]string{"size": "5000", "md/level": "raid1", "md/degraded": "1", "md/array_state": "clean",
		"slaves/sdb": "-> /" + sata + "/ata2/host1/target1:0:0/1:0:0:0/block/sdb"})
	t["sys/block/md0"] = "-> /" + md
	class("block", "md0", md)
	t[sata+"/ata2/host1/target1:0:0/1:0:0:0/block/sdb/holders/md0"] = "-> /" + md
	t["sys/dev/block/8:1"] = "-> /" + sda + "/block/sda/sda1"
	t["sys/dev/block/253:0"] = "-> /" + dm
	t["sys/dev/block/9:0"] = "-> /" + md
	t["proc/self/mountinfo"] = "1 0 8:1 / /boot rw - ext4 /dev/sda1 rw\n2 0 253:0 / /srv rw - xfs /dev/mapper/vg-data rw\n3 0 9:0 / /mnt/raid rw - ext4 /dev/md0 rw\n"

	xhci := pci + "0000:00:14.0"
	bus("pci", "0000:00:14.0", xhci)
	folder(t, xhci, map[string]string{"vendor": "0x8086", "device": "0xa12f", "class": "0x0c0330"})
	usb := func(name, at string, files map[string]string, faces ...string) {
		bus("usb", name, at)
		folder(t, at, files)
		for i, f := range faces {
			p := strings.Split(f, "/")
			face := at + "/" + name + ":1." + itoa(i)
			folder(t, face, map[string]string{"bInterfaceClass": p[0], "bInterfaceSubClass": p[1], "bInterfaceProtocol": p[2], "driver": "-> /sys/bus/usb/drivers/" + p[3]})
			t["sys/bus/usb/drivers/"+p[3]+"/bind"] = ""
		}
	}
	root := xhci + "/usb1"
	usb("usb1", root, map[string]string{"idVendor": "1d6b", "idProduct": "0002", "product": "xHCI Host Controller", "manufacturer": "Linux 6.1 xhci-hcd",
		"serial": "0000:00:14.0", "version": " 2.00", "speed": "480", "maxchild": "4", "busnum": "1", "bMaxPower": "0mA"}, "09/00/00/hub")
	bus("usb", "1-0:1.0", root+"/1-0:1.0")
	t[root+"/1-0:1.0/usb1-port4/connect_type"] = "not used\n"
	t[root+"/1-0:1.0/usb1-port1/connect_type"] = "hotplug\n"
	hub := root + "/1-2"
	usb("1-2", hub, map[string]string{"idVendor": "05e3", "idProduct": "0610", "product": "USB2.1 Hub", "manufacturer": "GenesysLogic", "version": " 2.10",
		"speed": "480", "maxchild": "2", "busnum": "1", "bMaxPower": "100mA"}, "09/00/00/hub")
	usb("1-2.1", hub+"/1-2.1", map[string]string{"idVendor": "046d", "idProduct": "c31c", "product": "USB Keyboard", "manufacturer": "Logitech", "version": " 1.10",
		"speed": "1.5", "maxchild": "0", "busnum": "1", "bMaxPower": "90mA"}, "03/01/01/usbhid", "03/00/00/usbhid")
	usb("1-2.2", hub+"/1-2.2", map[string]string{"idVendor": "046d", "idProduct": "0825", "version": " 2.00", "speed": "480", "maxchild": "0", "busnum": "1"}, "0e/01/00/uvcvideo", "01/01/00/snd-usb-audio")
	for _, v := range []string{"video0", "video1"} {
		t[hub+"/1-2.2/1-2.2:1.0/video4linux/"+v+"/name"] = "UVC Camera\n"
		class("video4linux", v, hub+"/1-2.2/1-2.2:1.0/video4linux/"+v)
	}
	t[hub+"/1-2.1/1-2.1:1.0/input/input5/name"] = "Logitech USB Keyboard\n"
	class("input", "input5", hub+"/1-2.1/1-2.1:1.0/input/input5")
	stick := root + "/1-3"
	usb("1-3", stick, map[string]string{"idVendor": "0781", "idProduct": "5583", "product": "Ultra Fit", "version": " 2.10", "speed": "480", "maxchild": "0", "busnum": "1"}, "08/06/50/usb-storage")
	disk(stick+"/1-3:1.0/host6/target6:0:0/6:0:0:0", "sdc", "Ultra Fit", "0", "100", nil)

	kbd := "sys/devices/platform/i8042/serio0/input/input3"
	folder(t, kbd, map[string]string{"name": "AT Translated Set 2 keyboard", "phys": "isa0060/serio0/input0", "capabilities/ev": "120013",
		"capabilities/key": "402000000 3803078f800d001 feffffdfffefffff fffffffffffffffe", "capabilities/rel": "0"})
	class("input", "input3", kbd)
	folder(t, "sys/devices/LNXSYSTM:00/LNXPWRBN:00/input/input0", map[string]string{"name": "Power Button", "capabilities/ev": "3", "capabilities/key": "10000000000000 0"})
	class("input", "input0", "sys/devices/LNXSYSTM:00/LNXPWRBN:00/input/input0")
	for name, kind := range map[string]string{"ttyS0": "4", "ttyS1": "0"} {
		folder(t, "sys/devices/pnp0/00:01/tty/"+name, map[string]string{"type": kind, "device": "-> /sys/devices/pnp0/00:01"})
		class("tty", name, "sys/devices/pnp0/00:01/tty/"+name)
	}
	t["sys/class/tty/tty1/dev"] = "4:1\n"
	bat := "sys/devices/LNXSYSTM:00/PNP0C0A:00/power_supply/BAT0"
	folder(t, bat, map[string]string{"type": "Battery", "manufacturer": "SANYO", "model_name": "45N1", "technology": "Li-ion", "capacity": "87",
		"energy_full": "40000", "energy_full_design": "50000", "cycle_count": "312"})
	class("power_supply", "BAT0", bat)
	folder(t, "sys/devices/LNXSYSTM:00/ACPI0003:00/power_supply/AC", map[string]string{"type": "Mains"})
	class("power_supply", "AC", "sys/devices/LNXSYSTM:00/ACPI0003:00/power_supply/AC")
	class("tpm", "tpm0", "sys/devices/platform/MSFT0101:00/tpm/tpm0")
	t["sys/devices/platform/MSFT0101:00/tpm/tpm0/tpm_version_major"] = "2\n"
	t["proc/cpuinfo"] = "processor\t: 0\nmodel name\t: Intel(R) Core(TM)  i5\n\nprocessor\t: 1\nmodel name\t: Intel(R) Core(TM)  i5\n"
	for _, n := range []string{"0", "1"} {
		folder(t, "sys/devices/system/cpu/cpu"+n+"/topology", map[string]string{"physical_package_id": "0", "core_id": "0"})
	}
	t["usr/share/misc/pci.ids"] = "8086  Intel Corporation\n\ta102  Q170 SATA Controller [AHCI Mode]\n\t15b8  Ethernet Connection (2) I219-V\n"
	t["lib/udev/hwdb.d/20-usb-vendor-model.hwdb"] = "usb:v046D*\n ID_VENDOR_FROM_DATABASE=Logitech, Inc.\n\nusb:v046Dp0825*\n ID_MODEL_FROM_DATABASE=Webcam C270\n"
	return t
}

func scanTree(t *testing.T, tree sysfs.Map) map[string]*Device {
	t.Helper()
	s := newSysScanner(tree, func(mount string) (uint64, uint64, bool) { return 1000, 400, mount == "/srv" })
	list, err := s.scan()
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]*Device{}
	for _, d := range finish("nas", noFirmware, list) {
		if out[d.ID] != nil {
			t.Errorf("%s is listed twice", d.ID)
		}
		out[d.ID] = d
	}
	return out
}

func only(t *testing.T, devices map[string]*Device, class string, n int) []*Device {
	t.Helper()
	var out []*Device
	for _, d := range devices {
		if d.Class == class && !d.Hidden {
			out = append(out, d)
		}
	}
	if len(out) != n {
		for _, d := range out {
			t.Logf("  %s: %s", d.ID, d.Name)
		}
		t.Fatalf("%d devices of class %s, want %d", len(out), class, n)
	}
	return out
}

func TestLinuxDisks(t *testing.T) {
	devices := scanTree(t, homeServer())
	by := map[string]*Device{}
	for _, d := range only(t, devices, ClassDisk, 4) {
		by[d.Disk.Name] = d
	}
	a := by["sda"]
	if up := devices[a.Parent]; up.Name != "Intel Q170 SATA Controller [AHCI Mode]" || up.Class != ClassStorage || up.Driver == nil || up.Driver.Name != "ahci" || up.Driver.Version != "3.0" || up.Parent != RootID {
		t.Errorf("sda hangs on %+v", up)
	}
	want := &Disk{Name: "sda", Bus: "SATA", Kind: "hdd", Size: 7814037168 * 512, Serial: "WD-ABC12", Firmware: "0A82", Port: "1", LinkSpeed: "6.0 Gbps", Volumes: []Volume{
		{Name: "sda1", Mount: "/boot", FileSystem: "ext4", Size: 2048 * 512},
		{Name: "sda2", Size: 7814035120 * 512},
		{Name: "dm-0", Label: "vg-data", Mount: "/srv", FileSystem: "xfs", Size: 1000, Free: 400, Known: true},
	}}
	if a.Name != "WDC WD40EFRX-68N32N0" || !reflect.DeepEqual(a.Disk, want) {
		t.Errorf("sda = %q %+v", a.Name, a.Disk)
	}
	if b := by["sdb"].Disk; b.Port != "2" || b.LinkSpeed != "" || len(b.Volumes) != 1 || b.Volumes[0].Mount != "/mnt/raid" {
		t.Errorf("sdb = %+v", b)
	}
	n := by["nvme0n1"]
	if n.Disk.Bus != "NVMe" || n.Disk.Kind != "ssd" || n.Disk.Serial != "S5H7" || n.Disk.Firmware != "2B2QEXE7" || n.Name != "Samsung SSD 970 EVO 500GB" || len(n.Disk.Volumes) != 1 {
		t.Errorf("nvme = %q %+v", n.Name, n.Disk)
	}
	wantPCI := PCI{Address: "03:00.0", VendorID: "144d", DeviceID: "a808", Subsystem: "144d:a801", Gen: 3, Lanes: 4, MaxGen: 4, MaxLanes: 4}
	if up := devices[n.Parent]; up.PCI == nil || *up.PCI != wantPCI || up.Name != "Samsung NVMe controller" || !strings.HasSuffix(up.Parent, "0000:00:1d.0") {
		t.Errorf("nvme hangs on %+v %+v", up, up.PCI)
	}
	if u := by["sdc"]; u.Disk.Bus != "USB" || devices[u.Parent].USB == nil || devices[u.Parent].Name != "Ultra Fit" {
		t.Errorf("the USB stick = %+v", u)
	}
	raid := only(t, devices, ClassRAID, 1)[0]
	if raid.Status != StatusProblem || raid.Disk.Level != "raid1" || !reflect.DeepEqual(raid.Disk.Members, []string{"sdb"}) || raid.Disk.Volumes[0].Mount != "/mnt/raid" || detailsOf(raid)["missingDisks"] != "1" {
		t.Errorf("raid = %+v %+v", raid, raid.Disk)
	}
	if o := only(t, devices, ClassOptical, 1)[0]; o.Name != "HL-DT-ST DVDRAM GH24" || o.Disk != nil {
		t.Errorf("optical drive = %+v", o)
	}
}

func TestLinuxUSB(t *testing.T) {
	devices := scanTree(t, homeServer())
	var root, hub *Device
	for _, d := range devices {
		if d.USB != nil && d.USB.RootHub {
			root = d
		} else if d.USB != nil && d.USB.Hub {
			hub = d
		}
	}
	if root == nil || hub == nil {
		t.Fatal("hubs are missing")
	}
	if root.Name != "USB 2.0 root hub" || root.Class != ClassUSB || devices[root.Parent].Class != ClassUSB {
		t.Errorf("root hub = %+v below %+v", root, devices[root.Parent])
	}
	key := only(t, devices, ClassKeyboard, 2)
	if key[0].USB == nil {
		key[0], key[1] = key[1], key[0]
	}
	camera := only(t, devices, ClassCamera, 1)[0]
	if want := []Port{{Number: 1}, {Number: 2, Device: hub.ID}, {Number: 3, Device: strings.Replace(hub.ID, "1-2", "1-3", 1)}}; !reflect.DeepEqual(root.USB.Ports, want) {
		t.Errorf("root ports = %+v", root.USB.Ports)
	}
	if want := []Port{{Number: 1, Device: key[0].ID}, {Number: 2, Device: camera.ID}}; !reflect.DeepEqual(hub.USB.Ports, want) {
		t.Errorf("hub ports = %+v", hub.USB.Ports)
	}
	if u := key[0].USB; u.Mbps != 1.5 || u.MaxPower != 90 || u.Version != "1.1" || u.Port != 1 || key[0].Driver.Name != "usbhid" || key[0].Location != "Bus 1, port 2.1" {
		t.Errorf("keyboard = %+v %+v", key[0], u)
	}
	if camera.Name != "Webcam C270" || camera.Manufacturer != "Logitech, Inc." || detailsOf(camera)["videoDevice"] != "video0" {
		t.Errorf("camera = %+v", camera)
	}
	if key[1].Name != "AT Translated Set 2 keyboard" || key[1].Location != "isa0060/serio0/input0" {
		t.Errorf("PS/2 keyboard = %+v", key[1])
	}
}

func TestLinuxFunctions(t *testing.T) {
	devices := scanTree(t, homeServer())
	lan := only(t, devices, ClassNetwork, 1)[0]
	if d := detailsOf(lan); lan.Name != "Intel Ethernet Connection (2) I219-V" || d["interface"] != "eno1" || d["mac"] != "00:11:22:33:44:55" || d["linkSpeed"] != "1000 Mbps" || lan.PCI.Lanes != 0 {
		t.Errorf("network = %+v %v", lan, d)
	}
	if sound := only(t, devices, ClassAudio, 1)[0]; detailsOf(sound)["soundCard"] != "card0 PCH" {
		t.Errorf("sound = %+v", sound)
	}
	monitor := only(t, devices, ClassMonitor, 1)[0]
	if monitor.Name != "DELL U2720Q" || monitor.Location != "HDMI-A-1" || monitor.Parent != only(t, devices, ClassDisplay, 1)[0].ID {
		t.Errorf("monitor = %+v", monitor)
	}
	if port := only(t, devices, ClassPort, 1)[0]; port.Location != "ttyS0" {
		t.Errorf("port = %+v", port)
	}
	if d := detailsOf(only(t, devices, ClassBattery, 1)[0]); d["batteryHealth"] != "80 %" || d["cycles"] != "312" || d["charge"] != "87 %" {
		t.Errorf("battery = %v", d)
	}
	if tpm := only(t, devices, ClassSecurity, 1)[0]; tpm.Name != "Trusted Platform Module 2" {
		t.Errorf("tpm = %+v", tpm)
	}
	if cpu := only(t, devices, ClassProcessor, 1)[0]; cpu.Name != "Intel(R) Core(TM) i5" || detailsOf(cpu)["cores"] != "1" || detailsOf(cpu)["threads"] != "2" {
		t.Errorf("processor = %+v", cpu)
	}
}

// A board without PCI: the chips on it show up as what they do
func TestLinuxBoard(t *testing.T) {
	tree := sysfs.Map{
		"sys/bus/platform/devices/fd580000.ethernet":                              "-> /sys/devices/platform/scb/fd580000.ethernet",
		"sys/bus/platform/devices/fe340000.mmc":                                   "-> /sys/devices/platform/emmc2bus/fe340000.mmc",
		"sys/bus/platform/devices/gpio":                                           "-> /sys/devices/platform/gpio",
		"sys/bus/platform/devices/idle":                                           "-> /sys/devices/platform/idle",
		"sys/devices/platform/idle/uevent":                                        "",
		"sys/bus/platform/drivers/x/bind":                                         "",
		"sys/class/net/eth0":                                                      "-> /sys/devices/platform/scb/fd580000.ethernet/net/eth0",
		"sys/block/mmcblk0":                                                       "-> /sys/devices/platform/emmc2bus/fe340000.mmc/mmc_host/mmc0/mmc0:aaaa/block/mmcblk0",
		"sys/devices/platform/emmc2bus/fe340000.mmc/mmc_host/mmc0/mmc0:aaaa/name": "SC32G\n",
		"sys/devices/platform/emmc2bus/fe340000.mmc/mmc_host/mmc0/mmc0:aaaa/block/mmcblk0/device": "-> ../../../mmc0:aaaa",
		"sys/devices/platform/scb/fd580000.ethernet/net/eth0/device":                              "-> ../../../fd580000.ethernet",
		"sys/devices/platform/scb/fd580000.ethernet/net/eth0/operstate":                           "up\n",
	}
	for _, chip := range []string{"scb/fd580000.ethernet", "emmc2bus/fe340000.mmc", "gpio"} {
		tree["sys/devices/platform/"+chip+"/driver"] = "-> /sys/bus/platform/drivers/x"
	}
	devices := scanTree(t, tree)
	if lan := only(t, devices, ClassNetwork, 1)[0]; lan.Name != "Ethernet adapter" || lan.Bus != "Platform" || lan.Driver == nil {
		t.Errorf("network = %+v", lan)
	}
	card := only(t, devices, ClassDisk, 1)[0]
	if card.Name != "SC32G" || card.Disk.Kind != "card" || card.Disk.Bus != "SD/MMC" || !strings.HasSuffix(card.Parent, "fe340000.mmc") || !devices[card.Parent].Hidden {
		t.Errorf("card = %+v %+v", card, card.Disk)
	}
	if devices["sys/devices/platform/idle"] != nil {
		t.Error("a chip without a driver is listed")
	}
}

func TestSysRevision(t *testing.T) {
	tree := homeServer()
	s := newSysScanner(tree, nil)
	before := s.revision()
	if before != s.revision() {
		t.Fatal("it changes on its own")
	}
	tree["sys/bus/usb/devices/1-1"] = "x"
	plugged := s.revision()
	tree["proc/self/mountinfo"] += "9 0 8:9 / /mnt rw - ext4 /dev/sdz rw\n"
	if plugged == before || s.revision() == plugged {
		t.Error("a new device or mount did not change it")
	}
	if _, err := newSysScanner(sysfs.Map{}, nil).scan(); err != ErrUnsupported {
		t.Errorf("no /sys: %v", err)
	}
}

func TestInputClass(t *testing.T) {
	cases := []struct {
		name, ev, key, rel string
		size               int
		want               string
	}{
		{"keyboard", "120013", "402000000 3803078f800d001 feffffdfffefffff fffffffffffffffe", "0", 64, ClassKeyboard},
		{"mouse, 64 bit", "17", "70000 0 0 0 0", "903", 64, ClassMouse},
		{"mouse, 32 bit", "17", "70000 0 0 0 0 0 0 0 0", "903", 32, ClassMouse},
		{"touch pad", "b", "e520 10000 0 0 0 0", "0", 64, ClassMouse},
		{"power button", "3", "10000000000000 0", "0", 64, ""},
		{"nothing", "", "", "", 64, ""},
		{"garbage", "zz", "zz", "zz", 64, ""},
	}
	for _, c := range cases {
		if got := inputClass(c.ev, c.key, c.rel, c.size); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestDiskBus(t *testing.T) {
	cases := map[string][2]string{
		"sys/devices/pci/ata12/host/target/block/sda":               {"SATA", "12"},
		"sys/devices/pci/usb2/2-1/2-1:1.0/host/block/sdb":           {"USB", ""},
		"sys/devices/pci/nvme/nvme0/nvme0n1":                        {"NVMe", ""},
		"sys/devices/pci/virtio3/block/vda":                         {"VirtIO", ""},
		"sys/devices/pci/host0/port-0:0/end_device-0:0/block/sdc":   {"SAS", ""},
		"sys/devices/platform/host2/session1/target2/block/sdd":     {"iSCSI", ""},
		"sys/devices/pci/host0/target0:0:0/0:0:0:0/block/sda":       {"SCSI", ""},
		"sys/devices/platform/x/mmc_host/mmc0/mmc0:1/block/mmcblk0": {"SD/MMC", ""},
	}
	for at, want := range cases {
		if bus, port := diskBus(at); bus != want[0] || port != want[1] {
			t.Errorf("diskBus(%s) = %s, %s", at, bus, port)
		}
	}
}

func TestPcieGen(t *testing.T) {
	for in, want := range map[string]int{"2.5 GT/s PCIe": 1, "5.0 GT/s PCIe": 2, "5 GT/s": 2, "8.0 GT/s PCIe": 3, "16.0 GT/s PCIe": 4, "32.0 GT/s PCIe": 5, "Unknown": 0, "": 0} {
		if got := pcieGen(in); got != want {
			t.Errorf("pcieGen(%q) = %d", in, got)
		}
	}
}
