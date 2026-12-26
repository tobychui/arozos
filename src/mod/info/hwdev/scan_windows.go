//go:build windows

package hwdev

import (
	"encoding/binary"
	"fmt"
	"hash/fnv"
	"sort"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"imuslab.com/arozos/mod/info/wininfo"
)

/*
	Windows devices

	SetupAPI lists every device that is present with its properties; the parent
	of a device is one of them, which makes the tree. Disks and USB ports are
	asked for more through their drivers. Nothing needs administrator rights:
	the handles are opened for no access, or for the hub's own questions only.
*/

type winScanner struct{}

func hostScanner() scanner { return winScanner{} }

var (
	setupapi                     = windows.NewLazySystemDLL("setupapi.dll")
	procSetupDiGetDeviceProperty = setupapi.NewProc("SetupDiGetDevicePropertyW")
	procSetupDiGetClassDesc      = setupapi.NewProc("SetupDiGetClassDescriptionW")

	cfgmgr32               = windows.NewLazySystemDLL("cfgmgr32.dll")
	procGetDeviceIDListLen = cfgmgr32.NewProc("CM_Get_Device_ID_List_SizeW")
	procGetDeviceIDList    = cfgmgr32.NewProc("CM_Get_Device_ID_ListW")
)

// Property keys (devpkey.h, pciprop.h)
var (
	fmtDevice = windows.DEVPROPGUID{Data1: 0xa45c254e, Data2: 0xdf1c, Data3: 0x4efd, Data4: [8]byte{0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}
	fmtDriver = windows.DEVPROPGUID{Data1: 0xa8b865dd, Data2: 0x2e3d, Data3: 0x4094, Data4: [8]byte{0xad, 0x97, 0xe5, 0x93, 0xa7, 0x0c, 0x75, 0xd6}}
	fmtPCI    = windows.DEVPROPGUID{Data1: 0x3ab22e31, Data2: 0x8264, Data3: 0x4b4e, Data4: [8]byte{0x9a, 0xf5, 0xa8, 0xd2, 0xd8, 0xe3, 0x3e, 0x62}}
	fmtParent = windows.DEVPROPGUID{Data1: 0x4340a6c5, Data2: 0x93fa, Data3: 0x4706, Data4: [8]byte{0x97, 0x2c, 0x7b, 0x64, 0x80, 0x08, 0xa5, 0xa7}}
	fmtBus    = windows.DEVPROPGUID{Data1: 0x540b947e, Data2: 0x8b40, Data3: 0x45bc, Data4: [8]byte{0xa8, 0xa2, 0x6a, 0x0b, 0x89, 0x4c, 0xbd, 0xa2}}

	keyLocation       = windows.DEVPROPKEY{FmtID: fmtDevice, PID: 15}
	keyBusNumber      = windows.DEVPROPKEY{FmtID: fmtDevice, PID: 23}
	keyAddress        = windows.DEVPROPKEY{FmtID: fmtDevice, PID: 30}
	keyDriverDate     = windows.DEVPROPKEY{FmtID: fmtDriver, PID: 2}
	keyDriverVersion  = windows.DEVPROPKEY{FmtID: fmtDriver, PID: 3}
	keyDriverFile     = windows.DEVPROPKEY{FmtID: fmtDriver, PID: 5}
	keyDriverProvider = windows.DEVPROPKEY{FmtID: fmtDriver, PID: 9}
	keyLinkSpeed      = windows.DEVPROPKEY{FmtID: fmtPCI, PID: 9}
	keyLinkWidth      = windows.DEVPROPKEY{FmtID: fmtPCI, PID: 10}
	keyMaxLinkSpeed   = windows.DEVPROPKEY{FmtID: fmtPCI, PID: 11}
	keyMaxLinkWidth   = windows.DEVPROPKEY{FmtID: fmtPCI, PID: 12}
	keyParent         = windows.DEVPROPKEY{FmtID: fmtParent, PID: 8}
	keyBusReported    = windows.DEVPROPKEY{FmtID: fmtBus, PID: 4}

	guidUSBHub = windows.GUID{Data1: 0xf18a0e88, Data2: 0xc30c, Data3: 0x11d0, Data4: [8]byte{0x88, 0x15, 0x00, 0xa0, 0xc9, 0x06, 0xbe, 0xd8}}
)

const (
	dnHasProblem = 0x00000400
	dnNoShow     = 0x40000000 //DN_NO_SHOW_IN_DM

	problemDisabled = 22
	problemNoDriver = 28

	idListPresent = 0x00000100 //CM_GETIDLIST_FILTER_PRESENT

	ioctlUSBNodeInformation = 0x00220408
	ioctlUSBDescriptor      = 0x00220410
	ioctlUSBConnectionEx    = 0x00220448
	ioctlUSBConnectionExV2  = 0x0022045c
	ioctlScsiGetAddress     = 0x00041018
)

// revision is a digest of the instance IDs of what is present and of the
// drive letters
func (winScanner) revision() string {
	h := fnv.New64a()
	if drives, err := windows.GetLogicalDrives(); err == nil {
		fmt.Fprintln(h, drives)
	}
	for try := 0; try < 3; try++ {
		var n uint32
		if procGetDeviceIDListLen.Find() != nil || procGetDeviceIDList.Find() != nil {
			break
		}
		if r, _, _ := procGetDeviceIDListLen.Call(uintptr(unsafe.Pointer(&n)), 0, idListPresent); r != 0 || n == 0 || n > 8<<20 {
			break
		}
		buf := make([]uint16, n)
		if r, _, _ := procGetDeviceIDList.Call(0, uintptr(unsafe.Pointer(&buf[0])), uintptr(n), idListPresent); r == 0 {
			h.Write(unsafe.Slice((*byte)(unsafe.Pointer(&buf[0])), len(buf)*2))
			break
		}
	}
	return strconv.FormatUint(h.Sum64(), 16)
}

// rootNode is what Windows hangs everything on; here that is the computer
const rootNode = `HTREE\ROOT\0`

// deviceNode is a device while the list is made
type deviceNode struct {
	*Device
	driverKey string //of its registry settings
	guid      string //of its setup class
	address   uint32
}

func (winScanner) scan() ([]*Device, error) {
	set, err := windows.SetupDiGetClassDevsEx(nil, "", 0, windows.DIGCF_PRESENT|windows.DIGCF_ALLCLASSES, 0, "")
	if err != nil {
		return nil, err
	}
	defer set.Close()
	classes := classTable{}
	var nodes []*deviceNode
	byID := map[string]*deviceNode{}
	for i := 0; ; i++ {
		data, err := set.EnumDeviceInfo(i)
		if err != nil {
			break
		}
		if n := readNode(set, data, classes); n != nil && n.ID != rootNode && byID[strings.ToUpper(n.ID)] == nil {
			nodes = append(nodes, n)
			byID[strings.ToUpper(n.ID)] = n
		}
	}
	for _, n := range nodes {
		//Parents are written in another case now and then
		if up := byID[strings.ToUpper(n.Parent)]; up != nil {
			n.Parent = up.ID
		} else {
			n.Parent = RootID
		}
	}
	addDisks(byID)
	addNetworks(nodes)
	addHubs(byID)
	out := make([]*Device, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, n.Device)
	}
	emptyPorts(out)
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out, nil
}

// className is what Windows knows about a setup class
type className struct {
	label  string
	hidden bool
}

type classTable map[string]className

func (t classTable) of(guid string) className {
	if c, ok := t[guid]; ok || guid == "" {
		return c
	}
	var c className
	if id, err := windows.GUIDFromString(guid); err == nil && procSetupDiGetClassDesc.Find() == nil {
		buf := make([]uint16, 256)
		if r, _, _ := procSetupDiGetClassDesc.Call(uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0); r != 0 {
			c.label = windows.UTF16ToString(buf)
		}
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Class\`+guid, registry.QUERY_VALUE); err == nil {
		if v, _, err := k.GetStringValue("NoDisplayClass"); err == nil && v == "1" {
			c.hidden = true
		}
		k.Close()
	}
	t[guid] = c
	return c
}

func readNode(set windows.DevInfo, data *windows.DevInfoData, classes classTable) *deviceNode {
	id, err := set.DeviceInstanceID(data)
	if err != nil {
		return nil
	}
	text := func(p windows.SPDRP) string {
		v, err := set.DeviceRegistryProperty(data, p)
		if err != nil {
			return ""
		}
		s, _ := v.(string)
		return strings.TrimSpace(printable(s))
	}
	n := &deviceNode{Device: &Device{ID: id, Bus: busOf(id), Manufacturer: text(windows.SPDRP_MFG), Parent: stringProperty(set, data, &keyParent)},
		driverKey: text(windows.SPDRP_DRIVER), guid: text(windows.SPDRP_CLASSGUID)}
	n.address, _ = uintProperty(set, data, &keyAddress)
	n.Location = stringProperty(set, data, &keyLocation)
	if n.Location == "" {
		n.Location = text(windows.SPDRP_LOCATION_INFORMATION)
	}

	setupClass, class := text(windows.SPDRP_CLASS), classes.of(n.guid)
	n.Class = windowsClasses[setupClass]
	if n.Class == "" {
		n.Class, n.ClassName = ClassOther, class.label
		if n.ClassName == "" {
			n.ClassName = setupClass
		}
	}
	reported := stringProperty(set, data, &keyBusReported)
	for _, name := range []string{text(windows.SPDRP_FRIENDLYNAME), text(windows.SPDRP_DEVICEDESC), reported, id} {
		if name != "" {
			n.Name = name
			break
		}
	}
	if v, err := set.DeviceRegistryProperty(data, windows.SPDRP_HARDWAREID); err == nil {
		n.HardwareIDs, _ = v.([]string)
	}

	var status, problem uint32
	if windows.CM_Get_DevNode_Status(&status, &problem, data.DevInst, 0) == nil {
		n.Hidden = class.hidden || status&dnNoShow != 0
		if status&dnHasProblem != 0 {
			n.Status, n.Problem = StatusProblem, problem
			switch problem {
			case problemDisabled:
				n.Status = StatusDisabled
			case problemNoDriver:
				n.Status = StatusNoDriver
			}
		}
	}

	if service, version := text(windows.SPDRP_SERVICE), stringProperty(set, data, &keyDriverVersion); service != "" || version != "" {
		n.Driver = &Driver{Name: service, Version: version, Provider: stringProperty(set, data, &keyDriverProvider), File: stringProperty(set, data, &keyDriverFile)}
		if at, ok := timeProperty(set, data, &keyDriverDate); ok {
			n.Driver.Date = at.Format("2006-01-02")
		}
	}
	switch {
	case strings.HasPrefix(strings.ToUpper(id), `PCI\`):
		n.PCI = readPCI(set, data, id, n.address)
	case strings.HasPrefix(strings.ToUpper(id), `USB\`):
		n.USB = parseUSBID(id)
		if n.USB != nil && !strings.Contains(strings.ToUpper(id), "&MI_") { //not a function of one
			n.USB.Port, n.USB.Product = int(n.address), reported
		} else if n.USB != nil {
			n.USB = nil
		}
	}
	switch n.Class {
	case ClassMonitor:
		if e, ok := parseEDID(readEDID(id)); ok {
			generic := n.Name
			e.describe(n.Device)
			if n.Name != generic {
				n.detail("driverName", generic)
			}
		}
	case ClassDisplay:
		if size := videoMemory(n.driverKey); size > 0 {
			n.detail("videoMemory", strconv.FormatUint(size, 10))
		}
	}
	return n
}

// property reads a device property of any type, nil when it is not set
func property(set windows.DevInfo, data *windows.DevInfoData, key *windows.DEVPROPKEY) (kind uint32, value []byte) {
	if procSetupDiGetDeviceProperty.Find() != nil {
		return 0, nil
	}
	buf, need := make([]byte, 512), uint32(0)
	for try := 0; try < 2; try++ {
		r, _, err := procSetupDiGetDeviceProperty.Call(uintptr(set), uintptr(unsafe.Pointer(data)), uintptr(unsafe.Pointer(key)),
			uintptr(unsafe.Pointer(&kind)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&need)), 0)
		if r != 0 {
			return kind, buf[:min(int(need), len(buf))]
		}
		if err != windows.ERROR_INSUFFICIENT_BUFFER || need > 1<<20 {
			return 0, nil
		}
		buf = make([]byte, need)
	}
	return 0, nil
}

func stringProperty(set windows.DevInfo, data *windows.DevInfoData, key *windows.DEVPROPKEY) string {
	kind, b := property(set, data, key)
	if kind != uint32(windows.DEVPROP_TYPE_STRING) || len(b) < 2 {
		return ""
	}
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = binary.LittleEndian.Uint16(b[i*2:])
	}
	return strings.TrimSpace(printable(windows.UTF16ToString(u)))
}

func uintProperty(set windows.DevInfo, data *windows.DevInfoData, key *windows.DEVPROPKEY) (uint32, bool) {
	kind, b := property(set, data, key)
	if kind != uint32(windows.DEVPROP_TYPE_UINT32) || len(b) < 4 {
		return 0, false
	}
	return binary.LittleEndian.Uint32(b), true
}

func timeProperty(set windows.DevInfo, data *windows.DevInfoData, key *windows.DEVPROPKEY) (time.Time, bool) {
	kind, b := property(set, data, key)
	if kind != uint32(windows.DEVPROP_TYPE_FILETIME) || len(b) < 8 {
		return time.Time{}, false
	}
	f := windows.Filetime{LowDateTime: binary.LittleEndian.Uint32(b), HighDateTime: binary.LittleEndian.Uint32(b[4:])}
	return time.Unix(0, f.Nanoseconds()).UTC(), true
}

func readPCI(set windows.DevInfo, data *windows.DevInfoData, id string, address uint32) *PCI {
	p := parsePCIID(id)
	if p == nil {
		return nil
	}
	if bus, ok := uintProperty(set, data, &keyBusNumber); ok {
		p.Address = fmt.Sprintf("%02x:%02x.%x", bus, address>>16, address&0xffff)
	}
	number := func(key *windows.DEVPROPKEY, most uint32) int {
		if v, ok := uintProperty(set, data, key); ok && v <= most {
			return int(v)
		}
		return 0
	}
	p.Gen, p.Lanes = number(&keyLinkSpeed, 8), number(&keyLinkWidth, 32)
	p.MaxGen, p.MaxLanes = number(&keyMaxLinkSpeed, 8), number(&keyMaxLinkWidth, 32)
	return p
}

func readEDID(id string) []byte {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Enum\`+id+`\Device Parameters`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()
	b, _, _ := k.GetBinaryValue("EDID")
	return b
}

// videoMemory reads the memory of a graphics card its driver has noted down
func videoMemory(driverKey string) uint64 {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Class\`+driverKey, registry.QUERY_VALUE)
	if err != nil || driverKey == "" {
		return 0
	}
	defer k.Close()
	if v, _, err := k.GetIntegerValue("HardwareInformation.qwMemorySize"); err == nil {
		return v
	}
	if b, _, err := k.GetBinaryValue("HardwareInformation.MemorySize"); err == nil && len(b) >= 4 {
		return uint64(binary.LittleEndian.Uint32(b))
	}
	return 0
}

// addDisks adds sizes, serial numbers and drive letters to the disk drives
func addDisks(byID map[string]*deviceNode) {
	disks, err := wininfo.Disks()
	if err != nil {
		return
	}
	volumes := map[uint32][]Volume{}
	letters, _ := wininfo.LogicalDisks()
	for _, l := range letters {
		root := l.Root + `\`
		p, _ := windows.UTF16PtrFromString(root)
		if t := windows.GetDriveType(p); t != windows.DRIVE_FIXED && t != windows.DRIVE_REMOVABLE {
			continue
		}
		numbers, err := wininfo.VolumeDisks(root)
		if err != nil {
			continue
		}
		v := Volume{Name: l.Root, FileSystem: l.FileSystem, Size: l.Size, Free: l.Free, Known: l.Ready}
		label := make([]uint16, windows.MAX_PATH+1)
		if windows.GetVolumeInformation(p, &label[0], uint32(len(label)), nil, nil, nil, nil, 0) == nil {
			v.Label = windows.UTF16ToString(label)
		}
		for _, n := range numbers {
			volumes[n] = append(volumes[n], v)
		}
	}
	for _, d := range disks {
		n := byID[strings.ToUpper(d.InstanceID)]
		if n == nil {
			continue
		}
		disk := &Disk{Name: strconv.Itoa(int(d.Number)), Bus: d.Bus, Size: d.Size, Serial: d.Serial, Firmware: d.Firmware, Removable: d.Removable, Volumes: volumes[d.Number]}
		if disk.Volumes == nil {
			disk.Volumes = []Volume{}
		}
		if d.Rotating != nil {
			disk.Kind = "ssd"
			if *d.Rotating {
				disk.Kind = "hdd"
			}
		}
		if d.Bus == "SATA" || d.Bus == "SAS" {
			disk.Port = scsiPort(d.Number)
		}
		n.Disk = disk
		if d.Bus != "" {
			n.Bus = d.Bus
		}
	}
}

// scsiPort is the port of its controller a SATA disk is plugged into; the AHCI
// driver shows each port as a bus of its own
func scsiPort(number uint32) string {
	path, err := windows.UTF16PtrFromString(`\\.\PhysicalDrive` + strconv.Itoa(int(number)))
	if err != nil {
		return ""
	}
	h, err := windows.CreateFile(path, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	//SCSI_ADDRESS: length, then the controller, bus, target and unit
	var address [8]byte
	var n uint32
	if windows.DeviceIoControl(h, ioctlScsiGetAddress, nil, 0, &address[0], uint32(len(address)), &n, nil) != nil || n < 8 {
		return ""
	}
	return strconv.Itoa(int(address[5]))
}

// addNetworks adds the connection of the network adapters
func addNetworks(nodes []*deviceNode) {
	adapters, err := wininfo.NetAdapters()
	if err != nil {
		return
	}
	byName := map[string]wininfo.NetAdapter{}
	for _, a := range adapters {
		byName[a.Description] = a
	}
	for _, n := range nodes {
		a, ok := byName[n.Name]
		if n.Class != ClassNetwork || !ok {
			continue
		}
		n.detail("interface", a.Name)
		n.detail("linkState", strings.ToLower(wininfo.OperStateName(a.OperStatus)))
		if a.OperStatus == windows.IfOperStatusUp {
			n.detail("linkSpeed", wininfo.FormatLinkSpeed(a.Speed))
		}
	}
}

// addHubs asks the USB hubs what is on their ports
func addHubs(byID map[string]*deviceNode) {
	children := map[string]map[int]*deviceNode{}
	for _, n := range byID {
		if n.USB != nil && n.USB.Port > 0 {
			if children[n.Parent] == nil {
				children[n.Parent] = map[int]*deviceNode{}
			}
			children[n.Parent][n.USB.Port] = n
		}
	}
	for _, n := range byID {
		if n.Class != ClassUSB || !strings.HasPrefix(strings.ToUpper(n.ID), `USB\`) {
			continue
		}
		paths, err := windows.CM_Get_Device_Interface_List(n.ID, &guidUSBHub, windows.CM_GET_DEVICE_INTERFACE_LIST_PRESENT)
		if err != nil || len(paths) == 0 || paths[0] == "" {
			continue
		}
		if n.USB == nil {
			n.USB = &USB{}
		}
		n.USB.Hub, n.USB.RootHub = true, strings.HasPrefix(strings.ToUpper(n.ID), `USB\ROOT_HUB`)
		if n.USB.RootHub {
			n.USB.Port = 0
		}
		for _, p := range hubPorts(paths[0], children[n.ID]) {
			n.USB.Ports = append(n.USB.Ports, Port{Number: p.number, SuperSpeed: p.superSpeed})
			if child := children[n.ID][p.number]; child != nil && p.connected {
				child.USB.Mbps, child.USB.Version = p.mbps, p.version
			}
		}
	}
}

// hubPorts asks a hub for its ports, and the devices on them for the power
// they may draw
func hubPorts(devicePath string, devices map[int]*deviceNode) []hubPort {
	path, err := windows.UTF16PtrFromString(devicePath)
	if err != nil {
		return nil
	}
	h, err := windows.CreateFile(path, windows.GENERIC_WRITE, windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(h)
	ask := func(code uint32, buf []byte) []byte {
		var n uint32
		if windows.DeviceIoControl(h, code, &buf[0], uint32(len(buf)), &buf[0], uint32(len(buf)), &n, nil) != nil {
			return nil
		}
		return buf[:n]
	}
	var out []hubPort
	count := parseNodeInformation(ask(ioctlUSBNodeInformation, make([]byte, 76)))
	for i := 1; i <= count; i++ {
		buf := make([]byte, 35+11*30) //with room for the pipes
		binary.LittleEndian.PutUint32(buf, uint32(i))
		p, ok := parseConnection(i, ask(ioctlUSBConnectionEx, buf))
		if !ok {
			continue
		}
		v2 := make([]byte, 16)
		binary.LittleEndian.PutUint32(v2, uint32(i))
		binary.LittleEndian.PutUint32(v2[4:], 16)
		binary.LittleEndian.PutUint32(v2[8:], 4) //the caller knows USB 3
		p.applyConnectionV2(ask(ioctlUSBConnectionExV2, v2))
		if child := devices[i]; p.connected && child != nil {
			//USB_DESCRIPTOR_REQUEST: port, setup packet, then the answer
			request := make([]byte, 12+9)
			binary.LittleEndian.PutUint32(request, uint32(i))
			binary.LittleEndian.PutUint16(request[6:], 2<<8) //configuration descriptor 0
			binary.LittleEndian.PutUint16(request[10:], 9)
			if b := ask(ioctlUSBDescriptor, request); len(b) > 12 {
				child.USB.MaxPower = maxPower(b[12:], p.mbps >= 5000)
			}
		}
		out = append(out, p)
	}
	return out
}
