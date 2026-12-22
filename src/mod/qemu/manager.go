package qemu

/*
	Package qemu runs virtual machines with QEMU for the ArozOS VM Manager.

	Design: PROPOSAL.md next to this file. In short, every VM is a folder in a
	VM library (vm.json, disks, UEFI variables, TPM state, logs). ArozOS
	starts one QEMU process per VM, controls it over QMP on a unix socket,
	shows its screen through VNC on another unix socket bridged to a
	WebSocket, and finds running VMs again after it restarts.

	manager.go holds the registry and the lifecycle; store.go the folders on
	disk; handlers.go and vnc.go the HTTP side.
*/

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

// VM states.
const (
	StateOff          = "off"
	StateStarting     = "starting"
	StateRunning      = "running"
	StatePaused       = "paused"
	StateShuttingDown = "shutting-down"
	StateIOError      = "io-error" // paused by QEMU after a host disk error
	StateCrashed      = "crashed"  // QEMU stopped without being asked
)

// Options configures a Manager.
type Options struct {
	// BaseDir holds libraries.json, the default library (machines/) and the
	// runtime folders (run/). ArozOS uses ./system/vm.
	BaseDir string
	// ResolveFile turns a virtual path into a local file the user may read
	// (an installation disc). It must refuse network drives.
	ResolveFile func(owner, vpath string) (string, error)
	// ResolveFolder turns a virtual path into a local folder the user may write (a VM library).
	ResolveFolder func(owner, vpath string) (string, error)
	// ReservedPorts are ArozOS's own listening ports, refused as forward targets.
	ReservedPorts func() []int
	// Username returns the signed-in user of a request.
	Username func(w http.ResponseWriter, r *http.Request) (string, error)
	// CheckCSRF validates the csrft token of a changing request.
	CheckCSRF func(w http.ResponseWriter, r *http.Request) bool

	platform platform // tests replace the operating system
}

// Manager owns all VMs of this host.
type Manager struct {
	opts   Options
	sys    platform
	base   string
	hostMu sync.RWMutex
	host   *HostInfo

	mu       sync.Mutex
	vms      map[string]*vmEntry
	libs     []Library
	settings EngineSettings
	closed   bool
}

type vmEntry struct {
	id   string     // never changes, safe to read without mu
	opMu sync.Mutex // one lifecycle operation at a time

	mu         sync.Mutex
	cfg        *VMConfig
	dir        string
	runDir     string // sockets of the running QEMU
	lib        string
	state      string
	pid        int
	qmp        *QMPClient
	startedAt  time.Time
	shutdownAt time.Time
	expectExit bool
	accel      string
	lastError  string
	warnings   []string
	cpuTicks   uint64
	cpuAt      time.Time
	cpuPct     float64
	rss        int64
	ioRd, ioWr uint64
	ioAt       time.Time
	rdBps      float64
	wrBps      float64

	job    *Job // the latest long operation (jobs.go)
	broken bool // a clone or import that failed: listed with its error until deleted

	qgaMu     sync.Mutex // one guest agent session at a time
	agent     AgentInfo
	agentAt   time.Time
	agentBusy bool

	shotMu  sync.Mutex
	shot    []byte
	shotW   int
	shotAt  time.Time
	savedAt time.Time
}

// NewManager probes the host, loads every VM library and reconnects to VMs
// that kept running while ArozOS was away.
func NewManager(opts Options) (*Manager, error) {
	if opts.BaseDir == "" {
		return nil, errors.New("no base folder")
	}
	base, err := filepath.Abs(opts.BaseDir)
	if err != nil {
		return nil, err
	}
	for _, d := range []string{base, filepath.Join(base, "machines"), filepath.Join(base, "run")} {
		if err := os.MkdirAll(d, 0750); err != nil {
			return nil, err
		}
	}
	m := &Manager{opts: opts, sys: opts.platform, base: base, vms: map[string]*vmEntry{}}
	if m.sys == nil {
		m.sys = newPlatform()
	}
	m.host = m.decorate(m.sys.DetectHost())
	m.ensureRunBase()
	os.MkdirAll(m.driversDir(), 0755)
	m.loadSettings()
	if err := m.loadLibraries(); err != nil {
		return nil, err
	}
	for _, lib := range m.libs {
		m.scanLibrary(lib)
	}
	m.mu.Lock()
	entries := make([]*vmEntry, 0, len(m.vms))
	for _, e := range m.vms {
		entries = append(entries, e)
	}
	m.mu.Unlock()
	for _, e := range entries {
		m.readopt(e)
	}
	return m, nil
}

// Host returns the last host probe.
func (m *Manager) Host() *HostInfo {
	m.hostMu.RLock()
	defer m.hostMu.RUnlock()
	return m.host
}

// RefreshHost probes the host again, for after the install script ran.
func (m *Manager) RefreshHost() *HostInfo {
	h := m.decorate(m.sys.DetectHost())
	m.hostMu.Lock()
	m.host = h
	m.hostMu.Unlock()
	return h
}

// decorate adds what the manager knows about the host: the driver discs.
func (m *Manager) decorate(h *HostInfo) *HostInfo {
	h.DriversDir = m.driversDir()
	h.DriverDiscs = m.driverDiscs()
	return h
}

// ensureRunBase makes the shared runtime folder searchable but not readable
// for others (0711): QEMU writes screendumps into its own folder there after
// dropping to the unprivileged account. Each VM folder in it stays 0700.
func (m *Manager) ensureRunBase() {
	if b := m.sys.RuntimeBase(); b != "" {
		os.MkdirAll(b, 0711)
		os.Chmod(b, 0711)
	}
}

func (m *Manager) entry(id string) (*vmEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e, ok := m.vms[id]; ok {
		return e, nil
	}
	return nil, errors.New("no such virtual machine")
}

func (m *Manager) isClosed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed
}

// runDirFor is the folder for the sockets of a VM about to start. As root
// that is the platform's runtime folder (/run/arozos-vm on Linux), which the
// unprivileged account QEMU drops to can reach whatever the permissions of the
// ArozOS folder. Otherwise it is <BaseDir>/run, or the temp folder when that
// path is too long for a unix socket (108 bytes on Linux).
func (m *Manager) runDirFor(id string) string {
	if b := m.sys.RuntimeBase(); b != "" {
		return filepath.Join(b, id)
	}
	d := filepath.Join(m.base, "run", id)
	if len(filepath.Join(d, qmpSocketName)) > 100 {
		d = filepath.Join(os.TempDir(), "arozos-vm", id)
	}
	return d
}

// runDirCandidates lists every place a VM's sockets may be, so a VM started
// by an ArozOS running as another user is still found.
func (m *Manager) runDirCandidates(id string) []string {
	list := []string{}
	seen := map[string]bool{}
	for _, d := range []string{
		m.runDirFor(id),
		filepath.Join(m.base, "run", id),
		filepath.Join(os.TempDir(), "arozos-vm", id),
	} {
		if !seen[d] {
			seen[d] = true
			list = append(list, d)
		}
	}
	return list
}

func (e *vmEntry) currentRunDir() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.runDir
}

func (e *vmEntry) active() bool {
	switch e.state {
	case StateRunning, StatePaused, StateShuttingDown, StateIOError:
		return true
	}
	return false
}

// ------------------------------------------------------------ lifecycle ---

// readopt finds a VM that kept running while ArozOS was stopped.
func (m *Manager) readopt(e *vmEntry) {
	id := e.id
	rd, pid := "", 0
	for _, d := range m.runDirCandidates(id) {
		if p := readPid(filepath.Join(d, pidFileName)); p > 0 && m.sys.Alive(p, "process="+ProcessMarker(id)) {
			rd, pid = d, p
			break
		}
	}
	if rd == "" {
		m.cleanRun(id)
		return
	}
	c, err := m.connect(e, rd)
	if err != nil {
		e.mu.Lock()
		e.state, e.pid, e.runDir, e.lastError = StateRunning, pid, rd, "The VM runs but its control connection failed: "+err.Error()
		e.mu.Unlock()
		go m.watch(e, nil, pid)
		return
	}
	started, accel := readStarted(filepath.Join(rd, startedName))
	e.mu.Lock()
	e.pid, e.qmp, e.startedAt, e.accel, e.runDir = pid, c, started, accel, rd
	e.state = StateRunning
	name := e.cfg.Name
	e.mu.Unlock()
	m.refreshState(e)
	logger.PrintAndLog("VM", "Reconnected to running VM "+name+" ("+id+")", nil)
	go m.watch(e, c, pid)
}

func (m *Manager) connect(e *vmEntry, rd string) (*QMPClient, error) {
	return DialQMP(filepath.Join(rd, qmpSocketName), 3*time.Second, func(ev QMPEvent) { m.onEvent(e, ev) })
}

// onEvent runs on the QMP reader goroutine: no blocking calls here.
func (m *Manager) onEvent(e *vmEntry, ev QMPEvent) {
	switch ev.Event {
	case "SHUTDOWN":
		e.mu.Lock()
		e.expectExit = true
		name := e.cfg.Name
		e.mu.Unlock()
		// The reason tells a guest that powered itself off ("guest-shutdown")
		// from one stopped from outside ("host-qmp-quit", "host-signal").
		var d struct {
			Reason string `json:"reason"`
		}
		json.Unmarshal(ev.Data, &d)
		if d.Reason == "" {
			d.Reason = "no reason given"
		}
		logger.PrintAndLog("VM", name+" is shutting down: "+d.Reason, nil)
	case "STOP", "RESUME", "BLOCK_IO_ERROR":
		go m.refreshState(e)
	}
}

// refreshState asks QEMU for its run state.
func (m *Manager) refreshState(e *vmEntry) {
	e.mu.Lock()
	c := e.qmp
	e.mu.Unlock()
	if c == nil {
		return
	}
	st, err := c.QueryStatus(5 * time.Second)
	if err != nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.active() && e.state != StateStarting {
		return
	}
	switch st.Status {
	case "running":
		if e.state != StateShuttingDown {
			e.state = StateRunning
		}
	case "io-error":
		e.state = StateIOError
	case "paused", "suspended", "debug":
		e.state = StatePaused
	}
}

// watch waits for a VM's QEMU to end and records how it ended.
func (m *Manager) watch(e *vmEntry, c *QMPClient, pid int) {
	marker := "process=" + ProcessMarker(e.id)
	if c != nil {
		<-c.Done()
	}
	for {
		if m.isClosed() {
			return
		}
		// QEMU closes QMP as it exits; give it a moment to be gone.
		for i := 0; i < 25; i++ {
			if !m.sys.Alive(pid, marker) {
				m.finalize(e, pid)
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
		// Still running: the control connection broke, so make a new one.
		if nc, err := m.connect(e, e.currentRunDir()); err == nil {
			e.mu.Lock()
			if e.pid == pid {
				e.qmp = nc
				e.lastError = ""
			}
			e.mu.Unlock()
			m.refreshState(e)
			<-nc.Done()
			continue
		}
		time.Sleep(2 * time.Second)
	}
}

// finalize records that QEMU pid has exited and cleans up after it.
func (m *Manager) finalize(e *vmEntry, pid int) {
	e.mu.Lock()
	if e.pid != pid {
		e.mu.Unlock()
		return
	}
	clean := e.expectExit
	e.pid, e.qmp = 0, nil
	e.agent, e.agentAt = AgentInfo{}, time.Time{}
	e.cpuAt, e.ioAt = time.Time{}, time.Time{}
	if clean {
		e.state = StateOff
	} else {
		e.state = StateCrashed
		e.lastError = "QEMU stopped unexpectedly. " + lastLogLines(filepath.Join(e.dir, "logs", "qemu.log"), 3)
	}
	name, id := e.cfg.Name, e.cfg.ID
	e.mu.Unlock()
	m.cleanRun(id)
	if clean {
		logger.PrintAndLog("VM", "VM "+name+" ("+id+") powered off", nil)
	} else {
		logger.PrintAndLog("VM", "VM "+name+" ("+id+") stopped unexpectedly", nil)
	}
}

// cleanRun stops a leftover swtpm and removes the runtime folders of a VM
// that is not running.
func (m *Manager) cleanRun(id string) {
	for _, rd := range m.runDirCandidates(id) {
		if tp := readPid(filepath.Join(rd, tpmPidName)); tp > 0 && m.sys.Alive(tp, "swtpm") {
			m.sys.Signal(tp, false)
		}
		os.RemoveAll(rd)
	}
}

// Start boots a VM. force skips the host memory check.
func (m *Manager) Start(id string, force bool) error {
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
	if e.broken {
		e.mu.Unlock()
		return errBroken
	}
	if e.state != StateOff && e.state != StateCrashed {
		e.mu.Unlock()
		return errors.New("the VM is already running")
	}
	cfg, dir := e.cfg.Clone(), e.dir
	e.mu.Unlock()

	h := m.Host()
	if p := h.firstError(); p != nil {
		return errors.New(p.Message)
	}
	if cfg.Arch != h.Arch {
		return fmt.Errorf("this VM is for %s but the host is %s", cfg.Arch, h.Arch)
	}
	var fw *Firmware
	if cfg.Firmware == FirmwareUEFI {
		if fw, err = SelectFirmware(h.Firmware, cfg.Arch, cfg.Machine, cfg.SecureBoot); err != nil {
			return err
		}
		if !fileExists(filepath.Join(dir, nvramFile)) {
			if err := m.sys.ConvertToQcow2(h.QemuImgPath, fw.NVRAMTemplate, filepath.Join(dir, nvramFile)); err != nil {
				return err
			}
		}
	}
	if cfg.TPM && h.SwtpmPath == "" {
		return errors.New("this VM has a TPM but swtpm is not installed (run " + InstallCommand + ")")
	}
	for _, d := range cfg.Disks {
		if !fileExists(filepath.Join(dir, d.File)) {
			return errors.New("the disk " + d.File + " is missing from the VM folder")
		}
	}
	cdPaths := make([]string, len(cfg.CDROMs))
	warnings := []string{}
	for i, cd := range cfg.CDROMs {
		if cd.VPath == "" {
			continue
		}
		p, err := m.resolveMedia(cd.Owner, cd.VPath)
		if err != nil {
			warnings = append(warnings, "The disc "+cd.VPath+" could not be opened ("+err.Error()+"); the drive starts empty.")
			continue
		}
		cdPaths[i] = p
	}
	if err := m.checkResources(cfg, force); err != nil {
		return err
	}
	saved, warn := resumeSnapshot(cfg, dir)
	if warn != "" {
		warnings = append(warnings, warn)
	}

	m.cleanRun(cfg.ID)
	m.ensureRunBase()
	rd := m.runDirFor(cfg.ID)
	if err := os.MkdirAll(rd, 0700); err != nil {
		return err
	}
	logDir := filepath.Join(dir, "logs")
	os.MkdirAll(logDir, 0750)
	logPath := filepath.Join(logDir, "qemu.log")
	rotateLog(logPath)

	runAs := ""
	if h.Root && h.RunAs != "" {
		runAs = h.RunAs
		uid, gid, err := m.sys.LookupAccount(runAs)
		if err != nil {
			return err
		}
		// QEMU writes screendumps here after it has dropped to runAs.
		if err := m.sys.Chown(rd, uid, gid); err != nil {
			return err
		}
	}
	scope, before := h.Systemd && h.Root, ""
	if scope {
		before = m.sys.OwnUnit()
	}

	if cfg.TPM {
		tpmDir := filepath.Join(dir, "tpm")
		if err := os.MkdirAll(tpmDir, 0700); err != nil {
			return err
		}
		tpmAs := runAs
		if tpmAs != "" {
			uid, gid, _ := m.sys.LookupAccount(tpmAs)
			if m.sys.Reachable(tpmDir, uid, gid) {
				if err := m.sys.Chown(tpmDir, uid, gid); err != nil {
					return err
				}
			} else {
				// swtpm reads its state after dropping privileges; a VM folder
				// behind a private home folder is out of reach for runAs.
				logger.PrintAndLog("VM", "The TPM emulator of VM "+cfg.ID+" runs as root: "+runAs+" cannot reach "+tpmDir, nil)
				tpmAs = ""
			}
		}
		_, err := m.sys.StartTPM(TPMLaunch{ID: cfg.ID, Binary: h.SwtpmPath, StateDir: tpmDir,
			Socket: filepath.Join(rd, tpmSocketName), PidFile: filepath.Join(rd, tpmPidName),
			LogPath: filepath.Join(logDir, "swtpm.log"), RunAs: tpmAs, Scope: scope, Before: before})
		if err != nil {
			m.cleanRun(cfg.ID)
			return errors.New("could not start the TPM emulator: " + err.Error())
		}
		if !waitFor(filepath.Join(rd, tpmSocketName), 5*time.Second) {
			m.cleanRun(cfg.ID)
			return errors.New("the TPM emulator did not start: " + lastLogLines(filepath.Join(logDir, "swtpm.log"), 2))
		}
	}

	args, err := BuildArgs(cfg, LaunchSpec{Arch: h.Arch, KVM: h.KVM, VMDir: dir, RunDir: rd, Firmware: fw,
		CDROMPaths: cdPaths, RunAs: runAs, RunWith: versionAtLeast(h.QemuVersion, "9.1"), Sandbox: h.Sandbox, Paused: saved != nil})
	if err != nil {
		m.cleanRun(cfg.ID)
		return err
	}
	appendLog(logPath, "=== "+time.Now().Format(time.RFC3339)+" starting: "+h.QemuPath+" "+strings.Join(args, " "))

	e.mu.Lock()
	e.state, e.lastError, e.warnings, e.expectExit, e.runDir = StateStarting, "", warnings, false, rd
	e.mu.Unlock()

	pid, err := m.sys.StartQEMU(QEMULaunch{ID: cfg.ID, Binary: h.QemuPath, Args: args, LogPath: logPath, Scope: scope, Before: before})
	if err != nil {
		return m.startFailed(e, "could not run QEMU: "+err.Error())
	}
	sock := filepath.Join(rd, qmpSocketName)
	deadline := time.Now().Add(20 * time.Second)
	var c *QMPClient
	for {
		// Whether it runs at all, not its marker: while the kernel loads the
		// next program (systemd-run, then QEMU) the command line reads empty,
		// for milliseconds on a cold page cache, and this check would fail a
		// start that is going well.
		if !m.sys.Alive(pid, "") {
			return m.startFailed(e, "QEMU did not start. "+lastLogLines(logPath, 3))
		}
		if fileExists(sock) || socketExists(sock) {
			if c, err = m.connect(e, rd); err == nil {
				break
			}
		}
		if time.Now().After(deadline) {
			m.sys.Signal(pid, true)
			return m.startFailed(e, "QEMU did not answer within 20 seconds. "+lastLogLines(logPath, 3))
		}
		time.Sleep(100 * time.Millisecond)
	}
	// The pid file names QEMU itself; the process started may have been systemd-run.
	if p := readPid(filepath.Join(rd, pidFileName)); p > 0 {
		pid = p
	}
	if saved != nil {
		// QEMU waits paused (-S) until the snapshot's memory is loaded.
		appendLog(logPath, "=== continuing from snapshot "+saved.Tag+" ("+saved.Name+")")
		if err := loadSaved(c, cfg, saved); err != nil {
			c.Execute("quit", nil, 5*time.Second)
			c.Close()
			m.sys.Signal(pid, true)
			return m.startFailed(e, "QEMU could not continue from the saved state of the snapshot ("+err.Error()+"); discard the saved state to start the VM fresh.")
		}
	}
	accel := "tcg"
	if h.KVM {
		accel = "kvm"
	}
	now := time.Now()
	os.WriteFile(filepath.Join(rd, startedName), []byte(strconv.FormatInt(now.Unix(), 10)+" "+accel+"\n"), 0600)
	e.mu.Lock()
	e.pid, e.qmp, e.startedAt, e.accel = pid, c, now, accel
	e.state = StateRunning
	var resumed *VMConfig
	if e.cfg.Resume != "" {
		// Used (or no longer usable): the next start is a fresh boot.
		resumed = e.cfg.Clone()
		resumed.Resume = ""
		e.cfg = resumed
	}
	e.mu.Unlock()
	if resumed != nil {
		if err := saveConfig(dir, resumed); err != nil {
			logger.PrintAndLog("VM", "Could not save VM "+cfg.ID+" after resuming it", err)
		}
	}
	m.refreshState(e)
	go m.watch(e, c, pid)
	logger.PrintAndLog("VM", "Started VM "+cfg.Name+" ("+cfg.ID+") with "+accel, nil)
	return nil
}

func (m *Manager) startFailed(e *vmEntry, msg string) error {
	e.mu.Lock()
	e.state, e.lastError, e.pid, e.qmp = StateOff, msg, 0, nil
	id := e.cfg.ID
	e.mu.Unlock()
	m.cleanRun(id)
	logger.PrintAndLog("VM", "VM "+id+" failed to start: "+msg, nil)
	return errors.New(msg)
}

// checkResources refuses a start that would not fit the host's memory, and
// port forwards that collide.
func (m *Manager) checkResources(cfg *VMConfig, force bool) error {
	used, taken := m.othersUsage(cfg.ID)
	reserve := m.Settings().HostReserveMiB
	if h := m.Host(); !force && h.MemoryMiB > 0 && used+cfg.MemoryMiB > h.MemoryMiB-reserve {
		return fmt.Errorf("not enough memory: running VMs use %d MB, this one needs %d MB and the host has %d MB (%d MB stay free for the host)",
			used, cfg.MemoryMiB, h.MemoryMiB, reserve)
	}
	if !cfg.Network.Enabled {
		return nil
	}
	return checkForwards(cfg.Network.Forwards, m.reservedPorts(), taken)
}

// othersUsage sums the memory of the other running VMs and lists the host
// ports their forwards hold.
func (m *Manager) othersUsage(id string) (int, map[portUser]string) {
	used := 0
	taken := map[portUser]string{}
	m.mu.Lock()
	defer m.mu.Unlock()
	for oid, o := range m.vms {
		if oid == id {
			continue
		}
		o.mu.Lock()
		if o.active() || o.state == StateStarting {
			used += o.cfg.MemoryMiB
			if o.cfg.Network.Enabled {
				for _, f := range o.cfg.Network.Forwards {
					taken[portUser{f.Proto, f.HostPort}] = o.cfg.Name
				}
			}
		}
		o.mu.Unlock()
	}
	return used, taken
}

func (m *Manager) reservedPorts() []int {
	if m.opts.ReservedPorts != nil {
		return m.opts.ReservedPorts()
	}
	return nil
}

func (m *Manager) control(id string) (*vmEntry, *QMPClient, error) {
	e, err := m.entry(id)
	if err != nil {
		return nil, nil, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.active() || e.qmp == nil {
		return nil, nil, errors.New("the VM is not running")
	}
	return e, e.qmp, nil
}

// Shutdown methods.
const (
	ShutdownAgent = "agent" // the guest agent asked the guest OS to power off
	ShutdownACPI  = "acpi"  // the virtual power button was pressed
)

// Shutdown asks the guest to turn itself off: through the guest agent when
// one answers (works even when a desktop would show a dialog for the power
// button), else by pressing the virtual power button (ACPI). It returns
// which of the two was used.
func (m *Manager) Shutdown(id string) (string, error) {
	e, c, err := m.control(id)
	if err != nil {
		return "", err
	}
	e.mu.Lock()
	paused := e.state == StatePaused
	e.mu.Unlock()
	if paused {
		// A paused guest can neither see the button nor run its agent.
		if _, err := c.Execute("cont", nil, 5*time.Second); err != nil {
			return "", err
		}
	}
	// Mark it before asking: a quick guest can be gone, and recorded as off,
	// before the answer arrives.
	e.mu.Lock()
	if !e.active() {
		e.mu.Unlock()
		return "", errors.New("the VM is not running")
	}
	prev, rd := e.state, e.runDir
	e.state, e.shutdownAt = StateShuttingDown, time.Now()
	e.mu.Unlock()

	if m.agentShutdown(e, rd) {
		return ShutdownAgent, nil
	}
	if _, err := c.Execute("system_powerdown", nil, 5*time.Second); err != nil {
		e.mu.Lock()
		if e.state == StateShuttingDown {
			e.state = prev
		}
		e.mu.Unlock()
		return "", err
	}
	return ShutdownACPI, nil
}

// agentShutdown asks the guest agent to power the guest off; false when no
// agent answers or it refuses.
func (m *Manager) agentShutdown(e *vmEntry, rd string) bool {
	if rd == "" {
		return false
	}
	e.qgaMu.Lock()
	defer e.qgaMu.Unlock()
	s, err := dialQGA(filepath.Join(rd, qgaSocketName), 1500*time.Millisecond)
	if err != nil {
		return false
	}
	defer s.Close()
	return s.shutdown(time.Second) == nil
}

// refreshAgent reads the guest agent's OS name and addresses in the
// background, at most every 15 seconds and only while the guest runs.
func (m *Manager) refreshAgent(e *vmEntry) {
	e.mu.Lock()
	if e.agentBusy || e.state != StateRunning || e.runDir == "" || time.Since(e.agentAt) < 15*time.Second {
		e.mu.Unlock()
		return
	}
	e.agentBusy = true
	rd := e.runDir
	e.mu.Unlock()
	go func() {
		info := AgentInfo{CheckedAt: time.Now().Unix()}
		e.qgaMu.Lock()
		if s, err := dialQGA(filepath.Join(rd, qgaSocketName), 1500*time.Millisecond); err == nil {
			info = s.info(2 * time.Second)
			s.Close()
		}
		e.qgaMu.Unlock()
		e.mu.Lock()
		e.agentBusy, e.agentAt = false, time.Now()
		if e.active() && e.runDir == rd {
			e.agent = info
		}
		e.mu.Unlock()
	}()
}

// PowerOff stops QEMU at once, like pulling the plug.
func (m *Manager) PowerOff(id string) error {
	e, err := m.entry(id)
	if err != nil {
		return err
	}
	e.mu.Lock()
	pid, c := e.pid, e.qmp
	active := e.active()
	if active {
		e.expectExit = true
	}
	e.mu.Unlock()
	if !active || pid == 0 {
		return errors.New("the VM is not running")
	}
	marker := "process=" + ProcessMarker(id)
	if c != nil {
		c.Execute("quit", nil, 3*time.Second)
	}
	for i := 0; i < 25 && m.sys.Alive(pid, marker); i++ {
		time.Sleep(200 * time.Millisecond)
	}
	if m.sys.Alive(pid, marker) {
		m.sys.Signal(pid, true)
	}
	return nil
}

// Reset restarts the guest like the reset button.
func (m *Manager) Reset(id string) error {
	e, c, err := m.control(id)
	if err != nil {
		return err
	}
	if _, err := c.Execute("system_reset", nil, 5*time.Second); err != nil {
		return err
	}
	e.mu.Lock()
	if e.state == StateShuttingDown {
		e.state = StateRunning
	}
	e.mu.Unlock()
	return nil
}

// Pause freezes the guest.
func (m *Manager) Pause(id string) error {
	_, c, err := m.control(id)
	if err != nil {
		return err
	}
	_, err = c.Execute("stop", nil, 5*time.Second)
	return err
}

// Resume continues a paused guest, also after a host disk error was fixed.
func (m *Manager) Resume(id string) error {
	_, c, err := m.control(id)
	if err != nil {
		return err
	}
	_, err = c.Execute("cont", nil, 5*time.Second)
	return err
}

// Power runs a power action by name. For shutdown it also returns the method used.
func (m *Manager) Power(id, action string, force bool) (string, error) {
	switch action {
	case "start":
		return "", m.Start(id, force)
	case "shutdown":
		return m.Shutdown(id)
	case "poweroff":
		return "", m.PowerOff(id)
	case "reset":
		return "", m.Reset(id)
	case "pause":
		return "", m.Pause(id)
	case "resume":
		return "", m.Resume(id)
	}
	return "", errors.New("unknown action " + action)
}

// AutoStart starts the VMs marked "Start with ArozOS", ten seconds apart.
func (m *Manager) AutoStart() {
	m.mu.Lock()
	ids := []string{}
	for id, e := range m.vms {
		e.mu.Lock()
		if e.cfg.Autostart && (e.state == StateOff || e.state == StateCrashed) {
			ids = append(ids, id)
		}
		e.mu.Unlock()
	}
	m.mu.Unlock()
	sort.Strings(ids)
	delay := time.Duration(m.Settings().AutostartDelay) * time.Second
	go func() {
		for i, id := range ids {
			if i > 0 {
				time.Sleep(delay)
			}
			if m.isClosed() {
				return
			}
			if err := m.Start(id, false); err != nil {
				logger.PrintAndLog("VM", "Autostart of VM "+id+" failed", err)
			}
		}
	}()
}

// HostShuttingDown reports whether the whole host is going down (not just ArozOS).
func (m *Manager) HostShuttingDown() bool { return m.sys.HostShuttingDown() }

// Close lets go of all VMs. They keep running unless poweroff is set (the
// host is shutting down): then each gets the ACPI power button and up to
// wait to turn itself off.
func (m *Manager) Close(poweroff bool, wait time.Duration) {
	type running struct {
		e    *vmEntry
		pid  int
		name string
	}
	list := []running{}
	m.mu.Lock()
	for _, e := range m.vms {
		e.mu.Lock()
		if e.active() && e.pid > 0 {
			list = append(list, running{e, e.pid, e.cfg.Name})
		}
		e.mu.Unlock()
	}
	m.mu.Unlock()

	if poweroff && len(list) > 0 {
		logger.PrintAndLog("VM", "Host is shutting down: powering off "+strconv.Itoa(len(list))+" virtual machine(s)", nil)
		for _, r := range list {
			m.Shutdown(r.e.id)
		}

		began := time.Now()
		deadline := began.Add(wait)
		left := []string{}
		for {
			left = left[:0]
			for _, r := range list {
				if m.sys.Alive(r.pid, "process="+ProcessMarker(r.e.id)) {
					left = append(left, r.name)
				}
			}
			if len(left) == 0 || !time.Now().Before(deadline) {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		if len(left) == 0 {
			logger.PrintAndLog("VM", fmt.Sprintf("Every virtual machine powered off in %.1f s", time.Since(began).Seconds()), nil)
		} else {
			logger.PrintAndLog("VM", fmt.Sprintf("Still running after %.0f s, left to the host to stop: %s", wait.Seconds(), strings.Join(left, ", ")), nil)
		}
	}

	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	for _, r := range list {
		r.e.mu.Lock()
		if r.e.qmp != nil {
			r.e.qmp.Close()
		}
		r.e.mu.Unlock()
	}
}

// ---------------------------------------------------------------- status ---

// VMStatus is a VM as the list shows it.
type VMStatus struct {
	ID            string        `json:"id"`
	Name          string        `json:"name"`
	OSType        string        `json:"osType"`
	Arch          string        `json:"arch"`
	Library       string        `json:"library"`
	State         string        `json:"state"`
	Error         string        `json:"error,omitempty"`
	Warnings      []string      `json:"warnings,omitempty"`
	Cores         int           `json:"cores"`
	MemoryMiB     int           `json:"memoryMiB"`
	Autostart     bool          `json:"autostart"`
	Accel         string        `json:"accel,omitempty"`
	StartedAt     int64         `json:"startedAt,omitempty"`
	UptimeSec     int64         `json:"uptimeSec,omitempty"`
	ShutdownSince int64         `json:"shutdownSince,omitempty"`
	CPUPercent    float64       `json:"cpuPercent"`
	MemoryUsed    int64         `json:"memoryUsed"`
	DiskReadBps   float64       `json:"diskReadBps"`
	DiskWriteBps  float64       `json:"diskWriteBps"`
	Forwards      []PortForward `json:"forwards"`
	Job           *JobInfo      `json:"job,omitempty"`
	Resume        string        `json:"resume,omitempty"` // starts from this snapshot's saved state
	Broken        bool          `json:"broken,omitempty"` // a clone or import that failed; only Delete works
}

// sample updates the CPU, memory and disk rates of a running VM.
func (m *Manager) sample(e *vmEntry) {
	e.mu.Lock()
	pid, c, cores := e.pid, e.qmp, e.cfg.CPU.Cores
	fresh := !e.cpuAt.IsZero() && time.Since(e.cpuAt) < time.Second
	e.mu.Unlock()
	if pid == 0 || fresh {
		return
	}
	now := time.Now()
	ticks, terr := m.sys.CPUTicks(pid)
	rss, _ := m.sys.RSS(pid)
	var rd, wr uint64
	var berr error = errors.New("no control connection")
	if c != nil {
		rd, wr, berr = c.BlockStats(2 * time.Second)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.pid != pid {
		return
	}
	if terr == nil {
		if !e.cpuAt.IsZero() && ticks >= e.cpuTicks {
			dt := now.Sub(e.cpuAt).Seconds()
			if dt > 0 && cores > 0 {
				e.cpuPct = float64(ticks-e.cpuTicks) / clockTicks / dt / float64(cores) * 100
			}
		}
		e.cpuTicks, e.cpuAt = ticks, now
	}
	e.rss = rss
	if berr == nil {
		if !e.ioAt.IsZero() && rd >= e.ioRd && wr >= e.ioWr {
			dt := now.Sub(e.ioAt).Seconds()
			if dt > 0 {
				e.rdBps, e.wrBps = float64(rd-e.ioRd)/dt, float64(wr-e.ioWr)/dt
			}
		}
		e.ioRd, e.ioWr, e.ioAt = rd, wr, now
	}
}

func (e *vmEntry) status() VMStatus {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := VMStatus{ID: e.cfg.ID, Name: e.cfg.Name, OSType: e.cfg.OSType, Arch: e.cfg.Arch, Library: e.lib,
		State: e.state, Error: e.lastError, Cores: e.cfg.CPU.Cores, MemoryMiB: e.cfg.MemoryMiB,
		Autostart: e.cfg.Autostart, Forwards: []PortForward{}}
	if e.cfg.Network.Enabled {
		s.Forwards = append(s.Forwards, e.cfg.Network.Forwards...)
	}
	if e.job != nil {
		j := e.job.Info()
		s.Job = &j
	}
	s.Resume, s.Broken = e.cfg.Resume, e.broken
	if e.active() {
		s.Warnings = e.warnings
		s.Accel = e.accel
		if !e.startedAt.IsZero() {
			s.StartedAt = e.startedAt.Unix()
			s.UptimeSec = int64(time.Since(e.startedAt).Seconds())
		}
		if e.state == StateShuttingDown {
			s.ShutdownSince = e.shutdownAt.Unix()
		}
		s.CPUPercent = float64(int(e.cpuPct*10)) / 10
		s.MemoryUsed = e.rss
		s.DiskReadBps, s.DiskWriteBps = e.rdBps, e.wrBps
	}
	return s
}

// vanished forgets a powered off VM whose folder was deleted or moved
// outside the VM Manager (with the File Manager, say).
func (m *Manager) vanished(e *vmEntry) bool {
	e.mu.Lock()
	idle := (e.state == StateOff || e.state == StateCrashed) && (e.job == nil || !e.job.running()) && !e.broken
	dir, name := e.dir, e.cfg.Name
	e.mu.Unlock()
	if !idle {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, configFile)); !errors.Is(err, os.ErrNotExist) {
		return false
	}
	m.mu.Lock()
	if m.vms[e.id] == e {
		delete(m.vms, e.id)
	}
	m.mu.Unlock()
	logger.PrintAndLog("VM", "VM "+name+" ("+e.id+") is no longer listed: its folder "+dir+" is gone", nil)
	return true
}

// List returns every VM with its live state, sorted by name.
func (m *Manager) List() []VMStatus {
	m.mu.Lock()
	entries := make([]*vmEntry, 0, len(m.vms))
	for _, e := range m.vms {
		entries = append(entries, e)
	}
	m.mu.Unlock()
	out := make([]VMStatus, 0, len(entries))
	for _, e := range entries {
		if m.vanished(e) {
			continue
		}
		m.sample(e)
		out = append(out, e.status())
	}
	sort.Slice(out, func(i, j int) bool {
		if strings.ToLower(out[i].Name) != strings.ToLower(out[j].Name) {
			return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// DiskStatus is a disk with its sizes.
type DiskStatus struct {
	DiskConfig
	DiskInfo
	Error string `json:"error,omitempty"`
}

// VMDetails is everything about one VM.
type VMDetails struct {
	Config *VMConfig    `json:"config"`
	Status VMStatus     `json:"status"`
	Folder string       `json:"folder"`
	Disks  []DiskStatus `json:"disks"`
	Agent  *AgentInfo   `json:"agent,omitempty"` // nil while the VM is not running
}

// Get returns the definition, state and disk sizes of a VM.
func (m *Manager) Get(id string) (*VMDetails, error) {
	e, err := m.entry(id)
	if err != nil {
		return nil, err
	}
	m.sample(e)
	e.mu.Lock()
	cfg, dir := e.cfg.Clone(), e.dir
	e.mu.Unlock()
	d := &VMDetails{Config: cfg, Status: e.status(), Folder: dir, Disks: []DiskStatus{}}
	m.refreshAgent(e)
	e.mu.Lock()
	if e.active() {
		a := e.agent
		a.IPs = append([]string(nil), a.IPs...)
		d.Agent = &a
	}
	e.mu.Unlock()
	h := m.Host()
	for _, disk := range cfg.Disks {
		ds := DiskStatus{DiskConfig: disk}
		if h.QemuImgPath == "" {
			ds.Error = "qemu-img is not installed"
		} else if info, err := m.sys.DiskInfo(h.QemuImgPath, filepath.Join(dir, disk.File)); err != nil {
			ds.Error = err.Error()
		} else {
			ds.DiskInfo = info
		}
		d.Disks = append(d.Disks, ds)
	}
	return d, nil
}

// ErrNoScreen means there is no picture of the VM yet.
var ErrNoScreen = errors.New("no screen picture yet")

// Screenshot returns a PNG of the VM screen at most width pixels wide. A
// powered off VM returns the last frame it showed.
func (m *Manager) Screenshot(id string, width int) ([]byte, error) {
	e, err := m.entry(id)
	if err != nil {
		return nil, err
	}
	if width <= 0 || width > 1920 {
		width = 640
	}
	e.mu.Lock()
	c, active, dir, rd := e.qmp, e.active(), e.dir, e.runDir
	e.mu.Unlock()
	saved := filepath.Join(dir, "screen.png")
	if !active || c == nil {
		data, err := os.ReadFile(saved)
		if err != nil {
			return nil, ErrNoScreen
		}
		return encodePreview(data, width)
	}

	e.shotMu.Lock()
	defer e.shotMu.Unlock()
	if e.shot != nil && e.shotW == width && time.Since(e.shotAt) < time.Second {
		return e.shot, nil
	}
	file := filepath.Join(rd, "screen.ppm")
	args := map[string]interface{}{"filename": file}
	if versionAtLeast(c.Version, "7.1") {
		file = filepath.Join(rd, "screen.png")
		args = map[string]interface{}{"filename": file, "format": "png"}
	}
	if _, err := c.Execute("screendump", args, 10*time.Second); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(file)
	os.Remove(file)
	if err != nil {
		return nil, err
	}
	img, err := encodePreview(data, width)
	if err != nil {
		return nil, err
	}
	e.shot, e.shotW, e.shotAt = img, width, time.Now()
	if time.Since(e.savedAt) > 30*time.Second {
		if keep, err := encodePreview(data, 640); err == nil {
			os.WriteFile(saved, keep, 0640)
			e.savedAt = time.Now()
		}
	}
	return img, nil
}

// Command returns the QEMU command line the VM starts (or started) with, for
// the Advanced tab: nothing is started or changed. Discs that cannot be
// opened show as empty drives.
func (m *Manager) Command(id string) ([]string, error) {
	e, err := m.entry(id)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	cfg, dir, rd := e.cfg.Clone(), e.dir, e.runDir
	e.mu.Unlock()
	if rd == "" {
		rd = m.runDirFor(id)
	}
	h := m.Host()
	if h.QemuPath == "" {
		return nil, errors.New("QEMU is not installed")
	}
	var fw *Firmware
	if cfg.Firmware == FirmwareUEFI {
		if fw, err = SelectFirmware(h.Firmware, cfg.Arch, cfg.Machine, cfg.SecureBoot); err != nil {
			return nil, err
		}
	}
	cds := make([]string, len(cfg.CDROMs))
	for i, cd := range cfg.CDROMs {
		if cd.VPath != "" {
			cds[i], _ = m.resolveMedia(cd.Owner, cd.VPath)
		}
	}
	runAs := ""
	if h.Root {
		runAs = h.RunAs
	}
	args, err := BuildArgs(cfg, LaunchSpec{Arch: h.Arch, KVM: h.KVM, VMDir: dir, RunDir: rd, Firmware: fw,
		CDROMPaths: cds, RunAs: runAs, RunWith: versionAtLeast(h.QemuVersion, "9.1"), Sandbox: h.Sandbox})
	if err != nil {
		return nil, err
	}
	return append([]string{h.QemuPath}, args...), nil
}

// VNCSocket returns the screen socket of a running VM.
func (m *Manager) VNCSocket(id string) (string, error) {
	e, _, err := m.control(id)
	if err != nil {
		return "", err
	}
	return filepath.Join(e.currentRunDir(), vncSocketName), nil
}

// Log returns the last lines of a VM's QEMU log.
func (m *Manager) Log(id string, lines int) (string, error) {
	e, err := m.entry(id)
	if err != nil {
		return "", err
	}
	if lines <= 0 || lines > 2000 {
		lines = 200
	}
	return tailFile(filepath.Join(e.dir, "logs", "qemu.log"), lines, 256*1024), nil
}

// InspectISO reads the label of a disc and guesses the OS on it.
func (m *Manager) InspectISO(owner, vpath string) (ISOGuess, error) {
	p, err := m.resolveFile(owner, vpath)
	if err != nil {
		return ISOGuess{}, err
	}
	label, _ := ReadISOLabel(p)
	return GuessOS(label, vpath), nil
}

func (m *Manager) resolveFile(owner, vpath string) (string, error) {
	if m.opts.ResolveFile == nil {
		return "", errors.New("discs cannot be resolved")
	}
	return m.opts.ResolveFile(owner, vpath)
}

// ------------------------------------------------------------- helpers ---

func readPid(path string) int {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return n
}

func readStarted(path string) (time.Time, string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return time.Now(), ""
	}
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return time.Now(), ""
	}
	n, err := strconv.ParseInt(f[0], 10, 64)
	if err != nil {
		return time.Now(), ""
	}
	accel := ""
	if len(f) > 1 {
		accel = f[1]
	}
	return time.Unix(n, 0), accel
}

func socketExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode()&os.ModeSocket != 0
}

func waitFor(path string, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if socketExists(path) {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func appendLog(path, line string) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0640)
	if err != nil {
		return
	}
	f.WriteString(line + "\n")
	f.Close()
}

// rotateLog keeps one older copy once a log passes 1 MB.
func rotateLog(path string) {
	if st, err := os.Stat(path); err == nil && st.Size() > 1<<20 {
		os.Rename(path, path+".1")
	}
}

// tailFile returns the last n lines within the last max bytes of a file.
func tailFile(path string, n int, max int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return ""
	}
	off := st.Size() - max
	if off < 0 {
		off = 0
	}
	buf := make([]byte, st.Size()-off)
	if _, err := f.ReadAt(buf, off); err != nil && len(buf) > 0 {
		return ""
	}
	lines := strings.Split(strings.TrimRight(string(buf), "\n"), "\n")
	if off > 0 && len(lines) > 1 {
		lines = lines[1:] // the first line was cut
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// lastLogLines returns the last n lines QEMU printed after its latest start header.
func lastLogLines(path string, n int) string {
	text := tailFile(path, 200, 64*1024)
	if i := strings.LastIndex(text, "=== "); i >= 0 {
		if j := strings.IndexByte(text[i:], '\n'); j >= 0 {
			text = text[i+j+1:]
		} else {
			text = ""
		}
	}
	lines := []string{}
	for _, l := range strings.Split(text, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	if len(lines) == 0 {
		return "See the VM log for details."
	}
	return strings.Join(lines, " ")
}

// writeJSONFile writes v atomically (temp file and rename).
func writeJSONFile(path string, v interface{}, perm os.FileMode) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// decodeStrict unmarshals JSON and refuses unknown fields, so typos in a
// hand-written request are reported instead of ignored.
func decodeStrict(data []byte, v interface{}) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}
