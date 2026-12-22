//go:build linux

package qemu

/*
	platform_linux.go

	The Linux side of the VM Manager: probing QEMU, running qemu-img, swtpm
	and QEMU itself, and reading /proc.

	When ArozOS runs as root on a systemd host, QEMU and swtpm start through
	`systemd-run --scope`, which moves them into their own scope unit. A
	restart of the ArozOS service (or an OTA update by the launcher) then
	leaves them running; ArozOS finds them again by their pid file and process
	name. The scope is ordered Before= the ArozOS unit, so on a host shutdown
	ArozOS is stopped first and gets to power the VMs down cleanly. Without
	systemd (or as a normal user) the process gets its own session instead.
*/

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type linuxPlatform struct{}

func newPlatform() platform { return linuxPlatform{} }

// output runs a probe with a time limit and returns stdout and stderr together.
func output(timeout time.Duration, stdin string, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (linuxPlatform) DetectHost() *HostInfo {
	h := &HostInfo{
		OS:         runtime.GOOS,
		Arch:       hostArch(),
		CPUThreads: runtime.NumCPU(),
		Root:       os.Geteuid() == 0,
		CheckedAt:  time.Now().Unix(),
		Devices:    map[string]bool{},
	}
	h.Supported = h.Arch != ""
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		if n, err := parseKBField(string(b), "MemTotal"); err == nil {
			h.MemoryMiB = int(n / 1024 / 1024)
		}
	}
	if st, err := os.Stat("/run/systemd/system"); err == nil && st.IsDir() {
		if _, err := exec.LookPath("systemd-run"); err == nil {
			h.Systemd = true
		}
	}
	if !h.Supported {
		h.finish()
		return h
	}

	if p, err := exec.LookPath("qemu-img"); err == nil {
		h.QemuImgPath = p
		out, _ := output(10*time.Second, "", p, "--version")
		h.QemuImgVersion = parseVersion(out)
	}
	if p, err := exec.LookPath("qemu-system-" + h.Arch); err == nil {
		h.QemuPath = p
	} else if h.QemuImgPath != "" {
		// RHEL and its rebuilds ship QEMU only as <prefix>/libexec/qemu-kvm.
		p := filepath.Join(filepath.Dir(filepath.Dir(h.QemuImgPath)), "libexec", "qemu-kvm")
		if fileExists(p) {
			h.QemuPath = p
		}
	}
	if h.QemuPath != "" {
		q := h.QemuPath
		out, _ := output(10*time.Second, "", q, "--version")
		h.QemuVersion = parseVersion(out)
		out, _ = output(10*time.Second, "", q, "-accel", "help")
		h.Accelerators = parseAccelHelp(out)
		out, _ = output(10*time.Second, "", q, "-device", "help")
		h.Devices = parseDeviceHelp(out)
		out, _ = output(10*time.Second, "", q, "-machine", "help")
		alias := "q35"
		if h.Arch == ArchARM64 {
			alias = "virt"
		}
		h.Machine = parseMachineAlias(out, alias)
		out, _ = output(10*time.Second, "", q, "-L", "help")
		h.Firmware = LoadFirmware(firmwareDirs(parseLines(out)))
		_, err := output(15*time.Second, `{"execute":"qmp_capabilities"}`+"\n"+`{"execute":"quit"}`+"\n",
			q, "-machine", "none", "-nodefaults", "-display", "none", "-sandbox", "on", "-S", "-qmp", "stdio")
		h.Sandbox = err == nil
	}

	if _, err := os.Stat("/dev/kvm"); err == nil {
		h.KVMDevice = true
		if f, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0); err == nil {
			f.Close()
			h.KVM = h.hasAccel("kvm")
		}
	}
	if p, err := exec.LookPath("swtpm"); err == nil {
		h.SwtpmPath = p
		out, _ := output(10*time.Second, "", p, "--version")
		h.SwtpmVersion = parseVersion(out)
	}
	if h.Root {
		if _, err := user.Lookup(VMUser); err == nil {
			h.RunAs = VMUser
		}
	}
	h.finish()
	return h
}

// firmwareDirs lists the firmware descriptor folders, highest priority first:
// the user's config folder, the system config folder, then <datadir>/firmware
// for each QEMU data folder reported by `-L help`.
func firmwareDirs(dataDirs []string) []string {
	dirs := []string{}
	if d, err := os.UserConfigDir(); err == nil {
		dirs = append(dirs, filepath.Join(d, "qemu", "firmware"))
	}
	root := string(filepath.Separator)
	for _, d := range dataDirs {
		d = filepath.Clean(d)
		if filepath.Base(d) != "qemu" {
			continue
		}
		// <prefix>/share/qemu -> sysconfdir is /etc for the /usr prefix, <prefix>/etc otherwise.
		prefix := filepath.Dir(filepath.Dir(d))
		etc := filepath.Join(prefix, "etc")
		if prefix == filepath.Join(root, "usr") {
			etc = filepath.Join(root, "etc")
		}
		dirs = append(dirs, filepath.Join(etc, "qemu", "firmware"))
	}
	for _, d := range dataDirs {
		dirs = append(dirs, filepath.Join(filepath.Clean(d), "firmware"))
	}
	return dirs
}

func (linuxPlatform) CreateDisk(qemuImg, path string, sizeGiB int) error {
	out, err := output(2*time.Minute, "", qemuImg, "create", "-q", "-f", "qcow2", path, strconv.Itoa(sizeGiB)+"G")
	if err != nil {
		return errors.New("qemu-img create failed: " + strings.TrimSpace(out))
	}
	return nil
}

func (linuxPlatform) ConvertToQcow2(qemuImg, src, dst string) error {
	out, err := output(10*time.Minute, "", qemuImg, "convert", "-q", "-O", "qcow2", src, dst)
	if err != nil {
		return errors.New("qemu-img convert failed: " + strings.TrimSpace(out))
	}
	return nil
}

func (linuxPlatform) DiskInfo(qemuImg, path string) (DiskInfo, error) {
	var d DiskInfo
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// --force-share reads the header of an image a running VM holds locked.
	out, err := exec.CommandContext(ctx, qemuImg, "info", "--output=json", "--force-share", path).Output()
	if err != nil {
		return d, errors.New("qemu-img info failed")
	}
	return parseImageInfo(out)
}

// Snapshot runs qemu-img snapshot -c / -a / -d. The tag is checked by the
// caller (snapTagPattern), so it cannot be read as an option.
func (linuxPlatform) Snapshot(qemuImg, path, op, tag string) error {
	flag := map[string]string{SnapCreate: "-c", SnapApply: "-a", SnapDelete: "-d"}[op]
	if flag == "" || !snapTagPattern.MatchString(tag) {
		return errors.New("invalid snapshot operation")
	}
	out, err := output(30*time.Minute, "", qemuImg, "snapshot", "-q", flag, tag, path)
	if err != nil {
		return errors.New("qemu-img snapshot failed: " + strings.TrimSpace(out))
	}
	return nil
}

func (linuxPlatform) ResizeDisk(qemuImg, path, format string, size int64) error {
	out, err := output(2*time.Minute, "", qemuImg, "resize", "-q", "-f", format, path, strconv.FormatInt(size, 10))
	if err != nil {
		return errors.New("qemu-img resize failed: " + strings.TrimSpace(out))
	}
	return nil
}

// ConvertImage runs qemu-img convert -p and follows its "(12.34/100%)" output.
// No time limit: a big image takes as long as it takes.
func (linuxPlatform) ConvertImage(qemuImg, src, format, dst, outFormat string, progress func(float64)) error {
	args := []string{"convert", "-p", "-f", format}
	switch outFormat {
	case OutQcow2:
		args = append(args, "-O", "qcow2")
	case OutVMDKStream:
		args = append(args, "-O", "vmdk", "-o", "subformat=streamOptimized")
	default:
		return errors.New("unknown output format " + outFormat)
	}
	cmd := exec.Command(qemuImg, append(args, src, dst)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	buf := make([]byte, 256)
	var line []byte
	for {
		n, rerr := stdout.Read(buf)
		for _, b := range buf[:n] {
			if b == '\r' || b == '\n' {
				if pct, ok := parseConvertProgress(string(line)); ok && progress != nil {
					progress(pct)
				}
				line = line[:0]
				continue
			}
			if len(line) < 128 {
				line = append(line, b)
			}
		}
		if rerr != nil {
			break
		}
	}
	if err := cmd.Wait(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return errors.New("qemu-img convert failed: " + msg)
	}
	return nil
}

// scoped wraps a command into a systemd scope when asked to.
func scoped(scope bool, unit, before, binary string, args []string) (string, []string) {
	if !scope {
		return binary, args
	}
	s := []string{"--scope", "--quiet", "--collect", "--unit=" + unit, "--description=ArozOS virtual machine " + unit}
	if before != "" {
		s = append(s, "--property=Before="+before)
	}
	s = append(s, "--", binary)
	return "systemd-run", append(s, args...)
}

func start(name string, args []string, logPath string) (int, error) {
	logf, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0640)
	if err != nil {
		return 0, err
	}
	cmd := exec.Command(name, args...)
	cmd.Stdout = logf
	cmd.Stderr = logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		logf.Close()
		return 0, err
	}
	go func() {
		// Reap the child while ArozOS runs; after a restart init does it.
		cmd.Wait()
		logf.Close()
	}()
	return cmd.Process.Pid, nil
}

func (linuxPlatform) StartQEMU(l QEMULaunch) (int, error) {
	name, args := scoped(l.Scope, ProcessMarker(l.ID), l.Before, l.Binary, l.Args)
	return start(name, args, l.LogPath)
}

func (linuxPlatform) StartTPM(l TPMLaunch) (int, error) {
	args := []string{"socket", "--tpm2",
		"--tpmstate", "dir=" + optEscape(l.StateDir),
		"--ctrl", "type=unixio,path=" + optEscape(l.Socket),
		"--log", "file=" + optEscape(l.LogPath) + ",level=1",
		"--pid", "file=" + optEscape(l.PidFile),
		"--terminate",
	}
	if l.RunAs != "" {
		args = append(args, "--runas", l.RunAs)
	}
	name, args := scoped(l.Scope, ProcessMarker(l.ID)+"-tpm", l.Before, l.Binary, args)
	return start(name, args, l.LogPath)
}

func (linuxPlatform) Alive(pid int, marker string) bool {
	if pid <= 0 {
		return false
	}
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	if i := bytes.LastIndexByte(stat, ')'); i > 0 && len(stat) > i+2 && stat[i+2] == 'Z' {
		return false
	}
	cmdline, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return false
	}
	return bytes.Contains(cmdline, []byte(marker))
}

func (linuxPlatform) CPUTicks(pid int) (uint64, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, err
	}
	return parseProcStatTicks(string(b))
}

func (linuxPlatform) RSS(pid int) (int64, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/status")
	if err != nil {
		return 0, err
	}
	return parseKBField(string(b), "VmRSS")
}

func (linuxPlatform) Signal(pid int, kill bool) error {
	if pid <= 0 {
		return errors.New("no process")
	}
	if kill {
		return syscall.Kill(pid, syscall.SIGKILL)
	}
	return syscall.Kill(pid, syscall.SIGTERM)
}

func (linuxPlatform) FreeSpace(path string) (uint64, uint64, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, false
	}
	return st.Bavail * uint64(st.Bsize), st.Blocks * uint64(st.Bsize), true
}

func (linuxPlatform) HostShuttingDown() bool {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return false
	}
	// is-system-running exits non-zero for every state but "running"; only the text matters.
	out, _ := output(5*time.Second, "", "systemctl", "is-system-running")
	return strings.TrimSpace(out) == "stopping"
}

// OwnUnit returns the systemd service ArozOS runs in, from its cgroup.
func (linuxPlatform) OwnUnit() string {
	b, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return ""
	}
	return unitFromCgroup(string(b))
}

func (linuxPlatform) Chown(path string, uid, gid int) error {
	return filepath.Walk(path, func(p string, _ os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, uid, gid)
	})
}

func (linuxPlatform) LookupAccount(name string) (int, int, error) {
	u, err := user.Lookup(name)
	if err != nil {
		return 0, 0, err
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil {
		return 0, 0, errors.New("account " + name + " has no numeric ids")
	}
	return uid, gid, nil
}

// RuntimeBase is /run/arozos-vm when ArozOS runs as root: like libvirt's
// /run/libvirt, it is reachable for the account QEMU drops to, and unlike
// /tmp it is not swept by age while a VM runs for weeks.
func (linuxPlatform) RuntimeBase() string {
	if os.Geteuid() != 0 {
		return ""
	}
	run := filepath.Join(string(filepath.Separator), "run")
	if st, err := os.Stat(run); err != nil || !st.IsDir() {
		return ""
	}
	return filepath.Join(run, "arozos-vm")
}

// Reachable checks the search (x) permission of every folder above path for
// uid/gid. Supplementary groups are not considered.
func (linuxPlatform) Reachable(path string, uid, gid int) bool {
	p, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	for {
		parent := filepath.Dir(p)
		if parent == p {
			return true
		}
		p = parent
		var st syscall.Stat_t
		if err := syscall.Stat(p, &st); err != nil {
			return false
		}
		mode := st.Mode
		switch {
		case int(st.Uid) == uid:
			if mode&0100 == 0 {
				return false
			}
		case int(st.Gid) == gid:
			if mode&0010 == 0 {
				return false
			}
		default:
			if mode&0001 == 0 {
				return false
			}
		}
	}
}
