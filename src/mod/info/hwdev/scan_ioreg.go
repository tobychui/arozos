package hwdev

import (
	"cmp"
	"fmt"
	"hash/fnv"
	"slices"
	"strconv"
	"strings"

	"imuslab.com/arozos/mod/info/macinfo"
)

/*
	macOS devices

	The IOKit registry has an entry for every device, and entries for the
	drivers between them. The path of an entry leads through everything it hangs
	on, so it is the ID here, and the parent of a device is the nearest entry
	above it that is a device in the list, just like with /sys on Linux.

	Only a few classes of entries are devices people would look for; they are
	asked for one by one. Apple silicon and Intel Macs share most of them.
*/

type regScanner struct {
	host macinfo.Host
}

// scan state of one run
type regScan struct {
	macinfo.Host
	byPath map[string]*Device
	order  []*Device
	//unnamed devices do not tell a name, so theirs is only what they are
	unnamed map[*Device]bool
}

func (s *regScanner) scan() ([]*Device, error) {
	run := &regScan{Host: s.host, byPath: map[string]*Device{}, unnamed: map[*Device]bool{}}
	run.pci()
	run.usb()
	run.thunderbolt()
	run.disks()
	run.network()
	run.graphics()
	run.bluetooth()
	run.input()
	run.others()
	run.sound()
	run.processor()
	for _, d := range run.order {
		if d.Parent == "" {
			d.Parent = RootID
			if up := run.above(d.ID); up != nil {
				d.Parent = up.ID
			}
		}
	}
	emptyPorts(run.order)
	return run.order, nil
}

// revision looks at the numbers of everything that can come and go
func (s *regScanner) revision() string {
	h := fnv.New64a()
	for _, class := range []string{"IOPCIDevice", "IOUSBHostDevice", "IOThunderboltSwitch", "IOMedia", "IONetworkInterface", "IOHIDDevice", "IOSerialBSDClient", "IODisplay"} {
		fmt.Fprintln(h, class)
		for _, e := range s.host.Services(class) {
			fmt.Fprintln(h, e.ID)
		}
	}
	//The outputs of Apple silicon are always there, with or without a monitor
	for _, e := range s.host.Services("IOMobileFramebuffer", "DisplayAttributes") {
		about := e.Dict("DisplayAttributes").Dict("ProductAttributes")
		serial, _ := about.Uint("SerialNumber")
		fmt.Fprintln(h, about.Text("ProductName"), serial)
	}
	for _, a := range s.host.AudioDevices() {
		if audioBuses[a.Transport] != "" {
			fmt.Fprintln(h, a.UID)
		}
	}
	for _, m := range s.host.Mounts() {
		fmt.Fprintln(h, m.Device, m.Point)
	}
	return strconv.FormatUint(h.Sum64(), 16)
}

// services lists entries in the order of their paths, so that numbers given to
// them stay the same
func (s *regScan) services(class string, keys ...string) []macinfo.Entry {
	list := s.Services(class, keys...)
	slices.SortStableFunc(list, func(a, b macinfo.Entry) int { return cmp.Compare(a.Path, b.Path) })
	return list
}

// add lists the device of an entry. Entries next to each other may have the
// same path; the number of the entry tells them apart.
func (s *regScan) add(e macinfo.Entry, d *Device) *Device {
	d.ID = e.Path
	if d.ID == "" || s.byPath[d.ID] != nil {
		d.ID += "#" + strconv.FormatUint(e.ID, 16)
	} else {
		s.byPath[d.ID] = d
	}
	d.Name, d.Manufacturer = strings.TrimSpace(printable(d.Name)), strings.TrimSpace(printable(d.Manufacturer))
	s.order = append(s.order, d)
	return d
}

// above returns the nearest listed device over a path, nil when there is none
func (s *regScan) above(at string) *Device {
	for at = macinfo.Up(at); at != ""; at = macinfo.Up(at) {
		if d := s.byPath[at]; d != nil {
			return d
		}
	}
	return nil
}

const bundleKey = "CFBundleIdentifier"

// kext is the driver behind an entry
func kext(e macinfo.Entry) *Driver {
	if name := e.Text(bundleKey); name != "" {
		return &Driver{Name: name}
	}
	return nil
}

func (s *regScan) pci() {
	const status, capabilities = "IOPCIExpressLinkStatus", "IOPCIExpressLinkCapabilities"
	for _, e := range s.services("IOPCIDevice", "class-code", "vendor-id", "device-id", "subsystem-vendor-id", "subsystem-id", "revision-id",
		"pcidebug", "model", "IOName", status, capabilities) {
		id := func(key string, digits int) string {
			v, ok := e.Uint(key)
			if !ok {
				return ""
			}
			return fmt.Sprintf("%0*x", digits, v&(1<<(digits*4)-1))
		}
		p := &PCI{Address: pciAddress(e.Text("pcidebug")), VendorID: id("vendor-id", 4), DeviceID: id("device-id", 4), Revision: id("revision-id", 2)}
		if v := id("subsystem-vendor-id", 4); v != "" && v != "0000" {
			p.Subsystem = v + ":" + id("subsystem-id", 4)
		}
		if v, ok := e.Uint(status); ok {
			p.Gen, p.Lanes = pcieLink(v)
		}
		if v, ok := e.Uint(capabilities); ok {
			p.MaxGen, p.MaxLanes = pcieLink(v)
		}
		code := id("class-code", 6)
		class, title := pciClassOf(code)
		vendor, name := pciVendors[p.VendorID], e.Text("model")
		d := &Device{Class: class, Name: name, Bus: "PCI", Location: e.Name, Manufacturer: vendor, PCI: p}
		if name == "" {
			d.Name = strings.TrimSpace(vendor + " " + title)
			s.unnamed[d] = true
		}
		if v := e.Text("IOName"); v != "" {
			d.HardwareIDs = []string{v}
		}
		//Parts of Apple's own chips with no class are of no interest
		d.Hidden = vendor == "Apple" && strings.HasPrefix(code, "ff")
		s.add(e, d)
	}
}

// pciAddress reads 2:0:1, or 0:0:0(2:2) for a bridge, both decimal
func pciAddress(s string) string {
	s, _, _ = strings.Cut(s, "(")
	var bus, device, function int
	if n, _ := fmt.Sscanf(s, "%d:%d:%d", &bus, &device, &function); n != 3 {
		return ""
	}
	return fmt.Sprintf("%02x:%02x.%x", bus, device, function)
}

// pcieLink reads the generation and lanes from a link register; they are at the
// same place in the status and the capabilities. All bits are set when there is
// no link.
func pcieLink(register uint64) (gen, lanes int) {
	gen, lanes = int(register&15), int(register>>4&63)
	if register&0xffff == 0xffff || gen == 0 || gen > 6 || lanes == 0 || lanes > 32 {
		return 0, 0
	}
	return gen, lanes
}

// usbSpeeds is tIOUSBHostConnectionSpeed, in Mbps
var usbSpeeds = map[uint64]float64{1: 12, 2: 1.5, 3: 480, 4: 5000, 5: 10000, 6: 20000}

func (s *regScan) usb() {
	const location = "locationID"
	onChip := map[*Device]bool{}
	for _, e := range s.services("AppleUSBHostController", location, bundleKey) {
		at, _ := e.Uint(location)
		d := &Device{Class: ClassUSB, Name: "USB controller", Bus: "USB", Location: "Bus " + itoa(int(at>>24&255)), Driver: kext(e), USB: &USB{Hub: true, RootHub: true}}
		if up := s.above(e.Path); up != nil && up.Class == ClassUSB {
			d.Name = "USB root hub" //the controller itself is on the PCI bus
		} else {
			onChip[d] = true
		}
		s.add(e, d)
	}
	for _, e := range s.services("IOUSBHostDevice", "idVendor", "idProduct", "bcdUSB", "kUSBProductString", "USB Product Name", "kUSBVendorString", "USB Vendor Name",
		"kUSBSerialNumberString", "UsbLinkSpeed", "USBSpeed", "UsbPowerSinkCapability", location) {
		number := func(key string) uint64 { v, _ := e.Uint(key); return v }
		u := &USB{VendorID: fmt.Sprintf("%04x", number("idVendor")&0xffff), ProductID: fmt.Sprintf("%04x", number("idProduct")&0xffff),
			Product: cmp.Or(e.Text("kUSBProductString"), e.Text("USB Product Name"), e.Name), Serial: e.Text("kUSBSerialNumberString"),
			Version: bcdVersion(uint16(number("bcdUSB"))), MaxPower: int(number("UsbPowerSinkCapability") & 0xffff)}
		u.Mbps = float64(number("UsbLinkSpeed")) / 1e6
		if u.Mbps == 0 {
			u.Mbps = usbSpeeds[number("USBSpeed")]
		}
		at := uint32(number(location))
		u.Port = usbPort(at)
		s.add(e, &Device{Class: ClassUSB, Name: u.Product, Bus: "USB", Manufacturer: cmp.Or(e.Text("kUSBVendorString"), e.Text("USB Vendor Name")),
			Location: usbLocation(at), HardwareIDs: []string{"usb:" + u.VendorID + ":" + u.ProductID}, USB: u})
	}
	rank := map[*Device]int{}
	for _, e := range s.services("IOUSBHostInterface", "bInterfaceClass", "bInterfaceSubClass", "bInterfaceProtocol") {
		d := s.above(e.Path)
		if d == nil || d.USB == nil {
			continue
		}
		digits := func(key string) string { v, _ := e.Uint(key); return fmt.Sprintf("%02x", v) }
		if class, r := usbFunction(digits("bInterfaceClass"), digits("bInterfaceSubClass"), digits("bInterfaceProtocol")); r > rank[d] {
			d.Class, rank[d] = class, r
		}
	}
	s.usbPorts(onChip)
}

// usbPorts adds the ports of the controllers and hubs. onChip are the
// controllers in Apple silicon, which have ports no connector leads to; the
// others name it, as in .../Port-USB-C@1
func (s *regScan) usbPorts(onChip map[*Device]bool) {
	plugged := map[string]*Device{} //by the path of the port
	for _, d := range s.order {
		if d.USB != nil && !d.USB.RootHub {
			plugged[macinfo.Up(d.ID)] = d
		}
	}
	for _, e := range s.services("AppleUSBHostPort", "port", "locationID", "UsbIOPort") {
		hub, device := s.above(e.Path), plugged[e.Path]
		if hub == nil || hub.USB == nil {
			continue
		}
		at, _ := e.Uint("locationID")
		number := usbPort(uint32(at))
		if n, ok := e.Uint("port"); ok && n > 0 && n < 256 {
			number = int(n)
		}
		if number == 0 {
			continue
		}
		if device != nil {
			device.USB.Port = number
		}
		hub.USB.Hub = true
		if onChip[hub] {
			_, connector, ok := strings.Cut(e.Text("UsbIOPort"), "/Port-")
			if ok { //one controller per connector
				hub.Name = "USB controller (" + strings.ReplaceAll(connector, "@", " ") + ")"
			} else if device == nil {
				continue
			}
		}
		hub.USB.Ports = append(hub.USB.Ports, Port{Number: number, SuperSpeed: strings.Contains(e.Class, "USB30") || hub.USB.Mbps >= 5000})
	}
}

// usbPort reads the port a USB device is on from its location: the number of
// the bus, then a digit for the port on every hub on the way
func usbPort(location uint32) int {
	for digits := location & 0xffffff; digits != 0; digits >>= 4 {
		if digits&15 != 0 {
			return int(digits & 15)
		}
	}
	return 0
}

// usbLocation writes a location like Linux does: Bus 1, port 4.2
func usbLocation(location uint32) string {
	var ports []string
	for shift := 20; shift >= 0; shift -= 4 {
		digit := location >> shift & 15
		if digit == 0 {
			break
		}
		ports = append(ports, itoa(int(digit)))
	}
	out := "Bus " + itoa(int(location>>24))
	if len(ports) > 0 {
		out += ", port " + strings.Join(ports, ".")
	}
	return out
}

func (s *regScan) thunderbolt() {
	controllers := s.services("IOThunderboltController", bundleKey)
	for i, e := range controllers {
		name := "Thunderbolt controller"
		if len(controllers) > 1 {
			name += " " + itoa(i+1)
		}
		s.add(e, &Device{Class: ClassSystem, Name: name, Bus: "Thunderbolt", Driver: kext(e)})
	}
	for _, e := range s.services("IOThunderboltSwitch", "Depth", "Device Vendor Name", "Device Model Name") {
		if depth, _ := e.Uint("Depth"); depth == 0 {
			continue //the controller itself
		}
		vendor, model := e.Text("Device Vendor Name"), e.Text("Device Model Name")
		s.add(e, &Device{Class: ClassOther, Name: cmp.Or(model, strings.TrimSpace(vendor+" Thunderbolt device")), Bus: "Thunderbolt", Manufacturer: vendor})
	}
}

// diskBuses gives the ways a disk is connected the names used on Linux. Any
// other, such as SATA, USB or Apple Fabric, is written as macOS does.
var diskBuses = map[string]string{"PCI-Express": "NVMe", "PCI": "NVMe", "Secure Digital": "SD/MMC", "Serial ATA": "SATA"}

func (s *regScan) disks() {
	for _, e := range s.services("IONVMeController", bundleKey) {
		if up := s.above(e.Path); up != nil && up.Class == ClassStorage && up.Bus == "PCI" {
			up.Driver = kext(e)
			continue
		}
		s.add(e, &Device{Class: ClassStorage, Name: "NVMe controller", Bus: "Apple Fabric", Manufacturer: "Apple", Driver: kext(e)})
	}
	const about, connection = "Device Characteristics", "Protocol Characteristics"
	drives := map[string]macinfo.Entry{}
	for _, e := range s.services("IOBlockStorageDevice", about, connection) {
		drives[e.Path] = e
	}
	for _, e := range s.services("IOCDBlockStorageDevice", about, connection) { //DVD and Blu-ray drives too
		name, bus := driveNames(e.Dict(about), e.Dict(connection))
		s.add(e, &Device{Class: ClassOptical, Name: cmp.Or(name, "Optical drive"), Bus: bus})
		delete(drives, e.Path)
	}

	media := s.services("IOMedia", "BSD Name", "Whole", "Size", "Removable", "FullName", "Role")
	isMedia := map[string]bool{}
	for _, e := range media {
		isMedia[e.Path] = true
	}
	mounts := map[string]macinfo.Mount{}
	for _, m := range s.Mounts() {
		mounts[m.Device] = m
	}
	for _, e := range media {
		//A whole disk right on a drive: APFS containers, which are whole disks
		//as well, are on a partition
		var drive macinfo.Entry
		found := false
		for at := macinfo.Up(e.Path); at != "" && !found && !isMedia[at]; at = macinfo.Up(at) {
			drive, found = drives[at]
		}
		if !found || !e.Is("Whole") {
			continue
		}
		info, how := drive.Dict(about), drive.Dict(connection)
		if how.Text("Physical Interconnect") == "Virtual Interface" {
			continue //a disk image
		}
		name, bus := driveNames(info, how)
		disk := &Disk{Name: e.Text("BSD Name"), Bus: bus, Serial: info.Text("Serial Number"), Firmware: info.Text("Product Revision Level"), Removable: e.Is("Removable")}
		disk.Size, _ = e.Uint("Size")
		switch {
		case bus == "SD/MMC":
			disk.Kind = "card"
		case info.Text("Medium Type") == "Solid State":
			disk.Kind = "ssd"
		case info.Text("Medium Type") == "Rotational":
			disk.Kind = "hdd"
		}
		disk.Volumes = volumesOf(e, media, mounts)
		s.add(e, &Device{Class: ClassDisk, Name: cmp.Or(name, strings.TrimSpace(bus+" disk")), Bus: bus, Location: disk.Name, Disk: disk})
	}
}

// driveNames returns the model of a drive and how it is connected
func driveNames(about, connection macinfo.Entry) (name, bus string) {
	vendor, product := about.Text("Vendor Name"), about.Text("Product Name")
	if name = product; vendor != "" && !strings.HasPrefix(strings.ToLower(product), strings.ToLower(vendor)) {
		name = strings.TrimSpace(vendor + " " + product)
	}
	bus = connection.Text("Physical Interconnect")
	return name, cmp.Or(diskBuses[bus], bus)
}

// volumesOf lists the partitions of a disk. The volumes in an APFS container
// share its space, so the partition it is on is shown as one, named after the
// volumes people see.
func volumesOf(disk macinfo.Entry, media []macinfo.Entry, mounts map[string]macinfo.Mount) []Volume {
	out := []Volume{}
	add := func(part macinfo.Entry) {
		v := Volume{Name: part.Text("BSD Name")}
		v.Size, _ = part.Uint("Size")
		var labels, points []string
		for _, e := range media {
			if e.Path != part.Path && !strings.HasPrefix(e.Path, part.Path+"/") {
				continue
			}
			if name := e.Text("FullName"); name != "" && e.Class == "AppleAPFSVolume" && userVolume(e.List("Role")) {
				labels = append(labels, name)
			}
			m, ok := mounts[e.Text("BSD Name")]
			if !ok {
				continue
			}
			v.FileSystem, v.Size, v.Free, v.Known = m.Type, m.Size, m.Free, true
			//The others are parts of macOS below /System/Volumes
			if name, ok := strings.CutPrefix(m.Point, "/Volumes/"); ok || m.Point == "/" {
				points = append(points, m.Point)
				if e.Path == part.Path && ok {
					labels = append(labels, name)
				}
			}
		}
		v.Label, v.Mount = strings.Join(labels, ", "), strings.Join(points, ", ")
		if v.Label == "" && part.Path != disk.Path {
			v.Label = part.Name
		}
		out = append(out, v)
	}
	for _, e := range media {
		if rest, ok := strings.CutPrefix(e.Path, disk.Path+"/"); ok && strings.HasPrefix(e.Text("BSD Name"), disk.Text("BSD Name")+"s") && rest != "" {
			add(e)
		}
	}
	if _, mounted := mounts[disk.Text("BSD Name")]; len(out) == 0 && mounted {
		add(disk) //a file system on the whole disk
	}
	slices.SortStableFunc(out, func(a, b Volume) int {
		return cmp.Or(cmp.Compare(len(a.Name), len(b.Name)), cmp.Compare(a.Name, b.Name))
	})
	return out
}

// userVolume tells if an APFS volume is one people see. macOS spreads itself
// over several more, each with a role such as Preboot, Recovery or VM.
func userVolume(roles []string) bool {
	return len(roles) == 0 || slices.Contains(roles, "System") || slices.Contains(roles, "No specific role")
}

func (s *regScan) network() {
	names := s.NetworkNames()
	for _, e := range s.services("IONetworkInterface", "BSD Name") {
		device := e.Text("BSD Name")
		if names[device] == "" {
			continue //only for macOS itself
		}
		d := s.above(e.Path)
		switch {
		case d != nil && d.Bus == "USB" && slices.Contains([]string{ClassUSB, ClassPort, ClassNetwork}, d.Class) && !hasDetail(d, "interface"):
			d.Class = ClassNetwork
		case d != nil && d.Bus == "PCI" && d.Class == ClassNetwork && !hasDetail(d, "interface"):
			if s.unnamed[d] {
				d.Name = names[device] //says more than its class does
			}
		default:
			d = s.add(e, &Device{Class: ClassNetwork, Name: names[device], Location: device})
			//What a computer plugged into a USB-C port would see this Mac as
			d.Hidden = strings.Contains(e.Path, "/AppleUSBDeviceNCM")
		}
		d.detail("interface", device)
		about, ok := s.Parent(e, "IOMACAddress", "IOLinkStatus", "IOLinkSpeed")
		if !ok {
			continue
		}
		if mac := about.Bytes("IOMACAddress"); len(mac) == 6 {
			d.detail("mac", fmt.Sprintf("%02x:%02x:%02x:%02x:%02x:%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]))
		}
		//Bit 0 tells that bit 1 is right, which tells if there is a link
		if status, ok := about.Uint("IOLinkStatus"); ok && status&1 == 1 {
			if status&2 == 0 {
				d.detail("linkState", "down")
				continue
			}
			d.detail("linkState", "up")
			if speed, _ := about.Uint("IOLinkSpeed"); speed >= 1e6 {
				d.detail("linkSpeed", strconv.FormatUint(speed/1e6, 10)+" Mbps")
			}
		}
	}
}

func hasDetail(d *Device, key string) bool {
	return slices.ContainsFunc(d.Details, func(x Detail) bool { return x.Key == key })
}

func (s *regScan) graphics() {
	for _, e := range s.services("IOAccelerator", "model", "gpu-core-count", bundleKey) {
		if up := s.above(e.Path); up != nil && up.Class == ClassDisplay {
			up.Driver = kext(e)
			continue
		}
		d := s.add(e, &Device{Class: ClassDisplay, Name: strings.TrimSpace(e.Text("model") + " GPU"), Manufacturer: "Apple", Bus: "Apple Fabric", Driver: kext(e)})
		if n, ok := e.Uint("gpu-core-count"); ok && n > 0 {
			d.detail("cores", strconv.FormatUint(n, 10))
		}
	}
	//Apple silicon reads the EDID of a monitor itself and tells what was in it
	for _, e := range s.services("IOMobileFramebuffer", "DisplayAttributes", "DisplayWidth", "DisplayHeight", "external") {
		about := e.Dict("DisplayAttributes").Dict("ProductAttributes")
		if len(about.Props) == 0 {
			continue //nothing is connected
		}
		number := func(from macinfo.Entry, key string) int { v, _ := from.Uint(key); return int(v & 0xffffffff) }
		m := edid{name: about.Text("ProductName"), serial: about.Text("AlphanumericSerialNumber"), year: number(about, "YearOfManufacture"),
			width: number(e, "DisplayWidth"), height: number(e, "DisplayHeight")}
		if maker := about.Text("ManufacturerID"); len(maker) == 3 {
			m.vendor = maker
		}
		if n := number(about, "SerialNumber"); m.serial == "" && n > 0 {
			m.serial = itoa(n)
		}
		d := &Device{Name: "Monitor", Class: ClassMonitor, Bus: "Display"}
		if !e.Is("external") {
			d.Name, m.vendor = "Built-in display", "APP"
		}
		m.describe(d)
		s.add(e, d)
	}
	for _, e := range s.services("IODisplay", "IODisplayEDID") { //Intel Macs
		d := &Device{Name: "Monitor", Class: ClassMonitor, Bus: "Display"}
		if m, ok := parseEDID(e.Bytes("IODisplayEDID")); ok {
			m.describe(d)
		}
		s.add(e, d)
	}
}

// bluetooth adds the controller, which is a function of the wireless chip or a
// USB device but shown by macOS at a place of its own, where everything
// connected through it is as well
func (s *regScan) bluetooth() {
	for _, e := range s.services("IOBluetoothHCIController", bundleKey) {
		at := slices.IndexFunc(s.order, func(d *Device) bool { return d.Class == ClassBluetooth })
		if at < 0 {
			s.add(e, &Device{Class: ClassBluetooth, Name: "Bluetooth controller", Manufacturer: "Apple", Driver: kext(e)})
			continue
		}
		s.byPath[e.Path] = s.order[at]
		s.order[at].Driver = kext(e)
	}
}

// builtInSensors names the sensors of a MacBook, which only have a short name
// in the registry
var builtInSensors = map[string]string{"accel": "Accelerometer", "gyro": "Gyroscope", "als": "Ambient light sensor", "las": "Lid angle sensor"}

// input lists keyboards, mice and the like that are not on the USB, whose
// devices know what they are
func (s *regScan) input() {
	for _, e := range s.services("IOHIDDevice", "Product", "Manufacturer", "Transport", "PrimaryUsagePage", "PrimaryUsage", "Built-In") {
		if up := s.above(e.Path); up != nil && up.Bus == "USB" {
			continue
		}
		page, _ := e.Uint("PrimaryUsagePage")
		usage, _ := e.Uint("PrimaryUsage")
		//What the entry above is called says more than AppleSPUHIDDevice
		under := macinfo.Up(e.Path)
		under, _, _ = strings.Cut(under[strings.LastIndexByte(under, '/')+1:], "@")
		product, class, name := e.Text("Product"), hidClass(page, usage), ""
		d := &Device{Class: class, Bus: e.Text("Transport"), Manufacturer: e.Text("Manufacturer")}
		switch {
		case e.Text("Transport") == "SPU":
			name = builtInSensors[under]
			d.Class, d.Hidden = ClassSensor, name == ""
		case class == ClassKeyboard && e.Is("Built-In"):
			name = "Built-in keyboard"
		case class == ClassMouse && e.Is("Built-In"):
			name = "Built-in trackpad"
		default:
			//Pages from 0xff00 on are a matter between a device and its maker.
			//The sound chip listens to the buttons of a headset, there or not.
			d.Hidden = page >= 0xff00 || e.Text("Transport") == "Audio"
		}
		d.Name = cmp.Or(name, product, under, e.Class)
		if name != "" {
			d.detail("driverName", cmp.Or(product, under))
		}
		s.add(e, d)
	}
}

// hidClass tells what an input device is from its main usage
func hidClass(page, usage uint64) string {
	switch {
	case page == 1 && (usage == 6 || usage == 7):
		return ClassKeyboard
	case page == 1 && (usage == 1 || usage == 2), page == 13: //pointer, mouse, touch panels and pads
		return ClassMouse
	case page == 0x20:
		return ClassSensor
	}
	return ClassHID
}

// others lists the battery, security chips, the camera and serial ports
func (s *regScan) others() {
	for _, e := range s.services("AppleSmartBattery", "BatteryInstalled", "CurrentCapacity", "NominalChargeCapacity", "DesignCapacity", "CycleCount", bundleKey) {
		if !e.Is("BatteryInstalled") {
			continue
		}
		d := s.add(e, &Device{Class: ClassBattery, Name: "Built-in battery", Manufacturer: "Apple"})
		if charge, ok := e.Uint("CurrentCapacity"); ok && charge <= 100 {
			d.detail("charge", itoa(int(charge))+" %")
		}
		full, _ := e.Uint("NominalChargeCapacity")
		if design, _ := e.Uint("DesignCapacity"); full > 0 && design > 0 {
			d.detail("batteryHealth", fmt.Sprintf("%d %%", min(full*100/design, 100))) //new ones have a little more
		}
		if n, _ := e.Uint("CycleCount"); n > 0 {
			d.detail("cycles", itoa(int(n)))
		}
	}
	for _, chip := range []struct{ service, name string }{{"AppleSEPManager", "Secure Enclave"}, {"AppleBiometricSensor", "Touch ID sensor"}} {
		for _, e := range s.services(chip.service, bundleKey) {
			s.add(e, &Device{Class: ClassSecurity, Name: chip.name, Manufacturer: "Apple", Driver: kext(e)})
		}
	}
	//The camera driver is named after the chip: H13 is the M1
	for chip := 13; chip < 30; chip++ {
		for _, e := range s.services("AppleH"+itoa(chip)+"CamIn", "FrontCameraExpected", bundleKey) {
			if e.Is("FrontCameraExpected") { //a Mac mini has the driver only
				s.add(e, &Device{Class: ClassCamera, Name: "Built-in camera", Manufacturer: "Apple", Driver: kext(e)})
			}
		}
	}
	for _, e := range s.services("IOSerialBSDClient", "IOTTYDevice", "IOCalloutDevice") {
		up := s.above(e.Path)
		//Those of Bluetooth devices and the debug console have no connector
		s.add(e, &Device{Class: ClassPort, Name: "Serial port (" + e.Text("IOTTYDevice") + ")", Location: e.Text("IOCalloutDevice"),
			Hidden: up == nil || up.Class == ClassBluetooth || (up.Bus != "USB" && up.Bus != "PCI")})
	}
}

// audioBuses names how sound devices are connected. What is not in it is made
// up by software, or a phone nearby.
var audioBuses = map[string]string{"bltn": "Built-in", "pci ": "PCI", "usb ": "USB", "fwir": "FireWire", "blue": "Bluetooth", "blea": "Bluetooth",
	"hdmi": "HDMI", "dprt": "DisplayPort", "thun": "Thunderbolt"}

func (s *regScan) sound() {
	for _, a := range s.AudioDevices() {
		d := &Device{Parent: RootID, Class: ClassAudio, Name: a.Name, Manufacturer: a.Maker, Bus: audioBuses[a.Transport]}
		if d.Bus == "USB" {
			at := slices.IndexFunc(s.order, func(x *Device) bool { return x.USB != nil && !x.USB.RootHub && x.USB.Product == a.Name })
			if at >= 0 && s.order[at].Class == ClassAudio {
				continue //listed already
			} else if at >= 0 {
				d.Parent = s.order[at].ID //the microphone in a camera
			}
		}
		if d.Bus == "" {
			d.Bus, d.Hidden = "Software", true
		}
		s.add(macinfo.Entry{Path: "audio:" + a.UID, ID: uint64(len(s.order))}, d)
	}
}

func (s *regScan) processor() {
	d := s.add(macinfo.Entry{Path: "processor0"}, &Device{Parent: RootID, Class: ClassProcessor, Name: cmp.Or(s.Text("machdep.cpu.brand_string"), "Processor")})
	if n := s.Number("hw.physicalcpu"); n > 0 {
		cores := strconv.FormatUint(n, 10)
		//The kinds of cores in Apple silicon, the fastest first
		var kinds []string
		for i := range s.Number("hw.nperflevels") {
			level := "hw.perflevel" + strconv.FormatUint(i, 10)
			if n, name := s.Number(level+".physicalcpu"), s.Text(level+".name"); n > 0 && name != "" {
				kinds = append(kinds, strconv.FormatUint(n, 10)+" "+name)
			}
		}
		if len(kinds) > 1 {
			cores += " (" + strings.Join(kinds, ", ") + ")"
		}
		d.detail("cores", cores)
	}
	if n := s.Number("hw.logicalcpu"); n > 0 {
		d.detail("threads", strconv.FormatUint(n, 10))
	}
}
