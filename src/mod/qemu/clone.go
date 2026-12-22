package qemu

/*
	clone.go

	Full clones: a new VM with copies of the disks, the UEFI variables and the
	TPM state of a powered off VM, written in the background. The copy gets a
	new id, SMBIOS UUID and MAC address, no port forwards (two VMs cannot hold
	the same host port) and no snapshots (qemu-img convert copies the current
	state only).

	New VMs that take a while to write (clones, imports) are built in a
	".partial-<id>" folder of their library and renamed to "vm-<id>" when
	done, so an interrupted job never leaves a half VM behind: the next boot
	removes partial folders (scanLibrary).
*/

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"imuslab.com/arozos/mod/info/logger"
)

const partialPrefix = ".partial-"

// CloneRequest asks for a full copy of a powered off VM.
type CloneRequest struct {
	Name    string `json:"name"`
	Library string `json:"library"` // "" keeps the library of the source
}

// newID returns an id no loaded VM uses.
func (m *Manager) newID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	for {
		id := NewID()
		if _, taken := m.vms[id]; !taken {
			return id
		}
	}
}

// copyName is the default name of a copy: "<name> (copy)", within the name limit.
func copyName(name string) string {
	suffix := " (copy)"
	for utf8.RuneCountInString(name+suffix) > maxNameRunes {
		_, size := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-size]
	}
	return strings.TrimSpace(name) + suffix
}

// addBuilding registers a VM that a job is still writing into a partial folder.
func (m *Manager) addBuilding(cfg *VMConfig, lib Library, job *Job) (*vmEntry, string, error) {
	tmp := filepath.Join(lib.Path, partialPrefix+cfg.ID)
	if err := os.MkdirAll(filepath.Join(tmp, "logs"), 0750); err != nil {
		return nil, "", err
	}
	e := &vmEntry{id: cfg.ID, cfg: cfg.Clone(), dir: tmp, lib: lib.ID, state: StateOff, job: job}
	m.mu.Lock()
	m.vms[cfg.ID] = e
	m.mu.Unlock()
	return e, tmp, nil
}

// finishBuilding saves the definition and moves the partial folder to its final name.
func (m *Manager) finishBuilding(e *vmEntry, cfg *VMConfig, tmp string, lib Library) error {
	if err := saveConfig(tmp, cfg); err != nil {
		return err
	}
	final := filepath.Join(lib.Path, "vm-"+cfg.ID)
	if err := os.Rename(tmp, final); err != nil {
		return err
	}
	e.mu.Lock()
	e.dir, e.cfg = final, cfg.Clone()
	e.mu.Unlock()
	return nil
}

// failBuilding removes what a failed clone or import wrote. The VM stays
// listed with the job's error until it is deleted, so the admin sees why.
func (m *Manager) failBuilding(e *vmEntry, tmp string) {
	os.RemoveAll(tmp)
	e.mu.Lock()
	e.broken = true
	e.mu.Unlock()
}

// Clone copies a powered off VM into a new one, in the background. The new
// VM is listed at once with the copy's progress.
func (m *Manager) Clone(id string, req CloneRequest, actor string) (*VMConfig, error) {
	src, err := m.entry(id)
	if err != nil {
		return nil, err
	}
	src.opMu.Lock()
	defer src.opMu.Unlock()
	cfg, dir, err := m.offline(src)
	if err != nil {
		return nil, err
	}
	h := m.Host()
	if p := h.firstError(); p != nil {
		return nil, errors.New(p.Message)
	}
	libID := req.Library
	if libID == "" {
		src.mu.Lock()
		libID = src.lib
		src.mu.Unlock()
	}
	lib, ok := m.library(libID)
	if !ok {
		return nil, errors.New("no such VM library")
	}

	n := cfg.Clone()
	n.Name = strings.TrimSpace(req.Name)
	if n.Name == "" {
		n.Name = copyName(cfg.Name)
	}
	n.UUID, n.Network.MAC = NewUUID(), NewMAC()
	n.CreatedBy, n.CreatedAt, n.Autostart, n.Resume = actor, time.Now().Unix(), false, ""
	n.Network.Forwards = []PortForward{}
	// Raw disks are copied as qcow2, under a name that says so.
	used := map[string]bool{}
	for _, d := range cfg.Disks {
		used[d.File] = true
	}
	for i := range n.Disks {
		if f := n.Disks[i].File; DiskFormat(f) != "qcow2" {
			base := strings.TrimSuffix(f, filepath.Ext(f))
			name := base + ".qcow2"
			for k := 2; used[name]; k++ {
				name = base + "-" + strconv.Itoa(k) + ".qcow2"
			}
			used[name] = true
			n.Disks[i].File = name
		}
	}
	n.ID = m.newID()
	if err := n.Validate(Limits{}); err != nil {
		return nil, err
	}

	sizes := make([]int64, len(cfg.Disks))
	var total int64
	for i, d := range cfg.Disks {
		info, err := m.sys.DiskInfo(h.QemuImgPath, filepath.Join(dir, d.File))
		if err != nil {
			return nil, errors.New("cannot read " + d.File + ": " + err.Error())
		}
		sizes[i] = info.ActualSize
		if sizes[i] < 1 {
			sizes[i] = 1
		}
		total += sizes[i]
	}
	if free, _, ok := m.sys.FreeSpace(lib.Path); ok && uint64(total) > free {
		return nil, errors.New("not enough free space in the library for a copy of the disks")
	}

	build := newJob(JobBuild, "", cfg.Name)
	ne, tmp, err := m.addBuilding(n, lib, build)
	if err != nil {
		return nil, err
	}
	logger.PrintAndLog("VM", "Cloning VM "+cfg.Name+" ("+id+") as "+n.Name+" ("+n.ID+") by "+actor, nil)
	m.startJob(newJob(JobClone, "", n.Name), []*vmEntry{src}, func(progress func(float64)) error {
		report := func(p float64) {
			progress(p)
			build.progress(p)
		}
		var done int64
		for i, d := range cfg.Disks {
			sz := sizes[i]
			err := m.sys.ConvertImage(h.QemuImgPath, filepath.Join(dir, d.File), DiskFormat(d.File), filepath.Join(tmp, n.Disks[i].File), OutQcow2, func(p float64) {
				report((float64(done) + p/100*float64(sz)) / float64(total+1) * 95)
			})
			if err != nil {
				return err
			}
			done += sz
		}
		if nv := filepath.Join(dir, nvramFile); fileExists(nv) {
			if err := m.sys.ConvertImage(h.QemuImgPath, nv, "qcow2", filepath.Join(tmp, nvramFile), OutQcow2, func(float64) {}); err != nil {
				return err
			}
		}
		if err := copyTree(filepath.Join(dir, "tpm"), filepath.Join(tmp, "tpm")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("could not copy the TPM state: " + err.Error())
		}
		return m.finishBuilding(ne, n, tmp, lib)
	}, func(err error) {
		build.finish(err)
		if err != nil {
			m.failBuilding(ne, tmp)
			logger.PrintAndLog("VM", "Cloning VM "+id+" failed", err)
			return
		}
		logger.PrintAndLog("VM", "Cloned VM "+id+" as "+n.ID, nil)
	})
	return n, nil
}

// fileBase turns a VM name into a file name: letters, digits and . _ - ( ) and spaces.
func fileBase(name string, asciiOnly bool) string {
	var b strings.Builder
	for _, r := range name {
		ok := unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune(" ._-()", r)
		if asciiOnly && r > 127 {
			ok = false
		}
		if ok {
			b.WriteRune(r)
		} else {
			b.WriteRune('_')
		}
	}
	s := strings.TrimSpace(strings.Trim(b.String(), ". "))
	for utf8.RuneCountInString(s) > 80 {
		_, size := utf8.DecodeLastRuneInString(s)
		s = s[:len(s)-size]
	}
	if s == "" {
		s = "vm"
	}
	return s
}

// uniqueFile returns base+ext, or base (2)+ext and so on, free in folder.
func uniqueFile(folder, base, ext string) string {
	name := base + ext
	for k := 2; ; k++ {
		_, err1 := os.Stat(filepath.Join(folder, name))
		_, err2 := os.Stat(filepath.Join(folder, name+".part"))
		if errors.Is(err1, os.ErrNotExist) && errors.Is(err2, os.ErrNotExist) {
			return name
		}
		name = base + " (" + strconv.Itoa(k) + ")" + ext
	}
}
