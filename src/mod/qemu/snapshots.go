package qemu

/*
	snapshots.go

	VM snapshots, kept inside the qcow2 images as internal snapshots so a VM
	folder stays one self-contained folder.

	- Taken while the VM is off, a snapshot holds the disks: qemu-img
	  snapshot -c on every disk and on the UEFI variables.
	- Taken while it runs, it also holds the memory and device state (QMP
	  snapshot-save, written into the first image), so restoring it puts the
	  VM back where it was, running.

	Every snapshot is tagged s-<8 hex> in each image. Its name, the VM
	definition of the moment and its list of images are kept in
	snapshots.json; the TPM state, a folder of swtpm files, is copied to
	snapshots/<tag>/tpm. A live snapshot restored while the VM is off sets
	VMConfig.Resume: the next start begins paused (-S) and loads the
	snapshot over QMP before the guest runs (loadSaved).
	Memory only fits the hardware it came from, so a live snapshot is only
	loaded into a VM whose hardware (hardwareKey) is unchanged.
*/

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"imuslab.com/arozos/mod/info/logger"
)

// Snapshot is one saved state of a VM.
type Snapshot struct {
	Tag         string    `json:"tag"`
	Name        string    `json:"name"`
	Description string    `json:"description,omitempty"`
	CreatedAt   int64     `json:"createdAt"`
	CreatedBy   string    `json:"createdBy"`
	Live        bool      `json:"live"`              // holds memory: restores into a running VM
	Images      []string  `json:"images"`            // the images holding the tag (disks, nvram.qcow2)
	VMState     string    `json:"vmState,omitempty"` // the image holding the memory
	Hardware    string    `json:"hardware"`          // hardwareKey of the VM when taken
	Config      *VMConfig `json:"config"`            // the definition when taken
}

// SnapshotView is a snapshot as the snapshot list shows it.
type SnapshotView struct {
	Snapshot
	MemoryBytes int64    `json:"memoryBytes"`
	Missing     []string `json:"missing"`     // images that no longer hold it (a removed disk)
	Restorable  bool     `json:"restorable"`  // every image still holds it
	LiveRestore bool     `json:"liveRestore"` // can be restored while the VM runs
	Resumes     bool     `json:"resumes"`     // the next start continues from it
}

const (
	snapshotsFile    = "snapshots.json"
	snapshotsDir     = "snapshots"
	maxSnapshots     = 50
	maxSnapNameRunes = 80
	snapshotTimeout  = 60 * time.Minute
)

var snapTagPattern = regexp.MustCompile(`^s-[0-9a-f]{8}$`)

// hardwareKey sums up what a saved memory state depends on: the machine,
// CPU, memory, firmware and the devices. Name, ports and discs do not count.
func hardwareKey(c *VMConfig) string {
	type disk struct{ File, Bus string }
	k := struct {
		Arch, Machine, Firmware string
		CPU                     CPUConfig
		Memory                  int
		SecureBoot, TPM, HyperV bool
		Display                 DisplayConfig
		Disks                   []disk
		CDs                     []string
		Net                     bool
		NIC                     string
	}{Arch: c.Arch, Machine: c.Machine, Firmware: c.Firmware, CPU: c.CPU, Memory: c.MemoryMiB,
		SecureBoot: c.SecureBoot, TPM: c.TPM, HyperV: c.HyperV, Display: c.Display,
		Disks: []disk{}, CDs: []string{}, Net: c.Network.Enabled}
	if c.Network.Enabled {
		k.NIC = c.Network.Model
	}
	for _, d := range c.Disks {
		k.Disks = append(k.Disks, disk{d.File, d.Bus})
	}
	for _, cd := range c.CDROMs {
		k.CDs = append(k.CDs, cd.Bus)
	}
	b, _ := json.Marshal(k)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// imageNodes maps the image files of a running VM to their QEMU node names (argv.go).
func imageNodes(c *VMConfig) map[string]string {
	n := map[string]string{}
	for i, d := range c.Disks {
		n[d.File] = "disk" + strconv.Itoa(i)
	}
	if c.Firmware == FirmwareUEFI {
		n[nvramFile] = "fw-vars"
	}
	return n
}

func validImage(name string) bool { return name == nvramFile || diskPattern.MatchString(name) }

func loadSnapshots(dir string) ([]Snapshot, error) {
	b, err := os.ReadFile(filepath.Join(dir, snapshotsFile))
	if errors.Is(err, os.ErrNotExist) {
		return []Snapshot{}, nil
	}
	if err != nil {
		return nil, err
	}
	var list []Snapshot
	if err := json.Unmarshal(b, &list); err != nil {
		return nil, errors.New("snapshots.json is damaged: " + err.Error())
	}
	out := []Snapshot{}
	for _, s := range list {
		ok := snapTagPattern.MatchString(s.Tag) && s.Config != nil && len(s.Images) > 0 &&
			(s.VMState == "" || validImage(s.VMState))
		for _, img := range s.Images {
			ok = ok && validImage(img)
		}
		if ok {
			out = append(out, s)
		}
	}
	return out, nil
}

func saveSnapshots(dir string, list []Snapshot) error {
	return writeJSONFile(filepath.Join(dir, snapshotsFile), list, 0640)
}

func findSnapshot(list []Snapshot, tag string) *Snapshot {
	for i := range list {
		if list[i].Tag == tag {
			return &list[i]
		}
	}
	return nil
}

func checkSnapshotName(name, desc string) error {
	if name == "" || utf8.RuneCountInString(name) > maxSnapNameRunes {
		return fmt.Errorf("a snapshot name has 1 to %d characters", maxSnapNameRunes)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return errors.New("the snapshot name contains control characters")
		}
	}
	if utf8.RuneCountInString(desc) > maxDescRunes {
		return fmt.Errorf("the description is longer than %d characters", maxDescRunes)
	}
	return nil
}

// imageTags reads which snapshot tags each image holds; an unreadable image holds none.
func (m *Manager) imageTags(dir string, images []string) map[string]map[string]ImageSnapshot {
	h := m.Host()
	out := map[string]map[string]ImageSnapshot{}
	for _, img := range images {
		if _, done := out[img]; done {
			continue
		}
		out[img] = map[string]ImageSnapshot{}
		info, err := m.sys.DiskInfo(h.QemuImgPath, filepath.Join(dir, img))
		if err != nil {
			continue
		}
		for _, s := range info.Snapshots {
			out[img][s.Tag] = s
		}
	}
	return out
}

// Snapshots lists the snapshots of a VM, oldest first.
func (m *Manager) Snapshots(id string) ([]SnapshotView, error) {
	e, err := m.entry(id)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	cfg, dir := e.cfg.Clone(), e.dir
	e.mu.Unlock()
	list, err := loadSnapshots(dir)
	if err != nil {
		return nil, err
	}
	all := []string{}
	for _, s := range list {
		all = append(all, s.Images...)
	}
	tags := m.imageTags(dir, all)
	cur := hardwareKey(cfg)
	out := []SnapshotView{}
	for _, s := range list {
		v := SnapshotView{Snapshot: s, Missing: []string{}}
		for _, img := range s.Images {
			if _, ok := tags[img][s.Tag]; !ok {
				v.Missing = append(v.Missing, img)
			}
		}
		if s.VMState != "" {
			v.MemoryBytes = tags[s.VMState][s.Tag].VMStateSize
		}
		v.Restorable = len(v.Missing) == 0
		v.LiveRestore = v.Restorable && s.Live && s.Hardware == cur
		v.Resumes = cfg.Resume == s.Tag
		out = append(out, v)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out, nil
}

// TakeSnapshot saves the state of a VM in the background: the disks of a
// powered off VM, or the disks and memory of a running one. The snapshot is
// listed once its job is done.
func (m *Manager) TakeSnapshot(id, name, desc, actor string) (Snapshot, error) {
	e, err := m.entry(id)
	if err != nil {
		return Snapshot{}, err
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()
	if err := m.noJob(e); err != nil {
		return Snapshot{}, err
	}
	name, desc = strings.TrimSpace(name), strings.TrimSpace(desc)
	if err := checkSnapshotName(name, desc); err != nil {
		return Snapshot{}, err
	}
	e.mu.Lock()
	cfg, dir, state, c := e.cfg.Clone(), e.dir, e.state, e.qmp
	e.mu.Unlock()
	live := false
	switch state {
	case StateOff, StateCrashed:
	case StateRunning, StatePaused:
		if c == nil {
			return Snapshot{}, errors.New("the VM control connection is not ready yet")
		}
		live = true
	default:
		return Snapshot{}, errors.New("wait until the VM has started or stopped, then take the snapshot")
	}
	for _, d := range cfg.Disks {
		if DiskFormat(d.File) != "qcow2" {
			return Snapshot{}, errors.New("snapshots need qcow2 disks, and " + d.File + " is a raw image")
		}
	}
	list, err := loadSnapshots(dir)
	if err != nil {
		return Snapshot{}, err
	}
	if len(list) >= maxSnapshots {
		return Snapshot{}, fmt.Errorf("a VM keeps at most %d snapshots; delete an old one first", maxSnapshots)
	}
	images := []string{}
	for _, d := range cfg.Disks {
		images = append(images, d.File)
	}
	if cfg.Firmware == FirmwareUEFI && fileExists(filepath.Join(dir, nvramFile)) {
		images = append(images, nvramFile)
	}
	if len(images) == 0 {
		return Snapshot{}, errors.New("this VM has no disk to keep a snapshot in")
	}
	snap := Snapshot{Name: name, Description: desc, CreatedAt: time.Now().Unix(), CreatedBy: actor,
		Live: live, Images: images, Hardware: hardwareKey(cfg), Config: cfg}
	for snap.Tag == "" || findSnapshot(list, snap.Tag) != nil {
		snap.Tag = "s-" + randomHex(4)
	}
	if live {
		snap.VMState = images[0]
	}
	h := m.Host()
	m.startJob(newJob(JobSnapshot, "", name), []*vmEntry{e}, func(progress func(float64)) error {
		if live {
			nodes := imageNodes(cfg)
			devices := []string{}
			for _, img := range images {
				devices = append(devices, nodes[img])
			}
			err := runQMPJob(c, "snapshot-save", map[string]interface{}{"tag": snap.Tag, "vmstate": nodes[snap.VMState], "devices": devices}, snapshotTimeout)
			m.refreshState(e)
			if err != nil {
				return errors.New("QEMU could not save the snapshot: " + err.Error())
			}
		} else {
			for i, img := range images {
				if err := m.sys.Snapshot(h.QemuImgPath, filepath.Join(dir, img), SnapCreate, snap.Tag); err != nil {
					for _, done := range images[:i] {
						m.sys.Snapshot(h.QemuImgPath, filepath.Join(dir, done), SnapDelete, snap.Tag)
					}
					return err
				}
				progress(float64(i+1) / float64(len(images)) * 90)
			}
		}
		if cfg.TPM {
			if err := copyTree(filepath.Join(dir, "tpm"), filepath.Join(dir, snapshotsDir, snap.Tag, "tpm")); err != nil && !errors.Is(err, os.ErrNotExist) {
				logger.PrintAndLog("VM", "Could not keep the TPM state with snapshot "+snap.Tag+" of VM "+id, err)
			}
		}
		list, err := loadSnapshots(dir)
		if err != nil {
			return err
		}
		return saveSnapshots(dir, append(list, snap))
	}, func(err error) {
		if err == nil {
			logger.PrintAndLog("VM", "Took snapshot "+snap.Tag+" ("+name+") of VM "+id+" by "+actor, nil)
		}
	})
	return snap, nil
}

// RestoreSnapshot puts a VM back to a snapshot in the background. A running
// VM jumps to a live snapshot at once; a powered off VM gets its disks back
// and, for a live snapshot, continues from the saved memory on its next start.
func (m *Manager) RestoreSnapshot(id, tag, actor string) error {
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
	cur, dir, state, c := e.cfg.Clone(), e.dir, e.state, e.qmp
	e.mu.Unlock()
	list, err := loadSnapshots(dir)
	if err != nil {
		return err
	}
	rec := findSnapshot(list, tag)
	if rec == nil {
		return errors.New("no such snapshot")
	}
	tags := m.imageTags(dir, rec.Images)
	for _, img := range rec.Images {
		if _, ok := tags[img][tag]; !ok {
			return errors.New("this snapshot can no longer be restored: " + img + " does not hold it any more (was the disk removed?)")
		}
	}
	h := m.Host()
	job := newJob(JobRestore, "", rec.Name)
	switch state {
	case StateRunning, StatePaused, StateIOError:
		if !rec.Live {
			return errors.New("this snapshot was taken while the VM was off: power the VM off to go back to it")
		}
		if rec.Hardware != hardwareKey(cur) || c == nil {
			return errors.New("the VM's hardware changed since this snapshot: power the VM off to go back to it")
		}
		nodes := imageNodes(cur)
		devices := []string{}
		for _, img := range rec.Images {
			devices = append(devices, nodes[img])
		}
		m.startJob(job, []*vmEntry{e}, func(func(float64)) error {
			err := runQMPJob(c, "snapshot-load", map[string]interface{}{"tag": tag, "vmstate": nodes[rec.VMState], "devices": devices}, snapshotTimeout)
			m.refreshState(e)
			if err != nil {
				return errors.New("QEMU could not restore the snapshot: " + err.Error())
			}
			return nil
		}, m.logRestore(id, tag, actor))
		return nil
	case StateOff, StateCrashed:
	default:
		return errors.New("wait until the VM has started or stopped, then restore the snapshot")
	}

	m.startJob(job, []*vmEntry{e}, func(progress func(float64)) error {
		for i, img := range rec.Images {
			if err := m.sys.Snapshot(h.QemuImgPath, filepath.Join(dir, img), SnapApply, tag); err != nil {
				return err
			}
			progress(float64(i+1) / float64(len(rec.Images)) * 90)
		}
		saved := filepath.Join(dir, snapshotsDir, tag, "tpm")
		if st, err := os.Stat(saved); err == nil && st.IsDir() && rec.Config.TPM {
			os.RemoveAll(filepath.Join(dir, "tpm"))
			if err := copyTree(saved, filepath.Join(dir, "tpm")); err != nil {
				return errors.New("the disks were restored, but not the TPM state: " + err.Error())
			}
		}
		e.mu.Lock()
		cur := e.cfg.Clone()
		e.mu.Unlock()
		return m.commit(e, dir, restoredConfig(cur, rec, dir))
	}, m.logRestore(id, tag, actor))
	return nil
}

func (m *Manager) logRestore(id, tag, actor string) func(error) {
	return func(err error) {
		if err == nil {
			logger.PrintAndLog("VM", "Restored snapshot "+tag+" of VM "+id+" by "+actor, nil)
		} else {
			logger.PrintAndLog("VM", "Restoring snapshot "+tag+" of VM "+id+" failed", err)
		}
	}
}

// restoredConfig is the definition a VM gets back from a snapshot: the
// hardware of the snapshot, but its current name, description, autostart,
// port forwards and discs. Disks added since stay attached.
func restoredConfig(cur *VMConfig, rec *Snapshot, dir string) *VMConfig {
	r := rec.Config.Clone()
	r.ID, r.UUID, r.Name, r.Description = cur.ID, cur.UUID, cur.Name, cur.Description
	r.CreatedBy, r.CreatedAt, r.Autostart = cur.CreatedBy, cur.CreatedAt, cur.Autostart
	r.Network.Forwards = append([]PortForward{}, cur.Network.Forwards...)
	for i := range r.CDROMs {
		r.CDROMs[i].VPath, r.CDROMs[i].Owner = "", ""
		if i < len(cur.CDROMs) {
			r.CDROMs[i].VPath, r.CDROMs[i].Owner = cur.CDROMs[i].VPath, cur.CDROMs[i].Owner
		}
	}
	have := map[string]bool{}
	for _, d := range r.Disks {
		have[d.File] = true
	}
	for _, d := range cur.Disks {
		if !have[d.File] && fileExists(filepath.Join(dir, d.File)) {
			d.Boot = 0
			r.Disks = append(r.Disks, d)
		}
	}
	r.Resume = ""
	if rec.Live && hardwareKey(r) == rec.Hardware {
		r.Resume = rec.Tag
	}
	return r
}

// DeleteSnapshot removes a snapshot from every image that holds it, in the background.
func (m *Manager) DeleteSnapshot(id, tag string) error {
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
	cfg, dir, state, c := e.cfg.Clone(), e.dir, e.state, e.qmp
	e.mu.Unlock()
	list, err := loadSnapshots(dir)
	if err != nil {
		return err
	}
	rec := findSnapshot(list, tag)
	if rec == nil {
		return errors.New("no such snapshot")
	}
	active := false
	switch state {
	case StateOff, StateCrashed:
	case StateRunning, StatePaused, StateIOError:
		if c == nil {
			return errors.New("the VM control connection is not ready yet")
		}
		active = true
	default:
		return errors.New("wait until the VM has started or stopped, then delete the snapshot")
	}
	h := m.Host()
	m.startJob(newJob(JobDeleteSnapshot, "", rec.Name), []*vmEntry{e}, func(progress func(float64)) error {
		tags := m.imageTags(dir, rec.Images)
		nodes := imageNodes(cfg)
		devices := []string{}
		for _, img := range rec.Images {
			if _, ok := tags[img][tag]; !ok {
				continue
			}
			if node, open := nodes[img]; active && open {
				devices = append(devices, node)
			} else if err := m.sys.Snapshot(h.QemuImgPath, filepath.Join(dir, img), SnapDelete, tag); err != nil {
				return err
			}
		}
		if len(devices) > 0 {
			if err := runQMPJob(c, "snapshot-delete", map[string]interface{}{"tag": tag, "devices": devices}, snapshotTimeout); err != nil {
				return errors.New("QEMU could not delete the snapshot: " + err.Error())
			}
		}
		progress(90)
		os.RemoveAll(filepath.Join(dir, snapshotsDir, tag))
		list, err := loadSnapshots(dir)
		if err != nil {
			return err
		}
		keep := []Snapshot{}
		for _, s := range list {
			if s.Tag != tag {
				keep = append(keep, s)
			}
		}
		if err := saveSnapshots(dir, keep); err != nil {
			return err
		}
		e.mu.Lock()
		next := e.cfg.Clone()
		e.mu.Unlock()
		if next.Resume == tag {
			next.Resume = ""
			return m.commit(e, dir, next)
		}
		return nil
	}, nil)
	return nil
}

// DiscardSavedState makes the next start of a VM a fresh boot instead of
// continuing from a restored live snapshot.
func (m *Manager) DiscardSavedState(id string) error {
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
	if cfg.Resume == "" {
		return nil
	}
	cfg.Resume = ""
	return m.commit(e, dir, cfg)
}

// resumeSnapshot returns the snapshot a start should load, or nil with a
// warning when the saved state no longer fits the VM.
func resumeSnapshot(cfg *VMConfig, dir string) (*Snapshot, string) {
	if cfg.Resume == "" {
		return nil, ""
	}
	list, err := loadSnapshots(dir)
	if err == nil {
		if rec := findSnapshot(list, cfg.Resume); rec != nil && rec.Live && rec.Hardware == hardwareKey(cfg) {
			return rec, ""
		}
	}
	return nil, "The saved state of the restored snapshot no longer fits this VM, so it started fresh."
}

// loadSaved loads a live snapshot into a QEMU started paused and lets it run.
func loadSaved(c *QMPClient, cfg *VMConfig, rec *Snapshot) error {
	nodes := imageNodes(cfg)
	devices := []string{}
	for _, img := range rec.Images {
		devices = append(devices, nodes[img])
	}
	if err := runQMPJob(c, "snapshot-load", map[string]interface{}{"tag": rec.Tag, "vmstate": nodes[rec.VMState], "devices": devices}, snapshotTimeout); err != nil {
		return err
	}
	_, err := c.Execute("cont", nil, 10*time.Second)
	return err
}

// copyTree copies a folder of plain files and folders (no links).
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New(src + " is not a folder")
	}
	if err := os.MkdirAll(dst, 0700); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, x := range entries {
		s, d := filepath.Join(src, x.Name()), filepath.Join(dst, x.Name())
		switch {
		case x.IsDir():
			if err := copyTree(s, d); err != nil {
				return err
			}
		case x.Type().IsRegular():
			if err := copyFile(s, d); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	if _, err := out.ReadFrom(in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
