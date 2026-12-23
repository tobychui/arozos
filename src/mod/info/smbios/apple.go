package smbios

import (
	"encoding/binary"

	"imuslab.com/arozos/mod/info/macinfo"
)

/*
	Macs

	macOS keeps the SMBIOS tables of an Intel Mac in the IOKit registry. Macs
	with Apple silicon have none; their device tree tells the same: the model,
	the firmware, and the memory, which is one block next to the processor.
*/

func readMac(host macinfo.Host) (*Info, error) {
	for _, e := range host.Services("AppleSMBIOS", "SMBIOS") {
		if table := e.Bytes("SMBIOS"); len(table) > 0 {
			return Parse(table), nil
		}
	}
	platform, ok := host.At("IODeviceTree:/", "manufacturer", "model")
	if !ok {
		return nil, ErrUnavailable
	}
	info := &Info{System: Product{Manufacturer: platform.Text("manufacturer"), Name: platform.Text("model")}}
	product, _ := host.At("IODeviceTree:/product", "product-name")
	if name := product.Text("product-name"); name != "" { //MacBook Pro (14-inch, M5 Pro)
		info.System.Name, info.System.Version = name, platform.Text("model")
	}
	chosen, _ := host.At("IODeviceTree:/chosen", "firmware-version", "dram-size", "dram-type", "dram-vendor")
	if v := chosen.Text("firmware-version"); v != "" {
		info.BIOS = BIOS{Vendor: "Apple", Version: v}
	}
	if b := chosen.Bytes("dram-size"); len(b) == 8 {
		if size := binary.LittleEndian.Uint64(b); size > 0 {
			info.Memory = []MemoryModule{{Size: size, Type: chosen.Text("dram-type"), Manufacturer: chosen.Text("dram-vendor")}}
		}
	}
	return info, nil
}
