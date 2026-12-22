package qemu

/*
	package.go

	A VM as one file, to move it to another server or keep it aside.

	- ArozOS bundle (.arozvm): a tar of the VM folder as it is: vm.json,
	  the disks with their internal snapshots, snapshots.json, the UEFI
	  variables and the TPM state. Nothing is lost.
	- OVA (.ova): the standard package of VirtualBox and VMware, an OVF
	  descriptor (ovf.go) and the disks as streamOptimized VMDK. It keeps the
	  hardware and the current state of the disks only.

	Both are written by background jobs while the VM is off. An import reads
	the package twice: first only the headers, to check every name and size
	and to read the small descriptor files, then the data into a partial VM
	folder (see clone.go). A package is untrusted input: only regular files
	with expected names are taken, every disk must be an image that names no
	other file, and the definition is validated like any other.
*/

import (
	"archive/tar"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// Package formats.
const (
	FormatBundle = "arozvm"
	FormatOVA    = "ova"
)

const (
	bundleMarker   = "arozvm.json"
	bundleVersion  = 1
	maxPkgEntries  = 4096
	maxPkgMetadata = 4 << 20
)

// ExportRequest asks for a powered off VM to be written as one file.
type ExportRequest struct {
	Format string `json:"format"` // FormatBundle or FormatOVA
	Folder string `json:"folder"` // virtual path of the folder to write into
}

// ImportRequest brings a VM in from a package file.
type ImportRequest struct {
	VPath   string `json:"vpath"`
	Library string `json:"library"`
	Name    string `json:"name"` // "" keeps the name in the package
	Start   bool   `json:"start"`
}

// countingWriter reports the bytes written through it.
type countingWriter struct {
	w    io.Writer
	done int64
	tell func(int64)
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.done += int64(n)
	c.tell(c.done)
	return n, err
}

// bundleFiles lists the files of a VM folder that go into a bundle, as
// slash paths relative to the folder.
func bundleFiles(cfg *VMConfig, dir string) []string {
	files := []string{configFile}
	if fileExists(filepath.Join(dir, snapshotsFile)) {
		files = append(files, snapshotsFile)
	}
	for _, d := range cfg.Disks {
		files = append(files, d.File)
	}
	if fileExists(filepath.Join(dir, nvramFile)) {
		files = append(files, nvramFile)
	}
	filepath.WalkDir(filepath.Join(dir, "tpm"), func(p string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			rel, _ := filepath.Rel(dir, p)
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	filepath.WalkDir(filepath.Join(dir, snapshotsDir), func(p string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			rel, _ := filepath.Rel(dir, p)
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	return files
}

// Export writes a powered off VM into a package file in a folder of the
// actor, in the background. It returns the virtual path of the file.
func (m *Manager) Export(id string, req ExportRequest, actor string) (string, error) {
	e, err := m.entry(id)
	if err != nil {
		return "", err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	cfg, dir, err := m.offline(e)
	if err != nil {
		return "", err
	}
	if req.Format != FormatBundle && req.Format != FormatOVA {
		return "", errors.New("unknown export format")
	}
	if m.opts.ResolveFolder == nil {
		return "", errors.New("folders cannot be resolved")
	}
	folder, err := m.opts.ResolveFolder(actor, req.Folder)
	if err != nil {
		return "", errors.New("the folder cannot be used: " + err.Error())
	}
	h := m.Host()
	var need int64
	for _, d := range cfg.Disks {
		if info, err := m.sys.DiskInfo(h.QemuImgPath, filepath.Join(dir, d.File)); err == nil {
			need += info.ActualSize
		}
	}
	if free, _, ok := m.sys.FreeSpace(folder); ok && uint64(need) > free {
		return "", fmt.Errorf("not enough free space in the folder: the VM needs up to %d MB", need>>20)
	}
	name := uniqueFile(folder, fileBase(cfg.Name, false), "."+req.Format)
	out := filepath.Join(folder, name)
	vout := strings.TrimSuffix(req.Folder, "/") + "/" + name
	job := newJob(JobExport, name, "")
	job.setResult(vout)
	logger.PrintAndLog("VM", "Exporting VM "+id+" as "+vout+" by "+actor, nil)
	m.startJob(job, []*vmEntry{e}, func(progress func(float64)) error {
		part := out + ".part"
		var err error
		if req.Format == FormatBundle {
			err = m.writeBundle(cfg, dir, part, actor, progress)
		} else {
			err = m.writeOVA(cfg, dir, part, progress)
		}
		if err == nil {
			err = os.Rename(part, out)
		}
		if err != nil {
			os.Remove(part)
		}
		return err
	}, func(err error) {
		if err != nil {
			logger.PrintAndLog("VM", "Export of VM "+id+" failed", err)
		}
	})
	return vout, nil
}

// tarFiles writes files of dir into a tar, reporting progress between from and to percent.
func tarFiles(tw *tar.Writer, dir string, names []string, extra map[string][]byte, from, to float64, progress func(float64)) error {
	var total int64
	sizes := make([]int64, len(names))
	for i, n := range names {
		st, err := os.Stat(filepath.Join(dir, filepath.FromSlash(n)))
		if err != nil {
			return err
		}
		sizes[i] = st.Size()
		total += st.Size()
	}
	now := time.Now()
	for name, data := range extra {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0640, Size: int64(len(data)), ModTime: now, Typeflag: tar.TypeReg, Format: tar.FormatPAX}); err != nil {
			return err
		}
		if _, err := tw.Write(data); err != nil {
			return err
		}
	}
	var base int64
	for i, n := range names {
		f, err := os.Open(filepath.Join(dir, filepath.FromSlash(n)))
		if err != nil {
			return err
		}
		hdr := &tar.Header{Name: n, Mode: 0640, Size: sizes[i], ModTime: now, Typeflag: tar.TypeReg, Format: tar.FormatPAX}
		if err := tw.WriteHeader(hdr); err != nil {
			f.Close()
			return err
		}
		cw := &countingWriter{w: tw, tell: func(done int64) {
			progress(from + (to-from)*float64(base+done)/float64(total+1))
		}}
		_, err = io.CopyN(cw, f, sizes[i])
		f.Close()
		if err != nil {
			return err
		}
		base += sizes[i]
	}
	return nil
}

func (m *Manager) writeBundle(cfg *VMConfig, dir, out, actor string, progress func(float64)) error {
	f, err := os.OpenFile(out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0640)
	if err != nil {
		return err
	}
	defer f.Close()
	marker, _ := json.Marshal(map[string]interface{}{"format": bundleVersion, "exportedAt": time.Now().Unix(), "exportedBy": actor})
	tw := tar.NewWriter(f)
	if err := tarFiles(tw, dir, bundleFiles(cfg, dir), map[string][]byte{bundleMarker: marker}, 0, 100, progress); err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return f.Sync()
}

func (m *Manager) writeOVA(cfg *VMConfig, dir, out string, progress func(float64)) error {
	h := m.Host()
	tmp := filepath.Join(dir, ".export-"+randomHex(4))
	if err := os.Mkdir(tmp, 0750); err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	base := fileBase(cfg.Name, true)
	disks := []ovfDisk{}
	names := []string{}
	for i, d := range cfg.Disks {
		src := filepath.Join(dir, d.File)
		info, err := m.sys.DiskInfo(h.QemuImgPath, src)
		if err != nil {
			return errors.New("cannot read " + d.File + ": " + err.Error())
		}
		name := base + "-disk" + strconv.Itoa(i+1) + ".vmdk"
		n := float64(len(cfg.Disks))
		err = m.sys.ConvertImage(h.QemuImgPath, src, DiskFormat(d.File), filepath.Join(tmp, name), OutVMDKStream, func(p float64) {
			progress((float64(i) + p/100) / n * 70)
		})
		if err != nil {
			return err
		}
		st, err := os.Stat(filepath.Join(tmp, name))
		if err != nil {
			return err
		}
		disks = append(disks, ovfDisk{File: name, Capacity: info.VirtualSize, Size: st.Size()})
		names = append(names, name)
	}
	f, err := os.OpenFile(out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0640)
	if err != nil {
		return err
	}
	defer f.Close()
	tw := tar.NewWriter(f)
	// The descriptor must come first in an OVA.
	if err := tarFiles(tw, tmp, nil, map[string][]byte{base + ".ovf": []byte(buildOVF(cfg, disks))}, 70, 70, progress); err != nil {
		return err
	}
	if err := tarFiles(tw, tmp, names, nil, 70, 100, progress); err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return f.Sync()
}

// pkgScan is what the first pass over a package found.
type pkgScan struct {
	Files   map[string]int64 // regular files and their sizes
	Meta    map[string][]byte
	OVFName string
}

// cleanPkgName returns the clean slash path of a tar entry, or "" when it is unsafe.
func cleanPkgName(name string) string {
	name = strings.TrimPrefix(name, "./")
	if name == "" || strings.ContainsAny(name, "\\\x00") || strings.HasPrefix(name, "/") {
		return ""
	}
	c := path.Clean(name)
	if c != strings.TrimSuffix(name, "/") || c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return ""
	}
	return c
}

// scanPackage reads the headers of a package and the small descriptor files in it.
func scanPackage(file string) (*pkgScan, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	s := &pkgScan{Files: map[string]int64{}, Meta: map[string][]byte{}}
	tr := tar.NewReader(f)
	for n := 0; ; n++ {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			if n == 0 {
				return nil, errors.New("this file is not a VM package (an .arozvm bundle or an .ova)")
			}
			return nil, errors.New("the package is damaged: " + err.Error())
		}
		if n >= maxPkgEntries {
			return nil, errors.New("the package holds too many files")
		}
		if hdr.Typeflag == tar.TypeDir {
			continue
		}
		name := cleanPkgName(hdr.Name)
		if name == "" {
			return nil, errors.New("the package holds an unsafe file name: " + hdr.Name)
		}
		if !hdr.FileInfo().Mode().IsRegular() {
			return nil, errors.New("the package holds a link or special file (" + name + "), which is not allowed")
		}
		if _, dup := s.Files[name]; dup {
			return nil, errors.New("the package holds " + name + " twice")
		}
		if hdr.Size < 0 {
			return nil, errors.New("the package is damaged")
		}
		s.Files[name] = hdr.Size
		small := name == configFile || name == snapshotsFile || name == bundleMarker ||
			(!strings.Contains(name, "/") && strings.HasSuffix(strings.ToLower(name), ".ovf"))
		if small {
			if hdr.Size > maxPkgMetadata {
				return nil, errors.New(name + " is too large")
			}
			b, err := io.ReadAll(io.LimitReader(tr, maxPkgMetadata))
			if err != nil {
				return nil, errors.New("the package is damaged: " + err.Error())
			}
			s.Meta[name] = b
			if strings.HasSuffix(strings.ToLower(name), ".ovf") {
				if s.OVFName != "" {
					return nil, errors.New("the package holds more than one OVF descriptor")
				}
				s.OVFName = name
			}
		}
	}
	return s, nil
}

// extractFiles copies the wanted entries of a package (package name ->
// path relative to dest) into dest, reporting the bytes copied.
func extractFiles(file string, want map[string]string, dest string, progress func(int64)) error {
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	tr := tar.NewReader(f)
	var done int64
	left := len(want)
	for left > 0 {
		hdr, err := tr.Next()
		if err == io.EOF {
			return errors.New("the package changed while it was imported")
		}
		if err != nil {
			return err
		}
		rel, ok := want[cleanPkgName(hdr.Name)]
		if !ok || hdr.Typeflag == tar.TypeDir {
			continue
		}
		left--
		target := filepath.Join(dest, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(target), 0750); err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0640)
		if err != nil {
			return err
		}
		cw := &countingWriter{w: out, tell: func(n int64) { progress(done + n) }}
		n, err := io.Copy(cw, tr)
		cerr := out.Close()
		if err == nil {
			err = cerr
		}
		if err == nil && n != hdr.Size {
			err = errors.New("the package is cut short")
		}
		if err != nil {
			return err
		}
		done += n
	}
	return nil
}

// selfContained checks that an extracted image is a disk image of an
// accepted format that names no other file.
func (m *Manager) selfContained(file string, formats map[string]bool) (DiskInfo, error) {
	h := m.Host()
	info, err := m.sys.DiskInfo(h.QemuImgPath, file)
	if err != nil {
		return info, errors.New(filepath.Base(file) + " is not a disk image qemu-img can read")
	}
	if !formats[info.Format] {
		return info, errors.New(filepath.Base(file) + " is a " + info.Format + " image, which cannot be imported")
	}
	for _, ref := range info.References {
		if filepath.Clean(ref) != filepath.Clean(file) {
			return info, errors.New(filepath.Base(file) + " refers to other files, which an import does not allow")
		}
	}
	return info, nil
}

// ImportVM brings a VM in from an ArozOS bundle or an OVA package, in the
// background. The new VM is listed at once with the import's progress.
func (m *Manager) ImportVM(req ImportRequest, actor string) (*VMConfig, []string, error) {
	h := m.Host()
	if p := h.firstError(); p != nil {
		return nil, nil, errors.New(p.Message)
	}
	src, err := m.resolveFile(actor, req.VPath)
	if err != nil {
		return nil, nil, errors.New("the file cannot be used: " + err.Error())
	}
	lib, ok := m.library(req.Library)
	if !ok {
		return nil, nil, errors.New("no such VM library")
	}
	scan, err := scanPackage(src)
	if err != nil {
		return nil, nil, err
	}
	var plan *importPlan
	switch {
	case scan.Meta[configFile] != nil:
		plan, err = m.planBundle(scan, actor)
	case scan.OVFName != "":
		plan, err = m.planOVA(scan, actor)
	default:
		err = errors.New("this file is neither an ArozOS VM bundle nor an OVA package")
	}
	if err != nil {
		return nil, nil, err
	}
	cfg := plan.cfg
	if name := strings.TrimSpace(req.Name); name != "" {
		cfg.Name = name
	}
	if err := cfg.Validate(Limits{Arch: h.Arch, Cores: h.CPUThreads, MemoryMiB: h.MemoryMiB}); err != nil {
		return nil, nil, err
	}
	if free, _, ok := m.sys.FreeSpace(lib.Path); ok && uint64(plan.need) > free {
		return nil, nil, fmt.Errorf("not enough free space in the library: the import needs about %d MB", plan.need>>20)
	}

	job := newJob(JobBuild, filepath.Base(src), "")
	e, tmp, err := m.addBuilding(cfg, lib, job)
	if err != nil {
		return nil, nil, err
	}
	logger.PrintAndLog("VM", "Importing VM "+cfg.Name+" ("+cfg.ID+") from "+req.VPath+" by "+actor, nil)
	m.startJob(job, nil, func(progress func(float64)) error {
		if err := extractFiles(src, plan.extract, tmp, func(n int64) {
			progress(plan.extractShare * float64(n) / float64(plan.bytes+1))
		}); err != nil {
			return err
		}
		if err := plan.finish(tmp, progress); err != nil {
			return err
		}
		return m.finishBuilding(e, cfg, tmp, lib)
	}, func(err error) {
		if err != nil {
			m.failBuilding(e, tmp)
			logger.PrintAndLog("VM", "Import of VM "+cfg.ID+" failed", err)
			return
		}
		logger.PrintAndLog("VM", "Imported VM "+cfg.Name+" ("+cfg.ID+")", nil)
		if req.Start {
			if err := m.Start(cfg.ID, false); err != nil {
				job.fail("imported, but the VM did not start: " + err.Error())
			}
		}
	})
	return cfg.Clone(), plan.warnings, nil
}

// importPlan is a checked package, ready to extract.
type importPlan struct {
	cfg          *VMConfig
	extract      map[string]string // package name -> path in the VM folder
	bytes        int64             // bytes to extract
	extractShare float64           // percent of the progress the extraction takes
	need         int64             // free space needed
	warnings     []string
	finish       func(dir string, progress func(float64)) error
}

// identity gives an imported definition an id, UUID and MAC no loaded VM uses.
func (m *Manager) identity(cfg *VMConfig) {
	m.mu.Lock()
	uuids, macs := map[string]bool{}, map[string]bool{}
	for _, o := range m.vms {
		o.mu.Lock()
		uuids[o.cfg.UUID], macs[strings.ToLower(o.cfg.Network.MAC)] = true, true
		o.mu.Unlock()
	}
	_, taken := m.vms[cfg.ID]
	m.mu.Unlock()
	if taken || !idPattern.MatchString(cfg.ID) {
		cfg.ID = m.newID()
	}
	if uuids[cfg.UUID] || !uuidPattern.MatchString(cfg.UUID) {
		cfg.UUID = NewUUID()
	}
	if macs[strings.ToLower(cfg.Network.MAC)] || cfg.Network.MAC == "" {
		cfg.Network.MAC = NewMAC()
	}
}

// fitHost lowers CPUs and memory a VM from a bigger host asks for.
func fitHost(cfg *VMConfig, h *HostInfo) []string {
	w := []string{}
	if h.CPUThreads > 0 && cfg.CPU.Cores > h.CPUThreads {
		w = append(w, fmt.Sprintf("The VM had %d CPUs; this server has %d, so it gets %d.", cfg.CPU.Cores, h.CPUThreads, h.CPUThreads))
		cfg.CPU.Cores = h.CPUThreads
	}
	if limit := h.MemoryMiB - 1024; h.MemoryMiB > 0 && cfg.MemoryMiB > limit && limit >= minMemoryMiB {
		w = append(w, fmt.Sprintf("The VM had %d MB of memory; it gets %d MB on this server.", cfg.MemoryMiB, limit))
		cfg.MemoryMiB = limit
	}
	return w
}

func (m *Manager) planBundle(scan *pkgScan, actor string) (*importPlan, error) {
	h := m.Host()
	if b := scan.Meta[bundleMarker]; b != nil {
		var mk struct {
			Format int `json:"format"`
		}
		if json.Unmarshal(b, &mk) == nil && mk.Format > bundleVersion {
			return nil, errors.New("this bundle was made by a newer ArozOS; update ArozOS to import it")
		}
	}
	cfg := &VMConfig{}
	if err := json.Unmarshal(scan.Meta[configFile], cfg); err != nil {
		return nil, errors.New("vm.json in the bundle is damaged: " + err.Error())
	}
	if cfg.Arch != h.Arch {
		return nil, fmt.Errorf("this VM is for %s but this server is %s", cfg.Arch, h.Arch)
	}
	if cfg.Disks == nil {
		cfg.Disks = []DiskConfig{}
	}
	if cfg.CDROMs == nil {
		cfg.CDROMs = []CDROMConfig{}
	}
	if cfg.Network.Forwards == nil {
		cfg.Network.Forwards = []PortForward{}
	}
	plan := &importPlan{cfg: cfg, extract: map[string]string{}, extractShare: 95, warnings: fitHost(cfg, h)}
	disks := map[string]bool{}
	for _, d := range cfg.Disks {
		if !diskPattern.MatchString(d.File) {
			return nil, errors.New("the bundle names an invalid disk file")
		}
		if _, ok := scan.Files[d.File]; !ok {
			return nil, errors.New("the bundle lacks the disk " + d.File)
		}
		disks[d.File] = true
	}
	for name, size := range scan.Files {
		parts := strings.Split(name, "/")
		ok := false
		switch {
		case name == bundleMarker || name == configFile:
			continue // read already; vm.json is written anew
		case name == snapshotsFile || name == nvramFile || disks[name]:
			ok = true
		case len(parts) == 2 && parts[0] == "tpm":
			ok = tokenPattern.MatchString(parts[1])
		case len(parts) == 4 && parts[0] == snapshotsDir && parts[2] == "tpm":
			ok = snapTagPattern.MatchString(parts[1]) && tokenPattern.MatchString(parts[3])
		}
		if !ok {
			return nil, errors.New("the bundle holds an unexpected file: " + name)
		}
		plan.extract[name] = name
		plan.bytes += size
	}
	plan.need = plan.bytes

	m.identity(cfg)
	cfg.Autostart = false
	for i := range cfg.CDROMs {
		cd := &cfg.CDROMs[i]
		if cd.VPath == "" {
			continue
		}
		if _, err := m.resolveMedia(cd.Owner, cd.VPath); err != nil {
			plan.warnings = append(plan.warnings, "The disc "+cd.VPath+" is not on this server; its drive is empty.")
			cd.VPath, cd.Owner = "", ""
		}
	}
	if cfg.Resume != "" && scan.Meta[snapshotsFile] == nil {
		cfg.Resume = ""
	}
	if cfg.TPM && h.SwtpmPath == "" {
		return nil, errors.New("this VM has a TPM, which needs swtpm (run " + InstallCommand + ")")
	}
	plan.finish = func(dir string, progress func(float64)) error {
		for _, d := range cfg.Disks {
			if _, err := m.selfContained(filepath.Join(dir, d.File), map[string]bool{DiskFormat(d.File): true}); err != nil {
				return err
			}
		}
		if nv := filepath.Join(dir, nvramFile); fileExists(nv) {
			if _, err := m.selfContained(nv, map[string]bool{"qcow2": true}); err != nil {
				return err
			}
		}
		return nil
	}
	return plan, nil
}

func (m *Manager) planOVA(scan *pkgScan, actor string) (*importPlan, error) {
	h := m.Host()
	ovf, err := parseOVF(scan.Meta[scan.OVFName])
	if err != nil {
		return nil, err
	}
	if len(ovf.Disks) == 0 {
		return nil, errors.New("the package holds no disk")
	}
	osType := guessOVFOS(ovf.OSText)
	preset, ok := FindPreset(osType, h.Arch)
	if !ok {
		if osType == "windows10" || osType == "windows11" {
			return nil, errors.New("this is a Windows VM for x86_64 computers; it cannot run on this " + h.Arch + " server")
		}
		preset, _ = FindPreset("other", h.Arch)
	}
	cfg := preset.NewConfig()
	cfg.Name = strings.TrimSpace(ovf.Name)
	if err := validateName(cfg.Name); err != nil {
		cfg.Name = "Imported VM"
	}
	cfg.CreatedBy, cfg.CreatedAt = actor, time.Now().Unix()
	if h.Machine != "" {
		cfg.Machine = h.Machine
	}
	cfg.CPU.Cores, cfg.MemoryMiB = ovf.CPUs, ovf.MemoryMiB
	if cfg.MemoryMiB < minMemoryMiB {
		cfg.MemoryMiB = minMemoryMiB
	}
	plan := &importPlan{cfg: cfg, extract: map[string]string{}, extractShare: 50, warnings: fitHost(cfg, h)}

	// The firmware the installed system boots with comes from the package.
	switch {
	case ovf.EFI && h.UEFI:
		cfg.Firmware = FirmwareUEFI
		cfg.SecureBoot = (ovf.SecureBoot || cfg.SecureBoot) && h.SecureBoot
	case ovf.EFI:
		return nil, errors.New("this VM boots with UEFI, but no UEFI firmware is installed (run " + InstallCommand + ")")
	case cfg.Arch == ArchARM64:
		cfg.Firmware = FirmwareUEFI // ARM64 VMs always boot UEFI
	default:
		cfg.Firmware, cfg.SecureBoot = FirmwareBIOS, false
	}
	if cfg.Firmware == FirmwareBIOS || h.SwtpmPath == "" {
		cfg.TPM = false
	}
	// Installed systems keep the controller they were installed with in
	// mind: Windows has no VirtIO driver unless it was added.
	bus := preset.DiskBus
	if strings.HasPrefix(osType, "windows") {
		bus = BusSATA
	}
	cfg.Disks = []DiskConfig{}
	for i, d := range ovf.Disks {
		size, ok := scan.Files[d.File]
		if !ok {
			return nil, errors.New("the package lacks the disk file " + d.File)
		}
		disk := DiskConfig{File: "disk" + strconv.Itoa(i) + ".qcow2", Bus: bus}
		if i == 0 {
			disk.Boot = 1
		}
		cfg.Disks = append(cfg.Disks, disk)
		plan.extract[d.File] = "import-" + strconv.Itoa(i) + ".img"
		plan.bytes += size
	}
	cfg.CDROMs = []CDROMConfig{{Bus: preset.CDBus, Boot: 2}}
	cfg.Network.Enabled = ovf.Network
	cfg.Network.Forwards = []PortForward{}
	m.identity(cfg)
	// The extracted files and the converted disks; streamOptimized VMDKs are compressed.
	plan.need = plan.bytes * 3

	plan.finish = func(dir string, progress func(float64)) error {
		for i, d := range cfg.Disks {
			tmp := filepath.Join(dir, "import-"+strconv.Itoa(i)+".img")
			info, err := m.selfContained(tmp, importFormats)
			if err != nil {
				return err
			}
			n := float64(len(cfg.Disks))
			err = m.sys.ConvertImage(h.QemuImgPath, tmp, info.Format, filepath.Join(dir, d.File), OutQcow2, func(p float64) {
				progress(50 + (float64(i)+p/100)/n*45)
			})
			os.Remove(tmp)
			if err != nil {
				return err
			}
		}
		if cfg.Firmware == FirmwareUEFI {
			fw, err := SelectFirmware(h.Firmware, cfg.Arch, cfg.Machine, cfg.SecureBoot)
			if err != nil {
				return err
			}
			if err := m.sys.ConvertToQcow2(h.QemuImgPath, fw.NVRAMTemplate, filepath.Join(dir, nvramFile)); err != nil {
				return err
			}
		}
		return nil
	}
	return plan, nil
}
