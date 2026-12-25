package hwdev

import (
	"bufio"
	"bytes"
	"strings"

	"imuslab.com/arozos/mod/info/sysfs"
)

// Names of PCI and USB devices. Linux only knows their numbers; the names are
// in a database most distributions install, in one of two formats.

// idKey is a vendor, or a device of a vendor, in lower case hexadecimal
type idKey struct{ vendor, device string }

type idNames map[idKey]string

// pciVendors is for systems without a database
var pciVendors = map[string]string{
	"1000": "Broadcom / LSI", "1002": "AMD", "1022": "AMD", "106b": "Apple", "10de": "NVIDIA", "10ec": "Realtek", "1106": "VIA", "1179": "Toshiba",
	"11ab": "Marvell", "1234": "QEMU", "126f": "Silicon Motion", "1344": "Micron", "1414": "Microsoft", "144d": "Samsung",
	"14c3": "MediaTek", "14e4": "Broadcom", "15ad": "VMware", "15b3": "Mellanox", "15b7": "SanDisk", "168c": "Qualcomm Atheros",
	"17a0": "Genesys Logic", "17cb": "Qualcomm", "1912": "Renesas", "1987": "Phison", "197b": "JMicron", "1ae0": "Google", "1af4": "Red Hat", "1b21": "ASMedia",
	"1b36": "Red Hat", "1b4b": "Marvell", "1b73": "Fresco Logic", "1c5c": "SK hynix", "1cc1": "ADATA", "1d0f": "Amazon", "1d6a": "Aquantia",
	"1e0f": "KIOXIA", "1e49": "YMTC", "2646": "Kingston", "80ee": "VirtualBox", "8086": "Intel", "c0a9": "Crucial",
}

var (
	idFiles = map[string][]string{
		"pci": {"usr/share/misc/pci.ids", "usr/share/hwdata/pci.ids", "usr/share/pci.ids", "var/lib/pciutils/pci.ids"},
		"usb": {"usr/share/misc/usb.ids", "usr/share/hwdata/usb.ids", "usr/share/usb.ids", "var/lib/usbutils/usb.ids"},
	}
	hwdbFiles = map[string][]string{
		"pci": {"usr/lib/udev/hwdb.d/20-pci-vendor-model.hwdb", "lib/udev/hwdb.d/20-pci-vendor-model.hwdb"},
		"usb": {"usr/lib/udev/hwdb.d/20-usb-vendor-model.hwdb", "lib/udev/hwdb.d/20-usb-vendor-model.hwdb"},
	}
)

// lookupIDs finds the names of the wanted devices and their vendors; kind is
// pci or usb
func lookupIDs(t sysfs.Tree, kind string, want map[idKey]bool) idNames {
	for k := range want {
		want[idKey{vendor: k.vendor}] = true
	}
	for _, name := range idFiles[kind] {
		if b := t.Bytes(name); len(b) > 0 {
			if names := parseIDs(b, want); len(names) > 0 {
				return names
			}
		}
	}
	for _, name := range hwdbFiles[kind] {
		if b := t.Bytes(name); len(b) > 0 {
			if names := parseHwdb(b, kind, want); len(names) > 0 {
				return names
			}
		}
	}
	return idNames{}
}

// parseIDs reads a pci.ids or usb.ids file: a line per vendor, and below it
// one per device that starts with a tab
func parseIDs(b []byte, want map[idKey]bool) idNames {
	out, vendor := idNames{}, ""
	for lines := bufio.NewScanner(bytes.NewReader(b)); lines.Scan(); {
		line := lines.Text()
		if line == "" || line[0] == '#' || strings.HasPrefix(line, "\t\t") {
			continue
		}
		device := line[0] == '\t'
		id, name, ok := strings.Cut(strings.TrimPrefix(line, "\t"), "  ")
		if !ok || len(id) != 4 {
			if !device {
				vendor = "" //the lists of classes after the vendors
			}
			continue
		}
		key := idKey{vendor: strings.ToLower(id)}
		if device {
			if vendor == "" {
				continue
			}
			key = idKey{vendor, strings.ToLower(id)}
		} else {
			vendor = key.vendor
		}
		if want[key] {
			out[key] = strings.TrimSpace(name)
		}
	}
	return out
}

// parseHwdb reads the vendor and model file of udev:
//
//	pci:v00008086d00001533*
//	 ID_MODEL_FROM_DATABASE=I210 Gigabit Network Connection
func parseHwdb(b []byte, kind string, want map[idKey]bool) idNames {
	out := idNames{}
	var at idKey
	for lines := bufio.NewScanner(bytes.NewReader(b)); lines.Scan(); {
		line := lines.Text()
		if rest, ok := strings.CutPrefix(line, kind+":v"); ok {
			at = hwdbKey(kind, strings.ToLower(strings.TrimSuffix(rest, "*")))
			continue
		}
		key, name, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || !want[at] {
			continue
		}
		if (key == "ID_VENDOR_FROM_DATABASE" && at.device == "") || (key == "ID_MODEL_FROM_DATABASE" && at.device != "") {
			out[at] = name
		}
	}
	return out
}

// hwdbKey reads 00008086d00001533 (PCI) or 1d6bp0002 (USB)
func hwdbKey(kind, s string) idKey {
	split, digits := "d", 8
	if kind == "usb" {
		split, digits = "p", 4
	}
	if len(s) < digits {
		return idKey{}
	}
	key := idKey{vendor: s[digits-4 : digits]}
	if s = s[digits:]; s == "" {
		return key
	}
	device, ok := strings.CutPrefix(s, split)
	if !ok || len(device) != digits { //subsystems have their own entries
		return idKey{}
	}
	key.device = device[digits-4:]
	return key
}
