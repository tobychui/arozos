//go:build windows

package perfmon

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/shirou/gopsutil/v4/cpu"
	"golang.org/x/sys/windows"
	"imuslab.com/arozos/mod/info/wininfo"
)

var (
	kernel32                             = windows.NewLazySystemDLL("kernel32.dll")
	procGetPerformanceInfo               = kernel32.NewProc("K32GetPerformanceInfo")
	procGetLogicalProcessorInformationEx = kernel32.NewProc("GetLogicalProcessorInformationEx")

	pdh                             = windows.NewLazySystemDLL("pdh.dll")
	procPdhOpenQuery                = pdh.NewProc("PdhOpenQueryW")
	procPdhAddEnglishCounter        = pdh.NewProc("PdhAddEnglishCounterW")
	procPdhCollectQueryData         = pdh.NewProc("PdhCollectQueryData")
	procPdhGetFormattedCounterValue = pdh.NewProc("PdhGetFormattedCounterValue")
)

const (
	ioctlDiskPerformance = 0x00070020 //IOCTL_DISK_PERFORMANCE, FILE_ANY_ACCESS
	pdhDouble            = 0x00000200 | 0x00008000
	disksMaxAge          = 10 * time.Second
)

// performanceInformation is PERFORMANCE_INFORMATION; sizes are in pages
type performanceInformation struct {
	Size              uint32
	CommitTotal       uintptr
	CommitLimit       uintptr
	CommitPeak        uintptr
	PhysicalTotal     uintptr
	PhysicalAvailable uintptr
	SystemCache       uintptr
	KernelTotal       uintptr
	KernelPaged       uintptr
	KernelNonpaged    uintptr
	PageSize          uintptr
	HandleCount       uint32
	ProcessCount      uint32
	ThreadCount       uint32
}

type winSource struct {
	mu       sync.Mutex
	baseMHz  float64
	counters *pdhQuery
	disks    []uint32 //numbers of the physical disks
	disksAt  time.Time
}

func hostSource() source {
	s := &winSource{counters: newPdhQuery()}
	if p, err := wininfo.ProcessorInfo(); err == nil {
		s.baseMHz = float64(p.MHz)
	}
	return s
}

func (s *winSource) read() (*reading, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	times, err := cpu.Times(true)
	if err != nil {
		return nil, err
	}
	r := &reading{at: time.Now(), disks: map[string]diskCounters{}, nets: map[string]netCounters{}}
	for _, t := range times {
		busy := t.User + t.System + t.Irq
		r.cpus = append(r.cpus, cpuTimes{busy: busy, total: busy + t.Idle})
	}
	var p performanceInformation
	p.Size = uint32(unsafe.Sizeof(p))
	if ok, _, err := procGetPerformanceInfo.Call(uintptr(unsafe.Pointer(&p)), uintptr(p.Size)); ok == 0 {
		return nil, err
	}
	bytes := func(pages uintptr) uint64 { return uint64(pages) * uint64(p.PageSize) }
	r.memory = Memory{
		Total: bytes(p.PhysicalTotal), Available: bytes(p.PhysicalAvailable), Used: bytes(p.PhysicalTotal) - bytes(p.PhysicalAvailable),
		Cached: bytes(p.SystemCache), Committed: bytes(p.CommitTotal), CommitLimit: bytes(p.CommitLimit),
		Paged: bytes(p.KernelPaged), NonPaged: bytes(p.KernelNonpaged),
	}
	r.processes, r.threads, r.handles = uint64(p.ProcessCount), uint64(p.ThreadCount), uint64(p.HandleCount)
	r.uptime = uint64(windows.DurationSinceBoot().Seconds())
	if s.counters.collect() {
		r.mhz = s.counters.value(counterSpeed) / 100 * s.baseMHz
		r.memory.Modified = uint64(s.counters.value(counterModified))
		r.memory.Free = uint64(s.counters.value(counterFree))
		r.memory.Standby = uint64(s.counters.value(counterStandbyNormal) + s.counters.value(counterStandbyReserve) + s.counters.value(counterStandbyCore))
		if sum := r.memory.Modified + r.memory.Standby; sum > 0 {
			r.memory.Cached = sum
		}
	}
	if r.at.Sub(s.disksAt) > disksMaxAge {
		s.listDisks()
	}
	for _, n := range s.disks {
		if c, err := diskPerformance(n); err == nil {
			r.disks[diskID(n)] = c
		}
	}
	if adapters, err := adapters(); err == nil {
		for _, a := range adapters {
			r.nets[a.id()] = netCounters{rx: a.InOctets, tx: a.OutOctets}
		}
	}
	return r, nil
}

func diskID(n uint32) string { return "disk" + strconv.Itoa(int(n)) }

func (s *winSource) listDisks() []wininfo.Disk {
	disks, err := wininfo.Disks()
	if err != nil {
		return nil
	}
	s.disks, s.disksAt = nil, time.Now()
	for _, d := range disks {
		s.disks = append(s.disks, d.Number)
	}
	return disks
}

// diskPerformance reads the counters of a disk. The handle is closed at once,
// an open one would keep a USB disk from being removed safely.
func diskPerformance(number uint32) (diskCounters, error) {
	path, err := windows.UTF16PtrFromString(`\\.\PhysicalDrive` + strconv.Itoa(int(number)))
	if err != nil {
		return diskCounters{}, err
	}
	h, err := windows.CreateFile(path, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return diskCounters{}, err
	}
	defer windows.CloseHandle(h)
	buf := make([]byte, 128)
	var n uint32
	if err := windows.DeviceIoControl(h, ioctlDiskPerformance, nil, 0, &buf[0], uint32(len(buf)), &n, nil); err != nil {
		return diskCounters{}, err
	}
	return parseDiskPerformance(buf[:n])
}

// parseDiskPerformance reads DISK_PERFORMANCE; times are in 100 ns units
func parseDiskPerformance(b []byte) (diskCounters, error) {
	if len(b) < 64 {
		return diskCounters{}, errors.New("short answer")
	}
	at := func(i int) uint64 { return binary.LittleEndian.Uint64(b[i*8:]) }
	ticks := func(v uint64) time.Duration { return time.Duration(v) * 100 }
	return diskCounters{
		read: at(0), write: at(1), waited: ticks(at(2)) + ticks(at(3)), busy: ticks(at(7)) - ticks(at(4)),
		requests: uint64(binary.LittleEndian.Uint32(b[40:])) + uint64(binary.LittleEndian.Uint32(b[44:])),
	}, nil
}

// adapter is a connected network adapter
type adapter struct {
	windows.MibIfRow2
	name    string
	gateway bool
}

func (a adapter) id() string { return fmt.Sprintf("net%x", a.InterfaceLuid) }

// adapters lists the connected adapters with their counters
func adapters() ([]adapter, error) {
	flags := uint32(windows.GAA_FLAG_SKIP_UNICAST | windows.GAA_FLAG_SKIP_ANYCAST | windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER | windows.GAA_FLAG_INCLUDE_GATEWAYS)
	size := uint32(16 << 10)
	var buf []uint64
	for try := 0; ; try++ {
		buf = make([]uint64, size/8+1)
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])), &size)
		if err == nil {
			break
		}
		if !errors.Is(err, windows.ERROR_BUFFER_OVERFLOW) || try >= 3 {
			return nil, err
		}
	}
	var out []adapter
	for a := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0])); a != nil; a = a.Next {
		if a.OperStatus != windows.IfOperStatusUp || a.IfType == windows.IF_TYPE_SOFTWARE_LOOPBACK || a.IfType == windows.IF_TYPE_TUNNEL {
			continue
		}
		row := adapter{name: windows.UTF16PtrToString(a.FriendlyName), gateway: a.FirstGatewayAddress != nil}
		row.InterfaceLuid = a.Luid
		if windows.GetIfEntry2Ex(windows.MibIfEntryNormal, &row.MibIfRow2) == nil {
			out = append(out, row)
		}
	}
	return out, nil
}

func (s *winSource) facts() Facts {
	f := Facts{Disks: []DiskFact{}, Nets: []NetFact{}, Memory: ramFacts()}
	f.CPU = topology()
	if p, err := wininfo.ProcessorInfo(); err == nil {
		f.CPU.Name, f.CPU.BaseMHz = p.Name, float64(p.MHz)
	}
	if n, err := cpu.Counts(true); err == nil {
		f.CPU.Logical = n
	}
	//Off here may only mean that Hyper-V took it, so it says nothing
	f.CPU.Virtualization = windows.IsProcessorFeaturePresent(windows.PF_VIRT_FIRMWARE_ENABLED)

	s.mu.Lock()
	disks := s.listDisks()
	s.mu.Unlock()
	volumes := volumesOf()
	system := strings.ToUpper(os.Getenv("SystemDrive"))
	for _, d := range disks {
		fact := DiskFact{ID: diskID(d.Number), Name: strconv.Itoa(int(d.Number)), Model: d.Model, Bus: d.Bus, Size: d.Size, Volumes: volumes[d.Number]}
		if fact.Volumes == nil {
			fact.Volumes = []string{}
		}
		switch {
		case d.Removable:
			fact.Kind = "removable"
		case d.Rotating != nil && *d.Rotating:
			fact.Kind = "hdd"
		case d.Rotating != nil:
			fact.Kind = "ssd"
		}
		for _, v := range fact.Volumes {
			fact.System = fact.System || strings.ToUpper(v) == system
		}
		f.Disks = append(f.Disks, fact)
	}
	list, _ := adapters()
	for _, a := range list {
		n := NetFact{ID: a.id(), Name: a.name, Description: windows.UTF16ToString(a.Description[:]), Kind: "other", Gateway: a.gateway}
		switch a.Type {
		case windows.IF_TYPE_ETHERNET_CSMACD:
			n.Kind = "ethernet"
		case windows.IF_TYPE_IEEE80211:
			n.Kind = "wifi"
		}
		if a.TransmitLinkSpeed != math.MaxUint64 {
			n.Speed = a.TransmitLinkSpeed
		}
		n.MAC, n.Addresses = addressesOf(a.name)
		f.Nets = append(f.Nets, n)
	}
	sortFacts(&f)
	return f
}

// volumesOf maps disk numbers to the drive letters on them
func volumesOf() map[uint32][]string {
	out := map[uint32][]string{}
	mask, err := windows.GetLogicalDrives()
	if err != nil {
		return out
	}
	for i := 0; i < 26; i++ {
		if mask&(1<<i) == 0 {
			continue
		}
		letter := string(rune('A'+i)) + ":"
		root, _ := windows.UTF16PtrFromString(letter + `\`)
		if t := windows.GetDriveType(root); t != windows.DRIVE_FIXED && t != windows.DRIVE_REMOVABLE {
			continue
		}
		numbers, err := wininfo.VolumeDisks(letter + `\`)
		if err != nil {
			continue
		}
		for _, n := range numbers {
			out[n] = append(out[n], letter)
		}
	}
	return out
}

func topology() CPUFacts {
	const relationAll = 0xffff
	var size uint32
	if procGetLogicalProcessorInformationEx.Find() != nil {
		return CPUFacts{}
	}
	procGetLogicalProcessorInformationEx.Call(relationAll, 0, uintptr(unsafe.Pointer(&size)))
	if size == 0 || size > 4<<20 {
		return CPUFacts{}
	}
	buf := make([]uint64, size/8+1)
	if ok, _, _ := procGetLogicalProcessorInformationEx.Call(relationAll, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); ok == 0 {
		return CPUFacts{}
	}
	return parseTopology(unsafe.Slice((*byte)(unsafe.Pointer(&buf[0])), size))
}

// The performance counters read through PDH, by their English names
const (
	counterSpeed = iota
	counterModified
	counterFree
	counterStandbyNormal
	counterStandbyReserve
	counterStandbyCore
	counterCount
)

var counterPaths = [counterCount]string{
	`\Processor Information(_Total)\% Processor Performance`,
	`\Memory\Modified Page List Bytes`,
	`\Memory\Free & Zero Page List Bytes`,
	`\Memory\Standby Cache Normal Priority Bytes`,
	`\Memory\Standby Cache Reserve Bytes`,
	`\Memory\Standby Cache Core Bytes`,
}

// pdhQuery reads performance counters; a host with broken counters gives 0
type pdhQuery struct {
	query    uintptr
	counters [counterCount]uintptr
}

func newPdhQuery() *pdhQuery {
	q := &pdhQuery{}
	for _, p := range []*windows.LazyProc{procPdhOpenQuery, procPdhAddEnglishCounter, procPdhCollectQueryData, procPdhGetFormattedCounterValue} {
		if p.Find() != nil {
			return q
		}
	}
	if r, _, _ := procPdhOpenQuery.Call(0, 0, uintptr(unsafe.Pointer(&q.query))); r != 0 {
		q.query = 0
		return q
	}
	for i, path := range counterPaths {
		name, err := windows.UTF16PtrFromString(path)
		if err != nil {
			continue
		}
		if r, _, _ := procPdhAddEnglishCounter.Call(q.query, uintptr(unsafe.Pointer(name)), 0, uintptr(unsafe.Pointer(&q.counters[i]))); r != 0 {
			q.counters[i] = 0
		}
	}
	return q
}

func (q *pdhQuery) collect() bool {
	if q.query == 0 {
		return false
	}
	r, _, _ := procPdhCollectQueryData.Call(q.query)
	return r == 0
}

func (q *pdhQuery) value(counter int) float64 {
	if q.counters[counter] == 0 {
		return 0
	}
	//PDH_FMT_COUNTERVALUE: a status, then the value aligned to 8 bytes
	var v [2]uint64
	if r, _, _ := procPdhGetFormattedCounterValue.Call(q.counters[counter], pdhDouble, 0, uintptr(unsafe.Pointer(&v[0]))); r != 0 {
		return 0
	}
	f := math.Float64frombits(v[1])
	if math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0
	}
	return f
}
