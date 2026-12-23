package perfmon

import (
	"encoding/binary"
	"net"
	"sort"

	"imuslab.com/arozos/mod/info/smbios"
)

// ramFacts reads the memory modules; without the right to read them (Linux
// needs root) nothing is known
func ramFacts() RAMFacts {
	info, err := smbios.Read()
	if err != nil {
		return RAMFacts{}
	}
	return ramFactsOf(info)
}

func ramFactsOf(info *smbios.Info) RAMFacts {
	var f RAMFacts
	f.SlotsUsed, f.Slots = info.Slots()
	for _, m := range info.Memory {
		if m.Size == 0 {
			continue
		}
		f.Installed += m.Size
		speed := m.Configured
		if speed == 0 {
			speed = m.Speed
		}
		if f.Speed == 0 || (speed > 0 && speed < f.Speed) {
			f.Speed = speed //all modules run at the speed of the slowest
		}
		if f.Type == "" {
			f.Type = m.Type
		}
		if f.FormFactor == "" {
			f.FormFactor = m.FormFactor
		}
	}
	return f
}

// addressesOf returns the MAC and IP addresses of an adapter, without the
// link local ones when it has others
func addressesOf(name string) (mac string, ips []string) {
	ips = []string{}
	i, err := net.InterfaceByName(name)
	if err != nil {
		return "", ips
	}
	addrs, _ := i.Addrs()
	var local []string
	for _, a := range addrs {
		ipnet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		if ipnet.IP.IsLinkLocalUnicast() {
			local = append(local, ipnet.IP.String())
		} else {
			ips = append(ips, ipnet.IP.String())
		}
	}
	if len(ips) == 0 {
		ips = append(ips, local...)
	}
	return i.HardwareAddr.String(), ips
}

// parseTopology reads the answer of GetLogicalProcessorInformationEx: records
// of varying size, each starting with its kind and its size
func parseTopology(b []byte) (f CPUFacts) {
	const (
		relationCore    = 0
		relationCache   = 2
		relationPackage = 3
	)
	for len(b) >= 8 {
		kind, size := binary.LittleEndian.Uint32(b), int(binary.LittleEndian.Uint32(b[4:]))
		if size < 8 || size > len(b) {
			break
		}
		rec := b[8:size]
		b = b[size:]
		switch kind {
		case relationCore:
			f.Cores++
		case relationPackage:
			f.Sockets++
		case relationCache:
			//CACHE_RELATIONSHIP: level, associativity, line size, cache size
			if len(rec) < 8 {
				continue
			}
			bytes := uint64(binary.LittleEndian.Uint32(rec[4:]))
			switch rec[0] {
			case 1:
				f.L1 += bytes
			case 2:
				f.L2 += bytes
			case 3:
				f.L3 += bytes
			}
		}
	}
	return f
}

func sortFacts(f *Facts) {
	sort.Slice(f.Disks, func(i, j int) bool {
		a, b := f.Disks[i], f.Disks[j]
		if len(a.Name) != len(b.Name) {
			return len(a.Name) < len(b.Name) //2 before 10, sdb before sdaa
		}
		return a.Name < b.Name
	})
	sort.SliceStable(f.Nets, func(i, j int) bool {
		a, b := f.Nets[i], f.Nets[j]
		if a.Gateway != b.Gateway {
			return a.Gateway //the way to the internet before private networks
		}
		return netRank(a.Kind) < netRank(b.Kind)
	})
}

func netRank(kind string) int {
	switch kind {
	case "ethernet":
		return 0
	case "wifi":
		return 1
	}
	return 2
}
