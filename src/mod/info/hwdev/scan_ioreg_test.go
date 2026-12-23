package hwdev

import (
	"encoding/binary"
	"reflect"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/info/macinfo"
)

type props = map[string]any

func le32(v uint32) []byte { return binary.LittleEndian.AppendUint32(nil, v) }

// mac is a registry that is being filled
type mac struct{ *macinfo.Fake }

// put adds an entry below another; bases are what its class is derived from
func (m mac) put(above, name, class string, p props, bases ...string) string {
	path := above + "/" + name
	bare, _, _ := strings.Cut(name, "@")
	m.Entries = append(m.Entries, macinfo.FakeEntry{Entry: macinfo.Entry{ID: uint64(len(m.Entries) + 0x100), Path: path, Class: class, Name: bare, Props: p}, Bases: bases})
	return path
}

// usbDevice adds a port with a device on it; faces are class/subclass/protocol
func (m mac) usbDevice(hub, name string, port int, p props, faces ...[3]int64) string {
	at := m.put(hub, "Port@"+itoa(port), "AppleUSB20HubPort", props{"port": le32(uint32(port))}, "AppleUSBHostPort")
	device := m.put(at, name, "IOUSBHostDevice", p)
	for i, f := range faces {
		m.put(device, "IOUSBHostInterface@"+itoa(i), "IOUSBHostInterface", props{"bInterfaceClass": f[0], "bInterfaceSubClass": f[1], "bInterfaceProtocol": f[2]})
	}
	return device
}

func media(name string, size int64, whole bool) props {
	return props{"BSD Name": name, "Size": size, "Whole": whole, "Removable": false}
}

const soc = "IOService:/AppleARMPE/arm-io@1/AppleSoCIO"

// macBook has Apple silicon, its own SSD, a monitor, and on its first USB-C port
// a hub with a keyboard, a network adapter, a camera and a memory stick
func macBook() mac {
	m := mac{&macinfo.Fake{
		Nets: map[string]string{"en0": "Wi-Fi", "en1": "Thunderbolt 1", "en3": "Ethernet Adapter (en3)", "en7": "USB 10/100/1000 LAN"},
		Audio: []macinfo.AudioDevice{{Name: "MacBook Pro Speakers", Maker: "Apple Inc.", UID: "BuiltInSpeakerDevice", Transport: "bltn"},
			{Name: "HD Webcam", UID: "AppleUSBAudioEngine:cam", Transport: "usb "}, {Name: "iPhone Microphone", UID: "phone", Transport: "ccwl"}},
		Mounted: []macinfo.Mount{{Device: "disk3s1s1", Point: "/", Type: "apfs", Size: 900, Free: 500}, {Device: "disk3s5", Point: "/System/Volumes/Data", Type: "apfs", Size: 900, Free: 500},
			{Device: "disk1s1", Point: "/System/Volumes/iSCPreboot", Type: "apfs", Size: 50, Free: 40}, {Device: "disk4s1", Point: "/Volumes/STICK", Type: "msdos", Size: 64, Free: 10}},
		Texts:   map[string]string{"machdep.cpu.brand_string": "Apple M5 Pro", "hw.perflevel0.name": "Super", "hw.perflevel1.name": "Performance"},
		Numbers: map[string]uint64{"hw.physicalcpu": 15, "hw.logicalcpu": 15, "hw.nperflevels": 2, "hw.perflevel0.physicalcpu": 5, "hw.perflevel1.physicalcpu": 10},
	}}
	//A wireless chip with two functions, and one of no interest
	bridge := m.put(soc, "pci-bridge0@0", "IOPCIDevice", props{"class-code": le32(0x060400), "vendor-id": le32(0x106b), "device-id": le32(0x100c), "pcidebug": "0:0:0(2:2)", "IOPCIExpressLinkStatus": int64(0xffff)})
	wifi := m.put(bridge+"/IOPP", "wlan@0", "IOPCIDevice", props{"class-code": le32(0x0d2000), "vendor-id": le32(0x106b), "device-id": le32(0x1902), "pcidebug": "2:0:1",
		"IOName": "pci106b,1902", "IOPCIExpressLinkStatus": int64(0x1013), "IOPCIExpressLinkCapabilities": int64(0x434814), "subsystem-vendor-id": le32(0x106b), "subsystem-id": le32(0x1902), "revision-id": le32(1)})
	m.put(bridge+"/IOPP", "bt@0,2", "IOPCIDevice", props{"class-code": le32(0x0d1100), "vendor-id": le32(0x106b)})
	m.put(bridge+"/IOPP", "control@0", "IOPCIDevice", props{"class-code": le32(0xff0000), "vendor-id": le32(0x106b)})
	link := m.put(wifi, "IOSkywalkLegacyEthernet", "IOSkywalkLegacyEthernet", props{"IOMACAddress": []byte{0, 0x11, 0x22, 0x33, 0x44, 0x55}, "IOLinkStatus": int64(3), "IOLinkSpeed": int64(1200e6)})
	m.put(link, "en0", "IOSkywalkLegacyEthernetInterface", props{"BSD Name": "en0"}, "IONetworkInterface")
	hci := m.put("IOService:/IOResources", "IOBluetoothHCIController", "IOBluetoothHCIController", props{bundleKey: "com.apple.iokit.IOBluetoothFamily"})
	m.put(hci+"/E700", "IOSerialBSDClient", "IOSerialBSDClient", props{"IOTTYDevice": "E700", "IOCalloutDevice": "/dev/cu.E700"})
	m.put(hci+"/Magic Mouse", "AppleHIDDevice", "AppleHIDDevice", props{"Product": "Magic Mouse", "Transport": "Bluetooth", "PrimaryUsagePage": int64(1), "PrimaryUsage": int64(2)}, "IOHIDDevice")

	//The SSD: two containers, the second with macOS on it
	nvme := m.put(soc, "AppleANS3", "AppleANS3Controller", props{bundleKey: "com.apple.iokit.IONVMeFamily"}, "IONVMeController")
	drive := m.put(nvme, "NS_01@1", "IOEmbeddedNVMeBlockDevice", props{"Device Characteristics": props{"Product Name": "APPLE SSD AP1024Z", "Vendor Name": "", "Serial Number": "0770", "Product Revision Level": "241.40", "Medium Type": "Solid State"},
		"Protocol Characteristics": props{"Physical Interconnect": "Apple Fabric"}}, "IOBlockStorageDevice")
	ssd := m.put(drive+"/IOBlockStorageDriver", "APPLE SSD AP1024Z Media", "IOMedia", media("disk0", 1000, true))
	container := func(at string, name string, size int64) string {
		return m.put(at+"/AppleAPFSContainerScheme", "AppleAPFSMedia", "AppleAPFSMedia", media(name, size, true), "IOMedia") + "/AppleAPFSContainer"
	}
	volume := func(at, name, device string, role ...any) string {
		p := media(device, 900, false)
		p["FullName"], p["Role"] = name, role
		return m.put(at, name+"@1", "AppleAPFSVolume", p, "IOMedia")
	}
	first := container(m.put(ssd+"/IOGUIDPartitionScheme", "iBootSystemContainer@1", "IOMedia", media("disk0s1", 50, false)), "disk1", 50)
	volume(first, "iSCPreboot", "disk1s1", "Preboot")
	second := container(m.put(ssd+"/IOGUIDPartitionScheme", "Container@2", "IOMedia", media("disk0s2", 900, false)), "disk3", 900)
	system := volume(second, "Macintosh HD", "disk3s1", "System")
	m.put(system, "com.apple.os.update-1@1", "AppleAPFSSnapshot", media("disk3s1s1", 900, false), "IOMedia")
	volume(second, "Data", "disk3s5", "Data")
	image := m.put("IOService:/IOResources", "DiskImage", "IODiskImageBlockStorageDevice", props{"Protocol Characteristics": props{"Physical Interconnect": "Virtual Interface"}}, "IOBlockStorageDevice")
	m.put(image, "Disk Image Media", "IOMedia", media("disk9", 5, true))

	//USB
	xhci := m.put(soc, "AppleT8142USBXHCI@00000000", "AppleT8142USBXHCI", props{"locationID": int64(0), bundleKey: "com.apple.driver.usb.AppleSynopsysUSB40XHCI"}, "AppleUSBHostController")
	connector := "IOService:/AppleARMPE/arm-io@1/Port-USB-C@1"
	usb2 := m.put(xhci, "usb-drd0-port-hs@00100000", "AppleUSB20XHCIARMPort", props{"port": le32(1), "UsbIOPort": connector}, "AppleUSBHostPort")
	m.put(xhci, "usb-drd0-port-ss@00200000", "AppleUSB30XHCIARMPort", props{"port": le32(2), "UsbIOPort": connector}, "AppleUSBHostPort")
	hub := m.put(usb2, "USB2.1 Hub@00100000", "IOUSBHostDevice", props{"idVendor": int64(0x05e3), "idProduct": int64(0x0610), "bcdUSB": int64(0x0210), "kUSBProductString": "USB2.1 Hub",
		"kUSBVendorString": "GenesysLogic", "UsbLinkSpeed": int64(480e6), "UsbPowerSinkCapability": int64(500), "locationID": int64(0x00100000)})
	keyboard := m.usbDevice(hub, "USB Keyboard@00110000", 1, props{"idVendor": int64(0x046d), "idProduct": int64(0xc31c), "USBSpeed": int64(2), "locationID": int64(0x00110000)}, [3]int64{3, 1, 1}, [3]int64{3, 0, 0})
	m.put(keyboard, "AppleUserUSBHostHIDDevice", "AppleUserHIDDevice", props{"Product": "USB Keyboard", "Transport": "USB", "PrimaryUsagePage": int64(1), "PrimaryUsage": int64(6)}, "IOHIDDevice")
	lan := m.usbDevice(hub, "USB 10/100/1000 LAN@00120000", 2, props{"idVendor": int64(0x0bda), "idProduct": int64(0x8153), "kUSBSerialNumberString": "000001", "locationID": int64(0x00120000)}, [3]int64{0xff, 0xff, 0})
	ncm := m.put(lan+"/IOUSBHostInterface@0", "AppleUSBNCMData", "AppleUSBNCMData", props{"IOLinkStatus": int64(3), "IOLinkSpeed": int64(1000e6)})
	m.put(ncm, "en7", "IOEthernetInterface", props{"BSD Name": "en7"}, "IONetworkInterface")
	m.usbDevice(hub, "HD Webcam@00130000", 3, props{"kUSBProductString": "HD Webcam", "locationID": int64(0x00130000)}, [3]int64{1, 1, 0}, [3]int64{0x0e, 1, 0})
	stick := m.usbDevice(hub, "Ultra@00140000", 4, props{"USB Product Name": "Ultra", "USB Vendor Name": "SanDisk", "locationID": int64(0x00140000)}, [3]int64{8, 6, 80})
	flash := m.put(stick+"/IOUSBHostInterface@0", "IOSCSIPeripheralDeviceType00", "IOBlockStorageServices", props{"Device Characteristics": props{"Vendor Name": "SanDisk", "Product Name": "Ultra"},
		"Protocol Characteristics": props{"Physical Interconnect": "USB"}}, "IOBlockStorageDevice")
	p := media("disk4", 65, true)
	p["Removable"] = true
	whole := m.put(flash, "SanDisk Ultra Media", "IOMedia", p)
	m.put(whole+"/IOFDiskPartitionScheme", "Untitled 1@1", "IOMedia", media("disk4s1", 64, false))
	m.put(hub, "Port@5", "AppleUSB20HubPort", props{"port": le32(5)}, "AppleUSBHostPort")
	//Ports inside the chip
	auss := m.put(soc, "AppleT6050USBXHCIAUSS@08000000", "AppleT6050USBXHCIAUSS", props{"locationID": int64(0x08000000)}, "AppleUSBHostController")
	m.put(auss, "AppleUSBXHCIAUSSPort@08100000", "AppleUSBXHCIAUSSPort", props{"port": le32(1)}, "AppleUSBHostPort")

	thunder := m.put(soc, "IOThunderboltControllerType7", "IOThunderboltControllerType7", nil, "IOThunderboltController")
	local := m.put(thunder, "IOThunderboltSwitchType7", "IOThunderboltSwitchType7", props{"Depth": int64(0), "Device Model Name": "iOS"}, "IOThunderboltSwitch")
	m.put(local, "IOThunderboltSwitch", "IOThunderboltSwitch", props{"Depth": int64(1), "Device Vendor Name": "CalDigit, Inc.", "Device Model Name": "TS4"})
	ip := m.put(thunder, "AppleThunderboltIPPort", "AppleThunderboltIPPort", props{"IOLinkStatus": int64(1), "IOLinkSpeed": int64(80e9)})
	m.put(ip, "en1", "IOEthernetInterface", props{"BSD Name": "en1"}, "IONetworkInterface")
	m.put(soc+"/AppleUSBDeviceNCMData", "en3", "IOEthernetInterface", props{"BSD Name": "en3"}, "IONetworkInterface")
	m.put(soc, "anpi0", "IOEthernetInterface", props{"BSD Name": "anpi0"}, "IONetworkInterface")

	m.put(soc, "AGXAccelerator", "AGXAcceleratorG17X", props{"model": "Apple M5 Pro", "gpu-core-count": int64(16)}, "IOAccelerator")
	m.put(soc+"/disp0", "IOMobileFramebufferShim", "IOMobileFramebufferShim", props{"DisplayWidth": int64(3024), "DisplayHeight": int64(1964),
		"DisplayAttributes": props{"ProductAttributes": props{"ManufacturerID": "00-10-fa"}}}, "IOMobileFramebuffer")
	m.put(soc+"/dispext0", "IOMobileFramebufferShim", "IOMobileFramebufferShim", props{"external": true, "DisplayWidth": int64(3840), "DisplayHeight": int64(2160),
		"DisplayAttributes": props{"ProductAttributes": props{"ManufacturerID": "GSM", "ProductName": "LG ULTRAFINE", "SerialNumber": int64(1234), "YearOfManufacture": int64(2021)}}}, "IOMobileFramebuffer")
	m.put(soc+"/dispext1", "IOMobileFramebufferShim", "IOMobileFramebufferShim", props{"external": true}, "IOMobileFramebuffer")

	hid := func(under string, page, usage int64, transport string) {
		p := props{"PrimaryUsagePage": page, "PrimaryUsage": usage, "Transport": transport, "Manufacturer": "Apple", "Built-In": true}
		if transport == "FIFO" {
			p["Product"] = "Apple Internal Keyboard / Trackpad"
		}
		m.put(soc+"/"+under, "AppleHIDDevice", "AppleHIDDevice", p, "IOHIDDevice")
	}
	hid("keyboard", 1, 6, "FIFO")
	hid("multi-touch", 1, 2, "FIFO")
	hid("stm", 0xff00, 13, "FIFO")
	hid("las@3", 0x20, 138, "SPU")
	hid("wakehint", 0xff00, 1, "SPU")
	m.put(soc, "AppleSmartBattery", "AppleSmartBattery", props{"BatteryInstalled": true, "CurrentCapacity": int64(80), "NominalChargeCapacity": int64(5400), "DesignCapacity": int64(6000), "CycleCount": int64(13)})
	m.put(soc, "AppleSEPManager", "AppleSEPManager", nil)
	m.put(soc, "AppleSandDollar", "AppleSandDollar", nil, "AppleBiometricSensor")
	m.put(soc, "AppleH16CamIn", "AppleH16CamIn", props{"FrontCameraExpected": true})
	m.put(soc+"/debug-console", "IOSerialBSDClient", "IOSerialBSDClient", props{"IOTTYDevice": "debug-console"})
	return m
}

func scanMac(t *testing.T, host macinfo.Host) (list []*Device, find func(class, name string) *Device) {
	t.Helper()
	list, err := (&regScanner{host}).scan()
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{RootID: true}
	for _, d := range list {
		if ids[d.ID] || d.ID == "" || d.Name == "" {
			t.Errorf("ID %q, name %q", d.ID, d.Name)
		}
		ids[d.ID] = true
	}
	for _, d := range list {
		if !ids[d.Parent] {
			t.Errorf("%s hangs on %q", d.Name, d.Parent)
		}
	}
	return list, func(class, name string) *Device {
		t.Helper()
		for _, d := range list {
			if d.Class == class && d.Name == name {
				return d
			}
		}
		t.Fatalf("no %s called %q", class, name)
		return nil
	}
}

func names(list []*Device, class string, hidden bool) []string {
	var out []string
	for _, d := range list {
		if d.Class == class && d.Hidden == hidden {
			out = append(out, d.Name)
		}
	}
	return out
}

func TestMacWireless(t *testing.T) {
	list, find := scanMac(t, macBook())
	wifi, bridge := find(ClassNetwork, "Wi-Fi"), find(ClassSystem, "Apple PCI bridge")
	want := &PCI{Address: "02:00.1", VendorID: "106b", DeviceID: "1902", Subsystem: "106b:1902", Revision: "01", Gen: 3, Lanes: 1, MaxGen: 4, MaxLanes: 1}
	if !reflect.DeepEqual(wifi.PCI, want) || wifi.Parent != bridge.ID || wifi.Manufacturer != "Apple" {
		t.Errorf("Wi-Fi = %+v, %+v", wifi, wifi.PCI)
	}
	if d := detailsOf(wifi); d["interface"] != "en0" || d["mac"] != "00:11:22:33:44:55" || d["linkState"] != "up" || d["linkSpeed"] != "1200 Mbps" {
		t.Errorf("Wi-Fi details = %v", d)
	}
	if bridge.PCI.Lanes != 0 || bridge.PCI.Gen != 0 {
		t.Errorf("a bridge without a link = %+v", bridge.PCI)
	}
	//What macOS keeps with its Bluetooth driver hangs on the chip here
	bt := find(ClassBluetooth, "Apple Bluetooth controller")
	if bt.Driver == nil || bt.Driver.Name != "com.apple.iokit.IOBluetoothFamily" || find(ClassMouse, "Magic Mouse").Parent != bt.ID {
		t.Errorf("Bluetooth = %+v", bt)
	}
	if got := names(list, ClassPort, false); got != nil {
		t.Errorf("serial ports without a connector: %v", got)
	}
	if !find(ClassOther, "Apple PCI device").Hidden {
		t.Error("the control function of the chip is shown")
	}
	if got := names(list, ClassNetwork, false); !reflect.DeepEqual(got, []string{"Wi-Fi", "USB 10/100/1000 LAN", "Thunderbolt 1"}) {
		t.Errorf("network adapters = %v", got)
	}
	if d := detailsOf(find(ClassNetwork, "Thunderbolt 1")); d["linkState"] != "down" || d["linkSpeed"] != "" {
		t.Errorf("a port with nothing on it = %v", d)
	}
}

func TestMacDisks(t *testing.T) {
	list, find := scanMac(t, macBook())
	if got := names(list, ClassDisk, false); len(got) != 2 {
		t.Fatalf("disks = %v", got)
	}
	ssd := find(ClassDisk, "APPLE SSD AP1024Z")
	want := &Disk{Name: "disk0", Bus: "Apple Fabric", Kind: "ssd", Size: 1000, Serial: "0770", Firmware: "241.40", Volumes: []Volume{
		{Name: "disk0s1", Label: "iBootSystemContainer", FileSystem: "apfs", Size: 50, Free: 40, Known: true},
		{Name: "disk0s2", Label: "Macintosh HD", Mount: "/", FileSystem: "apfs", Size: 900, Free: 500, Known: true},
	}}
	if !reflect.DeepEqual(ssd.Disk, want) {
		t.Errorf("SSD = %+v", ssd.Disk)
	}
	if up := find(ClassStorage, "NVMe controller"); ssd.Parent != up.ID || up.Driver == nil {
		t.Errorf("the SSD hangs on %s", ssd.Parent)
	}
	stick := find(ClassDisk, "SanDisk Ultra")
	if !stick.Disk.Removable || stick.Bus != "USB" || !strings.HasSuffix(stick.Parent, "/Ultra@00140000") {
		t.Errorf("memory stick = %+v", stick)
	}
	if v := stick.Disk.Volumes; len(v) != 1 || v[0].Label != "STICK" || v[0].Mount != "/Volumes/STICK" || v[0].Free != 10 {
		t.Errorf("volumes of the stick = %+v", v)
	}
}

func TestMacUSB(t *testing.T) {
	_, find := scanMac(t, macBook())
	c := find(ClassUSB, "USB controller (USB-C 1)")
	hub := find(ClassUSB, "USB2.1 Hub")
	if want := []Port{{Number: 1, Device: hub.ID}, {Number: 2, SuperSpeed: true}}; !reflect.DeepEqual(c.USB.Ports, want) || !c.USB.RootHub {
		t.Errorf("controller = %+v", c.USB)
	}
	if u := hub.USB; u.Port != 1 || u.Mbps != 480 || u.Version != "2.1" || u.MaxPower != 500 || !u.Hub || u.RootHub || len(u.Ports) != 5 || hub.Parent != c.ID || hub.Location != "Bus 0, port 1" {
		t.Errorf("hub = %+v, %+v", hub, u)
	}
	for _, x := range []struct {
		class, name string
		port        int
	}{{ClassKeyboard, "USB Keyboard", 1}, {ClassNetwork, "USB 10/100/1000 LAN", 2}, {ClassCamera, "HD Webcam", 3}, {ClassUSB, "Ultra", 4}} {
		d := find(x.class, x.name)
		if d.Parent != hub.ID || d.USB.Port != x.port || hub.USB.Ports[x.port-1].Device != d.ID {
			t.Errorf("%s = %+v, %+v", x.name, d, d.USB)
		}
	}
	if hub.USB.Ports[4] != (Port{Number: 5}) {
		t.Errorf("the free port = %+v", hub.USB.Ports[4])
	}
	if d := find(ClassKeyboard, "USB Keyboard"); d.USB.Mbps != 1.5 || d.USB.VendorID != "046d" || d.USB.ProductID != "c31c" || d.Location != "Bus 0, port 1.1" {
		t.Errorf("keyboard = %+v", d.USB)
	}
	if d := find(ClassNetwork, "USB 10/100/1000 LAN"); d.USB.Serial != "000001" || detailsOf(d)["linkSpeed"] != "1000 Mbps" {
		t.Errorf("network adapter = %+v", d)
	}
	if d := find(ClassAudio, "HD Webcam"); d.Parent != find(ClassCamera, "HD Webcam").ID {
		t.Errorf("the microphone of the camera hangs on %s", d.Parent)
	}
	if d := find(ClassUSB, "USB controller"); len(d.USB.Ports) != 0 {
		t.Errorf("ports inside the chip are shown: %+v", d.USB.Ports)
	}
}

// The second port of an adapter gets an entry of its own
func TestMacUSBAdapterWithTwoPorts(t *testing.T) {
	m := mac{&macinfo.Fake{Nets: map[string]string{"en7": "LAN 1", "en8": "LAN 2"}}}
	xhci := m.put(soc, "USBXHCI@0", "AppleUSBXHCI", nil, "AppleUSBHostController")
	at := m.usbDevice(xhci, "Dual LAN@00100000", 1, props{"locationID": int64(0x00100000)}, [3]int64{0xff, 0, 0}, [3]int64{0xff, 0, 0})
	for i, name := range []string{"en7", "en8"} {
		m.put(m.put(at+"/IOUSBHostInterface@"+itoa(i), "Driver", "Driver", nil), name, "IOEthernetInterface", props{"BSD Name": name}, "IONetworkInterface")
	}
	_, find := scanMac(t, m)
	first, second := find(ClassNetwork, "Dual LAN"), find(ClassNetwork, "LAN 2")
	if detailsOf(first)["interface"] != "en7" || detailsOf(second)["interface"] != "en8" || second.Parent != first.ID || len(first.Details) != 1 {
		t.Errorf("first %+v, second %+v", first, second)
	}
}

func TestMacOtherDevices(t *testing.T) {
	list, find := scanMac(t, macBook())
	if d := detailsOf(find(ClassMonitor, "Built-in display")); d["resolution"] != "3024 x 1964" {
		t.Errorf("display = %v", d)
	}
	lg := find(ClassMonitor, "LG ULTRAFINE")
	if d := detailsOf(lg); lg.Manufacturer != "LG" || d["resolution"] != "3840 x 2160" || d["year"] != "2021" || d["serial"] != "1234" {
		t.Errorf("monitor = %+v", lg)
	}
	if got := names(list, ClassMonitor, false); len(got) != 2 {
		t.Errorf("monitors = %v", got)
	}
	for class, want := range map[string][]string{
		ClassKeyboard: {"USB Keyboard", "Built-in keyboard"}, ClassMouse: {"Magic Mouse", "Built-in trackpad"}, ClassSensor: {"Lid angle sensor"}, ClassHID: nil,
		ClassSecurity: {"Secure Enclave", "Touch ID sensor"}, ClassCamera: {"HD Webcam", "Built-in camera"}, ClassAudio: {"MacBook Pro Speakers", "HD Webcam"}, ClassDisplay: {"Apple M5 Pro GPU"},
	} {
		if got := names(list, class, false); !sameNames(got, want) {
			t.Errorf("%s = %v, want %v", class, got, want)
		}
	}
	if d := detailsOf(find(ClassBattery, "Built-in battery")); d["charge"] != "80 %" || d["batteryHealth"] != "90 %" || d["cycles"] != "13" {
		t.Errorf("battery = %v", d)
	}
	if d := detailsOf(find(ClassProcessor, "Apple M5 Pro")); d["cores"] != "15 (5 Super, 10 Performance)" || d["threads"] != "15" {
		t.Errorf("processor = %v", d)
	}
	if d := find(ClassOther, "TS4"); d.Manufacturer != "CalDigit, Inc." || !strings.HasSuffix(d.Parent, "IOThunderboltControllerType7") {
		t.Errorf("Thunderbolt dock = %+v", d)
	}
	if d := find(ClassAudio, "iPhone Microphone"); !d.Hidden {
		t.Error("the phone is shown as hardware of this Mac")
	}
}

func sameNames(a, b []string) bool {
	left := map[string]int{}
	for _, s := range a {
		left[s]++
	}
	for _, s := range b {
		left[s]--
	}
	for _, n := range left {
		if n != 0 {
			return false
		}
	}
	return true
}

// A Mac without a screen, a battery or a camera has drivers for them anyway
func TestMacMini(t *testing.T) {
	m := mac{&macinfo.Fake{}}
	m.put(soc, "AppleH16CamIn", "AppleH16CamIn", props{"FrontCameraExpected": false})
	m.put(soc, "AppleSmartBattery", "AppleSmartBattery", props{"BatteryInstalled": false})
	m.put(soc, "IOMobileFramebufferShim", "IOMobileFramebufferShim", props{"external": true}, "IOMobileFramebuffer")
	list, find := scanMac(t, m)
	if len(list) != 1 || find(ClassProcessor, "Processor") == nil {
		t.Errorf("made up devices: %d", len(list))
	}
}

// An Intel Mac has its controllers on the PCI bus
func TestIntelMac(t *testing.T) {
	const root = "IOService:/AppleACPIPlatformExpert/PCI0@0"
	m := mac{&macinfo.Fake{Texts: map[string]string{"machdep.cpu.brand_string": "Intel(R) Core(TM) i7-8700B"}, Numbers: map[string]uint64{"hw.physicalcpu": 6, "hw.logicalcpu": 12},
		Mounted: []macinfo.Mount{{Device: "disk1", Point: "/Volumes/Old", Type: "hfs", Size: 9, Free: 3}}}}
	sata := m.put(root, "SATA@17", "IOPCIDevice", props{"class-code": le32(0x010601), "vendor-id": le32(0x8086), "device-id": le32(0xa352), "pcidebug": "0:23:0"})
	block := func(at, name string, about props, how string) string {
		return m.put(at, name, "IOAHCIBlockStorageDevice", props{"Device Characteristics": about, "Protocol Characteristics": props{"Physical Interconnect": how}}, "IOBlockStorageDevice")
	}
	hdd := block(sata, "PRT0", props{"Product Name": "ST2000", "Medium Type": "Rotational"}, "SATA")
	m.put(hdd, "ST2000 Media", "IOMedia", media("disk1", 10, true))
	dvd := m.put(sata, "PRT1", "IODVDBlockStorageDevice", props{"Device Characteristics": props{"Vendor Name": "HL-DT-ST", "Product Name": "DVDRW"}, "Protocol Characteristics": props{"Physical Interconnect": "SATA"}},
		"IOCDBlockStorageDevice", "IOBlockStorageDevice")
	m.put(dvd, "Film", "IODVDMedia", media("disk5", 4, true), "IOMedia")
	ssd := m.put(root, "SSD@1", "IOPCIDevice", props{"class-code": le32(0x010802), "vendor-id": le32(0x144d), "model": []byte("Samsung NVMe\x00")})
	nvme := m.put(ssd, "IONVMeController", "IONVMeController", props{bundleKey: "com.apple.iokit.IONVMeFamily"})
	m.put(block(nvme, "NS1", props{"Product Name": "970 EVO", "Medium Type": "Solid State"}, "PCI-Express"), "970 Media", "IOMedia", media("disk0", 10, true))
	gpu := m.put(root, "GFX0@2", "IOPCIDevice", props{"class-code": le32(0x030000), "vendor-id": le32(0x1002), "model": []byte("AMD Radeon Pro 5500M\x00")})
	m.put(gpu, "AMDAccelerator", "AMDRadeonAccelerator", props{bundleKey: "com.apple.kext.AMDRadeonX6000"}, "IOAccelerator")
	m.put(gpu, "AppleDisplay", "AppleDisplay", props{"IODisplayEDID": testEDID()}, "IODisplay")
	xhc := m.put(root, "XHC1@14", "IOPCIDevice", props{"class-code": le32(0x0c0330), "vendor-id": le32(0x8086)})
	hub := m.put(xhc, "XHC1@14000000", "AppleIntelCNLUSBXHCI", props{"locationID": int64(0x14000000)}, "AppleUSBHostController")
	m.put(hub, "HS01@14100000", "AppleUSB20XHCIPort", props{"port": le32(1)}, "AppleUSBHostPort")
	m.put(hub, "SS01@14200000", "AppleUSB30XHCIPort", props{"locationID": int64(0x14200000)}, "AppleUSBHostPort")

	list, find := scanMac(t, m)
	ahci := find(ClassStorage, "Intel SATA controller")
	old := find(ClassDisk, "ST2000")
	if old.Parent != ahci.ID || old.Disk.Kind != "hdd" || len(old.Disk.Volumes) != 1 || old.Disk.Volumes[0].Label != "Old" || old.Disk.Volumes[0].Size != 9 {
		t.Errorf("hard disk = %+v, %+v", old, old.Disk)
	}
	if d := find(ClassOptical, "HL-DT-ST DVDRW"); d.Parent != ahci.ID || d.Disk != nil {
		t.Errorf("DVD drive = %+v", d)
	}
	if got := names(list, ClassDisk, false); len(got) != 2 {
		t.Errorf("a film is not a disk drive: %v", got)
	}
	flash := find(ClassStorage, "Samsung NVMe")
	if d := find(ClassDisk, "970 EVO"); d.Parent != flash.ID || d.Bus != "NVMe" || flash.Driver == nil {
		t.Errorf("SSD = %+v on %+v", d, flash)
	}
	card := find(ClassDisplay, "AMD Radeon Pro 5500M")
	if card.Driver == nil || find(ClassMonitor, "DELL U2720Q").Parent != card.ID || len(names(list, ClassDisplay, false)) != 1 {
		t.Errorf("graphics = %+v", card)
	}
	u := find(ClassUSB, "USB root hub")
	if u.Parent != find(ClassUSB, "Intel USB controller").ID || u.Location != "Bus 20" || !reflect.DeepEqual(u.USB.Ports, []Port{{Number: 1}, {Number: 2, SuperSpeed: true}}) {
		t.Errorf("USB = %+v, %+v", u, u.USB)
	}
	if d := detailsOf(find(ClassProcessor, "Intel(R) Core(TM) i7-8700B")); d["cores"] != "6" || d["threads"] != "12" {
		t.Errorf("processor = %v", d)
	}
}

func TestMacRevision(t *testing.T) {
	m := macBook()
	s := &regScanner{m}
	before := s.revision()
	if before == "" || s.revision() != before {
		t.Fatal("the revision moves on its own")
	}
	entry := func(path string) *macinfo.FakeEntry {
		for i := range m.Entries {
			if strings.HasSuffix(m.Entries[i].Path, path) {
				return &m.Entries[i]
			}
		}
		t.Fatalf("no entry %s", path)
		return nil
	}
	for name, change := range map[string]func() func(){
		"another stick in the same port": func() func() {
			e := entry("/Ultra@00140000")
			e.ID++
			return func() { e.ID-- }
		},
		"a monitor is plugged in": func() func() {
			e := entry("dispext1/IOMobileFramebufferShim")
			e.Props["DisplayAttributes"] = props{"ProductAttributes": props{"ProductName": "DELL"}}
			return func() { delete(e.Props, "DisplayAttributes") }
		},
		"a volume is ejected": func() func() {
			all := m.Mounted
			m.Mounted = all[:len(all)-1]
			return func() { m.Mounted = all }
		},
		"a sound device appears": func() func() {
			all := m.Audio
			m.Audio = append(all[:len(all):len(all)], macinfo.AudioDevice{UID: "new", Transport: "blue"})
			return func() { m.Audio = all }
		},
	} {
		undo := change()
		if s.revision() == before {
			t.Errorf("not seen: %s", name)
		}
		undo()
		if s.revision() != before {
			t.Errorf("not the same after: %s", name)
		}
	}
	//A phone nearby comes and goes without anyone plugging in anything
	m.Audio = m.Audio[:2]
	if s.revision() != before {
		t.Error("the microphone of a phone changes the revision")
	}
}

func TestUSBLocation(t *testing.T) {
	for in, want := range map[uint32]struct {
		port int
		text string
	}{0x14230000: {3, "Bus 20, port 2.3"}, 0x01a00000: {10, "Bus 1, port 10"}, 0x02000000: {0, "Bus 2"}, 0x01123456: {6, "Bus 1, port 1.2.3.4.5.6"}} {
		if port, text := usbPort(in), usbLocation(in); port != want.port || text != want.text {
			t.Errorf("%08x: port %d, %q", in, port, text)
		}
	}
}

func TestPCIAddressAndLink(t *testing.T) {
	for in, want := range map[string]string{"2:0:1": "02:00.1", "0:31:3": "00:1f.3", "0:0:0(1:128)": "00:00.0", "": "", "x": ""} {
		if got := pciAddress(in); got != want {
			t.Errorf("pciAddress(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[uint64][2]int{0x1013: {3, 1}, 0x3103: {3, 16}, 0xffff: {0, 0}, 0: {0, 0}, 0x737815: {5, 1}, 0x3f1: {0, 0}} {
		if gen, lanes := pcieLink(in); gen != want[0] || lanes != want[1] {
			t.Errorf("pcieLink(%#x) = %d, %d", in, gen, lanes)
		}
	}
}

func TestUserVolume(t *testing.T) {
	for role, want := range map[string]bool{"System": true, "Data": false, "Preboot": false, "VM": false, "Recovery": false} {
		if userVolume([]string{role}) != want {
			t.Errorf("%s: %v", role, !want)
		}
	}
	if !userVolume(nil) {
		t.Error("a volume without a role is one of the user")
	}
}
