// Package hwdev lists the hardware of the host as a tree: which disk is on
// which controller, which USB device is on which hub and port, and what each
// device says about itself. It is the back end of the Device Manager.
//
// Windows is asked through SetupAPI and the USB hub driver, Linux is read from
// /sys (scan_sysfs.go) and macOS from its IOKit registry (scan_ioreg.go); these
// two build and are tested everywhere. Nothing here starts a program, needs CGO
// or changes a device.
package hwdev

import (
	"errors"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/info/smbios"
)

// ErrUnsupported is returned on systems other than Windows, Linux and macOS
var ErrUnsupported = errors.New("hwdev: listing devices is not supported on this system")

// RootID is the ID of the computer itself, the top of the tree
const RootID = "computer"

// The classes devices are grouped by
const (
	ClassComputer  = "computer"
	ClassProcessor = "processor"
	ClassMemory    = "memory"
	ClassStorage   = "storage" //controllers
	ClassDisk      = "disk"
	ClassRAID      = "raid" //software RAID arrays
	ClassOptical   = "optical"
	ClassVolume    = "volume"
	ClassDisplay   = "display"
	ClassMonitor   = "monitor"
	ClassNetwork   = "network"
	ClassAudio     = "audio"
	ClassUSB       = "usb" //controllers, hubs and devices that fit nowhere else
	ClassKeyboard  = "keyboard"
	ClassMouse     = "mouse"
	ClassHID       = "hid"
	ClassCamera    = "camera"
	ClassBluetooth = "bluetooth"
	ClassPrinter   = "printer"
	ClassPort      = "port" //serial and parallel
	ClassPortable  = "portable"
	ClassBattery   = "battery"
	ClassSensor    = "sensor"
	ClassSecurity  = "security"
	ClassFirmware  = "firmware"
	ClassSystem    = "system"
	ClassSoftware  = "software"
	ClassOther     = "other"
)

// What state a device is in
const (
	StatusOK       = "ok"
	StatusProblem  = "problem"
	StatusDisabled = "disabled"
	StatusNoDriver = "nodriver"
)

// Device is one node of the tree
type Device struct {
	ID           string   `json:"id"`
	Parent       string   `json:"parent"` //"" only for the computer
	Name         string   `json:"name"`
	Class        string   `json:"class"`
	ClassName    string   `json:"className,omitempty"` //what the system calls a class not listed here
	Bus          string   `json:"bus,omitempty"`       //PCI, USB, SATA, ACPI, ...
	Location     string   `json:"location,omitempty"`
	Manufacturer string   `json:"manufacturer,omitempty"`
	Status       string   `json:"status"`
	Problem      uint32   `json:"problem,omitempty"` //the code Windows shows
	Hidden       bool     `json:"hidden,omitempty"`  //of no interest to most people
	Driver       *Driver  `json:"driver,omitempty"`
	HardwareIDs  []string `json:"hardwareIDs,omitempty"`
	Disk         *Disk    `json:"disk,omitempty"`
	USB          *USB     `json:"usb,omitempty"`
	PCI          *PCI     `json:"pci,omitempty"`
	Details      []Detail `json:"details,omitempty"`
}

// Detail is one more fact about a device. The Device Manager translates the
// keys; see its locale file for the list.
type Detail struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// Driver is the software that runs a device
type Driver struct {
	Name     string `json:"name"` //service or kernel module
	Version  string `json:"version,omitempty"`
	Date     string `json:"date,omitempty"` //2006-01-02
	Provider string `json:"provider,omitempty"`
	File     string `json:"file,omitempty"` //.inf file
}

// Disk is what a disk drive or RAID array adds
type Disk struct {
	Name      string   `json:"name"` //0, 1, ... on Windows, sda on Linux, disk0 on macOS
	Bus       string   `json:"bus"`  //how it is connected
	Kind      string   `json:"kind"` //hdd, ssd, card; "" when unknown
	Size      uint64   `json:"size"`
	Serial    string   `json:"serial,omitempty"`
	Firmware  string   `json:"firmware,omitempty"`
	Port      string   `json:"port,omitempty"` //on the controller
	LinkSpeed string   `json:"linkSpeed,omitempty"`
	Removable bool     `json:"removable,omitempty"`
	Level     string   `json:"level,omitempty"`   //of a RAID array, e.g. raid1
	Members   []string `json:"members,omitempty"` //disks a RAID array is made of
	Volumes   []Volume `json:"volumes"`
}

// Volume is a file system or partition on a disk
type Volume struct {
	Name       string `json:"name"`            //C: or sda1
	Label      string `json:"label,omitempty"` //
	Mount      string `json:"mount,omitempty"` //where Linux and macOS mount it
	FileSystem string `json:"fileSystem,omitempty"`
	Size       uint64 `json:"size"`
	Free       uint64 `json:"free"`
	Known      bool   `json:"known"` //Free is known
}

// USB is what a device on the USB adds
type USB struct {
	VendorID  string  `json:"vendorID,omitempty"` //four hexadecimal digits
	ProductID string  `json:"productID,omitempty"`
	Product   string  `json:"product,omitempty"` //the name the device reports
	Serial    string  `json:"serial,omitempty"`
	Version   string  `json:"version,omitempty"`  //USB version it was made for, e.g. 3.2
	Mbps      float64 `json:"mbps,omitempty"`     //speed it runs at
	MaxPower  int     `json:"maxPower,omitempty"` //mA it may draw
	Port      int     `json:"port,omitempty"`     //on the hub above
	Hub       bool    `json:"hub,omitempty"`
	RootHub   bool    `json:"rootHub,omitempty"`
	Ports     []Port  `json:"ports,omitempty"` //of a hub
}

// Port is a port of a USB hub
type Port struct {
	Number     int    `json:"number"`
	Device     string `json:"device,omitempty"`     //ID, "" when nothing is plugged in
	SuperSpeed bool   `json:"superSpeed,omitempty"` //USB 3 or later
}

// PCI is what a device on the PCI bus adds
type PCI struct {
	Address   string `json:"address,omitempty"` //bus:device.function
	VendorID  string `json:"vendorID,omitempty"`
	DeviceID  string `json:"deviceID,omitempty"`
	Subsystem string `json:"subsystem,omitempty"`
	Revision  string `json:"revision,omitempty"`
	Gen       int    `json:"gen,omitempty"` //PCI Express generation the link runs at
	Lanes     int    `json:"lanes,omitempty"`
	MaxGen    int    `json:"maxGen,omitempty"`
	MaxLanes  int    `json:"maxLanes,omitempty"`
}

func (d *Device) detail(key, value string) {
	if value = strings.TrimSpace(value); value != "" {
		d.Details = append(d.Details, Detail{key, value})
	}
}

// scanner is one host system
type scanner interface {
	//scan lists the devices without the computer itself
	scan() ([]*Device, error)
	//revision changes when a device is added, removed or mounted. It is asked
	//every few seconds and must be cheap.
	revision() string
}

// Manager remembers the last list until the hardware changes
type Manager struct {
	mu       sync.Mutex
	host     scanner
	firmware func() (*smbios.Info, error)
	hostname func() (string, error)
	devices  []*Device
	rev      string
	at       time.Time
}

// maxAge is how old a list may be when nothing seems to have changed; free
// space and link speeds move without a new revision
const maxAge = 5 * time.Second

// New returns a manager for this host
func New() *Manager {
	return &Manager{host: hostScanner(), firmware: smbios.Read, hostname: os.Hostname}
}

// Revision changes whenever List would show other devices
func (m *Manager) Revision() string {
	return m.host.revision()
}

// List returns the computer and all its devices, and their revision. The
// caller must not change them.
func (m *Manager) List() ([]*Device, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	//Read before the scan: a device plugged in meanwhile is found next time
	rev := m.host.revision()
	if m.devices != nil && rev == m.rev && time.Since(m.at) < maxAge {
		return m.devices, rev, nil
	}
	found, err := m.host.scan()
	if err != nil {
		return nil, "", err
	}
	info, err := m.firmware()
	if err != nil {
		info = &smbios.Info{}
	}
	name, err := m.hostname()
	if err != nil {
		name = ""
	}
	m.devices, m.rev, m.at = finish(name, info, found), rev, time.Now()
	return m.devices, rev, nil
}

// finish adds the computer and its memory, and makes sure the result is a
// tree: every parent exists and nothing is above itself
func finish(hostname string, info *smbios.Info, found []*Device) []*Device {
	root := &Device{ID: RootID, Name: hostname, Class: ClassComputer, Status: StatusOK, Manufacturer: info.System.Manufacturer}
	root.detail("model", info.System.Name)
	root.detail("board", strings.TrimSpace(info.Board.Manufacturer+" "+info.Board.Name))
	if strings.HasPrefix(info.BIOS.Vendor, "Apple") { //which never called it a BIOS
		root.detail("firmware", info.BIOS.Version)
	} else {
		root.detail("bios", strings.TrimSpace(info.BIOS.Vendor+" "+info.BIOS.Version))
	}
	root.detail("biosDate", info.BIOS.Date)

	out := []*Device{root}
	out = append(out, memoryModules(info)...)
	out = append(out, found...)
	byID := make(map[string]*Device, len(out))
	for _, d := range out {
		byID[d.ID] = d
		if d.Status == "" {
			d.Status = StatusOK
		}
	}
	for _, d := range out[1:] {
		if byID[d.Parent] == nil {
			d.Parent = RootID
		}
	}
	for _, d := range out[1:] {
		seen := map[*Device]bool{}
		for at := d; at != nil && at != root; at = byID[at.Parent] {
			if seen[at] {
				at.Parent = RootID
				break
			}
			seen[at] = true
		}
	}
	return out
}

func memoryModules(info *smbios.Info) []*Device {
	var out []*Device
	for i, m := range info.Memory {
		if m.Size == 0 {
			continue
		}
		d := &Device{ID: "memory" + itoa(i), Parent: RootID, Class: ClassMemory, Manufacturer: m.Manufacturer, Location: strings.TrimSpace(m.Slot + " " + m.Bank)}
		d.Name = strings.TrimSpace(m.Manufacturer + " " + m.PartNumber)
		if m.PartNumber == "" && m.Manufacturer != "" {
			d.Name = strings.TrimSpace(m.Manufacturer + " " + m.Type) //soldered in, as in a Mac
		}
		if d.Name == "" {
			d.Name = m.Slot
		}
		if d.Name == "" {
			d.Name = strings.TrimSpace(m.Type + " memory")
		}
		d.detail("capacity", strconv.FormatUint(m.Size, 10))
		d.detail("memoryType", strings.TrimSpace(m.Type+" "+m.FormFactor))
		if m.Speed > 0 {
			d.detail("ratedSpeed", itoa(int(m.Speed))+" MT/s")
		}
		if m.Configured > 0 {
			d.detail("currentSpeed", itoa(int(m.Configured))+" MT/s")
		}
		d.detail("partNumber", m.PartNumber)
		d.detail("serial", m.Serial)
		out = append(out, d)
	}
	return out
}

// emptyPorts completes the port list of the hubs: every device below a hub
// tells its port, the ports without one are free
func emptyPorts(devices []*Device) {
	hubs := map[string]map[int]string{}
	for _, d := range devices {
		if d.USB != nil && d.USB.Port > 0 {
			if hubs[d.Parent] == nil {
				hubs[d.Parent] = map[int]string{}
			}
			hubs[d.Parent][d.USB.Port] = d.ID
		}
	}
	for _, d := range devices {
		if d.USB == nil {
			continue
		}
		for i := range d.USB.Ports {
			d.USB.Ports[i].Device = hubs[d.ID][d.USB.Ports[i].Number]
		}
		sort.Slice(d.USB.Ports, func(i, j int) bool { return d.USB.Ports[i].Number < d.USB.Ports[j].Number })
	}
}
