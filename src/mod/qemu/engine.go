package qemu

/*
	engine.go

	Settings of the VM engine as a whole, edited on the "VM Engine" page of
	System Settings and kept in <BaseDir>/engine.json, and the check that
	keeps file tools away from the folders of VMs in use.
*/

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"imuslab.com/arozos/mod/info/logger"
)

// EngineSettings are the admin's choices for all VMs.
type EngineSettings struct {
	// StopWithArozOS shuts VMs down whenever ArozOS stops. Off, they keep
	// running through an ArozOS restart and only stop with the host.
	StopWithArozOS bool `json:"stopWithArozOS"`
	// ShutdownWait is how long VMs get to shut down, in seconds.
	ShutdownWait int `json:"shutdownWait"`
	// HostReserveMiB is memory never handed to VMs.
	HostReserveMiB int `json:"hostReserveMiB"`
	// AutostartDelay is the pause between two VMs started with ArozOS, in seconds.
	AutostartDelay int `json:"autostartDelay"`
}

// DefaultEngineSettings are used until an admin saves others.
var DefaultEngineSettings = EngineSettings{ShutdownWait: 75, HostReserveMiB: 1024, AutostartDelay: 10}

func (m *Manager) engineFile() string { return filepath.Join(m.base, "engine.json") }

func (m *Manager) loadSettings() {
	m.settings = DefaultEngineSettings
	b, err := os.ReadFile(m.engineFile())
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	var s EngineSettings
	if err == nil {
		err = decodeStrict(b, &s)
	}
	if err == nil {
		err = s.validate()
	}
	if err != nil {
		logger.PrintAndLog("VM", "engine.json cannot be used; using the default VM engine settings", err)
		return
	}
	m.settings = s
}

func (s EngineSettings) validate() error {
	if s.ShutdownWait < 10 || s.ShutdownWait > 600 {
		return errors.New("the shutdown time is between 10 and 600 seconds")
	}
	if s.HostReserveMiB < 256 || s.HostReserveMiB > 1<<20 {
		return errors.New("the memory kept for the host is between 256 MB and 1 TB")
	}
	if s.AutostartDelay < 0 || s.AutostartDelay > 600 {
		return errors.New("the delay between autostarted VMs is between 0 and 600 seconds")
	}
	return nil
}

// Settings returns the engine settings.
func (m *Manager) Settings() EngineSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings
}

// SetSettings checks and saves new engine settings.
func (m *Manager) SetSettings(s EngineSettings) error {
	if err := s.validate(); err != nil {
		return err
	}
	if h := m.Host(); h.MemoryMiB > 0 && s.HostReserveMiB >= h.MemoryMiB {
		return fmt.Errorf("this server has %d MB of memory; keep less than that for the host", h.MemoryMiB)
	}
	if err := writeJSONFile(m.engineFile(), s, 0640); err != nil {
		return err
	}
	m.mu.Lock()
	m.settings = s
	m.mu.Unlock()
	return nil
}

// cleanAbs is path made absolute, with links resolved when it exists.
func cleanAbs(p string) string {
	a, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	if r, err := filepath.EvalSymlinks(a); err == nil {
		return r
	}
	return a
}

// within reports whether child is parent or lies inside it.
func within(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// LibraryAt reports whether path is, or holds, an added VM library (not the
// default one), so file tools can refuse to move, rename or delete it: the
// VMs in it would drop out of the list. It returns the library's name.
func (m *Manager) LibraryAt(path string) (string, bool) {
	p := cleanAbs(path)
	m.mu.Lock()
	libs := append([]Library(nil), m.libs...)
	m.mu.Unlock()
	for _, l := range libs {
		if !l.Default && within(p, cleanAbs(l.Path)) {
			return l.Name, true
		}
	}
	return "", false
}

// FolderInUse reports whether a file or folder of the host is, holds or
// lies inside the folder of a VM that runs or has a job, so file tools can
// refuse to move, rename or delete it. It returns the VM's name.
func (m *Manager) FolderInUse(path string) (string, bool) {
	p := cleanAbs(path)
	m.mu.Lock()
	entries := make([]*vmEntry, 0, len(m.vms))
	for _, e := range m.vms {
		entries = append(entries, e)
	}
	m.mu.Unlock()
	for _, e := range entries {
		e.mu.Lock()
		dir, name := e.dir, e.cfg.Name
		busy := e.active() || e.state == StateStarting || (e.job != nil && e.job.running())
		e.mu.Unlock()
		if !busy {
			continue
		}
		d := cleanAbs(dir)
		if within(d, p) || within(p, d) {
			return name, true
		}
	}
	return "", false
}
