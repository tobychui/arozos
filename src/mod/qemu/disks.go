package qemu

/*
	disks.go

	Disk tools: add a new disk, grow one, remove one, and import an existing
	image (qcow2, raw / img, VMDK from VMware, VDI from VirtualBox, VHDX and
	VHD from Hyper-V) by converting it into a qcow2 in the VM folder.

	Imports run as a background job whose progress shows in the VM's status;
	the VM cannot start or change while one runs. An image to import must be
	self-contained: a qcow2 with a backing file or an external data file, or
	a VMDK split over several files, names other files QEMU would read too,
	so a crafted image could pull host files into the VM disk. Those are
	refused, and the format qemu-img found is passed explicitly.
*/

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// importFormats are the image formats an import accepts.
var importFormats = map[string]bool{"qcow2": true, "raw": true, "vmdk": true, "vdi": true, "vhdx": true, "vpc": true}

// offline returns the definition of a powered off VM without a running job.
func (m *Manager) offline(e *vmEntry) (*VMConfig, string, error) {
	if err := m.noJob(e); err != nil {
		return nil, "", err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.broken {
		return nil, "", errBroken
	}
	if e.state != StateOff && e.state != StateCrashed {
		return nil, "", errors.New("power off the VM to change its disks")
	}
	return e.cfg.Clone(), e.dir, nil
}

// nextDiskFile returns a free diskN.qcow2 name in the VM folder.
func nextDiskFile(cfg *VMConfig, dir string) string {
	used := map[string]bool{}
	for _, d := range cfg.Disks {
		used[d.File] = true
	}
	for i := 0; ; i++ {
		name := "disk" + strconv.Itoa(i) + ".qcow2"
		if !used[name] && !fileExists(filepath.Join(dir, name)) {
			return name
		}
	}
}

func (m *Manager) commit(e *vmEntry, dir string, cfg *VMConfig) error {
	if err := cfg.Validate(Limits{}); err != nil {
		return err
	}
	if err := saveConfig(dir, cfg); err != nil {
		return err
	}
	e.mu.Lock()
	e.cfg = cfg
	e.mu.Unlock()
	return nil
}

// AddDisk creates a new empty disk and attaches it to a powered off VM.
func (m *Manager) AddDisk(id string, sizeGiB int, bus string) (DiskConfig, error) {
	e, err := m.entry(id)
	if err != nil {
		return DiskConfig{}, err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	cfg, dir, err := m.offline(e)
	if err != nil {
		return DiskConfig{}, err
	}
	if sizeGiB < 1 || sizeGiB > maxDiskGiB {
		return DiskConfig{}, errors.New("a disk is between 1 GB and 64 TB")
	}
	d := DiskConfig{File: nextDiskFile(cfg, dir), Bus: bus}
	cfg.Disks = append(cfg.Disks, d)
	cfg.Resume = "" // the saved memory state does not know the new disk
	if err := cfg.Validate(Limits{}); err != nil {
		return DiskConfig{}, err
	}
	h := m.Host()
	if err := m.sys.CreateDisk(h.QemuImgPath, filepath.Join(dir, d.File), sizeGiB); err != nil {
		return DiskConfig{}, err
	}
	if err := m.commit(e, dir, cfg); err != nil {
		os.Remove(filepath.Join(dir, d.File))
		return DiskConfig{}, err
	}
	logger.PrintAndLog("VM", "Added disk "+d.File+" to VM "+id, nil)
	return d, nil
}

// ResizeDisk grows a disk to sizeGiB. Shrinking is refused: it would cut off
// whatever the guest keeps at the end. A running VM gets the new size at
// once; the guest still has to grow its partition and file system.
func (m *Manager) ResizeDisk(id, file string, sizeGiB int) error {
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
	cfg, dir, c, active, starting := e.cfg.Clone(), e.dir, e.qmp, e.active(), e.state == StateStarting
	e.mu.Unlock()
	if starting {
		return errors.New("the VM is starting; resize the disk in a moment")
	}
	idx := -1
	for i, d := range cfg.Disks {
		if d.File == file {
			idx = i
		}
	}
	if idx < 0 {
		return errors.New("no such disk")
	}
	if sizeGiB < 1 || sizeGiB > maxDiskGiB {
		return errors.New("a disk is between 1 GB and 64 TB")
	}
	h := m.Host()
	path := filepath.Join(dir, file)
	info, err := m.sys.DiskInfo(h.QemuImgPath, path)
	if err != nil {
		return err
	}
	size := int64(sizeGiB) << 30
	if size == info.VirtualSize {
		return nil
	}
	if size < info.VirtualSize {
		return errors.New("disks can only grow: shrinking would destroy what the guest keeps at the end of the disk")
	}
	if active && c != nil {
		// The node names of a running VM are disk<index> (argv.go).
		_, err := c.Execute("block_resize", map[string]interface{}{"node-name": "disk" + strconv.Itoa(idx), "size": size}, 30*time.Second)
		if err != nil {
			return fmt.Errorf("QEMU could not resize the disk: %v", err)
		}
		return nil
	}
	if err := m.sys.ResizeDisk(h.QemuImgPath, path, DiskFormat(file), size); err != nil {
		return err
	}
	if cfg.Resume != "" {
		// The saved memory state expects the old disk size.
		cfg.Resume = ""
		return m.commit(e, dir, cfg)
	}
	return nil
}

// RemoveDisk detaches a disk from a powered off VM, deleting its file unless keep is set.
func (m *Manager) RemoveDisk(id, file string, keep bool) error {
	e, err := m.entry(id)
	if err != nil {
		return err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	cfg, dir, err := m.offline(e)
	if err != nil {
		return err
	}
	disks := []DiskConfig{}
	for _, d := range cfg.Disks {
		if d.File != file {
			disks = append(disks, d)
		}
	}
	if len(disks) == len(cfg.Disks) {
		return errors.New("no such disk")
	}
	cfg.Disks = disks
	cfg.Resume = ""
	if err := m.commit(e, dir, cfg); err != nil {
		return err
	}
	if !keep {
		os.Remove(filepath.Join(dir, file))
	}
	logger.PrintAndLog("VM", "Removed disk "+file+" from VM "+id, nil)
	return nil
}

// ImportDisk converts an existing image (an ArozOS virtual path the actor may
// read) into a new qcow2 disk of a powered off VM, in the background. The
// first disk of a VM becomes its boot disk. start boots the VM afterwards.
func (m *Manager) ImportDisk(id, vpath, bus, actor string, start bool) (string, error) {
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
	src, err := m.resolveFile(actor, vpath)
	if err != nil {
		return "", errors.New("the image cannot be used: " + err.Error())
	}
	h := m.Host()
	info, err := m.sys.DiskInfo(h.QemuImgPath, src)
	if err != nil {
		return "", errors.New("this file is not a disk image qemu-img can read")
	}
	if !importFormats[info.Format] {
		return "", errors.New("disk images of format " + info.Format + " cannot be imported")
	}
	for _, ref := range info.References {
		if filepath.Clean(ref) != filepath.Clean(src) {
			return "", errors.New("this image refers to other files (a backing file or split extents); import a single, self-contained image")
		}
	}
	if free, _, ok := m.sys.FreeSpace(dir); ok && uint64(info.ActualSize) > free {
		return "", fmt.Errorf("not enough free space: the image needs up to %d MB", info.ActualSize>>20)
	}
	d := DiskConfig{File: nextDiskFile(cfg, dir), Bus: bus}
	probe := cfg.Clone()
	probe.Disks = append(probe.Disks, d)
	if err := probe.Validate(Limits{}); err != nil {
		return "", err
	}
	job := newJob(JobImportDisk, d.File, "")
	logger.PrintAndLog("VM", "Importing "+vpath+" ("+info.Format+") into VM "+id+" as "+d.File, nil)
	dst := filepath.Join(dir, d.File)
	m.startJob(job, []*vmEntry{e}, func(progress func(float64)) error {
		if err := m.sys.ConvertImage(h.QemuImgPath, src, info.Format, dst, OutQcow2, progress); err != nil {
			return err
		}
		e.mu.Lock()
		cfg := e.cfg.Clone()
		e.mu.Unlock()
		if len(cfg.Disks) == 0 {
			// An imported system disk boots first.
			d.Boot = 1
			for i := range cfg.CDROMs {
				if cfg.CDROMs[i].Boot > 0 {
					cfg.CDROMs[i].Boot = 2
				}
			}
		}
		cfg.Disks = append(cfg.Disks, d)
		cfg.Resume = "" // the saved memory state does not know the new disk
		return m.commit(e, dir, cfg)
	}, func(err error) {
		if err != nil {
			os.Remove(dst)
			logger.PrintAndLog("VM", "Import into VM "+id+" failed", err)
			return
		}
		logger.PrintAndLog("VM", "Imported "+vpath+" into VM "+id, nil)
		if start {
			if err := m.Start(id, false); err != nil {
				job.fail("imported, but the VM did not start: " + err.Error())
			}
		}
	})
	return d.File, nil
}
