package hwdev

import (
	"encoding/binary"
	"fmt"
	"regexp"
	"strings"
)

// What the USB hub driver of Windows answers (usbioctl.h). Its structures are
// packed, so they are read by offset.

// hubPort is one port of a hub
type hubPort struct {
	number     int
	connected  bool
	superSpeed bool //the port itself
	mbps       float64
	version    string
}

// parseNodeInformation returns the number of ports in USB_NODE_INFORMATION: a
// type, then the hub descriptor whose third byte counts them
func parseNodeInformation(b []byte) int {
	if len(b) < 7 || binary.LittleEndian.Uint32(b) != 0 {
		return 0
	}
	return int(b[6])
}

// parseConnection reads the USB_NODE_CONNECTION_INFORMATION_EX of a port: port
// (0 when nothing is on it), device descriptor (18 bytes), configuration,
// speed, hub flag, address, pipes, state
func parseConnection(port int, b []byte) (hubPort, bool) {
	if len(b) < 35 {
		return hubPort{}, false
	}
	p := hubPort{number: port, connected: binary.LittleEndian.Uint32(b[31:]) != 0}
	if p.connected {
		p.version = bcdVersion(binary.LittleEndian.Uint16(b[6:]))
		switch b[23] {
		case 0:
			p.mbps = 1.5
		case 1:
			p.mbps = 12
		case 2:
			p.mbps = 480
		case 3:
			p.mbps = 5000
		}
	}
	return p, true
}

// applyConnectionV2 adds what USB_NODE_CONNECTION_INFORMATION_EX_V2 knows
// about USB 3: port, length, protocols of the port, flags of the device
func (p *hubPort) applyConnectionV2(b []byte) {
	if len(b) < 16 {
		return
	}
	protocols, flags := binary.LittleEndian.Uint32(b[8:]), binary.LittleEndian.Uint32(b[12:])
	p.superSpeed = protocols&4 != 0
	switch {
	case !p.connected:
	case flags&4 != 0: //operating at SuperSpeedPlus or higher
		p.mbps = 10000
	case flags&1 != 0: //operating at SuperSpeed or higher
		p.mbps = 5000
	}
}

// bcdVersion turns 0x0210 into 2.1
func bcdVersion(v uint16) string {
	if v == 0 {
		return ""
	}
	s := fmt.Sprintf("%x.%x", v>>8, v>>4&15)
	if v&15 != 0 {
		s += fmt.Sprintf("%x", v&15)
	}
	return s
}

// maxPower reads the milliamperes a USB device may draw from its configuration
// descriptor, which counts in 2 mA, or in 8 mA at SuperSpeed
func maxPower(descriptor []byte, superSpeed bool) int {
	if len(descriptor) < 9 || descriptor[1] != 2 {
		return 0
	}
	if superSpeed {
		return int(descriptor[8]) * 8
	}
	return int(descriptor[8]) * 2
}

var (
	pciID = regexp.MustCompile(`(?i)^PCI\\VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})(?:&SUBSYS_([0-9A-F]{4})([0-9A-F]{4}))?(?:&REV_([0-9A-F]{2}))?`)
	usbID = regexp.MustCompile(`(?i)^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})`)
)

// parsePCIID reads the instance ID of a PCI device
func parsePCIID(id string) *PCI {
	m := pciID.FindStringSubmatch(id)
	if m == nil {
		return nil
	}
	p := &PCI{VendorID: strings.ToLower(m[1]), DeviceID: strings.ToLower(m[2]), Revision: strings.ToLower(m[5])}
	if m[4] != "" && m[4] != "0000" {
		p.Subsystem = strings.ToLower(m[4] + ":" + m[3])
	}
	return p
}

// parseUSBID reads the instance ID of a USB device: its numbers, and its
// serial number unless Windows made one up
func parseUSBID(id string) *USB {
	m := usbID.FindStringSubmatch(id)
	if m == nil {
		return nil
	}
	u := &USB{VendorID: strings.ToLower(m[1]), ProductID: strings.ToLower(m[2])}
	if last := id[strings.LastIndexByte(id, '\\')+1:]; !strings.Contains(last, "&") {
		u.Serial = last
	}
	return u
}

// windowsClasses maps the device setup classes of Windows to those used here
var windowsClasses = map[string]string{
	"AudioEndpoint": ClassSoftware, "AudioProcessingObject": ClassSoftware, "Battery": ClassBattery, "Biometric": ClassSecurity,
	"Bluetooth": ClassBluetooth, "Camera": ClassCamera, "CDROM": ClassOptical, "Computer": ClassSystem, "DiskDrive": ClassDisk,
	"Display": ClassDisplay, "FDC": ClassStorage, "Firmware": ClassFirmware, "HDC": ClassStorage, "HIDClass": ClassHID, "Image": ClassCamera,
	"Keyboard": ClassKeyboard, "MEDIA": ClassAudio, "Modem": ClassPort, "Monitor": ClassMonitor, "Mouse": ClassMouse, "MTD": ClassStorage,
	"Net": ClassNetwork, "Ports": ClassPort, "Printer": ClassPrinter, "PrintQueue": ClassSoftware, "Processor": ClassProcessor,
	"SCSIAdapter": ClassStorage, "SecurityDevices": ClassSecurity, "Sensor": ClassSensor, "SmartCardReader": ClassSecurity,
	"SoftwareComponent": ClassSoftware, "SoftwareDevice": ClassSoftware, "System": ClassSystem, "USB": ClassUSB, "USBDevice": ClassUSB,
	"Volume": ClassVolume, "VolumeSnapshot": ClassVolume, "WPD": ClassPortable, "WSDPrintDevice": ClassPrinter,
}

// busNames gives the first part of an instance ID a name people know
var busNames = map[string]string{
	"ACPI": "ACPI", "ACPI_HAL": "ACPI", "BTH": "Bluetooth", "BTHENUM": "Bluetooth", "BTHLE": "Bluetooth", "BTHLEDEVICE": "Bluetooth", "BTHHFENUM": "Bluetooth",
	"DISPLAY": "Display", "HDAUDIO": "HD Audio", "HID": "HID", "HTREE": "System", "IDE": "IDE", "INTELAUDIO": "HD Audio", "PCI": "PCI",
	"PCIIDE": "PCI", "ROOT": "System", "SCSI": "SCSI", "STORAGE": "Storage", "SWD": "Software", "UEFI": "UEFI", "USB": "USB",
	"USBPRINT": "USB", "USBSTOR": "USB", "UMB": "Software", "VMBUS": "VMBus", "XENBUS": "Xen",
}

// busOf names the bus of an instance ID such as PCI\VEN_8086&DEV_1533\1
func busOf(id string) string {
	name, _, _ := strings.Cut(id, `\`)
	if known, ok := busNames[strings.ToUpper(name)]; ok {
		return known
	}
	if strings.HasPrefix(name, "{") {
		return "Software"
	}
	return name
}
