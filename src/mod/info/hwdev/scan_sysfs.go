package hwdev

import (
	"fmt"
	"hash/fnv"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	"imuslab.com/arozos/mod/info/sysfs"
)

/*
	Linux devices

	The kernel keeps every device as a folder below /sys/devices, inside the
	folder of the device it hangs on. That path is the ID here, and the parent of
	a device is the nearest folder above it that is a device in the list.

	/sys/class lists the same hardware again by what it does: a network adapter
	is a PCI device and also net/eth0 below it. merge puts both into one entry.
*/

type sysScanner struct {
	tree sysfs.Tree
	//usage returns the size and free space of a mounted file system
	usage func(mount string) (size, free uint64, ok bool)

	mu    sync.Mutex
	names map[string]idNames //found before, by pci and usb
	asked map[string]map[idKey]bool
}

func newSysScanner(tree sysfs.Tree, usage func(string) (uint64, uint64, bool)) *sysScanner {
	return &sysScanner{tree: tree, usage: usage, names: map[string]idNames{}, asked: map[string]map[idKey]bool{}}
}

// scan state of one run
type sysScan struct {
	*sysScanner
	byID  map[string]*Device
	order []*Device
}

func (s *sysScanner) scan() ([]*Device, error) {
	if len(s.tree.List("sys")) == 0 {
		return nil, ErrUnsupported
	}
	run := &sysScan{sysScanner: s, byID: map[string]*Device{}}
	run.pci()
	run.usb()
	run.platform()
	run.virtio()
	run.disks()
	run.arrays()
	run.network()
	run.sound()
	run.graphics()
	run.input()
	run.others()
	run.processors()
	for _, d := range run.order {
		if d.Parent == "" {
			d.Parent = run.above(d.ID)
		}
	}
	emptyPorts(run.order)
	return run.order, nil
}

// revision looks at the names of everything that can come and go
func (s *sysScanner) revision() string {
	h := fnv.New64a()
	for _, dir := range []string{"sys/bus/usb/devices", "sys/bus/pci/devices", "sys/block", "sys/class/net", "sys/class/input",
		"sys/class/sound", "sys/class/tty", "sys/class/bluetooth", "sys/class/video4linux", "sys/class/power_supply"} {
		fmt.Fprintln(h, dir, s.tree.List(dir))
	}
	for _, name := range s.tree.List("sys/class/drm") {
		fmt.Fprintln(h, name, sysfs.Text(s.tree, "sys/class/drm/"+name+"/status"))
	}
	h.Write(s.tree.Bytes("proc/self/mountinfo"))
	return strconv.FormatUint(h.Sum64(), 16)
}

func (s *sysScan) text(name string) string { return printable(sysfs.Text(s.tree, name)) }

// number reads a decimal or 0x number, 0 when there is none
func (s *sysScan) number(name string) int {
	n, _ := sysfs.Uint(s.tree, name)
	return int(n & 0x7fffffff)
}

func (s *sysScan) add(d *Device) *Device {
	if d.ID == "" || s.byID[d.ID] != nil {
		return s.byID[d.ID]
	}
	s.byID[d.ID] = d
	s.order = append(s.order, d)
	return d
}

// above returns the nearest listed device a path is inside of
func (s *sysScan) above(at string) string {
	for at = path.Dir(at); at != "." && at != "/"; at = path.Dir(at) {
		if s.byID[at] != nil {
			return at
		}
	}
	return RootID
}

// merge finds the entry a function of a device belongs to: the device right
// above it, when that is of the same class and no other function took it. Else
// the function gets an entry of its own.
func (s *sysScan) merge(at, class, name string, taken map[string]bool) *Device {
	parent := s.byID[s.above(at)]
	if parent != nil && (parent.Class == class || parent.Hidden) && !taken[parent.ID] {
		taken[parent.ID] = true
		if parent.Hidden { //a chip on the board, known only by its function
			parent.Hidden, parent.Class = false, class
			parent.Name = name
		}
		return parent
	}
	d := &Device{ID: at, Class: class, Name: name}
	if parent != nil {
		d.Bus = parent.Bus
	}
	return s.add(d)
}

func (s *sysScan) driver(at string) *Driver {
	real := s.tree.Real(at + "/driver")
	if real == "" {
		return nil
	}
	name := path.Base(real)
	return &Driver{Name: name, Version: s.text(real + "/module/version")}
}

// pciClasses maps the base class of a PCI device, or base and subclass, to a
// class here and a name for devices without one
var pciClasses = map[string]struct{ class, name string }{
	"01": {ClassStorage, "Storage controller"}, "0101": {ClassStorage, "IDE controller"}, "0104": {ClassStorage, "RAID controller"},
	"0106": {ClassStorage, "SATA controller"}, "0107": {ClassStorage, "SAS controller"}, "0108": {ClassStorage, "NVMe controller"},
	"02": {ClassNetwork, "Network controller"}, "0200": {ClassNetwork, "Ethernet controller"}, "0280": {ClassNetwork, "Wireless controller"},
	"03": {ClassDisplay, "Display controller"}, "04": {ClassAudio, "Audio device"}, "0400": {ClassCamera, "Video device"},
	"0480": {ClassCamera, "Multimedia controller"}, "05": {ClassSystem, "Memory controller"}, "06": {ClassSystem, "Bridge"},
	"0600": {ClassSystem, "Host bridge"}, "0601": {ClassSystem, "ISA bridge"}, "0604": {ClassSystem, "PCI bridge"},
	"07": {ClassPort, "Communication controller"}, "0780": {ClassSystem, "Communication controller"}, "08": {ClassSystem, "System peripheral"},
	"0805": {ClassStorage, "SD host controller"}, "0c": {ClassSystem, "Serial bus controller"}, "0c03": {ClassUSB, "USB controller"},
	"0c05": {ClassSystem, "SMBus"}, "0d": {ClassNetwork, "Wireless controller"}, "0d11": {ClassBluetooth, "Bluetooth controller"},
	"10": {ClassSecurity, "Encryption controller"}, "11": {ClassSystem, "Signal processing controller"}, "12": {ClassSystem, "Processing accelerator"},
}

func pciClassOf(code string) (class, name string) {
	if len(code) >= 4 {
		if c, ok := pciClasses[code[:4]]; ok {
			return c.class, c.name
		}
	}
	if len(code) >= 2 {
		if c, ok := pciClasses[code[:2]]; ok {
			return c.class, c.name
		}
	}
	return ClassOther, "PCI device"
}

func hexOf(s string) string { return strings.ToLower(strings.TrimPrefix(s, "0x")) }

func (s *sysScan) pci() {
	want, devices := map[idKey]bool{}, []*Device{}
	for _, name := range s.tree.List("sys/bus/pci/devices") {
		at := s.tree.Real("sys/bus/pci/devices/" + name)
		if at == "" {
			continue
		}
		p := &PCI{Address: strings.TrimPrefix(name, "0000:"), VendorID: hexOf(s.text(at + "/vendor")), DeviceID: hexOf(s.text(at + "/device")),
			Revision: hexOf(s.text(at + "/revision")), Lanes: s.number(at + "/current_link_width"), MaxLanes: s.number(at + "/max_link_width"),
			Gen: pcieGen(s.text(at + "/current_link_speed")), MaxGen: pcieGen(s.text(at + "/max_link_speed"))}
		if v, d := hexOf(s.text(at+"/subsystem_vendor")), hexOf(s.text(at+"/subsystem_device")); v != "" && v != "0000" {
			p.Subsystem = v + ":" + d
		}
		if p.Lanes == 0 || p.Lanes > 32 { //63 and 255 stand for unknown
			p.Lanes, p.Gen = 0, 0
		}
		if p.MaxLanes > 32 {
			p.MaxLanes, p.MaxGen = 0, 0
		}
		class, title := pciClassOf(hexOf(s.text(at + "/class")))
		d := s.add(&Device{ID: at, Class: class, Name: title, Bus: "PCI", Location: name, PCI: p, Driver: s.driver(at)})
		d.HardwareIDs = []string{s.text(at + "/modalias")}
		want[idKey{p.VendorID, p.DeviceID}] = true
		devices = append(devices, d)
	}
	names := s.lookup("pci", want)
	for _, d := range devices {
		vendor := names[idKey{vendor: d.PCI.VendorID}]
		if vendor == "" {
			vendor = pciVendors[d.PCI.VendorID]
		}
		d.Manufacturer = vendor
		if model := names[idKey{d.PCI.VendorID, d.PCI.DeviceID}]; model != "" {
			d.Name = strings.TrimSpace(shortVendor(vendor) + " " + model)
		} else if vendor != "" {
			d.Name = shortVendor(vendor) + " " + d.Name
		}
	}
}

// shortVendor leaves out what companies add to their name
func shortVendor(name string) string {
	if at := strings.Index(name, " ["); at > 0 && strings.HasSuffix(name, "]") {
		return name[at+2 : len(name)-1] //Advanced Micro Devices, Inc. [AMD/ATI]
	}
	for changed := true; changed; {
		changed = false
		for _, end := range []string{",", ".", " Inc", " Ltd", " Co", " Corp", " Corporation", " Limited", " GmbH", " LLC", " Technology", " Semiconductor", " Electronics"} {
			if cut, ok := strings.CutSuffix(name, end); ok && cut != "" {
				name, changed = cut, true
			}
		}
	}
	return name
}

// pcieGen turns the speed of a link into its PCI Express generation
func pcieGen(speed string) int {
	gt, _, _ := strings.Cut(speed, " ")
	switch strings.TrimSuffix(gt, ".0") {
	case "2.5":
		return 1
	case "5":
		return 2
	case "8":
		return 3
	case "16":
		return 4
	case "32":
		return 5
	case "64":
		return 6
	}
	return 0
}

// lookup finds names, reading the database only for IDs not seen before
func (s *sysScanner) lookup(kind string, want map[idKey]bool) idNames {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.names[kind] == nil {
		s.names[kind], s.asked[kind] = idNames{}, map[idKey]bool{}
	}
	fresh := map[idKey]bool{}
	for k := range want {
		if !s.asked[kind][k] {
			s.asked[kind][k], fresh[k] = true, true
		}
	}
	if len(fresh) > 0 {
		for k, name := range lookupIDs(s.tree, kind, fresh) {
			s.names[kind][k] = name
		}
	}
	return s.names[kind]
}

func (s *sysScan) usb() {
	want := map[idKey]bool{}
	var devices []*Device
	for _, name := range s.tree.List("sys/bus/usb/devices") {
		if strings.Contains(name, ":") {
			continue //an interface of a device
		}
		at := s.tree.Real("sys/bus/usb/devices/" + name)
		if at == "" || s.text(at+"/idVendor") == "" {
			continue
		}
		u := &USB{VendorID: s.text(at + "/idVendor"), ProductID: s.text(at + "/idProduct"), Product: s.text(at + "/product"),
			Serial: s.text(at + "/serial"), Version: usbVersion(s.text(at + "/version"))}
		u.Mbps, _ = strconv.ParseFloat(s.text(at+"/speed"), 64)
		u.MaxPower, _ = strconv.Atoi(strings.TrimSuffix(s.text(at+"/bMaxPower"), "mA"))
		class := s.usbClass(at)
		d := &Device{ID: at, Class: class, Name: u.Product, Bus: "USB", Manufacturer: s.text(at + "/manufacturer"), USB: u, Driver: s.usbDriver(at)}
		if ports := s.number(at + "/maxchild"); ports > 0 && ports < 128 {
			u.Hub, u.RootHub = true, strings.HasPrefix(name, "usb")
			for i := 1; i <= ports; i++ {
				if s.unusedPort(at, name, i) {
					continue
				}
				u.Ports = append(u.Ports, Port{Number: i, SuperSpeed: u.Mbps >= 5000})
			}
		}
		if u.RootHub {
			d.Name, d.Manufacturer, u.Serial = "USB "+u.Version+" root hub", "", ""
			d.Location = "Bus " + s.text(at+"/busnum")
		} else {
			d.Location = "Bus " + s.text(at+"/busnum") + ", port " + portPath(name)
			u.Port, _ = strconv.Atoi(name[strings.LastIndexAny(name, "-.")+1:])
		}
		d.HardwareIDs = []string{"usb:" + u.VendorID + ":" + u.ProductID}
		want[idKey{u.VendorID, u.ProductID}] = true
		devices = append(devices, s.add(d))
	}
	names := s.lookup("usb", want)
	for _, d := range devices {
		vendor := names[idKey{vendor: d.USB.VendorID}]
		if d.Manufacturer == "" && !d.USB.RootHub {
			d.Manufacturer = vendor
		}
		if d.Name == "" {
			d.Name = names[idKey{d.USB.VendorID, d.USB.ProductID}]
		}
		if d.Name == "" {
			d.Name = strings.TrimSpace(shortVendor(d.Manufacturer) + " USB device")
		}
	}
}

// portPath turns 1-4.2 into 4.2
func portPath(name string) string {
	_, ports, _ := strings.Cut(name, "-")
	return ports
}

func usbVersion(s string) string {
	s = strings.TrimSpace(s) //" 2.00"
	return strings.TrimSuffix(s, "0")
}

// unusedPort tells if the board has no connector for a port of a hub
func (s *sysScan) unusedPort(at, name string, port int) bool {
	face := name + ":1.0"
	if strings.HasPrefix(name, "usb") {
		face = strings.TrimPrefix(name, "usb") + "-0:1.0"
	}
	return s.text(at+"/"+face+"/"+name+"-port"+itoa(port)+"/connect_type") == "not used"
}

// interfaces lists the folders of the functions of a USB device
func (s *sysScan) interfaces(at string) []string {
	var out []string
	for _, name := range s.tree.List(at) {
		if strings.Contains(name, ":") && s.text(at+"/"+name+"/bInterfaceClass") != "" {
			out = append(out, at+"/"+name)
		}
	}
	return out
}

func (s *sysScan) usbDriver(at string) *Driver {
	for _, i := range s.interfaces(at) {
		if d := s.driver(i); d != nil {
			return d
		}
	}
	return nil
}

// usbClass picks the class of the function that says most about a device
func (s *sysScan) usbClass(at string) string {
	best, rank := ClassUSB, 0
	take := func(class string, r int) {
		if r > rank {
			best, rank = class, r
		}
	}
	for _, i := range s.interfaces(at) {
		take(usbFunction(s.text(i+"/bInterfaceClass"), s.text(i+"/bInterfaceSubClass"), s.text(i+"/bInterfaceProtocol")))
		if len(s.tree.List(i+"/net")) > 0 {
			take(ClassNetwork, 10)
		}
	}
	return best
}

// usbFunction tells what an interface of a USB device is for, and how much
// that says about the whole device; the numbers are two hexadecimal digits
func usbFunction(class, subclass, protocol string) (string, int) {
	switch class {
	case "0e":
		return ClassCamera, 9 //most cameras also have a microphone
	case "e0":
		if subclass == "01" && protocol == "01" {
			return ClassBluetooth, 8
		}
		return ClassNetwork, 3
	case "07":
		return ClassPrinter, 7
	case "01":
		return ClassAudio, 6
	case "03":
		switch protocol {
		case "01":
			return ClassKeyboard, 4
		case "02":
			return ClassMouse, 5 //many mice also pretend to be a keyboard
		}
		return ClassHID, 2
	case "02":
		return ClassPort, 3
	case "0b":
		return ClassSecurity, 7
	case "06":
		return ClassPortable, 7
	}
	return ClassUSB, 0
}

// platform lists the chips on the board that have a driver. Most of them are
// only of interest as the place something else hangs on.
func (s *sysScan) platform() {
	for _, name := range s.tree.List("sys/bus/platform/devices") {
		at := s.tree.Real("sys/bus/platform/devices/" + name)
		if at == "" {
			continue
		}
		if driver := s.driver(at); driver != nil {
			s.add(&Device{ID: at, Class: ClassSystem, Name: name, Bus: "Platform", Location: name, Driver: driver, Hidden: true})
		}
	}
}

// virtio lists the devices of a virtual machine that are not behind PCI
func (s *sysScan) virtio() {
	for _, name := range s.tree.List("sys/bus/virtio/devices") {
		at := s.tree.Real("sys/bus/virtio/devices/" + name)
		if at == "" {
			continue
		}
		if parent := s.byID[s.above(at)]; parent != nil && parent.Bus == "PCI" {
			parent.Driver = s.driver(at)
			continue
		}
		s.add(&Device{ID: at, Class: ClassSystem, Name: name, Bus: "VirtIO", Location: name, Driver: s.driver(at), Hidden: true})
	}
}

var ataPort = regexp.MustCompile(`/ata(\d+)/`)

// diskBus tells how a disk is connected from the folders it is in
func diskBus(at string) (bus, port string) {
	name := path.Base(at)
	switch {
	case strings.HasPrefix(name, "nvme"):
		return "NVMe", ""
	case strings.HasPrefix(name, "mmcblk"):
		return "SD/MMC", ""
	case strings.Contains(at, "/usb"):
		return "USB", ""
	case strings.Contains(at, "/virtio"):
		return "VirtIO", ""
	case strings.Contains(at, "/end_device-"):
		return "SAS", ""
	case strings.Contains(at, "/session"):
		return "iSCSI", ""
	}
	if m := ataPort.FindStringSubmatch(at); m != nil {
		return "SATA", m[1]
	}
	return "SCSI", ""
}

func (s *sysScan) disks() {
	mounts := map[string]sysfs.Mount{}
	for _, m := range sysfs.Mounts(s.tree) {
		mounts[m.Device] = m
	}
	for _, name := range s.tree.List("sys/block") {
		at := s.tree.Real("sys/block/" + name)
		if at == "" {
			continue
		}
		optical := strings.HasPrefix(name, "sr") && sysfs.Exists(s.tree, at+"/device")
		if !optical && !sysfs.IsDisk(s.tree, name) {
			continue
		}
		bus, port := diskBus(at)
		d := &Device{ID: at, Class: ClassDisk, Name: sysfs.DiskModel(s.tree, name), Bus: bus, Location: name, Driver: s.driver(at + "/device")}
		if d.Name == "" {
			d.Name = bus + " disk"
		}
		if optical {
			d.Class = ClassOptical
			s.add(d)
			continue
		}
		disk := &Disk{Name: name, Bus: bus, Kind: sysfs.DiskKind(s.tree, name), Size: sysfs.DiskSize(s.tree, name), Port: port, Volumes: []Volume{}}
		disk.Removable = s.text(at+"/removable") == "1"
		disk.Serial, disk.Firmware = s.text(at+"/device/serial"), s.text(at+"/device/firmware_rev")
		if disk.Serial == "" {
			disk.Serial = s.pageSerial(at)
		}
		if disk.Firmware == "" {
			disk.Firmware = s.text(at + "/device/rev")
		}
		if port != "" {
			if speed := s.text("sys/class/ata_link/link" + port + "/sata_spd"); !strings.HasPrefix(speed, "<") {
				disk.LinkSpeed = speed
			}
		}
		if bus == "NVMe" {
			d.Driver = nil //the controller has it
		}
		disk.Volumes = s.volumes(at, name, mounts)
		d.Disk = disk
		s.add(d)
	}
}

// pageSerial reads the serial number of a SCSI or SATA disk from the vital
// product data the kernel keeps
func (s *sysScan) pageSerial(at string) string {
	page := s.tree.Bytes(at + "/device/vpd_pg80")
	if len(page) < 5 {
		return ""
	}
	return strings.TrimSpace(printable(string(page[4:])))
}

// volumes lists the partitions of a disk, or the file system on the whole
// disk, and what is on them through encryption, LVM or RAID
func (s *sysScan) volumes(at, name string, mounts map[string]sysfs.Mount) []Volume {
	out := []Volume{}
	var add func(device string, depth int)
	add = func(device string, depth int) {
		v := Volume{Name: device, Size: sysfs.DiskSize(s.tree, device)}
		if label := s.text("sys/class/block/" + device + "/dm/name"); label != "" {
			v.Label = label
		}
		if m, ok := mounts[device]; ok {
			v.Mount, v.FileSystem = m.Point, m.Type
			if size, free, ok := s.usage(m.Point); ok {
				v.Size, v.Free, v.Known = size, free, true
			}
		}
		if depth == 0 || v.Mount != "" {
			out = append(out, v)
		}
		if depth < 4 {
			for _, holder := range s.tree.List("sys/class/block/" + device + "/holders") {
				add(holder, depth+1)
			}
		}
	}
	found := false
	for _, part := range s.tree.List(at) {
		if strings.HasPrefix(part, name) && sysfs.Exists(s.tree, at+"/"+part+"/partition") {
			found = true
			add(part, 0)
		}
	}
	if _, mounted := mounts[name]; !found && (mounted || len(s.tree.List(at+"/holders")) > 0) {
		add(name, 1)
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i].Name, out[j].Name
		return len(a) < len(b) && strings.HasPrefix(a, name) && strings.HasPrefix(b, name)
	})
	return out
}

// arrays lists the RAID arrays the kernel runs
func (s *sysScan) arrays() {
	mounts := map[string]sysfs.Mount{}
	for _, m := range sysfs.Mounts(s.tree) {
		mounts[m.Device] = m
	}
	for _, name := range s.tree.List("sys/block") {
		at := s.tree.Real("sys/block/" + name)
		level := s.text(at + "/md/level")
		if at == "" || level == "" {
			continue
		}
		d := &Device{ID: at, Parent: RootID, Class: ClassRAID, Name: name, Bus: "RAID", Location: name}
		d.Disk = &Disk{Name: name, Bus: "RAID", Size: sysfs.DiskSize(s.tree, name), Level: level, Volumes: s.volumes(at, name, mounts), Members: s.tree.List(at + "/slaves")}
		if missing := s.number(at + "/md/degraded"); missing > 0 {
			d.Status = StatusProblem
			d.detail("missingDisks", itoa(missing))
		}
		d.detail("arrayState", s.text(at+"/md/array_state"))
		s.add(d)
	}
}

func (s *sysScan) network() {
	taken := map[string]bool{}
	for _, name := range s.tree.List("sys/class/net") {
		at := s.tree.Real("sys/class/net/" + name)
		if at == "" || !sysfs.Exists(s.tree, at+"/device") {
			continue //made up by software
		}
		wireless := sysfs.Exists(s.tree, at+"/phy80211") || sysfs.Exists(s.tree, at+"/wireless")
		title := "Ethernet adapter"
		if wireless {
			title = "Wireless adapter"
		}
		d := s.merge(at, ClassNetwork, title, taken)
		d.detail("interface", name)
		d.detail("mac", s.text(at+"/address"))
		d.detail("linkState", s.text(at+"/operstate"))
		if mbit, ok := sysfs.Uint(s.tree, at+"/speed"); ok && mbit > 0 && mbit < 1<<31 {
			d.detail("linkSpeed", strconv.FormatUint(mbit, 10)+" Mbps")
		}
	}
}

var soundCard = regexp.MustCompile(`^card\d+$`)

func (s *sysScan) sound() {
	names := map[string]string{}
	for _, line := range strings.Split(string(s.tree.Bytes("proc/asound/cards")), "\n") {
		// 0 [PCH            ]: HDA-Intel - HDA Intel PCH
		id, rest, ok := strings.Cut(strings.TrimSpace(line), " [")
		if _, name, found := strings.Cut(rest, " - "); ok && found {
			names["card"+id] = strings.TrimSpace(name)
		}
	}
	taken := map[string]bool{}
	for _, name := range s.tree.List("sys/class/sound") {
		if !soundCard.MatchString(name) {
			continue
		}
		at := s.tree.Real("sys/class/sound/" + name)
		if at == "" {
			continue
		}
		title := names[name]
		if title == "" {
			title = "Sound card"
		}
		s.merge(at, ClassAudio, title, taken).detail("soundCard", strings.TrimSpace(name+" "+s.text(at+"/id")))
	}
}

var drmCard = regexp.MustCompile(`^card\d+$`)

func (s *sysScan) graphics() {
	taken := map[string]bool{}
	names := s.tree.List("sys/class/drm")
	for _, name := range names {
		if at := s.tree.Real("sys/class/drm/" + name); at != "" && drmCard.MatchString(name) {
			d := s.merge(at, ClassDisplay, "Display adapter", taken)
			if n, ok := sysfs.Uint(s.tree, at+"/device/mem_info_vram_total"); ok { //amdgpu
				d.detail("videoMemory", strconv.FormatUint(n, 10))
			}
		}
	}
	for _, name := range names {
		_, connector, ok := strings.Cut(name, "-") //card0-HDMI-A-1
		at := s.tree.Real("sys/class/drm/" + name)
		if !ok || at == "" || s.text(at+"/status") != "connected" {
			continue
		}
		d := &Device{ID: at, Class: ClassMonitor, Name: "Monitor", Bus: "Display", Location: connector}
		if e, ok := parseEDID(s.tree.Bytes(at + "/edid")); ok {
			e.describe(d)
		}
		s.add(d)
	}
}

// input lists keyboards, mice and touch panels that are not on the USB, whose
// devices know what they are
func (s *sysScan) input() {
	for _, name := range s.tree.List("sys/class/input") {
		if !strings.HasPrefix(name, "input") {
			continue
		}
		at := s.tree.Real("sys/class/input/" + name)
		if parent := s.byID[s.above(at)]; at == "" || (parent != nil && parent.Bus == "USB") {
			continue
		}
		title := s.text(at + "/name")
		class := inputClass(s.text(at+"/capabilities/ev"), s.text(at+"/capabilities/key"), s.text(at+"/capabilities/rel"), strconv.IntSize)
		if title == "" || class == "" {
			continue //buttons, lids, jacks and the like
		}
		s.add(&Device{ID: at, Class: class, Name: title, Location: s.text(at + "/phys")})
	}
}

// bitmap reads a capability file: hexadecimal words, the highest first. The
// kernel writes words of the size the reading program uses.
func bitmap(text string, size int) func(bit int) bool {
	words := strings.Fields(text)
	return func(bit int) bool {
		i := len(words) - 1 - bit/size
		if i < 0 {
			return false
		}
		v, err := strconv.ParseUint(words[i], 16, 64)
		return err == nil && v>>(bit%size)&1 == 1
	}
}

// inputClass tells what an input device is from the events it can send, like
// udev does; "" for those nobody would look for
func inputClass(ev, key, rel string, wordSize int) string {
	has, keys, axes := bitmap(ev, wordSize), bitmap(key, wordSize), bitmap(rel, wordSize)
	const (
		evKey, evRel, evAbs                  = 1, 2, 3
		keyQ, keyA, keyZ, keySpace           = 16, 30, 44, 57
		btnLeft, btnToolFinger, btnTouch int = 0x110, 0x145, 0x14a
	)
	switch {
	case has(evKey) && keys(keyQ) && keys(keyA) && keys(keyZ) && keys(keySpace):
		return ClassKeyboard
	case has(evRel) && axes(0) && axes(1) && keys(btnLeft):
		return ClassMouse
	case has(evAbs) && (keys(btnToolFinger) || keys(btnTouch)):
		return ClassMouse
	}
	return ""
}

// others lists serial ports, cameras, Bluetooth, batteries and security chips
func (s *sysScan) others() {
	for _, name := range s.tree.List("sys/class/tty") {
		at := s.tree.Real("sys/class/tty/" + name)
		if at == "" || !sysfs.Exists(s.tree, at+"/device") {
			continue //consoles
		}
		if strings.HasPrefix(name, "ttyS") && s.text(at+"/type") == "0" {
			continue //the kernel reserves more than there are
		}
		s.add(&Device{ID: at, Class: ClassPort, Name: "Serial port (" + name + ")", Location: name, Driver: s.driver(at + "/device")})
	}
	cameras := map[string]bool{}
	for _, name := range s.tree.List("sys/class/video4linux") {
		at := s.tree.Real("sys/class/video4linux/" + name)
		if at == "" || !strings.HasPrefix(name, "video") || cameras[s.above(at)] {
			continue //cameras have several entries
		}
		cameras[s.above(at)] = true
		s.merge(at, ClassCamera, s.text(at+"/name"), map[string]bool{}).detail("videoDevice", name)
	}
	taken := map[string]bool{}
	for _, name := range s.tree.List("sys/class/bluetooth") {
		if at := s.tree.Real("sys/class/bluetooth/" + name); at != "" && !strings.Contains(name, ":") {
			s.merge(at, ClassBluetooth, "Bluetooth adapter", taken).detail("interface", name)
		}
	}
	for _, name := range s.tree.List("sys/class/power_supply") {
		at := s.tree.Real("sys/class/power_supply/" + name)
		kind := s.text(at + "/type")
		if at == "" || (kind != "Battery" && kind != "UPS") {
			continue
		}
		d := &Device{ID: at, Class: ClassBattery, Name: strings.TrimSpace(s.text(at+"/manufacturer") + " " + s.text(at+"/model_name")), Location: name, Manufacturer: s.text(at + "/manufacturer")}
		if d.Name == "" {
			d.Name = kind
		}
		d.detail("technology", s.text(at+"/technology"))
		if charge := s.text(at + "/capacity"); charge != "" {
			d.detail("charge", charge+" %")
		}
		if full, design := s.fullCharge(at, "energy"); design > 0 {
			d.detail("batteryHealth", fmt.Sprintf("%d %%", full*100/design))
		} else if full, design := s.fullCharge(at, "charge"); design > 0 {
			d.detail("batteryHealth", fmt.Sprintf("%d %%", full*100/design))
		}
		if n := s.number(at + "/cycle_count"); n > 0 {
			d.detail("cycles", itoa(n))
		}
		s.add(d)
	}
	for _, name := range s.tree.List("sys/class/tpm") {
		if at := s.tree.Real("sys/class/tpm/" + name); at != "" {
			title := "Trusted Platform Module"
			if v := s.text(at + "/tpm_version_major"); v != "" {
				title += " " + v
			}
			s.add(&Device{ID: at, Class: ClassSecurity, Name: title, Location: name, Driver: s.driver(at + "/device")})
		}
	}
}

func (s *sysScan) fullCharge(at, unit string) (full, design uint64) {
	full, _ = sysfs.Uint(s.tree, at+"/"+unit+"_full")
	design, _ = sysfs.Uint(s.tree, at+"/"+unit+"_full_design")
	return full, design
}

var cpuFolder = regexp.MustCompile(`^cpu(\d+)$`)

// processors lists one entry per socket
func (s *sysScan) processors() {
	names := map[string]string{} //by logical processor
	number, board := "", ""
	for _, line := range strings.Split(string(s.tree.Bytes("proc/cpuinfo")), "\n") {
		key, v, _ := strings.Cut(line, ":")
		switch v = strings.TrimSpace(v); strings.TrimSpace(key) {
		case "processor":
			number = v
		case "model name", "cpu model", "uarch":
			names[number] = strings.Join(strings.Fields(v), " ")
			if board == "" {
				board = names[number]
			}
		}
	}
	type socket struct {
		name    string
		threads int
		cores   map[string]bool
	}
	sockets, order := map[string]*socket{}, []string{}
	for _, folder := range s.tree.List("sys/devices/system/cpu") {
		m := cpuFolder.FindStringSubmatch(folder)
		if m == nil {
			continue
		}
		at := "sys/devices/system/cpu/" + folder + "/topology/"
		id := s.text(at + "physical_package_id")
		if sockets[id] == nil {
			sockets[id] = &socket{cores: map[string]bool{}}
			order = append(order, id)
		}
		k := sockets[id]
		k.threads++
		k.cores[s.text(at+"cluster_id")+"/"+s.text(at+"core_id")] = true
		if k.name == "" {
			k.name = names[m[1]]
		}
	}
	for i, id := range order {
		k := sockets[id]
		if k.name == "" {
			k.name = board
		}
		if k.name == "" {
			k.name = strings.TrimSpace(s.text("sys/firmware/devicetree/base/model") + " processor")
		}
		d := &Device{ID: "processor" + itoa(i), Parent: RootID, Class: ClassProcessor, Name: k.name}
		d.detail("cores", itoa(len(k.cores)))
		d.detail("threads", itoa(k.threads))
		s.add(d)
	}
}
