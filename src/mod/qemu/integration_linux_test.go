//go:build linux

package qemu

/*
	Integration test against the real QEMU, qemu-img, OVMF and swtpm of this
	host. It only runs when asked:

		AROZOS_QEMU_IT=1 go test ./mod/qemu/ -run Integration -v

	It boots two disk-less VMs (BIOS, and Windows 11 style UEFI with Secure
	Boot and TPM), checks state, stats, screenshot and the VNC socket, lets go
	of a running VM and picks it up again with a new manager, and powers
	everything off. Without KVM access it runs QEMU in software emulation.
*/

import (
	"bytes"
	"image/png"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestIntegrationRealQEMU(t *testing.T) {
	if os.Getenv("AROZOS_QEMU_IT") != "1" {
		t.Skip("set AROZOS_QEMU_IT=1 to run against the real QEMU")
	}
	base := shortTempDir(t)
	iso := writeISO(t, "TESTDISC")
	opts := Options{
		BaseDir:       base,
		ResolveFile:   func(owner, vpath string) (string, error) { return iso, nil },
		ReservedPorts: func() []int { return nil },
	}
	m, err := NewManager(opts)
	if err != nil {
		t.Fatal(err)
	}
	h := m.Host()
	t.Logf("host: qemu %s, kvm=%v, sandbox=%v, uefi=%v, secureboot=%v, swtpm=%s, machine=%s",
		h.QemuVersion, h.KVM, h.Sandbox, h.UEFI, h.SecureBoot, h.SwtpmVersion, h.Machine)
	for _, p := range h.Problems {
		t.Logf("  %s: %s", p.Level, p.Message)
	}
	if !h.Ready {
		t.Skip("this host is not ready for VMs")
	}

	running := func(m *Manager, id string) VMStatus {
		var st VMStatus
		eventually(t, 20*time.Second, "VM running", func() bool {
			for _, s := range m.List() {
				if s.ID == id {
					st = s
				}
			}
			return st.State == StateRunning
		})
		return st
	}
	off := func(m *Manager, id string) {
		eventually(t, 20*time.Second, "VM off", func() bool {
			for _, s := range m.List() {
				if s.ID == id {
					return s.State == StateOff
				}
			}
			return false
		})
	}

	// 1. A BIOS VM with a disk and a disc.
	bios, err := m.Create(CreateRequest{Name: "IT, BIOS", OSType: "other", MemoryMiB: 256, DiskGiB: 1, ISO: "user:/t.iso",
		Forwards: []PortForward{{Proto: "tcp", Bind: BindLocal, HostPort: 39022, GuestPort: 22}}}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := m.Start(bios.ID, false); err != nil {
		t.Fatalf("start: %v\nlog:\n%s", err, mustLog(m, bios.ID))
	}
	st := running(m, bios.ID)
	time.Sleep(1500 * time.Millisecond)
	for _, s := range m.List() {
		if s.ID == bios.ID {
			st = s
		}
	}
	t.Logf("BIOS VM: cpu %.1f%% rss %d MB accel %s", st.CPUPercent, st.MemoryUsed>>20, st.Accel)
	if st.MemoryUsed == 0 {
		t.Errorf("no memory figure for a running VM")
	}
	if err := portFree("tcp", BindLocal, 39022); err == nil {
		t.Errorf("the port forward is not listening")
	}
	// Move the forward while the VM runs.
	live, _ := m.Get(bios.ID)
	next := live.Config
	next.Network.Forwards = []PortForward{{Name: "moved", Proto: "tcp", Bind: BindLocal, HostPort: 39023, GuestPort: 22}}
	if err := m.Update(bios.ID, next, "admin"); err != nil {
		t.Fatalf("live forward change: %v", err)
	}
	if portFree("tcp", BindLocal, 39023) == nil || portFree("tcp", BindLocal, 39022) != nil {
		t.Errorf("after the live change 39023 should listen and 39022 be free")
	}
	img, err := m.Screenshot(bios.ID, 320)
	if err != nil {
		t.Fatalf("screenshot: %v", err)
	}
	if p, err := png.Decode(bytes.NewReader(img)); err != nil || p.Bounds().Dx() > 320 {
		t.Errorf("screenshot is not a scaled PNG: %v", err)
	}
	sock, err := m.VNCSocket(bios.ID)
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.DialTimeout("unix", sock, 2*time.Second)
	if err != nil {
		t.Fatalf("VNC socket: %v", err)
	}
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	greet := make([]byte, 12)
	if _, err := c.Read(greet); err != nil || string(greet[:4]) != "RFB " {
		t.Errorf("VNC greeting %q, %v", greet, err)
	}
	c.Close()
	d, err := m.Get(bios.ID)
	if err != nil || len(d.Disks) != 1 || d.Disks[0].VirtualSize != 1<<30 {
		t.Errorf("disk info: %+v %v", d, err)
	}

	// 2. ArozOS goes away; the VM stays and a new manager finds it.
	pid := readPid(filepath.Join(m.runDirFor(bios.ID), pidFileName))
	m.Close(false, 0)
	if !newPlatform().Alive(pid, "process="+ProcessMarker(bios.ID)) {
		t.Fatalf("the VM died with the manager")
	}
	m2, err := NewManager(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer m2.Close(false, 0)
	running(m2, bios.ID)
	if err := m2.Pause(bios.ID); err != nil {
		t.Fatal(err)
	}
	eventually(t, 5*time.Second, "paused", func() bool {
		for _, s := range m2.List() {
			if s.ID == bios.ID {
				return s.State == StatePaused
			}
		}
		return false
	})
	if err := m2.Resume(bios.ID); err != nil {
		t.Fatal(err)
	}
	running(m2, bios.ID)
	// Discs change while it runs: ArozOS opens the file and passes it to QEMU.
	if err := m2.SetMedia(bios.ID, 0, "user:/other.iso", "admin"); err != nil {
		t.Fatalf("live disc change: %v", err)
	}
	if err := m2.SetMedia(bios.ID, 0, "", "admin"); err != nil {
		t.Fatalf("live eject: %v", err)
	}
	// The disk grows while it runs.
	if err := m2.ResizeDisk(bios.ID, "disk0.qcow2", 2); err != nil {
		t.Fatalf("live resize: %v", err)
	}
	if d, _ := m2.Get(bios.ID); d.Disks[0].VirtualSize != 2<<30 {
		t.Errorf("after the live resize the disk is %d bytes", d.Disks[0].VirtualSize)
	}
	// No guest agent in this VM: Shut down presses the power button.
	if method, err := m2.Shutdown(bios.ID); err != nil || method != ShutdownACPI {
		t.Errorf("shutdown without an agent: %q %v", method, err)
	}
	if err := m2.PowerOff(bios.ID); err != nil {
		t.Fatal(err)
	}
	off(m2, bios.ID)

	// Import a raw image into a new VM.
	raw := filepath.Join(shortTempDir(t), "old.img")
	if out, err := exec.Command(h.QemuImgPath, "create", "-q", "-f", "raw", raw, "64M").CombinedOutput(); err != nil {
		t.Fatalf("qemu-img create: %v %s", err, out)
	}
	importer := Options{BaseDir: opts.BaseDir, ResolveFile: func(owner, vpath string) (string, error) {
		if vpath == "user:/old.img" {
			return raw, nil
		}
		return iso, nil
	}}
	mi, err := NewManager(importer)
	if err != nil {
		t.Fatal(err)
	}
	defer mi.Close(false, 0)
	imp, err := mi.Create(CreateRequest{Name: "IT import", OSType: "other", MemoryMiB: 256, DiskGiB: -1}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mi.ImportDisk(imp.ID, "user:/old.img", BusSATA, "admin", false); err != nil {
		t.Fatalf("import: %v", err)
	}
	eventually(t, 30*time.Second, "import done", func() bool {
		d, _ := mi.Get(imp.ID)
		return d.Status.Job != nil && d.Status.Job.Done
	})
	if d, _ := mi.Get(imp.ID); d.Status.Job.Error != "" || len(d.Disks) != 1 || d.Disks[0].Format != "qcow2" || d.Disks[0].VirtualSize != 64<<20 {
		t.Errorf("imported disk: %+v job %+v", d.Disks, d.Status.Job)
	}

	// 3. Windows 11 style: UEFI with Secure Boot, NVRAM as qcow2, TPM through swtpm.
	if !h.SecureBoot || h.SwtpmPath == "" {
		t.Log("no Secure Boot firmware or swtpm: skipping the Windows 11 style VM")
		return
	}
	win, err := m2.Create(CreateRequest{Name: "IT Windows", OSType: "windows11", DiskGiB: -1, Cores: 2}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := m2.Start(win.ID, true); err != nil {
		t.Fatalf("start: %v\nlog:\n%s", err, mustLog(m2, win.ID))
	}
	running(m2, win.ID)
	time.Sleep(3 * time.Second) // let OVMF draw something
	if _, err := m2.Screenshot(win.ID, 640); err != nil {
		t.Errorf("UEFI screenshot: %v", err)
	}
	tpmPid := readPid(filepath.Join(m2.runDirFor(win.ID), tpmPidName))
	if tpmPid <= 0 {
		t.Errorf("swtpm wrote no pid file")
	}
	if err := m2.PowerOff(win.ID); err != nil {
		t.Fatal(err)
	}
	off(m2, win.ID)
	eventually(t, 5*time.Second, "swtpm gone", func() bool { return !newPlatform().Alive(tpmPid, "swtpm") })
	if !fileExists(filepath.Join(base, "machines", "vm-"+win.ID, "tpm", "tpm2-00.permall")) {
		t.Errorf("swtpm kept no TPM state")
	}
}

func mustLog(m *Manager, id string) string {
	s, _ := m.Log(id, 40)
	return s
}
