//go:build linux

package qemu

/*
	Integration test of snapshots, clones and packages against the real QEMU
	and qemu-img of this host. It only runs when asked:

		AROZOS_QEMU_IT=1 go test ./mod/qemu/ -run IntegrationPhase4 -v

	It uses throwaway VMs in a temporary folder and never touches other VMs.
*/

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestIntegrationPhase4(t *testing.T) {
	if os.Getenv("AROZOS_QEMU_IT") != "1" {
		t.Skip("set AROZOS_QEMU_IT=1 to run against the real QEMU")
	}
	base := shortTempDir(t)
	iso := writeISO(t, "TESTDISC")
	files := map[string]string{}
	m, err := NewManager(Options{
		BaseDir: base,
		ResolveFile: func(owner, vpath string) (string, error) {
			if p, ok := files[vpath]; ok {
				return p, nil
			}
			return iso, nil
		},
		ResolveFolder: func(owner, vpath string) (string, error) {
			return filepath.Join(base, strings.TrimPrefix(vpath, "user:/")), nil
		},
		ReservedPorts: func() []int { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(false, 0)
	h := m.Host()
	if !h.Ready || !h.UEFI {
		t.Skip("this host is not ready for UEFI VMs")
	}
	state := func(id string) VMStatus {
		for _, s := range m.List() {
			if s.ID == id {
				return s
			}
		}
		t.Fatalf("VM %s not listed", id)
		return VMStatus{}
	}
	waitState := func(id, want string) {
		eventually(t, 60*time.Second, "VM "+want, func() bool { return state(id).State == want })
	}
	waitJob := func(id string) JobInfo {
		var j JobInfo
		eventually(t, 5*time.Minute, "job of "+id, func() bool {
			s := state(id)
			if s.Job != nil {
				j = *s.Job
			}
			return s.Job != nil && s.Job.Done
		})
		if j.Error != "" {
			t.Fatalf("job %s of %s failed: %s\n%s", j.Kind, id, j.Error, mustLog(m, id))
		}
		return j
	}
	stop := func(id string) {
		if err := m.PowerOff(id); err != nil {
			t.Fatal(err)
		}
		waitState(id, StateOff)
	}

	vm, err := m.Create(CreateRequest{Name: "IT snapshots", OSType: "debian", MemoryMiB: 256, DiskGiB: 1}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "machines", "vm-"+vm.ID)

	// Offline snapshot on the disk and the UEFI variables, restore, delete.
	off, err := m.TakeSnapshot(vm.ID, "Off", "", "admin")
	if err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	if _, err := m.AddDisk(vm.ID, 1, BusVirtio); err != nil {
		t.Fatal(err)
	}
	if err := m.RestoreSnapshot(vm.ID, off.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)

	// Live snapshot: memory goes into disk0, restore while running, then
	// restore while off and continue from it on the next start.
	if err := m.Start(vm.ID, false); err != nil {
		t.Fatal(err)
	}
	waitState(vm.ID, StateRunning)
	time.Sleep(2 * time.Second)
	live, err := m.TakeSnapshot(vm.ID, "Live", "", "admin")
	if err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	waitState(vm.ID, StateRunning)
	list, _ := m.Snapshots(vm.ID)
	var lv SnapshotView
	for _, s := range list {
		if s.Tag == live.Tag {
			lv = s
		}
	}
	t.Logf("live snapshot: memory %d bytes, live restore %v", lv.MemoryBytes, lv.LiveRestore)
	if lv.MemoryBytes == 0 || !lv.LiveRestore || !lv.Restorable {
		t.Fatalf("live snapshot listed as %+v", lv)
	}
	if err := m.RestoreSnapshot(vm.ID, live.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	waitState(vm.ID, StateRunning)
	stop(vm.ID)
	if err := m.RestoreSnapshot(vm.ID, live.Tag, "admin"); err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	if st := state(vm.ID); st.Resume != live.Tag {
		t.Fatalf("resume after an offline restore of a live snapshot: %q", st.Resume)
	}
	if err := m.Start(vm.ID, false); err != nil {
		t.Fatalf("start from the saved state: %v\n%s", err, mustLog(m, vm.ID))
	}
	waitState(vm.ID, StateRunning)
	if st := state(vm.ID); st.Resume != "" {
		t.Errorf("the saved state is used once")
	}
	if !strings.Contains(mustLog(m, vm.ID), "continuing from snapshot "+live.Tag) {
		t.Errorf("the start did not load the snapshot")
	}
	// Deleting while running goes through QEMU.
	if err := m.DeleteSnapshot(vm.ID, off.Tag); err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	stop(vm.ID)

	// A TPM travels with a live snapshot.
	if h.SwtpmPath != "" && h.SecureBoot {
		win, err := m.Create(CreateRequest{Name: "IT TPM", OSType: "windows11", MemoryMiB: 512, DiskGiB: 1}, "admin")
		if err != nil {
			t.Fatal(err)
		}
		if err := m.Start(win.ID, false); err != nil {
			t.Fatal(err)
		}
		waitState(win.ID, StateRunning)
		time.Sleep(2 * time.Second)
		ws, err := m.TakeSnapshot(win.ID, "With TPM", "", "admin")
		if err != nil {
			t.Fatal(err)
		}
		waitJob(win.ID)
		if err := m.RestoreSnapshot(win.ID, ws.Tag, "admin"); err != nil {
			t.Fatal(err)
		}
		waitJob(win.ID)
		waitState(win.ID, StateRunning)
		stop(win.ID)
		if _, err := os.Stat(filepath.Join(base, "machines", "vm-"+win.ID, snapshotsDir, ws.Tag, "tpm")); err != nil {
			t.Errorf("TPM state not kept with the snapshot: %v", err)
		}
	}

	// Clone: real copies of the disks without the snapshots.
	clone, err := m.Clone(vm.ID, CloneRequest{}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	waitJob(vm.ID)
	waitJob(clone.ID)
	cd, _ := m.Get(clone.ID)
	info, err := m.sys.DiskInfo(h.QemuImgPath, filepath.Join(cd.Folder, "disk0.qcow2"))
	if err != nil || len(info.Snapshots) != 0 || info.Format != "qcow2" {
		t.Errorf("clone disk: %+v %v", info, err)
	}
	if err := m.Start(clone.ID, false); err != nil {
		t.Fatalf("clone start: %v\n%s", err, mustLog(m, clone.ID))
	}
	waitState(clone.ID, StateRunning)
	stop(clone.ID)

	// Bundle and OVA, both ways.
	os.MkdirAll(filepath.Join(base, "out"), 0755)
	for _, format := range []string{FormatBundle, FormatOVA} {
		vout, err := m.Export(vm.ID, ExportRequest{Format: format, Folder: "user:/out"}, "admin")
		if err != nil {
			t.Fatal(err)
		}
		waitJob(vm.ID)
		file := filepath.Join(base, "out", filepath.Base(vout))
		st, err := os.Stat(file)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %s, %d bytes", format, filepath.Base(file), st.Size())
		files[vout] = file
		imp, warnings, err := m.ImportVM(ImportRequest{VPath: vout, Start: true}, "admin")
		if err != nil {
			t.Fatal(err)
		}
		if len(warnings) > 0 {
			t.Logf("  warnings: %v", warnings)
		}
		waitJob(imp.ID)
		waitState(imp.ID, StateRunning)
		d, _ := m.Get(imp.ID)
		snaps, _ := m.Snapshots(imp.ID)
		t.Logf("  imported %s: firmware %s, %d disks, %d snapshots", d.Config.Name, d.Config.Firmware, len(d.Config.Disks), len(snaps))
		if d.Config.Firmware != FirmwareUEFI || len(d.Config.Disks) != 2 {
			t.Errorf("%s import: %+v", format, d.Config)
		}
		if format == FormatBundle && (len(snaps) != 1 || !snaps[0].Restorable) {
			t.Errorf("bundle snapshots: %+v", snaps)
		}
		stop(imp.ID)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".export-*")); len(left) > 0 {
		t.Errorf("export leftovers: %v", left)
	}
}
