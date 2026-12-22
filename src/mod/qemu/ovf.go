package qemu

/*
	ovf.go

	The OVF descriptor of OVA packages, the format VirtualBox and VMware
	export and import: an XML file naming the CPUs, memory and disks, next to
	the disks as streamOptimized VMDK files in one tar.

	buildOVF writes a plain OVF 1.0 descriptor, with the VirtualBox OS type
	and the VMware firmware setting as optional extras (both programs ignore
	what they do not know). parseOVF reads what matters from descriptors of
	VirtualBox, VMware and others, by local element names so namespace
	prefixes do not matter. Everything else of a VM (snapshots, TPM, ports)
	only travels in the ArozOS bundle.
*/

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// ovfDisk is one disk of an OVA package.
type ovfDisk struct {
	File     string // file name inside the package
	Capacity int64  // virtual size in bytes
	Size     int64  // file size in bytes (written packages only)
}

// ovfInfo is what an import takes from a descriptor.
type ovfInfo struct {
	Name       string
	OSText     string // OS names and ids, for guessing the preset
	CPUs       int
	MemoryMiB  int
	EFI        bool
	SecureBoot bool
	Network    bool
	Disks      []ovfDisk
}

// OVF names of the presets: VirtualBox OS type and VMware guest id.
var ovfOSNames = map[string][2]string{
	"windows11": {"Windows11_64", "windows11_64Guest"},
	"windows10": {"Windows10_64", "windows9_64Guest"},
	"ubuntu":    {"Ubuntu_64", "ubuntu64Guest"},
	"debian":    {"Debian_64", "debian11_64Guest"},
	"fedora":    {"Fedora_64", "fedora64Guest"},
	"linux":     {"Linux_64", "other5xLinux64Guest"},
	"other":     {"Other_64", "otherGuest64"},
}

func xmlText(s string) string {
	var b bytes.Buffer
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

// buildOVF writes the descriptor of an exported VM.
func buildOVF(cfg *VMConfig, disks []ovfDisk) string {
	names, ok := ovfOSNames[cfg.OSType]
	if !ok {
		names = ovfOSNames["other"]
	}
	if cfg.Arch == ArchARM64 {
		names[0] = strings.Replace(names[0], "_64", "_arm64", 1)
	}
	var b strings.Builder
	w := func(format string, a ...interface{}) { fmt.Fprintf(&b, format+"\n", a...) }
	w(`<?xml version="1.0" encoding="UTF-8"?>`)
	w(`<Envelope ovf:version="1.0" xml:lang="en-US" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_ResourceAllocationSettingData" xmlns:vssd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_VirtualSystemSettingData" xmlns:vmw="http://www.vmware.com/schema/ovf" xmlns:vbox="http://www.virtualbox.org/ovf/machine">`)
	w(`  <References>`)
	for i, d := range disks {
		w(`    <File ovf:id="file%d" ovf:href="%s" ovf:size="%d"/>`, i+1, xmlText(d.File), d.Size)
	}
	w(`  </References>`)
	w(`  <DiskSection>`)
	w(`    <Info>Virtual disks</Info>`)
	for i, d := range disks {
		w(`    <Disk ovf:capacity="%d" ovf:diskId="vmdisk%d" ovf:fileRef="file%d" ovf:format="http://www.vmware.com/interfaces/specifications/vmdk.html#streamOptimized"/>`, d.Capacity, i+1, i+1)
	}
	w(`  </DiskSection>`)
	w(`  <NetworkSection>`)
	w(`    <Info>Logical networks</Info>`)
	w(`    <Network ovf:name="NAT"><Description>NAT network</Description></Network>`)
	w(`  </NetworkSection>`)
	w(`  <VirtualSystem ovf:id="%s">`, xmlText(cfg.Name))
	w(`    <Info>A virtual machine exported from ArozOS</Info>`)
	w(`    <Name>%s</Name>`, xmlText(cfg.Name))
	if cfg.Description != "" {
		w(`    <AnnotationSection>`)
		w(`      <Info>Description</Info>`)
		w(`      <Annotation>%s</Annotation>`, xmlText(cfg.Description))
		w(`    </AnnotationSection>`)
	}
	w(`    <OperatingSystemSection ovf:id="1" vmw:osType="%s">`, names[1])
	w(`      <Info>Guest operating system</Info>`)
	w(`      <Description>%s</Description>`, names[0])
	w(`      <vbox:OSType ovf:required="false">%s</vbox:OSType>`, names[0])
	w(`    </OperatingSystemSection>`)
	w(`    <VirtualHardwareSection>`)
	w(`      <Info>Virtual hardware</Info>`)
	w(`      <System>`)
	w(`        <vssd:ElementName>Virtual Hardware Family</vssd:ElementName>`)
	w(`        <vssd:InstanceID>0</vssd:InstanceID>`)
	w(`        <vssd:VirtualSystemIdentifier>%s</vssd:VirtualSystemIdentifier>`, xmlText(cfg.Name))
	w(`        <vssd:VirtualSystemType>virtualbox-2.2</vssd:VirtualSystemType>`)
	w(`      </System>`)
	id := 1
	item := func(fields ...string) {
		w(`      <Item>`)
		for i := 0; i+1 < len(fields); i += 2 {
			w(`        <rasd:%s>%s</rasd:%s>`, fields[i], fields[i+1], fields[i])
		}
		w(`      </Item>`)
	}
	item("Caption", strconv.Itoa(cfg.CPU.Cores)+" virtual CPU", "Description", "Number of virtual CPUs", "ElementName", "CPU",
		"InstanceID", strconv.Itoa(id), "ResourceType", "3", "VirtualQuantity", strconv.Itoa(cfg.CPU.Cores))
	id++
	item("AllocationUnits", "MegaBytes", "Caption", strconv.Itoa(cfg.MemoryMiB)+" MB of memory", "Description", "Memory size",
		"ElementName", "Memory", "InstanceID", strconv.Itoa(id), "ResourceType", "4", "VirtualQuantity", strconv.Itoa(cfg.MemoryMiB))
	id++
	ctrl := id
	item("Address", "0", "Caption", "sataController0", "Description", "SATA Controller", "ElementName", "sataController0",
		"InstanceID", strconv.Itoa(ctrl), "ResourceSubType", "AHCI", "ResourceType", "20")
	id++
	if cfg.Network.Enabled {
		sub := "E1000"
		if cfg.Network.Model == NICVirtio {
			sub = "virtio"
		}
		item("AutomaticAllocation", "true", "Caption", "Ethernet adapter on NAT", "Connection", "NAT", "ElementName", "ethernet0",
			"InstanceID", strconv.Itoa(id), "ResourceSubType", sub, "ResourceType", "10")
		id++
	}
	for i := range disks {
		item("AddressOnParent", strconv.Itoa(i), "Caption", "disk"+strconv.Itoa(i+1), "Description", "Disk Image",
			"ElementName", "disk"+strconv.Itoa(i+1), "HostResource", "/disk/vmdisk"+strconv.Itoa(i+1),
			"InstanceID", strconv.Itoa(id), "Parent", strconv.Itoa(ctrl), "ResourceType", "17")
		id++
	}
	if cfg.Firmware == FirmwareUEFI {
		w(`      <vmw:Config ovf:required="false" vmw:key="firmware" vmw:value="efi"/>`)
		if cfg.SecureBoot {
			w(`      <vmw:Config ovf:required="false" vmw:key="uefi.secureBoot.enabled" vmw:value="true"/>`)
		}
	}
	w(`    </VirtualHardwareSection>`)
	w(`  </VirtualSystem>`)
	w(`</Envelope>`)
	return b.String()
}

type ovfItem struct {
	ResourceType    string `xml:"ResourceType"`
	ResourceSubType string `xml:"ResourceSubType"`
	VirtualQuantity string `xml:"VirtualQuantity"`
	AllocationUnits string `xml:"AllocationUnits"`
	HostResource    string `xml:"HostResource"`
}

type ovfEnvelope struct {
	Files []struct {
		ID          string `xml:"id,attr"`
		Href        string `xml:"href,attr"`
		Compression string `xml:"compression,attr"`
		ChunkSize   string `xml:"chunkSize,attr"`
	} `xml:"References>File"`
	Disks []struct {
		DiskID   string `xml:"diskId,attr"`
		FileRef  string `xml:"fileRef,attr"`
		Capacity string `xml:"capacity,attr"`
		Units    string `xml:"capacityAllocationUnits,attr"`
	} `xml:"DiskSection>Disk"`
	Collection *struct{} `xml:"VirtualSystemCollection"`
	System     *struct {
		ID   string `xml:"id,attr"`
		Name string `xml:"Name"`
		OS   struct {
			VMwareType  string `xml:"osType,attr"`
			Description string `xml:"Description"`
			VBoxType    string `xml:"OSType"`
		} `xml:"OperatingSystemSection"`
		Hardware struct {
			Items   []ovfItem `xml:"Item"`
			Storage []ovfItem `xml:"StorageItem"`
			Eth     []ovfItem `xml:"EthernetPortItem"`
			Configs []struct {
				Key   string `xml:"key,attr"`
				Value string `xml:"value,attr"`
			} `xml:"Config"`
		} `xml:"VirtualHardwareSection"`
		Inner string `xml:",innerxml"`
	} `xml:"VirtualSystem"`
}

var (
	vboxEFI     = regexp.MustCompile(`(?i)<(?:\w+:)?Firmware[^>]*\btype="EFI`)
	ovfFileName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,127}$`)
)

// unitScale returns the bytes per unit of an OVF allocation unit ("byte * 2^20", "MegaBytes").
func unitScale(u string) int64 {
	u = strings.ToLower(strings.ReplaceAll(u, " ", ""))
	switch {
	case u == "" || u == "byte" || u == "bytes":
		return 1
	case strings.Contains(u, "2^10") || strings.HasPrefix(u, "kilo") || u == "kb":
		return 1 << 10
	case strings.Contains(u, "2^20") || strings.HasPrefix(u, "mega") || u == "mb":
		return 1 << 20
	case strings.Contains(u, "2^30") || strings.HasPrefix(u, "giga") || u == "gb":
		return 1 << 30
	case strings.Contains(u, "2^40") || strings.HasPrefix(u, "tera") || u == "tb":
		return 1 << 40
	}
	return 0
}

// parseOVF reads an OVF descriptor.
func parseOVF(data []byte) (*ovfInfo, error) {
	var env ovfEnvelope
	if err := xml.Unmarshal(data, &env); err != nil {
		return nil, errors.New("the OVF descriptor is damaged: " + err.Error())
	}
	if env.Collection != nil {
		return nil, errors.New("this package holds several virtual machines; import them one by one")
	}
	if env.System == nil {
		return nil, errors.New("the OVF descriptor describes no virtual machine")
	}
	s := env.System
	info := &ovfInfo{Name: strings.TrimSpace(s.Name), CPUs: 1, MemoryMiB: 1024}
	if info.Name == "" {
		info.Name = strings.TrimSpace(s.ID)
	}
	info.OSText = strings.Join([]string{s.OS.VBoxType, s.OS.VMwareType, s.OS.Description, info.Name}, " ")

	files := map[string]string{}
	for _, f := range env.Files {
		if f.Compression != "" || f.ChunkSize != "" {
			return nil, errors.New("compressed or chunked OVA disks are not supported; export the VM again without compression")
		}
		files[f.ID] = f.Href
	}
	type diskRef struct {
		file     string
		capacity int64
	}
	disks := map[string]diskRef{}
	order := []string{}
	for _, d := range env.Disks {
		capacity, _ := strconv.ParseInt(strings.TrimSpace(d.Capacity), 10, 64)
		capacity *= unitScale(d.Units)
		href, ok := files[d.FileRef]
		if !ok {
			return nil, errors.New("the disk " + d.DiskID + " has no file in the package")
		}
		if !ovfFileName.MatchString(href) || strings.Contains(href, "..") {
			return nil, errors.New("the package names a disk file with an unsafe name: " + href)
		}
		disks[d.DiskID] = diskRef{href, capacity}
		order = append(order, d.DiskID)
	}

	items := append(append(append([]ovfItem{}, s.Hardware.Items...), s.Hardware.Storage...), s.Hardware.Eth...)
	used := map[string]bool{}
	for _, it := range items {
		q, _ := strconv.ParseInt(strings.TrimSpace(it.VirtualQuantity), 10, 64)
		switch strings.TrimSpace(it.ResourceType) {
		case "3":
			if q > 0 {
				info.CPUs = int(q)
			}
		case "4":
			if scale := unitScale(it.AllocationUnits); q > 0 && scale > 0 {
				info.MemoryMiB = int(q * scale >> 20)
			}
		case "10":
			info.Network = true
		case "17":
			// HostResource is ovf:/disk/<id> or /disk/<id>.
			res := strings.TrimSpace(it.HostResource)
			id := res[strings.LastIndex(res, "/")+1:]
			if d, ok := disks[id]; ok && !used[id] {
				used[id] = true
				info.Disks = append(info.Disks, ovfDisk{File: d.file, Capacity: d.capacity})
			}
		}
	}
	// Disks the hardware list does not mention still come along, last.
	for _, id := range order {
		if !used[id] {
			info.Disks = append(info.Disks, ovfDisk{File: disks[id].file, Capacity: disks[id].capacity})
		}
	}
	for _, c := range s.Hardware.Configs {
		switch c.Key {
		case "firmware":
			info.EFI = strings.EqualFold(c.Value, "efi")
		case "uefi.secureBoot.enabled":
			info.SecureBoot = strings.EqualFold(c.Value, "true")
		}
	}
	if vboxEFI.MatchString(s.Inner) {
		info.EFI = true
	}
	if !info.EFI {
		info.SecureBoot = false
	}
	return info, nil
}

// guessOVFOS picks the preset for an imported VM from its OS names.
func guessOVFOS(text string) string {
	t := strings.ToLower(strings.ReplaceAll(text, " ", ""))
	switch {
	case strings.Contains(t, "windows11"):
		return "windows11"
	case strings.Contains(t, "windows"):
		return "windows10"
	case strings.Contains(t, "ubuntu"):
		return "ubuntu"
	case strings.Contains(t, "debian"):
		return "debian"
	case strings.Contains(t, "fedora"):
		return "fedora"
	}
	for _, w := range []string{"linux", "centos", "rhel", "redhat", "rocky", "alma", "suse", "sles", "mint", "arch", "oracle", "gentoo", "mandriva", "turbolinux", "xandros"} {
		if strings.Contains(t, w) {
			return "linux"
		}
	}
	return "other"
}
