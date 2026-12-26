package perfmon

import (
	"reflect"
	"testing"
	"time"

	"imuslab.com/arozos/mod/info/sysfs"
)

func TestParseCPUTimes(t *testing.T) {
	stat := "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 10 1 20 60 5 2 1 1 50 50\ncpu1 0 0 0 100 0 0 0 0 0 0\nintr 5\nctxt 6\n"
	want := []cpuTimes{{busy: 35, total: 100}, {busy: 0, total: 100}}
	if got := parseCPUTimes(stat); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
	if got := parseCPUTimes("cpu 1 2"); got != nil {
		t.Errorf("no processors, got %+v", got)
	}
}

func TestParseMemory(t *testing.T) {
	const k = 1024
	got := parseMemory(`MemTotal:       1000 kB
MemFree:         100 kB
MemAvailable:    600 kB
Buffers:          50 kB
Cached:          400 kB
SReclaimable:     50 kB
Shmem:            20 kB
Dirty:            10 kB
Writeback:         5 kB
SwapTotal:       200 kB
SwapFree:        150 kB
CommitLimit:     700 kB
Committed_AS:    300 kB
`)
	want := Memory{Total: 1000 * k, Used: 400 * k, Available: 600 * k, Cached: 480 * k, Modified: 15 * k, Standby: 485 * k, Free: 100 * k,
		Committed: 300 * k, CommitLimit: 700 * k, SwapUsed: 50 * k, SwapTotal: 200 * k}
	if got != want {
		t.Errorf("got  %+v\nwant %+v", got, want)
	}
	old := parseMemory("MemTotal: 1000 kB\nMemFree: 100 kB\nCached: 300 kB\n")
	if old.Available != 400*k || old.Used != 600*k {
		t.Errorf("an old kernel gave %+v", old)
	}
	if got := parseMemory(""); got != (Memory{}) {
		t.Errorf("nothing gave %+v", got)
	}
}

func TestThreadCount(t *testing.T) {
	for in, want := range map[string]uint64{"0.1 0.2 0.3 2/1234 99": 1234, "0.1 0.2": 0, "0.1 0.2 0.3 x 9": 0} {
		if got := threadCount(in); got != want {
			t.Errorf("threadCount(%q) = %d", in, got)
		}
	}
}

func TestCacheSize(t *testing.T) {
	for in, want := range map[string]uint64{"512K": 512 << 10, "32M": 32 << 20, "64": 64, "": 0, "x": 0} {
		if got := cacheSize(in); got != want {
			t.Errorf("cacheSize(%q) = %d", in, got)
		}
	}
}

func TestHiddenAdapter(t *testing.T) {
	for name, want := range map[string]bool{"lo": true, "veth12": true, "br-9f": true, "docker0": true, "eth0": false, "br0": false, "wlan0": false, "tailscale0": false} {
		if got := hiddenAdapter(name); got != want {
			t.Errorf("hiddenAdapter(%s) = %v", name, got)
		}
	}
}

// A small Linux server
func linuxTree() sysfs.Map {
	t := sysfs.Map{
		"proc/stat":           "cpu 0 0 0 0\ncpu0 10 0 0 90 0 0 0 0\ncpu1 10 0 0 90 0 0 0 0\n",
		"proc/meminfo":        "MemTotal: 1000 kB\nMemAvailable: 600 kB\n",
		"proc/loadavg":        "0.1 0.2 0.3 2/345 99\n",
		"proc/uptime":         "1234.56 99\n",
		"proc/net/route":      "Iface\tDestination\tGateway\nwg0\t00000000\t00000000\nwlan0\t00000000\t0100A8C0\t0003\neno1\t0000A8C0\t00000000\t0001\n",
		"proc/sys/fs/file-nr": "2048 0 99999\n",
		"proc/1/stat":         "", "proc/22/stat": "", "proc/self/mountinfo": "25 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
		"proc/diskstats": "   8 0 sda 100 0 2000 500 50 0 4000 700 0 900 1200 0 0 0 0\n   8 1 sda1 1 1 1 1 1 1 1 1 1 1 1\n   7 0 loop0 1 1 1 1 1 1 1 1 1 1 1\nbroken\n",
		"proc/cpuinfo":   "processor\t: 0\nmodel name\t: Intel(R)  Xeon(R)   E3\nflags\t\t: fpu vmx\n\nprocessor\t: 1\nmodel name\t: Intel(R)  Xeon(R)   E3\nflags\t\t: fpu vmx\n",

		"sys/dev/block/8:1":                           "-> ../../devices/ata1/block/sda/sda1",
		"sys/devices/ata1/model":                      "WDC WD40EFRX\n",
		"sys/devices/ata1/block/sda/device":           "-> ../../../ata1",
		"sys/devices/ata1/block/sda/size":             "8\n",
		"sys/devices/ata1/block/sda/queue/rotational": "1\n",
		"sys/devices/ata1/block/sda/sda1/partition":   "1\n",
		"sys/block/sda":                               "-> ../devices/ata1/block/sda",
		"sys/block/loop0/size":                        "8\n",
		"sys/class/block/sda":                         "-> ../../devices/ata1/block/sda",
		"sys/class/block/sda1":                        "-> ../../devices/ata1/block/sda/sda1",

		"sys/devices/pci/net/eno1/operstate":                 "up\n",
		"sys/devices/pci/net/eno1/speed":                     "1000\n",
		"sys/devices/pci/net/eno1/device":                    "-> ../../../pci",
		"sys/devices/pci/net/eno1/statistics/rx_bytes":       "500\n",
		"sys/devices/pci/net/eno1/statistics/tx_bytes":       "700\n",
		"sys/class/net/eno1":                                 "-> ../../devices/pci/net/eno1",
		"sys/class/net/eno2/operstate":                       "down\n",
		"sys/class/net/wlan0/operstate":                      "up\n",
		"sys/class/net/wlan0/speed":                          "-1\n",
		"sys/class/net/wlan0/phy80211/index":                 "0\n",
		"sys/class/net/lo/operstate":                         "unknown\n",
		"sys/class/net/bonding_masters":                      "\n",
		"sys/devices/system/cpu/online":                      "0-1\n",
		"sys/devices/system/cpu/cpufreq/policy0/x":           "\n",
		"sys/devices/system/cpu/cpu0/cpufreq/base_frequency": "3400000\n",
	}
	for i, mhz := range []string{"2000000", "3000000"} {
		dir := "sys/devices/system/cpu/cpu" + string(rune('0'+i))
		t[dir+"/cpufreq/scaling_cur_freq"] = mhz + "\n"
		t[dir+"/topology/physical_package_id"] = "0\n"
		t[dir+"/topology/core_id"] = "0\n" //two threads of one core
		for index, c := range [][3]string{{"1", "Data", "32K"}, {"1", "Instruction", "32K"}, {"2", "Unified", "256K"}, {"3", "Unified", "8M"}} {
			at := dir + "/cache/index" + string(rune('0'+index)) + "/"
			t[at+"level"], t[at+"type"], t[at+"size"], t[at+"shared_cpu_list"] = c[0]+"\n", c[1]+"\n", c[2]+"\n", "0-1\n"
		}
		t[dir+"/cache/uevent"] = "\n"
	}
	return t
}

func TestLinuxReading(t *testing.T) {
	r, err := (&procSource{tree: linuxTree()}).read()
	if err != nil {
		t.Fatal(err)
	}
	if len(r.cpus) != 2 || r.mhz != 2500 || r.threads != 345 || r.processes != 2 || r.handles != 2048 || r.uptime != 1234 || r.memory.Total != 1000*1024 {
		t.Errorf("reading = %+v", r)
	}
	wantDisks := map[string]diskCounters{"sda": {busy: 900 * time.Millisecond, waited: 1200 * time.Millisecond, requests: 150, read: 2000 * 512, write: 4000 * 512}}
	if !reflect.DeepEqual(r.disks, wantDisks) {
		t.Errorf("disks = %+v", r.disks)
	}
	if want := map[string]netCounters{"eno1": {500, 700}, "wlan0": {}}; !reflect.DeepEqual(r.nets, want) {
		t.Errorf("nets = %+v", r.nets)
	}
	if _, err := (&procSource{tree: sysfs.Map{}}).read(); err == nil {
		t.Error("an empty tree gave a reading")
	}
}

func TestLinuxFacts(t *testing.T) {
	p := &procSource{tree: linuxTree()}
	f := p.facts()
	wantCPU := CPUFacts{Name: "Intel(R) Xeon(R) E3", BaseMHz: 3400, Sockets: 1, Cores: 1, Logical: 2, L1: 64 << 10, L2: 256 << 10, L3: 8 << 20, Virtualization: true}
	if f.CPU != wantCPU {
		t.Errorf("processor = %+v", f.CPU)
	}
	wantDisk := DiskFact{ID: "sda", Name: "sda", Model: "WDC WD40EFRX", Kind: "hdd", Size: 4096, Volumes: []string{"/"}, System: true}
	if len(f.Disks) != 1 || !reflect.DeepEqual(f.Disks[0], wantDisk) {
		t.Errorf("disks = %+v", f.Disks)
	}
	if len(f.Nets) != 2 || f.Nets[1].Kind != "ethernet" || f.Nets[1].Speed != 1e9 || f.Nets[1].Gateway || f.Nets[0].Kind != "wifi" || f.Nets[0].Speed != 0 || !f.Nets[0].Gateway {
		t.Errorf("nets = %+v", f.Nets)
	}
}

func TestLinuxOnARM(t *testing.T) {
	pi := sysfs.Map{
		"proc/cpuinfo":                       "processor\t: 0\nCPU part\t: 0xd08\n\nprocessor\t: 1\nCPU part\t: 0xd08\n\nprocessor\t: 2\nCPU part\t: 0xd03\n\nHardware\t: BCM2711\n",
		"sys/firmware/devicetree/base/model": "Raspberry Pi 4 Model B\x00",
	}
	f := (&procSource{tree: pi}).cpuFacts()
	if f.Name != "Raspberry Pi 4 Model B (Cortex-A72 + Cortex-A53)" || f.Logical != 3 {
		t.Errorf("%+v", f)
	}
	vm := &procSource{tree: sysfs.Map{"proc/cpuinfo": "processor: 0\ncpu MHz\t\t: 2000.5\nflags: hypervisor\n\nprocessor: 1\ncpu MHz\t\t: 3000.5\n"}}
	if got := vm.currentMHz(); got != 2500.5 {
		t.Errorf("speed = %v", got)
	}
	if !vm.cpuFacts().VirtualMachine {
		t.Error("the virtual machine was not noticed")
	}
}
