package perfmon

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/info/sysfs"
)

// procSource reads a Linux host from its /proc and /sys
type procSource struct {
	tree sysfs.Tree
}

func (p *procSource) read() (*reading, error) {
	r := &reading{at: time.Now(), disks: map[string]diskCounters{}, nets: map[string]netCounters{}}
	r.cpus = parseCPUTimes(string(p.tree.Bytes("proc/stat")))
	if len(r.cpus) == 0 {
		return nil, errors.New("cannot read the processor times of the kernel")
	}
	r.memory = parseMemory(string(p.tree.Bytes("proc/meminfo")))
	r.mhz = p.currentMHz()
	r.threads = threadCount(sysfs.Text(p.tree, "proc/loadavg"))
	for _, name := range p.tree.List("proc") {
		if name[0] >= '0' && name[0] <= '9' {
			r.processes++
		}
	}
	if f := strings.Fields(sysfs.Text(p.tree, "proc/sys/fs/file-nr")); len(f) > 0 {
		r.handles, _ = strconv.ParseUint(f[0], 10, 64)
	}
	if f := strings.Fields(sysfs.Text(p.tree, "proc/uptime")); len(f) > 0 {
		seconds, _ := strconv.ParseFloat(f[0], 64)
		r.uptime = uint64(max(seconds, 0))
	}
	all := parseDiskStats(string(p.tree.Bytes("proc/diskstats")))
	for _, name := range p.diskNames() {
		if c, ok := all[name]; ok {
			r.disks[name] = c
		}
	}
	for _, name := range p.adapterNames() {
		dir := "sys/class/net/" + name + "/statistics/"
		rx, _ := sysfs.Uint(p.tree, dir+"rx_bytes")
		tx, _ := sysfs.Uint(p.tree, dir+"tx_bytes")
		r.nets[name] = netCounters{rx: rx, tx: tx}
	}
	return r, nil
}

// parseCPUTimes reads the cpu0, cpu1, ... lines of /proc/stat
func parseCPUTimes(stat string) []cpuTimes {
	var out []cpuTimes
	for _, line := range strings.Split(stat, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 || !strings.HasPrefix(f[0], "cpu") || f[0] == "cpu" {
			continue
		}
		//user nice system idle iowait irq softirq steal; the guest times
		//after them are part of user and nice already
		var t cpuTimes
		for i, v := range f[1:min(len(f), 9)] {
			n, _ := strconv.ParseFloat(v, 64)
			t.total += n
			if i != 3 && i != 4 {
				t.busy += n
			}
		}
		out = append(out, t)
	}
	return out
}

// parseMemory reads /proc/meminfo, whose values are in KiB
func parseMemory(meminfo string) Memory {
	v := map[string]uint64{}
	for _, line := range strings.Split(meminfo, "\n") {
		key, rest, ok := strings.Cut(line, ":")
		if f := strings.Fields(rest); ok && len(f) > 0 {
			n, _ := strconv.ParseUint(f[0], 10, 64)
			v[key] = n * 1024
		}
	}
	less := func(a, b uint64) uint64 { return a - min(a, b) }
	cached := v["Buffers"] + v["Cached"] + v["SReclaimable"]
	available, known := v["MemAvailable"]
	if !known { //kernels before 3.14
		available = v["MemFree"] + cached
	}
	available = min(available, v["MemTotal"])
	return Memory{
		Total: v["MemTotal"], Available: available, Used: v["MemTotal"] - available,
		Cached: less(cached, v["Shmem"]), Modified: v["Dirty"] + v["Writeback"], Free: v["MemFree"],
		Standby:   less(less(available, v["MemFree"]), v["Dirty"]+v["Writeback"]),
		Committed: v["Committed_AS"], CommitLimit: v["CommitLimit"],
		SwapTotal: v["SwapTotal"], SwapUsed: less(v["SwapTotal"], v["SwapFree"]),
	}
}

// threadCount is the number of threads in /proc/loadavg: 0.1 0.2 0.3 2/1234 99
func threadCount(loadavg string) uint64 {
	f := strings.Fields(loadavg)
	if len(f) < 4 {
		return 0
	}
	_, total, _ := strings.Cut(f[3], "/")
	n, _ := strconv.ParseUint(total, 10, 64)
	return n
}

// parseDiskStats reads /proc/diskstats: numbers, a name, then per device
// reads, merged, sectors, ms, writes, merged, sectors, ms, now, busy ms
func parseDiskStats(stats string) map[string]diskCounters {
	out := map[string]diskCounters{}
	for _, line := range strings.Split(stats, "\n") {
		f := strings.Fields(line)
		if len(f) < 13 {
			continue
		}
		num := func(i int) uint64 {
			n, _ := strconv.ParseUint(f[i], 10, 64)
			return n
		}
		ms := func(i int) time.Duration { return time.Duration(num(i)) * time.Millisecond }
		out[f[2]] = diskCounters{
			requests: num(3) + num(7), read: num(5) * 512, write: num(9) * 512, waited: ms(6) + ms(10), busy: ms(12),
		}
	}
	return out
}

func (p *procSource) diskNames() []string {
	var out []string
	for _, name := range p.tree.List("sys/block") {
		if sysfs.IsDisk(p.tree, name) {
			out = append(out, name)
		}
	}
	return out
}

// adapterNames lists the adapters that are up. The ends of container
// networks and bridges would count the same traffic again.
func (p *procSource) adapterNames() []string {
	var out []string
	for _, name := range p.tree.List("sys/class/net") {
		if hiddenAdapter(name) {
			continue
		}
		dir := "sys/class/net/" + name
		if state := sysfs.Text(p.tree, dir+"/operstate"); state != "up" && state != "unknown" {
			continue
		}
		out = append(out, name)
	}
	return out
}

func hiddenAdapter(name string) bool {
	if name == "lo" || name == "bonding_masters" {
		return true
	}
	for _, prefix := range []string{"veth", "docker", "br-", "virbr", "vnet", "tap", "cni", "flannel", "cali"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

// gatewayAdapters lists the adapters with a default route in /proc/net/route:
// name, destination, gateway, ... with addresses in hexadecimal
func gatewayAdapters(route string) map[string]bool {
	out := map[string]bool{}
	for _, line := range strings.Split(route, "\n") {
		if f := strings.Fields(line); len(f) > 2 && f[1] == "00000000" && f[2] != "00000000" {
			out[f[0]] = true
		}
	}
	return out
}

var cpuFolder = regexp.MustCompile(`^cpu\d+$`)

func (p *procSource) cpuFolders() []string {
	var out []string
	for _, name := range p.tree.List("sys/devices/system/cpu") {
		if cpuFolder.MatchString(name) {
			out = append(out, "sys/devices/system/cpu/"+name)
		}
	}
	return out
}

// currentMHz is the average speed of the processors
func (p *procSource) currentMHz() float64 {
	sum, n := 0.0, 0
	for _, dir := range p.cpuFolders() {
		if khz, ok := sysfs.Uint(p.tree, dir+"/cpufreq/scaling_cur_freq"); ok {
			sum, n = sum+float64(khz)/1000, n+1
		}
	}
	if n == 0 { //virtual machines
		for _, line := range strings.Split(string(p.tree.Bytes("proc/cpuinfo")), "\n") {
			if key, v, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(key) == "cpu MHz" {
				mhz, _ := strconv.ParseFloat(strings.TrimSpace(v), 64)
				sum, n = sum+mhz, n+1
			}
		}
	}
	if n == 0 {
		return 0
	}
	return sum / float64(n)
}

// armParts names the processor cores of ARM boards, which /proc/cpuinfo only
// gives a number for
var armParts = map[string]string{
	"0xb76": "ARM1176", "0xc07": "Cortex-A7", "0xc08": "Cortex-A8", "0xc09": "Cortex-A9", "0xc0f": "Cortex-A15",
	"0xd03": "Cortex-A53", "0xd04": "Cortex-A35", "0xd05": "Cortex-A55", "0xd07": "Cortex-A57", "0xd08": "Cortex-A72",
	"0xd09": "Cortex-A73", "0xd0a": "Cortex-A75", "0xd0b": "Cortex-A76", "0xd0c": "Neoverse-N1", "0xd0d": "Cortex-A77",
	"0xd41": "Cortex-A78", "0xd44": "Cortex-X1", "0xd46": "Cortex-A510", "0xd47": "Cortex-A710", "0xd49": "Neoverse-N2",
}

func (p *procSource) cpuFacts() CPUFacts {
	var f CPUFacts
	packages, cores := map[string]bool{}, map[string]bool{}
	arm := map[string]bool{}
	var parts []string
	for _, line := range strings.Split(string(p.tree.Bytes("proc/cpuinfo")), "\n") {
		key, v, ok := strings.Cut(line, ":")
		key, v = strings.TrimSpace(key), strings.TrimSpace(v)
		if !ok {
			continue
		}
		switch key {
		case "processor":
			if _, err := strconv.Atoi(v); err == nil {
				f.Logical++
			}
		case "model name", "cpu model", "uarch": //x86, MIPS, RISC-V
			if f.Name == "" {
				f.Name = strings.Join(strings.Fields(v), " ")
			}
		case "CPU part":
			if name := armParts[strings.ToLower(v)]; name != "" && !arm[name] {
				arm[name] = true
				parts = append(parts, name)
			}
		case "flags":
			for _, flag := range strings.Fields(v) {
				switch flag {
				case "vmx", "svm":
					f.Virtualization = true
				case "hypervisor":
					f.VirtualMachine = true
				}
			}
		}
	}
	board := sysfs.Text(p.tree, "sys/firmware/devicetree/base/model")
	switch {
	case len(parts) > 0 && board != "":
		f.Name = board + " (" + strings.Join(parts, " + ") + ")"
	case len(parts) > 0:
		f.Name = "ARM " + strings.Join(parts, " + ")
	case f.Name == "":
		f.Name = board
	}
	seen := map[string]bool{}
	for _, dir := range p.cpuFolders() {
		pkg := sysfs.Text(p.tree, dir+"/topology/physical_package_id")
		if pkg != "" {
			packages[pkg] = true
			cores[pkg+"/"+sysfs.Text(p.tree, dir+"/topology/core_id")+"/"+sysfs.Text(p.tree, dir+"/topology/cluster_id")] = true
		}
		for _, index := range p.tree.List(dir + "/cache") {
			at := dir + "/cache/" + index + "/"
			level, kind := sysfs.Text(p.tree, at+"level"), sysfs.Text(p.tree, at+"type")
			key := level + kind + sysfs.Text(p.tree, at+"shared_cpu_map") + sysfs.Text(p.tree, at+"shared_cpu_list")
			if level == "" || seen[key] {
				continue
			}
			seen[key] = true
			size := cacheSize(sysfs.Text(p.tree, at+"size"))
			switch level {
			case "1":
				f.L1 += size
			case "2":
				f.L2 += size
			case "3":
				f.L3 += size
			}
		}
	}
	f.Sockets, f.Cores = len(packages), len(cores)
	for _, name := range []string{"base_frequency", "cpuinfo_max_freq"} {
		if khz, ok := sysfs.Uint(p.tree, "sys/devices/system/cpu/cpu0/cpufreq/"+name); ok && khz > 0 {
			f.BaseMHz = float64(khz) / 1000
			break
		}
	}
	return f
}

// cacheSize reads sizes such as 512K and 32M
func cacheSize(s string) uint64 {
	unit := uint64(1)
	switch {
	case strings.HasSuffix(s, "K"):
		unit = 1 << 10
	case strings.HasSuffix(s, "M"):
		unit = 1 << 20
	}
	n, _ := strconv.ParseUint(strings.TrimRight(s, "KM"), 10, 64)
	return n * unit
}

func (p *procSource) facts() Facts {
	f := Facts{CPU: p.cpuFacts(), Memory: ramFacts(), Disks: []DiskFact{}, Nets: []NetFact{}}
	mounted := map[string][]string{}
	for _, m := range sysfs.Mounts(p.tree) {
		for _, disk := range sysfs.DisksUnder(p.tree, m.Device) {
			mounted[disk] = append(mounted[disk], m.Point)
		}
	}
	for _, name := range p.diskNames() {
		d := DiskFact{ID: name, Name: name, Model: sysfs.DiskModel(p.tree, name), Kind: sysfs.DiskKind(p.tree, name), Size: sysfs.DiskSize(p.tree, name), Volumes: mounted[name]}
		if sysfs.Text(p.tree, "sys/block/"+name+"/removable") == "1" {
			d.Kind = "removable"
		}
		if d.Volumes == nil {
			d.Volumes = []string{}
		}
		for _, v := range d.Volumes {
			d.System = d.System || v == "/"
		}
		f.Disks = append(f.Disks, d)
	}
	gateways := gatewayAdapters(string(p.tree.Bytes("proc/net/route")))
	for _, name := range p.adapterNames() {
		dir := "sys/class/net/" + name
		n := NetFact{ID: name, Name: name, Kind: "other", Gateway: gateways[name]}
		switch {
		case sysfs.Exists(p.tree, dir+"/wireless") || sysfs.Exists(p.tree, dir+"/phy80211"):
			n.Kind = "wifi"
		case sysfs.Exists(p.tree, dir+"/device") || strings.HasPrefix(name, "eth"):
			n.Kind = "ethernet"
		}
		if mbit, ok := sysfs.Uint(p.tree, dir+"/speed"); ok && mbit < 1<<31 {
			n.Speed = mbit * 1000 * 1000
		}
		n.MAC, n.Addresses = addressesOf(name)
		f.Nets = append(f.Nets, n)
	}
	sortFacts(&f)
	return f
}
