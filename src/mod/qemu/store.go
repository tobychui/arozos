package qemu

/*
	store.go

	VM libraries and VM folders on disk.

	A library is a folder holding VMs, one subfolder "vm-<id>" each with its
	vm.json. The default library is <BaseDir>/machines; admins can add
	folders on other local drives (a Raspberry Pi keeps its system folder on
	the SD card). The extra libraries are listed in <BaseDir>/libraries.json.
*/

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// Library is a folder that holds VMs.
type Library struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Path    string `json:"path"`
	VPath   string `json:"vpath,omitempty"`
	Owner   string `json:"owner,omitempty"`
	Default bool   `json:"default,omitempty"`
}

// LibraryStatus is a library with its free space and VM count.
type LibraryStatus struct {
	Library
	Free  uint64 `json:"free"`
	Total uint64 `json:"total"`
	VMs   int    `json:"vms"`
}

const defaultLibrary = "default"

func (m *Manager) librariesFile() string { return filepath.Join(m.base, "libraries.json") }

func (m *Manager) loadLibraries() error {
	m.libs = []Library{{ID: defaultLibrary, Name: "Default", Path: filepath.Join(m.base, "machines"), Default: true}}
	b, err := os.ReadFile(m.librariesFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var extra []Library
	if err := decodeStrict(b, &extra); err != nil {
		return errors.New("libraries.json is damaged: " + err.Error())
	}
	for _, l := range extra {
		if l.ID == defaultLibrary || !idPattern.MatchString(l.ID) || !filepath.IsAbs(l.Path) {
			continue
		}
		l.Default = false
		m.libs = append(m.libs, l)
	}
	return nil
}

func (m *Manager) saveLibraries() error {
	extra := []Library{}
	for _, l := range m.libs {
		if !l.Default {
			extra = append(extra, l)
		}
	}
	return writeJSONFile(m.librariesFile(), extra, 0640)
}

func (m *Manager) library(id string) (Library, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == "" {
		id = defaultLibrary
	}
	for _, l := range m.libs {
		if l.ID == id {
			return l, true
		}
	}
	return Library{}, false
}

// scanLibrary registers the VMs found in a library folder.
func (m *Manager) scanLibrary(lib Library) {
	entries, err := os.ReadDir(lib.Path)
	if err != nil {
		logger.PrintAndLog("VM", "Cannot read VM library "+lib.Path, err)
		return
	}
	for _, d := range entries {
		if d.IsDir() && strings.HasPrefix(d.Name(), partialPrefix) {
			// Left by a clone or import that ArozOS stopped in the middle of.
			id := strings.TrimPrefix(d.Name(), partialPrefix)
			m.mu.Lock()
			_, building := m.vms[id]
			m.mu.Unlock()
			if !building {
				logger.PrintAndLog("VM", "Removing the unfinished VM folder "+d.Name()+" in "+lib.Path, nil)
				os.RemoveAll(filepath.Join(lib.Path, d.Name()))
			}
			continue
		}
		if !d.IsDir() || !strings.HasPrefix(d.Name(), "vm-") {
			continue
		}
		dir := filepath.Join(lib.Path, d.Name())
		if leftovers, _ := filepath.Glob(filepath.Join(dir, ".export-*")); len(leftovers) > 0 {
			for _, l := range leftovers {
				os.RemoveAll(l)
			}
		}
		cfg, err := loadConfig(dir)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				logger.PrintAndLog("VM", "Skipping VM folder "+dir, err)
			}
			continue
		}
		if "vm-"+cfg.ID != d.Name() {
			logger.PrintAndLog("VM", "Skipping VM folder "+dir+": its id does not match the folder name", nil)
			continue
		}
		m.mu.Lock()
		if _, dup := m.vms[cfg.ID]; dup {
			m.mu.Unlock()
			logger.PrintAndLog("VM", "Skipping VM folder "+dir+": a VM with the same id is already loaded", nil)
			continue
		}
		m.vms[cfg.ID] = &vmEntry{id: cfg.ID, cfg: cfg, dir: dir, lib: lib.ID, state: StateOff}
		m.mu.Unlock()
	}
}

func loadConfig(dir string) (*VMConfig, error) {
	b, err := os.ReadFile(filepath.Join(dir, configFile))
	if err != nil {
		return nil, err
	}
	var cfg VMConfig
	if err := decodeStrict(b, &cfg); err != nil {
		return nil, err
	}
	if err := cfg.Validate(Limits{}); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func saveConfig(dir string, cfg *VMConfig) error {
	return writeJSONFile(filepath.Join(dir, configFile), cfg, 0640)
}

// Libraries lists the VM libraries with their free space.
func (m *Manager) Libraries() []LibraryStatus {
	m.mu.Lock()
	libs := append([]Library(nil), m.libs...)
	count := map[string]int{}
	for _, e := range m.vms {
		count[e.lib]++
	}
	m.mu.Unlock()
	out := []LibraryStatus{}
	for _, l := range libs {
		s := LibraryStatus{Library: l, VMs: count[l.ID]}
		s.Free, s.Total, _ = m.sys.FreeSpace(l.Path)
		out = append(out, s)
	}
	return out
}

// AddLibrary adds a folder (an ArozOS virtual path the admin may write) as a VM library.
func (m *Manager) AddLibrary(name, vpath, owner string) (Library, error) {
	if err := validateName(name); err != nil {
		return Library{}, err
	}
	if m.opts.ResolveFolder == nil {
		return Library{}, errors.New("folders cannot be resolved")
	}
	p, err := m.opts.ResolveFolder(owner, vpath)
	if err != nil {
		return Library{}, err
	}
	p = filepath.Clean(p)
	if strings.ContainsAny(p, ",\n\r") {
		return Library{}, errors.New("the folder path must not contain commas or line breaks")
	}
	m.mu.Lock()
	for _, l := range m.libs {
		if l.Path == p {
			m.mu.Unlock()
			return Library{}, errors.New("this folder is already a VM library")
		}
		if strings.HasPrefix(p+string(filepath.Separator), l.Path+string(filepath.Separator)) ||
			strings.HasPrefix(l.Path+string(filepath.Separator), p+string(filepath.Separator)) {
			m.mu.Unlock()
			return Library{}, errors.New("this folder is inside another VM library, or holds one")
		}
	}
	lib := Library{ID: NewID(), Name: name, Path: p, VPath: vpath, Owner: owner}
	m.libs = append(m.libs, lib)
	err = m.saveLibraries()
	if err != nil {
		m.libs = m.libs[:len(m.libs)-1]
	}
	m.mu.Unlock()
	if err != nil {
		return Library{}, err
	}
	m.scanLibrary(lib)
	return lib, nil
}

// RemoveLibrary forgets an empty library. Its folder stays on disk.
func (m *Manager) RemoveLibrary(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == defaultLibrary {
		return errors.New("the default library cannot be removed")
	}
	for _, e := range m.vms {
		if e.lib == id {
			return errors.New("move or delete the VMs in this library first")
		}
	}
	for i, l := range m.libs {
		if l.ID == id {
			m.libs = append(m.libs[:i], m.libs[i+1:]...)
			if err := m.saveLibraries(); err != nil {
				m.libs = append(m.libs[:i], append([]Library{l}, m.libs[i:]...)...)
				return err
			}
			return nil
		}
	}
	return errors.New("no such library")
}

// CreateRequest is what the new VM wizard sends. Zero values take the preset's choice.
type CreateRequest struct {
	Name        string        `json:"name"`
	Description string        `json:"description"`
	OSType      string        `json:"osType"`
	Library     string        `json:"library"`
	Cores       int           `json:"cores"`
	MemoryMiB   int           `json:"memoryMiB"`
	DiskGiB     int           `json:"diskGiB"` // 0: preset size, -1: no disk
	ISO         string        `json:"iso"`     // virtual path of the installation disc
	Firmware    string        `json:"firmware"`
	SecureBoot  *bool         `json:"secureBoot"`
	TPM         *bool         `json:"tpm"`
	DiskBus     string        `json:"diskBus"`
	NetModel    string        `json:"netModel"`
	Display     string        `json:"display"`
	Forwards    []PortForward `json:"forwards"`
	Autostart   bool          `json:"autostart"`
	DriverDisc  string        `json:"driverDisc"` // a disc from the drivers folder for a second CD drive
}

const maxDiskGiB = 64 * 1024

// Create makes a VM folder with its definition, a new disk and UEFI variables.
func (m *Manager) Create(req CreateRequest, actor string) (*VMConfig, error) {
	h := m.Host()
	if p := h.firstError(); p != nil {
		return nil, errors.New(p.Message)
	}
	preset, ok := FindPreset(req.OSType, h.Arch)
	if !ok {
		return nil, errors.New("unknown OS type " + req.OSType + " for this host")
	}
	cfg := preset.NewConfig()
	cfg.UUID, cfg.Name, cfg.Description = NewUUID(), strings.TrimSpace(req.Name), req.Description
	cfg.CreatedBy, cfg.CreatedAt, cfg.Autostart = actor, time.Now().Unix(), req.Autostart
	cfg.Network.MAC = NewMAC()
	if h.Machine != "" {
		// Pin the machine version so the guest sees the same hardware after QEMU updates.
		cfg.Machine = h.Machine
	}
	if req.Cores > 0 {
		cfg.CPU.Cores = req.Cores
	}
	if req.MemoryMiB > 0 {
		cfg.MemoryMiB = req.MemoryMiB
	}
	if req.Firmware != "" {
		cfg.Firmware = req.Firmware
	}
	if req.SecureBoot != nil {
		cfg.SecureBoot = *req.SecureBoot
	}
	if req.TPM != nil {
		cfg.TPM = *req.TPM
	}
	if cfg.Firmware == FirmwareBIOS {
		cfg.SecureBoot = false
	}
	if req.NetModel != "" {
		cfg.Network.Model = req.NetModel
	}
	if req.Display != "" {
		cfg.Display.Adapter = req.Display
	}
	if req.Forwards != nil {
		cfg.Network.Forwards = req.Forwards
	}
	size := req.DiskGiB
	if size == 0 {
		size = preset.DiskGiB
	}
	if size > maxDiskGiB {
		return nil, errors.New("a disk can be at most 64 TB")
	}
	if size > 0 {
		bus := preset.DiskBus
		if req.DiskBus != "" {
			bus = req.DiskBus
		}
		cfg.Disks = []DiskConfig{{File: "disk0.qcow2", Bus: bus, Boot: 2}}
	} else {
		cfg.Disks = []DiskConfig{}
	}
	cfg.CDROMs = []CDROMConfig{{Bus: preset.CDBus, Boot: 1}}
	if req.ISO != "" {
		if _, err := m.resolveFile(actor, req.ISO); err != nil {
			return nil, errors.New("the installation disc cannot be used: " + err.Error())
		}
		cfg.CDROMs[0].VPath, cfg.CDROMs[0].Owner = req.ISO, actor
	}
	if req.DriverDisc != "" {
		vp := DriversPrefix + req.DriverDisc
		if _, err := m.resolveMedia("", vp); err != nil {
			return nil, err
		}
		cfg.CDROMs = append(cfg.CDROMs, CDROMConfig{VPath: vp, Bus: preset.CDBus})
	}
	if cfg.TPM && h.SwtpmPath == "" {
		return nil, errors.New("a TPM needs swtpm, which is not installed (run " + InstallCommand + ")")
	}
	var fw *Firmware
	if cfg.Firmware == FirmwareUEFI {
		var err error
		if fw, err = SelectFirmware(h.Firmware, cfg.Arch, cfg.Machine, cfg.SecureBoot); err != nil {
			return nil, err
		}
	}
	lib, ok := m.library(req.Library)
	if !ok {
		return nil, errors.New("no such VM library")
	}

	// A fresh id, unique on this host.
	m.mu.Lock()
	for {
		cfg.ID = NewID()
		if _, taken := m.vms[cfg.ID]; !taken {
			break
		}
	}
	m.mu.Unlock()
	if err := cfg.Validate(Limits{Arch: h.Arch, Cores: h.CPUThreads, MemoryMiB: h.MemoryMiB}); err != nil {
		return nil, err
	}

	dir := filepath.Join(lib.Path, "vm-"+cfg.ID)
	if err := os.Mkdir(dir, 0750); err != nil {
		return nil, err
	}
	fail := func(err error) (*VMConfig, error) {
		os.RemoveAll(dir)
		return nil, err
	}
	if err := os.Mkdir(filepath.Join(dir, "logs"), 0750); err != nil {
		return fail(err)
	}
	if size > 0 {
		if err := m.sys.CreateDisk(h.QemuImgPath, filepath.Join(dir, cfg.Disks[0].File), size); err != nil {
			return fail(err)
		}
	}
	if fw != nil {
		if err := m.sys.ConvertToQcow2(h.QemuImgPath, fw.NVRAMTemplate, filepath.Join(dir, nvramFile)); err != nil {
			return fail(err)
		}
	}
	if err := saveConfig(dir, cfg); err != nil {
		return fail(err)
	}
	m.mu.Lock()
	m.vms[cfg.ID] = &vmEntry{id: cfg.ID, cfg: cfg.Clone(), dir: dir, lib: lib.ID, state: StateOff}
	m.mu.Unlock()
	logger.PrintAndLog("VM", "Created VM "+cfg.Name+" ("+cfg.ID+") by "+actor, nil)
	return cfg, nil
}

// Update replaces a VM's definition. While it runs only the name,
// description and autostart may change.
func (m *Manager) Update(id string, next *VMConfig, actor string) error {
	e, err := m.entry(id)
	if err != nil {
		return err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	if err := m.noJob(e); err != nil {
		return err
	}
	e.mu.Lock()
	cur, dir, running := e.cfg.Clone(), e.dir, e.active() || e.state == StateStarting
	e.mu.Unlock()

	next = next.Clone()
	// Identity never changes.
	next.ID, next.UUID, next.Arch = cur.ID, cur.UUID, cur.Arch
	next.CreatedBy, next.CreatedAt, next.Machine = cur.CreatedBy, cur.CreatedAt, cur.Machine
	// The saved state of a restored snapshot is kept only while the hardware it needs stays.
	next.Resume = cur.Resume
	if hardwareKey(next) != hardwareKey(cur) {
		next.Resume = ""
	}

	live := false
	if running {
		probe := cur.Clone()
		probe.Name, probe.Description, probe.Autostart = next.Name, next.Description, next.Autostart
		probe.Network.Forwards = next.Network.Forwards
		// Discs can change too, drive by drive (not the drives themselves).
		for i := range probe.CDROMs {
			if i < len(next.CDROMs) {
				probe.CDROMs[i].VPath, probe.CDROMs[i].Owner = next.CDROMs[i].VPath, next.CDROMs[i].Owner
			}
		}
		a, _ := jsonString(probe)
		b, _ := jsonString(next)
		if a != b {
			return errors.New("power off the VM to change anything but its name, description, autostart, discs and port forwards")
		}
		live = !sameForwards(cur.Network.Forwards, next.Network.Forwards)
	}

	// Disks are added and removed by the disk tools, not here.
	if len(next.Disks) != len(cur.Disks) {
		return errors.New("disks cannot be added or removed here")
	}
	for i := range next.Disks {
		if next.Disks[i].File != cur.Disks[i].File {
			return errors.New("disk files cannot be renamed")
		}
	}
	// A new or changed disc is checked and owned by whoever sets it.
	changedDiscs := map[int]string{} // drive -> local file ("" ejects)
	for i := range next.CDROMs {
		cd := &next.CDROMs[i]
		same := i < len(cur.CDROMs) && cur.CDROMs[i].VPath == cd.VPath
		if same {
			cd.Owner = cur.CDROMs[i].Owner
			continue
		}
		cd.Owner = mediaOwner(cd.VPath, actor)
		path := ""
		if cd.VPath != "" {
			p, err := m.resolveMedia(cd.Owner, cd.VPath)
			if err != nil {
				return errors.New("the disc " + cd.VPath + " cannot be used: " + err.Error())
			}
			path = p
		}
		changedDiscs[i] = path
	}

	h := m.Host()
	if err := next.Validate(Limits{Arch: h.Arch, Cores: h.CPUThreads, MemoryMiB: h.MemoryMiB}); err != nil {
		return err
	}
	if next.TPM && !cur.TPM && h.SwtpmPath == "" {
		return errors.New("a TPM needs swtpm, which is not installed (run " + InstallCommand + ")")
	}
	if next.Firmware == FirmwareUEFI && (cur.Firmware != FirmwareUEFI || next.SecureBoot != cur.SecureBoot) {
		fw, err := SelectFirmware(h.Firmware, next.Arch, next.Machine, next.SecureBoot)
		if err != nil {
			return err
		}
		if cur.Firmware != FirmwareUEFI || !fileExists(filepath.Join(dir, nvramFile)) {
			if err := m.sys.ConvertToQcow2(h.QemuImgPath, fw.NVRAMTemplate, filepath.Join(dir, nvramFile)); err != nil {
				return err
			}
		}
	}
	if live && next.Network.Enabled {
		// Port forwards change on the running VM first; nothing is saved if that fails.
		if err := m.applyForwards(e, cur.Network.Forwards, next.Network.Forwards); err != nil {
			return err
		}
	}
	if running && len(changedDiscs) > 0 {
		e.mu.Lock()
		c := e.qmp
		e.mu.Unlock()
		if c == nil {
			return errors.New("the VM is starting; change its discs in a moment")
		}
		for i, path := range changedDiscs {
			if err := liveMedia(c, i, path); err != nil {
				// Keep what did change; the failed drive keeps its old disc.
				next.CDROMs[i] = cur.CDROMs[i]
				if serr := saveConfig(dir, next); serr == nil {
					e.mu.Lock()
					e.cfg = next
					e.mu.Unlock()
				}
				return err
			}
		}
	}
	if err := saveConfig(dir, next); err != nil {
		return err
	}
	e.mu.Lock()
	e.cfg = next
	e.mu.Unlock()
	return nil
}

// Delete removes a powered off VM. keepDisks leaves the disk images in its
// folder (the VM is no longer listed).
func (m *Manager) Delete(id string, keepDisks bool) error {
	e, err := m.entry(id)
	if err != nil {
		return err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	e.mu.Lock()
	broken := e.broken
	e.mu.Unlock()
	if broken {
		// Its files are gone already; only the list entry is left.
		m.mu.Lock()
		delete(m.vms, id)
		m.mu.Unlock()
		return nil
	}
	if err := m.noJob(e); err != nil {
		return err
	}
	e.mu.Lock()
	if e.state != StateOff && e.state != StateCrashed {
		e.mu.Unlock()
		return errors.New("power off the VM before deleting it")
	}
	dir, cfg := e.dir, e.cfg.Clone()
	e.mu.Unlock()

	if keepDisks {
		keep := map[string]bool{}
		for _, d := range cfg.Disks {
			keep[d.File] = true
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, x := range entries {
			if !keep[x.Name()] {
				if err := os.RemoveAll(filepath.Join(dir, x.Name())); err != nil {
					return err
				}
			}
		}
	} else if err := os.RemoveAll(dir); err != nil {
		return err
	}
	m.cleanRun(id)
	m.mu.Lock()
	delete(m.vms, id)
	m.mu.Unlock()
	logger.PrintAndLog("VM", "Deleted VM "+cfg.Name+" ("+id+")", nil)
	return nil
}

func jsonString(v interface{}) (string, error) {
	b, err := json.Marshal(v)
	return string(b), err
}
