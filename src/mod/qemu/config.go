package qemu

/*
	config.go

	VMConfig is the vm.json kept in every VM folder: the whole definition of a
	virtual machine in plain, validated fields. Nothing in it is passed to QEMU
	as free text; argv.go turns each field into options.
*/

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// VMConfig is the definition of one virtual machine.
type VMConfig struct {
	ID          string        `json:"id"`
	UUID        string        `json:"uuid"`
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	OSType      string        `json:"osType"`
	Arch        string        `json:"arch"`
	CreatedBy   string        `json:"createdBy"`
	CreatedAt   int64         `json:"createdAt"`
	Machine     string        `json:"machine"`
	CPU         CPUConfig     `json:"cpu"`
	MemoryMiB   int           `json:"memoryMiB"`
	Firmware    string        `json:"firmware"`
	SecureBoot  bool          `json:"secureBoot"`
	TPM         bool          `json:"tpm"`
	LocalTime   bool          `json:"localTime"`
	HyperV      bool          `json:"hyperV"`
	Display     DisplayConfig `json:"display"`
	Disks       []DiskConfig  `json:"disks"`
	CDROMs      []CDROMConfig `json:"cdroms"`
	Network     NetworkConfig `json:"network"`
	Autostart   bool          `json:"autostart"`
	// Resume is the snapshot whose memory the next start loads (a live
	// snapshot restored while the VM was off), so it continues where it was.
	Resume string `json:"resume,omitempty"`
}

// CPUConfig sets the virtual processors. Model "host" means the host CPU
// under KVM and QEMU's "max" model without it.
type CPUConfig struct {
	Cores int    `json:"cores"`
	Model string `json:"model"`
}

// DisplayConfig picks the graphics adapter.
type DisplayConfig struct {
	Adapter string `json:"adapter"`
}

// DiskConfig is a virtual disk. File is a file name inside the VM folder.
type DiskConfig struct {
	File string `json:"file"`
	Bus  string `json:"bus"`
	Boot int    `json:"boot,omitempty"`
}

// CDROMConfig is a CD drive. VPath is an ArozOS virtual path, resolved with
// the permissions of Owner every time the VM starts. An empty VPath is an
// empty drive.
type CDROMConfig struct {
	VPath string `json:"vpath"`
	Owner string `json:"owner,omitempty"`
	Bus   string `json:"bus"`
	Boot  int    `json:"boot,omitempty"`
}

// NetworkConfig is the network adapter. Only NAT exists in this release.
type NetworkConfig struct {
	Enabled  bool          `json:"enabled"`
	Mode     string        `json:"mode"`
	Model    string        `json:"model"`
	MAC      string        `json:"mac"`
	Forwards []PortForward `json:"forwards"`
}

// PortForward exposes a guest port on a host port.
type PortForward struct {
	Name      string `json:"name,omitempty"`
	Proto     string `json:"proto"`
	Bind      string `json:"bind"`
	HostPort  int    `json:"hostPort"`
	GuestPort int    `json:"guestPort"`
}

// Values accepted by the enum fields.
const (
	ArchX86   = "x86_64"
	ArchARM64 = "aarch64"

	FirmwareBIOS = "bios"
	FirmwareUEFI = "uefi"

	BusSATA   = "sata"
	BusVirtio = "virtio"
	BusSCSI   = "scsi"

	DisplayStd    = "std"
	DisplayVirtio = "virtio"
	DisplayRamfb  = "ramfb"

	NetNAT       = "nat"
	NICE1000e    = "e1000e"
	NICVirtio    = "virtio"
	NICRTL8139   = "rtl8139"
	BindLocal    = "127.0.0.1"
	BindAll      = "0.0.0.0"
	nvramFile    = "nvram.qcow2"
	configFile   = "vm.json"
	maxDisks     = 8
	maxCDROMs    = 4
	maxSATAPorts = 6 // the q35 AHCI controller
	maxForwards  = 32
	maxNameRunes = 64
	maxDescRunes = 1000
	minMemoryMiB = 128
	maxMemoryMiB = 1024 * 1024
	maxCores     = 255
)

var (
	idPattern    = regexp.MustCompile(`^[0-9a-f]{8}$`)
	uuidPattern  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	macPattern   = regexp.MustCompile(`^52:54:00(:[0-9a-f]{2}){3}$`)
	diskPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}\.(qcow2|img|raw)$`)
	tokenPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
)

// Limits are the host limits a definition is checked against. Zero skips a check.
type Limits struct {
	Arch      string
	Cores     int
	MemoryMiB int
}

// Validate checks every field and returns the first problem in words an
// admin understands.
func (c *VMConfig) Validate(l Limits) error {
	if !idPattern.MatchString(c.ID) {
		return errors.New("invalid VM id")
	}
	if !uuidPattern.MatchString(c.UUID) {
		return errors.New("invalid VM uuid")
	}
	if err := validateName(c.Name); err != nil {
		return err
	}
	if c.Resume != "" && !snapTagPattern.MatchString(c.Resume) {
		return errors.New("invalid saved state")
	}
	if utf8.RuneCountInString(c.Description) > maxDescRunes {
		return fmt.Errorf("the description is longer than %d characters", maxDescRunes)
	}
	if c.Arch != ArchX86 && c.Arch != ArchARM64 {
		return errors.New("unknown CPU architecture " + c.Arch)
	}
	if l.Arch != "" && c.Arch != l.Arch {
		return fmt.Errorf("this VM is for %s but the host is %s", c.Arch, l.Arch)
	}
	if _, ok := FindPreset(c.OSType, c.Arch); !ok {
		return errors.New("unknown OS type " + c.OSType)
	}
	if !tokenPattern.MatchString(c.Machine) {
		return errors.New("invalid machine type")
	}
	if c.CPU.Cores < 1 || c.CPU.Cores > maxCores {
		return errors.New("the number of CPUs must be at least 1")
	}
	if l.Cores > 0 && c.CPU.Cores > l.Cores {
		return fmt.Errorf("the host has %d CPU threads; a VM cannot have more", l.Cores)
	}
	if c.CPU.Model != "" && !tokenPattern.MatchString(c.CPU.Model) {
		return errors.New("invalid CPU model")
	}
	if c.MemoryMiB < minMemoryMiB || c.MemoryMiB > maxMemoryMiB {
		return fmt.Errorf("memory must be between %d MB and 1 TB", minMemoryMiB)
	}
	if l.MemoryMiB > 0 && c.MemoryMiB > l.MemoryMiB {
		return fmt.Errorf("the host has %d MB of memory; a VM cannot have more", l.MemoryMiB)
	}
	switch c.Firmware {
	case FirmwareUEFI:
	case FirmwareBIOS:
		if c.Arch == ArchARM64 {
			return errors.New("ARM64 virtual machines need UEFI firmware")
		}
		if c.SecureBoot {
			return errors.New("Secure Boot needs UEFI firmware")
		}
	default:
		return errors.New("firmware must be bios or uefi")
	}
	if c.HyperV && c.Arch != ArchX86 {
		return errors.New("Hyper-V enlightenments are only for x86_64 Windows guests")
	}
	if err := c.validateDisplay(); err != nil {
		return err
	}
	if err := c.validateStorage(); err != nil {
		return err
	}
	return c.validateNetwork()
}

func validateName(name string) error {
	if strings.TrimSpace(name) != name || name == "" {
		return errors.New("the name must not be empty or start or end with spaces")
	}
	if utf8.RuneCountInString(name) > maxNameRunes {
		return fmt.Errorf("the name is longer than %d characters", maxNameRunes)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return errors.New("the name contains a control character")
		}
	}
	return nil
}

func (c *VMConfig) validateDisplay() error {
	ok := map[string][]string{
		ArchX86:   {DisplayStd, DisplayVirtio},
		ArchARM64: {DisplayVirtio, DisplayRamfb},
	}
	for _, a := range ok[c.Arch] {
		if c.Display.Adapter == a {
			return nil
		}
	}
	return errors.New("graphics adapter " + c.Display.Adapter + " is not available for " + c.Arch)
}

func (c *VMConfig) busAllowed(bus string, cd bool) bool {
	switch bus {
	case BusSATA:
		return c.Arch == ArchX86
	case BusSCSI:
		return true
	case BusVirtio:
		return !cd
	}
	return false
}

func (c *VMConfig) validateStorage() error {
	if len(c.Disks) > maxDisks {
		return fmt.Errorf("a VM can have at most %d disks", maxDisks)
	}
	if len(c.CDROMs) > maxCDROMs {
		return fmt.Errorf("a VM can have at most %d CD drives", maxCDROMs)
	}
	boot := map[int]bool{}
	checkBoot := func(n int) error {
		if n < 0 || n > 64 {
			return errors.New("invalid boot order")
		}
		if n > 0 {
			if boot[n] {
				return errors.New("two devices have the same boot order")
			}
			boot[n] = true
		}
		return nil
	}
	sata := 0
	files := map[string]bool{}
	for _, d := range c.Disks {
		if !diskPattern.MatchString(d.File) || d.File == nvramFile {
			return errors.New("invalid disk file name " + d.File)
		}
		if files[d.File] {
			return errors.New("the disk " + d.File + " is attached twice")
		}
		files[d.File] = true
		if !c.busAllowed(d.Bus, false) {
			return errors.New("disk bus " + d.Bus + " is not available for " + c.Arch)
		}
		if d.Bus == BusSATA {
			sata++
		}
		if err := checkBoot(d.Boot); err != nil {
			return err
		}
	}
	for _, cd := range c.CDROMs {
		if !c.busAllowed(cd.Bus, true) {
			return errors.New("CD drive bus " + cd.Bus + " is not available for " + c.Arch)
		}
		if cd.Bus == BusSATA {
			sata++
		}
		if cd.VPath != "" {
			if !strings.Contains(cd.VPath, ":/") || strings.ContainsAny(cd.VPath, "\x00\n\r") {
				return errors.New("invalid disc path " + cd.VPath)
			}
			if cd.Owner == "" && !strings.HasPrefix(cd.VPath, DriversPrefix) {
				return errors.New("a disc needs the user it belongs to")
			}
		}
		if err := checkBoot(cd.Boot); err != nil {
			return err
		}
	}
	if sata > maxSATAPorts {
		return fmt.Errorf("at most %d SATA disks and CD drives fit on the controller", maxSATAPorts)
	}
	return nil
}

func (c *VMConfig) validateNetwork() error {
	n := c.Network
	if !n.Enabled {
		return nil
	}
	if n.Mode != NetNAT {
		return errors.New("network mode must be nat")
	}
	switch n.Model {
	case NICE1000e, NICVirtio:
	case NICRTL8139:
		if c.Arch != ArchX86 {
			return errors.New("the RTL8139 adapter is only available for x86_64")
		}
	default:
		return errors.New("unknown network adapter " + n.Model)
	}
	if !macPattern.MatchString(n.MAC) {
		return errors.New("invalid MAC address " + n.MAC)
	}
	if len(n.Forwards) > maxForwards {
		return fmt.Errorf("at most %d port forwards", maxForwards)
	}
	seen := map[string]bool{}
	for _, f := range n.Forwards {
		if f.Proto != "tcp" && f.Proto != "udp" {
			return errors.New("port forward protocol must be tcp or udp")
		}
		if f.Bind != BindLocal && f.Bind != BindAll {
			return errors.New("a port forward listens on 127.0.0.1 or 0.0.0.0")
		}
		if f.HostPort < 1 || f.HostPort > 65535 || f.GuestPort < 1 || f.GuestPort > 65535 {
			return errors.New("ports must be between 1 and 65535")
		}
		if utf8.RuneCountInString(f.Name) > 32 {
			return errors.New("a port forward name is at most 32 characters")
		}
		key := fmt.Sprintf("%s/%d", f.Proto, f.HostPort)
		if seen[key] {
			return fmt.Errorf("host port %d (%s) is forwarded twice", f.HostPort, f.Proto)
		}
		seen[key] = true
	}
	return nil
}

// Clone returns a deep copy. Lists are never nil, so copies compare and
// serialise the same whether a list was empty or missing.
func (c *VMConfig) Clone() *VMConfig {
	n := *c
	n.Disks = append(make([]DiskConfig, 0, len(c.Disks)), c.Disks...)
	n.CDROMs = append(make([]CDROMConfig, 0, len(c.CDROMs)), c.CDROMs...)
	n.Network.Forwards = append(make([]PortForward, 0, len(c.Network.Forwards)), c.Network.Forwards...)
	return &n
}

// randomHex returns n random bytes as hex.
func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("qemu: no randomness: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// NewID returns a random VM id.
func NewID() string { return randomHex(4) }

// NewUUID returns a random version 4 UUID, the VM's SMBIOS identity.
func NewUUID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic("qemu: no randomness: " + err.Error())
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// NewMAC returns a random address in QEMU's locally administered range.
func NewMAC() string {
	h := randomHex(3)
	return "52:54:00:" + h[0:2] + ":" + h[2:4] + ":" + h[4:6]
}
